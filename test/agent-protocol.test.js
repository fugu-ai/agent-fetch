import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { output } from "../dist/agent-mcp.js";

const cli =
	process.env.AGENT_FETCH_INSTALLED_CLI ??
	join(import.meta.dirname, "../dist/cli.js");
const mock = join(import.meta.dirname, "fixtures/archive.js");
const origin = "https://files.example.org";

function fixture(t, retainOriginals = true) {
	const cwd = mkdtempSync(join(tmpdir(), "agent-policy-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(
		join(cwd, "op.json"),
		JSON.stringify({
			version: 1,
			store: "private",
			origins: [origin],
			retainOriginals,
			delayMs: 0,
			output: { maxBytes: 2048, maxPreviewBytes: 8 },
		}),
	);
	return cwd;
}

test("agent policy cannot mix with locked startup or accept invalid settings", (t) => {
	const cwd = fixture(t);
	for (const flags of [
		["--store", "other"],
		["--run", "id"],
		["--config", "op.json"],
		[],
	]) {
		if (!flags.length)
			writeFileSync(join(cwd, "op.json"), '{"privateValue":"never-echo"}');
		const result = spawnSync(
			process.execPath,
			[cli, "mcp", "--policy", "op.json", ...flags],
			{ cwd, encoding: "utf8", input: "" },
		);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.doesNotMatch(result.stderr, /never-echo/);
		assert.equal(existsSync(join(cwd, "private")), false);
	}
});

test("backpressure pauses frames, drops optional updates and bounds stalled queues", () => {
	const stream = new EventEmitter();
	const frames = [];
	stream.write = (frame) => {
		assert.ok(Buffer.byteLength(frame) <= 2048);
		frames.push(JSON.parse(frame));
		return false;
	};
	const controller = new AbortController();
	const send = output(stream, 2048, controller);
	send({ id: 1 });
	send({ method: "progress" }, true);
	send({ id: 2, value: "😀".repeat(600) });
	send({ id: "x".repeat(3000) });
	assert.equal(frames.length, 1);
	stream.emit("drain");
	assert.equal(frames.length, 2);
	assert.equal(frames[1].result.structuredContent.error, "OUTPUT_LIMIT");
	stream.emit("drain");
	assert.equal(frames[2].id, null);
	for (let id = 0; id < 129; id++) send({ id });
	assert.equal(controller.signal.aborted, true);
	stream.emit("drain");
	assert.equal(frames.length, 3);
});

for (const retain of [true, false])
	test(`agent stdio fetch and evidence at minimum response cap, retention ${retain}`, {
		timeout: 12000,
	}, async (t) => {
		const cwd = fixture(t, retain);
		const child = spawn(
			process.execPath,
			["--import", mock, cli, "mcp", "--policy", "op.json"],
			{ cwd, stdio: ["pipe", "pipe", "inherit"] },
		);
		t.after(() => {
			if (child.exitCode === null) child.kill();
		});
		const lines = createInterface({ input: child.stdout })[
			Symbol.asyncIterator
		]();
		let next = 0;
		async function request(method, params, notify = false, customId) {
			const id = notify ? undefined : (customId ?? ++next);
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
			);
			if (notify) return;
			const { value } = await lines.next();
			assert.ok(value);
			assert.ok(Buffer.byteLength(value) + 1 <= 2048);
			assert.ok(!value.includes(origin));
			const response = JSON.parse(value);
			assert.equal(response.id, id);
			assert.ok(response.result);
			return response.result;
		}
		async function call(name, args = {}) {
			const result = await request("tools/call", { name, arguments: args });
			return result.structuredContent;
		}
		await request("initialize", { protocolVersion: "2025-11-25" });
		await request("notifications/initialized", {}, true);
		assert.equal((await request("tools/list")).tools.length, 7);
		const url = `${origin}/guide.pdf`;
		for (const args of [
			{ url, kind: "collect" },
			{ url, format: "bogus" },
			{ url, store: "x" },
		])
			assert.equal((await call("fetch", args)).error, "INVALID_ARGUMENTS");
		assert.equal((await call("capabilities")).latest, null);
		const item = await call("fetch", { url, format: "raw" });
		assert.equal(Buffer.from(item.base64, "base64").toString(), "%PDF-1.4");
		const { run, artifact } = item;
		const status = await call("capabilities");
		assert.equal(status.latest.run, run);
		assert.equal(status.active, false);
		assert.equal(status.operations.includes("collect"), retain);
		const inspection = await call("inspect", { run });
		assert.equal(inspection.items[0].hash, item.hash);
		if (retain) {
			const page = await call("read", {
				artifact,
				format: "raw",
				start: item.nextStart,
			});
			assert.match(Buffer.from(page.base64, "base64").toString(), /Guide/);
			assert.equal((await call("verify", { run })).verifiedComplete, true);
		} else {
			assert.equal(artifact, undefined);
			assert.equal(item.nextStart, null);
		}
		assert.deepEqual((await call("capabilities")).budget, status.budget);
		if (retain) {
			const collection = await call("collect", {
				seeds: [url, `${origin}/calendar.pdf`],
			});
			const args = { run: collection.run };
			const regular = await call("inspect", args);
			assert.equal(regular.items.length, 2);
			const long = await request(
				"tools/call",
				{ name: "inspect", arguments: args },
				false,
				'😀"'.repeat(50),
			);
			const part = long.structuredContent;
			assert.equal(part.items.length, 1);
			assert.ok(part.nextCursor);
			const rest = await call("inspect", { ...args, cursor: part.nextCursor });
			assert.deepEqual(
				[...part.items, ...rest.items].map((item) => item.hash),
				regular.items.map((item) => item.hash),
			);
		}
		const exit = once(child, "exit");
		child.stdin.end();
		assert.equal((await exit)[0], 0);
	});
