import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyResponse } from "../dist/extraction/index.js";

function classify(body, options = {}) {
	return classifyResponse({
		status: 200,
		url: "https://example.test/download",
		...options,
		body: Buffer.from(body),
		headers: { "content-type": "text/html", ...options.headers },
	});
}

const challenge = `<form action="/challenge">
	<input name="challenge-token" type="hidden"><button>Continue</button>
</form>`;
const consent = `<dialog open aria-modal="true" id="cookie-consent">
	<button type="button">Accept</button><button type="button">Decline</button>
</dialog>`;
const declaration = `<form action="/access/eligibility" method="post">
	<select name="country" required><option>Example</option></select>
	<button>Continue</button>
</form>`;
const registration = `<form action="/account/register" method="post">
	<input type="email"><input type="password" autocomplete="new-password">
	<button>Create account</button>
</form>`;
const paywall = `<section role="dialog" aria-modal="true" id="paywall">
	<a href="/account/subscribe">Subscribe</a>
</section>`;

test("status and explicit challenge headers precede body heuristics", () => {
	for (const [status, gate, reason] of [
		[401, "login", "LOGIN"],
		[402, "paywall", "PAYWALL"],
		[403, "uncertain", "ACCESS_RESTRICTED"],
		[451, "uncertain", "LEGAL_RESTRICTION"],
	]) {
		assert.deepEqual(classify("", { status }), {
			kind: "gate",
			gate,
			reason,
			conflicts: [],
		});
	}
	assert.equal(classify(challenge, { status: 401 }).gate, "login");
	assert.equal(
		classify("", {
			status: 403,
			headers: { "WWW-Authenticate": 'Basic realm="archive"' },
		}).gate,
		"login",
	);
	assert.deepEqual(
		classify("", { status: 503, headers: { "Cf-Mitigated": "challenge" } }),
		{ kind: "gate", gate: "challenge", reason: "BOT_CHALLENGE", conflicts: [] },
	);
	assert.equal(
		classify("<h1>Just a moment</h1>", { status: 503 }).kind,
		"error",
	);
});

test("structural body evidence distinguishes access gates", () => {
	for (const [body, gate, reason] of [
		[challenge, "challenge", "BOT_CHALLENGE"],
		[consent, "consent", "CONSENT_WALL"],
		[declaration, "declaration", "ELIGIBILITY_DECLARATION"],
		[registration, "registration", "REGISTRATION_FORM"],
		[paywall, "paywall", "PAYWALL"],
		['<form><input type="password"></form>', "login", "PASSWORD_FORM"],
	]) {
		assert.deepEqual(classify(body), {
			kind: "gate",
			gate,
			reason,
			conflicts: [],
		});
	}
	assert.equal(classify(challenge, { status: 403 }).gate, "challenge");
	for (const body of [declaration, '<form><input type="password"></form>']) {
		assert.equal(classify(body, { status: 451 }).reason, "LEGAL_RESTRICTION");
	}
	assert.equal(
		classify(registration.replace("/account/register", "/account/create")).gate,
		"registration",
	);
	assert.deepEqual(classify(consent + paywall), {
		kind: "gate",
		gate: "uncertain",
		reason: "AMBIGUOUS_GATE",
		conflicts: [],
	});
});

test("ordinary copy, nonblocking prompts and inert markup stay readable", () => {
	for (const html of [
		"<article>Captcha challenge, cookie consent, registration, paywall.</article>",
		`<!-- ${declaration} -->`,
		'<aside id="cookie-consent"><button>Accept</button></aside>',
		'<aside id="paywall"><a href="/subscribe">Subscribe</a></aside>',
		'<form action="/checkout"><select name="country" required></select><button>Order</button></form>',
		'<article>Free report</article><form action="/register"><input type="email"><button>Get updates</button></form>',
		'<form action="/challenge"><input name="challenge-token"><button disabled>Continue</button></form>',
		'<form action="/subscribe"><input type="email"><button>Subscribe</button></form>',
		`<dialog id="cookie-consent" aria-modal="true"><button>Accept</button></dialog>`,
		`<template>${registration}</template>`,
		`<div hidden>${paywall}</div>`,
		`<form><fieldset disabled><input type="password"></fieldset></form>`,
		`<article>Visible text</article>${registration}`,
	])
		assert.equal(classify(html).kind, "html", html);
	assert.equal(classify(`<html>${" ".repeat(8192)}${challenge}`).kind, "html");
	assert.equal(
		classify(
			`<rss><channel><description>${challenge}</description></channel></rss>`,
		).kind,
		"feed",
	);
});

test("a gate retains contradictory document evidence", () => {
	assert.deepEqual(
		classify(consent, {
			url: "https://example.test/report.pdf",
			headers: {
				"content-type": "application/pdf",
				"content-disposition": "attachment; filename=table.csv",
			},
		}),
		{
			kind: "gate",
			gate: "consent",
			reason: "CONSENT_WALL",
			conflicts: ["FORMAT_MISMATCH", "EXPECTED_DOCUMENT"],
		},
	);
	assert.deepEqual(
		classify(consent, {
			status: 403,
			url: "https://example.test/report.pdf",
		}),
		{
			kind: "gate",
			gate: "consent",
			reason: "CONSENT_WALL",
			conflicts: ["EXPECTED_DOCUMENT"],
		},
	);
});

test("implicit paragraph closure restores the surrounding gate visibility", () => {
	const login = '<form action="/login"><input type="password"></form>';
	for (const prefix of [
		"<p hidden>",
		"<p inert><span>",
		"<p aria-hidden=true><section>",
		"<p hidden><p>",
	]) {
		assert.equal(classify(prefix + login).gate, "login", prefix);
	}
	for (const prefix of [
		"<div hidden><p>",
		"<p hidden><button>",
		"<fieldset disabled><p>",
		"<div inert><p><section>",
		"<p hidden><section hidden>",
	]) {
		assert.equal(classify(prefix + login).gate, undefined, prefix);
	}
	assert.equal(
		classify('<form><p hidden><input type="password"></form>').gate,
		undefined,
	);
});

test("paragraph recovery respects foreign content, select and literal text", () => {
	for (const body of [
		'<p hidden><svg><foreignObject><form><input type="password"></form></foreignObject></svg></p>',
		'<form><p hidden><select><option>A</option><hr><option>B</option></select><input type="password"></form>',
		'<p hidden><plaintext><form><input type="password"></form>',
	])
		assert.equal(classify(body).gate, undefined, body);
});

test("an invalid root attribute still routes XML to its strict extractor", () => {
	for (const [tag, kind] of [
		["rss", "feed"],
		["feed", "feed"],
		["urlset", "sitemap"],
		["other", "unknown"],
	]) {
		const body = `<?xml version="1.0"?><${tag} vendor="A & B"></${tag}>`;
		assert.equal(
			classify(body, { headers: { "content-type": "application/xml" } }).kind,
			kind,
		);
	}
});

test("a non-HTML plaintext token cannot hide the rest of the page", () => {
	const form = '<form><input type="password"></form>';
	for (const prefix of [
		"<svg><plaintext/></svg>",
		"<select><plaintext></select>",
	]) {
		assert.equal(classify(prefix + form).gate, "login", prefix);
	}
	assert.equal(classify("<plaintext>" + form).gate, undefined);
});
