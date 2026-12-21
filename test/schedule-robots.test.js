import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { collect, events, inspect, plan } from "@fugu-ai/agent-fetch/collector";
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
