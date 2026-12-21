import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const site = "https://archive.example.org";
const files = "https://files.example.org";
const config = {
	seeds: [`${site}/catalog`],
	origins: [site],
	documentOrigins: [files],
	feeds: [`${site}/feed`],
	delayMs: 0,
	maxDepth: 5,
	maxRequests: 100,
	maxBytes: 50_000_000,
	maxFileBytes: 2_000_000,
};
const table = `${site}/table.csv`;
const interruptedPath = "/2020/report.pdf";
const interruptedUrl = `${files}${interruptedPath}`;
const supplement = `${files}/supplement.pdf`;
const hash = (data) => createHash("sha256").update(data).digest("hex");
const jsonLines = (text) =>
	text
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
const expected = new Map([
	[table, "year,count\n2024,7\n"],
	[supplement, "%PDF-1.4\nSupplement\n%%EOF\n"],
	[`${files}/calendar.pdf`, "%PDF-1.4\nShared schedule\n%%EOF\n"],
	[`${files}/schedule.pdf`, "%PDF-1.4\nShared schedule\n%%EOF\n"],
]);
const older = [];
for (let year = 2013; year <= 2024; year++) {
	const url =
		year === 2023 ? `${site}/alias.pdf` : `${files}/${year}/report.pdf`;
	expected.set(url, `%PDF-1.4\nReport ${year}\n%%EOF\n`);
	if (year <= 2018) older.push(url);
}
const pageOne = new Map([...expected].filter(([url]) => !older.includes(url)));

function install(t) {
	const cwd = mkdtempSync(join(tmpdir(), "agent-fetch-cli-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const offline = [
		"--ignore-scripts",
		"--offline",
		"--no-audit",
		"--no-fund",
		"--cache",
		join(cwd, "cache"),
		"--loglevel=error",
	];
	execFileSync("npm", ["pack", "--pack-destination", cwd, ...offline], {
		cwd: join(import.meta.dirname, ".."),
	});
	const tarball = readdirSync(cwd).find((name) => name.endsWith(".tgz"));
	assert.ok(tarball, "npm pack produced no tarball");
	execFileSync("npm", ["install", ...offline, join(cwd, tarball)], { cwd });
	const cli = join(cwd, "node_modules", ".bin", "agent-fetch");
	const mock = join(import.meta.dirname, "fixtures", "archive.js");
	const log = join(cwd, "requests.jsonl");

	function execute(args, { phase = "normal", status = 0 } = {}) {
		writeFileSync(log, "");
		const result = spawnSync(
			process.execPath,
			["--import", mock, cli, ...args],
			{
				cwd,
				env: { ...process.env, ARCHIVE_PHASE: phase },
				encoding: "utf8",
				timeout: 20_000,
			},
		);
		if (result.error) throw result.error;
		const requests = jsonLines(readFileSync(log, "utf8"));
		const info = `${args.join(" ")}\n${result.stderr}\n${result.stdout}`;
		if (
			["reserved", "interrupt", "published", "cursor", "referenced"].includes(
				phase,
			)
		) {
			assert.equal(result.signal, "SIGKILL", info);
			return { requests };
		}
		assert.equal(result.status, status, info);
		const lines = jsonLines(result.stdout);
		return { requests, report: lines.at(-1), lines };
	}
	return { cwd, execute, cli, mock };
}

function assertArchive(report, store, inventory = expected) {
	assert.equal(report.coverage, "COMPLETE", JSON.stringify(report.gaps));
	assert.deepEqual(report.gaps, []);
	assert.equal(report.pending, 0);
	assert.deepEqual(
		report.items.map((i) => i.url).sort(),
		[...inventory.keys()].sort(),
	);
	for (const item of report.items) {
		const data = inventory.get(item.url);
		assert.equal(item.hash, hash(data), item.url);
		assert.equal(item.bytes, Buffer.byteLength(data), item.url);
		assert.equal(
			item.finalUrl,
			item.url.endsWith("alias.pdf") ? `${files}/2023/report.pdf` : item.url,
		);
		assert.equal(readFileSync(blobPath(store, item.hash), "utf8"), data);
	}
}
function blobPath(store, digest) {
	return join(store, "blobs", "sha256", digest.slice(0, 2), digest);
}

// Compare the portable log with the fixture inventory and the server's own ledger.
function checkManifest(store, report, requests, inventory, gaps) {
	const file = join(store, "runs", report.run, "manifest.jsonl");
	const entries = jsonLines(readFileSync(file, "utf8"));
	const acquired = entries.filter((e) => e.type === "acquired");
	const actual = {
		items: acquired.map(({ item: i }) => [i.url, i.hash, i.bytes]).sort(),
		gaps: entries.flatMap((e) =>
			e.type === "gap" ? [{ url: e.url, reason: e.reason }] : (e.gaps ?? []),
		),
		requests: entries.filter((e) => e.type === "request").length,
		bytes: entries.reduce(
			(n, e) => n + (e.type === "response" ? e.bytes : 0),
			0,
		),
	};
	const wanted = {
		items: [...inventory]
			.map(([url, data]) => [url, hash(data), Buffer.byteLength(data)])
			.sort(),
		gaps,
		requests: requests.length,
		bytes: requests.reduce((n, r) => n + r.bytes, 0),
	};
	// Preserve both sides in CI output on failure, even after the workspace is removed.
	assert.deepEqual(
		actual,
		wanted,
		JSON.stringify({ run: report.run, actual, wanted }),
	);
	assert.equal(report.requests, wanted.requests);
	assert.equal(report.bytes, wanted.bytes);
	assert.deepEqual(report.gaps, gaps);
	assert.deepEqual(
		new Set(report.edges.filter((e) => e.url === table).map((e) => e.parent)),
		new Set([`${site}/catalog`, `${site}/feed`, `${site}/next`]),
	);
}

test("installed CLI collects, interrupts, resumes, compares and verifies a synthetic archive offline", async (t) => {
	const { cwd, execute } = install(t);
	const store = join(cwd, "archive");
	const args = (run, storePath = store) => ["--store", storePath, "--run", run];
	function strictVerify(run, expected, status = 1) {
		const { report, requests } = execute(
			["verify", "--require-complete", ...args(run)],
			{ status },
		);
		assert.deepEqual(requests, []);
		assert.equal(report.coverage, expected.coverage);
		assert.equal(report.discovery, expected.discovery);
		assert.equal(report.acquisition, expected.acquisition);
		assert.equal(report.mode, expected.mode);
		assert.equal(report.gapCount, expected.gaps.length);
		assert.equal(report.pending, expected.pending);
		assert.equal(report.verifiedComplete, status === 0);
		return report;
	}
	const collect = (run, storePath) => [
		"collect",
		"--config",
		"config.json",
		...args(run, storePath),
	];
	writeFileSync(join(cwd, "config.json"), JSON.stringify(config));
	const planned = execute(["plan", "--config", "config.json"]);
	assert.equal(planned.requests.length, 0);
	assert.equal(planned.report.maxRequests, config.maxRequests);
	assert.deepEqual(planned.report.documentOrigins, [files]);
	const { requests, report: first } = execute(collect("first"));
	assertArchive(first, store);
	assert.equal(first.requests, 35);
	assert.equal(first.edges.length, 33);
	assert.equal(new Set(first.items.map((i) => i.hash)).size, 15);
	checkManifest(store, first, requests, expected, []);
	assert.equal(requests.filter((r) => r.path === "/table.csv").length, 1);
	for (const host of [new URL(site).host, new URL(files).host]) {
		const own = requests.filter((r) => r.host === host);
		assert.equal(own[0].path, "/robots.txt");
		assert.equal(own.filter((r) => r.path === "/robots.txt").length, 1);
	}
	assert.deepEqual(execute(["inspect", ...args("first")]).report, first);
	assert.equal(execute(["verify", ...args("first")]).report.ok, true);
	assert.equal(strictVerify("first", first, 0).integrity, "VERIFIED");
	const manifest = readFileSync(
		join(store, "runs", "first", "manifest.jsonl"),
		"utf8",
	);
	assert.ok(jsonLines(manifest).length > 0);
	assert.ok(!manifest.includes(cwd));

	await t.test(
		"revision, renamed report, false PDF and unavailable listing",
		() => {
			const { report: second, requests } = execute(collect("second"), {
				phase: "revision",
			});
			assert.deepEqual(
				requests.filter((r) => r.validator).map((r) => [r.path, r.status]),
				[["/supplement.pdf", 304]],
			);
			assert.equal(
				second.items.find((i) => i.url === supplement)?.validated,
				true,
			);
			assert.equal(second.coverage, "PARTIAL");
			assert.equal(second.sources[0].discovery, "PARTIAL");
			assert.equal(second.sources[0].acquisition, "PARTIAL");
			assert.equal(second.sources[1].coverage, "COMPLETE");
			assert.deepEqual(execute(["inspect", ...args("second")]).report, second);
			const revised = new Map(pageOne).set(table, "year,count\n2024,9\n");
			checkManifest(store, second, requests, revised, [
				{ url: `${site}/older`, reason: "HTTP_503" },
				{ url: `${files}/form.pdf`, reason: "PASSWORD_FORM" },
			]);
			assert.ok(!second.items.some((i) => i.url.endsWith("form.pdf")));
			assert.ok(
				second.edges.some(
					(e) => e.title === "New title" && e.url.endsWith("/2024/report.pdf"),
				),
			);
			assert.equal(
				second.items.find((i) => i.url === table).hash,
				hash("year,count\n2024,9\n"),
			);
			assert.equal(execute(["verify", ...args("first")]).report.ok, true);
			const { report: diff } = execute([
				"diff",
				"--store",
				store,
				"--from",
				"first",
				"--to",
				"second",
			]);
			assert.deepEqual(diff.changed, [table]);
			assert.deepEqual(diff.added, []);
			assert.deepEqual(diff.withdrawn, []);
			assert.deepEqual(diff.unobserved.sort(), older);
			assert.deepEqual(diff.metadataChanged, [`${files}/2024/report.pdf`]);
			assert.deepEqual(diff.missing.map((m) => m.url).sort(), older);
			for (const m of diff.missing) {
				assert.equal(m.reason, "SOURCE_GAP");
				assert.deepEqual(m.evidence, [
					{ url: `${site}/older`, reason: "HTTP_503" },
				]);
			}
			assert.deepEqual(diff.transfer, {
				from: { requests: first.requests, bytes: first.bytes },
				to: { requests: second.requests, bytes: second.bytes },
			});
			const runs = execute(["list", "--store", store]).report;
			assert.equal(runs[1].lastAttempted, "second");
			assert.equal(runs[1].lastSuccessful, "first");
			assert.deepEqual(
				execute(["verify", ...args("second")]).report.reconciliation,
				{ unreferencedBlobs: [], stagingFiles: [] },
			);
		},
	);

	await t.test("a failed page alone prevents complete coverage", () => {
		const isolated = join(cwd, "missing-page");
		const { report, requests } = execute(collect("missing", isolated), {
			phase: "missing-page",
		});
		assert.equal(report.coverage, "PARTIAL");
		assert.equal(report.pending, 0);
		checkManifest(isolated, report, requests, pageOne, [
			{ url: `${site}/older`, reason: "HTTP_503" },
		]);
	});

	await t.test(
		"a repeated feed cursor is a gap even after every known file downloads",
		() => {
			const { report, requests } = execute(collect("cycle"), {
				phase: "cycle",
			});
			assert.equal(
				requests.find((r) => r.path === "/supplement.pdf")?.status,
				200,
			);
			assert.equal(report.coverage, "PARTIAL");
			assert.equal(report.items.length, expected.size);
			assert.ok(report.gaps.some((g) => g.reason === "PAGINATION_INCOMPLETE"));
			const verified = strictVerify("cycle", report);
			assert.equal(verified.integrity, "VERIFIED");
			assert.equal(verified.ok, true);
			assert.deepEqual(execute(["verify", ...args("cycle")]).report, verified);
		},
	);

	await t.test("denied document host contributes only a robots request", () => {
		const denied = execute(collect("denied"), { phase: "denied" });
		assert.deepEqual(
			denied.requests
				.filter((r) => r.host === new URL(files).host)
				.map((r) => r.path),
			["/robots.txt"],
		);
		assert.equal(denied.report.coverage, "PARTIAL");
		strictVerify("denied", denied.report);
		assert.ok(denied.report.gaps.some((g) => g.reason === "ROBOTS_DENIED"));
		assert.deepEqual(
			denied.report.items.map((i) => i.url),
			[table],
		);
	});

	await t.test("empty feed needs explicit exhaustion evidence", () => {
		const ambiguous = execute(collect("ambiguous"), { phase: "empty" }).report;
		assert.equal(ambiguous.coverage, "UNKNOWN");
		strictVerify("ambiguous", ambiguous);
		assert.deepEqual(ambiguous.gaps, [
			{ url: `${site}/feed`, reason: "EMPTY_FEED" },
		]);
		const zero = execute(collect("zero"), { phase: "zero" }).report;
		assert.equal(zero.coverage, "COMPLETE");
		assert.equal(zero.items.length, expected.size - 1);
		assert.deepEqual(
			execute(["diff", "--store", store, "--from", "first", "--to", "zero"])
				.report.withdrawn,
			[],
		);
	});

	await t.test(
		"resuming a depleted request budget never grants a new quota",
		() => {
			writeFileSync(
				join(cwd, "limited.json"),
				JSON.stringify({ ...config, maxRequests: 1 }),
			);
			const flags = ["--config", "limited.json", ...args("limited")];
			for (const cmd of ["collect", "resume"]) {
				const result = execute([cmd, ...flags]);
				assert.equal(result.report.coverage, "PARTIAL");
				assert.equal(result.report.requests, 1);
				assert.equal(result.report.stoppedBy, "BUDGET_EXHAUSTED");
				assert.ok(result.report.pending > 0);
				assert.equal(result.requests.length, cmd === "collect" ? 1 : 0);
			}
		},
	);

	await t.test("map lists candidates without downloading documents", () => {
		const { requests, report, lines } = execute([
			"map",
			"--config",
			"config.json",
			"--quiet",
			...args("preview"),
		]);
		assert.equal(lines.length, 1);
		assert.equal(report.coverage, "COMPLETE");
		assert.deepEqual(report.items, []);
		strictVerify("preview", report);
		assert.ok(!requests.some((r) => /\.(?:csv|pdf)$/.test(r.path)));
		assert.deepEqual(
			new Set(
				report.edges
					.filter((e) => e.decision === "candidate")
					.map((e) => e.url),
			),
			new Set(expected.keys()),
		);
	});

	await t.test(
		"feed and embedded data each add one original at the same limits",
		() => {
			writeFileSync(
				join(cwd, "links.json"),
				JSON.stringify({ ...config, feeds: [] }),
			);
			const { report: links } = execute([
				"collect",
				"--config",
				"links.json",
				...args("links"),
			]);
			const linked = new Map(expected);
			linked.delete(supplement);
			assertArchive(links, store, linked);
			assert.equal(first.requests - links.requests, 3);
			assert.ok(first.bytes > links.bytes);
			writeFileSync(
				join(cwd, "embedded.json"),
				JSON.stringify({ ...config, feeds: [], embedded: true }),
			);
			const extra = execute([
				"collect",
				"--config",
				"embedded.json",
				...args("embedded"),
			]);
			const guide = "%PDF-1.4\nGuide\n%%EOF\n";
			const embedded = new Map(linked).set(`${files}/guide.pdf`, guide);
			assertArchive(extra.report, store, embedded);
			assert.equal(extra.report.requests, links.requests + 1);
			assert.equal(extra.report.bytes, links.bytes + Buffer.byteLength(guide));
			assert.deepEqual(
				extra.report.edges
					.filter((e) => e.url === table)
					.map((e) => [e.parent, e.method]),
				[
					[`${site}/catalog`, "html"],
					[`${site}/catalog`, "json-ld"],
				],
			);
			assert.equal(
				extra.requests.filter((r) => r.path === "/table.csv").length,
				1,
			);
			for (const report of [links, first, extra.report])
				t.diagnostic(
					`${report.run} collected ${report.items.length} items in ${report.requests} requests and ${report.bytes} bytes`,
				);
		},
	);

	await t.test(
		"SIGINT returns a durable partial report and resume finishes it",
		() => {
			const { report } = execute(collect("cancelled"), {
				phase: "cancel",
				status: 130,
			});
			assert.equal(report.coverage, "PARTIAL");
			assert.ok(report.pending > 0);
			assert.deepEqual(
				execute(["inspect", ...args("cancelled")]).report,
				report,
			);
			const resumed = execute([
				"resume",
				"--config",
				"config.json",
				...args("cancelled"),
			]);
			assertArchive(resumed.report, store);
			assert.equal(
				resumed.report.bytes,
				report.bytes + resumed.requests.reduce((n, r) => n + r.bytes, 0),
			);
		},
	);

	await t.test(
		"only repeated complete observations confirm a missing reference",
		() => {
			const removed = `${files}/calendar.pdf`;
			const remaining = new Map(expected);
			remaining.delete(removed);
			for (const run of ["absent1", "absent2"]) {
				const { report, requests } = execute(collect(run), {
					phase: "retired",
				});
				checkManifest(store, report, requests, remaining, []);
				assertArchive(report, store, remaining);
				const { report: diff } = execute([
					"diff",
					"--store",
					store,
					"--from",
					"first",
					"--to",
					run,
				]);
				assert.deepEqual(diff.missing, [
					{
						url: removed,
						reason:
							run === "absent1" ? "AWAITING_CONFIRMATION" : "REPEATED_ABSENCE",
						evidence: [],
					},
				]);
				assert.deepEqual(diff.transfer.to, {
					bytes: requests.reduce((n, r) => n + r.bytes, 0),
					requests: requests.length,
				});
				assert.deepEqual(diff.withdrawn, run === "absent1" ? [] : [removed]);
				assert.deepEqual(diff.unobserved, run === "absent1" ? [removed] : []);
			}
		},
	);

	await t.test(
		"resuming an older job after two newer scans cannot create a withdrawal",
		() => {
			const overlap = join(cwd, "overlap");
			const { report: paused } = execute(collect("early", overlap), {
				phase: "pause",
				status: 130,
			});
			assert.equal(paused.items.length, 0);
			for (const id of ["middle", "late"]) {
				const { report } = execute(collect(id, overlap), { phase: "retired" });
				assert.equal(report.coverage, "COMPLETE");
			}
			assertArchive(
				execute([
					"resume",
					"--config",
					"config.json",
					...args("early", overlap),
				]).report,
				overlap,
			);
			const { report } = execute([
				"diff",
				"--store",
				overlap,
				"--from",
				"early",
				"--to",
				"late",
			]);
			assert.deepEqual(report.withdrawn, []);
			assert.deepEqual(report.unobserved, [`${files}/calendar.pdf`]);
			assert.equal(report.missing[0].reason, "NON_SEQUENTIAL");
			const runs = execute(["list", "--store", overlap]).report;
			assert.deepEqual(
				runs.map((r) => r.run),
				["early", "middle", "late"],
			);
			for (const run of runs) {
				assert.equal(run.lastAttempted, "early");
				assert.equal(run.lastSuccessful, "early");
			}
		},
	);

	await t.test("case variants never replace an existing manifest", () => {
		const original = join(store, "runs", "first", "manifest.jsonl");
		for (const cmd of ["resume", "collect"]) {
			const failed = execute(
				[cmd, "--config", "config.json", ...args("FIRST")],
				{ status: 1 },
			);
			assert.deepEqual(failed.requests, []);
			assert.equal(readFileSync(original, "utf8"), manifest);
		}
	});

	await t.test("corruption is visible to verify and its caller", () => {
		const digest = hash(expected.get(table));
		writeFileSync(blobPath(store, digest), "tampered");
		const { report } = execute(["verify", ...args("first")], { status: 1 });
		assert.equal(report.ok, false);
		assert.equal(strictVerify("first", first).integrity, "DAMAGED");
		assert.ok(
			JSON.stringify(report).includes(digest) ||
				JSON.stringify(report).includes(table),
		);
	});
});

test("installed MCP matches the CLI on a synthetic archive", {
	timeout: 30000,
}, async (t) => {
	const { cwd, execute, cli, mock } = install(t);
	writeFileSync(join(cwd, "config.json"), JSON.stringify(config));
	const { report } = execute([
		"collect",
		"--config",
		"config.json",
		"--store",
		join(cwd, "cli-store"),
		"--run",
		"first",
	]);
	const log = join(cwd, "requests.jsonl");
	writeFileSync(log, "");
	const child = spawn(
		process.execPath,
		[
			"--import",
			mock,
			cli,
			"mcp",
			"--config",
			"config.json",
			"--store",
			join(cwd, "mcp-store"),
			"--run",
			"fixed",
		],
		{
			cwd,
			env: { ...process.env, ARCHIVE_PHASE: "normal" },
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const lines = createInterface({ input: child.stdout });
	const pending = new Map();
	let id = 0;
	lines.on("line", (line) => {
		try {
			const message = JSON.parse(line);
			const waiter = pending.get(message.id);
			if (waiter) {
				pending.delete(message.id);
				if (message.error)
					waiter.reject(new Error(JSON.stringify(message.error)));
				else waiter.resolve(message.result);
			}
		} catch (error) {
			for (const waiter of pending.values()) waiter.reject(error);
			pending.clear();
		}
	});
	const fail = (error) => {
		for (const waiter of pending.values()) waiter.reject(error);
		pending.clear();
	};
	child.on("error", fail);
	child.on("exit", (code) => fail(new Error(`MCP exited ${code}: ${stderr}`)));
	t.after(() => {
		lines.close();
		child.kill();
	});
	const send = (method, params, notification = false) => {
		const request = { jsonrpc: "2.0", method, params };
		if (notification) {
			child.stdin.write(`${JSON.stringify(request)}\n`);
			return;
		}
		request.id = ++id;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			child.stdin.write(`${JSON.stringify(request)}\n`);
		});
	};
	const call = (name, args) => send("tools/call", { name, arguments: args });
	const value = async (name, args) => {
		const result = await call(name, args);
		assert.ok(!result.isError, JSON.stringify(result));
		assert.ok(result.structuredContent);
		const data = result.structuredContent;
		const serialized = JSON.stringify(data);
		assert.ok(!serialized.includes(cwd));
		assert.ok(!serialized.includes('"fixed"'));
		return data;
	};
	await send("initialize", {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: "synthetic-test", version: "1" },
	});
	send("notifications/initialized", {}, true);
	const listed = await send("tools/list", {});
	assert.ok(listed.tools.length > 0);
	assert.equal(
		(await call("collection", { maxRequests: 999999 })).isError,
		true,
	);
	assert.equal(readFileSync(log, "utf8"), "");
	const { job } = await value("collection", {});
	assert.notEqual(job, "fixed");
	assert.equal(
		(await call("collect", { job, maxRequests: 999999 })).isError,
		true,
	);
	assert.equal(readFileSync(log, "utf8"), "");
	const collected = await value("collect", { job });
	for (const key of [
		"coverage",
		"discovery",
		"acquisition",
		"acquired",
		"requests",
		"bytes",
		"pending",
	])
		assert.equal(collected[key], report[key], key);
	const items = [];
	let start = 0;
	do {
		const page = await value("inspect", { job, start });
		assert.ok(page.items.length <= 16);
		items.push(...page.items);
		start = page.nextStart;
	} while (start !== null);
	assert.equal(items.length, report.items.length);
	assert.deepEqual(
		items.map(({ hash: digest, bytes }) => [digest, bytes]).sort(),
		report.items.map(({ hash: digest, bytes }) => [digest, bytes]).sort(),
	);
	for (const item of items) {
		const chunks = [];
		let offset = 0;
		do {
			const page = await value("read", {
				artifact: item.artifact,
				start: offset,
				limit: 5,
			});
			chunks.push(Buffer.from(page.base64, "base64"));
			offset = page.nextStart;
		} while (offset !== null);
		const bytes = Buffer.concat(chunks);
		assert.equal(bytes.length, item.bytes);
		assert.equal(hash(bytes), item.hash);
	}
	const verified = await value("verify", { job });
	assert.equal(verified.ok, true);
	assert.equal(verified.verifiedComplete, true);
	assert.equal(verified.integrity, "VERIFIED");
	assert.equal(verified.coverage, report.coverage);
	assert.equal(verified.gapCount, 0);
	assert.equal(verified.failed, 0);
	assert.equal("reconciliation" in verified, false);
});

test("installed CLI recovery across durable boundaries", async (t) => {
	const { cwd, execute } = install(t);
	writeFileSync(join(cwd, "config.json"), JSON.stringify(config));

	function job(run, configFile = "config.json") {
		const store = join(cwd, run);
		const ref = ["--store", store, "--run", run];
		const flags = ["--config", configFile, ...ref];
		return {
			store,
			ref,
			flags,
			collect: ["collect", ...flags],
			resume: ["resume", ...flags],
			manifest: join(store, "runs", run, "manifest.jsonl"),
		};
	}

	function assertLedger(job, report, wire, interrupted = []) {
		const entries = jsonLines(readFileSync(job.manifest, "utf8"));
		const requests = entries.filter((entry) => entry.type === "request");
		const responses = entries.filter((entry) => entry.type === "response");
		assert.equal(report.reservedBytes, 0);
		assert.equal(report.requests, requests.length);
		assert.deepEqual(
			requests.map((entry) => entry.url),
			responses.map((entry) => entry.url),
		);
		assert.deepEqual(
			responses
				.filter((entry) => entry.error === "INTERRUPTED")
				.map(({ url, bytes }) => ({ url, bytes })),
			interrupted,
		);
		assert.deepEqual(
			responses
				.filter((entry) => entry.error !== "INTERRUPTED")
				.map(({ url, bytes, status }) => ({ url, bytes, status })),
			wire.map(({ host, path, bytes, status }) => ({
				url: `https://${host}${path}`,
				bytes,
				status,
			})),
		);
		assert.equal(
			report.bytes,
			responses.reduce((bytes, entry) => bytes + entry.bytes, 0),
		);
		assert.deepEqual(
			entries
				.filter((entry) => entry.type === "acquired")
				.map((entry) => entry.item),
			report.items,
		);
		assert.equal(
			new Set(report.items.map(({ url }) => url)).size,
			report.items.length,
		);
	}

	function assertRestartIsIdle(job, report) {
		const manifest = readFileSync(job.manifest, "utf8");
		for (let attempt = 0; attempt < 2; attempt++) {
			const repeated = execute(job.resume);
			assert.deepEqual(repeated.requests, []);
			assert.deepEqual(repeated.report, report);
			assert.equal(readFileSync(job.manifest, "utf8"), manifest);
		}
	}

	const robotsBytes = Buffer.byteLength("User-agent: *\nDisallow: /blocked\n");
	const priorBytes = 2 * robotsBytes + Buffer.byteLength(expected.get(table));
	const caps = [
		{ budget: "request", maxRequests: 4, maxBytes: 4096, reservedBytes: 512 },
		{
			budget: "byte",
			maxRequests: 10,
			maxBytes: priorBytes + 64,
			reservedBytes: 64,
		},
	];
	for (const { budget, maxRequests, maxBytes, reservedBytes } of caps) {
		await t.test(
			`a pre-dispatch reservation survives a crash at the ${budget} limit`,
			() => {
				const run = job(`reserved-${budget}`, `${budget}.json`);
				writeFileSync(
					join(cwd, `${budget}.json`),
					JSON.stringify({
						seeds: [table, interruptedUrl, `${files}/2021/report.pdf`],
						origins: [site, files],
						delayMs: 0,
						maxRequests,
						maxBytes,
						maxFileBytes: 512,
					}),
				);
				const { requests } = execute(run.collect, { phase: "reserved" });
				assert.deepEqual(
					requests.map(({ host, path }) => `https://${host}${path}`),
					[`${site}/robots.txt`, table, `${files}/robots.txt`],
				);
				const { report: before } = execute(["inspect", ...run.ref]);
				assert.equal(before.requests, 4);
				assert.equal(before.bytes, priorBytes);
				assert.equal(before.reservedBytes, reservedBytes);
				assert.equal(before.coverage, "PARTIAL");
				assert.equal(before.pending, 2);
				assert.deepEqual(
					before.items.map(({ url }) => url),
					[table],
				);

				let first;
				for (let attempt = 0; attempt < 3; attempt++) {
					const resumed = execute(run.resume);
					const { elapsedMs, updatedAt, ...stable } = resumed.report;
					assert.deepEqual(resumed.requests, []);
					assert.equal(stable.stoppedBy, "BUDGET_EXHAUSTED");
					assert.equal(stable.coverage, "PARTIAL");
					assert.equal(stable.pending, before.pending);
					assert.equal(stable.requests, before.requests);
					assert.equal(stable.bytes, priorBytes + reservedBytes);
					assert.deepEqual(stable.items, before.items);
					assert.equal(
						readFileSync(blobPath(run.store, before.items[0].hash), "utf8"),
						expected.get(table),
					);
					assertLedger(run, stable, requests, [
						{ url: interruptedUrl, bytes: reservedBytes },
					]);
					first ??= stable;
					assert.deepEqual(stable, first);
				}
			},
		);
	}

	for (const phase of ["cursor", "published"]) {
		await t.test(`recovery is idempotent at the ${phase} boundary`, () => {
			const run = job(phase);
			const { requests: before } = execute(run.collect, { phase });
			const { report } = execute(["inspect", ...run.ref]);
			assert.equal(report.items.length, 0);
			assert.equal(report.coverage, "PARTIAL");
			assert.ok(report.pending > 0);
			assert.equal(report.reservedBytes, 0);
			assert.equal(
				report.bytes,
				before.reduce((total, request) => total + request.bytes, 0),
			);
			writeFileSync(
				join(cwd, "changed.json"),
				JSON.stringify({ ...config, maxRequests: config.maxRequests + 1 }),
			);
			const refused = execute(job(phase, "changed.json").resume, { status: 1 });
			assert.deepEqual(refused.requests, []);
			assert.deepEqual(execute(["inspect", ...run.ref]).report, report);
			const last = before.at(-1);
			if (phase === "cursor") {
				assert.equal(last.path, "/feed");
				assert.ok(!report.edges.some((e) => e.method === "pagination"));
			} else {
				const original = expected.get(`https://${last.host}${last.path}`);
				const digest = hash(original);
				assert.equal(
					readFileSync(blobPath(run.store, digest), "utf8"),
					original,
				);
				assert.deepEqual(
					execute(["verify", ...run.ref]).report.reconciliation
						.unreferencedBlobs,
					[digest],
				);
			}
			const after = execute(run.resume);
			assertArchive(after.report, run.store);
			assertLedger(run, after.report, [...before, ...after.requests]);
			assertRestartIsIdle(run, after.report);
			assert.deepEqual(readdirSync(join(run.store, "staging")), []);
			assert.equal(execute(["verify", ...run.ref]).report.ok, true);
		});
	}

	await t.test(
		"recovery discards partial staging and settles the interrupted transfer once",
		() => {
			const run = job("interrupt");
			const { requests: before } = execute(run.collect, { phase: "interrupt" });
			assert.equal(before.at(-1)?.path, interruptedPath);
			const { report: paused } = execute(["inspect", ...run.ref]);
			assert.equal(paused.requests, before.length);
			assert.equal(paused.reservedBytes, config.maxFileBytes);
			const staging = join(run.store, "staging");
			const parts = readdirSync(staging);
			assert.equal(parts.length, 1);
			assert.equal(readFileSync(join(staging, parts[0]), "utf8"), "%PDF-1.4");
			const blobs = readdirSync(join(run.store, "blobs", "sha256"), {
				recursive: true,
			}).filter((name) => name.length > 2);
			const valid = new Set([...expected.values()].map(hash));
			for (const name of blobs) {
				const bytes = readFileSync(join(run.store, "blobs", "sha256", name));
				assert.ok(valid.has(hash(bytes)), name);
				assert.ok(name.endsWith(hash(bytes)), name);
			}
			const { report, requests: after } = execute(run.resume);
			assertArchive(report, run.store);
			assertLedger(
				run,
				report,
				[...before.slice(0, -1), ...after],
				[{ url: interruptedUrl, bytes: paused.reservedBytes }],
			);
			assertRestartIsIdle(run, report);
			assert.deepEqual(readdirSync(staging), []);
			assert.ok(after.some((r) => r.path === interruptedPath));
			for (const item of paused.items) {
				assert.deepEqual(
					report.items.find(({ url }) => url === item.url),
					item,
				);
				assert.ok(
					!after.some(
						({ host, path }) => `https://${host}${path}` === item.url,
					),
				);
			}
			assert.equal(execute(["verify", ...run.ref]).report.ok, true);
		},
	);

	await t.test(
		"recovery charges repeated crashes on the same pending document separately",
		() => {
			const run = job("repeated-crash", "repeated-crash.json");
			const reservedBytes = 512;
			const finalBytes = Buffer.byteLength(expected.get(interruptedUrl));
			const maxBytes = priorBytes + 2 * reservedBytes + finalBytes;
			writeFileSync(
				join(cwd, "repeated-crash.json"),
				JSON.stringify({
					seeds: [table, interruptedUrl],
					origins: [site, files],
					delayMs: 0,
					maxRequests: 6,
					maxBytes,
					maxFileBytes: reservedBytes,
				}),
			);

			const before = execute(run.collect, { phase: "reserved" });
			assert.deepEqual(
				before.requests.map(({ host, path }) => `https://${host}${path}`),
				[`${site}/robots.txt`, table, `${files}/robots.txt`],
			);
			const reserved = execute(["inspect", ...run.ref]).report;
			assert.equal(reserved.requests, 4);
			assert.equal(reserved.bytes, priorBytes);
			assert.equal(reserved.reservedBytes, reservedBytes);
			assert.equal(reserved.pending, 1);
			assert.deepEqual(
				reserved.items.map(({ url }) => url),
				[table],
			);

			const interrupted = execute(run.resume, { phase: "interrupt" });
			assert.deepEqual(
				interrupted.requests.map(({ path }) => path),
				[interruptedPath],
			);
			const paused = execute(["inspect", ...run.ref]).report;
			assert.equal(paused.requests, 5);
			assert.equal(paused.bytes, priorBytes + reservedBytes);
			assert.equal(paused.reservedBytes, reservedBytes);
			assert.equal(paused.pending, 1);
			assert.deepEqual(paused.items, reserved.items);
			const staging = join(run.store, "staging");
			const parts = readdirSync(staging);
			assert.equal(parts.length, 1);
			assert.equal(readFileSync(join(staging, parts[0]), "utf8"), "%PDF-1.4");

			const after = execute(run.resume);
			assert.deepEqual(
				after.requests.map(({ path }) => path),
				[interruptedPath],
			);
			assertArchive(
				after.report,
				run.store,
				new Map([table, interruptedUrl].map((url) => [url, expected.get(url)])),
			);
			assert.equal(after.report.requests, 6);
			assert.equal(after.report.bytes, maxBytes);
			assertLedger(
				run,
				after.report,
				[...before.requests, ...after.requests],
				[
					{ url: interruptedUrl, bytes: reservedBytes },
					{ url: interruptedUrl, bytes: reservedBytes },
				],
			);
			assertRestartIsIdle(run, after.report);
			assert.deepEqual(readdirSync(staging), []);
			assert.equal(execute(["verify", ...run.ref]).report.ok, true);
		},
	);

	await t.test(
		"recovery preserves a committed reference without downloading it again",
		() => {
			const run = job("referenced");
			const { requests: before } = execute(run.collect, {
				phase: "referenced",
			});
			const { report: paused } = execute(["inspect", ...run.ref]);
			assert.equal(paused.coverage, "PARTIAL");
			assert.ok(paused.pending > 0);
			assert.equal(before.at(-1)?.path, interruptedPath);
			assert.ok(paused.items.some(({ url }) => url === interruptedUrl));
			assert.equal(execute(["verify", ...run.ref]).report.ok, true);

			const { report, requests: after } = execute(run.resume);
			assertArchive(report, run.store);
			for (const item of paused.items) {
				assert.deepEqual(
					report.items.find(({ url }) => url === item.url),
					item,
				);
				assert.ok(
					!after.some(
						({ host, path }) => `https://${host}${path}` === item.url,
					),
				);
			}
			assertLedger(run, report, [...before, ...after]);
			assertRestartIsIdle(run, report);
			assert.equal(execute(["verify", ...run.ref]).report.ok, true);
		},
	);

	for (const damage of ["missing", "corrupt"]) {
		await t.test(
			`resume refuses a ${damage} committed original before requesting more work`,
			() => {
				const run = job(damage);
				execute(run.collect, { phase: "referenced" });
				const { report } = execute(["inspect", ...run.ref]);
				assert.equal(report.coverage, "PARTIAL");
				assert.ok(report.pending > 0);
				const { hash, url } = report.items.find(
					({ url }) => url === interruptedUrl,
				);
				const original = blobPath(run.store, hash);
				if (damage === "missing") rmSync(original);
				else writeFileSync(original, Buffer.alloc(expected.get(url).length));
				const verified = execute(["verify", ...run.ref], { status: 1 });
				assert.equal(verified.report.ok, false);
				assert.deepEqual(verified.report.failed, [{ hash, url }]);
				for (let attempt = 0; attempt < 2; attempt++) {
					const failed = execute(run.resume, { status: 1 });
					assert.deepEqual(failed.requests, []);
					assert.deepEqual(execute(["inspect", ...run.ref]).report, report);
				}
			},
		);
	}
});
