import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collect, inspect } from "@fugu-ai/agent-fetch/collector";
import { agentBudget, agentRun } from "../dist/collector/acquisition.js";
import { operatorPolicy } from "../dist/collector/operator.js";

const origin = "http://93.184.216.34";
const pdf = "%PDF-1.7";
const pdfBytes = Buffer.byteLength(pdf);
const robotsBytes = Buffer.byteLength("User-agent: *\nDisallow: /blocked\n");

function workspace(t) {
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-aggregate-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	return store;
}

function fixture(t) {
	const requests = [];
	t.mock.method(http.Agent.prototype, "createConnection", () => {
		return new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				const path = chunk.toString().split(" ")[1];
				requests.push(path);
				const robots = path === "/robots.txt";
				const redirect = path === "/redirect.pdf";
				const status = robots ? 404 : redirect ? 302 : 200;
				const body = robots || redirect ? "" : pdf;
				const location = redirect ? "Location: /target.pdf\r\n" : "";
				const length = body ? "" : "Content-Length: 0\r\n";
				done();
				this.push(
					`HTTP/1.1 ${status} OK\r\nConnection: close\r\nContent-Type: application/pdf\r\n${location}${length}\r\n${body}`,
				);
				this.push(null);
			},
		});
	});
	return { requests, store: workspace(t) };
}

function policy(store, options = {}) {
	return operatorPolicy({
		version: 1,
		store,
		origins: [origin],
		delayMs: 0,
		...options,
	});
}

function fetchTask(path = "/target.pdf") {
	return { kind: "fetch", url: origin + path };
}

test("aggregate request usage includes robots and redirects across runs and policy changes", async (t) => {
	const { store, requests } = fixture(t);
	const first = policy(store);
	const report = await agentRun(first, fetchTask("/redirect.pdf"));
	assert.equal(report.items.length, 1);
	assert.deepEqual(requests, ["/robots.txt", "/redirect.pdf", "/target.pdf"]);
	assert.deepEqual(agentBudget(first), {
		requests: 3,
		bytes: pdfBytes,
		reservedBytes: 0,
		remainingRequests: null,
		remainingBytes: null,
	});

	const capped = policy(store, { aggregate: { maxRequests: 3 } });
	const stopped = await agentRun(capped, fetchTask("/other.pdf"));
	assert.equal(stopped.stoppedBy, "AGGREGATE_EXHAUSTED");
	assert.equal(stopped.requests, 0);
	assert.equal(requests.length, 3);
	assert.equal(agentBudget(capped).remainingRequests, 0);
});

test("aggregate byte ceiling is shared across runs and bounds the next reservation", async (t) => {
	const { store, requests } = fixture(t);
	const operator = policy(store, { aggregate: { maxBytes: pdfBytes + 1 } });
	assert.equal((await agentRun(operator, fetchTask())).items.length, 1);
	assert.equal(agentBudget(operator).remainingBytes, 1);
	const stopped = await agentRun(operator, fetchTask("/other.pdf"));
	assert.equal(stopped.items.length, 0);
	assert.deepEqual(requests, [
		"/robots.txt",
		"/target.pdf",
		"/robots.txt",
		"/other.pdf",
	]);
	assert.equal(agentBudget(operator).bytes, pdfBytes + 1);
	assert.equal(agentBudget(operator).reservedBytes, 0);

	const exhausted = await agentRun(operator, fetchTask("/third.pdf"));
	assert.equal(exhausted.stoppedBy, "AGGREGATE_EXHAUSTED");
	assert.equal(exhausted.requests, 0);
	assert.equal(requests.length, 4);
});

test("resume rejects changed policy before dispatch and task overrides cannot expand policy", async (t) => {
	const { store, requests } = fixture(t);
	const operator = policy(store, {
		maxDepth: 1,
		maxDocuments: 2,
		maxRequests: 10,
	});
	const task = { kind: "collect", seeds: [origin], depth: 2 };
	await assert.rejects(async () => agentRun(operator, task));
	await assert.rejects(async () =>
		agentRun(operator, { ...task, depth: 0, maxDocuments: 3 }),
	);
	assert.equal(requests.length, 0);
	assert.equal(agentBudget(operator).requests, 0);

	const stopped = await agentRun(operator, fetchTask(), AbortSignal.abort());
	assert.equal(stopped.pending, 1);
	const changed = policy(store, {
		maxDepth: 1,
		maxDocuments: 2,
		maxRequests: 9,
	});
	await assert.rejects(
		async () => agentRun(changed, { kind: "resume", run: stopped.run }),
		/POLICY_MISMATCH/,
	);
	assert.equal(requests.length, 0);
	assert.equal(agentBudget(changed).requests, 0);

	const resumed = await agentRun(operator, {
		kind: "resume",
		run: stopped.run,
	});
	assert.equal(resumed.run, stopped.run);
	assert.equal(resumed.items.length, 1);
});

test("agent budget rejects a locked collector store", async (t) => {
	const { store, requests } = fixture(t);
	const job = { store, run: "locked" };
	const locked = await collect(
		{ seeds: [origin], origins: [origin], delayMs: 0 },
		{
			...job,
			signal: AbortSignal.abort(),
		},
	);
	await assert.rejects(async () => agentRun(policy(store), fetchTask()));
	assert.deepEqual(inspect(job), locked);
	assert.equal(requests.length, 0);
});

function child(store, phase, body) {
	const fixturePath = fileURLToPath(
		new URL("./fixtures/archive.js", import.meta.url),
	);
	const acquisition = new URL(
		"../dist/collector/acquisition.js",
		import.meta.url,
	).href;
	const operator = new URL("../dist/collector/operator.js", import.meta.url)
		.href;
	return spawnSync(
		process.execPath,
		[
			"--import",
			fixturePath,
			"--input-type=module",
			"--eval",
			`import { agentBudget, agentRun } from ${JSON.stringify(acquisition)};
		import { operatorPolicy } from ${JSON.stringify(operator)};
		const archive = "https://archive.example.org";
		const policy = operatorPolicy({
			version: 1, store: process.cwd(), origins: [archive, "https://files.example.org"], delayMs: 0,
			maxPageBytes: 128, maxBytes: ${robotsBytes + 64},
			aggregate: { maxBytes: 256 }
		});
		${body}`,
		],
		{
			cwd: store,
			env: { ...process.env, ARCHIVE_PHASE: phase },
			encoding: "utf8",
			timeout: 15_000,
		},
	);
}

test("a killed transfer charges its full reservation once on restart before a different run", (t) => {
	const store = workspace(t);
	const interrupted = child(
		store,
		"interrupt",
		`
		await agentRun(policy, { kind: "collect", seeds: ["https://files.example.org/2020/report.pdf"] });
	`,
	);
	assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr);

	const recovered = child(
		store,
		"normal",
		`
		const report = await agentRun(policy, { kind: "fetch", url: archive + "/table.csv" });
		console.log(JSON.stringify({ report, budget: agentBudget(policy) }));
	`,
	);
	assert.equal(recovered.status, 0, recovered.stderr);
	const { report, budget } = JSON.parse(recovered.stdout);
	assert.equal(report.items.length, 1);
	assert.equal(budget.requests, report.requests + 2);
	assert.equal(budget.bytes, report.bytes + robotsBytes + 64);
	assert.equal(budget.reservedBytes, 0);
	assert.equal(budget.remainingBytes, 256 - budget.bytes);

	const reopened = child(
		store,
		"normal",
		"console.log(JSON.stringify(agentBudget(policy)));",
	);
	assert.equal(reopened.status, 0, reopened.stderr);
	assert.deepEqual(JSON.parse(reopened.stdout), budget);
});

test("resume uses the stored plan and compares effective settings even for a transport-only change", async (t) => {
	const { store, requests } = fixture(t);
	const operator = policy(store, { maxDocuments: 5 });
	const stopped = await agentRun(
		operator,
		{ kind: "collect", seeds: [origin], depth: 0, maxDocuments: 1 },
		AbortSignal.abort(),
	);
	const resume = { kind: "resume", run: stopped.run };
	await assert.rejects(
		agentRun(policy(store, { maxDocuments: 5, httpcloak: true }), resume),
		/POLICY_MISMATCH/,
	);
	await assert.rejects(
		agentRun(operator, { ...resume, depth: 1 }),
		/Invalid resume/,
	);
	assert.deepEqual(requests, []);
	const resumed = await agentRun(
		policy(store, { maxDocuments: 5, aggregate: {} }),
		resume,
	);
	assert.equal(resumed.scope.maxDocuments, 1);
	assert.equal(resumed.scope.maxDepth, 0);
	assert.equal(resumed.items.length, 1);
	assert.equal(JSON.stringify(resumed).includes(store), false);
	assert.equal(Object.hasOwn(resumed.scope, "operator"), false);
});

test("one accounting pass selects validators only from the latest matching scope", (t) => {
	const store = workspace(t);
	const result = child(
		store,
		"normal",
		`
 const doc={kind:"fetch",url:"https://files.example.org/supplement.pdf"};
 const first=await agentRun(policy,doc);
 await agentRun(policy,{kind:"fetch",url:"https://files.example.org/guide.pdf"});
 const revisit=await agentRun(policy,doc);
 const refresh=await agentRun(policy,doc);
 console.log(JSON.stringify([first,revisit,refresh].map(r=>r.items[0])));
 `,
	);
	assert.equal(result.status, 0, result.stderr);
	const [first, revisit, refresh] = JSON.parse(result.stdout);
	assert.equal(first.status, 200);
	assert.equal(revisit.status, 304);
	assert.equal(revisit.hash, first.hash);
	assert.equal(revisit.validated, true);
	assert.equal(refresh.status, 200);
});
