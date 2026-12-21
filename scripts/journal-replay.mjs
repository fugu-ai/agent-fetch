// npm run build && node scripts/journal-replay.mjs
// Fresh local stores only. No external archive, DNS, or network access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdtempSync,
	mkdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agentRun, agentStatus } from "../dist/collector/acquisition.js";
import { checkpointKey, sealCheckpoint } from "../dist/collector/checkpoint.js";
import { operatorPolicy, taskPlan } from "../dist/collector/operator.js";
import { agentSession } from "../dist/collector/session.js";
import { Journal, blobPath } from "../dist/collector/store.js";

const origin = "https://example.org";
const body = Buffer.from("year,total\n2025,123\n");
const hash = createHash("sha256").update(body).digest("hex");
const samples = 5;

// Batch fixture inserts outside the timed region. Encrypt every record with
// the normal codec. Use one shared original to isolate journal cost from
// filesystem enumeration, disk capacity and transfer latency.
function seed(operator, runs, width) {
	const { store } = operator;
	const run = String(runs);
	const job = { store, run };
	new Journal(job, "agent").close();
	const path = blobPath(store, hash);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
	const key = checkpointKey(store);
	const file = join(store, "collection.sqlite");
	const db = new DatabaseSync(file);
	const at = new Date().toISOString();
	let events = 0;
	try {
		db.exec("BEGIN");
		const insert = db.prepare("INSERT INTO events(run,record) VALUES(?,?)");
		for (let r = 1; r <= runs; r++) {
			const id = String(r);
			const emit = (event) => {
				events++;
				insert.run(
					id,
					sealCheckpoint(key, id, JSON.stringify({ event, at, elapsed: 1 })),
				);
			};
			const urls = Array.from(
				{ length: width },
				(_, i) => `${origin}/${r}/${i}.csv`,
			);
			const task =
				width === 1
					? { kind: "fetch", url: urls[0] }
					: { kind: "collect", seeds: urls };
			const policy = { ...taskPlan(operator, task), operator };
			emit({
				type: "start",
				version: 1,
				map: false,
				policy,
				next: urls.map((url) => ({ url, kind: "document", depth: 0 })),
			});
			function hop(url, purpose, bytes) {
				emit({
					type: "request",
					url,
					purpose,
					limit: 1024,
					deadline: Date.now() + 5000,
					nextAt: 0,
				});
				emit({ type: "admission", url, purpose, hop: 0, decision: "approved" });
				emit({ type: "response", url, status: 200, bytes });
			}
			hop(`${origin}/robots.txt`, "robots", 0);
			emit({ type: "robots", origin, body: "", expires: 0, nextAt: 0 });
			for (const url of urls) {
				hop(url, "document", body.length);
				emit({
					type: "acquired",
					url,
					item: {
						url,
						finalUrl: url,
						status: 200,
						bytes: body.length,
						hash,
						mediaType: "text/csv",
						fetchedAt: at,
					},
				});
			}
		}
		db.exec("COMMIT");
	} finally {
		db.close();
	}
	new Journal(job, "agent").close(); // bring the normal blob index up to date
	return { run, events, MiB: +(statSync(file).size / 1048576).toFixed(2) };
}

async function measure(fn) {
	const ms = [];
	for (let i = 0; i < samples; i++) {
		const start = performance.now();
		await fn(i);
		ms.push(+(performance.now() - start).toFixed(2));
	}
	return { ms, median: [...ms].sort((a, b) => a - b)[Math.floor(samples / 2)] };
}

async function benchmark(store, runs, width) {
	const policy = operatorPolicy({
		version: 1,
		store,
		origins: [origin],
		maxRequests: width + 1,
		maxDocuments: width,
		output: { maxItems: 10 },
	});
	const data = seed(policy, runs, width);
	const session = agentSession(policy);
	function check(status) {
		assert.equal(status.budget.requests, runs * (width + 1));
		assert.equal(status.budget.bytes, runs * width * body.length);
		assert.equal(status.budget.reservedBytes, 0);
		assert.equal(status.latest.run, data.run);
	}
	const start = performance.now();
	check(agentStatus(policy));
	const startup = +(performance.now() - start).toFixed(2);
	const capabilities = await measure(() => check(session.capabilities()));
	const live = await measure(() => check(session.capabilities(true)));
	let cursor;
	const inspect = await measure(() => {
		const page = session.inspect(data.run);
		assert.equal(page.acquired, width);
		assert.equal(page.items.length, Math.min(10, width));
		assert.equal(page.items[0].hash, hash);
		cursor = page.nextCursor;
	});
	const continuation =
		width > 10
			? await measure(() => {
					assert.ok(cursor);
					const page = session.inspect(data.run, cursor);
					assert.equal(page.items.length, 10);
					assert.equal(page.acquired, width);
					cursor = page.nextCursor;
				})
			: null;
	// Unique targets exercise the worst case for prior-run matching. Abort
	// before dispatch. Each trial adds just a start and a stop.
	const newRun = await measure(async (i) => {
		const result = await agentRun(
			policy,
			{ kind: "fetch", url: `${origin}/new-${i}.csv` },
			AbortSignal.abort(),
		);
		assert.equal(result.requests, 0);
		assert.equal(result.stoppedBy, "INTERRUPTED");
	});
	console.log(
		JSON.stringify({
			node: process.version,
			runs,
			width,
			...data,
			startup,
			capabilities,
			live,
			inspect,
			continuation,
			newRun,
		}),
	);
}
for (const [runs, width] of [
	[1000, 1],
	[10000, 1],
	[1, 22500],
]) {
	const store = mkdtempSync(join(tmpdir(), "af-replay-"));
	try {
		await benchmark(store, runs, width);
	} finally {
		rmSync(store, { recursive: true, force: true });
	}
}
