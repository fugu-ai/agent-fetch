import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import metadata from "../package.json" with { type: "json" };

const cwd = resolve(import.meta.dirname, "..");

function git(...args) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : null;
}

function run(command, args) {
	return spawnSync(command === "node" ? process.execPath : command, args, {
		cwd,
		stdio: "ignore",
	});
}

export function verifyRelease(execute, conversion) {
	const checks = [];
	function check(workflow, command, args, skip) {
		const required = skip !== "opt-in";
		const evidence = { workflow, command: [command, ...args], required };
		if (skip) {
			checks.push({ ...evidence, status: "skipped", reason: skip });
			return false;
		}
		const { status: exitCode } = execute(command, args);
		checks.push({
			...evidence,
			status: exitCode === 0 ? "pass" : "fail",
			exitCode,
		});
		return exitCode === 0;
	}

	check("lint-and-types", "npm", ["run", "lint"]);
	const built = check("build", "npm", ["run", "build"]);
	const blocked = built ? undefined : "build failed";
	const files = new Set(
		readdirSync(resolve(cwd, "test"))
			.filter((file) => file.endsWith(".test.js"))
			.sort(),
	);
	function suite(workflow, names, prefix = []) {
		for (const name of names) files.delete(name);
		const [command, ...args] = [
			...prefix,
			"node",
			"--test",
			...names.map((name) => `test/${name}`),
		];
		check(workflow, command, args, blocked);
	}
	suite("architecture", ["boundaries.test.js"]);
	suite("properties", ["properties.test.js"]);
	suite("installed-cli-mcp-and-recovery", ["archive.test.js"]);
	suite("tls", ["tls.test.js"], ["env", "AGENT_FETCH_TLS_TEST=1"]);
	if (conversion) {
		const views = ["conversion-mcp.test.js", "representations.test.js"];
		for (const name of views) files.delete(name);
		check(
			"document-views",
			"env",
			[
				"AGENT_FETCH_DOCUMENT_TEST=1",
				"node",
				"--test",
				"--test-concurrency=1",
				...views.map((name) => `test/${name}`),
			],
			blocked,
		);
	}
	if (files.size) suite("fetch-and-collection", [...files]);
	check("installation", "bash", ["scripts/check-package.sh"], blocked);
	check(
		"archive-compatibility",
		"node",
		["scripts/compatibility.mjs"],
		blocked,
	);
	check(
		"conversion",
		"npm",
		["--prefix", "extras/conversion", "run", "test:docker"],
		conversion ? undefined : "opt-in",
	);
	return {
		ok: checks.every((check) => !check.required || check.status === "pass"),
		checks,
	};
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const args = process.argv.slice(2);
	if (args.length > 1 || (args.length && args[0] !== "--conversion")) {
		console.error("Usage: npm run --silent verify:release [-- --conversion]");
		process.exitCode = 2;
	} else if (
		[process.env.NODE_OPTIONS, process.env.npm_config_node_options].some(
			(value) => value?.includes("--test"),
		)
	) {
		console.error(
			"Remove Node test selection options before verifying a release.",
		);
		process.exitCode = 2;
	} else {
		const revision = git("rev-parse", "--verify", "HEAD");
		const changes = git("status", "--porcelain", "--untracked-files=all");
		const report = verifyRelease(run, args.includes("--conversion"));
		if (!revision || changes === null) report.ok = false;
		console.log(
			JSON.stringify(
				{
					version: metadata.version,
					revision,
					dirty: changes === null ? null : Boolean(changes),
					node: process.version,
					platform: process.platform,
					arch: process.arch,
					...report,
				},
				null,
				2,
			),
		);
		if (!report.ok) process.exitCode = 1;
	}
}
