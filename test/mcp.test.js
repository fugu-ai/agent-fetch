import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, writeFileSync, rmSync } from "node:fs";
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
