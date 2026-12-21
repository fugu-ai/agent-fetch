import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { blobPath, Journal } from "../dist/collector/store.js";

const archive = "https://archive.example.org";
const files = "https://files.example.org";
const wireCap = 128;
const aggregate = { maxRequests: 12, maxBytes: 280 };
const robotsBytes = Buffer.byteLength("User-agent: *\nDisallow:\n");
const csv = (path) => `name,count\n${path},7\n`;

function lines(path) {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function until(read, context) {
	const deadline = performance.now() + 6000;
	do {
		const found = await read();
		if (found) return found;
		await wait(10);
	} while (performance.now() < deadline);
	assert.fail(`Timed out waiting for ${context}`);
}

function workspace(t, limits = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "af-agent-mcp-"));
	const store = join(cwd, "store");
	const children = [];
	t.after(async () => {
		for (const { child, closed } of children) {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await closed;
		}
		rmSync(cwd, { recursive: true, force: true });
	});
	const traced = () => lines(join(cwd, "wire.jsonl"));
	return {
		store,
		traced,
		requests: () => traced().filter(({ event }) => event === "request"),
		release: (name) => writeFileSync(join(cwd, `release-${name}.csv`), ""),
		start(phase = "normal", overrides = {}) {
			const policy = join(cwd, `policy-${children.length}.json`);
			writeFileSync(
				policy,
				JSON.stringify({
					version: 1,
					store,
					origins: [archive, files],
					delayMs: 0,
					timeoutMs: 25_000,
					requestTimeoutMs: 24_000,
					maxWireBytes: wireCap,
					aggregate,
					...limits,
					...overrides,
				}),
			);
			const child = spawn(
				process.execPath,
				[
					"--import",
					join(import.meta.dirname, "fixtures/agent-mcp.js"),
					join(import.meta.dirname, "../dist/cli.js"),
					"mcp",
					"--policy",
					policy,
				],
				{ cwd, env: { ...process.env, AGENT_MCP_FIXTURE: phase } },
			);
			const closed = once(child, "close");
			children.push({ child, closed });
			const frames = [];
			let stderr = "";
			child.stderr.setEncoding("utf8").on("data", (chunk) => {
				stderr += chunk;
			});
			child.stdin.on("error", (error) => {
				if (error.code !== "EPIPE") throw error;
			});
			createInterface({ input: child.stdout }).on("line", (line) =>
				frames.push(JSON.parse(line)),
			);
			function send(method, params, id) {
				child.stdin.write(
					`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
				);
			}
			function response(id) {
				return until(() => {
					const frame = frames.find((message) => message.id === id);
					if (!frame) assert.equal(child.exitCode, null, stderr);
					return frame;
				}, `response ${id}`);
			}
			let counter = 0;
			function call(name, args = {}, progressToken) {
				const id = ++counter;
				send(
					"tools/call",
					{
						name,
						arguments: args,
						_meta: progressToken === undefined ? undefined : { progressToken },
					},
					id,
				);
				return id;
			}
			async function result(id) {
				const reply = await response(id);
				assert.ok(reply.result?.structuredContent, JSON.stringify(reply));
				return reply.result.structuredContent;
			}
			return {
				child,
				closed,
				frames,
				send,
				response,
				call,
				result,
				stderr: () => stderr,
				tool: (name, args) => result(call(name, args)),
				cancel: (requestId, reason) =>
					send("notifications/cancelled", { requestId, reason }),
				async initialize() {
					send(
						"initialize",
						{
							protocolVersion: "2025-11-25",
							capabilities: {},
							clientInfo: { name: "test", version: "1" },
						},
						"initialize",
					);
					assert.ok((await response("initialize")).result, stderr);
					send("notifications/initialized", {});
				},
				async close() {
					child.stdin.end();
					const [code, signal] = await closed;
					assert.deepEqual([code, signal], [0, null], stderr);
				},
			};
		},
	};
}

const urls = (name) => ({ url: `${archive}/${name}.csv` });
const runRef = ({ latest }) => ({ run: latest.run });
const idle = (client) =>
	until(async () => {
		const status = await client.tool("capabilities");
		return status.active === false && status;
	}, "acquisition slot to be released");

test("agent stdio follows a same-origin rules redirect and applies the result to the original site", async (t) => {
	const box = workspace(t);
	const client = box.start("rules-redirect");
	await client.initialize();
	const report = await client.tool("collect", {
		seeds: [urls("first").url, urls("blocked").url],
	});
	assert.deepEqual(
		box.requests().map((r) => r.path),
		["/robots.txt", "/media/rules.txt", "/first.csv"],
	);
	assert.equal(report.acquired, 1);
	assert.equal(report.requests, 3);
	const snapshot = await client.tool("inspect", { run: report.run });
	assert.ok(snapshot.evidence.some((g) => g.reason === "ROBOTS_DENIED"));
	assert.equal((await idle(client)).budget.requests, 3);
	await client.close();
});

test("agent stdio services control frames and cancels a transfer after a committed item", {
	timeout: 20_000,
}, async (t) => {
	const box = workspace(t);
	const client = box.start("hold");
	await client.initialize();
	client.send("tools/list", {}, "tools");
	const { tools } = (await client.response("tools")).result;
	assert.deepEqual(tools.map(({ name }) => name).sort(), [
		"capabilities",
		"collect",
		"fetch",
		"inspect",
		"read",
		"resume",
		"verify",
	]);
	const firstToken = "collect-progress";
	const first = client.call(
		"collect",
		{
			seeds: [urls("first").url, urls("held").url, urls("never").url],
		},
		firstToken,
	);
	const second = client.call("fetch", urls("unexpected"));
	assert.deepEqual(await client.result(second), { error: "BUSY" });
	assert.equal((await client.response(second)).result.isError, true);
	await until(
		() => box.requests().find(({ path }) => path === "/held.csv"),
		"held response",
	);
	const progress = await until(
		() =>
			client.frames.find(
				({ method, params }) =>
					method === "notifications/progress" &&
					params.progressToken === firstToken,
			),
		"MCP progress",
	);
	assert.ok(
		Number.isSafeInteger(progress.params.progress) &&
			progress.params.progress >= 0,
	);
	const status = await client.tool("capabilities");
	const ref = runRef(status);
	assert.equal(status.active, true);
	assert.equal(status.budget.requests, 3);
	assert.equal(status.budget.reservedBytes, wireCap);
	assert.equal(
		status.budget.remainingBytes,
		aggregate.maxBytes - status.budget.bytes - wireCap,
	);
	const active = await client.tool("inspect", ref);
	assert.equal(active.pending, 2);
	assert.equal(active.items.length, 1);
	assert.equal(active.stoppedBy, null);
	for (const [name, args] of [
		["collect", { seeds: [urls("unexpected").url] }],
		["resume", ref],
		["verify", ref],
		["read", { artifact: active.items[0].artifact, format: "raw" }],
	])
		assert.deepEqual(await client.tool(name, args), { error: "BUSY" }, name);

	// A run reference is not an MCP request ID.
	client.cancel(ref.run);
	assert.equal((await client.tool("capabilities")).active, true);
	const reason = "private cancellation reason";
	client.cancel(first, reason);
	client.cancel(first, reason);
	const stopped = await idle(client);
	assert.equal(stopped.budget.requests, status.budget.requests);
	assert.equal(stopped.budget.reservedBytes, 0);
	assert.deepEqual(runRef(stopped), ref);
	const interrupted = await client.tool("inspect", ref);
	assert.equal(interrupted.stoppedBy, "INTERRUPTED");
	assert.equal(interrupted.coverage, "PARTIAL");
	assert.equal(interrupted.pending, 2);
	assert.equal(interrupted.items.length, 1);
	assert.deepEqual(
		box.requests().map(({ path }) => path),
		["/robots.txt", "/first.csv", "/held.csv"],
	);
	assert.deepEqual(readdirSync(join(box.store, "staging")), []);
	const page = await client.tool("read", {
		artifact: interrupted.items[0].artifact,
		format: "raw",
	});
	assert.equal(
		Buffer.from(page.base64, "base64").toString(),
		csv("/first.csv"),
	);
	const manifest = lines(join(box.store, "runs", ref.run, "manifest.jsonl"));
	assert.equal(
		manifest.filter(
			({ type, url }) => type === "response" && url === urls("held").url,
		).length,
		1,
	);

	const later = client.call("fetch", urls("next"));
	await until(
		() => box.requests().find(({ path }) => path === "/next.csv"),
		"later response",
	);
	client.cancel(first, reason);
	assert.equal((await client.tool("capabilities")).active, true);
	box.release("next");
	const result = await client.result(later);
	assert.equal(result.acquisition, "complete");
	assert.notEqual(result.run, ref.run);
	client.cancel(later, reason);
	assert.equal(
		(await client.tool("verify", { run: result.run })).verifiedComplete,
		true,
	);
	await client.close();
	assert.ok(!client.frames.some(({ id }) => id === first));
	assert.ok(!JSON.stringify(client.frames).includes(reason));
	assert.ok(!client.stderr().includes(reason));
});

test("agent stdio cancels a pacing wait before creating the next reservation", {
	timeout: 15_000,
}, async (t) => {
	const box = workspace(t, { delayMs: 20_000 });
	const client = box.start("pacing");
	await client.initialize();
	const id = client.call("fetch", urls("never"));
	await until(
		() => box.traced().find(({ event }) => event === "pacing"),
		"pacing wait after robots",
	);
	const before = await client.tool("capabilities");
	assert.equal(before.active, true);
	assert.equal(before.budget.requests, 1);
	assert.equal(before.budget.reservedBytes, 0);
	client.cancel(id);
	const after = await idle(client);
	assert.deepEqual(after.budget, before.budget);
	const state = await client.tool("inspect", runRef(after));
	assert.equal(state.stoppedBy, "INTERRUPTED");
	assert.equal(state.pending, 1);
	assert.deepEqual(
		box.requests().map(({ path }) => path),
		["/robots.txt"],
	);
	await client.close();
	assert.ok(!client.frames.some((frame) => frame.id === id));
});

for (const reason of ["INTERRUPTED", "TIME_BUDGET"]) {
	test(`agent stdio releases its slot after ${reason} while DNS is pending`, {
		timeout: 15_000,
	}, async (t) => {
		const deadline = reason === "TIME_BUDGET";
		const box = workspace(t, deadline ? { timeoutMs: 1500 } : {});
		const client = box.start("hold-dns");
		await client.initialize();
		const id = client.call("fetch", urls("never"));
		await until(
			() => box.traced().find(({ event }) => event === "lookup-held"),
			"held DNS lookup",
		);
		if (deadline)
			assert.equal((await client.result(id)).acquisition, "pending");
		else client.cancel(id);

		const status = await idle(client);
		assert.equal(status.budget.requests, 1);
		assert.equal(status.budget.reservedBytes, 0);
		assert.equal(status.budget.bytes, 0);
		const stopped = await client.tool("inspect", runRef(status));
		assert.equal(stopped.stoppedBy, reason);
		assert.equal(stopped.pending, 1);
		assert.deepEqual(box.requests(), []);
		assert.deepEqual(readdirSync(join(box.store, "staging")), []);

		const next = await client.tool("fetch", { url: `${files}/next.csv` });
		assert.equal(next.acquisition, "complete");
		assert.equal(
			box.traced().some(({ event }) => event === "lookup-released"),
			false,
		);
		box.release("dns");
		await client.close();
		assert.deepEqual(
			box.requests().map(({ host, path }) => [host, path]),
			[
				["files.example.org", "/robots.txt"],
				["files.example.org", "/next.csv"],
			],
		);
		if (!deadline) assert.ok(!client.frames.some((frame) => frame.id === id));
	});
}

test("agent stdio keeps a commit when cancellation wins before the reply", {
	timeout: 15_000,
}, async (t) => {
	const box = workspace(t);
	const client = box.start("commit-hold");
	await client.initialize();
	const id = client.call("fetch", urls("first"));
	await until(
		() => box.traced().find(({ event }) => event === "commit"),
		"held commit",
	);
	const ref = runRef(await client.tool("capabilities"));
	client.cancel(id);
	assert.deepEqual(await client.tool("fetch", urls("never")), {
		error: "BUSY",
	});
	const committed = await client.tool("inspect", ref);
	assert.equal(committed.pending, 0);
	assert.equal(committed.items.length, 1);
	box.release("commit");
	await idle(client);
	assert.equal((await client.tool("verify", ref)).verifiedComplete, true);
	await client.close();
	assert.ok(!client.frames.some((frame) => frame.id === id));
});

for (const method of ["disconnect", "SIGTERM"]) {
	test(`agent stdio ${method} settles the active transfer and requires explicit resume`, {
		timeout: 15_000,
	}, async (t) => {
		const box = workspace(t);
		const client = box.start("hold");
		await client.initialize();
		const id = client.call("fetch", urls("held"));
		await until(
			() => box.requests().find(({ path }) => path === "/held.csv"),
			"held response",
		);
		const inFlight = await client.tool("capabilities");
		assert.equal(inFlight.budget.reservedBytes, wireCap);
		const ref = runRef(inFlight);
		if (method === "SIGTERM") {
			assert.equal(client.child.kill(method), true);
			assert.deepEqual(await client.closed, [143, null], client.stderr());
		} else await client.close();
		assert.ok(!client.frames.some((frame) => frame.id === id));
		assert.deepEqual(readdirSync(join(box.store, "staging")), []);
		const restarted = box.start();
		await restarted.initialize();
		const before = await restarted.tool("inspect", ref);
		assert.equal(before.stoppedBy, "INTERRUPTED");
		assert.equal(before.pending, 1);
		assert.deepEqual(before.items, []);
		const { budget } = await restarted.tool("capabilities");
		assert.equal(budget.reservedBytes, 0);
		assert.equal(budget.requests, inFlight.budget.requests);
		assert.deepEqual(
			box.requests().map(({ path }) => path),
			["/robots.txt", "/held.csv"],
		);
		const resumed = await restarted.tool("resume", ref);
		assert.equal(resumed.pending, 0);
		assert.equal((await restarted.tool("verify", ref)).verifiedComplete, true);
		assert.deepEqual(
			box.requests().map(({ path }) => path),
			["/robots.txt", "/held.csv", "/held.csv"],
		);
		await restarted.close();
	});
}

test("agent stdio deadline settles the transfer and leaves no time for resume", {
	timeout: 15_000,
}, async (t) => {
	const box = workspace(t, { timeoutMs: 1500 });
	const client = box.start("hold");
	await client.initialize();
	const expired = await client.tool("fetch", urls("held"));
	assert.equal(expired.acquisition, "pending");
	assert.equal(expired.reason, "TIME_BUDGET");
	const ref = { run: expired.run };
	const stopped = await client.tool("inspect", ref);
	assert.equal(stopped.stoppedBy, "TIME_BUDGET");
	assert.equal(stopped.pending, 1);
	const before = await client.tool("capabilities");
	assert.equal(before.active, false);
	assert.equal(before.budget.reservedBytes, 0);
	const resumed = await client.tool("resume", ref);
	assert.equal(resumed.stoppedBy, "TIME_BUDGET");
	assert.equal(resumed.pending, 1);
	assert.deepEqual((await client.tool("capabilities")).budget, before.budget);
	assert.deepEqual(readdirSync(join(box.store, "staging")), []);
	assert.deepEqual(
		box.requests().map(({ path }) => path),
		["/robots.txt", "/held.csv"],
	);
	await client.close();
});

test("agent stdio recovery across durable boundaries is idle and idempotent", {
	timeout: 30_000,
}, async (t) => {
	for (const phase of ["reservation", "settlement", "publication", "commit"]) {
		await t.test(phase, async (t) => {
			const box = workspace(t);
			const client = box.start(phase);
			await client.initialize();
			client.call("fetch", urls("crash"));
			await until(() => box.traced().some((e) => e.event === "crash"), phase);
			assert.equal(client.child.kill("SIGKILL"), true);
			const exited = await Promise.race([
				client.closed,
				wait(6000, null, { ref: false }),
			]);
			assert.deepEqual(
				exited,
				[null, "SIGKILL"],
				JSON.stringify({
					stderr: client.stderr(),
					frames: client.frames,
					trace: box.traced(),
				}),
			);
			const db = new Journal({ store: box.store, run: "snapshot" });
			const [run] = db.runs();
			const prior = db.load(run);
			db.close();
			const reserved = phase === "reservation";
			const committed = phase === "commit";
			const lostBytes =
				robotsBytes +
				(reserved ? wireCap : Buffer.byteLength(csv("/crash.csv")));
			assert.equal(prior.active?.limit ?? 0, reserved ? wireCap : 0);
			assert.equal(prior.items.length, committed ? 1 : 0);
			assert.equal(prior.bytes, reserved ? robotsBytes : lostBytes);
			const hash = createHash("sha256").update(csv("/crash.csv")).digest("hex");
			assert.equal(
				existsSync(blobPath(box.store, hash)),
				["publication", "commit"].includes(phase),
			);
			const priorRequests = box.requests();
			assert.equal(priorRequests.length, reserved ? 1 : 2);

			// Reservation recovery also reconciles charges from an older policy.
			const restarted = box.start(
				"normal",
				reserved ? { maxDocuments: 17 } : {},
			);
			await restarted.initialize();
			assert.deepEqual(box.requests(), priorRequests);
			const fresh = await restarted.tool("fetch", {
				url: `${files}/fresh.csv`,
			});
			assert.equal(fresh.acquisition, "complete");
			assert.notEqual(fresh.run, run);
			const freshManifest = lines(
				join(box.store, "runs", fresh.run, "manifest.jsonl"),
			);
			const request = freshManifest.find(
				({ type, url }) => type === "request" && url === `${files}/fresh.csv`,
			);
			assert.equal(
				request.limit,
				Math.min(wireCap, aggregate.maxBytes - lostBytes - robotsBytes),
			);
			const { budget } = await restarted.tool("capabilities");
			assert.deepEqual(budget, {
				requests: 4,
				bytes: lostBytes + robotsBytes + Buffer.byteLength(csv("/fresh.csv")),
				reservedBytes: 0,
				remainingRequests: aggregate.maxRequests - 4,
				remainingBytes:
					aggregate.maxBytes -
					lostBytes -
					robotsBytes -
					Buffer.byteLength(csv("/fresh.csv")),
			});
			assert.deepEqual(readdirSync(join(box.store, "staging")), []);
			await restarted.close();

			const afterRequests = box.requests();
			const reopened = box.start();
			await reopened.initialize();
			assert.deepEqual((await reopened.tool("capabilities")).budget, budget);
			const snapshot = await reopened.tool("inspect", { run });
			assert.equal(snapshot.items.length, committed ? 1 : 0);
			assert.equal(snapshot.pending, committed ? 0 : 1);
			assert.equal(snapshot.bytes, lostBytes);
			if (committed) {
				const { artifact } = snapshot.items[0];
				const page = await reopened.tool("read", { artifact, format: "raw" });
				assert.equal(
					Buffer.from(page.base64, "base64").toString(),
					csv("/crash.csv"),
				);
			}
			if (reserved) {
				const entries = lines(join(box.store, "runs", run, "manifest.jsonl"));
				const interruptions = entries.filter(
					({ type, error }) => type === "response" && error === "INTERRUPTED",
				);
				assert.equal(interruptions.length, 1);
				assert.equal(interruptions[0].bytes, wireCap);
			}
			assert.deepEqual(box.requests(), afterRequests);
			await reopened.close();
		});
	}
});

test("a blocked inspection cannot prevent ping or cancellation", {
	timeout: 15000,
}, async (t) => {
	const box = workspace(t);
	const client = box.start("replay-hold");
	await client.initialize();
	const id = client.call("inspect", { run: "absent" });
	await until(
		() => box.traced().some((e) => e.event === "replaying"),
		"held journal replay",
	);
	client.cancel(id);
	client.send("ping", {}, "ping");
	assert.deepEqual((await client.response("ping")).result, {});
	assert.equal(
		box.traced().some((e) => e.event === "resumed"),
		false,
	);
	box.release("replay");
	assert.equal((await client.tool("capabilities")).latest, null);
	await client.close();
	assert.equal(
		client.frames.some((frame) => frame.id === id),
		false,
	);
});

test("hard interruption during pacing charges the wait once without a new request", {
	timeout: 15000,
}, async (t) => {
	const box = workspace(t, { delayMs: 20000 });
	const client = box.start("pacing");
	await client.initialize();
	client.call("fetch", urls("never"));
	await until(
		() => box.traced().some((e) => e.event === "pacing"),
		"pacing wait",
	);
	const { latest, budget } = await client.tool("capabilities");
	const state = () => {
		const journal = new Journal({ store: box.store, run: latest.run });
		try {
			return journal.load();
		} finally {
			journal.close();
		}
	};
	const before = state().elapsed;
	await wait(150);
	assert.ok(client.child.kill("SIGKILL"));
	await client.closed;
	const restarted = box.start();
	await restarted.initialize();
	const after = state();
	assert.equal(after.stopped, "INTERRUPTED");
	assert.ok(after.elapsed >= before + 100);
	assert.ok(after.elapsed <= before + 20000);
	assert.deepEqual((await restarted.tool("capabilities")).budget, budget);
	assert.equal(state().elapsed, after.elapsed);
	assert.deepEqual(
		box.requests().map((r) => r.path),
		["/robots.txt"],
	);
	await restarted.close();
});
