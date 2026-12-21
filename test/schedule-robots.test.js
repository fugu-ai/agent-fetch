import { createHash } from "node:crypto";
import { operatorPolicy } from "../dist/collector/operator.js";
import {
	agentEvents,
	agentBudget,
	agentRun,
} from "../dist/collector/acquisition.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import {
	collect,
	events,
	inspect,
	plan,
	verify,
	verifyArchive,
} from "@fugu-ai/agent-fetch/collector";
import { parseRobots } from "@fugu-ai/agent-fetch/extraction";
import { State } from "../dist/collector/model.js";
import { Network } from "../dist/collector/network.js";

const archive = "http://93.184.216.34";
const mirror = "http://93.184.216.35";
const base = { seeds: [archive], origins: [archive], delayMs: 0 };

function fixture(t, respond) {
	const store = mkdtempSync(join(tmpdir(), "af-fair-robots-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const requests = [];
	t.mock.method(
		http.Agent.prototype,
		"createConnection",
		({ host }) =>
			new Duplex({
				read() {},
				write(chunk, _, done) {
					const url = `http://${host}${chunk.toString().split(" ")[1]}`;
					requests.push(url);
					const { status = 200, body = "", headers = {} } = respond(url);
					done();
					this.push(
						`HTTP/1.1 ${status} OK\r\n${Object.entries(headers)
							.map(([name, value]) => `${name}: ${value}\r\n`)
							.join("")}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
					);
					this.push(body);
					this.push(null);
				},
			}),
	);
	return { job: { store, run: "fixture" }, requests };
}

test("repetitive paths leave budget for other years and categories without dropping work", async (t) => {
	const alternative = [
		"/2023/notice.pdf?z=1&a=2&z=3",
		"/2024/notice.pdf",
		"/minutes/first.pdf",
	];
	const repeated = Array.from({ length: 30 }, (_, i) => `/2022/list/${i + 1}`);
	const links = [...repeated, ...alternative].map(
		(path) => `<a href="${path}">entry</a>`,
	);
	const { job, requests } = fixture(t, (url) => {
		if (url.endsWith("/robots.txt")) return { status: 404 };
		if (url === `${archive}/`)
			return { body: `<html>${links.join("")}</html>` };
		if (url.includes(".pdf")) return { body: "%PDF-1.7" };
		return { body: "<html></html>" };
	});
	const result = await collect({ ...base, maxRequests: 14 }, job);
	assert.equal(result.requests, 14);
	assert.deepEqual(
		result.items.map((item) => new URL(item.url).pathname),
		["/2023/notice.pdf", "/2024/notice.pdf", "/minutes/first.pdf"],
	);
	assert.ok(requests.includes(archive + alternative[0]));
	assert.equal(result.edges.length, 33);
	assert.equal(result.pending, 21);
	assert.ok(
		result.edges
			.filter((edge) => edge.state === "pending")
			.every((edge) => edge.decision === "queued"),
	);
});

test("competing originals consume a request reservation only once", async (t) => {
	const paths = ["/a.pdf", "/b.pdf"];
	const { job, requests } = fixture(t, (url) =>
		url.endsWith("robots.txt") ? { status: 404 } : { body: "%PDF-1.7" },
	);
	const config = {
		...base,
		seeds: paths.map((path) => archive + path),
		maxRequests: 2,
	};
	const records = [];
	for await (const e of events(config, job)) records.push(e);
	const report = inspect(job);
	assert.deepEqual(requests, [`${archive}/robots.txt`, archive + paths[0]]);
	assert.deepEqual(
		records.filter((e) => e.type === "request").map((e) => e.url),
		requests,
	);
	assert.equal(report.stoppedBy, "BUDGET_EXHAUSTED");
	assert.equal(report.pending, 1);
	assert.equal(report.reservedBytes, 0);
	assert.deepEqual(
		await collect(config, { ...job, resume: true }),
		inspect(job),
	);
	assert.equal(requests.length, 2);
});

test("competing originals cannot exceed the remaining byte reservation", async (t) => {
	const body = "%PDF-1.7";
	const paths = ["/a.pdf", "/b.pdf"];
	const { job, requests } = fixture(t, (url) =>
		url.endsWith("robots.txt") ? { status: 404 } : { body },
	);
	const report = await collect(
		{
			...base,
			seeds: paths.map((path) => archive + path),
			maxBytes: Buffer.byteLength(body),
		},
		job,
	);
	assert.equal(report.bytes, Buffer.byteLength(body));
	assert.equal(report.items.length, 1);
	assert.equal(report.pending, 1);
	assert.equal(report.reservedBytes, 0);
	assert.deepEqual(requests, [`${archive}/robots.txt`, archive + paths[0]]);
});

test("a redirected robots 429 cools both origins and leaves the original work resumable", async (t) => {
	const start = Date.now();
	let now = start;
	t.mock.method(Date, "now", () => now);
	const config = { ...base, documentOrigins: [mirror], requestTimeoutMs: 1000 };
	const { job, requests } = fixture(t, (url) => {
		if (url === `${archive}/robots.txt`)
			return { status: 302, headers: { Location: `${mirror}/rules` } };
		if (url === `${mirror}/rules`)
			return now === start
				? { status: 429, headers: { "Retry-After": "120" } }
				: { body: "User-agent: *\nDisallow: /blocked\n" };
		if (url === `${archive}/`) return { body: '<a href="/blocked">entry</a>' };
		assert.fail(`Unexpected request ${url}`);
	});
	const first = await collect(config, job);
	assert.equal(first.pending, 1);
	assert.equal(first.stoppedBy, "RETRY_LATER");
	assert.deepEqual(first.gaps, []);
	assert.equal(first.requests, 2);
	const during = await collect(config, { ...job, resume: true });
	assert.equal(during.pending, 1);
	assert.deepEqual(requests, [`${archive}/robots.txt`, `${mirror}/rules`]);
	now += 121000;
	const resumed = await collect(config, { ...job, resume: true });
	assert.deepEqual(requests, [
		`${archive}/robots.txt`,
		`${mirror}/rules`,
		`${archive}/robots.txt`,
		`${mirror}/rules`,
		`${archive}/`,
	]);
	assert.equal(resumed.pending, 0);
	assert.equal(resumed.gaps[0].reason, "ROBOTS_DENIED");
	assert.equal(resumed.gaps[0].url, `${archive}/blocked`);
	assert.deepEqual(resumed, inspect(job));
});

test("concurrent robots lookups for an origin share the transfer and preserve its authority", async (t) => {
	const { requests } = fixture(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 302, headers: { Location: `${mirror}/rules` } }
			: {
					body: "User-agent: *\nDisallow: /blocked\nSitemap: https://example.org/map.xml\n",
				},
	);
	const state = new State();
	const record = (event) =>
		state.apply({ event, elapsed: 0, at: new Date().toISOString() });
	record({
		type: "start",
		version: 1,
		policy: plan({ ...base, documentOrigins: [mirror] }),
		map: false,
		next: [],
	});
	const network = new Network(
		state,
		record,
		new AbortController().signal,
		() => 1000,
	);
	const [first, second] = await Promise.all([
		network.rules(archive),
		network.rules(archive),
	]);
	assert.equal(first, second);
	assert.equal(first.allowed(`${archive}/blocked`), false);
	assert.equal(
		(await network.rules(archive)).sitemaps[0],
		"https://example.org/map.xml",
	);
	assert.deepEqual(requests, [`${archive}/robots.txt`, `${mirror}/rules`]);
	assert.deepEqual([...state.robots.keys()], [archive]);
});

test("robots matching covers agent groups, normalized octets, comments, and crawl delays", () => {
	const policy = parseRobots(`User-agent: *
Disallow: /
User-agent: AGENT-FETCH
Disallow: /encoded%2fpath
Disallow: /café
Disallow: /query?secret=*
Allow: /query?secret=public$
Crawl-delay: 0x10
Sitemap: https://example.org/first.xml # hint
User-agent: agent-fetch
Disallow: /private
Allow: /private$ # allow ties
Crawl-delay: 1.25`);
	function allowed(path) {
		return policy.allowed(archive + path);
	}
	assert.equal(allowed("/encoded%2Fpath"), false);
	assert.equal(allowed("/encoded/path"), true);
	assert.equal(allowed("/caf%C3%A9"), false);
	assert.equal(allowed("/query?secret=private"), false);
	assert.equal(allowed("/query?secret=public"), true);
	assert.equal(allowed("/private"), true);
	assert.equal(allowed("/private/path"), false);
	assert.equal(policy.crawlDelayMs, 1250);
	assert.deepEqual(policy.sitemaps, ["https://example.org/first.xml"]);
	assert.equal(
		parseRobots("User-agent: *\nDisallow: /\nUser-agent: agent-fetch").allowed(
			archive,
		),
		true,
	);
});

test("collection charges robots and redirects before discovering and verifying a linked original", async (t) => {
	const { job, requests } = fixture(t, listing);
	const result = await collect(base, job);
	assert.deepEqual(
		requests,
		["/robots.txt", "/", "/listing", "/entry.pdf"].map(
			(path) => archive + path,
		),
	);
	assert.equal(result.requests, requests.length);
	assert.equal(result.bytes, Buffer.byteLength(page + pdf));
	assert.equal(result.items.length, 1);
	assert.equal(result.items[0].url, `${archive}/entry.pdf`);
	assert.equal(verify(job).verifiedComplete, true);
});

const page = '<html><a href="/entry.pdf">Report</a></html>';
const pdf = "%PDF-1.7";
function listing(url) {
	switch (new URL(url).pathname) {
		case "/robots.txt":
			return { status: 404 };
		case "/":
			return { status: 302, headers: { location: "/listing" } };
		case "/listing":
			return { body: page, headers: { "content-type": "text/html" } };
		case "/entry.pdf":
			return { body: pdf };
		default:
			throw new Error("unexpected request");
	}
}

test("single acquisition retains the redirected page without discovery and isolates resume", async (t) => {
	const { job, requests } = fixture(t, listing);
	const records = [];
	const operator = operatorFor(job);
	for await (const event of agentEvents(operator, {
		kind: "fetch",
		url: archive,
	}))
		records.push(event);
	job.run = records[0].run;
	const report = inspect(job);
	assert.deepEqual(
		requests,
		["/robots.txt", "/", "/listing"].map((path) => archive + path),
	);
	assert.deepEqual(
		records.filter((e) => e.type === "request").map((e) => e.url),
		requests,
	);
	assert.equal(
		records.some((e) => e.type === "discover"),
		false,
	);
	assert.equal(report.mode, "fetch");
	assert.equal(report.bytes, Buffer.byteLength(page));
	assert.equal(report.items[0].finalUrl, `${archive}/listing`);
	assert.equal(
		report.items[0].hash,
		createHash("sha256").update(page).digest("hex"),
	);
	assert.equal(verifyArchive(job).verifiedComplete, true);
	assert.equal(verifyArchive(job).mode, "fetch");
	await assert.rejects(collect(base, { ...job, resume: true }), /agent store/);
	for await (const event of agentEvents(operator, {
		kind: "resume",
		run: job.run,
	}))
		assert.fail(event.type);
	assert.equal(requests.length, 3);
});

test("single acquisition rejects discovery options and out-of-scope seeds before dispatch", async (t) => {
	const { job, requests } = fixture(t, listing);
	for (const extra of [
		{ seeds: [archive, `${archive}/entry.pdf`] },
		{ url: mirror },
		{ feeds: [`${archive}/feed`] },
		{ sitemap: "include" },
	]) {
		await assert.rejects(
			agentRun(operatorFor(job), { kind: "fetch", url: archive, ...extra }),
			/option|denied/i,
		);
	}
	assert.deepEqual(requests, []);
});

test("single acquisition preserves refusals, reservations and original checks", async (t) => {
	const { job, requests } = fixture(t, listing);
	for (const [run, extra, reason] of [
		["robots", { robotsUnavailable: "deny" }, "ROBOTS_UNAVAILABLE"],
		["budget", { maxRequests: 2 }, "BUDGET_EXHAUSTED"],
		["page", { maxPageBytes: 8 }, "PAGE_LIMIT"],
		[
			"digest",
			{ expectedSha256: { [archive]: "0".repeat(64) } },
			"DIGEST_MISMATCH",
		],
		["document", { seeds: [`${archive}/entry.pdf`] }, null],
	]) {
		const { seeds, ...settings } = extra;
		const before = requests.length;
		const report = await agentRun(operatorFor(job, settings), {
			kind: "fetch",
			url: seeds?.[0] ?? archive,
		});
		assert.deepEqual(report.edges, [], run);
		assert.equal(report.requests, requests.length - before);
		assert.equal(report.reservedBytes, 0);
		assert.equal(report.acquisition, reason ? "PARTIAL" : "COMPLETE");
		assert.equal(report.items.length, reason ? 0 : 1);
		assert.equal(report.stoppedBy ?? report.gaps[0]?.reason ?? null, reason);
	}
});

test("a cancelled single run resumes as a single run and never expands its links", async (t) => {
	const { job, requests } = fixture(t, listing);
	const operator = operatorFor(job);
	const pending = await agentRun(
		operator,
		{ kind: "fetch", url: archive },
		AbortSignal.abort(),
	);
	job.run = pending.run;
	assert.equal(pending.requests, 0);
	assert.equal(inspect(job).pending, 1);
	await assert.rejects(collect(base, { ...job, resume: true }), /agent store/);
	assert.deepEqual(requests, []);
	for await (const event of agentEvents(operator, {
		kind: "resume",
		run: job.run,
	}))
		assert.notEqual(event.type, "discover");
	assert.equal(requests.length, 3);
	assert.equal(verifyArchive(job).verifiedComplete, true);
});

test("single acquisition never publishes a substituted page as a document", async (t) => {
	const { job } = fixture(t, (url) =>
		url.endsWith("/robots.txt")
			? { status: 404 }
			: { body: page, headers: { "content-type": "text/html" } },
	);
	const report = await agentRun(operatorFor(job), {
		kind: "fetch",
		url: `${archive}/entry.pdf`,
	});
	assert.equal(report.gaps[0].reason, "HTML_INSTEAD_OF_DOCUMENT");
	assert.equal(report.items.length, 0);
	assert.equal(report.acquisition, "PARTIAL");
});

function operatorFor(job, options = {}) {
	return operatorPolicy({
		version: 1,
		store: job.store,
		origins: [archive],
		delayMs: 0,
		...options,
	});
}

test("agent rules redirects recheck operator scope at every hop", async (t) => {
	for (const location of [
		"/private/rules.txt",
		"/docs/a%2Fb",
		mirror + "/docs/rules.txt",
	]) {
		await t.test(location, async (t) => {
			const { job, requests } = fixture(t, (url) => ({
				status: 302,
				headers: {
					location: url.endsWith("/robots.txt") ? "/docs/rules" : location,
				},
			}));
			const operator = operatorFor(job, {
				origins: [archive, mirror],
				paths: { [archive]: ["/docs"] },
			});
			const report = await agentRun(operator, {
				kind: "fetch",
				url: archive + "/docs/report.pdf",
			});
			assert.deepEqual(requests, [
				archive + "/robots.txt",
				archive + "/docs/rules",
			]);
			assert.equal(report.gaps[0].reason, "DENIED_URL");
			assert.equal(report.items.length, 0);
			assert.equal(agentBudget(operator).requests, 2);
		});
	}
});

test("agent paths constrain discoveries and redirects while allowing the rules lookup", async (t) => {
	const { job, requests } = fixture(t, (url) => {
		if (url.endsWith("/robots.txt")) return { status: 404 };
		if (url.endsWith("/docs/list"))
			return {
				body: '<html><a href="/docs2/no.pdf">outside</a><a href="/docs/go.pdf">redirect</a></html>',
			};
		if (url.endsWith("/docs/go.pdf"))
			return { status: 302, headers: { location: "/private.pdf" } };
		assert.fail("Unexpected request");
	});
	const operator = operatorFor(job, { paths: { [archive]: ["/docs"] } });
	const report = await agentRun(operator, {
		kind: "collect",
		seeds: [`${archive}/docs/list`],
	});
	assert.deepEqual(
		requests,
		["/robots.txt", "/docs/list", "/docs/go.pdf"].map((path) => archive + path),
	);
	assert.equal(report.gaps.filter((g) => g.reason === "DENIED_URL").length, 2);
	assert.equal(report.items.length, 0);
	assert.equal(agentBudget(operator).requests, 3);
});

test("an operator wire ceiling applies independently of the file ceiling", async (t) => {
	const { job, requests } = fixture(t, listing);
	const operator = operatorFor(job, { maxWireBytes: 4 });
	const report = await agentRun(operator, {
		kind: "fetch",
		url: `${archive}/entry.pdf`,
	});
	assert.equal(requests.length, 2);
	assert.equal(report.gaps[0].reason, "TOO_LARGE");
	assert.equal(report.items.length, 0);
});

test("a live reservation reduces available balance and excludes a second writer", async (t) => {
	let snapshot;
	const { job } = fixture(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		snapshot = agentBudget(operator);
		return { body: pdf };
	});
	const operator = operatorFor(job, {
		aggregate: { maxRequests: 4, maxBytes: 100 },
		maxFileBytes: 60,
	});
	const task = { kind: "fetch", url: `${archive}/entry.pdf` };
	const first = agentRun(operator, task);
	await assert.rejects(agentRun(operator, task), /locked|BUSY/);
	await first;
	assert.deepEqual(snapshot, {
		requests: 2,
		bytes: 0,
		reservedBytes: 60,
		remainingBytes: 40,
		remainingRequests: 2,
	});
	assert.equal(
		agentBudget(operator).remainingBytes,
		100 - Buffer.byteLength(pdf),
	);
	await assert.rejects(collect(base, job), /agent store/);
});

test("a new agent run respects an earlier origin cooldown across policy changes", async (t) => {
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	const { job, requests } = fixture(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: { status: 429, headers: { "retry-after": "120" } },
	);
	const task = { kind: "fetch", url: archive };
	await agentRun(operatorFor(job), task);
	const changed = operatorFor(job, { requestTimeoutMs: 1000 });
	const deferred = await agentRun(changed, task);
	assert.equal(deferred.stoppedBy, "RETRY_LATER");
	assert.equal(requests.length, 2);
	now += 121000;
	await agentRun(changed, { kind: "resume", run: deferred.run });
	assert.equal(requests.length, 4);
});

test("an agent feed redirect cannot dispatch a listing to a document-only host", async (t) => {
	const { job, requests } = fixture(t, (url) => {
		if (url.endsWith("/robots.txt")) return { status: 404 };
		if (url.endsWith("/feed"))
			return { status: 302, headers: { location: `${mirror}/feed` } };
		return { body: pdf };
	});
	const operator = operatorFor(job, {
		documentOrigins: [mirror],
		feeds: [`${archive}/feed`],
	});
	const report = await agentRun(operator, {
		kind: "collect",
		seeds: [`${archive}/entry.pdf`],
	});
	assert.ok(report.gaps.some((g) => g.reason === "DENIED_URL"));
	assert.deepEqual(
		requests,
		["/robots.txt", "/entry.pdf", "/feed"].map((path) => archive + path),
	);
});

test("agent discovery keeps a robots sitemap out of a document-only origin", async (t) => {
	const sitemap = `${mirror}/sitemap.xml`;
	const { job, requests } = fixture(t, (url) => {
		if (url === `${archive}/robots.txt`)
			return { body: `User-agent: *\nSitemap: ${sitemap}\n` };
		return { status: 404 };
	});
	const operator = operatorFor(job, {
		documentOrigins: [mirror],
		sitemap: "only",
	});
	const report = await agentRun(operator, {
		kind: "collect",
		seeds: [archive],
	});
	assert.deepEqual(requests, [`${archive}/robots.txt`]);
	assert.equal(report.edges[0].url, sitemap);
	assert.equal(report.edges[0].kind, "sitemap");
	assert.equal(report.edges[0].decision, "outside");
	assert.equal(report.gaps[0].reason, "OUT_OF_SCOPE");
});

test("agent discovery counts path refusals separately from eligible edges", async (t) => {
	const { job, requests } = fixture(t, (url) => {
		if (url.endsWith("/robots.txt")) return { status: 404 };
		if (url.endsWith("/public/"))
			return {
				body: '<html><a href="/private/report.pdf">Private</a><a href="/public/report.pdf">Public</a></html>',
			};
		return { body: pdf };
	});
	const operator = operatorFor(job, {
		paths: { [archive]: ["/public"] },
		maxEdges: 1,
	});
	const report = await agentRun(operator, {
		kind: "collect",
		seeds: [`${archive}/public/`],
	});
	assert.deepEqual(
		requests,
		["/robots.txt", "/public/", "/public/report.pdf"].map(
			(path) => archive + path,
		),
	);
	assert.equal(report.items[0].url, `${archive}/public/report.pdf`);
	assert.deepEqual(
		report.edges.map((edge) => edge.decision),
		["outside", "queued"],
	);
	assert.deepEqual(
		report.gaps.map((gap) => gap.reason),
		["DENIED_URL"],
	);
});
