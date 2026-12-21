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
export function blobPath(store: string, hash: string) {
	if (!validHash(hash)) throw new Error("Invalid digest");
	return join(store, "blobs", "sha256", hash.slice(0, 2), hash);
}
export function intact(store: string, item: Artifact) {
	const hash = createHash("sha256");
	const buf = Buffer.alloc(65536);
	let bytes = 0;
	try {
		const fd = openSync(blobPath(store, item.hash), "r");
		try {
			for (;;) {
				const size = readSync(fd, buf);
				if (!size) break;
				bytes += size;
				if (bytes > item.bytes) return false;
				hash.update(buf.subarray(0, size));
			}
		} finally {
			closeSync(fd);
		}
		return bytes === item.bytes && hash.digest("hex") === item.hash;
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
			const staging = directory(join(store, "staging"));
			for (const name of readdirSync(staging))
				if (/^[0-9a-f-]{36}\.part$/.test(name)) rmSync(join(staging, name));
		} catch (e) {
			this.close();
			throw e;
		}
	}
	close() {
		this.lock?.close();
		this.db.close();
	}
	private *records(run: string) {
		for (const row of this.db
			.prepare("SELECT record FROM events WHERE run=? ORDER BY id")
			.iterate(run)) {
			if (!this.key) {
				if (typeof row.record !== "string")
					throw new Error("Invalid legacy checkpoint record");
				yield JSON.parse(row.record) as RecordEntry;
				continue;
			}
			let json: string;
			try {
				json = openCheckpoint(this.key, run, row.record);
			} catch {
				throw new Error("Checkpoint record authentication failed");
			}
			yield JSON.parse(json) as RecordEntry;
		}
	}
	load(run = this.job.run, optional = false) {
		const state = new State(!this.key);
		for (const entry of this.records(run)) state.apply(entry);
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
	runs() {
		return this.db
			.prepare("SELECT run FROM events GROUP BY run ORDER BY min(id)")
			.all()
			.map((r) => String(r.run));
	}
	append(entry: RecordEntry) {
		if (!this.lock || !this.key) throw new Error("Checkpoint is read-only");
		const run = this.job.run;
		const e = entry.event;
		if (e.type === "acquired" && !intact(this.job.store, e.item))
			throw new Error("Cannot commit an artifact without an intact blob");
		this.db
			.prepare("INSERT INTO events(run,record) VALUES(?,?)")
			.run(run, sealCheckpoint(this.key, run, JSON.stringify(entry)));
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
