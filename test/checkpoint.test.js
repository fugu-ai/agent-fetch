import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { collect, events, inspect, plan } from "@fugu-ai/agent-fetch/collector";
import { Journal } from "../dist/collector/store.js";

const origin = "https://example.org";
const secret = "checkpoint-query-value-113706";
const url = `${origin}/docs?token=${secret}%2B&x=1&x=2`;
const config = { seeds: [url], origins: [origin] };
function workspace(t) {
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-checkpoint-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	return { store, run: "test" };
}

test("checkpoint and live WAL conceal query values while replay preserves exact URLs", async (t) => {
	const job = workspace(t);
	const path = join(job.store, "collection.sqlite");
	const options = { ...job, signal: AbortSignal.abort() };
	const progress = events(config, options);
	try {
		const { value } = await progress.next();
		assert.equal(value.type, "start");
		assert.equal(readFileSync(path).includes(secret), false);
		assert.equal(readFileSync(`${path}-wal`).includes(secret), false);
	} finally {
		await progress.return();
	}
	const result = await collect(config, { ...options, resume: true });
	assert.equal(result.pending, 1);
	assert.equal(result.requests, 0);
	assert.deepEqual(inspect(job), result);
	const reader = new Journal(job);
	try {
		const state = reader.load();
		assert.deepEqual(state.policy.seeds, [url]);
		assert.deepEqual([...state.queue.keys()], [url]);
	} finally {
		reader.close();
	}
	assert.equal(readFileSync(path).includes(secret), false);
	assert.equal(
		readFileSync(join(job.store, "runs", job.run, "manifest.jsonl")).includes(
			secret,
		),
		false,
	);
});

test("the checkpoint key is private and missing or wrong keys prevent reads and writes", async (t) => {
	const job = workspace(t);
	const options = { ...job, signal: AbortSignal.abort() };
	await collect(config, options);
	const path = join(job.store, "collection.key");
	assert.equal(statSync(path).mode & 0o777, 0o600);
	const key = readFileSync(path);
	assert.equal(key.length, 32);

	rmSync(path);
	assert.throws(() => inspect(job), /checkpoint key/i);
	await assert.rejects(
		collect(config, { ...options, run: "another" }),
		/checkpoint key/i,
	);

	writeFileSync(path, Buffer.from(key.map((byte) => byte ^ 0xff)), {
		mode: 0o600,
	});
	assert.throws(() => inspect(job), /checkpoint key/i);
	await assert.rejects(
		collect(config, { ...options, run: "another" }),
		/checkpoint key/i,
	);
	writeFileSync(path, key);
	assert.equal(inspect(job).pending, 1);
	assert.throws(() => inspect({ ...job, run: "another" }), /unknown run/i);
});

test("an altered encrypted record fails authentication", async (t) => {
	const job = workspace(t);
	await collect(config, { ...job, signal: AbortSignal.abort() });
	const db = new DatabaseSync(join(job.store, "collection.sqlite"));
	try {
		const record = Buffer.from(
			db.prepare("SELECT record FROM events WHERE id=1").get().record,
		);
		record[record.length - 1] ^= 1;
		db.prepare("UPDATE events SET record=? WHERE id=1").run(record);
	} finally {
		db.close();
	}
	assert.throws(() => inspect(job), /checkpoint record/i);
});

test("legacy journals can be inspected and reject new or resumed writes", async (t) => {
	const job = workspace(t);
	const path = join(job.store, "collection.sqlite");
	const db = new DatabaseSync(path);
	try {
		db.exec(
			"CREATE TABLE events (id INTEGER PRIMARY KEY,run TEXT NOT NULL,record TEXT NOT NULL)",
		);
		db.prepare("INSERT INTO events(run,record) VALUES(?,?)").run(
			job.run,
			JSON.stringify({
				event: {
					type: "start",
					version: 1,
					policy: plan(config),
					map: false,
					next: [{ url, kind: "page", depth: 0 }],
				},
				at: new Date(0).toISOString(),
				elapsed: 0,
			}),
		);
	} finally {
		db.close();
	}
	assert.equal(inspect(job).pending, 1);
	await assert.rejects(
		collect(config, { ...job, resume: true }),
		/legacy.*checkpoint/i,
	);
	await assert.rejects(
		collect(config, { ...job, run: "another" }),
		/legacy.*checkpoint/i,
	);
	assert.equal(readFileSync(path).includes(secret), true);
});

test("unsafe key mode blocks replay until restored", async (t) => {
	const { chmodSync } = await import("node:fs");
	const job = workspace(t);
	await collect(config, { ...job, signal: AbortSignal.abort() });
	const path = join(job.store, "collection.key");
	chmodSync(path, 0o644);
	assert.throws(() => inspect(job), /checkpoint key/i);
	chmodSync(path, 0o600);
	assert.equal(inspect(job).pending, 1);
});

test("one source cannot be scheduled under conflicting roles", () => {
	assert.throws(
		() => plan({ ...config, feeds: [url + "#section"] }),
		/conflicting source roles/,
	);
});
test("legacy replay retains excess original references and flags ambiguous nested listings", (t) => {
	const job = workspace(t);
	const db = new DatabaseSync(join(job.store, "collection.sqlite"));
	const root = { url, kind: "page", depth: 0 };
	const next = ["first", "second", "empty"].map((name) => ({
		url: `${origin}/${name}`,
		kind: "page",
		depth: 1,
	}));
	const policy = plan({ ...config, maxDocuments: 1 });
	db.exec(
		"CREATE TABLE events(id INTEGER PRIMARY KEY, run TEXT NOT NULL, record TEXT NOT NULL)",
	);
	function append(event) {
		db.prepare("INSERT INTO events(run,record) VALUES(?,?)").run(
			job.run,
			JSON.stringify({ event, at: new Date(0).toISOString(), elapsed: 0 }),
		);
	}
	try {
		append({ type: "start", version: 1, policy, map: false, next: [root] });
		append({
			type: "discover",
			url,
			edges: next.map((w) => ({
				...w,
				parent: url,
				decision: "queued",
				method: "html",
			})),
			gaps: [],
			next,
		});
		for (const work of next.slice(0, 2))
			append({
				type: "acquired",
				url: work.url,
				item: {
					url: work.url,
					finalUrl: work.url,
					hash: "a".repeat(64),
					bytes: 12,
					validated: true,
				},
			});
		append({
			type: "discover",
			url: next[2].url,
			edges: [],
			gaps: [],
			next: [],
		});
	} finally {
		db.close();
	}
	const result = inspect(job);
	assert.equal(result.items.length, 2);
	assert.equal(result.acquisition, "PARTIAL");
	assert.equal(result.discovery, "UNKNOWN");
});
