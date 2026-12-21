import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { inspect } from "@fugu-ai/agent-fetch/collector";
import {
	agentBudget,
	agentRun,
	agentStatus,
} from "../dist/collector/acquisition.js";
import { operatorPolicy, taskPlan } from "../dist/collector/operator.js";
import { Journal, Stage } from "../dist/collector/store.js";

const pdf = "%PDF-1.4\nReport 2020\n%%EOF\n";

function workspace(t) {
	const store = mkdtempSync(join(tmpdir(), "agent-recovery-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	return store;
}

for (const failedEvent of ["response", "stop"]) {
	test(`a failed recovery ${failedEvent} blocks acquisitions until reconciliation succeeds`, async (t) => {
		const store = workspace(t);
		const origin = "http://93.184.216.34";
		const config = { version: 1, store, origins: [origin], delayMs: 0 };
		const old = operatorPolicy(config);
		const current = operatorPolicy({
			...config,
			aggregate: { maxBytes: 64, maxRequests: 3 },
		});
		const url = `${origin}/old.pdf`;
		const task = { kind: "fetch", url };
		const job = { store, run: "crashed" };
		const writer = new Journal(job, "agent");
		const at = new Date().toISOString();
		try {
			writer.append({
				at,
				elapsed: 1,
				event: {
					type: "start",
					version: 1,
					map: false,
					policy: { ...taskPlan(old, task), operator: old },
					next: [{ url, kind: "document", depth: 0 }],
				},
			});
			writer.append({
				at,
				elapsed: 2,
				event: {
					type: "request",
					url,
					purpose: "document",
					limit: 32,
					nextAt: Date.now(),
					deadline: Date.now() + 30000,
				},
			});
		} finally {
			writer.close();
		}
		writeFileSync(
			join(store, "staging", "10000000-0000-0000-0000-000000000000.part"),
			"partial body",
		);
		const append = Journal.prototype.append;
		const fault = t.mock.method(
			Journal.prototype,
			"append",
			function (entry, ...args) {
				if (entry.event.type === failedEvent)
					throw new Error("Injected journal write failure");
				return append.call(this, entry, ...args);
			},
		);

		await assert.rejects(
			agentRun(
				current,
				{ kind: "fetch", url: `${origin}/fresh.pdf` },
				AbortSignal.abort(),
			),
			/Injected journal write failure/,
		);
		const reader = new Journal(job);
		assert.deepEqual(reader.runs(), [job.run]);
		reader.close();
		assert.deepEqual(readdirSync(join(store, "staging")), []);
		const unsettled = failedEvent === "response";
		assert.deepEqual(agentStatus(current, true).budget, {
			requests: 1,
			bytes: unsettled ? 0 : 32,
			reservedBytes: unsettled ? 32 : 0,
			remainingBytes: 32,
			remainingRequests: 2,
		});
		fault.mock.restore();

		const fresh = await agentRun(
			current,
			{ kind: "fetch", url: `${origin}/fresh.pdf` },
			AbortSignal.abort(),
		);
		assert.equal(fresh.stoppedBy, "INTERRUPTED");
		assert.equal(fresh.requests, 0);
		assert.equal(inspect(job).stoppedBy, "INTERRUPTED");
		assert.equal(inspect(job).pending, 1);
		for (let attempt = 0; attempt < 2; attempt++) {
			assert.deepEqual(agentBudget(current), {
				requests: 1,
				bytes: 32,
				reservedBytes: 0,
				remainingBytes: 32,
				remainingRequests: 2,
			});
		}
	});
}

test("a task deadline settles the transfer and permanently preserves pending work", async (t) => {
	const store = workspace(t);
	const requests = [];
	const origin = "http://93.184.216.34";
	t.mock.method(http.Agent.prototype, "createConnection", () => {
		return new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				const path = chunk.toString().split(" ")[1];
				requests.push(path);
				done();
				if (path === "/robots.txt") {
					this.push("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
					this.push(null);
				} else {
					this.push(
						"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nContent-Type: application/pdf\r\n\r\n%PDF",
					);
				}
			},
		});
	});
	const operator = operatorPolicy({
		version: 1,
		store,
		origins: [origin],
		delayMs: 0,
		timeoutMs: 500,
		requestTimeoutMs: 5000,
	});
	const stopped = await agentRun(operator, {
		kind: "collect",
		seeds: [`${origin}/one.pdf`, `${origin}/two.pdf`],
	});
	assert.equal(stopped.stoppedBy, "TIME_BUDGET");
	assert.equal(stopped.elapsedMs, 500);
	assert.equal(stopped.pending, 2);
	assert.equal(stopped.reservedBytes, 0);
	assert.equal(stopped.items.length, 0);
	assert.equal(agentBudget(operator).bytes, 4);
	assert.deepEqual(requests, ["/robots.txt", "/one.pdf"]);
	assert.deepEqual(readdirSync(join(store, "staging")), []);
	for (let attempt = 0; attempt < 2; attempt++) {
		assert.deepEqual(
			await agentRun(operator, { kind: "resume", run: stopped.run }),
			stopped,
		);
	}
	assert.deepEqual(requests, ["/robots.txt", "/one.pdf"]);
});

test("a transfer that reaches its deadline during publication leaves no committed item", async (t) => {
	const store = workspace(t);
	const origin = "http://93.184.216.34";
	const now = performance.now.bind(performance);
	let offset = 0;
	t.mock.method(performance, "now", () => now() + offset);
	const publish = Stage.prototype.publish;
	t.mock.method(Stage.prototype, "publish", function (...args) {
		const item = publish.apply(this, args);
		offset += 5000;
		return item;
	});
	t.mock.method(http.Agent.prototype, "createConnection", () => {
		return new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				const path = chunk.toString().split(" ")[1];
				const robots = path === "/robots.txt";
				const body = robots ? "" : pdf;
				const status = robots ? "404 Not Found" : "200 OK";
				done();
				this.push(
					`HTTP/1.1 ${status}\r\nContent-Type: application/pdf\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
				);
				this.push(null);
			},
		});
	});
	const operator = operatorPolicy({
		version: 1,
		store,
		origins: [origin],
		delayMs: 0,
		timeoutMs: 1000,
	});
	const stopped = await agentRun(operator, {
		kind: "fetch",
		url: `${origin}/one.pdf`,
	});
	assert.equal(stopped.stoppedBy, "TIME_BUDGET");
	assert.equal(stopped.elapsedMs, 1000);
	assert.equal(stopped.pending, 1);
	assert.equal(stopped.items.length, 0);
	assert.equal(agentBudget(operator).bytes, Buffer.byteLength(pdf));
	const reader = new Journal({ store, run: stopped.run });
	const { stagingFiles, unreferencedBlobs } = reader.reconciliation();
	reader.close();
	assert.deepEqual(stagingFiles, []);
	assert.equal(unreferencedBlobs.length, 1);
});
