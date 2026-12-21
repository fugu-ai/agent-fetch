import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// A node:test filter can silently skip the entire compatibility suite.
if (
	[process.env.NODE_OPTIONS, ...process.execArgv].some((value) =>
		value?.includes("--test"),
	)
) {
	throw new Error(
		"Remove Node test selection options before checking compatibility.",
	);
}

const root = join(import.meta.dirname, "..");
const dependencies = join(root, "node_modules");
const mock = join(root, "test", "fixtures", "archive.js");
const v08Revision = "27472e97c227c01894bbcb0beac00acac3fd20c0";
const previousRevision = "9175ef067a951e6fb3ed845907a64d22c6074b0a";
const legacyRevision = "1dd5161e1c911e7eb805d35e6bc9ebdc9f727b08";
const preMediaRevision = "9aca896b8e834c397f9beb67c6ad5fdbae887113";
const site = "https://archive.example.org";
const files = "https://files.example.org";
const table = `${site}/table.csv`;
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
const job = (store, run) => ["--store", store, "--run", run];
const compare = (store, from, to) => [
	"diff",
	"--store",
	store,
	"--from",
	from,
	"--to",
	to,
];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const jsonLines = (output) =>
	output
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));

function command(cwd, program, args) {
	return execFileSync(program, args, {
		cwd,
		encoding: "utf8",
		timeout: 90_000,
	});
}

function install(parent, label, revision) {
	const cwd = join(parent, label);
	mkdirSync(cwd);
	let source = root;
	if (revision) {
		source = join(cwd, "source");
		mkdirSync(source);
		const archived = join(cwd, "source.tar");
		command(root, "git", [
			"archive",
			"--format=tar",
			"--output",
			archived,
			revision,
		]);
		command(source, "tar", ["-xf", archived]);
		// The historical writers have no runtime dependencies. Use the checkout's dev toolchain.
		symlinkSync(dependencies, join(source, "node_modules"), "dir");
	}
	const npmOptions = [
		"--offline",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
		"--cache",
		join(parent, "npm-cache"),
	];
	command(source, "npm", ["run", "build"]);
	const [{ filename }] = JSON.parse(
		command(source, "npm", [
			"pack",
			"--json",
			"--pack-destination",
			cwd,
			...npmOptions,
		]),
	);
	command(cwd, "npm", ["install", join(cwd, filename), ...npmOptions]);
	const cli = join(cwd, "node_modules", ".bin", "agent-fetch");
	const log = join(cwd, "requests.jsonl");

	return {
		cwd,
		execute(
			args,
			{
				phase = "normal",
				status = 0,
				input = "",
				error,
				allowRequests = false,
			} = {},
		) {
			writeFileSync(log, "");
			const result = spawnSync(
				process.execPath,
				["--import", mock, cli, ...args],
				{
					cwd,
					env: { ...process.env, ARCHIVE_PHASE: phase },
					input,
					encoding: "utf8",
					timeout: 20_000,
				},
			);
			if (result.error) throw result.error;
			const context = `${label}: ${args.join(" ")}\n${result.stderr}\n${result.stdout}`;
			assert.equal(result.status, status, context);
			if (error) {
				assert.match(result.stderr, error, context);
				assert.equal(result.stdout, "", context);
			}
			const requests = jsonLines(readFileSync(log, "utf8"));
			if (!allowRequests) assert.deepEqual(requests, [], context);
			return { stdout: result.stdout, requests };
		},
	};
}

function json(client, args, options) {
	return JSON.parse(client.execute(args, options).stdout);
}

// SQLite's WAL index is transient. An empty WAL contains no committed records.
function snapshot(store) {
	const entries = new Map();
	function capture(relative) {
		const path = join(store, relative);
		const stat = statSync(path);
		if (stat.isDirectory()) {
			entries.set(relative, { mode: stat.mode });
			for (const name of readdirSync(path).sort())
				capture(join(relative, name));
		} else if (
			relative !== "collection.sqlite-shm" &&
			(relative !== "collection.sqlite-wal" || stat.size > 0)
		) {
			entries.set(relative, {
				mode: stat.mode,
				sha256: hash(readFileSync(path)),
			});
		}
	}
	capture(".");
	return entries;
}

function inventory(report) {
	return report.items
		.map(({ url, hash, bytes }) => ({ url, hash, bytes }))
		.sort((a, b) => a.url.localeCompare(b.url));
}

function checkOriginals(store, report) {
	for (const item of report.items) {
		const original = readFileSync(
			join(store, "blobs", "sha256", item.hash.slice(0, 2), item.hash),
		);
		assert.equal(original.length, item.bytes, item.url);
		assert.equal(hash(original), item.hash, item.url);
	}
}

test("installed archive and consumer compatibility", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "agent-fetch-compatibility-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const previous = install(workspace, "previous", previousRevision);
	const current = install(workspace, "current");
	const configPath = join(workspace, "fixtures.json");
	writeFileSync(configPath, JSON.stringify(config));
	const configured = ["--config", configPath];
	const store = join(workspace, "v07-archive");
	assert.equal(
		previous.execute(["--version"]).stdout.trim(),
		"agent-fetch/0.7.0",
	);

	await t.test(
		"0.8.0 locked jobs replay and resume without a migration",
		() => {
			const v08 = install(workspace, "v08", v08Revision);
			assert.equal(
				v08.execute(["--version"]).stdout.trim(),
				"agent-fetch/0.8.0",
			);
			const archive = join(workspace, "v08-archive");
			const args = job(archive, "interrupted");
			const partial = json(v08, ["collect", ...configured, ...args, "-q"], {
				phase: "cancel",
				status: 130,
				allowRequests: true,
			});
			assert.ok(partial.pending && partial.items.length);
			const saved = snapshot(archive);
			assert.deepEqual(json(current, ["inspect", ...args]), partial);
			assert.deepEqual(
				json(current, ["verify", ...args]),
				json(v08, ["verify", ...args]),
			);
			assert.deepEqual(snapshot(archive), saved);
			const resumed = json(current, ["resume", ...configured, ...args, "-q"], {
				allowRequests: true,
			});
			assert.equal(resumed.coverage, "COMPLETE");
			assert.deepEqual(
				resumed.items.slice(0, partial.items.length),
				partial.items,
			);
			checkOriginals(archive, resumed);
			assert.equal(json(current, ["verify", ...args]).verifiedComplete, true);
		},
	);

	await t.test("previous public imports and offline CLI entry points", () => {
		const consumer = readFileSync(
			join(root, "test", "fixtures", "compatibility.mts"),
		);
		const version = JSON.parse(
			readFileSync(join(root, "package.json"), "utf8"),
		).version;
		assert.equal(
			current.execute(["-v"]).stdout.trim(),
			`agent-fetch/${version}`,
		);
		for (const client of [previous, current]) {
			writeFileSync(join(client.cwd, "consumer.mts"), consumer);
			command(client.cwd, join(dependencies, ".bin", "tsc"), [
				"--module",
				"nodenext",
				"--target",
				"ES2022",
				"--strict",
				"--typeRoots",
				join(dependencies, "@types"),
				"consumer.mts",
			]);
			command(client.cwd, process.execPath, ["consumer.mjs"]);
		}
		const help = current.execute(["--help"]).stdout;
		for (const name of [
			"extract",
			"plan",
			"collect",
			"map",
			"resume",
			"mcp",
			"list",
			"inspect",
			"diff",
			"verify",
		])
			assert.match(help, new RegExp(`agent-fetch ${name}\\b`));
		const planArgs = ["plan", "--url", `${site}/catalog`];
		assert.deepEqual(json(current, planArgs), json(previous, planArgs));
		const input = '<a href="/table.csv">Data</a>';
		const args = ["extract", "--file", "-", "--base", `${site}/catalog`];
		const extracted = json(current, args, { input });
		assert.deepEqual(extracted, json(previous, args, { input }));
		assert.equal(extracted.edges[0].url, table);
		const mapArgs = ["map", "--url", table, "--run", "mapping", "--quiet"];
		for (const client of [previous, current]) {
			const mapped = json(client, mapArgs, { allowRequests: true });
			assert.equal(mapped.mode, "map");
			assert.equal(mapped.pending, 0);
			assert.deepEqual(mapped.items, []);
		}
	});

	await t.test(
		"0.7.0 complete and interrupted runs replay without changing the store",
		() => {
			const completed = previous.execute(
				["collect", ...configured, ...job(store, "baseline")],
				{ allowRequests: true },
			);
			const lines = jsonLines(completed.stdout);
			const baseline = lines.at(-1);
			assert.equal(lines[0].type, "start");
			assert.ok(lines.some((line) => line.type === "acquired"));
			assert.equal(baseline.coverage, "COMPLETE");
			assert.equal(baseline.items.length, 16);
			assert.equal(baseline.requests, completed.requests.length);

			const interrupted = previous.execute(
				["collect", ...configured, ...job(store, "interrupted"), "-q"],
				{
					phase: "cancel",
					status: 130,
					allowRequests: true,
				},
			);
			const partial = JSON.parse(interrupted.stdout);
			assert.equal(partial.coverage, "PARTIAL");
			assert.ok(partial.pending > 0 && partial.items.length > 0);
			assert.ok(partial.items.length < baseline.items.length);
			assert.equal(partial.requests, interrupted.requests.length);

			const saved = snapshot(store);
			assert.deepEqual(
				json(current, ["list", "--store", store]),
				json(previous, ["list", "--store", store]),
			);
			for (const report of [baseline, partial]) {
				const args = job(store, report.run);
				assert.deepEqual(json(current, ["inspect", ...args]), report);
				const oldVerification = json(previous, ["verify", ...args]);
				assert.equal(oldVerification.ok, true);
				const verification = json(current, ["verify", ...args]);
				for (const key of Object.keys(oldVerification))
					assert.deepEqual(verification[key], oldVerification[key], key);
				const complete = report === baseline;
				assert.equal(verification.verifiedComplete, complete);
				assert.equal(verification.coverage, report.coverage);
				assert.equal(verification.checked, report.items.length);
				assert.deepEqual(
					json(current, ["verify", "--require-complete", ...args], {
						status: complete ? 0 : 1,
					}),
					verification,
				);
				checkOriginals(store, report);
			}
			const diffArgs = compare(store, "baseline", "interrupted");
			const diff = json(current, diffArgs);
			assert.deepEqual(diff, json(previous, diffArgs));
			assert.equal(
				diff.unobserved.length,
				baseline.items.length - partial.items.length,
			);
			assert.deepEqual(diff.withdrawn, []);

			const requests = [
				{
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-11-25" },
				},
				{ method: "notifications/initialized" },
				{ id: 2, method: "tools/list" },
			].map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }));
			const mcpArgs = ["mcp", ...configured, ...job(store, "baseline")];
			function mcp(client) {
				const [init, listed] = jsonLines(
					client.execute(mcpArgs, { input: `${requests.join("\n")}\n` }).stdout,
				);
				assert.equal(init.id, 1);
				assert.equal(init.result.protocolVersion, "2025-11-25");
				assert.equal(init.result.serverInfo.name, "agent-fetch");
				assert.equal(listed.id, 2);
				return listed.result.tools.map(({ name, inputSchema }) => ({
					name,
					inputSchema,
				}));
			}
			assert.deepEqual(mcp(current), mcp(previous));
			assert.deepEqual(snapshot(store), saved);
		},
	);

	await t.test(
		"current writer resumes 0.7.0 work without repeating committed downloads",
		() => {
			const baseline = json(previous, ["inspect", ...job(store, "baseline")]);
			const args = job(store, "interrupted");
			const partial = json(previous, ["inspect", ...args]);
			const attempt = current.execute(
				["resume", ...configured, ...args, "--quiet"],
				{ allowRequests: true },
			);
			const resumed = JSON.parse(attempt.stdout);
			assert.equal(resumed.coverage, "COMPLETE");
			assert.equal(resumed.pending, 0);
			assert.deepEqual(inventory(resumed), inventory(baseline));
			assert.equal(
				resumed.requests,
				partial.requests + attempt.requests.length,
			);
			assert.equal(
				resumed.bytes,
				partial.bytes +
					attempt.requests.reduce((sum, req) => sum + req.bytes, 0),
			);
			assert.deepEqual(
				resumed.items.slice(0, partial.items.length),
				partial.items,
			);
			for (const { url } of partial.items) {
				const { host, pathname } = new URL(url);
				assert.ok(
					!attempt.requests.some(
						(request) => request.host === host && request.path === pathname,
					),
					url,
				);
			}
			assert.ok(
				attempt.requests.some((request) => request.path === "/2020/report.pdf"),
			);
			checkOriginals(store, resumed);
			assert.equal(
				json(current, ["verify", "--require-complete", ...args])
					.verifiedComplete,
				true,
			);
			assert.deepEqual(json(current, ["inspect", ...args]), resumed);
			const diff = json(current, compare(store, "baseline", "interrupted"));
			assert.deepEqual(diff.changed, []);
			assert.deepEqual(diff.added, []);
			assert.deepEqual(diff.missing, []);

			const revised = json(
				current,
				["collect", ...configured, ...job(store, "revised"), "-q"],
				{
					phase: "revision",
					allowRequests: true,
				},
			);
			assert.equal(revised.coverage, "PARTIAL");
			const revision = json(current, compare(store, "baseline", "revised"));
			assert.deepEqual(revision.changed, [table]);
			assert.deepEqual(revision.metadataChanged, [`${files}/2024/report.pdf`]);
			assert.ok(revision.unobserved.length > 0);
			assert.deepEqual(revision.withdrawn, []);
		},
	);

	await t.test(
		"damaged originals retain the default verify failure behavior",
		() => {
			const damaged = join(workspace, "damaged");
			cpSync(store, damaged, { recursive: true });
			const args = job(damaged, "baseline");
			const baseline = json(previous, ["inspect", ...args]);
			const item = baseline.items.find(({ url }) => url === table);
			writeFileSync(
				join(damaged, "blobs", "sha256", item.hash.slice(0, 2), item.hash),
				"synthetic damage",
			);
			const saved = snapshot(damaged);
			for (const client of [previous, current]) {
				const result = json(client, ["verify", ...args], { status: 1 });
				assert.equal(result.ok, false);
				assert.deepEqual(result.failed, [{ url: table, hash: item.hash }]);
			}
			assert.deepEqual(snapshot(damaged), saved);
		},
	);

	await t.test(
		"0.3.0 plaintext archives remain readable and reject writes",
		() => {
			const legacy = install(workspace, "legacy", legacyRevision);
			const plaintext = join(workspace, "plaintext");
			const seedArgs = ["--url", table];
			assert.equal(
				legacy.execute(["--version"]).stdout.trim(),
				"agent-fetch/0.3.0",
			);
			for (const run of ["first", "second"]) {
				const report = json(
					legacy,
					["collect", ...seedArgs, ...job(plaintext, run), "-q"],
					{
						phase: run === "first" ? "normal" : "revision",
						allowRequests: true,
					},
				);
				assert.equal(report.items.length, 1);
			}
			const saved = snapshot(plaintext);
			assert.ok(!saved.has("collection.key"));
			assert.deepEqual(
				json(current, ["list", "--store", plaintext]).map(({ run }) => run),
				["first", "second"],
			);
			const first = job(plaintext, "first");
			const report = json(current, ["inspect", ...first]);
			assert.equal(report.items[0].hash, hash("year,count\n2024,7\n"));
			const verification = json(current, ["verify", ...first]);
			assert.equal(verification.ok, true);
			assert.equal(verification.checked, 1);
			assert.deepEqual(
				json(current, compare(plaintext, "first", "second")).changed,
				[table],
			);
			assert.deepEqual(snapshot(plaintext), saved);
			for (const [name, run] of [
				["resume", "first"],
				["collect", "new"],
			]) {
				current.execute([name, ...seedArgs, ...job(plaintext, run)], {
					status: 1,
					error: /Legacy checkpoint is read-only/,
				});
				assert.deepEqual(snapshot(plaintext), saved);
			}
		},
	);

	await t.test(
		"0.6.0 cannot resume a run with the 0.7.0 direct-media policy",
		() => {
			const older = install(workspace, "pre-media", preMediaRevision);
			assert.equal(
				older.execute(["--version"]).stdout.trim(),
				"agent-fetch/0.6.0",
			);
			const mediaConfig = join(workspace, "direct-media.json");
			writeFileSync(
				mediaConfig,
				JSON.stringify({ ...config, directMedia: true }),
			);
			const mediaStore = join(workspace, "media-archive");
			const mediaArgs = job(mediaStore, "media");
			const configuredMedia = ["--config", mediaConfig];
			const partial = json(
				previous,
				["collect", ...configuredMedia, ...mediaArgs, "-q"],
				{
					phase: "cancel",
					status: 130,
					allowRequests: true,
				},
			);
			assert.ok(partial.pending > 0);
			const saved = snapshot(mediaStore);
			older.execute(["resume", ...configuredMedia, ...mediaArgs], {
				status: 1,
				error: /Unknown configuration option: directMedia/,
			});
			assert.deepEqual(snapshot(mediaStore), saved);
			older.execute(["resume", ...configured, ...mediaArgs], {
				status: 1,
				error: /Resume policy differs from the stored job/,
			});
			assert.deepEqual(snapshot(mediaStore), saved);
			assert.equal(
				json(current, ["resume", ...configuredMedia, ...mediaArgs, "-q"], {
					allowRequests: true,
				}).coverage,
				"COMPLETE",
			);
		},
	);
});
