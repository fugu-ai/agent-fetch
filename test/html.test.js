import assert from "node:assert/strict";
import test from "node:test";
import { decodeBody, extractLinks } from "@fugu-ai/agent-fetch/extraction";

const base = "https://example.test/root/";

test("HTML character references follow text and attribute rules", () => {
	const result = extractLinks(
		'<a href="report.pdf?a=1&amp;b=2&copy=3" title="&copy! &notit; &amp;amp;">' +
			"&Eacute; &CounterClockwiseContourIntegral; &NotEqualTilde; &notit; " +
			"&#X2019; &#128; &#00000000065 &#0; &#xD800; &#1114112;</a>",
		base,
	);
	assert.deepEqual(result.gaps, []);
	assert.equal(result.edges[0].raw, "report.pdf?a=1&b=2&copy=3");
	assert.equal(result.edges[0].title, "©! &notit; &amp;");
	assert.equal(result.edges[0].text, "É ∳ ≂̸ ¬it; ’ € A � � �");
});

test("recoverable HTML syntax retains later links and excludes hidden markup", () => {
	const result = extractLinks(
		'<!-- ignored --!><script><a href="hidden"></script/>' +
			'<a href="one">First</a unused=">"><a href="two">Second</a>',
		base,
	);
	assert.deepEqual(result.gaps, []);
	assert.deepEqual(
		result.edges.map(({ raw, text }) => [raw, text]),
		[
			["one", "First"],
			["two", "Second"],
		],
	);
	assert.deepEqual(
		extractLinks('<a href="one">First</a><a href="', base).gaps,
		["MALFORMED_HTML"],
	);
});

test("early charset lookup skips empty and unsupported declarations", () => {
	const input = Buffer.from(
		'<meta http-equiv="Content-Type" content="text/html">' +
			'<meta charset="unknown"><meta charset="iso-8859-1">\x80',
		"latin1",
	);
	assert.ok(decodeBody(input, "text/html; charset=invalid").endsWith("€"));
});

test("table end closes implicit rows and preserves heading context", () => {
	const { edges } = extractLinks(
		"<h2>Annual &amp; interim</h2><table><tr><td>2025<td>" +
			'<a href="one.pdf">Report</a><tr><td>2024<td><a href="two.pdf">Report</a>' +
			'</table><a href="all">Archive</a>',
		base,
	);
	assert.deepEqual(
		edges.map(({ heading, row }) => [heading, row]),
		[
			["Annual & interim", "2025 Report"],
			["Annual & interim", "2024 Report"],
			["Annual & interim", undefined],
		],
	);
});
test("anchors wrapping tables retain text beyond row boundaries", () => {
	const { edges } = extractLinks(
		'<a href="/report.pdf"><table><tbody><tr><td>Financial</td></tr><tr><td>Statements</td></tr></tbody></table> 2025</a>',
		base,
	);
	assert.equal(edges[0].text, "Financial Statements 2025");
});
test("each row owns only links from its own table", () => {
	const { edges } = extractLinks(
		'<table><tr><td>Annual<table></table><a href="a">Report</a><table><tr><td><a href="b">Note</a></table> 2025</table>',
		base,
	);
	assert.deepEqual(
		edges.map((e) => e.row),
		["Annual Report 2025", "Note"],
	);
});
