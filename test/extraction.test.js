import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
	classifyResponse,
	decodeBody,
	extractEmbedded,
	extractFeed,
	extractLinks,
	extractSitemap,
	isDocumentUrl,
	parseRobots,
} from "@fugu-ai/agent-fetch/extraction";

const page = "https://example.test/archives/2026";
const urls = (result) => result.edges.map((e) => e.url);

test("decoding uses BOM before HTTP before an early meta charset", () => {
	const latin = Buffer.from("<meta charset=windows-1252>caf\xe9", "latin1");
	assert.equal(decodeBody(latin), "<meta charset=windows-1252>café");
	assert.equal(
		decodeBody(latin, 'text/html; charset="utf-8"').endsWith("�"),
		true,
	);
	assert.equal(
		decodeBody(Buffer.from("\uFEFF✓"), "text/plain; charset=utf-16"),
		"✓",
	);
	assert.equal(
		decodeBody(Buffer.from([0xfe, 0xff, 0, 65]), "text/plain; charset=utf-8"),
		"A",
	);
	assert.equal(
		decodeBody(Buffer.concat([Buffer.alloc(1024, 32), latin])).endsWith("�"),
		true,
	);
});

test("links preserve context, exact URL semantics and the first base", () => {
	const html = `<!-- <a href="bad"> --><a href="prev">Earlier</a>
 <base href="/files/"><base href="/bad/">
 <script>const marker = '<a href="ignore">';</script>
 <h2>Q1 &amp; Q2</h2>
 <table><tr><td>2026</td><td><a download title="A > B" type="application/pdf"
   aria-label="PDF" href="r?a=2&amp;a=1#q">File <b>one</b></a></td><td>v2</td></tr></table>
 <a href="mailto:test@example.test">Email</a><a href="#part">Part</a>`;
	const r = extractLinks(html, page);
	assert.deepEqual(r.gaps, []);
	assert.deepEqual(urls(r), [
		"https://example.test/files/prev",
		"https://example.test/files/r?a=2&a=1",
	]);
	assert.deepEqual(r.edges[1], {
		kind: "document",
		method: "html",
		raw: "r?a=2&a=1#q",
		url: urls(r)[1],
		text: "File one",
		title: "A > B",
		type: "application/pdf",
		ariaLabel: "PDF",
		download: "",
		heading: "Q1 & Q2",
		row: "2026 File one v2",
	});
});

test("HTML and XML cap raw entries before filtering, and eligible results after", () => {
	const entries = ["bad", "keep", "keep2"];
	const xml =
		"<urlset>" +
		entries.map((s) => `<url><loc>/${s}</loc></url>`).join("") +
		"</urlset>";
	const html = entries.map((s) => `<a href="/${s}">x</a>`).join("");
	for (const read of [
		(opts) => extractLinks(html, page, opts),
		(opts) => extractSitemap(Buffer.from(xml), page, opts),
	]) {
		const filter = (e) => !e.url.endsWith("/bad");
		const limited = read({ maxEntries: 2, filter });
		assert.deepEqual(urls(limited), ["https://example.test/keep"]);
		assert.deepEqual(limited.gaps, ["ENTRY_LIMIT"]);
		assert.deepEqual(read({ maxEdges: 1, filter }).gaps, ["EDGE_LIMIT"]);
		assert.deepEqual(read({ maxBytes: 2 }).gaps, ["BYTE_LIMIT"]);
		assert.throws(() => read({ maxEntries: -1 }), RangeError);
	}
});

test("feed attachments keep provenance, partial pagination is explicit", () => {
	const rows = [
		{
			title: "Release",
			attachments: [
				{ url: "/a.pdf" },
				{ url: "/b", mime_type: "application/pdf" },
			],
		},
	];
	const r = extractFeed(
		JSON.stringify({ items: rows, next_cursor: "A B" }),
		page,
	);
	assert.deepEqual(
		r.edges.map((e) => e.kind),
		["document", "document", "feed"],
	);
	assert.equal(r.edges[1].field, "items[0].attachments[1].url");
	assert.equal(r.edges[1].title, "Release");
	assert.equal(r.edges[2].method, "pagination");
	const repeated = extractFeed(
		JSON.stringify({ items: rows, next_cursor: "A B" }),
		r.edges[2].url,
	);
	assert.deepEqual(repeated.gaps, ["PAGINATION_INCOMPLETE"]);
	assert.equal(repeated.edges.length, 2);
	assert.deepEqual(extractFeed('{"items":[]}', page).gaps, ["EMPTY_FEED"]);
	assert.deepEqual(extractFeed('{"items":[],"total":0}', page).gaps, []);
	assert.deepEqual(extractFeed("{", page).gaps, ["MALFORMED_FEED"]);
	assert.equal(
		extractFeed('{"items":[],"next_page":2}', page).edges[0].url,
		`${page}?page=2`,
	);
});

test("RSS and Atom keep item links, enclosures and pagination distinct", () => {
	const rss = `<?xml version="1.0"?><rss><channel><link>https://example.test/</link>
 <item><link><![CDATA[/p?a=1&b=2]]></link><enclosure url="/a" type="application/pdf"/></item>
 <atom:link rel="next" href="?page=2"/></channel></rss>`;
	const r = extractFeed(rss, page);
	assert.deepEqual(r.gaps, []);
	assert.deepEqual(urls(r), [
		"https://example.test/p?a=1&b=2",
		"https://example.test/a",
		`${page}?page=2`,
	]);
	assert.deepEqual(
		r.edges.map((e) => e.kind),
		["page", "document", "feed"],
	);
	const atom = extractFeed(
		'<feed><entry><link href="f.pdf" rel="enclosure"/></entry></feed>',
		page,
	);
	assert.deepEqual(urls(atom), ["https://example.test/archives/f.pdf"]);
});

test("Atom resolves links and pagination against their inherited XML bases", () => {
	const feed = extractFeed(
		`<feed xmlns="http://www.w3.org/2005/Atom" xml:base="/reports/">
			<link rel="next" xml:base="pages/" href="2.atom" />
			<entry xml:base="2025/">
				<link href="annual.pdf" />
				<link rel="enclosure" xml:base="attachments/" href="appendix.pdf" />
			</entry>
			<entry><link href="overview.pdf" /></entry>
		</feed>`,
		"https://example.org/feeds/latest.atom",
	);
	assert.deepEqual(feed.gaps, []);
	assert.deepEqual(feed.edges.map((edge) => edge.url), [
		"https://example.org/reports/pages/2.atom",
		"https://example.org/reports/2025/annual.pdf",
		"https://example.org/reports/2025/attachments/appendix.pdf",
		"https://example.org/reports/overview.pdf",
	]);
});

test("inert HTML templates do not supply base URLs, links or embedded documents", () => {
	const html = `<template><base href="/staging/">
		<template><a href="preview.pdf">Preview</a></template>
		<script type="application/ld+json">{"contentUrl":"preview.pdf"}</script>
	</template><base href="/reports/"><a href="active.pdf">Active</a>
	<script type="application/ld+json">{"contentUrl":"active.pdf"}</script>`;
	const base = "https://example.org/";
	for (const result of [extractLinks(html, base), extractEmbedded(html, base)]) {
		assert.deepEqual(result.gaps, []);
		assert.deepEqual(result.edges.map((edge) => edge.url), [
			"https://example.org/reports/active.pdf",
		]);
	}
});

test("sitemap indexes, XML entities, gzip and malformed XML", () => {
	const xml =
		"<sitemapindex><sitemap><loc>https://example.test/index?q=1&amp;b=2</loc></sitemap></sitemapindex>";
	const r = extractSitemap(gzipSync(xml), page);
	assert.deepEqual(urls(r), ["https://example.test/index?q=1&b=2"]);
	assert.equal(r.edges[0].kind, "sitemap");
	assert.deepEqual(
		extractSitemap(gzipSync("x".repeat(2048)), page, { maxBytes: 128 }).gaps,
		["BYTE_LIMIT"],
	);
	for (const bad of [
		"<!DOCTYPE xml><urlset/>",
		"<urlset><url>",
		"<html></html>",
		"<urlset><url/></urlset>",
	])
		assert.ok(extractSitemap(Buffer.from(bad), page).gaps.length);
});

test("embedded JSON is data only, bounded, and unrelated URLs stay out", () => {
	const data = { props: { pageProps: { attachments: [{ url: "file.pdf" }] } } };
	const html = `<script type="application/ld+json">{"url":"/about","distribution":{"contentUrl":"/download"}}</script>
 <script type="application/json" id="__NEXT_DATA__">${JSON.stringify(data)}</script>
 <script type="application/javascript">throw Error()</script>`;
	const r = extractEmbedded(html, page);
	assert.deepEqual(urls(r), [
		"https://example.test/download",
		"https://example.test/archives/file.pdf",
	]);
	assert.deepEqual(
		r.edges.map((e) => e.method),
		["json-ld", "next-data"],
	);
	assert.deepEqual(
		r.edges.map(({ raw, field }) => [raw, field]),
		[
			["/download", "distribution.contentUrl"],
			["file.pdf", "props.pageProps.attachments[0].url"],
		],
	);
	assert.ok(
		extractEmbedded(html, page, { maxDepth: 1 }).gaps.includes("DEPTH_LIMIT"),
	);
	assert.ok(
		extractEmbedded(html, page, { maxRecords: 1 }).gaps.includes(
			"RECORD_LIMIT",
		),
	);
	assert.deepEqual(
		extractEmbedded('<script type="application/ld+json">{</script>', page).gaps,
		["MALFORMED_EMBEDDED"],
	);
});

test("robots merges matching groups, honors longest match and allow ties", () => {
	const rules = parseRobots(`User-agent: *
 Disallow: /
 User-agent: Agent-Fetch
 Disallow: /a
 Allow: /a/public
 Disallow: /*.csv$
 Crawl-delay: 1.2
 User-agent: agent-fetch
 Allow: /a/public/x
 Disallow: /a/public/x
 Sitemap: https://example.test/index.xml # public`);
	assert.equal(rules.allowed(page), false);
	assert.equal(rules.allowed("https://example.test/a/public/x"), true);
	assert.equal(rules.allowed("https://example.test/test.csv"), false);
	assert.equal(rules.allowed("https://example.test/test.csv?x"), true);
	assert.equal(rules.crawlDelayMs, 1200);
	assert.deepEqual(rules.sitemaps, ["https://example.test/index.xml"]);
});

test("robots handles percent encoded unreserved octets and wildcard fallback", () => {
	const rules = parseRobots(
		"User-agent: *\nDisallow: /foo/bar\nDisallow: /café\nDisallow: /a%2fb\nDisallow: ",
	);
	assert.equal(rules.allowed("https://example.test/foo/%62ar"), false);
	assert.equal(rules.allowed("https://example.test/caf%C3%A9"), false);
	assert.equal(rules.allowed("https://example.test/a%2Fb"), false);
	assert.equal(rules.allowed("https://example.test/a/b"), true);
	assert.equal(rules.allowed("https://example.test/robots.txt"), true);
});

const classify = (
	text,
	url = page,
	type = "text/html",
	status = 200,
	headers = {},
) =>
	classifyResponse({
		url,
		body: Buffer.from(text),
		status,
		headers: { "content-type": type, ...headers },
	});
test("status and bounded sniffing prevent invalid document acquisition", () => {
	assert.ok(isDocumentUrl(`${page}.XLSX?version=2`));
	assert.equal(
		classify("%PDF-1.7", page, "application/octet-stream").kind,
		"document",
	);
	assert.equal(classify("col,val\n1,2", page, "text/csv").kind, "document");
	assert.equal(
		classify("%PDF-1.7", `${page}.pdf`, "application/pdf", 404).kind,
		"error",
	);
	assert.equal(
		classify("oops", `${page}.pdf`, "application/pdf").kind,
		"unknown",
	);
	const fake = classify(
		"<html><form></form></html>",
		`${page}.pdf`,
		"application/pdf",
	);
	assert.notEqual(fake.kind, "document");
	assert.notEqual(fake.kind, "html");
	assert.ok(fake.conflicts.length);
	assert.equal(classify("<h1>News</h1>", `${page}.pdf`).kind, "unknown");
	assert.equal(classify("test", page, "text/plain", 206).kind, "error");
});

test("access decisions use protocol and form evidence instead of keywords", () => {
	for (const status of [401, 402, 403, 451])
		assert.equal(classify("", page, "text/html", status).kind, "gate");
	for (const text of [
		"What is a captcha?",
		"Just a moment in history",
		"How to register to read",
		"Verify your browser settings",
	]) {
		assert.equal(classify(`<article><h1>${text}</h1></article>`).kind, "html");
	}
	assert.equal(classify('<form><input type="password"></form>').kind, "gate");
	assert.equal(
		classify('<form><input type="password" disabled></form>').kind,
		"html",
	);
	assert.equal(
		classify(`<script>document.write('<form><input type="password">')</script>`)
			.kind,
		"html",
	);
});

test("a misleading extension or incidental signature cannot turn ordinary text into a document", () => {
	for (const body of [
		"Unavailable",
		"Contact the publisher",
		"<form>Login</form>",
	]) {
		assert.equal(classify(body, `${page}.csv`, "text/plain").kind, "unknown");
	}
	assert.equal(
		classify("%PDF- is the first token", page, "text/plain").kind,
		"unknown",
	);
	assert.equal(
		classify("a,b\n1,2", page, "application/octet-stream", 200, {
			"content-disposition": 'attachment; filename="table.csv"',
		}).kind,
		"document",
	);
	assert.equal(classify("a,b\n1,2", page, "text/plain").kind, "unknown");
	assert.equal(classify("%PDF-1.7", page, "text/html").kind, "unknown");
	assert.equal(
		classify("PK\u0003\u0004", page, "application/zip").kind,
		"unknown",
	);
	assert.equal(classify("error", page, "text/csv").kind, "unknown");
	assert.equal(classify("a,b\n1,2", `${page}.pdf`, "text/csv").kind, "unknown");
});

test("truncation, inconsistent empty listings and unrecognized rows cannot imply complete feeds", () => {
	for (const feed of [
		{ items: [] },
		{ items: [{ name: "No known fields" }] },
		{ items: [{ attachments: [] }] },
		{ items: [], total: 4, has_more: false },
		{ items: [], has_more: true },
	])
		assert.ok(extractFeed(JSON.stringify(feed), page).gaps.length);
	assert.deepEqual(
		extractFeed("<rss><channel><item/></channel></rss>", page).gaps,
		["EMPTY_FEED"],
	);
	assert.equal(
		extractFeed(
			JSON.stringify({ items: [{ url: "/a" }, { url: "/b" }] }),
			page,
			{ maxEntries: 1 },
		).gaps[0],
		"ENTRY_LIMIT",
	);
});

test("pagination keeps unrelated query pairs byte-for-byte", () => {
	const original = `${page}?v=a%20b&n=1&n=2&t=~&cursor=prev`;
	const r = extractFeed('{"items":[],"next_cursor":"n=1&2"}', original);
	assert.equal(r.edges[0].url, `${page}?v=a%20b&n=1&n=2&t=~&cursor=n%3D1%262`);
});

test("bounded embedded traversal stops at depth even on long arrays", () => {
	const nested = `${"[".repeat(12000)}0${"]".repeat(12000)}`;
	const html = `<script type="application/ld+json">${nested}</script>`;
	assert.ok(extractEmbedded(html, page).gaps.includes("DEPTH_LIMIT"));
	assert.throws(
		() => extractEmbedded(html, page, { maxDepth: 12000 }),
		/Invalid maxDepth/,
	);
});

test("scripts and inactive controls are excluded from link evidence", () => {
	const r = extractLinks(
		'<a href="r.pdf">Report<script type="application/json">{"secret":"keep out"}</script></a>',
		page,
	);
	assert.equal(r.edges[0].text, "Report");
	const many = "<span></span>".repeat(5000);
	assert.deepEqual(extractLinks(many, page, { maxRecords: 4 }).gaps, [
		"RECORD_LIMIT",
	]);
});

test("robots scans beyond 500 KiB and rejects excessive input", () => {
	const rules = parseRobots(
		`${"#".repeat(512000)}\nUser-agent: *\nDisallow: /`,
	);
	assert.equal(rules.allowed(page), false);
	assert.equal(
		parseRobots(" ".repeat(4 * 1024 * 1024 + 1)).allowed(page),
		false,
	);
});

test("reordering a feed never drops distinct attachments or merges their evidence", () => {
	for (let n = 1; n <= 12; n++) {
		const items = Array.from({ length: n }, (_, i) => ({
			attachments: [{ url: "/alias.pdf" }, { url: `/${i}.pdf` }],
		}));
		for (let pivot = 0; pivot < n; pivot++) {
			const rotated = items.slice(pivot).concat(items.slice(0, pivot));
			const r = extractFeed(JSON.stringify({ items: rotated }), page);
			assert.deepEqual(r.gaps, []);
			assert.equal(r.edges.length, n * 2);
			assert.equal(new Set(urls(r)).size, n + 1);
			assert.equal(new Set(r.edges.map((e) => e.field)).size, n * 2);
		}
	}
});

test("XML rejects invalid references before emitting URLs and retains earlier items", () => {
	const prior = "<item><link>/first</link></item>";
	for (const ref of [
		"&unknown;",
		"&nbsp;",
		"&amp",
		"&",
		"&#0;",
		"&#xD800;",
		"&#x110000;",
		"&#1;",
		"&#xFFFF;",
	]) {
		const result = extractFeed(
			`<rss><channel>${prior}<item><link>/a${ref}.pdf</link></item></channel></rss>`,
			page,
		);
		assert.deepEqual(urls(result), ["https://example.test/first"], ref);
		assert.deepEqual(result.gaps, ["MALFORMED_FEED"], ref);
	}
	const atom = extractFeed(
		'<feed><entry><link href="/a&bad;.pdf"/></entry></feed>',
		page,
	);
	assert.deepEqual(atom.edges, []);
	assert.deepEqual(atom.gaps, ["MALFORMED_FEED"]);
	const map = extractSitemap(
		Buffer.from("<urlset><url><loc>/a&unknown;</loc></url></urlset>"),
		page,
	);
	assert.deepEqual(map.edges, []);
	assert.deepEqual(map.gaps, ["MALFORMED_SITEMAP"]);
});

test("XML decodes valid references once and leaves CDATA literal", () => {
	const result = extractFeed(
		"<rss><channel><item><link>/&#00000000065;&#x42;?x=1&amp;amp;y=2</link></item>" +
			"<item><link><![CDATA[/a&unknown;.pdf]]></link></item></channel></rss>",
		page,
	);
	assert.deepEqual(result.gaps, []);
	assert.deepEqual(urls(result), [
		"https://example.test/AB?x=1&amp;y=2",
		"https://example.test/a&unknown;.pdf",
	]);
});
