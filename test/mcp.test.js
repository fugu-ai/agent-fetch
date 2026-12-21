import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	existsSync,
	readFileSync,
	writeFileSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("stdio rejects invalid and oversized frames and never runs a notification", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "af-tools-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(
		join(cwd, "job.json"),
		JSON.stringify({
			seeds: ["https://example.org"],
			origins: ["https://example.org"],
		}),
	);
	const request = (id, method, params = {}) =>
		JSON.stringify({ jsonrpc: "2.0", id, method, params });
	const input = [
		"{",
		"x".repeat(70000),
		request(1, "tools/list"),
		request(2, "initialize", {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "test", version: "1" },
		}),
		request(undefined, "notifications/initialized"),
		request(undefined, "tools/call", { name: "collect" }),
		request(3, "tools/call", {
			name: "read",
			arguments: { artifact: "../../job.json" },
		}),
		request(4, "ping"),
		"",
	].join("\n");
	const result = spawnSync(
		process.execPath,
		[
			join(import.meta.dirname, "../dist/cli.js"),
			"mcp",
			"--store",
			"data",
			"--config",
			"job.json",
			"--run",
			"test",
		],
		{ cwd, input, encoding: "utf8", timeout: 5000 },
	);
	assert.equal(result.status, 0, result.stderr);
	const messages = result.stdout
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(
		messages.map((m) => m.id),
		[null, null, 1, 2, 3, 4],
	);
	assert.equal(messages[0].error.code, -32700);
	assert.ok(messages[1].error);
	assert.ok(messages[2].error);
	assert.equal(messages[4].result.isError, true);
	assert.deepEqual(messages[5].result, {});
	assert.equal(existsSync(join(cwd, "data")), false);
});

test("tools bind issued handles to a matching job and keep original content separate from warnings", async (t) => {
	const { collectionTools } = await import("../dist/tools.js");
	const { Journal, Stage, blobPath } = await import(
		"../dist/collector/store.js"
	);
	const { plan } = await import("@fugu-ai/agent-fetch/collector");
	const { once } = await import("node:events");
	const store = mkdtempSync(join(tmpdir(), "af-tools-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const job = { store, run: "operator" };
	const url = "https://example.org/a.csv";
	const policy = plan({ origins: ["https://example.org"], seeds: [url] });
	const db = new Journal(job, true);
	const stage = new Stage(store);
	const original = Buffer.from(
		"id,text\n1,ab\u200bcd\n2,<span hidden>text</span>\n",
	);
	const at = new Date().toISOString();
	let item;
	try {
		const done = once(stage, "finish");
		stage.end(original);
		await done;
		item = stage.publish({ url, finalUrl: url, fetchedAt: at });
		db.append({
			at,
			elapsed: 0,
			event: {
				type: "start",
				version: 1,
				policy,
				map: false,
				next: [{ url, kind: "document", depth: 0 }],
			},
		});
		db.append({ at, elapsed: 0, event: { type: "acquired", url, item } });
	} finally {
		stage.dispose();
		db.close();
	}
	const signal = new AbortController().signal;
	const call = collectionTools(job, policy, signal);
	const ref = { job: (await call("collection", {})).job };
	for (const args of [
		{ origins: [] },
		{ store: "elsewhere" },
		{ run: "other" },
		{ transport: "other" },
		{ maxRequests: 1000 },
	]) {
		assert.equal(
			(await call("resume", { ...ref, ...args })).error,
			"INVALID_ARGUMENTS",
		);
	}
	const { artifact } = (await call("inspect", ref)).items[0];
	const other = collectionTools(job, { ...policy, maxBytes: 1 }, signal);
	const otherRef = { job: (await other("collection", {})).job };
	assert.equal((await other("inspect", otherRef)).error, "POLICY_MISMATCH");
	assert.equal((await other("read", { artifact })).error, "UNKNOWN_ARTIFACT");
	assert.equal(
		(await call("read", { artifact, limit: 8193 })).error,
		"INVALID_ARGUMENTS",
	);
	const page = await call("read", { artifact });
	assert.deepEqual(Buffer.from(page.base64, "base64"), original);
	assert.deepEqual(page.warnings, [
		"UNTRUSTED_CONTENT",
		"INVISIBLE_TEXT",
		"POSSIBLE_HIDDEN_TEXT",
	]);
	assert.equal((await call("resume", ref)).requests, 0);
	writeFileSync(blobPath(store, item.hash), Buffer.alloc(original.length));
	assert.equal((await call("verify", ref)).ok, false);
	assert.equal((await call("read", { artifact })).error, "DAMAGED_ORIGINAL");
});
test("canonical URL aliases do not lock an interrupted job out of its own tools", async (t) => {
	const { collectionTools } = await import("../dist/tools.js");
	const { plan } = await import("@fugu-ai/agent-fetch/collector");
	const store = mkdtempSync(join(tmpdir(), "af-tools-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const origin = "https://example.org";
	const policy = plan({
		origins: [origin, `${origin}/`],
		seeds: [origin, `${origin}/`],
		feeds: [`${origin}/feed`, `${origin}/feed#top`],
		expectedSha256: {
			"https://EXAMPLE.org/z": "a".repeat(64),
			"https://example.org/a": "b".repeat(64),
		},
	});
	const call = collectionTools(
		{ store, run: "aliases" },
		policy,
		AbortSignal.abort(),
	);
	const ref = { job: (await call("collection", {})).job };
	assert.equal((await call("collect", ref)).requests, 0);
	assert.equal((await call("inspect", ref)).pending, 2);
	const status = await call("verify", ref);
	assert.equal(status.ok, true);
	assert.equal(status.verifiedComplete, false);
	assert.equal(status.pending, 2);
	assert.equal(status.coverage, "PARTIAL");
	assert.ok(!JSON.stringify(status).includes(origin));
	assert.equal((await call("resume", ref)).pending, 2);
	assert.equal(JSON.stringify(plan(policy)), JSON.stringify(policy));
});

test("locked resume acquires the pending original and exposes its bytes", async (t) => {
	const { collect, plan } = await import("@fugu-ai/agent-fetch/collector");
	const store = mkdtempSync(join(tmpdir(), "af-tools-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const job = { store, run: "resume" };
	const origin = "https://archive.example.org";
	const policy = plan({ origins: [origin], seeds: [`${origin}/table.csv`] });
	await collect(policy, { ...job, signal: AbortSignal.abort() });

	const toolsUrl = new URL("../dist/tools.js", import.meta.url);
	const child = spawnSync(
		process.execPath,
		[
			"--import",
			join(import.meta.dirname, "fixtures/archive.js"),
			"--input-type=module",
			"--eval",
			`
				import { collectionTools } from ${JSON.stringify(toolsUrl.href)};
				const [job, policy] = JSON.parse(process.argv[1]);
				const call = collectionTools(job, policy, new AbortController().signal);
				const ref = { job: (await call("collection", {})).job };
				const before = await call("inspect", ref);
				const resumed = await call("resume", ref);
				const after = await call("inspect", ref);
				const { artifact } = after.items[0];
				const page = await call("read", { artifact });
				const verified = await call("verify", ref);
				console.log(JSON.stringify({ before, resumed, after, page, verified }));
			`,
			JSON.stringify([job, policy]),
		],
		{ cwd: store, encoding: "utf8", timeout: 5000 },
	);
	assert.equal(child.status, 0, child.stderr);
	const { before, resumed, after, page, verified } = JSON.parse(child.stdout);
	assert.equal(before.pending, 1);
	assert.deepEqual(before.items, []);
	assert.equal(resumed.requests, 2);
	assert.equal(resumed.pending, 0);
	assert.equal(resumed.acquired, 1);
	assert.equal(after.items.length, 1);
	assert.ok(
		!JSON.stringify({ resumed, after, page, verified }).includes(origin),
	);
	assert.equal(
		Buffer.from(page.base64, "base64").toString(),
		"year,count\n2024,7\n",
	);
	assert.equal(verified.verifiedComplete, true);
	const requests = readFileSync(join(store, "requests.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line).path);
	assert.deepEqual(requests, ["/robots.txt", "/table.csv"]);
});

test("inspection pages stay on the same snapshot until restarted", async (t) => {
	const { collectionTools } = await import("../dist/tools.js");
	const { Journal } = await import("../dist/collector/store.js");
	const { plan, collect } = await import("@fugu-ai/agent-fetch/collector");
	const store = mkdtempSync(join(tmpdir(), "af-tools-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const job = { store, run: "pages" };
	const policy = plan({
		origins: ["https://example.org"],
		seeds: Array.from({ length: 17 }, (_, i) => `https://example.org/${i}`),
	});
	await collect(policy, { ...job, signal: AbortSignal.abort() });
	const call = collectionTools(job, policy, AbortSignal.abort());
	const ref = { job: (await call("collection", {})).job };
	const first = await call("inspect", ref);
	assert.equal(first.nextStart, 16);
	const db = new Journal(job, true);
	try {
		db.append({
			at: new Date().toISOString(),
			elapsed: 1,
			event: {
				type: "discover",
				url: policy.seeds[0],
				edges: [],
				gaps: [],
				next: [],
			},
		});
	} finally {
		db.close();
	}
	const last = await call("inspect", { ...ref, start: first.nextStart });
	assert.equal(last.evidence.length, 1);
	assert.equal(last.pending, 17);
	assert.equal((await call("inspect", ref)).pending, 16);
});

test("SIGTERM releases a blocked MCP reply even when the client never drains", {
	timeout: 10000,
}, async (t) => {
	const { spawn } = await import("node:child_process");
	const { once } = await import("node:events");
	const cwd = mkdtempSync(join(tmpdir(), "af-tools-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(
		join(cwd, "job.json"),
		JSON.stringify({
			seeds: ["https://example.org"],
			origins: ["https://example.org"],
		}),
	);
	const child = spawn(
		process.execPath,
		[
			join(import.meta.dirname, "../dist/cli.js"),
			"mcp",
			"--config",
			"job.json",
			"--store",
			"unused",
			"--run",
			"test",
		],
		{ cwd, stdio: ["pipe", "pipe", "ignore"] },
	);
	t.after(() => child.kill("SIGKILL"));
	const exited = once(child, "exit");
	child.stdin.on("error", (error) => {
		if (!["EPIPE", "ECONNRESET"].includes(error.code)) throw error;
	});
	const send = (id, method, params = {}) =>
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
		);
	send(1, "initialize", { protocolVersion: "2025-11-25" });
	await once(child.stdout, "readable");
	child.stdout.read();
	send(undefined, "notifications/initialized");
	for (let i = 2; i < 1002; i++) send(i, "tools/list");
	// Wait until the client has stopped consuming output, then leave its pipe full.
	await once(child.stdout, "readable");
	await new Promise((resolve) => setTimeout(resolve, 250));
	child.kill("SIGTERM");
	assert.deepEqual(await exited, [143, null]);
});
