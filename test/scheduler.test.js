import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { Duplex } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, diff, events, inspect } from "agent-fetch/collector";

const origin = "http://93.184.216.34";
const doc = "http://93.184.216.35";
const base = {
	seeds: [`${origin}/`],
	origins: [origin],
	documentOrigins: [doc],
	delayMs: 0,
};
function harness(t, serve) {
	const requests = [];
	const store = mkdtempSync(join(tmpdir(), "af-scheduler-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	t.mock.method(
		http.Agent.prototype,
		"createConnection",
		(options) =>
			new Duplex({
				read() {},
				write(data, _, done) {
					const path = data.toString().split(" ")[1];
					const url = `http://${options.host}${path}`;
					requests.push(url);
					const reply = serve(url);
					done();
					if (!reply) return;
					const { status = 200, headers = {}, body = "" } = reply;
					this.push(
						`HTTP/1.1 ${status} OK\r\n${Object.entries(headers)
							.map(([key, val]) => `${key}: ${val}\r\n`)
							.join("")}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
					);
					this.push(body);
					this.push(null);
				},
			}),
	);
	return { job: { store, run: "baseline" }, requests };
}
test("an interrupted robots read always settles its reservation before the next job", async (t) => {
	const { job } = harness(t, () => undefined);
	const config = { ...base, requestTimeoutMs: 30 };
	const result = await collect(config, job);
	assert.equal(result.coverage, "PARTIAL");
	assert.equal(result.requests, 1);
	assert.equal(result.gaps[0].reason, "TIMEOUT");
	assert.deepEqual(inspect(job), result);
});
test("a redirect to a document origin must re-check its rules and charge each hop", async (t) => {
	const { job, requests } = harness(t, (url) => {
		if (url === `${origin}/robots.txt`) return { status: 404 };
		if (url === `${origin}/`)
			return { status: 302, headers: { Location: `${doc}/file.pdf` } };
		if (url === `${doc}/robots.txt`)
			return { body: "User-agent: *\nDisallow: /file.pdf" };
	});
	const result = await collect(base, job);
	assert.deepEqual(requests, [
		`${origin}/robots.txt`,
		`${origin}/`,
		`${doc}/robots.txt`,
	]);
	assert.equal(result.requests, 3);
	assert.equal(result.gaps[0].reason, "ROBOTS_DENIED");
});
test("a saturated origin respects Retry-After without consuming the rest of the budget", async (t) => {
	const { job, requests } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: { status: 429, headers: { "Retry-After": "120" } },
	);
	const result = await collect(
		{ ...base, seeds: [`${origin}/1`, `${origin}/2`], timeoutMs: 10000 },
		job,
	);
	assert.equal(requests.length, 2);
	assert.equal(result.pending, 1);
	assert.equal(result.coverage, "PARTIAL");
});
test("sitemap-only discovery respects robots and never loads the HTML seed", async (t) => {
	const { job, requests } = harness(t, (url) => {
		if (url.endsWith("robots.txt"))
			return { body: `Sitemap: ${origin}/map.xml` };
		if (url.endsWith(".xml"))
			return {
				body: `<urlset><url><loc>${origin}/guide.pdf</loc></url></urlset>`,
			};
		return { body: "%PDF-1.5" };
	});
	const result = await collect({ ...base, sitemap: "only" }, job);
	assert.equal(result.coverage, "COMPLETE");
	assert.deepEqual(requests, [
		`${origin}/robots.txt`,
		`${origin}/map.xml`,
		`${origin}/guide.pdf`,
	]);
	assert.equal(result.items.length, 1);
});
test("abandoning the event stream closes the writer and leaves a resumable job", async (t) => {
	const { job } = harness(t, () => ({ status: 404 }));
	for await (const e of events(base, job)) {
		assert.equal(e.type, "start");
		break;
	}
	assert.equal(inspect(job).pending, 1);
	assert.equal((await collect(base, { ...job, resume: true })).requests, 2);
});
test("known documents respect their own transfer limit before reading a body", async (t) => {
	const { job } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (url === `${origin}/`) return { body: '<a href="/file.pdf">file</a>' };
		return { body: "%PDF-1.7" };
	});
	const result = await collect({ ...base, maxFileBytes: 5 }, job);
	assert.equal(result.gaps[0].reason, "TOO_LARGE");
	assert.equal(result.bytes, Buffer.byteLength('<a href="/file.pdf">file</a>'));
});
test("a stricter robots policy is configurable", async (t) => {
	const { job, requests } = harness(t, () => ({ status: 404 }));
	const result = await collect({ ...base, robotsUnavailable: "deny" }, job);
	assert.equal(requests.length, 1);
	assert.equal(result.gaps[0].reason, "ROBOTS_UNAVAILABLE");
});
test("active run can be identified before the first transfer", async (t) => {
	const { job } = harness(t, () => ({ status: 404 }));
	for await (const entry of events(base, { store: job.store })) {
		assert.ok(entry.run);
		assert.equal(inspect({ store: job.store, run: entry.run }).pending, 1);
		break;
	}
});
test("a refused landing page leaves separately configured public sources usable", async (t) => {
	const feed = "http://93.184.216.36";
	const { job, requests } = harness(t, (url) => {
		if (url.endsWith("/robots.txt")) return { status: 404 };
		if (url === `${origin}/`) return { status: 403, body: "Restricted" };
		if (url === `${feed}/releases`)
			return {
				body: JSON.stringify({
					items: [{ attachments: [{ url: `${doc}/report.pdf` }] }],
				}),
			};
		if (url === `${doc}/report.pdf`) return { body: "%PDF-1.6" };
	});
	const result = await collect(
		{ ...base, origins: [origin, feed], feeds: [`${feed}/releases`] },
		job,
	);
	assert.equal(result.coverage, "PARTIAL");
	assert.deepEqual(result.gaps, [
		{ url: `${origin}/`, reason: "ACCESS_RESTRICTED" },
	]);
	assert.equal(result.items.length, 1);
	assert.equal(result.items[0].url, `${doc}/report.pdf`);
	assert.equal(result.edges[0].parent, `${feed}/releases`);
	assert.equal(requests.filter((s) => s === `${origin}/`).length, 1);
	assert.deepEqual(
		result.sources.map((s) => [s.url, s.outcome]),
		[
			[`${origin}/`, "ACCESS_RESTRICTED"],
			[`${feed}/releases`, "discovered"],
		],
	);
});
test("a cooling origin cannot starve unrelated allowed sources", async (t) => {
	const other = "http://93.184.216.36";
	const { job, requests } = harness(t, (url) => {
		if (url.endsWith("/robots.txt")) return { status: 404 };
		if (url === `${other}/release.pdf`) return { body: "%PDF-1.4" };
		return { status: 429, headers: { "Retry-After": "600" } };
	});
	const result = await collect(
		{
			...base,
			origins: [origin, other],
			seeds: [`${origin}/1`, `${origin}/2`, `${other}/release.pdf`],
		},
		job,
	);
	assert.equal(result.pending, 1);
	assert.equal(result.items.length, 1);
	assert.ok(!requests.includes(`${origin}/2`));
});

test("published SHA-256 pins are checked before committing a document", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt") ? { status: 404 } : { body: "%PDF-1.7" },
	);
	const result = await collect(
		{ ...base, expectedSha256: { [base.seeds[0]]: "0".repeat(64) } },
		job,
	);
	assert.equal(result.items.length, 0);
	assert.equal(result.gaps[0].reason, "DIGEST_MISMATCH");
});
test("Crawl-delay covers the first request after loading robots", async (t) => {
	const { job, requests } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { body: "User-agent: *\nCrawl-delay: 600" }
			: { body: "%PDF-1.5" },
	);
	const result = await collect(base, job);
	assert.equal(result.pending, 1);
	assert.equal(requests.length, 1);
});
test("a redirect keeps its response status and the next request's own approval", async (t) => {
	const { job } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (url === base.seeds[0])
			return { status: 307, headers: { Location: "/report.pdf" } };
		return { body: "%PDF-1.4" };
	});
	const records = [];
	for await (const e of events(base, job)) records.push(e);
	assert.equal(
		records.find((e) => e.type === "response" && e.url === base.seeds[0])
			.status,
		307,
	);
	assert.equal(records.filter((e) => e.type === "request").length, 3);
});
test("a document URL used as a map seed is already a candidate", async (t) => {
	const { job, requests } = harness(t, () => ({ status: 404 }));
	const result = await collect(
		{ ...base, seeds: [new URL("sheet.pdf", origin).href] },
		{ ...job, map: true },
	);
	assert.equal(requests.length, 0);
	assert.equal(result.sources[0].outcome, "candidate");
	assert.equal(result.items.length, 0);
});

test("an oversized rate-limit response still pauses its origin", async (t) => {
	const { job, requests } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: {
					status: 429,
					headers: { "Retry-After": "120" },
					body: "x".repeat(256),
				},
	);
	const policy = {
		...base,
		seeds: [`${origin}/one.pdf`, `${origin}/two.pdf`],
		maxFileBytes: 64,
	};
	const result = await collect(policy, job);
	assert.equal(result.pending, 1);
	assert.equal(result.gaps[0].reason, "TOO_LARGE");
	await collect(policy, { ...job, resume: true });
	assert.deepEqual(requests, [`${origin}/robots.txt`, `${origin}/one.pdf`]);
});

test("a short feed cannot withdraw originals and complete pagination counts all pages", async (t) => {
	let phase = "full";
	const { job } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (url.endsWith(".pdf")) return { body: "%PDF-1.4" };
		const a = { url: "/a.pdf" },
			b = { url: "/b.pdf" };
		const items = url.endsWith("/next") ? [b] : phase === "full" ? [a, b] : [a];
		return {
			body: JSON.stringify({
				total: 2,
				items,
				next_url:
					phase === "paged" && !url.endsWith("/next") ? "/next" : undefined,
			}),
		};
	});
	const config = { ...base, seeds: [`${origin}/feed`] };
	await collect(config, job);
	phase = "short";
	for (const run of ["one", "two"]) {
		const result = await collect(config, { ...job, run });
		assert.equal(result.coverage, "PARTIAL");
		assert.equal(result.gaps[0].reason, "PAGINATION_INCOMPLETE");
	}
	assert.deepEqual(diff(job.store, job.run, "two").withdrawn, []);
	phase = "paged";
	assert.equal(
		(await collect(config, { ...job, run: "both" })).coverage,
		"COMPLETE",
	);
});
