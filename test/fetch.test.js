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
		const socket = new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				call.request += chunk.toString();
				done();
				if (response instanceof Error) this.destroy(response);
				else if (typeof response === "function") response(this);
				else this.push(response);
			},
		});
		socket.connecting =
			response instanceof Error || typeof response === "function";
		return socket;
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

const v6 = "2606:4700:4700::1111";
const failed = (code) => Object.assign(new Error(code), { code });

test("one DNS answer list, unreachable IPv6 then pinned IPv4", async (t) => {
	const { calls, resolver } = offline(t, [failed("ENETUNREACH"), ok], () => [
		v6,
		publicIP,
	]);
	const result = await safeFetch(origin, { allow });
	assert.equal(result.address, publicIP);
	assert.equal(result.body.toString(), "ok");
	assert.equal(resolver.mock.callCount(), 1);
	assert.deepEqual(
		calls.map((c) => c.options.host),
		[v6, publicIP],
	);
	for (const c of calls) {
		assert.equal(c.options.servername, "example.test");
		assert.match(c.request, /Host: example.test\r\n/i);
	}
});

test("connection refusal skips duplicate answers and falls back to IPv6", async (t) => {
	const { calls } = offline(t, [failed("ECONNREFUSED"), ok], () => [
		publicIP,
		publicIP,
		v6,
	]);
	const res = await safeFetch(origin, { allow });
	assert.equal(res.address, v6);
	assert.deepEqual(
		calls.map((c) => c.options.host),
		[publicIP, v6],
	);
});

test("mixed answers fail closed unless explicitly filtered, including the first refused address", async (t) => {
	const { calls } = offline(t, [ok], () => ["127.0.0.1", publicIP]);
	await assert.rejects(safeFetch(origin, { allow }), /non-global/);
	assert.equal(calls.length, 0);
	const result = await safeFetch(origin, { allow, mixedAddresses: "skip" });
	assert.equal(result.address, publicIP);
	assert.deepEqual(
		calls.map((c) => c.options.host),
		[publicIP],
	);
});

test("filtering still refuses an entirely disallowed set", async (t) => {
	const { calls } = offline(t, [], () => ["127.0.0.1", "::1"]);
	await assert.rejects(
		safeFetch(origin, { allow, mixedAddresses: "skip" }),
		/non-global/,
	);
	assert.equal(calls.length, 0);
});

test("a hanging first connection leaves time for the next address", async (t) => {
	const { calls } = offline(t, [() => {}, ok], () => [v6, publicIP]);
	const result = await safeFetch(origin, { allow, timeoutMs: 250 });
	assert.equal(result.address, publicIP);
	assert.equal(calls.length, 2);
});

test("DNS and all attempted addresses share one deadline", async (t) => {
	const { calls } = offline(
		t,
		[failed("EHOSTUNREACH"), () => {}, () => {}],
		() => [v6, publicIP, "1.1.1.1"],
	);
	await assert.rejects(
		safeFetch(origin, { allow, timeoutMs: 250 }),
		/timed out/,
	);
	assert.equal(calls.length, 3);
	assert.equal(
		calls.every((c) => c.options.signal === calls[0].options.signal),
		true,
	);
});

test("redirect starts a fresh authorized lookup after fallback", async (t) => {
	const { calls, resolver } = offline(
		t,
		[failed("ENETUNREACH"), redirect("https://next.test/x"), ok],
		(host) => (host === "next.test" ? ["1.1.1.1"] : [v6, publicIP]),
	);
	const res = await safeFetch(origin, {
		allow: allowOrigins([origin, "https://next.test"]),
	});
	assert.equal(resolver.mock.callCount(), 2);
	assert.deepEqual(
		calls.map((c) => c.options.host),
		[v6, publicIP, "1.1.1.1"],
	);
	assert.equal(res.address, "1.1.1.1");
	assert.equal(calls[2].options.servername, "next.test");
});

test("no fallback for TLS or body errors, HTTP status or a successful first response", async (t) => {
	const { calls } = offline(
		t,
		[failed("CERT_HAS_EXPIRED"), ok, ok.replace("200 OK", "503 Busy"), ok],
		() => [v6, publicIP],
	);
	await assert.rejects(safeFetch(origin, { allow }), /CERT_HAS_EXPIRED/);
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 1 }), /maxBytes/);
	assert.equal((await safeFetch(origin, { allow })).status, 503);
	assert.equal((await safeFetch(origin, { allow })).address, v6);
	assert.deepEqual(
		calls.map((c) => c.options.host),
		[v6, v6, v6, v6],
	);
});

test("all failed dials surface the last connection error", async (t) => {
	const { calls } = offline(
		t,
		[failed("ENETUNREACH"), failed("ECONNREFUSED")],
		() => [v6, publicIP],
	);
	await assert.rejects(safeFetch(origin, { allow }), { code: "ECONNREFUSED" });
	assert.equal(calls.length, 2);
});

test("a reset after connection never sends a second GET", async (t) => {
	const { calls } = offline(
		t,
		[
			(socket) => {
				socket.connecting = false;
				socket.emit("connect");
				socket.destroy(failed("ECONNRESET"));
			},
		],
		() => [v6, publicIP],
	);
	await assert.rejects(safeFetch(origin, { allow }), { code: "ECONNRESET" });
	assert.equal(calls.length, 1);
});

test("non-global literal categories stop before DNS and connect", async (t) => {
	const { calls, resolver } = offline(t);
	for (const host of [
		"2130706433",
		"0177.0.0.1",
		"0x7f000001",
		"0.0.0.0",
		"169.254.1.1",
		"[::]",
		"[::ffff:127.0.0.1]",
		"[::127.0.0.1]",
		"[64:ff9b::c000:201]",
		"[fe80::1]",
		"[fd00::1]",
	]) {
		await assert.rejects(
			safeFetch(`http://${host}/`, { allow: () => true }),
			/non-global/,
			host,
		);
	}
	await assert.rejects(
		safeFetch("http://[fe80::1%25en0]/", { allow: () => true }),
		{ code: "ERR_INVALID_URL" },
	);
	assert.equal(resolver.mock.callCount(), 0);
	assert.equal(calls.length, 0);
});

test("origin, DNS, Host and TLS use the same canonical hostname", async (t) => {
	const unicode = "https://bücher.test";
	const host = "xn--bcher-kva.test";
	const policy = allowOrigins([unicode]);
	const { calls, resolver } = offline(t, [ok, ok, ok]);
	for (const input of [
		unicode,
		"https://XN--BCHER-KVA.TEST:443",
		"https://b%C3%BCcher.test",
	]) {
		const response = await safeFetch(input, { allow: policy });
		assert.equal(response.url, `https://${host}/`);
	}
	await assert.rejects(
		safeFetch(`https://${host}.`, { allow: policy }),
		/allow-list/,
	);
	assert.deepEqual(
		resolver.mock.calls.map((c) => c.arguments[0]),
		[host, host, host],
	);
	for (const { options, request } of calls) {
		assert.equal(options.host, publicIP);
		assert.equal(options.servername, host);
		assert.equal(options.rejectUnauthorized, true);
		assert.ok(request.includes(`Host: ${host}\r\n`));
	}
});

test("an HTTP redirect requires separate permission and a new lookup", async (t) => {
	const target = "http://example.test";
	const { calls, resolver } = offline(t, [
		redirect(target),
		redirect(target),
		ok,
	]);
	await assert.rejects(safeFetch(origin, { allow }), /allow-list/);
	assert.equal(resolver.mock.callCount(), 1);
	const res = await safeFetch(origin, {
		allow: allowOrigins([origin, target]),
	});
	assert.equal(res.url, `${target}/`);
	assert.equal(resolver.mock.callCount(), 3);
	assert.equal(calls.length, 3);
});

test("chunked payload cap excludes trailers and rejects a single excess byte", async (t) => {
	const reply =
		"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X-Done\r\n\r\n1\r\na\r\n1\r\nb\r\n0\r\nX-Done: true\r\n\r\n";
	offline(t, [reply, reply]);
	const res = await safeFetch(origin, { allow, maxBytes: 2 });
	assert.equal(res.body.toString(), "ab");
	assert.equal(res.headers["x-done"], undefined);
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 1 }), /maxBytes/);
});

test("redirects and periodic body progress do not renew the deadline", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const first = Promise.withResolvers();
	const last = Promise.withResolvers();
	offline(t, [first.resolve, last.resolve]);
	const result = safeFetch(origin, { allow, timeoutMs: 10000 });
	const start = await first.promise;
	t.mock.timers.tick(4000);
	start.push(redirect("/next"));
	const end = await last.promise;
	end.push("HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\na");
	for (const char of "bc") {
		t.mock.timers.tick(2000);
		end.push(char);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(end.destroyed, false);
	}
	t.mock.timers.tick(2000);
	await assert.rejects(result, /timed out/);
	assert.equal(end.destroyed, true);
});

test("the HTTP parser applies the runtime header byte limit independently of maxBytes", async (t) => {
	if (http.maxHeaderSize > 1024 * 1024)
		return t.skip("nonstandard header limit above the test fixture budget");
	offline(t, [
		`HTTP/1.1 200 OK\r\nX-Value: ${"x".repeat(http.maxHeaderSize + 1)}\r\nContent-Length: 0\r\n\r\n`,
	]);
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 0 }), {
		code: "HPE_HEADER_OVERFLOW",
	});
});
