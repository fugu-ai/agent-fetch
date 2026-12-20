import assert from "node:assert/strict";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Duplex } from "node:stream";
import test from "node:test";
import { allowOrigins, safeFetch } from "agent-fetch";

const origin = "https://example.test";
const allow = allowOrigins([origin]);
const publicIP = "93.184.216.34";
const ok = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
const redirect = (url) =>
	`HTTP/1.1 302 Found\r\nLocation: ${url}\r\nContent-Length: 0\r\n\r\n`;

// Run Node's request and HTTP parser over in-memory sockets, with no network.
function offline(t, responses = [], lookup = () => [publicIP]) {
	const calls = [];
	const resolver = t.mock.method(dns, "lookup", async (host) =>
		(await lookup(host)).map((address) => ({
			address,
			family: net.isIP(address),
		})),
	);
	function connect(options) {
		const call = { options, request: "" };
		calls.push(call);
		const response = responses.shift();
		assert.ok(response, "unexpected connection");
		return new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				call.request += chunk.toString();
				done();
				this.push(response);
			},
		});
	}
	t.mock.method(http.Agent.prototype, "createConnection", connect);
	t.mock.method(https.Agent.prototype, "createConnection", connect);
	return { calls, resolver };
}

test("only the checked IP reaches connect, keeping Host and TLS name", async (t) => {
	const answers = [[publicIP], ["127.0.0.1"]];
	const { calls, resolver } = offline(t, [ok], () => answers.shift());
	const res = await safeFetch(`${origin}/a?q=1#fragment`, {
		allow,
		maxBytes: 2,
	});
	assert.equal(res.body.toString(), "ok");
	assert.equal(res.status, 200);
	assert.equal(resolver.mock.callCount(), 1);
	assert.equal(calls.length, 1);
	const { options, request } = calls[0];
	assert.equal(options.host, publicIP);
	assert.equal(options.servername, "example.test");
	assert.equal(options.rejectUnauthorized, true);
	assert.match(request, /GET \/a\?q=1 HTTP\/1.1\r\nHost: example.test\r\n/i);
});

test("relative redirect rechecks DNS even on the same origin", async (t) => {
	const answers = [[publicIP], ["127.0.0.1"]];
	const { calls } = offline(t, [redirect("/new")], () => answers.shift());
	await assert.rejects(safeFetch(origin, { allow }), /non-global/);
	assert.equal(calls.length, 1);
});

test("redirect to an allowed hostname with private address is refused", async (t) => {
	const { calls } = offline(t, [redirect("https://other.test")], (host) =>
		host === "other.test" ? ["10.0.0.1"] : [publicIP],
	);
	await assert.rejects(
		safeFetch(origin, { allow: allowOrigins([origin, "https://other.test"]) }),
		/non-global/,
	);
	assert.equal(calls.length, 1);
});

test("every hop requires permission before DNS", async (t) => {
	const { resolver } = offline(t, [
		redirect("/next"),
		redirect("http://example.test"),
	]);
	await assert.rejects(safeFetch(origin, { allow }), /allow-list/);
	assert.equal(resolver.mock.callCount(), 2);
});

test("private, special, mapped and mixed answers prevent all connections", async (t) => {
	const answers = [
		[],
		[publicIP, "192.168.0.1"],
		["169.254.169.254"],
		["100.64.1.1"],
		["::1"],
		["::ffff:c000:201"],
		["fc00::1"],
		["fe80::1"],
		["2001:db8::1"],
		["3fff::1"],
		["2002::1"],
	];
	const count = answers.length;
	const { calls } = offline(t, [], () => answers.shift());
	for (let i = 0; i < count; i++)
		await assert.rejects(safeFetch(origin, { allow }), /non-global/);
	assert.equal(calls.length, 0);
});

test("IPv6 literals use no DNS and keep bracketed Host", async (t) => {
	const { calls, resolver } = offline(t, [ok]);
	await assert.rejects(
		safeFetch("http://[::1]", { allow: () => true }),
		/non-global/,
	);
	await safeFetch("http://[2606:4700:4700::1111]", { allow: () => true });
	assert.equal(resolver.mock.callCount(), 0);
	assert.equal(calls[0].options.host, "2606:4700:4700::1111");
	assert.match(calls[0].request, /Host: \[2606:4700:4700::1111\]/);
});

test("streamed byte cap rejects overflow", async (t) => {
	offline(t, [
		"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n2\r\nbc\r\n0\r\n\r\n",
	]);
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 2 }), /maxBytes/);
});

test("stalled body expires", async (t) => {
	offline(t, ["HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\na"]);
	await assert.rejects(
		safeFetch(origin, { allow, timeoutMs: 30 }),
		/timed out/,
	);
});

test("late DNS cannot trigger a connection after timeout", async (t) => {
	const pending = Promise.withResolvers();
	const { calls } = offline(t, [], () => pending.promise);
	await assert.rejects(
		safeFetch(origin, { allow, timeoutMs: 20 }),
		/timed out/,
	);
	pending.resolve([publicIP]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.length, 0);
});

test("bound redirect chains", async (t) => {
	const { calls } = offline(t, Array(6).fill(redirect("/loop")));
	await assert.rejects(safeFetch(origin, { allow }), /Too many redirects/);
	assert.equal(calls.length, 6);
});

test("invalid policies, ports, credentials, schemes and bounds fail before DNS", async (t) => {
	const { resolver } = offline(t);
	assert.throws(() => allowOrigins([`${origin}/path`]), /origin/);
	for (const url of [
		"file:///foo",
		"https://example.test:123",
		"https://user@example.test",
		"https://sub.example.test",
	])
		await assert.rejects(safeFetch(url, { allow }));
	for (const options of [
		{ maxBytes: -1 },
		{ maxBytes: NaN },
		{ timeoutMs: Infinity },
		{ allow: async () => true },
	])
		await assert.rejects(safeFetch(origin, { allow, ...options }));
	assert.equal(resolver.mock.callCount(), 0);
});

test("policy sees every path and successful redirects return final URL", async (t) => {
	offline(t, [redirect("/final"), ok]);
	const seen = [];
	const res = await safeFetch(origin, {
		allow(url) {
			seen.push(url.pathname);
			return allow(url);
		},
	});
	assert.deepEqual(seen, ["/", "/final"]);
	assert.equal(res.url, `${origin}/final`);
});
