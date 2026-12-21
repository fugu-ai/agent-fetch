import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { agentRun, agentEvents } from "../dist/collector/acquisition.js";
import { operatorPolicy } from "../dist/collector/operator.js";
import { Journal, blobPath } from "../dist/collector/store.js";
import { agentSession } from "../dist/collector/session.js";

const origin = "http://93.184.216.34";
const original = "%PDF-1.7\nshared original\n";
const revised = "%PDF-1.7\nrevised original\n";

function fixture(t, respond = () => original) {
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-identity-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const requests = [];
	t.mock.method(http.Agent.prototype, "createConnection", () => {
		return new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				const path = chunk.toString().split(" ")[1];
				requests.push(path);
				const robots = path === "/robots.txt";
				Promise.resolve(robots ? "" : respond(path)).then((body) => {
					done();
					this.push(
						`HTTP/1.1 ${robots ? 404 : 200} OK\r\nConnection: close\r\nContent-Type: application/pdf\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
					);
					this.push(null);
				}, done);
			},
		});
	});
	const settings = {
		version: 1,
		store,
		origins: [origin],
		delayMs: 0,
		output: { maxItems: 1 },
	};
	return { settings, operator: operatorPolicy(settings), requests };
}

function collect(...paths) {
	return { kind: "collect", seeds: paths.map((path) => origin + path) };
}

function fetch(path) {
	return { kind: "fetch", url: origin + path };
}

function assertRaw(session, artifact, expected) {
	const page = session.read(artifact, 0, 5);
	assert.equal(page.nextStart, 5);
	const rest = session.read(artifact, page.nextStart);
	assert.equal(rest.nextStart, null);
	assert.equal(
		Buffer.concat([
			Buffer.from(page.base64, "base64"),
			Buffer.from(rest.base64, "base64"),
		]).toString(),
		expected,
	);
}

test("restart recovers a lost response and issues fresh artifact handles", async (t) => {
	const { settings, operator } = fixture(t);
	const session = agentSession(operator);
	assert.equal(session.capabilities().latest, null);
	await agentRun(operator, collect("/one.pdf", "/two.pdf"));
	const { run } = session.capabilities().latest;
	const {
		items: [item],
		nextCursor,
	} = session.inspect(run);
	assert.ok(nextCursor);
	assertRaw(session, item.artifact, original);

	const child = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
		import assert from "node:assert/strict";
		import { operatorPolicy } from ${JSON.stringify(new URL("../dist/collector/operator.js", import.meta.url).href)};
		import { agentSession } from ${JSON.stringify(new URL("../dist/collector/session.js", import.meta.url).href)};
		const { settings, run, item, nextCursor, original } = JSON.parse(process.argv[1]);
		const session = agentSession(operatorPolicy(settings));
		assert.equal(session.capabilities().latest.run, run);
		assert.equal(session.inspect(run, nextCursor).error, "INVALID_CURSOR");
		assert.equal(session.read(item.artifact).error, "INVALID_HANDLE");
		const fresh = session.inspect(run).items[0];
		assert.equal(fresh.hash, item.hash);
		assert.notEqual(fresh.artifact, item.artifact);
		assert.equal(Buffer.from(session.read(fresh.artifact).base64, "base64").toString(), original);
	`,
			JSON.stringify({ settings, run, item, nextCursor, original }),
		],
		{
			encoding: "utf8",
			timeout: 10_000,
		},
	);
	assert.ifError(child.error);
	assert.equal(child.status, 0, child.stderr);
});

test("duplicate bytes have distinct item handles and revisions preserve earlier originals", async (t) => {
	let body = original;
	const { operator } = fixture(t, () => body);
	const session = agentSession(operator);
	const { run } = await agentRun(operator, collect("/one.pdf", "/two.pdf"));
	const firstPage = session.inspect(run);
	assert.ok(firstPage.nextCursor);
	const first = firstPage.items[0];
	const second = session.inspect(run, firstPage.nextCursor).items[0];
	assert.equal(first.hash, second.hash);
	assert.notEqual(first.artifact, second.artifact);
	assertRaw(session, first.artifact, original);
	assertRaw(session, second.artifact, original);
	assert.equal(session.read(first.hash).error, "INVALID_HANDLE");
	assert.equal(session.read(`${origin}/one.pdf`).error, "INVALID_HANDLE");

	body = revised;
	const revision = await agentRun(operator, fetch("/one.pdf"));
	const updated = session.inspect(revision.run).items[0];
	assert.notEqual(updated.hash, first.hash);
	assert.equal(
		session.inspect(revision.run, firstPage.nextCursor).error,
		"INVALID_CURSOR",
	);
	assertRaw(session, updated.artifact, revised);
	assertRaw(session, first.artifact, original);
});

test("an inspection cursor stays on its original journal snapshot as items commit", async (t) => {
	const arrived = Promise.withResolvers();
	const release = Promise.withResolvers();
	const { operator } = fixture(t, (path) => {
		if (path !== "/three.pdf") return original + path;
		arrived.resolve();
		return release.promise;
	});
	const session = agentSession(operator);
	const acquisition = agentRun(
		operator,
		collect("/one.pdf", "/two.pdf", "/three.pdf"),
	);
	let run;
	let firstPage;
	try {
		await Promise.race([arrived.promise, acquisition]);
		run = session.capabilities().latest.run;
		firstPage = session.inspect(run);
		assert.equal(firstPage.items.length, 1);
		assert.ok(firstPage.nextCursor);
	} finally {
		release.resolve(`${original}/three.pdf`);
		await acquisition;
	}
	const oldSecond = session.inspect(run, firstPage.nextCursor);
	assert.equal(oldSecond.items.length, 1);
	assert.equal(oldSecond.acquired, 2);
	assert.equal(oldSecond.pending, 1);
	const oldGap = session.inspect(run, oldSecond.nextCursor);
	assert.deepEqual(oldGap.items, []);
	assert.equal(oldGap.evidence[0].reason, "PENDING");
	assert.equal(oldGap.nextCursor, null);

	const freshFirst = session.inspect(run);
	const freshSecond = session.inspect(run, freshFirst.nextCursor);
	assert.ok(freshSecond.nextCursor);
	const freshThird = session.inspect(run, freshSecond.nextCursor);
	assert.equal(freshThird.items.length, 1);
	assertRaw(session, freshThird.items[0].artifact, `${original}/three.pdf`);
	assert.equal(freshThird.nextCursor, null);
	assert.equal(freshSecond.items[0].hash, oldSecond.items[0].hash);
});

test("durable run lookup checks policy without network dispatch", async (t) => {
	const { settings, operator, requests } = fixture(t);
	const { run } = await agentRun(operator, fetch("/one.pdf"));
	const before = requests.length;
	const changed = agentSession(operatorPolicy({ ...settings, delayMs: 1 }));
	assert.equal(changed.capabilities().latest, null);
	assert.equal(changed.inspect(run).error, "POLICY_MISMATCH");
	assert.equal(changed.verify(run).error, "POLICY_MISMATCH");
	assert.equal(requests.length, before);
});

test("resuming an older run makes its durable reference discoverable before dispatch", async (t) => {
	const { operator, settings, requests } = fixture(t);
	const session = agentSession(operator);
	const first = await agentRun(
		operator,
		fetch("/first.pdf"),
		AbortSignal.abort(),
	);
	const second = await agentRun(
		operator,
		fetch("/second.pdf"),
		AbortSignal.abort(),
	);
	assert.equal(session.capabilities().latest.run, second.run);
	const resume = agentEvents(operator, { kind: "resume", run: first.run });
	try {
		assert.equal((await resume.next()).value.type, "resume");
		const status = session.capabilities();
		assert.equal(status.active, true);
		assert.equal(status.latest.run, first.run);
		assert.deepEqual(requests, []);
	} finally {
		await resume.return();
	}
	const other = operatorPolicy({ ...settings, delayMs: 1 });
	await agentRun(other, fetch("/other.pdf"), AbortSignal.abort());
	assert.equal(session.capabilities().latest.run, first.run);
	assert.equal(session.capabilities().active, false);
});

test("evicted references fail explicitly and cannot be exchanged between sessions or kinds", async (t) => {
	const { operator } = fixture(t);
	const { run } = await agentRun(
		operator,
		collect("/first.pdf", "/second.pdf"),
	);
	const session = agentSession(operator);
	const other = agentSession(operator);
	const first = session.inspect(run);
	const handle = first.items[0].artifact;
	assert.equal(other.read(handle).error, "INVALID_HANDLE");
	assert.equal(session.read(first.nextCursor).error, "INVALID_HANDLE");
	assert.equal(session.inspect(run, handle).error, "INVALID_CURSOR");
	assert.equal(session.inspect(run, null).error, "INVALID_CURSOR");
	assert.equal(session.read(run).error, "INVALID_HANDLE");
	for (let i = 0; i < 256; i++) session.inspect(run);
	assert.equal(session.inspect(run, first.nextCursor).error, "INVALID_CURSOR");
	assert.equal(session.read(handle).error, "INVALID_HANDLE");
	assertRaw(session, session.inspect(run).items[0].artifact, original);
});

test("reads recheck the committed original and metadata omits operator and target details", async (t) => {
	const { operator, settings, requests } = fixture(t);
	const session = agentSession(operator);
	const { run } = await agentRun(
		operator,
		fetch("/secret.pdf?token=sensitive"),
	);
	const page = session.inspect(run);
	const item = page.items[0];
	assertRaw(session, item.artifact, original);
	const before = requests.length;
	writeFileSync(blobPath(settings.store, item.hash), Buffer.alloc(item.bytes));
	assert.deepEqual(session.read(item.artifact), { error: "DAMAGED_ORIGINAL" });
	const result = session.verify(run);
	assert.equal(result.failed, 1);
	const metadata = JSON.stringify([session.capabilities(), page, result]);
	for (const value of [settings.store, origin, "secret.pdf", "sensitive"])
		assert.equal(metadata.includes(value), false);
	assert.equal(requests.length, before);
});

test("raw pages need their own committed association even when another run retains the same blob", async (t) => {
	const { operator, settings } = fixture(t);
	const session = agentSession(operator);
	const first = await agentRun(operator, fetch("/one.pdf"));
	const second = await agentRun(operator, fetch("/two.pdf"));
	const a = session.inspect(first.run).items[0];
	const b = session.inspect(second.run).items[0];
	assert.equal(a.hash, b.hash);
	const replay = t.mock.method(Journal.prototype, "snapshot");
	assertRaw(session, a.artifact, original);
	const db = new DatabaseSync(join(settings.store, "collection.sqlite"));
	try {
		db.prepare(
			"DELETE FROM events WHERE id=(SELECT max(id) FROM events WHERE run=?)",
		).run(first.run);
	} finally {
		db.close();
	}
	assert.equal(session.read(a.artifact).error, "INVALID_HANDLE");
	assertRaw(session, b.artifact, original);
	assert.equal(replay.mock.callCount(), 0);
});

test("the same run reference is unknown in another store", async (t) => {
	const { operator, settings } = fixture(t);
	const { run } = await agentRun(operator, fetch("/file.pdf"));
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-other-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const other = agentSession(operatorPolicy({ ...settings, store }));
	assert.equal(other.capabilities().latest, null);
	assert.equal(other.inspect(run).error, "UNKNOWN_RUN");
	assert.equal(other.verify(run).error, "UNKNOWN_RUN");
});

test("successive inspection pages reuse one bounded view and refresh from the journal", async (t) => {
	const { operator, settings } = fixture(t);
	const { run } = await agentRun(
		operator,
		collect("/a.pdf", "/b.pdf", "/c.pdf"),
	);
	const session = agentSession(operator);
	const reads = t.mock.method(Journal.prototype, "snapshot");
	const first = session.inspect(run);
	const second = session.inspect(run, first.nextCursor);
	const third = session.inspect(run, second.nextCursor);
	assert.equal(third.nextCursor, null);
	assert.equal(reads.mock.callCount(), 1);
	assertRaw(session, third.items[0].artifact, original);
	const refreshed = session.inspect(run);
	assert.equal(reads.mock.callCount(), 2);
	const db = new DatabaseSync(join(settings.store, "collection.sqlite"));
	try {
		db.prepare(
			"DELETE FROM events WHERE id=(SELECT max(id) FROM events WHERE run=?)",
		).run(run);
	} finally {
		db.close();
	}
	assert.equal(
		session.inspect(run, refreshed.nextCursor).error,
		"INVALID_CURSOR",
	);
});

test("an edited middle event invalidates cached inspection, including uncheckpointed WAL writes", async (t) => {
	const { operator, settings } = fixture(t);
	const { run } = await agentRun(
		operator,
		collect("/a.pdf", "/b.pdf", "/c.pdf"),
	);
	const session = agentSession(operator);
	const db = new DatabaseSync(join(settings.store, "collection.sqlite"));
	try {
		const first = session.inspect(run);
		db.prepare(
			"UPDATE events SET record=zeroblob(length(record)) WHERE id=(SELECT id FROM events WHERE run=? ORDER BY id LIMIT 1 OFFSET 2)",
		).run(run);
		assert.equal(
			session.inspect(run, first.nextCursor).error,
			"RUN_UNAVAILABLE",
		);
	} finally {
		db.close();
	}
});
