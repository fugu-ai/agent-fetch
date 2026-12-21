import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { Duplex } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, diff, events, inspect } from "@fugu-ai/agent-fetch/collector";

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
					const reply = serve(url, data.toString());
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
	assert.equal(result.acquisition, "PARTIAL");
	assert.equal(result.discovery, "COMPLETE");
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

test("coverage follows shared targets across redirects and keeps both stages", async (t) => {
	const { job } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (url.endsWith("/one"))
			return { status: 302, headers: { Location: "/catalog?token=hidden" } };
		if (url.endsWith("/missing.pdf")) return { status: 404 };
		if (url.endsWith("/empty")) return { body: "<html></html>" };
		if (url.endsWith("/ok.pdf")) return { body: "%PDF-1.7" };
		return {
			body:
				'<a href="/missing.pdf">a</a><a href="/missing.pdf">b</a>' +
				(url.endsWith("/two") ? "" : '<a href="/empty">next</a>'),
		};
	});
	const config = {
		...base,
		seeds: ["/one", "/two", "/ok.pdf"].map((p) => origin + p),
	};
	const result = await collect(config, job);
	assert.deepEqual(result, inspect(job));
	assert.equal(result.scope.maxRequests, 100);
	assert.equal(result.discovery, "UNKNOWN");
	assert.equal(result.acquisition, "PARTIAL");
	assert.deepEqual(
		result.sources.map((s) => [
			s.coverage,
			s.discovery,
			s.acquisition,
			s.evidence.length,
		]),
		[
			["PARTIAL", "UNKNOWN", "PARTIAL", 2],
			["PARTIAL", "COMPLETE", "PARTIAL", 1],
			["COMPLETE", "COMPLETE", "COMPLETE", 0],
		],
	);
	assert.ok(
		result.sources[0].evidence.some(
			(g) => g.stage === "discovery" && g.reason === "EMPTY_LISTING",
		),
	);
	assert.ok(
		result.sources[1].evidence.some(
			(g) => g.stage === "acquisition" && g.reason === "HTTP_404",
		),
	);
	assert.ok(!JSON.stringify(result).includes("hidden"));
});
test("the journal explains redirected refusals without exporting query values", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: {
					status: 302,
					headers: { Location: "https://outside.example/test?sig=hidden" },
				},
	);
	const log = [];
	for await (const event of events(base, job)) log.push(event);
	assert.ok(!JSON.stringify(log).includes("hidden"));
	const denied = log.find(
		(e) => e.type === "admission" && e.decision === "refused",
	);
	assert.equal(denied.reason, "DENIED_URL");
	assert.equal(denied.from, base.seeds[0]);
	assert.equal(denied.redirectStatus, 302);
	assert.equal(inspect(job).sources[0].coverage, "PARTIAL");
	assert.equal(inspect(job).sources[0].state, "refused");
});

test("editing exported scope cannot change the running job", async (t) => {
	const { job, requests } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: { body: '<a href="http://93.184.216.36/external.pdf">other</a>' },
	);
	for await (const event of events(base, job)) {
		if (event.type === "start") {
			event.scope.origins.push("http://93.184.216.36");
			event.scope.documentOrigins.length = 0;
		}
	}
	assert.equal(requests.length, 2);
	assert.equal(inspect(job).edges[0].decision, "outside");
});

test("an incomplete baseline cannot authorize later withdrawal", async (t) => {
	let baseline = true;
	const { job } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (url.endsWith("missing.pdf")) return { status: 404 };
		if (url.endsWith(".pdf")) return { body: "%PDF-1.4" };
		return {
			body:
				'<a href="/common.pdf">keep</a>' +
				(baseline
					? '<a href="/old.pdf">old</a><a href="/missing.pdf">gap</a>'
					: ""),
		};
	});
	assert.equal((await collect(base, job)).coverage, "PARTIAL");
	baseline = false;
	for (const run of ["one", "two"])
		assert.equal((await collect(base, { ...job, run })).coverage, "COMPLETE");
	const result = diff(job.store, job.run, "two");
	assert.deepEqual(result.withdrawn, []);
	assert.deepEqual(result.unobserved, [new URL("old.pdf", origin).href]);
});
test("a rejected redirect keeps its response status without retaining the invalid target", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: { status: 307, headers: { Location: "file:///hidden" } },
	);
	const log = [];
	for await (const event of events(base, job)) log.push(event);
	const last = log.filter((e) => e.type === "response").at(-1);
	assert.equal(last.status, 307);
	assert.equal(last.error, "DENIED_URL");
	assert.equal(last.redirectDecision, "refused");
	assert.ok(!JSON.stringify(log).includes("hidden"));
});
test("pruned references carry the exact limiting rule", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: { body: '<a href="/more">next</a>' },
	);
	const result = await collect({ ...base, maxDepth: 0 }, job);
	assert.equal(result.edges[0].decision, "pruned");
	assert.equal(result.edges[0].reason, "DEPTH_LIMIT");
});

test("a 304 on an extensionless document cannot exceed the item limit", async (t) => {
	let second = false;
	const { job } = harness(t, (url) => {
		if (url.endsWith("robots.txt") || (!second && url.endsWith("early.pdf")))
			return { status: 404 };
		if (second && url.endsWith("/flex")) return { status: 304 };
		return { body: "%PDF-1.7", headers: { ETag: '"a"' } };
	});
	const config = {
		...base,
		maxDocuments: 1,
		seeds: [`${origin}/early.pdf`, `${origin}/flex`],
	};
	await collect(config, job);
	second = true;
	const report = await collect(config, { ...job, run: "second" });
	assert.equal(report.items.length, 1);
	assert.equal(report.acquisition, "PARTIAL");
	assert.equal(report.gaps[0].reason, "DOCUMENT_LIMIT");
});

test("out-of-scope links cannot exhaust the eligible discovery budget", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: {
					body: '<a href="https://outside.example/path">away</a><a href="/keep.pdf">yes</a><a href="/extra.pdf">extra</a>',
				},
	);
	const report = await collect({ ...base, maxEdges: 1 }, { ...job, map: true });
	assert.deepEqual(
		report.edges.filter((e) => e.decision === "candidate").map((e) => e.url),
		[new URL("/keep.pdf", origin).href],
	);
	assert.ok(report.gaps.some((g) => g.reason === "EDGE_LIMIT"));
});
test("sitemap raw limits are independent of eligible result limits", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: {
					body:
						"<urlset>" +
						"<url><loc>https://outside.example/other</loc></url>".repeat(
							20001,
						) +
						"</urlset>",
				},
	);
	const report = await collect(
		{ ...base, sitemap: "only", maxEdges: 2 },
		{ ...job, map: true },
	);
	assert.ok(report.gaps.some((g) => g.reason === "ENTRY_LIMIT"));
	assert.ok(!report.gaps.some((g) => g.reason === "EDGE_LIMIT"));
});
test("a 304 without an original schedules just one fresh request under the run budget", async (t) => {
	let n = 0;
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: ++n === 1
				? { status: 304 }
				: { body: "%PDF-1.7" },
	);
	const result = await collect(
		{ ...base, seeds: [new URL("sheet.pdf", origin).href] },
		job,
	);
	assert.equal(result.requests, 3);
	assert.equal(result.items.length, 1);
	assert.equal(result.bytes, 8);
});
test("a repeated unmatched 304 cannot start a retry loop", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt") ? { status: 404 } : { status: 304 },
	);
	const result = await collect(base, job);
	assert.equal(result.requests, 3);
	assert.equal(result.gaps[0].reason, "UNMATCHED_304");
});
test("gate and conflict evidence survives replay without traversing a false document", async (t) => {
	const { job, requests } = harness(t, (url) =>
		url.endsWith("/robots.txt")
			? { status: 404 }
			: {
					headers: { "Content-Type": "text/html" },
					body: '<div role="dialog" aria-modal="true" id="cookie-consent"><button>Agree</button><a href="/private">Continue</a></div>',
				},
	);
	const url = `${origin}/report.pdf`;
	const result = await collect({ ...base, seeds: [url] }, job);
	assert.equal(result.coverage, "PARTIAL");
	assert.deepEqual(requests, [`${origin}/robots.txt`, url]);
	assert.deepEqual(result.items, []);
	assert.deepEqual(inspect(job).evidence, [
		{
			url,
			stage: "acquisition",
			gate: "consent",
			reason: "CONSENT_WALL",
			conflicts: ["EXPECTED_DOCUMENT"],
		},
	]);
});
test("an unconditional refresh cannot spend a third request under a two-request cap", async (t) => {
	const { job, requests } = harness(t, (url) =>
		url.endsWith("robots.txt") ? { status: 404 } : { status: 304 },
	);
	const result = await collect({ ...base, maxRequests: 2 }, job);
	assert.equal(requests.length, 2);
	assert.equal(result.pending, 1);
	assert.equal(result.stoppedBy, "BUDGET_EXHAUSTED");
});
test("a disputed document preserves format evidence on the failed item", async (t) => {
	let disputed = false;
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: {
					headers: {
						"Content-Type": disputed ? "application/zip" : "application/pdf",
					},
					body: "%PDF-1.7",
				},
	);
	const url = `${origin}/report.pdf`;
	const config = { ...base, seeds: [url] };
	await collect(config, job);
	disputed = true;
	const next = { ...job, run: "disputed" };
	await collect(config, next);
	assert.deepEqual(inspect(next).evidence, [
		{
			url,
			stage: "acquisition",
			reason: "CONFLICTING_FORMAT",
			conflicts: ["FORMAT_MISMATCH"],
		},
	]);
	assert.deepEqual(diff(job.store, job.run, next.run).missing, [
		{
			url,
			reason: "ITEM_GAP",
			evidence: [{ url, reason: "CONFLICTING_FORMAT" }],
		},
	]);
});
test("a Vary response forces a full refresh even with a validator", async (t) => {
	const sent = [];
	const { job } = harness(t, (url, raw) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		sent.push(raw);
		return { headers: { Vary: "User-Agent", ETag: '"one"' }, body: "%PDF-1.7" };
	});
	const config = { ...base, seeds: [`${origin}/a.pdf`] };
	await collect(config, job);
	await collect(config, { ...job, run: "second" });
	assert.equal(sent.length, 2);
	assert.doesNotMatch(sent[1], /if-none-match/i);
});
test("a 304 with new Vary or contradictory ETag requires fresh bytes", async (t) => {
	let headers;
	const { job } = harness(t, (url, raw) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (/if-none-match/i.test(raw)) return { status: 304, headers };
		return { headers: { ETag: '"current"' }, body: "%PDF-1.7" };
	});
	const policy = { ...base, seeds: [`${origin}/report.pdf`] };
	await collect(policy, job);
	for (const [run, metadata] of [
		["vary", { Vary: "Accept" }],
		["changed", { ETag: '"other"' }],
	]) {
		headers = metadata;
		const result = await collect(policy, { ...job, run });
		assert.equal(result.requests, 3);
		assert.equal(result.bytes, 8);
		assert.equal(result.items[0].validated, false);
	}
});
test("excluded evidence survives exhaustion of the eligible allowance", async (t) => {
	const { job } = harness(t, (url) =>
		url.endsWith("robots.txt")
			? { status: 404 }
			: {
					body: '<a href="/a.pdf">A</a><a href="/b.pdf">B</a><a href="https://elsewhere.example/c.pdf">C</a>',
				},
	);
	const report = await collect({ ...base, maxEdges: 1 }, { ...job, map: true });
	assert.deepEqual(
		report.edges.map((e) => e.decision),
		["candidate", "outside"],
	);
	assert.deepEqual(report.gaps.map((g) => g.reason).sort(), [
		"EDGE_LIMIT",
		"OUT_OF_SCOPE",
	]);
});

test("direct media uses normal leaf budgets, pins, mapping and resume policy", async (t) => {
	const url = `${origin}/clip.mp4?token=private`;
	const body = Buffer.from(
		"000000146674797069736f6d000000006d703432000000096d64617400",
		"hex",
	);
	const { job, requests } = harness(t, (target) => {
		if (target.endsWith("robots.txt")) return { status: 404 };
		if (target === `${origin}/`)
			return { body: '<a href="/clip.mp4?token=private">Clip</a>' };
		return { body, headers: { "Content-Type": "video/mp4; codecs=avc1" } };
	});
	const config = { ...base, directMedia: true, maxDepth: 0 };
	const preview = await collect(config, { ...job, run: "preview", map: true });
	assert.equal(preview.edges[0].decision, "candidate");
	assert.ok(!requests.includes(url));
	const result = await collect(config, job);
	assert.equal(result.coverage, "COMPLETE");
	assert.equal(result.items[0].mediaType, "video/mp4");
	assert.equal(result.items[0].bytes, body.length);
	assert.ok(!JSON.stringify(result).includes("private"));
	assert.deepEqual(inspect(job), result);
	await assert.rejects(collect(base, { ...job, resume: true }), /policy/);
	const seeded = { ...config, seeds: [url] };
	for (const [run, options, reason] of [
		["pin", { expectedSha256: { [url]: "0".repeat(64) } }, "DIGEST_MISMATCH"],
		["limit", { maxFileBytes: body.length - 1 }, "TOO_LARGE"],
	]) {
		const r = await collect({ ...seeded, ...options }, { ...job, run });
		assert.equal(r.items.length, 0);
		assert.equal(r.gaps[0].reason, reason);
		assert.equal(r.acquisition, "PARTIAL");
	}
	const off = await collect({ ...base, seeds: [url] }, { ...job, run: "off" });
	assert.equal(off.items.length, 0);
});

test("media leaves require matching type and prefix and cannot expand an HTML player", async (t) => {
	const { job, requests } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (url.endsWith(".mp3")) {
			const body = Buffer.from("49443304000000000000fffb9064", "hex");
			if (url.endsWith("truncated.mp3")) body[9] = 32;
			if (url.endsWith("tag.mp3")) body.fill(0, 10);
			return { body, headers: { "Content-Type": "audio/mpeg" } };
		}
		if (url.endsWith("login.mp4")) return { status: 403 };
		if (url.endsWith("player.mp4"))
			return {
				body: '<a href="/other.pdf">More</a>',
				headers: { "Content-Type": "text/html" },
			};
		if (url.endsWith("empty.wav"))
			return {
				body: Buffer.concat([
					Buffer.from("524946462400000057415645", "hex"),
					Buffer.alloc(32),
				]),
				headers: { "Content-Type": "audio/wav" },
			};
		if (url.endsWith("bad.wav"))
			return { body: "%PDF-1.5", headers: { "Content-Type": "audio/wav" } };
		return {
			body: Buffer.from(
				"524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000",
				"hex",
			),
			headers: {
				"Content-Type": url.endsWith("wrong.mp4") ? "video/mp4" : "audio/wav",
			},
		};
	});
	const seeds = [
		"ok.wav",
		"ok.mp3",
		"truncated.mp3",
		"empty.wav",
		"tag.mp3",
		"bad.wav",
		"wrong.mp4",
		"login.mp4",
		"player.mp4",
	].map((name) => `${origin}/${name}`);
	const r = await collect({ ...base, seeds, directMedia: true }, job);
	assert.deepEqual(r.items.map((i) => i.mediaType).sort(), [
		"audio/mpeg",
		"audio/wav",
	]);
	assert.equal(r.acquisition, "PARTIAL");
	assert.equal(r.gaps.length, 7);
	assert.ok(r.gaps.some((g) => g.reason === "ACCESS_RESTRICTED"));
	assert.ok(!requests.includes(`${origin}/other.pdf`));
});

test("direct media paths take precedence over advisory HTML type hints", async (t) => {
	const { job, requests } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		if (url === `${origin}/`)
			return { body: '<a href="/file.mp4" type="application/json">Video</a>' };
		return {
			body: Buffer.from(
				"000000146674797069736f6d000000006d703432000000096d64617400",
				"hex",
			),
			headers: { "Content-Type": "video/mp4" },
		};
	});
	const policy = { ...base, directMedia: true };
	const map = await collect(policy, { ...job, run: "preview", map: true });
	assert.equal(map.edges[0].decision, "candidate");
	assert.ok(!requests.includes(`${origin}/file.mp4`));
	assert.equal((await collect(policy, job)).items[0].mediaType, "video/mp4");
});

test("ID3v2.4 footer must match its header before the audio frame", async (t) => {
	const { job } = harness(t, (url) => {
		if (url.endsWith("robots.txt")) return { status: 404 };
		const body = Buffer.from(
			"4944330400100000000c5449543200000002000003413344490400100000000cfffb9064",
			"hex",
		);
		if (url.endsWith("bad.mp3")) body[31]++;
		return { body, headers: { "Content-Type": "audio/mpeg" } };
	});
	const seeds = [`${origin}/ok.mp3`, `${origin}/bad.mp3`];
	const result = await collect({ ...base, seeds, directMedia: true }, job);
	assert.deepEqual(
		result.items.map((i) => i.url),
		seeds.slice(0, 1),
	);
	assert.equal(result.gaps[0].reason, "MEDIA_TYPE_MISMATCH");
});

test("a duplicate document requires an original regardless of link order", async (t) => {
	const { verify } = await import("@fugu-ai/agent-fetch/collector");
	const page = '<a href="/report">Page</a>';
	const file = '<a download href="/report">Download</a>';
	let listing, response;
	const { job, requests } = harness(t, (url) => {
		if (url.endsWith("/robots.txt")) return { status: 404 };
		return { body: url === `${origin}/` ? listing : response };
	});
	for (const [run, links, body, complete] of [
		["page-first", page + file + file, page, false],
		["file-first", file + page, page, false],
		["late-hint", page, file, false],
		["actual-file", page + file, "%PDF-1.7", true],
	]) {
		listing = links;
		response = body;
		requests.length = 0;
		const ref = { ...job, run };
		const report = await collect(base, ref);
		assert.equal(report.coverage, complete ? "COMPLETE" : "PARTIAL", run);
		assert.equal(report.acquisition, report.coverage);
		assert.equal(report.gaps.length, complete ? 0 : 1);
		assert.equal(requests.filter((url) => url.endsWith("/report")).length, 1);
		assert.deepEqual(inspect(ref), report);
		assert.equal(verify(ref).verifiedComplete, complete);
	}
});
