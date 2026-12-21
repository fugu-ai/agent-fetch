import { canonicalPolicy } from "./config.js";
import { createHash, randomUUID } from "node:crypto";
import {
	openSync,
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
	readonly path: string;
	private fd: number;
	private digest = createHash("sha256");
	size = 0;
	constructor(private store: string) {
		super();
		this.path = join(directory(join(store, "staging")), `${randomUUID()}.part`);
		this.fd = openSync(this.path, "wx+", 0o600);
	}
	override _write(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (error?: Error | null) => void,
	) {
		try {
			let offset = 0;
			while (offset < chunk.length) {
				const n = writeSync(this.fd, chunk, offset);
				if (!n) throw new Error("Short write");
				offset += n;
			}
			this.digest.update(chunk);
			this.size += chunk.length;
		} catch (err) {
			done(err as Error);
			return;
		}
		done();
	}
	prefix() {
		const buf = Buffer.alloc(Math.min(8192, this.size));
		return buf.subarray(0, readSync(this.fd, buf, 0, buf.length, 0));
	}
	publish(meta: Omit<Artifact, "hash" | "bytes">, expected?: string) {
		if (!this.writableFinished || !this.size)
			throw new Error("Unfinished transfer");
		fsyncSync(this.fd);
		const item = { ...meta, hash: this.digest.digest("hex"), bytes: this.size };
		if (expected && expected !== item.hash) return;
		const dest = blobPath(this.store, item.hash);
		directory(join(dest, ".."));
		try {
			linkSync(this.path, dest);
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
		closeSync(this.fd);
		rmSync(this.path, { force: true });
	}
}

export class Journal {
	private db: DatabaseSync;
	private lock?: DatabaseSync;
	private readonly key?: Buffer;
	readonly startupReconciliation?: ReturnType<Journal["reconciliation"]>;
	constructor(
		readonly job: Job,
		write = false,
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
					"SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('events','checkpoint_v1')",
				)
				.all();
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
	private *artifactHashes(after: bigint) {
		for (const row of this.db
			.prepare("SELECT run,record FROM events WHERE id>? ORDER BY id")
			.iterate(after)) {
			const { event } = this.decode(String(row.run), row.record);
			if (event.type === "acquired") yield event.item.hash;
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
	append(entry: RecordEntry) {
		if (!this.lock || !this.key) throw new Error("Checkpoint is read-only");
		const run = this.job.run;
		const e = entry.event;
		if (e.type === "acquired" && !intact(this.job.store, e.item))
			throw new Error("Cannot commit an artifact without an intact blob");
		const db = this.db;
		const encoded = sealCheckpoint(this.key, run, JSON.stringify(entry));
		this.transaction(() => {
			const insert = db.prepare("INSERT INTO events(run,record) VALUES(?,?)");
			insert.setReadBigInts(true);
			const { lastInsertRowid } = insert.run(run, encoded);
			if (e.type === "acquired")
				db.prepare("INSERT OR IGNORE INTO blob_hashes_v1 VALUES(?)").run(
					e.item.hash,
				);
			db.prepare("UPDATE blob_index_v1 SET event_id=?").run(lastInsertRowid);
		});
	}
	export() {
		const folder = directory(join(this.job.store, "runs", this.job.run));
		const dest = join(folder, "manifest.jsonl");
		const tmp = `${dest}.part`;
		const fd = openSync(tmp, "w", 0o600);
		try {
			for (const entry of this.records(this.job.run))
				writeFileSync(fd, `${JSON.stringify(displayEvent(entry))}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, dest);
	}
}
