import assert from "node:assert/strict";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import net from "node:net";
import { Duplex, Writable } from "node:stream";
import test from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import {
	allowOrigins,
	FetchError,
	outstandingLookups,
	safeFetch,
	streamFetch,
} from "@fugu-ai/agent-fetch";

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

test("proxy environment does not reroute or retry a failed direct dial", async (t) => {
	const proxy = "http://synthetic-user:synthetic-secret@proxy.invalid:8080";
	const error = Object.assign(new Error(`dial failed ${proxy} ${publicIP}`), {
		code: "ECONNREFUSED",
	});
	const { calls, resolver } = offline(t, [error]);
	await assert.rejects(safeFetch(origin, { allow }), (err) => {
		assert.equal(err.code, "DIAL_FAILED");
		for (const value of [proxy, "synthetic-secret", publicIP]) {
			assert.ok(!err.message.includes(value));
			assert.ok(!JSON.stringify(err).includes(value));
		}
		return true;
	});
	assert.equal(resolver.mock.callCount(), 1);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].options.host, publicIP);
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
		(error) => {
			assert.equal(error.code, "DENIED_ADDRESS");
			for (const address of ["10.0.0.1", publicIP]) {
				assert.ok(!error.message.includes(address));
				assert.ok(!JSON.stringify(error).includes(address));
			}
			return true;
		},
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
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 2 }), {
		code: "TOO_LARGE",
	});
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
	await assert.rejects(safeFetch(origin, { allow }), {
		code: "TOO_MANY_REDIRECTS",
	});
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
	await assert.rejects(safeFetch(origin, { allow }), {
		code: "TLS",
		systemCode: "CERT_HAS_EXPIRED",
	});
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 1 }), {
		code: "TOO_LARGE",
	});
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
	await assert.rejects(safeFetch(origin, { allow }), {
		code: "DIAL_FAILED",
		systemCode: "ECONNREFUSED",
	});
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
	await assert.rejects(safeFetch(origin, { allow }), {
		code: "PROTOCOL",
		systemCode: "ECONNRESET",
	});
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
		{ code: "DENIED_URL", systemCode: "ERR_INVALID_URL" },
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
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 1 }), {
		code: "TOO_LARGE",
	});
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
		code: "PROTOCOL",
		systemCode: "HPE_HEADER_OVERFLOW",
	});
});

test("Azure platform endpoint is denied directly and after lookup", async (t) => {
	const { calls, resolver } = offline(t, [], () => ["168.63.129.16"]);
	for (const url of ["http://168.63.129.16", origin]) {
		await assert.rejects(safeFetch(url, { allow: () => true }), {
			code: "DENIED_ADDRESS",
		});
	}
	assert.equal(calls.length, 0);
	assert.equal(resolver.mock.callCount(), 1);
});

test("explicit port, parser mode and header cap take precedence over inherited defaults", async (t) => {
	const { calls } = offline(t, [ok, ok]);
	const policy = allowOrigins([origin, "http://example.test"]);
	const inherited = {
		port: 1234,
		maxHeaderSize: http.maxHeaderSize * 2,
		insecureHTTPParser: true,
	};
	const descriptors = Object.fromEntries(
		Object.entries(inherited).map(([k, value]) => [
			k,
			{ value, configurable: true, writable: true },
		]),
	);
	Object.defineProperties(Object.prototype, descriptors);
	try {
		await safeFetch(origin, { allow: policy });
		await safeFetch("http://example.test", { allow: policy });
	} finally {
		for (const k of Object.keys(inherited)) delete Object.prototype[k];
	}
	assert.deepEqual(
		calls.map((c) => Number(c.options.port)),
		[443, 80],
	);
	for (const { options } of calls) {
		assert.equal(options.maxHeaderSize, http.maxHeaderSize);
		assert.equal(options.insecureHTTPParser, false);
	}
});

test("declared oversized bodies fail before a byte arrives", async (t) => {
	offline(t, ["HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n"]);
	await assert.rejects(
		safeFetch(origin, { allow, maxBytes: 2, timeoutMs: 100 }),
		{ code: "TOO_LARGE", bytes: 0, wireBytes: 0 },
	);
});

test("bodyless status can describe a larger representation", async (t) => {
	for (const status of [204, 304]) {
		offline(t, [`HTTP/1.1 ${status} Empty\r\nContent-Length: 100\r\n\r\n`]);
		const res = await safeFetch(origin, { allow, maxBytes: 0, timeoutMs: 200 });
		assert.equal(res.status, status);
		assert.equal(res.body.length, 0);
	}
});

test("a truncated fixed-length or chunked response never returns partial data", async (t) => {
	const truncated = (framing) => (socket) => {
		socket.push(`HTTP/1.1 200 OK\r\n${framing}`);
		socket.push(null);
	};
	offline(t, [
		truncated("Content-Length: 3\r\n\r\nab"),
		truncated("Transfer-Encoding: chunked\r\n\r\n3\r\nab"),
	]);
	for (let i = 0; i < 2; i++)
		await assert.rejects(safeFetch(origin, { allow }), { code: "PROTOCOL" });
});

test("redirect policy refuses alternate authorities and non-web schemes before lookup", async (t) => {
	const { resolver } = offline(
		t,
		[
			"//other.test",
			String.raw`\\other.test`,
			"data:,hello",
			"gopher://other.test",
		].map(redirect),
	);
	for (let i = 0; i < 4; i++) {
		await assert.rejects(safeFetch(origin, { allow }), { code: "DENIED_URL" });
		assert.equal(resolver.mock.callCount(), i + 1);
	}
});

test("300, 305 and 302 without Location are final HTTP responses", async (t) => {
	const statuses = [300, 305, 302];
	const { calls } = offline(
		t,
		statuses.map(
			(status) =>
				`HTTP/1.1 ${status} Response\r\n${status === 302 ? "" : "Location: /next\r\n"}Content-Length: 2\r\n\r\nok`,
		),
	);
	for (const status of statuses)
		assert.equal((await safeFetch(origin, { allow })).status, status);
	assert.equal(calls.length, 3);
});

test("canonical non-global literals are refused before lookup", async (t) => {
	const { calls, resolver } = offline(t);
	for (const host of [
		"127.0.0.1.",
		"①②⑦.0.0.1",
		"127。0。0。1",
		"[fe81::1]",
		"[64:ff9b:1::a9fe:a9fe]",
		"[2001:0::1]",
		"[ff02::1]",
		"100.100.100.200",
		"127.0.0.1",
	]) {
		await assert.rejects(
			safeFetch(`https://${host}`, { allow: () => true }),
			{ code: "DENIED_ADDRESS" },
			host,
		);
	}
	assert.equal(resolver.mock.callCount(), 0);
	assert.equal(calls.length, 0);
});

test("HTTPS IP literal omits SNI", async (t) => {
	const { calls } = offline(t, [ok]);
	await safeFetch(`https://${publicIP}`, { allow: () => true });
	assert.equal(calls[0].options.servername, "");
});

test("unsolicited protocol upgrade is refused", async (t) => {
	offline(t, [
		"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n",
	]);
	await assert.rejects(safeFetch(origin, { allow }), {
		code: "PROTOCOL",
		message: "Protocol upgrade refused",
	});
});

test("redirects cannot renew the response cap", async (t) => {
	offline(t, [redirect("/next"), ok]);
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 1 }), {
		code: "TOO_LARGE",
	});
});

test("actor identity, history and validators follow the correct hop", async (t) => {
	const { calls } = offline(t, [
		ok,
		redirect("/middle?k=2"),
		redirect("https://other.test/last?k=3"),
		ok,
		redirect("/end"),
		ok,
	]);
	await safeFetch(origin, { allow });
	const version = createRequire(import.meta.url)("../package.json").version;
	assert.ok(
		calls[0].request.includes(`User-Agent: agent-fetch/${version}\r\n`),
	);
	const res = await safeFetch(`${origin}/start?k=1`, {
		allow: allowOrigins([origin, "https://other.test"]),
		userAgent: (url) => `fetch-${url.hostname}`,
		validators: {
			etag: '"tag"',
			lastModified: "Wed, 21 Oct 2015 07:28:00 GMT",
		},
	});
	assert.match(calls[1].request, /If-None-Match: "tag"/i);
	assert.match(calls[1].request, /If-Modified-Since: Wed/i);
	assert.match(calls[2].request, /User-Agent: fetch-example.test/);
	assert.match(calls[3].request, /User-Agent: fetch-other.test/);
	for (const { request } of calls.slice(2))
		assert.doesNotMatch(request, /If-None-Match|If-Modified-Since/i);
	assert.equal(res.url, "https://other.test/last?k=3");
	assert.deepEqual(
		res.redirects,
		["/start", "/middle"].map((path) => ({
			url: origin + path,
			status: 302,
			address: publicIP,
		})),
	);
	assert.equal(new Date(res.fetchedAt).toISOString(), res.fetchedAt);
	const raw = await safeFetch(`${origin}/start?k=1`, {
		allow,
		rawRedirects: true,
	});
	assert.equal(raw.redirects[0].url, `${origin}/start?k=1`);
});

test("all refusals and ordinary transport failures suppress URLs, IPs and abort reasons", async (t) => {
	const secretValue = "sensitive-value-92ad7";
	const ac = new AbortController();
	ac.abort(new Error(secretValue));
	const { calls } = offline(t, [
		Object.assign(new Error(`${secretValue} ${publicIP}`), {
			code: "ECONNREFUSED",
		}),
	]);
	for (const [options, expected] of [
		[{ allow: () => false }, "DENIED_URL"],
		[{ allow, signal: ac.signal }, "ABORTED"],
		[{ allow }, "DIAL_FAILED"],
	]) {
		await assert.rejects(
			safeFetch(`${origin}/?query=${secretValue}`, options),
			(err) => {
				assert.ok(err instanceof FetchError);
				assert.equal(err.code, expected);
				for (const secret of [secretValue, origin, publicIP])
					assert.equal(
						[err.stack, JSON.stringify(err)].join(" ").includes(secret),
						false,
					);
				return true;
			},
		);
	}
	assert.equal(calls.length, 1);
});

test("admission is narrower than allow and releases on redirect, success, denial and failure", async (t) => {
	const { resolver } = offline(t, [
		redirect("/final"),
		ok,
		redirect("/denied"),
		failed("ENETUNREACH"),
	]);
	const seen = [];
	const options = {
		allow,
		purpose: "page",
		admit: async (url, ctx) => {
			assert.ok(Object.isFrozen(ctx));
			assert.equal(ctx.purpose, "page");
			assert.equal(ctx.signal.aborted, false);
			seen.push([ctx.hop, ctx.from, url.pathname]);
			if (url.pathname === "/denied") return false;
			return { release: () => seen.push("released") };
		},
	};
	await assert.rejects(safeFetch("https://other.test", options), {
		code: "DENIED_URL",
	});
	await safeFetch(origin, options);
	await assert.rejects(safeFetch(origin, options), { code: "DENIED_URL" });
	await assert.rejects(safeFetch(origin, options), { code: "DIAL_FAILED" });
	assert.deepEqual(seen, [
		[0, undefined, "/"],
		"released",
		[1, `${origin}/`, "/final"],
		"released",
		[0, undefined, "/"],
		"released",
		[1, `${origin}/`, "/denied"],
		[0, undefined, "/"],
		"released",
	]);
	assert.equal(resolver.mock.callCount(), 4);
});

test("a late admission returns its reservation exactly once and cannot start DNS", async (t) => {
	const { resolver } = offline(t);
	const pending = Promise.withResolvers();
	let releases = 0;
	await assert.rejects(
		safeFetch(origin, { allow, timeoutMs: 20, admit: () => pending.promise }),
		{ code: "TIMEOUT" },
	);
	pending.resolve({ release: () => releases++ });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(releases, 1);
	assert.equal(resolver.mock.callCount(), 0);
});

test("external abort releases an active reservation while slow DNS stays accounted for", async (t) => {
	const ac = new AbortController();
	const pending = Promise.withResolvers();
	const started = Promise.withResolvers();
	const { calls, resolver } = offline(t, [], () => {
		started.resolve();
		return pending.promise;
	});
	let releases = 0;
	const request = safeFetch(origin, {
		allow,
		signal: ac.signal,
		admit: () => ({ release: () => releases++ }),
	});
	await started.promise;
	ac.abort();
	await assert.rejects(request, { code: "ABORTED" });
	assert.equal(releases, 1);
	assert.equal(outstandingLookups(), 1);
	await assert.rejects(safeFetch(origin, { allow, maxLookups: 1 }), {
		code: "LOOKUP_LIMIT",
	});
	assert.equal(resolver.mock.callCount(), 1);
	pending.resolve([publicIP]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(releases, 1);
	assert.equal(outstandingLookups(), 0);
	assert.equal(calls.length, 0);
});

test("abort during a dial closes the socket without retry", async (t) => {
	const dial = Promise.withResolvers();
	const { calls } = offline(t, [dial.resolve], () => [v6, publicIP]);
	const ac = new AbortController();
	const request = safeFetch(origin, { allow, signal: ac.signal });
	const socket = await dial.promise;
	ac.abort();
	await assert.rejects(request, { code: "ABORTED" });
	assert.equal(socket.destroyed, true);
	assert.equal(calls.length, 1);
});

test("dial cap is applied after validating every answer, and custom policy can only narrow", async (t) => {
	const addresses = [
		[v6, publicIP, "10.0.0.1"],
		[v6, publicIP],
		["10.0.0.1"],
		[publicIP],
		[v6, publicIP],
	];
	const { calls } = offline(t, [failed("ECONNREFUSED"), ok], () =>
		addresses.shift(),
	);
	await assert.rejects(safeFetch(origin, { allow, maxDials: 1 }), {
		code: "DENIED_ADDRESS",
	});
	await assert.rejects(safeFetch(origin, { allow, maxDials: 1 }), {
		code: "DIAL_FAILED",
	});
	await assert.rejects(safeFetch(origin, { allow, addresses: () => true }), {
		code: "DENIED_ADDRESS",
	});
	await assert.rejects(safeFetch(origin, { allow, addresses: () => false }), {
		code: "DENIED_ADDRESS",
	});
	const res = await safeFetch(origin, {
		allow,
		addresses: (ip) => ip !== v6,
		mixedAddresses: "skip",
	});
	assert.equal(res.address, publicIP);
	assert.equal(calls.length, 2);
});

test("local-only names are rejected before lookup", async (t) => {
	const { resolver } = offline(t);
	for (const host of [
		"localhost",
		"test.localhost.",
		"printer.local",
		"host.internal",
		"metadata.google.internal.",
	]) {
		await assert.rejects(safeFetch(`https://${host}`, { allow: () => true }), {
			code: "LOCAL_NAME",
		});
	}
	assert.equal(resolver.mock.callCount(), 0);
});

function encoded(encoding, body) {
	return Buffer.concat([
		Buffer.from(
			`HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}\r\nContent-Length: ${body.length}\r\n\r\n`,
		),
		body,
	]);
}

test("compression is opt-in, rejects stacked encodings and has independent wire and output limits", async (t) => {
	const plain = Buffer.alloc(96 * 1024, 65);
	const zipped = gzipSync(plain);
	const br = brotliCompressSync(plain);
	const gzip = encoded("gzip", zipped);
	const { calls } = offline(t, [
		gzip,
		encoded("gzip,br", zipped),
		encoded("unknown", zipped),
		gzip,
		gzip,
		gzip,
		encoded("br", br),
	]);
	const decode = ["gzip", "br"];
	await assert.rejects(safeFetch(origin, { allow }), { code: "ENCODED" });
	for (let i = 0; i < 2; i++)
		await assert.rejects(safeFetch(origin, { allow, decode }), {
			code: "ENCODED",
		});
	await assert.rejects(safeFetch(origin, { allow, decode, maxBytes: 4096 }), {
		code: "TOO_LARGE",
	});
	await assert.rejects(
		safeFetch(origin, { allow, decode, maxWireBytes: zipped.length - 1 }),
		{ code: "TOO_LARGE", wireBytes: 0 },
	);
	for (const wire of [zipped, br]) {
		const res = await safeFetch(origin, {
			allow,
			decode,
			maxBytes: plain.length,
			maxWireBytes: wire.length,
		});
		assert.equal(res.bytes, plain.length);
		assert.equal(res.wireBytes, wire.length);
		assert.deepEqual(res.body, plain);
	}
	assert.match(calls[0].request, /Accept-Encoding: identity/i);
	assert.match(calls.at(-1).request, /Accept-Encoding: gzip, br/i);
});

test("a limit selected from response headers cannot exceed the frozen ceiling", async (t) => {
	offline(t, [redirect("/leaf"), ok, ok]);
	const options = {
		allow,
		ceilingBytes: 2,
		maxBytes: ({ url, status, headers }) => {
			assert.equal(url, `${origin}/leaf`);
			assert.equal(status, 200);
			assert.equal(headers["content-length"], "2");
			options.ceilingBytes = 3;
			return 3;
		},
	};
	await assert.rejects(safeFetch(origin, options), {
		code: "TOO_LARGE",
		bytes: 0,
	});
	const res = await safeFetch(origin, {
		allow,
		ceilingBytes: 2,
		maxBytes: () => 2,
	});
	assert.equal(res.bytes, 2);
});

test("streaming supplies bytes without retaining a result Buffer", async (t) => {
	offline(t, [ok]);
	const chunks = [];
	const sink = new Writable({
		write(chunk, _enc, done) {
			chunks.push(chunk);
			done();
		},
	});
	const res = await streamFetch(origin, sink, { allow });
	assert.equal(sink.writableFinished, true);
	assert.equal(res.bytes, 2);
	assert.equal(res.wireBytes, 2);
	assert.equal("body" in res, false);
	assert.equal(Buffer.concat(chunks).toString(), "ok");
});

test("timeout destroys a blocked sink", async (t) => {
	offline(t, [ok]);
	const sink = new Writable({ write() {} });
	await assert.rejects(streamFetch(origin, sink, { allow, timeoutMs: 30 }), {
		code: "TIMEOUT",
		bytes: 0,
		wireBytes: 2,
	});
	assert.equal(sink.destroyed, true);
});

test("an aborted stream counts only acknowledged writes", async (t) => {
	const ac = new AbortController();
	const started = Promise.withResolvers();
	const second = Promise.withResolvers();
	offline(t, [started.resolve]);
	let writes = 0;
	const sink = new Writable({
		write(_chunk, _enc, done) {
			if (writes++ === 0) done();
			else second.resolve();
		},
	});
	const request = streamFetch(origin, sink, { allow, signal: ac.signal });
	const socket = await started.promise;
	socket.push("HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nab");
	await new Promise((resolve) => setImmediate(resolve));
	socket.push("cd");
	await second.promise;
	ac.abort();
	await assert.rejects(request, { code: "ABORTED", bytes: 2, wireBytes: 4 });
	assert.ok(socket.destroyed);
	assert.ok(sink.destroyed);
});

test("sink errors are reported without surfacing the underlying path", async (t) => {
	offline(t, [ok]);
	const sink = new Writable({
		write(_chunk, _enc, done) {
			done(new Error("path should stay private"));
		},
	});
	await assert.rejects(streamFetch(origin, sink, { allow }), {
		code: "SINK",
		message: "Sink failed",
	});
});

test("the HTTP parser rejects extra bytes after an understated Content-Length", async (t) => {
	const { calls } = offline(t, [
		"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nabc",
	]);
	await assert.rejects(safeFetch(origin, { allow, maxBytes: 2 }), {
		code: "PROTOCOL",
	});
	assert.equal(calls.length, 1);
});

test("a trailing query delimiter is part of the requested resource", async (t) => {
	const { calls } = offline(t, [ok]);
	await safeFetch(`${origin}/resource?#fragment`, { allow });
	assert.match(calls[0].request, /^GET \/resource\? HTTP/);
});

test("a cancelled policy callback cannot dispatch later work", async (t) => {
	const { resolver } = offline(t);
	const ac = new AbortController();
	const admit = t.mock.fn(() => true);
	await assert.rejects(
		safeFetch(origin, {
			signal: ac.signal,
			allow: () => {
				ac.abort();
				return true;
			},
			admit,
		}),
		{ code: "ABORTED" },
	);
	assert.equal(admit.mock.callCount(), 0);
	assert.equal(resolver.mock.callCount(), 0);
});

test("an unusable sink fails before network I/O", async (t) => {
	const { resolver } = offline(t);
	const sink = new Writable({
		write(_c, _e, done) {
			done();
		},
	});
	sink.end();
	await assert.rejects(streamFetch(origin, sink, { allow }), { code: "SINK" });
	assert.equal(resolver.mock.callCount(), 0);
});

test("default dial limit is four after screening the complete answer set", async (t) => {
	const publicAnswers = [v6, publicIP, "1.1.1.1", "8.8.8.8", "9.9.9.9"];
	const answers = [
		[...publicAnswers, "64:ff9b::808:808"],
		publicAnswers,
		publicAnswers,
	];
	const { calls } = offline(
		t,
		[...Array.from({ length: 8 }, () => failed("ECONNREFUSED")), ok],
		() => answers.shift(),
	);
	await assert.rejects(safeFetch(origin, { allow }), {
		code: "DENIED_ADDRESS",
	});
	assert.equal(calls.length, 0);
	await assert.rejects(safeFetch(origin, { allow }), { code: "DIAL_FAILED" });
	assert.equal(calls.length, 4);
	assert.equal(
		(await safeFetch(origin, { allow, maxDials: 5 })).address,
		publicAnswers[4],
	);
	assert.equal(calls.length, 9);
});

test("unsettled system lookups share one default cap across module copies", async (t) => {
	const other = await import("../dist/core/policy.js?second-copy");
	const pending = Promise.withResolvers();
	const { resolver } = offline(t, [], () => pending.promise);
	const requestOptions = { allow };
	const signal = new AbortController().signal;
	const requests = Array.from({ length: 32 }, () =>
		other.resolveApproved(new URL(origin), requestOptions, signal),
	);
	try {
		await assert.rejects(safeFetch(origin, { allow }), {
			code: "LOOKUP_LIMIT",
		});
		await assert.rejects(safeFetch(origin, { allow, maxLookups: 40 }), {
			code: "LOOKUP_LIMIT",
		});
		assert.equal(resolver.mock.callCount(), 32);
		assert.equal(outstandingLookups(), 32);
		assert.equal(other.outstandingLookups(), 32);
	} finally {
		pending.resolve([publicIP]);
		await Promise.all(requests);
	}
	assert.equal(outstandingLookups(), 0);
});
test("workers created after import share the outstanding lookup budget", async (t) => {
	const { Worker } = await import("node:worker_threads");
	const { once } = await import("node:events");
	const pending = Promise.withResolvers();
	offline(t, [], () => pending.promise);
	const policy = await import("../dist/core/policy.js");
	const lookup = policy.resolveApproved(
		new URL(origin),
		{ allow },
		new AbortController().signal,
	);
	const worker = new Worker(
		`
const {workerData,parentPort}=require("node:worker_threads");
require("node:dns/promises").lookup=async()=>{throw new Error("unexpected resolver call")};
import(workerData).then(async ({resolveApproved,outstandingLookups})=>{
try{await resolveApproved(new URL("https://example.test"),{maxLookups:1},new AbortController().signal);}
catch(e){parentPort.postMessage([e.code,outstandingLookups()]);}
});`,
		{
			eval: true,
			workerData: new URL("../dist/core/policy.js", import.meta.url).href,
		},
	);
	try {
		assert.deepEqual(await once(worker, "message"), [["LOOKUP_LIMIT", 1]]);
	} finally {
		pending.resolve([publicIP]);
		await lookup;
		await worker.terminate();
	}
});
