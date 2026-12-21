import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
const replay = join(root, "test", "fixtures", "archive.js");
const rss = join(import.meta.dirname, "performance-rss.mjs");
const site = "https://archive.example.org";
const files = "https://files.example.org";
const config = {
	seeds: [`${site}/catalog`],
	origins: [site],
	documentOrigins: [files],
	feeds: [`${site}/feed`],
	embedded: true,
	delayMs: 0,
	maxDepth: 5,
	maxRequests: 100,
	maxBytes: 50_000_000,
	maxFileBytes: 2_000_000,
};
const pdf = (name) => `%PDF-1.4\n${name}\n%%EOF\n`;
const alias = `${site}/alias.pdf`;
const redirectTarget = `${files}/2023/report.pdf`;
const inventory = new Map([
	[`${site}/table.csv`, "year,count\n2024,7\n"],
	[`${files}/guide.pdf`, pdf("Guide")],
	[`${files}/supplement.pdf`, pdf("Supplement")],
	[`${files}/calendar.pdf`, pdf("Shared schedule")],
	[`${files}/schedule.pdf`, pdf("Shared schedule")],
]);
for (let year = 2013; year <= 2024; year++) {
	inventory.set(
		year === 2023 ? alias : `${files}/${year}/report.pdf`,
		pdf(`Report ${year}`),
	);
}
const originalUrls = new Set(
	[...inventory.keys()].map((url) => (url === alias ? redirectTarget : url)),
);
const hash = (data) => createHash("sha256").update(data).digest("hex");
const jsonLines = (data) =>
	data
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
const bytes = (records) =>
	records.reduce((sum, record) => sum + record.bytes, 0);
const run = (cmd, args, cwd = root) =>
	execFileSync(cmd, args, { cwd, encoding: "utf8", timeout: 120_000 }).trim();
const git = (...args) => run("git", args);
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");

function install(source, sandbox) {
	mkdirSync(sandbox);
	run(process.execPath, [tsc], source);
	const options = [
		"--ignore-scripts",
		"--offline",
		"--no-audit",
		"--no-fund",
		"--cache",
		join(sandbox, "npm-cache"),
		"--loglevel=error",
	];
	const [pkg] = JSON.parse(
		run(
			"npm",
			["pack", "--json", "--pack-destination", sandbox, ...options],
			source,
		),
	);
	const tarball = join(sandbox, pkg.filename);
	run("npm", ["install", ...options, tarball], sandbox);
	const app = join(sandbox, "node_modules", ...pkg.name.split("/"));
	const { bin } = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
	return {
		cli: join(app, typeof bin === "string" ? bin : bin["agent-fetch"]),
		pack: {
			name: pkg.name,
			version: pkg.version,
			bytes: statSync(tarball).size,
			unpackedBytes: pkg.unpackedSize,
			files: pkg.entryCount,
			integrity: pkg.integrity,
		},
	};
}

async function execute(cli, cwd, args, fixture = false) {
	const start = performance.now();
	const child = spawn(
		process.execPath,
		[...(fixture ? ["--import", rss, "--import", replay] : []), cli, ...args],
		{
			cwd,
			env: { ARCHIVE_PHASE: "normal" },
			stdio: ["ignore", "pipe", "pipe", fixture ? "pipe" : "ignore"],
			timeout: 20_000,
			killSignal: "SIGKILL",
		},
	);
	let firstOutputMs;
	let firstAcquired;
	let stdout = "";
	let stderr = "";
	let resourceOutput = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		firstOutputMs ??= performance.now() - start;
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	if (fixture) {
		child.stdio[3].setEncoding("utf8").on("data", (chunk) => {
			resourceOutput += chunk;
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			if (firstAcquired) return;
			const elapsedMs = performance.now() - start;
			const event = JSON.parse(line);
			if (event.type === "acquired")
				firstAcquired = { elapsedMs, item: event.item };
		});
	}
	const status = await new Promise((done, fail) => {
		child.once("error", fail);
		child.once("close", (code, signal) => done({ code, signal }));
	});
	const elapsedMs = performance.now() - start;
	assert.equal(
		status.code,
		0,
		`${args.join(" ")}: ${status.signal ?? ""}\n${stderr}\n${stdout}`,
	);
	return {
		stdout,
		firstOutputMs,
		firstAcquired,
		elapsedMs,
		peakRssKiB: Number(resourceOutput),
	};
}

async function collect(cli, cwd, name) {
	const log = join(cwd, "requests.jsonl");
	writeFileSync(log, "");
	const runArgs = ["--store", "archive", "--run", name];
	const result = await execute(
		cli,
		cwd,
		["collect", "--config", "config.json", ...runArgs],
		true,
	);
	const {
		items,
		coverage,
		discovery,
		acquisition,
		gaps,
		pending,
		stoppedBy,
		requests,
		bytes: responseBytes,
	} = jsonLines(result.stdout).at(-1);
	assert.ok(result.firstAcquired, "No acquired progress");
	const { item: first } = result.firstAcquired;
	assert.ok(
		items.some(
			({ url, hash: digest }) => url === first.url && digest === first.hash,
		),
		"First acquired event did not identify a retained original",
	);
	assert.ok(result.peakRssKiB > 0, "No peak RSS sample");
	assert.equal(coverage, "COMPLETE", JSON.stringify(gaps));
	assert.deepEqual(gaps, []);
	assert.equal(pending, 0);
	assert.equal(stoppedBy, null);
	assert.deepEqual(
		items.map(({ url }) => url).sort(),
		[...inventory.keys()].sort(),
	);
	for (const { url, finalUrl, hash: digest, bytes: size } of items) {
		const expected = inventory.get(url);
		assert.equal(finalUrl, url === alias ? redirectTarget : url, url);
		assert.equal(digest, hash(expected), url);
		const blob = readFileSync(
			join(cwd, "archive", "blobs", "sha256", digest.slice(0, 2), digest),
		);
		assert.equal(blob.toString("utf8"), expected, url);
		assert.equal(blob.length, size, url);
	}
	const { stdout } = await execute(cli, cwd, ["verify", ...runArgs], true);
	const verify = JSON.parse(stdout);
	assert.equal(verify.ok, true);
	assert.equal(verify.checked, inventory.size);
	if (Object.hasOwn(verify, "verifiedComplete"))
		assert.equal(verify.verifiedComplete, true);

	const ledger = jsonLines(readFileSync(log, "utf8"));
	assert.equal(requests, ledger.length);
	assert.equal(responseBytes, bytes(ledger));
	const downloads = ledger.filter(
		({ host, path, status, bytes: size }) =>
			originalUrls.has(`https://${host}${path}`) && status === 200 && size > 0,
	);
	return {
		quality: {
			coverage,
			discovery,
			acquisition,
			verifiedComplete: verify.verifiedComplete ?? null,
			eligibleOriginals: inventory.size,
			verifiedOriginals: items.length,
			distinctBlobs: new Set(items.map(({ hash }) => hash)).size,
			gaps: gaps.length,
		},
		cost: {
			requests,
			responseBytes,
			requestsPerVerifiedOriginal: requests / items.length,
			responseBytesPerVerifiedOriginal: responseBytes / items.length,
			downloadRequests: downloads.length,
			downloadBytes: bytes(downloads),
			unchanged304: ledger.filter(({ status }) => status === 304).length,
		},
		responses: downloads.map(({ host, path, bytes }) => ({
			url: `https://${host}${path}`,
			bytes,
		})),
		performance: {
			firstRetainedMs: result.firstAcquired.elapsedMs,
			completionMs: result.elapsedMs,
			peakRssKiB: result.peakRssKiB,
		},
	};
}

async function sample(cli, cwd) {
	mkdirSync(cwd);
	writeFileSync(join(cwd, "config.json"), JSON.stringify(config));
	const help = await execute(cli, cwd, ["--help"]);
	assert.match(help.stdout, /^agent-fetch /);
	const cold = await collect(cli, cwd, "cold");
	const repeat = await collect(cli, cwd, "repeat");
	const coldUrls = new Set(cold.responses.map(({ url }) => url));
	const redownloads = repeat.responses.filter(({ url }) => coldUrls.has(url));
	return {
		startupMs: help.firstOutputMs,
		cold: {
			quality: cold.quality,
			cost: cold.cost,
			performance: cold.performance,
		},
		repeat: {
			quality: repeat.quality,
			cost: {
				...repeat.cost,
				redownloadRequests: redownloads.length,
				redownloadBytes: bytes(redownloads),
			},
			performance: repeat.performance,
		},
	};
}

function variability(samples) {
	assert.ok(samples.every(Number.isFinite));
	const sorted = samples.toSorted((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	const median =
		sorted.length % 2 === 1
			? sorted[middle]
			: (sorted[middle - 1] + sorted[middle]) / 2;
	const round = (value) => Number(value.toFixed(2));
	return {
		median: round(median),
		min: round(sorted[0]),
		max: round(sorted.at(-1)),
		samples: samples.map(round),
	};
}

function summarize(samples) {
	const summary = {
		startupMs: variability(samples.map(({ startupMs }) => startupMs)),
	};
	for (const phase of ["cold", "repeat"]) {
		const { quality, cost, performance } = samples[0][phase];
		for (const sample of samples) {
			assert.deepEqual(
				sample[phase].quality,
				quality,
				`Quality drift in ${phase}`,
			);
			assert.deepEqual(
				sample[phase].cost,
				cost,
				`Request/body cost drift in ${phase}`,
			);
		}
		summary[phase] = {
			quality,
			cost,
			performance: Object.fromEntries(
				Object.keys(performance).map((key) => [
					key,
					variability(samples.map((sample) => sample[phase].performance[key])),
				]),
			),
		};
	}
	return summary;
}

const { values } = parseArgs({
	options: {
		baseline: { type: "string", default: "9175ef0" },
		candidate: { type: "string", default: "HEAD" },
		runs: { type: "string", default: "7" },
	},
});
const replicas = Number(values.runs);
assert.ok(
	Number.isSafeInteger(replicas) && replicas >= 2,
	"--runs must be an integer of at least 2",
);
function revision(ref) {
	return git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
}
const baseline = revision(values.baseline);
const candidate = revision(values.candidate);
const sandbox = mkdtempSync(join(tmpdir(), "agent-fetch-performance-"));
try {
	const builds = {};
	for (const [name, commit] of Object.entries({ baseline, candidate })) {
		const source = join(sandbox, `${name}-source`);
		mkdirSync(source);
		const archive = join(sandbox, `${name}.tar`);
		git("archive", "--output", archive, commit);
		run("tar", ["-xf", archive, "-C", source]);
		symlinkSync(
			join(root, "node_modules"),
			join(source, "node_modules"),
			"dir",
		);
		builds[name] = { commit, ...install(source, join(sandbox, name)) };
	}
	const samples = { baseline: [], candidate: [] };
	for (let index = 0; index < replicas; index++) {
		const order =
			index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"];
		for (const name of order) {
			samples[name].push(
				await sample(builds[name].cli, join(sandbox, name, `run-${index}`)),
			);
		}
	}
	const results = Object.fromEntries(
		Object.entries(builds).map(([name, { cli, ...build }]) => [
			name,
			{ ...build, ...summarize(samples[name]) },
		]),
	);
	console.log(
		JSON.stringify(
			{
				runtime: {
					node: process.version,
					npm: run("npm", ["--version"]),
					typescript: run(process.execPath, [tsc, "--version"]),
					platform: platform(),
					release: release(),
					arch: arch(),
					cpu: cpus()[0]?.model,
				},
				fixture: {
					path: "test/fixtures/archive.js",
					sha256: hash(readFileSync(replay)),
					config,
				},
				replicas,
				...results,
			},
			null,
			2,
		),
	);
} finally {
	rmSync(sandbox, { recursive: true, force: true });
}
