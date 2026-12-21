import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { arch, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	inventory,
	origin,
	original,
	replay,
	restrictions,
} from "./coverage-fixture.mjs";

const feed = { feeds: [`${origin}/feed`] };
const sitemap = { sitemap: "include" };
const embedded = { embedded: true };
const arms = {
	links: {},
	sitemap,
	feeds: feed,
	embedded,
	"all-static": { ...sitemap, ...feed, ...embedded },
};
const names = Object.keys(arms);
const budgets = {
	maxRequests: 60,
	maxBytes: 2 * 1024 * 1024,
	maxFileBytes: 256 * 1024,
	maxPageBytes: 256 * 1024,
	maxDocuments: 32,
	maxEdges: 200,
	maxDepth: 3,
	maxSitemaps: 8,
	maxSitemapDepth: 2,
	timeoutMs: 10_000,
	requestTimeoutMs: 2_000,
	delayMs: 0,
};
const replicas = 5;
const hash = (body) => createHash("sha256").update(body).digest("hex");

async function worker(name) {
	assert.ok(Object.hasOwn(arms, name), "Unknown study arm");
	const requests = replay();
	const { collect } = await import("../dist/collector/index.js");
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-coverage-"));
	try {
		const start = performance.now();
		const report = await collect(
			{
				seeds: [`${origin}/catalog`],
				origins: [origin],
				...budgets,
				...arms[name],
			},
			{ store, run: name },
		);
		const elapsedMs = Math.round((performance.now() - start) * 10) / 10;
		const peakRssKiB = process.resourceUsage().maxRSS;
		const expected = new Map(
			[...inventory].map(([path]) => [origin + path, hash(original(path))]),
		);
		const seen = new Set();
		const digests = new Set();
		let originalBytes = 0;
		for (const item of report.items) {
			assert.ok(!seen.has(item.url), `Duplicate acquisition ${item.url}`);
			assert.ok(
				expected.has(item.url),
				`Out-of-inventory acquisition ${item.url}`,
			);
			assert.equal(item.finalUrl, item.url);
			assert.equal(item.hash, expected.get(item.url), item.url);
			const blob = readFileSync(
				join(store, "blobs", "sha256", item.hash.slice(0, 2), item.hash),
			);
			assert.equal(hash(blob), expected.get(item.url), item.url);
			assert.equal(item.bytes, blob.length, item.url);
			seen.add(item.url);
			digests.add(item.hash);
			originalBytes += item.bytes;
		}
		assert.equal(
			seen.size,
			digests.size,
			"Fixture originals must have distinct content",
		);
		assert.equal(report.requests, requests.length);
		assert.equal(
			report.bytes,
			requests.reduce((sum, req) => sum + req.bytes, 0),
		);
		assert.ok(requests.every(({ status }) => status === 200));
		assert.equal(report.stoppedBy, null);
		assert.equal(report.pending, 0);
		assert.ok(report.requests <= budgets.maxRequests);
		assert.ok(report.bytes <= budgets.maxBytes);
		assert.ok(elapsedMs < budgets.timeoutMs);
		assert.ok(peakRssKiB > 0);
		assert.equal(
			new Set(requests.map(({ path }) => path)).size,
			requests.length,
			"Duplicate request",
		);
		const accessMisses = [...restrictions].map(([path, reason]) => ({
			url: origin + path,
			reason,
		}));
		assert.deepEqual(
			report.gaps.sort((a, b) => a.url.localeCompare(b.url)),
			accessMisses.toSorted((a, b) => a.url.localeCompare(b.url)),
		);
		for (const [path, reason] of restrictions) {
			assert.equal(
				requests.some((req) => req.path === path),
				reason !== "ROBOTS_DENIED",
			);
		}

		const misses = [];
		for (const [path, channel] of inventory) {
			const present = seen.has(origin + path);
			assert.equal(
				present,
				channel === "links" ||
					channel === name ||
					(name === "all-static" && channel !== "javascript-only"),
				`${name}: ${path}`,
			);
			if (!present) {
				misses.push({
					url: origin + path,
					reason:
						channel === "javascript-only" ? channel : `disabled-${channel}`,
				});
			}
		}
		console.log(
			JSON.stringify({
				eligibleOriginals: inventory.size,
				validOriginals: seen.size,
				originalBytes,
				responseBytes: report.bytes,
				requests: report.requests,
				elapsedMs,
				peakRssKiB,
				misses,
				accessMisses,
			}),
		);
	} finally {
		rmSync(store, { recursive: true, force: true });
	}
}

function measure() {
	const script = fileURLToPath(import.meta.url);
	const measurements = Object.fromEntries(names.map((name) => [name, []]));
	for (let round = 0; round < replicas; round++) {
		for (const name of [...names.slice(round), ...names.slice(0, round)]) {
			const result = spawnSync(process.execPath, [script, "--worker", name], {
				encoding: "utf8",
				timeout: 20_000,
				env: {},
			});
			if (result.error) throw result.error;
			assert.equal(
				result.status,
				0,
				`${name} replicate ${round + 1}: ${result.stderr}`,
			);
			measurements[name].push(JSON.parse(result.stdout));
		}
	}

	const summary = Object.fromEntries(
		names.map((name) => {
			const runs = measurements[name];
			const { elapsedMs, peakRssKiB, ...deterministic } = runs[0];
			for (const { elapsedMs, peakRssKiB, ...record } of runs) {
				assert.deepEqual(record, deterministic, `Run drift in ${name}`);
			}
			const duration = runs.map((run) => run.elapsedMs).sort((a, b) => a - b);
			return [
				name,
				{
					...deterministic,
					medianElapsedMs: duration[2],
					maxPeakRssKiB: Math.max(...runs.map((run) => run.peakRssKiB)),
					samples: runs.map(({ elapsedMs, peakRssKiB }) => ({
						elapsedMs,
						peakRssKiB,
					})),
				},
			];
		}),
	);

	const baseline = summary.links;
	for (const name of names.slice(1)) {
		const arm = summary[name];
		assert.ok(
			arm.validOriginals - baseline.validOriginals >= 1,
			`No recall gain in ${name}`,
		);
		assert.ok(
			arm.medianElapsedMs - baseline.medianElapsedMs <= 250,
			`Time overhead in ${name}`,
		);
		assert.ok(
			arm.maxPeakRssKiB - baseline.maxPeakRssKiB <= 32 * 1024,
			`RSS overhead in ${name}`,
		);
	}
	const combined = summary["all-static"];
	const javascriptOnly = combined.misses.filter(
		({ reason }) => reason === "javascript-only",
	).length;
	const potentialGainPoints =
		(100 * javascriptOnly) / combined.eligibleOriginals;
	console.log(
		JSON.stringify(
			{
				runtime: {
					node: process.version,
					platform: platform(),
					release: release(),
					arch: arch(),
				},
				budgets,
				summary,
				decision: {
					javascriptOnly,
					potentialGainPoints,
					rendering:
						javascriptOnly >= 2 && potentialGainPoints >= 10
							? "evaluate"
							: "stop",
					transport: "stop-no-observed-protocol-gap",
				},
			},
			null,
			2,
		),
	);
}

if (process.argv[2] === "--worker") await worker(process.argv[3]);
else measure();
