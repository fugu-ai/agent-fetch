import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { arch, cpus, platform } from "node:os";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { makeOperation } from "./adapters.mjs";
import { fixtures } from "./fixtures.mjs";

const htmlCandidates = ["current", "parse5", "htmlparser2"];
const comparisons = {
	html: htmlCandidates,
	embedded: htmlCandidates,
	gate: htmlCandidates,
	xml: ["current", "saxes", "@xmldom/xmldom"],
	robots: ["current", "robots-parser"],
	media: ["current", "file-type"],
};
const runner = fileURLToPath(import.meta.url);
const lockPath = new URL("./package-lock.json", import.meta.url);
const deps = JSON.parse(readFileSync(lockPath, "utf8")).packages;

function directoryBytes(directory) {
	let total = 0;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory() && entry.name !== "node_modules")
			total += directoryBytes(path);
		if (entry.isFile()) total += statSync(path).size;
	}
	return total;
}

function dependencyPath(name, parent) {
	for (
		let directory = parent;
		directory !== ".";
		directory = dirname(directory)
	) {
		const path = join(directory, "node_modules", name);
		if (deps[path]) return path;
	}
	const path = join("node_modules", name);
	if (!deps[path]) throw new Error(`Missing locked dependency ${name}`);
	return path;
}

function packageCost(root, name) {
	const closure = new Set();
	function visit(path) {
		if (closure.has(path)) return;
		closure.add(path);
		for (const dependency of Object.keys(deps[path].dependencies ?? {}))
			visit(dependencyPath(dependency, path));
	}
	const direct = dependencyPath(name, ".");
	visit(direct);
	return {
		version: deps[direct].version,
		license: deps[direct].license,
		packageCount: closure.size,
		installedBytes: [...closure].reduce((total, path) => {
			const actual = JSON.parse(
				readFileSync(join(root, path, "package.json"), "utf8"),
			);
			if (actual.version !== deps[path].version)
				throw new Error(`Unexpected version at ${path}`);
			return total + directoryBytes(join(root, path));
		}, 0),
	};
}

async function runChild(root, family, candidate) {
	const operate = await makeOperation(family, candidate, root);
	const cases = fixtures[family];
	const failed = [];
	for (const fixture of cases) {
		let actual;
		try {
			actual = await operate(fixture);
		} catch (error) {
			actual = { threw: error.name };
		}
		if (!isDeepStrictEqual(actual, fixture.expected))
			failed.push({ case: fixture.id, expected: fixture.expected, actual });
	}
	const thick = cases.filter((fixture) => fixture.bench);
	const timing = {};
	for (const fixture of thick) {
		const rounds = family === "media" ? 500 : family === "gate" ? 300 : 35;
		for (let i = 0; i < Math.min(20, rounds); i++) await operate(fixture);
		const cpuSamples = [];
		const wallSamples = [];
		for (let sample = 0; sample < 5; sample++) {
			const began = performance.now();
			const start = process.cpuUsage();
			for (let i = 0; i < rounds; i++) await operate(fixture);
			const cpu = process.cpuUsage(start);
			wallSamples.push((performance.now() - began) / rounds);
			cpuSamples.push((cpu.user + cpu.system) / rounds / 1000);
		}
		timing[fixture.id] = {
			inputBytes: Buffer.byteLength(fixture.input),
			cpuMs: Number(cpuSamples.sort((a, b) => a - b)[2].toFixed(4)),
			wallMs: Number(wallSamples.sort((a, b) => a - b)[2].toFixed(4)),
		};
	}
	return {
		family,
		candidate,
		cases: cases.length,
		failed,
		timing,
		maxRssKiB: process.resourceUsage().maxRSS,
	};
}

const [command, arg, family, candidate] = process.argv.slice(2);
if (command === "--child") {
	console.log(JSON.stringify(await runChild(arg, family, candidate)));
} else {
	if (command !== "--deps" || !arg)
		throw new Error(
			"Usage: node scripts/parser-audit/run.mjs --deps <scratch npm project>",
		);
	const root = resolve(arg);
	const names = new Set(
		Object.values(comparisons)
			.flat()
			.filter((name) => name !== "current"),
	);
	const costs = Object.fromEntries(
		[...names].map((name) => [name, packageCost(root, name)]),
	);
	const results = [];
	for (const [suite, engines] of Object.entries(comparisons)) {
		for (const engine of engines) {
			const child = spawnSync(
				process.execPath,
				[runner, "--child", root, suite, engine],
				{
					encoding: "utf8",
					timeout: 30000,
					killSignal: "SIGKILL",
					maxBuffer: 1024 * 1024,
				},
			);
			if (child.error || child.status !== 0) {
				results.push({
					family: suite,
					candidate: engine,
					error: child.error?.code ?? child.status ?? child.signal,
				});
				process.exitCode = 1;
			} else results.push(JSON.parse(child.stdout));
		}
	}
	console.log(
		JSON.stringify(
			{
				node: process.version,
				platform: platform(),
				architecture: arch(),
				cpu: cpus()[0]?.model,
				costs,
				results,
			},
			null,
			2,
		),
	);
}
