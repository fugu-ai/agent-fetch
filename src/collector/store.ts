import { canonicalPolicy } from "./config.js";
import { createHash, randomUUID } from "node:crypto";
import {
	openSync,
	statSync,
	closeSync,
	readSync,
	fsyncSync,
	writeSync,
	linkSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import {
	checkpointKey,
	openCheckpoint,
	sealCheckpoint,
	syncCheckpointKey,
} from "./checkpoint.js";
import {
	type Artifact,
	type RecordEntry,
	State,
	displayEvent,
	validHash,
} from "./model.js";

export type Job = { store: string; run: string };
export function checkJob({ store, run }: Job) {
	if (
		!store ||
		typeof store !== "string" ||
		typeof run !== "string" ||
		!/^[a-zA-Z0-9_-]{1,100}$/.test(run)
	)
		throw new Error(
			"Expected a store and a run ID of 1–100 letters, digits, underscores or dashes",
		);
}
function directory(path: string) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	return path;
}
function entries(path: string) {
	try {
		return readdirSync(path, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}
export function blobPath(store: string, hash: string) {
	if (!validHash(hash)) throw new Error("Invalid digest");
	return join(store, "blobs", "sha256", hash.slice(0, 2), hash);
}
export function matchesDigest(
	fd: number,
	item: Pick<Artifact, "hash" | "bytes">,
) {
	const hash = createHash("sha256");
	const buf = Buffer.alloc(65536);
	let bytes = 0;
	for (;;) {
		const size = readSync(fd, buf, 0, buf.length, bytes);
		if (!size) break;
		bytes += size;
		if (bytes > item.bytes) return false;
		hash.update(buf.subarray(0, size));
	}
	return bytes === item.bytes && hash.digest("hex") === item.hash;
}
export function intact(store: string, item: Artifact) {
	if (item.retained === false) return false;
	try {
		const fd = openSync(blobPath(store, item.hash), "r");
		try {
			return matchesDigest(fd, item);
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

export class Stage extends Writable {
	private readonly file?: { path: string; fd: number };
	private capture = Buffer.alloc(0);
	private digest = createHash("sha256");
	size = 0;
	constructor(
		private store: string,
		private readonly captureBytes?: number,
	) {
		super();
		if (captureBytes === undefined) {
			const path = join(
				directory(join(store, "staging")),
				`${randomUUID()}.part`,
			);
			this.file = { path, fd: openSync(path, "wx+", 0o600) };
		}
	}
	override _write(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (error?: Error | null) => void,
	) {
		try {
			if (this.file) {
				let offset = 0;
				while (offset < chunk.length) {
					const n = writeSync(this.file.fd, chunk, offset);
					if (!n) throw new Error("Short write");
					offset += n;
				}
			} else {
				const limit = this.captureBytes ?? 0;
				const length = Math.min(this.size + chunk.length, limit);
				if (length > this.capture.length) {
					const grown = Buffer.allocUnsafeSlow(
						Math.min(limit, Math.max(length, this.capture.length * 2)),
					);
					this.capture.copy(grown, 0, 0, this.size);
					this.capture = grown;
				}
				if (length > this.size)
					chunk.copy(this.capture, this.size, 0, length - this.size);
			}
			this.digest.update(chunk);
			this.size += chunk.length;
		} catch (err) {
			done(err as Error);
			return;
		}
		done();
	}
	prefix(limit = 8192) {
		const buf = Buffer.alloc(
			Math.min(limit, this.size, this.captureBytes ?? Infinity),
		);
		if (!this.file) {
			this.capture.copy(buf, 0, 0, buf.length);
			return buf;
		}
		let offset = 0;
		while (offset < buf.length) {
			const n = readSync(
				this.file.fd,
				buf,
				offset,
				buf.length - offset,
				offset,
			);
			if (!n) throw new Error("Incomplete staged transfer");
			offset += n;
		}
		return buf;
	}
	get path() {
		if (!this.file) throw new Error("Expected a staged file");
		return this.file.path;
	}
	publish(
		meta: Omit<Artifact, "hash" | "bytes" | "retained">,
		expected?: string,
	): Artifact | undefined {
		if (!this.writableFinished || !this.size)
			throw new Error("Unfinished transfer");
		if (this.file) fsyncSync(this.file.fd);
		const item = { ...meta, hash: this.digest.digest("hex"), bytes: this.size };
		if (expected && expected !== item.hash) return;
		if (!this.file) return { ...item, retained: false };
		const dest = blobPath(this.store, item.hash);
		directory(join(dest, ".."));
		try {
			linkSync(this.file.path, dest);
		} catch (err) {
			if (
				(err as NodeJS.ErrnoException).code !== "EEXIST" ||
				!intact(this.store, item)
			)
				throw new Error("Cannot publish or verify existing blob");
		}
		return item;
	}
	dispose() {
		this.destroy();
		if (this.file) {
			closeSync(this.file.fd);
			rmSync(this.file.path, { force: true });
		}
	}
}

// A cache hint for inspection pages only. Any change, including a WAL
// commit on a separate connection, sends the cursor back through replay.
export function journalRevision(store: string) {
	return ["collection.sqlite", "collection.sqlite-wal", "collection.key"]
		.map((name) => {
			const info = statSync(join(store, name), {
				bigint: true,
				throwIfNoEntry: false,
			});
			// Opening a read-only WAL database may create an empty log.
			return info?.size
				? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/")
				: "-";
		})
		.join(":");
}

export class Journal {
	private db: DatabaseSync;
	private lock?: DatabaseSync;
	private readonly key?: Buffer;
	private readonly agentStore: boolean;
	readonly startupReconciliation?: ReturnType<Journal["reconciliation"]>;
	constructor(
		readonly job: Job,
		write: boolean | "agent" = false,
	) {
		checkJob(job);
		const { store } = job;
		const path = join(store, "collection.sqlite");
		if (!write && !existsSync(path))
			throw new Error("Collection store does not exist");
		if (write) directory(store);
		const db = new DatabaseSync(path, { readOnly: !write });
		this.db = db;
		try {
			if (write) {
				// A separate SQLite write lock survives journal commits and is released on crash.
				this.lock = new DatabaseSync(join(store, "writer.sqlite"));
				this.lock.exec("BEGIN IMMEDIATE");
			} else {
				db.exec("BEGIN");
			}
			const tables = db
				.prepare(
					"SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('events','checkpoint_v1','agent_store_v1')",
				)
				.all();
			this.agentStore = tables.some((row) => row.name === "agent_store_v1");
			if (tables.some((row) => row.name === "checkpoint_v1")) {
				this.key = checkpointKey(store);
				const marker = db.prepare("SELECT key_check FROM checkpoint_v1").get();
				try {
					if (openCheckpoint(this.key, "", marker?.key_check) !== "")
						throw new Error("Invalid format marker");
				} catch {
					throw new Error("Checkpoint key authentication failed");
				}
			} else if (tables.length) {
				if (write)
					throw new Error(
						"Legacy checkpoint is read-only. Select a fresh store to collect.",
					);
			} else {
				if (!write) throw new Error("Collection checkpoint is uninitialized");
				this.key = checkpointKey(store, true);
				syncCheckpointKey(store);
				db.exec(
					"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; " +
						"CREATE TABLE checkpoint_v1 (key_check BLOB NOT NULL); " +
						"CREATE TABLE events (id INTEGER PRIMARY KEY,run TEXT NOT NULL,record BLOB NOT NULL CHECK(typeof(record)='blob')); " +
						"CREATE INDEX by_run ON events(run,id)",
				);
				db.prepare("INSERT INTO checkpoint_v1(key_check) VALUES(?)").run(
					sealCheckpoint(this.key, "", ""),
				);
				db.exec("COMMIT");
			}
			if (!write) return;
			db.exec("PRAGMA synchronous=FULL");
			if (write === "agent" && !this.agentStore) {
				if (db.prepare("SELECT 1 FROM events LIMIT 1").get())
					throw new Error("Agent mode requires a dedicated store");
				db.exec("CREATE TABLE agent_store_v1 (version INTEGER NOT NULL)");
				this.agentStore = true;
			} else if (write !== "agent" && this.agentStore) {
				throw new Error("Dedicated agent store cannot accept locked jobs");
			}
			this.updateBlobIndex();
			const staging = directory(join(store, "staging"));
			this.startupReconciliation = this.reconciliation();
			for (const name of this.startupReconciliation.stagingFiles)
				rmSync(join(staging, name), { force: true });
		} catch (e) {
			this.close();
			throw e;
		}
	}
	close() {
		this.lock?.close();
		this.db.close();
	}
	private decode(run: string, record: unknown): RecordEntry {
		if (!this.key) {
			if (typeof record !== "string")
				throw new Error("Invalid legacy checkpoint record");
			return JSON.parse(record) as RecordEntry;
		}
		let json: string;
		try {
			json = openCheckpoint(this.key, run, record);
		} catch {
			throw new Error("Checkpoint record authentication failed");
		}
		return JSON.parse(json) as RecordEntry;
	}
	private *records(run: string) {
		for (const row of this.db
			.prepare("SELECT record FROM events WHERE run=? ORDER BY id")
			.iterate(run))
			yield this.decode(run, row.record);
	}

	// Capture the actual commit IDs during replay. A cursor needs only the last
	// event ID, and the SQLite reader can close before returning a page.
	snapshot(through?: bigint) {
		if (!this.agentStore || !this.key)
			throw new Error("Expected an agent store");
		const { run } = this.job;
		const state = new State();
		const commits: bigint[] = [];
		const query = this.db.prepare(
			"SELECT id,record FROM events WHERE run=? AND id<=? ORDER BY id",
		);
		query.setReadBigInts(true);
		let position: bigint | undefined;
		let encodedBytes = 0;
		for (const row of query.iterate(run, through ?? 0x7fff_ffff_ffff_ffffn)) {
			const entry = this.decode(run, row.record);
			encodedBytes += (row.record as Uint8Array).byteLength;
			state.apply(entry);
			position = row.id as bigint;
			if (entry.event.type === "acquired") commits.push(position);
		}
		return { state, position, commits, encodedBytes };
	}

	// Resolve an issued handle with two indexed lookups per raw page. Check
	// the durable association even when the underlying blob is shared.
	committed(id: bigint) {
		if (!this.agentStore || !this.key) return;
		const { run } = this.job;
		const first = this.db
			.prepare("SELECT record FROM events WHERE run=? ORDER BY id LIMIT 1")
			.get(run);
		const row = this.db
			.prepare("SELECT record FROM events WHERE run=? AND id=?")
			.get(run, id);
		if (!first || !row) return;
		const start = this.decode(run, first.record).event;
		const commit = this.decode(run, row.record).event;
		if (
			start.type === "start" &&
			commit.type === "acquired" &&
			commit.item.retained !== false
		)
			return { policy: start.policy, item: commit.item };
	}
	private *artifactHashes(after: bigint) {
		for (const row of this.db
			.prepare("SELECT run,record FROM events WHERE id>? ORDER BY id")
			.iterate(after)) {
			const { event } = this.decode(String(row.run), row.record);
			if (event.type === "acquired" && event.item.retained !== false)
				yield event.item.hash;
		}
	}
	private transaction(action: () => void) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			action();
			this.db.exec("COMMIT");
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// SQLite can roll back a failed write before returning its error.
			}
			throw error;
		}
	}
	private indexedThrough(): bigint | undefined {
		const db = this.db;
		if (
			!db
				.prepare(
					"SELECT name FROM sqlite_schema WHERE type='table' AND name='blob_index_v1'",
				)
				.get()
		)
			return;
		const query = db.prepare("SELECT event_id FROM blob_index_v1");
		query.setReadBigInts(true);
		const row = query.get();
		if (typeof row?.event_id !== "bigint")
			throw new Error("Invalid blob index");
		return row.event_id;
	}
	private updateBlobIndex() {
		const db = this.db;
		const through = this.indexedThrough();
		const tail = db.prepare("SELECT coalesce(max(id),0) AS id FROM events");
		tail.setReadBigInts(true);
		const end = tail.get()?.id;
		if (typeof end !== "bigint") throw new Error("Invalid event index");
		if (through === end) return;
		this.transaction(() => {
			if (through === undefined)
				db.exec(
					"CREATE TABLE blob_hashes_v1 (hash TEXT PRIMARY KEY) WITHOUT ROWID; " +
						"CREATE TABLE blob_index_v1 (event_id INTEGER NOT NULL); " +
						"INSERT INTO blob_index_v1 VALUES(0)",
				);
			const add = db.prepare("INSERT OR IGNORE INTO blob_hashes_v1 VALUES(?)");
			for (const hash of this.artifactHashes(through ?? 0n)) add.run(hash);
			db.prepare("UPDATE blob_index_v1 SET event_id=?").run(end);
		});
	}
	reconciliation() {
		const store = this.job.store;
		const stagingFiles = entries(join(store, "staging"))
			.filter(
				(entry) =>
					entry.isFile() &&
					/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.part$/.test(
						entry.name,
					),
			)
			.map((entry) => entry.name)
			.sort();
		const unreferencedBlobs: string[] = [];
		const root = join(store, "blobs", "sha256");
		const shards = entries(root).filter(
			(entry) => entry.isDirectory() && /^[0-9a-f]{2}$/.test(entry.name),
		);
		if (!shards.length) return { unreferencedBlobs, stagingFiles };
		const through = this.indexedThrough();
		// A legacy reader cannot build the index. An older writer can leave a suffix.
		const recent = new Set(this.artifactHashes(through ?? 0n));
		const referenced =
			through === undefined
				? undefined
				: this.db.prepare("SELECT 1 FROM blob_hashes_v1 WHERE hash=?");
		for (const shard of shards)
			for (const entry of entries(join(root, shard.name))) {
				const hash = entry.name;
				if (
					entry.isFile() &&
					validHash(hash) &&
					hash.startsWith(shard.name) &&
					!recent.has(hash) &&
					!referenced?.get(hash)
				)
					unreferencedBlobs.push(hash);
			}
		return { unreferencedBlobs: unreferencedBlobs.sort(), stagingFiles };
	}
	load(run = this.job.run, optional = false) {
		const state = new State(!this.key);
		for (const entry of this.records(run)) state.apply(entry);
		if (state.policy) state.policy = canonicalPolicy(state.policy);
		if (!state.policy && !optional) throw new Error("Unknown run");
		return state;
	}
	precedes(first: string, second: string) {
		const row = this.db
			.prepare(
				"SELECT (SELECT max(id) FROM events WHERE run=?) < (SELECT min(id) FROM events WHERE run=?) AS earlier",
			)
			.get(first, second);
		return row?.earlier === 1;
	}
	runs(order: "started" | "updated" = "started") {
		return this.db
			.prepare(
				order === "updated"
					? "SELECT run FROM events GROUP BY run ORDER BY max(id)"
					: "SELECT run FROM events GROUP BY run ORDER BY min(id)",
			)
			.all()
			.map((r) => String(r.run));
	}
	append(entry: RecordEntry, run = this.job.run) {
		if (!this.lock || !this.key) throw new Error("Checkpoint is read-only");
		const e = entry.event;
		const retained = e.type === "acquired" && e.item.retained !== false;
		if (retained && !intact(this.job.store, e.item))
			throw new Error("Cannot commit an artifact without an intact blob");
		if (e.type === "acquired" && !retained && !this.agentStore)
			throw new Error("Acquisition without retention requires an agent store");
		const db = this.db;
		const encoded = sealCheckpoint(this.key, run, JSON.stringify(entry));
		this.transaction(() => {
			const insert = db.prepare("INSERT INTO events(run,record) VALUES(?,?)");
			insert.setReadBigInts(true);
			const { lastInsertRowid } = insert.run(run, encoded);
			if (retained)
				db.prepare("INSERT OR IGNORE INTO blob_hashes_v1 VALUES(?)").run(
					e.item.hash,
				);
			db.prepare("UPDATE blob_index_v1 SET event_id=?").run(lastInsertRowid);
		});
	}
	export(run = this.job.run) {
		checkJob({ store: this.job.store, run });
		const folder = directory(join(this.job.store, "runs", run));
		const dest = join(folder, "manifest.jsonl");
		const tmp = `${dest}.part`;
		const fd = openSync(tmp, "w", 0o600);
		try {
			for (const entry of this.records(run))
				writeFileSync(fd, `${JSON.stringify(displayEvent(entry))}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, dest);
	}
}
