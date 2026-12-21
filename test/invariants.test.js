import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { plan } from "@fugu-ai/agent-fetch/collector";
import { Journal, Stage, blobPath } from "../dist/collector/store.js";
import { State, summary } from "../dist/collector/model.js";
import { processWork } from "../dist/collector/discover.js";

const site = "https://example.org";
const url = `${site}/`;
const policy = plan({ origins: [site], seeds: [url] });
function workspace(t) {
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-local-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	return store;
}
function apply(state, event) {
	state.apply({ event, at: new Date(0).toISOString(), elapsed: 0 });
}
function start(work) {
	const state = new State();
	apply(state, { type: "start", map: false, version: 1, policy, next: [work] });
	return state;
}
async function sample(t, kind, body, status = 200, headers = {}) {
	const work = { url, kind, depth: 0 };
	return processWork(
		start(work),
		workspace(t),
		{
			async fetch(_, stage) {
				stage.end(body);
				await once(stage, "finish");
				return { status, headers, url, fetchedAt: new Date(0).toISOString() };
			},
		},
		work,
	);
}
test("role and authority are independent of file extension", async (t) => {
	const event = await sample(
		t,
		"page",
		'<a href="https://other.example.org/f.pdf">external</a>',
	);
	assert.equal(event.edges[0].decision, "outside");
	assert.equal(event.next.length, 0);
	assert.equal(event.gaps[0].reason, "OUT_OF_SCOPE");
});
test("sitemap compression is transport for discovery, never a stored document", async (t) => {
	const event = await sample(
		t,
		"sitemap",
		gzipSync(
			"<urlset><url><loc>https://example.org/p.pdf</loc></url></urlset>",
		),
	);
	assert.equal(event.type, "discover");
	assert.equal(event.next[0].url, `${site}/p.pdf`);
});
test("unexpected documents cannot silently replace required structured listings", async (t) => {
	for (const kind of ["sitemap", "feed"]) {
		const event = await sample(t, kind, "%PDF-1.7");
		assert.equal(event.type, "gap");
	}
});
test("access restrictions have typed outcomes", async (t) => {
	assert.equal((await sample(t, "page", "Denied", 401)).reason, "LOGIN");
});
test("staged writes are exclusive, never clobbering and verified on reuse", async (t) => {
	const dir = workspace(t);
	const parts = [new Stage(dir), new Stage(dir)];
	try {
		for (const stage of parts) {
			assert.throws(() => stage.publish({}), /Unfinished/);
			stage.end("body");
			await once(stage, "finish");
		}
		const a = parts[0].publish({});
		const b = parts[1].publish({});
		assert.deepEqual(a, b);
		assert.equal(readFileSync(blobPath(dir, a.hash), "utf8"), "body");
	} finally {
		for (const part of parts) part.dispose();
	}
	assert.deepEqual(readdirSync(join(dir, "staging")), []);
});
test("one writer per store, read-only access stays available", (t) => {
	const job = { store: workspace(t), run: "one" };
	const first = new Journal(job, true);
	try {
		assert.throws(
			() => new Journal({ ...job, run: "two" }, true),
			/locked|busy/,
		);
		const reader = new Journal(job);
		reader.close();
	} finally {
		first.close();
	}
	new Journal(job, true).close();
});
test("failure before publication never leaves an artifact", async (t) => {
	const dir = workspace(t);
	const stage = new Stage(dir);
	stage.end("bytes");
	await once(stage, "finish");
	// Simulate an unavailable destination without depending on filesystem quota support.
	const { writeFileSync } = await import("node:fs");
	writeFileSync(join(dir, "blobs"), "occupied");
	assert.throws(() => stage.publish({}));
	stage.dispose();
	assert.deepEqual(readdirSync(join(dir, "staging")), []);
});
test("gap order cannot mask missing work, including after replay", () => {
	for (let mask = 0; mask < 64; mask++) {
		const refs = Array.from({ length: 6 }, (_, i) => ({
			url: `${site}/${i}`,
			kind: "page",
			depth: 1,
		}));
		const log = [{ type: "start", version: 1, policy, map: false, next: refs }];
		for (const [i, ref] of refs.entries())
			log.push({
				type: "gap",
				url: ref.url,
				reason: mask & (1 << i) ? "FAILED" : "EMPTY_FEED",
			});
		for (const sequence of [log, [log[0], ...log.slice(1).reverse()]]) {
			const state = new State();
			for (const event of structuredClone(sequence)) apply(state, event);
			assert.equal(state.coverage, mask ? "PARTIAL" : "UNKNOWN");
			assert.throws(() => apply(state, sequence[1]), /Invalid work/);
		}
	}
});
test("a reader snapshot cannot interrupt an active writer", (t) => {
	const job = { store: workspace(t), run: "ongoing" };
	const writer = new Journal(job, true);
	const reader = new Journal(job);
	try {
		assert.deepEqual(reader.runs(), []);
		writer.append({
			event: { type: "start", version: 1, policy, map: false, next: [] },
			at: new Date().toISOString(),
			elapsed: 0,
		});
		assert.deepEqual(reader.runs(), []);
		assert.deepEqual(writer.runs(), [job.run]);
	} finally {
		reader.close();
		writer.close();
	}
});

test("disk full during a staged write leaves no publishable data", async (t) => {
	const fs = (await import("node:fs")).default;
	const { syncBuiltinESMExports } = await import("node:module");
	const dir = workspace(t);
	const stage = new Stage(dir);
	const original = fs.writeSync;
	const mock = t.mock.method(fs, "writeSync", (...args) => {
		if (Buffer.isBuffer(args[1]) && args[1].equals(Buffer.from("disk fixture")))
			throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
		return original(...args);
	});
	syncBuiltinESMExports();
	try {
		const error = once(stage, "error");
		stage.end("disk fixture");
		const [failure] = await error;
		assert.equal(failure.code, "ENOSPC");
		assert.throws(() => stage.publish({}), /Unfinished/);
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
		stage.dispose();
	}
	assert.deepEqual(readdirSync(join(dir, "staging")), []);
	assert.deepEqual(readdirSync(dir), ["staging"]);
});

test("a journal cannot commit a reference without matching published bytes", (t) => {
	const writer = new Journal({ store: workspace(t), run: "missing" }, true);
	try {
		assert.throws(
			() =>
				writer.append({
					event: {
						type: "acquired",
						url,
						item: {
							url,
							finalUrl: url,
							hash: "0".repeat(64),
							bytes: 10,
							fetchedAt: new Date().toISOString(),
						},
					},
					at: new Date().toISOString(),
					elapsed: 10,
				}),
			/blob/,
		);
		assert.deepEqual(writer.runs(), []);
	} finally {
		writer.close();
	}
});

test("duplicate evidence and gap order do not change per-source coverage", () => {
	const work = { url, kind: "page", depth: 0 };
	const missing = { url, reason: "EMPTY_LISTING" };
	const known = { url, reason: "DEPTH_LIMIT" };
	let baseline;
	for (const gaps of [
		[missing, known],
		[known, missing, known],
	]) {
		const state = start(work);
		apply(state, { type: "discover", url, gaps, edges: [], next: [] });
		const report = summary("run", state);
		assert.equal(report.sources[0].coverage, "PARTIAL");
		assert.equal(report.sources[0].evidence.length, 2);
		if (baseline) assert.deepEqual(report.sources, baseline);
		baseline = report.sources;
	}
});
