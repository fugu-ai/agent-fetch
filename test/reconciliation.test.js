import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { plan } from "@fugu-ai/agent-fetch/collector";
import { Journal, Stage, blobPath } from "../dist/collector/store.js";

const origin = "https://example.org";
const urls = [`${origin}/a.pdf`, `${origin}/b.pdf`];
const at = "2026-01-01T00:00:00.000Z";
const policy = plan({ seeds: urls, origins: [origin] });

function workspace(t) {
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-reconcile-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	return store;
}

function entry(event) {
	return { event, elapsed: 0, at };
}

function start(url) {
	return entry({
		type: "start",
		version: 1,
		policy,
		map: false,
		next: [{ url, kind: "document", depth: 0 }],
	});
}

async function publish(store, url, contents) {
	const stage = new Stage(store);
	try {
		const finished = once(stage, "finish");
		stage.end(contents);
		await finished;
		const item = stage.publish({ url, finalUrl: url, fetchedAt: at });
		return { item, stagingPath: stage.path };
	} finally {
		stage.dispose();
	}
}

function add(store, run, item) {
	const journal = new Journal({ store, run }, true);
	try {
		journal.append(start(item.url));
		journal.append(entry({ type: "acquired", url: item.url, item }));
	} finally {
		journal.close();
	}
}

function inventory(store) {
	const reader = new Journal({ store, run: "inspect" });
	try {
		return reader.reconciliation();
	} finally {
		reader.close();
	}
}

test("startup reports a published orphan and clears its stale stage, retaining all originals and shared references", async (t) => {
	const store = workspace(t);
	const { item: first } = await publish(store, urls[0], "%PDF-1.7\nshared");
	add(store, "first", first);
	const { item: second } = await publish(store, urls[1], "%PDF-1.7\nshared");
	add(store, "second", second);
	assert.equal(first.hash, second.hash);

	const data = "%PDF-1.7\ncrash after link";
	const { item: orphan, stagingPath } = await publish(store, urls[1], data);
	writeFileSync(stagingPath, data);
	const unrelated = join(store, "staging", "foreign.part");
	writeFileSync(unrelated, "unrelated");
	const report = {
		unreferencedBlobs: [orphan.hash],
		stagingFiles: [basename(stagingPath)],
	};
	assert.deepEqual(inventory(store), report);
	assert.equal(readFileSync(stagingPath, "utf8"), data);

	const writer = new Journal({ store, run: "recover" }, true);
	try {
		assert.deepEqual(writer.startupReconciliation, report);
		assert.deepEqual(writer.reconciliation(), { ...report, stagingFiles: [] });
		assert.equal(readFileSync(unrelated, "utf8"), "unrelated");
		assert.equal(readFileSync(blobPath(store, orphan.hash), "utf8"), data);
		assert.deepEqual(writer.load("first").items, [first]);
		assert.deepEqual(writer.load("second").items, [second]);
		writer.append(start(orphan.url));
		writer.append(entry({ type: "acquired", url: orphan.url, item: orphan }));
		assert.deepEqual(writer.reconciliation(), {
			unreferencedBlobs: [],
			stagingFiles: [],
		});
	} finally {
		writer.close();
	}
});

test("existing encrypted stores reconcile before and after one-time indexing", async (t) => {
	const store = workspace(t);
	const { item } = await publish(store, urls[0], "%PDF-1.7\nprior");
	add(store, "first", item);
	const { item: orphan } = await publish(store, urls[1], "%PDF-1.7\norphan");
	const db = new DatabaseSync(join(store, "collection.sqlite"));
	try {
		// Pre-index encrypted stores have the same event table and no digest index.
		db.exec("DROP TABLE blob_hashes_v1; DROP TABLE blob_index_v1");
		assert.deepEqual(inventory(store).unreferencedBlobs, [orphan.hash]);
		const indexed = db.prepare(
			"SELECT count(*) AS n FROM sqlite_schema WHERE name='blob_index_v1'",
		);
		assert.equal(indexed.get().n, 0);
		const writer = new Journal({ store, run: "next" }, true);
		try {
			assert.deepEqual(writer.startupReconciliation.unreferencedBlobs, [
				orphan.hash,
			]);
			assert.equal(indexed.get().n, 1);
		} finally {
			writer.close();
		}
		assert.deepEqual(inventory(store).unreferencedBlobs, [orphan.hash]);
	} finally {
		db.close();
	}
});

test("legacy inventory uses all plaintext runs without adding tables or deleting files", async (t) => {
	const store = workspace(t);
	const { item } = await publish(store, urls[0], "%PDF-1.7\nlegacy");
	const { item: orphan } = await publish(store, urls[1], "%PDF-1.7\norphan");
	const path = join(store, "collection.sqlite");
	const db = new DatabaseSync(path);
	try {
		db.exec(
			"CREATE TABLE events (id INTEGER PRIMARY KEY, run TEXT, record TEXT)",
		);
		const append = db.prepare("INSERT INTO events(run,record) VALUES(?,?)");
		append.run("earlier", JSON.stringify(start(item.url)));
		append.run(
			"earlier",
			JSON.stringify(entry({ type: "acquired", url: item.url, item })),
		);
		append.run("later", JSON.stringify(start(orphan.url)));
	} finally {
		db.close();
	}
	const original = readFileSync(path);
	assert.deepEqual(inventory(store).unreferencedBlobs, [orphan.hash]);
	assert.deepEqual(readFileSync(path), original);
	assert.equal(
		readFileSync(blobPath(store, orphan.hash), "utf8"),
		"%PDF-1.7\norphan",
	);
});

test("an index write failure rolls back the acquired event and leaves a reusable orphan", async (t) => {
	const store = workspace(t);
	const { item } = await publish(store, urls[0], "%PDF-1.7\nretry");
	const writer = new Journal({ store, run: "first" }, true);
	const db = new DatabaseSync(join(store, "collection.sqlite"));
	try {
		writer.append(start(item.url));
		const acquired = entry({ type: "acquired", url: item.url, item });
		db.exec(
			"CREATE TRIGGER fixture_fail BEFORE INSERT ON blob_hashes_v1 " +
				"BEGIN SELECT RAISE(ABORT, 'fixture index write failure'); END",
		);
		assert.throws(() => writer.append(acquired), /fixture index write failure/);
		assert.deepEqual(writer.load().items, []);
		assert.deepEqual(inventory(store).unreferencedBlobs, [item.hash]);
		db.exec("DROP TRIGGER fixture_fail");
		writer.append(acquired);
		assert.deepEqual(writer.load().items, [item]);
		assert.deepEqual(inventory(store).unreferencedBlobs, []);
	} finally {
		db.close();
		writer.close();
	}
});
test("historical normalized aliases remain comparable across resume, list and diff", async (t) => {
	const { collect, diff, list } = await import(
		"@fugu-ai/agent-fetch/collector"
	);
	const store = workspace(t);
	const job = { store, run: "before" };
	const { item } = await publish(store, urls[0], "%PDF-1.7");
	const journal = new Journal(job, true);
	const config = plan({ seeds: [urls[0]], origins: [origin] });
	try {
		const record = start(item.url);
		record.event.policy = {
			...config,
			origins: [origin, origin],
			seeds: [item.url, item.url],
		};
		journal.append(record);
		journal.append(entry({ type: "acquired", url: item.url, item }));
	} finally {
		journal.close();
	}
	const signal = AbortSignal.abort();
	await collect(config, { ...job, resume: true, signal });
	await collect(config, { store, run: "after", signal });
	assert.equal(list(store)[1].lastSuccessful, "before");
	assert.equal(diff(store, "before", "after").missing[0].reason, "ITEM_GAP");
});
