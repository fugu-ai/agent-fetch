import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import fc from "fast-check";
import { events, inspect } from "@fugu-ai/agent-fetch/collector";

const origin = "http://93.184.216.34";
const documents = "http://93.184.216.35";
const outside = "http://93.184.216.36";

const redirectStatus = fc.constantFrom(301, 302, 303, 307, 308);
const scenarioArbitrary = fc.record({
	marker: fc.nat(),
	redirects: fc.array(redirectStatus, {
		minLength: 1,
		maxLength: 3,
	}),
	aliasStatus: redirectStatus,
	terminalStatus: redirectStatus,
	terminal: fc.constantFrom("allowed", "blocked", "outside"),
	copies: fc.integer({ min: 2, max: 5 }),
	pdfPadding: fc.integer({ min: 0, max: 64 }),
});

function fixture(scenario, reverse = false) {
	const secret = `synthetic-secret-${scenario.marker}`;
	const scoped = (host, path) => `${host}${path}?fixture_token=${secret}`;
	const seed = scoped(origin, "/catalog");
	const listing = scoped(origin, "/listing");
	const alias = scoped(origin, "/alias.pdf");
	const bridge = scoped(documents, "/bridge.pdf");
	const terminal = scoped(
		scenario.terminal === "outside" ? outside : documents,
		scenario.terminal === "blocked" ? "/blocked.pdf" : "/report.pdf",
	);
	const excluded = scoped(outside, "/elsewhere");
	const pdf = `%PDF-1.7\n${"x".repeat(scenario.pdfPadding)}\n%%EOF\n`;
	const robots = "User-agent: *\nDisallow: /blocked.pdf\n";
	const redirects = [
		seed,
		...scenario.redirects.slice(1).map((_, i) => scoped(origin, `/hop-${i}`)),
		listing,
	];
	const links = [
		...Array.from(
			{ length: scenario.copies },
			(_, i) => `<a href="${alias}#copy-${i}" title="${alias}">${alias}</a>`,
		),
		`<a href="${excluded}">Other site</a>`,
	];
	if (reverse) links.reverse();
	const html = links.join("");
	const mainRobots = `${origin}/robots.txt`;
	const docRobots = `${documents}/robots.txt`;
	const routes = new Map([
		[mainRobots, { status: 404, body: "" }],
		[docRobots, { status: 200, body: robots }],
		[listing, { status: 200, body: html, type: "text/html" }],
		[alias, { status: scenario.aliasStatus, location: bridge, body: "" }],
		[bridge, { status: scenario.terminalStatus, location: terminal, body: "" }],
		[terminal, { status: 200, body: pdf, type: "application/pdf" }],
	]);
	for (const [i, status] of scenario.redirects.entries())
		routes.set(redirects[i], { status, location: redirects[i + 1], body: "" });
	const expectedRequests = [
		mainRobots,
		...redirects,
		alias,
		docRobots,
		bridge,
		...(scenario.terminal === "allowed" ? [terminal] : []),
	];
	return { terminal, html, pdf, routes, seed, secret, expectedRequests };
}

function offline(t) {
	let route;
	t.mock.method(net.Socket.prototype, "connect", () =>
		assert.fail("Unexpected socket connection"),
	);
	t.mock.method(http.Agent.prototype, "createConnection", ({ host }) => {
		let request = "";
		return new Duplex({
			read() {},
			write(data, _, done) {
				request += data.toString();
				if (!request.includes("\r\n\r\n")) return done();
				const reply = route(`http://${host}${request.split(" ")[1]}`);
				if (!reply) return done(new Error("Unexpected fixture request"));
				const { status, location, type, body } = reply;
				const headers = [
					`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}`,
					"Connection: close",
					`Content-Length: ${Buffer.byteLength(body)}`,
				];
				if (location) headers.push(`Location: ${location}`);
				if (type) headers.push(`Content-Type: ${type}`);
				done();
				this.push(`${headers.join("\r\n")}\r\n\r\n${body}`);
				this.push(null);
			},
		});
	});
	return (serve) => {
		route = serve;
	};
}

async function runFixture(serve, sample, limits = {}) {
	const config = {
		seeds: [sample.seed],
		origins: [origin],
		documentOrigins: [documents],
		delayMs: 0,
		...limits,
	};
	const requests = [];
	serve((url) => {
		requests.push(url);
		return sample.routes.get(url);
	});
	const store = mkdtempSync(join(tmpdir(), "af-properties-"));
	const job = { store, run: "property" };
	try {
		const log = [];
		const iterator = events(config, job);
		let step = await iterator.next();
		while (!step.done) {
			log.push(step.value);
			step = await iterator.next();
		}
		const report = step.value;
		const manifest = readFileSync(
			join(store, "runs", job.run, "manifest.jsonl"),
			"utf8",
		);
		assert.deepEqual(inspect(job), report);
		for (const output of [
			JSON.stringify(report),
			JSON.stringify(log),
			manifest,
		]) {
			assert.ok(!output.includes(sample.secret), "Query value was exposed");
			assert.ok(!output.includes("fixture_token"), "Query name was exposed");
			assert.ok(!output.includes("#copy-"), "Link fragment was exposed");
		}
		const publishedSeed = new URL(report.scope.seeds[0]);
		assert.match(publishedSeed.search, /^\?redacted=[a-f0-9]{16}$/);
		return { requests, log, report };
	} finally {
		rmSync(store, { recursive: true, force: true });
	}
}

function withoutQuery(url) {
	const { origin, pathname } = new URL(url);
	return origin + pathname;
}

function assertAccounting({ requests, log, report }, sample) {
	const reservations = log.filter((entry) => entry.type === "request");
	const approvals = log.filter(
		(entry) => entry.type === "admission" && entry.decision === "approved",
	);
	const responses = log.filter((entry) => entry.type === "response");
	assert.equal(report.requests, requests.length);
	assert.equal(reservations.length, requests.length);
	assert.equal(responses.length, requests.length);
	assert.equal(approvals.length, requests.length);
	assert.equal(report.reservedBytes, 0);
	assert.ok(report.requests <= report.scope.maxRequests);

	const rawByPublic = new Map();
	let bytes = 0;
	for (const [i, raw] of requests.entries()) {
		const reservation = reservations[i];
		const approval = approvals[i];
		const response = responses[i];
		assert.equal(reservation.url, response.url);
		assert.equal(approval.url, reservation.url);
		assert.equal(approval.purpose, reservation.purpose);
		const actual = new URL(reservation.url);
		assert.equal(withoutQuery(reservation.url), withoutQuery(raw));
		if (new URL(raw).search)
			assert.match(actual.search, /^\?redacted=[a-f0-9]{16}$/);
		else assert.equal(actual.search, "");
		rawByPublic.set(reservation.url, raw);
		assert.ok(reservation.limit <= report.scope.maxBytes - bytes);
		if (new URL(raw).pathname.endsWith(".pdf"))
			assert.equal(
				reservation.limit,
				Math.min(report.scope.maxFileBytes, report.scope.maxBytes - bytes),
			);
		assert.ok(response.bytes >= 0 && response.bytes <= reservation.limit);
		const reply = sample.routes.get(raw);
		const length = Buffer.byteLength(reply.body);
		const oversized = length > reservation.limit;
		assert.equal(response.status, reply.status);
		assert.equal(response.error, oversized ? "TOO_LARGE" : undefined);
		assert.equal(response.bytes, oversized ? 0 : length);
		bytes += response.bytes;
	}

	for (const entry of log.filter((e) => e.type === "admission" && e.hop > 0)) {
		const source = sample.routes.get(rawByPublic.get(entry.from));
		assert.ok(
			source?.location,
			"Redirect admission must refer to a preceding response",
		);
		assert.equal(entry.redirectStatus, source.status);
		const next = new URL(entry.url);
		assert.equal(withoutQuery(entry.url), withoutQuery(source.location));
		assert.match(next.search, /^\?redacted=[a-f0-9]{16}$/);
		if (entry.decision === "approved") {
			assert.equal(rawByPublic.get(entry.url), source.location);
			assert.ok(
				requests.indexOf(source.location) >
					requests.indexOf(rawByPublic.get(entry.from)),
			);
		}
	}
	assert.equal(report.bytes, bytes);
	assert.ok(report.bytes <= report.scope.maxBytes);
	for (const item of report.items)
		assert.ok(item.bytes <= report.scope.maxFileBytes);
}

async function check(t, property, numRuns) {
	const result = await fc.check(property, {
		seed: Number(process.env.FC_SEED ?? 53008),
		path: process.env.FC_PATH,
		numRuns,
	});
	if (result.failed) {
		t.diagnostic(
			`Replay with FC_SEED=${result.seed} FC_PATH=${result.counterexamplePath ?? ""} node --test --test-name-pattern='${t.name}' test/properties.test.js`,
		);
		assert.fail(fc.defaultReportMessage(result));
	}
}

test("generated redirect approvals and coverage survive reordered duplicate links", async (t) => {
	const serve = offline(t);
	await check(
		t,
		fc.asyncProperty(scenarioArbitrary, async (scenario) => {
			const sample = fixture(scenario);
			const baseline = await runFixture(serve, sample);
			const reordered = await runFixture(serve, fixture(scenario, true));
			for (const run of [baseline, reordered]) {
				assertAccounting(run, sample);
				assert.deepEqual(run.requests, sample.expectedRequests);
				const { report, log } = run;
				const aliases = report.edges.filter(
					(e) => new URL(e.url).pathname === "/alias.pdf",
				);
				assert.equal(aliases.length, scenario.copies);
				assert.equal(aliases.filter((e) => e.decision === "queued").length, 1);
				assert.equal(
					aliases.filter((e) => e.decision === "duplicate").length,
					scenario.copies - 1,
				);
				assert.equal(
					report.edges.filter((e) => e.decision === "outside").length,
					1,
				);

				const allowed = scenario.terminal === "allowed";
				const reason =
					scenario.terminal === "blocked" ? "ROBOTS_DENIED" : "DENIED_URL";
				const target = log.find(
					(entry) =>
						entry.type === "admission" &&
						entry.hop === 2 &&
						withoutQuery(entry.url) === withoutQuery(sample.terminal),
				);
				assert.equal(target?.decision, allowed ? "approved" : "refused");
				assert.equal(target.reason, allowed ? undefined : reason);
				assert.equal(report.items.length, Number(allowed));
				assert.equal(report.coverage, allowed ? "COMPLETE" : "PARTIAL");
				assert.deepEqual(
					report.sources[0].evidence.map((e) => e.reason),
					allowed ? [] : [reason],
				);
			}
			assert.deepEqual(reordered.report.sources, baseline.report.sources);
		}),
		24,
	);
});

// All fixture responses declare their length, so rejecting a body ends this
// single work chain without charging any bytes for the rejected body.
function boundedRequests(sample, { maxRequests, maxBytes, maxFileBytes }) {
	let remaining = maxBytes;
	const requests = [];
	for (const url of sample.expectedRequests) {
		if (requests.length === maxRequests || remaining === 0) break;
		requests.push(url);
		const size = Buffer.byteLength(sample.routes.get(url).body);
		const document = new URL(url).pathname.endsWith(".pdf");
		if (size > remaining || (document && size > maxFileBytes)) break;
		remaining -= size;
	}
	return requests;
}

test("generated collection and per-file limits bound redirects and body accounting", async (t) => {
	const serve = offline(t);
	const limits = fc.record({
		maxRequests: fc.integer({ min: 1, max: 11 }),
		pageAllowance: fc.integer({ min: -1, max: 128 }),
		fileAllowance: fc.integer({ min: -2, max: 2 }),
	});
	await check(
		t,
		fc.asyncProperty(scenarioArbitrary, limits, async (scenario, caps) => {
			const sample = fixture(scenario);
			const policy = {
				maxRequests: caps.maxRequests,
				maxBytes: Buffer.byteLength(sample.html) + caps.pageAllowance,
				maxFileBytes: Buffer.byteLength(sample.pdf) + caps.fileAllowance,
			};
			const run = await runFixture(serve, sample, policy);
			assert.deepEqual(run.requests, boundedRequests(sample, policy));
			assertAccounting(run, sample);
			const complete =
				scenario.terminal === "allowed" &&
				policy.maxRequests >= sample.expectedRequests.length &&
				policy.maxBytes >= totalBytes(sample) &&
				policy.maxFileBytes >= Buffer.byteLength(sample.pdf);
			assert.equal(run.report.coverage, complete ? "COMPLETE" : "PARTIAL");
			assert.equal(run.report.items.length, Number(complete));
		}),
		40,
	);
});

function totalBytes(sample) {
	return sample.expectedRequests.reduce(
		(sum, url) => sum + Buffer.byteLength(sample.routes.get(url).body),
		0,
	);
}

test("each terminal budget accepts the exact cost and rejects one unit less", async (t) => {
	const serve = offline(t);
	const sample = fixture({
		marker: 1,
		redirects: [301],
		aliasStatus: 302,
		terminalStatus: 307,
		terminal: "allowed",
		copies: 2,
		pdfPadding: 10,
	});
	const exact = {
		maxRequests: sample.expectedRequests.length,
		maxBytes: totalBytes(sample),
		maxFileBytes: Buffer.byteLength(sample.pdf),
	};
	for (const field of [null, ...Object.keys(exact)]) {
		const limits = { ...exact };
		if (field) limits[field]--;
		const run = await runFixture(serve, sample, limits);
		assertAccounting(run, sample);
		assert.deepEqual(run.requests, boundedRequests(sample, limits));
		assert.equal(run.report.coverage, field ? "PARTIAL" : "COMPLETE");
		assert.equal(run.report.items.length, field ? 0 : 1);
	}
});
