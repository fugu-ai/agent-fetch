import { gzipSync } from "node:zlib";

export const base = "https://audit.invalid/index";
const site = (path) => new URL(path, base).href;
const small = (id, input, expected, options = {}) => ({
	id,
	input,
	expected,
	...options,
});
const edges = (paths, gaps = []) => ({
	paths: paths.map((p) => new URL(p, base).href),
	gaps,
});
const count = (n, gaps = []) => ({ count: n, gaps });

const links = (n) =>
	Array.from(
		{ length: n },
		(_, i) => `<tr><td>${i}<td><a href="/r/${i}.pdf">Report</a>`,
	).join("");
const rssItems = (n) =>
	Array.from(
		{ length: n },
		(_, i) => `<item><link>/r/${i}.pdf</link></item>`,
	).join("");
const login =
	'<form action="/login"><input type="password"><button>Log in</button></form>';
const consent =
	'<dialog open aria-modal="true" id="cookie-consent"><button>Accept</button></dialog>';
const validMap = "<urlset><url><loc>/report.pdf</loc></url></urlset>";
const jsonLd = (value) =>
	`<script type="application/ld+json">${JSON.stringify(value)}</script>`;

const rules = (text, paths, allowed, extra = {}) => ({
	input: text,
	paths: paths.map(site),
	expected: { allowed, delayMs: 0, sitemaps: [], ...extra },
});

const wav = Buffer.alloc(48);
wav.write("RIFF", 0);
wav.writeUInt32LE(40, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(8000, 28);
wav.writeUInt16LE(1, 32);
wav.writeUInt16LE(8, 34);
wav.write("data", 36);
wav.writeUInt32LE(4, 40);
const lengthMismatch = Buffer.from(wav);
lengthMismatch.writeUInt32LE(41, 4);
const mp3 = Buffer.concat([
	Buffer.from("49443304000000000000fffb9000", "hex"),
	Buffer.alloc(413),
]);
const mp4 = Buffer.from(
	"00000018667479706d7034320000000069736f6d6d703432000000086d646174",
	"hex",
);
const media = (
	id,
	input,
	type,
	expected,
	header = type,
	total = input.length,
) => small(id, input, expected, { type, header, total });

const attributes = Array.from({ length: 257 }, (_, i) => `a${i}="x"`).join(" ");
export const fixtures = {
	html: [
		small(
			"attribute limit",
			`<a ${attributes} href="/a">A</a>`,
			edges([], ["MALFORMED_HTML"]),
		),
		small(
			"archive context",
			'<base href="/archive/"><h2>Annual reports</h2><table><tr><td>2025</td><td><a download href="2025.pdf?a=1&amp;b=2">Annual&nbsp;report</a></td></tr></table>',
			{
				...edges(["/archive/2025.pdf?a=1&b=2"]),
				context: [
					["Annual report", "Annual reports", "2025 Annual report", "document"],
				],
			},
			{ context: true },
		),
		small(
			"inert and raw",
			'<template><base href="/other/"><a href="hidden">No</a></template><style><a href="fake"></style><a href="/good">Yes</a>',
			edges(["/good"]),
		),
		small(
			"broken trailing anchor",
			'<a href="/okay">Okay</a><a href="/broken',
			edges(["/okay"], ["MALFORMED_HTML"]),
		),
		small(
			"unclosed table cells",
			'<table><tr><td>2025<td><a href="/one">One</a><tr><td>2024<td><a href="/two">Two</a></table>',
			{
				...edges(["/one", "/two"]),
				context: [
					["One", null, "2025 One", "page"],
					["Two", null, "2024 Two", "page"],
				],
			},
			{ context: true },
		),
		small(
			"ignored protocols",
			'<a href="#x">A</a><a href="mailto:desk@example.invalid">B</a><link rel="next" href="/page2">',
			edges(["/page2"]),
		),
		small(
			"edge cap",
			'<a href="/a"></a><a href="/b"></a><a href="/c"></a>',
			edges(["/a"], ["EDGE_LIMIT"]),
			{ limits: { maxEdges: 1 } },
		),
		small("byte cap", '<a href="/a"></a>', edges([], ["BYTE_LIMIT"]), {
			limits: { maxBytes: 8 },
		}),
		small("wide archive", `<table>${links(2200)}</table>`, count(2200), {
			bench: true,
		}),
		small(
			"early cap in wide archive",
			`<table>${links(2200)}</table>`,
			count(5, ["EDGE_LIMIT"]),
			{ limits: { maxEdges: 5 }, bench: true },
		),
	],
	embedded: [
		small(
			"JSON-LD and Next attachments",
			`<base href="/media/">${jsonLd({ name: "ignore", contentUrl: "a.pdf", distribution: [{ url: "b.csv" }], url: "https://discard.invalid/" })}<script type="application/json" id="__NEXT_DATA__">{"props":{"attachments":[{"url":"c.pdf"}]}}</script>`,
			edges(["/media/a.pdf", "/media/b.csv", "/media/c.pdf"]),
		),
		small(
			"inert JSON-LD",
			`<template>${jsonLd({ contentUrl: "/ignored" })}</template>${jsonLd({ contentUrl: "/a" })}`,
			edges(["/a"]),
		),
		small(
			"unterminated script",
			'<script type="application/ld+json">{"contentUrl":"/premature"}',
			edges([], ["MALFORMED_EMBEDDED"]),
		),
		small(
			"malformed JSON and later valid block",
			`<script type="application/ld+json">{bad}</script>${jsonLd({ contentUrl: "/ok" })}`,
			edges(["/ok"], ["MALFORMED_EMBEDDED"]),
		),
		small(
			"depth cap",
			jsonLd({ a: { b: { c: { contentUrl: "/ignored" } } } }),
			edges([], ["DEPTH_LIMIT"]),
			{ limits: { maxDepth: 2 } },
		),
		small(
			"embedded catalog",
			jsonLd({
				distribution: Array.from({ length: 2500 }, (_, i) => ({
					url: `/data/${i}.csv`,
				})),
			}),
			count(2500),
			{ bench: true },
		),
	],
	xml: [
		small(
			"attribute limit",
			`<rss><channel><item><link ${attributes}>/a</link></item></channel></rss>`,
			edges([], ["MALFORMED_FEED"]),
		),
		small(
			"RSS CDATA and enclosures",
			'<rss><channel><item><link><![CDATA[/a.pdf?c=x&d=y]]></link><enclosure url="/b.pdf" /></item></channel></rss>',
			edges(["/a.pdf?c=x&d=y", "/b.pdf"]),
		),
		small(
			"Atom relative xml:base",
			'<feed xmlns="http://www.w3.org/2005/Atom" xml:base="/reports/"><entry><link href="now.pdf" /></entry></feed>',
			edges(["/reports/now.pdf"]),
		),
		small(
			"valid JSON Feed",
			'{"version":"https://jsonfeed.org/version/1.1","items":[{"id":"0","url":"/read","attachments":[{"url":"/download.pdf","mime_type":"application/pdf"}]}]}',
			edges(["/read", "/download.pdf"]),
		),
		small(
			"unknown entity",
			"<rss><channel><item><link>/a&unknown;.pdf</link></item></channel></rss>",
			edges([], ["MALFORMED_FEED"]),
		),
		small(
			"mismatched closing after valid item",
			"<rss><channel><item><link>/a</link></item><item><link>/b</wrong></item></channel></rss>",
			edges(["/a"], ["MALFORMED_FEED"]),
		),
		small(
			"DTD rejected",
			"<!DOCTYPE rss><rss><channel><item><link>/a</link></item></channel></rss>",
			edges([], ["MALFORMED_FEED"]),
		),
		small(
			"depth cap",
			"<rss><channel><item><link>/a</link></item></channel></rss>",
			edges([], ["DEPTH_LIMIT"]),
			{ limits: { maxDepth: 2 } },
		),
		small("gzip sitemap", gzipSync(validMap), edges(["/report.pdf"]), {
			sitemap: true,
		}),
		small(
			"expanded-byte cap",
			gzipSync(`<urlset>${"<url><loc>/abc</loc></url>".repeat(300)}</urlset>`),
			edges([], ["BYTE_LIMIT"]),
			{ sitemap: true, limits: { maxBytes: 256 } },
		),
		small(
			"wide feed",
			`<rss><channel>${rssItems(2250)}</channel></rss>`,
			count(2250),
			{ bench: true },
		),
		small(
			"early cap in wide feed",
			`<rss><channel>${rssItems(2250)}</channel></rss>`,
			count(5, ["EDGE_LIMIT"]),
			{ limits: { maxEdges: 5 }, bench: true },
		),
	],
	gate: [
		small("login", login, ["login", "PASSWORD_FORM"]),
		small("protocol precedence", consent, ["login", "LOGIN"], { status: 401 }),
		small(
			"hidden or template form",
			`<div hidden>${login}</div><template>${login}</template>`,
			null,
		),
		small("consent", consent, ["consent", "CONSENT_WALL"]),
		small("mixed gate evidence", login + consent, [
			"uncertain",
			"AMBIGUOUS_GATE",
		]),
		small("closed dialog", `<dialog>${login}</dialog>`, null),
		small("malformed form closes paragraph", `<p hidden>${login}`, [
			"login",
			"PASSWORD_FORM",
		]),
		small(
			"truncation at prefix boundary",
			`<p>${"z".repeat(8184)}${login}`,
			null,
			{ bench: true },
		),
		small(
			"primary content plus secondary form",
			`<article>${"<p>Annual report</p>".repeat(250)}</article>${login}`,
			["login", "PASSWORD_FORM"],
			{ bench: true },
		),
	],
	robots: [
		{
			id: "groups, tie and metadata",
			...rules(
				"User-agent: *\nDisallow: /\nUser-agent: agent-fetch\nDisallow: /private\nAllow: /private\nCrawl-delay: 0.5\nSitemap: https://audit.invalid/s.xml",
				["/private", "/public"],
				[true, true],
				{ delayMs: 500, sitemaps: [site("/s.xml")] },
			),
		},
		{
			id: "case, encoded path and query",
			...rules(
				"User-agent: Agent-Fetch\r\nDisallow: /caf%C3%A9\r\nDisallow: /reports?draft=*$\r\nAllow: /reports?draft=0$",
				["/café", "/reports?draft=1", "/reports?draft=0", "/Report"],
				[false, false, true, true],
			),
		},
		{
			id: "malformed lines and empty rule",
			...rules(
				"invalid\nDisallow: /ignored\nUser-agent: *\nAllow:\nUnknown: rule\nDisallow: /hidden # comment",
				["/ignored", "/hidden", "/robots.txt"],
				[true, false, true],
			),
		},
		{
			id: "repeated matching groups",
			...rules(
				"User-agent: agent-fetch\nDisallow: /one\nUser-agent: agent-fetch\nDisallow: /two\nUser-agent: *\nDisallow: /other",
				["/one", "/two", "/other"],
				[false, false, true],
			),
		},
		{
			id: "invalid crawl-delay",
			...rules("User-agent: *\nCrawl-delay: 1x", ["/"], [true]),
		},
		{
			id: "rule-length failure is closed",
			...rules(
				`User-agent: *\nDisallow: /${"x".repeat(8193)}`,
				["/public"],
				[false],
			),
		},
		{
			id: "byte-cap failure is closed",
			...rules(
				`User-agent: *\n#${"x".repeat(4 * 1024 * 1024)}`,
				["/public"],
				[false],
			),
		},
		{
			id: "wide ruleset",
			...rules(
				`User-agent: *\n${Array.from({ length: 2500 }, (_, i) => `Disallow: /path${i}/\n`).join("")}`,
				["/path2499/a", "/pub"],
				[false, true],
			),
			bench: true,
		},
	],
	media: [
		{ ...media("PCM WAV", wav, "audio/wav", true), bench: true },
		media(
			"WAV prefix with total",
			wav.subarray(0, 44),
			"audio/wav",
			true,
			"audio/wav",
			wav.length,
		),
		media("truncated WAV", wav.subarray(0, 12), "audio/wav", false),
		media("wrong RIFF length", lengthMismatch, "audio/wav", false),
		media("content type mismatch", wav, "audio/wav", false, "text/html"),
		{ ...media("tagged layer III", mp3, "audio/mpeg", true), bench: true },
		media("ID3 with no frame", mp3.subarray(0, 10), "audio/mpeg", false),
		media("layer III without ID3", mp3.subarray(10), "audio/mpeg", false),
		{
			...media("MP4 brand and following box", mp4, "video/mp4", true),
			bench: true,
		},
		media("ftyp-only MP4", mp4.subarray(0, 24), "video/mp4", false),
		media(
			"tiny incomplete prefix",
			Buffer.from("00", "hex"),
			"video/mp4",
			false,
		),
	],
};
