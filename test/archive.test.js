import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
for (let year = 2013; year <= 2024; year++) {
	const url =
		year === 2023 ? `${site}/alias.pdf` : `${files}/${year}/report.pdf`;
	expected.set(url, `%PDF-1.4\nReport ${year}\n%%EOF\n`);
}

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
		if (phase === "interrupt" || phase === "published") {
			assert.equal(result.signal, "SIGKILL", info);
			if (phase === "interrupt")
				assert.equal(requests.at(-1)?.path, "/2020/report.pdf");
			return { requests };
		}
		assert.equal(result.status, status, info);
		const lines = jsonLines(result.stdout);
		return { requests, report: lines.at(-1), lines };
	}
	return { cwd, execute };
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

test("installed CLI collects, interrupts, resumes, compares and verifies a synthetic archive offline", async (t) => {
	const { cwd, execute } = install(t);
	const store = join(cwd, "archive");
	const args = (run, storePath = store) => ["--store", storePath, "--run", run];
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
	assert.equal(first.requests, requests.length);
	assert.equal(
		first.bytes,
		requests.reduce((sum, r) => sum + r.bytes, 0),
	);
	assert.deepEqual(
		new Set(first.edges.filter((e) => e.url === table).map((e) => e.parent)),
		new Set([`${site}/catalog`, `${site}/feed`, `${site}/next`]),
	);
	assert.equal(requests.filter((r) => r.path === "/table.csv").length, 1);
	for (const host of [new URL(site).host, new URL(files).host]) {
		const own = requests.filter((r) => r.host === host);
		assert.equal(own[0].path, "/robots.txt");
		assert.equal(own.filter((r) => r.path === "/robots.txt").length, 1);
	}
	assert.deepEqual(execute(["inspect", ...args("first")]).report, first);
	assert.equal(execute(["verify", ...args("first")]).report.ok, true);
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
			for (const path of ["/older", "/form.pdf"])
				assert.ok(
					second.gaps.some((g) => g.url.endsWith(path) && g.reason),
					JSON.stringify(second.gaps),
				);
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
			assert.ok(
				diff.unobserved.some((url) => url.endsWith("/2013/report.pdf")),
			);
		},
	);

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
		assert.ok(denied.report.gaps.some((g) => g.reason === "ROBOTS_DENIED"));
		assert.deepEqual(
			denied.report.items.map((i) => i.url),
			[table],
		);
	});

	await t.test("empty feed needs explicit exhaustion evidence", () => {
		const ambiguous = execute(collect("ambiguous"), { phase: "empty" }).report;
		assert.equal(ambiguous.coverage, "UNKNOWN");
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
		"feed contributes one additional original at the same limits",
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
			assert.ok(first.requests > links.requests);
			assert.ok(first.bytes > links.bytes);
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
			assertArchive(
				execute(["resume", "--config", "config.json", ...args("cancelled")])
					.report,
				store,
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
				const { report } = execute(collect(run), { phase: "retired" });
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
		},
	);

	await t.test(
		"a crash after publishing bytes cannot create a dangling reference",
		() => {
			const recovery = join(cwd, "published");
			const job = args("publication", recovery);
			execute(collect("publication", recovery), { phase: "published" });
			const { report } = execute(["inspect", ...job]);
			assert.equal(report.items.length, 0);
			assert.equal(report.coverage, "PARTIAL");
			assert.ok(report.pending > 0);
			assertArchive(
				execute(["resume", "--config", "config.json", ...job]).report,
				recovery,
			);
			assert.deepEqual(readdirSync(join(recovery, "staging")), []);
		},
	);

	await t.test(
		"a fresh process can finish a half-written transfer without publishing partial bytes",
		() => {
			const recovery = join(cwd, "recovery");
			const job = args("crash", recovery);
			const { requests: before } = execute(collect("crash", recovery), {
				phase: "interrupt",
			});
			const staging = join(recovery, "staging");
			const parts = readdirSync(staging);
			assert.equal(parts.length, 1);
			assert.equal(readFileSync(join(staging, parts[0]), "utf8"), "%PDF-1.4");
			const blobs = readdirSync(join(recovery, "blobs", "sha256"), {
				recursive: true,
			}).filter((name) => name.length > 2);
			const valid = new Set([...expected.values()].map(hash));
			for (const name of blobs) {
				const bytes = readFileSync(join(recovery, "blobs", "sha256", name));
				assert.ok(valid.has(hash(bytes)), name);
				assert.ok(name.endsWith(hash(bytes)), name);
			}
			const { report, requests: after } = execute([
				"resume",
				"--config",
				"config.json",
				...job,
			]);
			assertArchive(report, recovery);
			assert.deepEqual(readdirSync(staging), []);
			assert.equal(report.requests, before.length + after.length);
			assert.ok(after.some((r) => r.path === "/2020/report.pdf"));
			for (const r of before
				.slice(0, -1)
				.filter((r) => r.path.endsWith(".pdf") || r.path.endsWith(".csv"))) {
				assert.ok(!after.some((a) => a.path === r.path), `replayed ${r.path}`);
			}
			assert.equal(execute(["verify", ...job]).report.ok, true);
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

	await t.test(
		"resume refuses damaged committed data before requesting more work",
		() => {
			const broken = join(cwd, "broken");
			const job = args("damaged", broken);
			const { report } = execute(collect("damaged", broken), {
				phase: "cancel",
				status: 130,
			});
			assert.equal(report.coverage, "PARTIAL");
			assert.ok(report.items.length > 0);
			writeFileSync(blobPath(broken, report.items[0].hash), "tampered");
			const failed = execute(["resume", "--config", "config.json", ...job], {
				status: 1,
			});
			assert.deepEqual(failed.requests, []);
			assert.equal(execute(["inspect", ...job]).report.coverage, "PARTIAL");
		},
	);

	await t.test("corruption is visible to verify and its caller", () => {
		const digest = hash(expected.get(table));
		writeFileSync(blobPath(store, digest), "tampered");
		const { report } = execute(["verify", ...args("first")], { status: 1 });
		assert.equal(report.ok, false);
		assert.ok(
			JSON.stringify(report).includes(digest) ||
				JSON.stringify(report).includes(table),
		);
	});
});
