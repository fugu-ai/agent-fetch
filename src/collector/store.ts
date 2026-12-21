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
		if (!write) {
			db.exec("BEGIN");
			return;
		}
		try {
			// A separate SQLite write lock survives commits to the journal and is released by the OS on crash.
			this.lock = new DatabaseSync(join(store, "writer.sqlite"));
			this.lock.exec("BEGIN IMMEDIATE");
			db.exec(
				"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY,run TEXT NOT NULL,record TEXT NOT NULL); CREATE INDEX IF NOT EXISTS by_run ON events(run,id)",
			);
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
			.iterate(run))
			yield JSON.parse(String(row.record)) as RecordEntry;
	}
	load(run = this.job.run, optional = false) {
		const state = new State();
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
		this.db
			.prepare("INSERT INTO events(run,record) VALUES(?,?)")
			.run(this.job.run, JSON.stringify(entry));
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
