import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import test from "node:test";
import { verifyRelease } from "../scripts/verify-release.mjs";

const success = () => ({ status: 0 });

test("release evidence accounts for every suite and distinguishes opt-in checks", () => {
	const report = verifyRelease(success, false);
	assert.equal(report.ok, true);
	const commands = report.checks.flatMap((check) => check.command);
	assert.ok(commands.includes("AGENT_FETCH_TLS_TEST=1"));
	assert.ok(commands.includes("scripts/compatibility.mjs"));
	assert.deepEqual(
		commands.filter((arg) => arg.endsWith(".test.js")).sort(),
		readdirSync(new URL(".", import.meta.url))
			.filter((file) => file.endsWith(".test.js"))
			.map((file) => `test/${file}`)
			.sort(),
	);
	assert.deepEqual(
		report.checks
			.filter((check) => check.status === "skipped")
			.map((check) => check.workflow),
		["conversion"],
	);
	assert.equal(
		report.checks.find((check) => check.workflow === "conversion").required,
		false,
	);
	const full = verifyRelease(success, true);
	const views = full.checks.find(
		(check) => check.workflow === "document-views",
	);
	assert.ok(views.command.includes("AGENT_FETCH_DOCUMENT_TEST=1"));
	assert.ok(views.required);
	assert.deepEqual(
		full.checks
			.flatMap((check) => check.command)
			.filter((arg) => arg.endsWith(".test.js"))
			.sort(),
		commands.filter((arg) => arg.endsWith(".test.js")).sort(),
	);
	assert.ok(full.checks.every((check) => check.status === "pass"));
});

test("a failed build prevents testing stale files and keeps command output private", () => {
	const report = verifyRelease((_command, args) => {
		if (args.includes("build"))
			return {
				status: 1,
				stderr: "/private/example",
				stdout: "/private/example",
			};
		return success();
	}, false);
	assert.equal(report.ok, false);
	assert.equal(
		report.checks.find((check) => check.workflow === "build").status,
		"fail",
	);
	assert.equal(
		report.checks.find((check) => check.workflow === "installation").status,
		"skipped",
	);
	assert.ok(!JSON.stringify(report).includes("/private/example"));
});

test("failed or unavailable checks fail the requested release", () => {
	for (const name of [
		"bash",
		"test:docker",
		"scripts/compatibility.mjs",
		"AGENT_FETCH_DOCUMENT_TEST=1",
	]) {
		const report = verifyRelease(
			(command, args) =>
				[command, ...args].includes(name) ? { status: null } : success(),
			true,
		);
		assert.equal(report.ok, false);
		assert.equal(
			report.checks.filter((check) => check.status === "fail").length,
			1,
		);
	}
});

test("a filtered test run cannot produce release evidence", () => {
	const result = spawnSync(process.execPath, ["scripts/verify-release.mjs"], {
		env: { ...process.env, NODE_OPTIONS: "--test-skip-pattern=." },
		encoding: "utf8",
		timeout: 5000,
	});
	assert.equal(result.status, 2);
	assert.match(result.stderr, /test selection/);
	assert.equal(result.stdout, "");
});
