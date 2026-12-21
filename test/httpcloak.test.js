import assert from "node:assert/strict";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { Duplex, Readable } from "node:stream";
import test from "node:test";
import { allowOrigins, FetchError, safeFetch } from "@fugu-ai/agent-fetch";
import { plan } from "@fugu-ai/agent-fetch/collector";
import { httpcloakTransport } from "@fugu-ai/agent-fetch/httpcloak";

const origin = "https://example.test";
const publicIP = "93.184.216.34";
const publicIP2 = "93.184.216.35";

function mockLookup(t, answers = () => [publicIP]) {
	return t.mock.method(dns, "lookup", async (host) =>
		(await answers(host)).map((address) => ({
			address,
			family: net.isIP(address),
		})),
	);
}

function reply(spec) {
	const stream = Readable.from(
		(spec.chunks ?? [spec.body ?? ""]).map((chunk) => Buffer.from(chunk)),
	);
	stream.statusCode = spec.status ?? 200;
	stream.headers = spec.headers ?? {};
	stream.complete = true;
	return stream;
}

function fakeTransport(_t, handler) {
	const calls = [];
	return {
		calls,
		browserHeaders: true,
		async connect(request) {
			calls.push({
				...request,
				url: new URL(request.url),
				headers: { ...request.headers },
			});
			const result = await handler(request, calls.length - 1);
			if (result instanceof Error) throw result;
			return { response: reply(result), address: request.address };
		},
	};
}

test("httpcloak transport keeps admission, DNS and redirect checks in the core", async (t) => {
	const lookup = mockLookup(t);
	const transport = fakeTransport(t, (_request, index) =>
		index === 0
			? { status: 302, headers: { location: "/next" }, body: "" }
			: { body: "ok" },
	);
	const page = await safeFetch(`${origin}/start`, {
		allow: allowOrigins([origin]),
		transport,
		maxBytes: 2,
	});
	assert.equal(page.status, 200);
	assert.equal(page.body.toString(), "ok");
	assert.equal(page.address, publicIP);
	assert.equal(page.redirects.length, 1);
	assert.equal(transport.calls.length, 2);
	assert.equal(lookup.mock.callCount(), 2);
	for (const call of transport.calls) {
		assert.equal(call.address, publicIP);
		assert.equal(call.url.protocol, "https:");
		assert.equal(call.headers.Host, "example.test");
		assert.equal(call.headers["Accept-Encoding"], "identity");
		assert.equal(call.headers["User-Agent"], undefined);
	}
});

test("httpcloak redirect to another host still needs permission before DNS", async (t) => {
	const lookup = mockLookup(t);
	const transport = fakeTransport(t, () => ({
		status: 302,
		headers: { location: "https://other.test/" },
		body: "",
	}));
	await assert.rejects(
		safeFetch(`${origin}/start`, {
			allow: allowOrigins([origin]),
			transport,
		}),
		(error) => error.code === "DENIED_URL",
	);
	assert.equal(transport.calls.length, 1);
	assert.equal(lookup.mock.callCount(), 1);
});

test("plain HTTP origins stay on the direct transport", async (t) => {
	const lookup = mockLookup(t);
	const calls = [];
	t.mock.method(http.Agent.prototype, "createConnection", (options) => {
		calls.push(options);
		const socket = new Duplex({
			read() {},
			write(_chunk, _encoding, done) {
				done();
				this.push("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
				this.push(null);
			},
		});
		socket.connecting = false;
		return socket;
	});
	const transport = fakeTransport(t, () => {
		throw new Error("transport must not be used for HTTP");
	});
	const page = await safeFetch("http://example.test/", {
		allow: allowOrigins(["http://example.test"]),
		transport,
		maxBytes: 2,
	});
	assert.equal(page.body.toString(), "ok");
	assert.equal(transport.calls.length, 0);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].host, publicIP);
	assert.equal(lookup.mock.callCount(), 1);
});

test("approved address fallback only follows a dial failure", async (t) => {
	const lookup = mockLookup(t, () => [publicIP, publicIP2]);
	const first = fakeTransport(t, (_request, index) => {
		if (index === 0)
			return new FetchError("DIAL_FAILED", "Connection failed", "ECONNREFUSED");
		return { body: "ok" };
	});
	const page = await safeFetch(`${origin}/`, {
		allow: allowOrigins([origin]),
		transport: first,
		maxBytes: 2,
	});
	assert.equal(page.body.toString(), "ok");
	assert.equal(page.address, publicIP2);
	assert.deepEqual(
		first.calls.map((call) => call.address),
		[publicIP, publicIP2],
	);
	assert.equal(lookup.mock.callCount(), 1);

	const tls = fakeTransport(
		t,
		() => new FetchError("TLS", "TLS verification failed"),
	);
	await assert.rejects(
		safeFetch(`${origin}/`, {
			allow: allowOrigins([origin]),
			transport: tls,
		}),
		(error) => error.code === "TLS",
	);
	assert.equal(tls.calls.length, 1);
});

test("httpcloak responses still honor byte limits and explicit User-Agent", async (t) => {
	mockLookup(t);
	const limited = fakeTransport(t, () => ({ chunks: ["abc", "d"] }));
	await assert.rejects(
		safeFetch(`${origin}/`, {
			allow: allowOrigins([origin]),
			transport: limited,
			maxBytes: 3,
		}),
		(error) => error.code === "TOO_LARGE",
	);
	const custom = fakeTransport(t, () => ({ body: "ok" }));
	await safeFetch(`${origin}/`, {
		allow: allowOrigins([origin]),
		transport: custom,
		maxBytes: 2,
		userAgent: "custom-agent/1",
	});
	assert.equal(custom.calls[0].headers["User-Agent"], "custom-agent/1");
});

test("httpcloak options and configuration are validated", () => {
	assert.throws(() => httpcloakTransport({ preset: "" }), /preset/);
	assert.throws(() => httpcloakTransport({ httpVersion: "h4" }), /httpVersion/);
	assert.throws(() => httpcloakTransport({ tlsOnly: "yes" }), /tlsOnly/);
	assert.throws(
		() => httpcloakTransport({ proxy: "http://proxy.invalid" }),
		/Unknown httpcloak option/,
	);
	const base = { seeds: [`${origin}/`], origins: [origin] };
	assert.equal("httpcloak" in plan(base), false);
	assert.deepEqual(plan({ ...base, httpcloak: false }), plan(base));
	assert.deepEqual(plan({ ...base, httpcloak: true }).httpcloak, {
		preset: "chrome-latest",
		httpVersion: "auto",
		tlsOnly: false,
	});
	assert.deepEqual(
		plan({
			...base,
			httpcloak: { preset: "firefox-latest", httpVersion: "h2" },
		}).httpcloak,
		{ preset: "firefox-latest", httpVersion: "h2", tlsOnly: false },
	);
	for (const bad of [
		{ httpcloak: "yes" },
		{ httpcloak: { preset: "" } },
		{ httpcloak: { httpVersion: "h4" } },
		{ httpcloak: { tlsOnly: "yes" } },
		{ httpcloak: { proxy: "http://proxy.invalid" } },
	])
		assert.throws(() => plan({ ...base, ...bad }), /httpcloak|Invalid/);
});

test("real httpcloak transport maps a refused dial without leaking the target", async () => {
	const transport = httpcloakTransport({
		preset: "chrome-latest",
		httpVersion: "h1",
	});
	await assert.rejects(
		transport.connect({
			url: new URL("https://archive.example.org:1/"),
			address: "127.0.0.1",
			headers: {
				Host: "archive.example.org",
				"Accept-Encoding": "identity",
			},
			signal: new AbortController().signal,
			expires: performance.now() + 5000,
			dialTimeoutMs: 4000,
			timeoutMs: 5000,
		}),
		(error) => {
			assert.equal(error.code, "TRANSPORT");
			for (const value of ["archive.example.org", "127.0.0.1"])
				assert.ok(!error.message.includes(value));
			assert.ok(!JSON.stringify(error).includes("archive.example.org"));
			return true;
		},
	);
});

test("transport results must match the admitted address", async (t) => {
	mockLookup(t);
	const response = reply({ body: "unverified" });
	await assert.rejects(
		safeFetch(origin, {
			allow: allowOrigins([origin]),
			transport: {
				async connect() {
					return { response, address: publicIP2 };
				},
			},
		}),
		{ code: "PROTOCOL" },
	);
	assert.equal(response.destroyed, true);
});

test("a transport cannot change the recorded URL through its input", async (t) => {
	mockLookup(t);
	const transport = fakeTransport(t, ({ url }) => {
		url.pathname = "/other";
		return { body: "ok" };
	});
	const page = await safeFetch(`${origin}/original`, {
		allow: allowOrigins([origin]),
		transport,
	});
	assert.equal(page.url, `${origin}/original`);
});

test("an ambiguous proxy failure never replays an admitted GET", async (t) => {
	mockLookup(t, () => [publicIP, publicIP2]);
	const get = t.mock.method(http, "get", (_options, callback) => {
		const response = reply({
			status: 502,
			body: "Request failed: interrupted transfer",
		});
		queueMicrotask(() => callback(response));
		return response;
	});
	await assert.rejects(
		safeFetch(origin, {
			allow: allowOrigins([origin]),
			transport: httpcloakTransport(),
		}),
		{ code: "TRANSPORT" },
	);
	assert.equal(get.mock.callCount(), 1);
});

test("cancelling an outstanding proxy request releases admission without retry", async (t) => {
	mockLookup(t, () => [publicIP, publicIP2]);
	const controller = new AbortController();
	let released = 0;
	const get = t.mock.method(http, "get", ({ signal }) => {
		const request = new Duplex({
			read() {},
			write(_chunk, _encoding, done) {
				done();
			},
		});
		signal.addEventListener("abort", () => request.destroy(signal.reason), {
			once: true,
		});
		queueMicrotask(() => controller.abort());
		return request;
	});
	await assert.rejects(
		safeFetch(origin, {
			allow: allowOrigins([origin]),
			admit: () => ({
				release() {
					released++;
				},
			}),
			transport: httpcloakTransport(),
			signal: controller.signal,
		}),
		{ code: "ABORTED" },
	);
	assert.equal(get.mock.callCount(), 1);
	assert.equal(released, 1);
});

for (const [reason, headers] of [
	["declared length", { "content-length": "4096" }],
	["streamed bytes", {}],
]) {
	test(`a 502 rejected by ${reason} closes without waiting for another chunk`, async (t) => {
		mockLookup(t);
		const source = new Readable({ read() {} });
		source.statusCode = 502;
		source.headers = headers;
		source.push(Buffer.alloc(2048, 65));
		t.after(() => source.destroy());
		t.mock.method(http, "get", (_options, callback) => {
			queueMicrotask(() => callback(source));
			return source;
		});
		await assert.rejects(
			safeFetch(origin, {
				allow: allowOrigins([origin]),
				transport: httpcloakTransport(),
				maxBytes: 1,
				timeoutMs: 1500,
			}),
			{ code: "TOO_LARGE" },
		);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(source.closed, true);
	});
}

test("ordinary 502 bodies survive prefix inspection exactly once", async (t) => {
	mockLookup(t);
	let source;
	t.mock.method(http, "get", (_options, callback) => {
		queueMicrotask(() => callback(source));
		return source;
	});
	for (const size of [0, 1, 2047, 2048, 2049, 8192]) {
		const body = Buffer.from("abcd".repeat(2048)).subarray(0, size);
		source = new Readable({ read() {} });
		source.statusCode = 502;
		source.headers = {};
		source.complete = true;
		if (size) source.push(body);
		source.push(null);
		const page = await safeFetch(origin, {
			allow: allowOrigins([origin]),
			transport: httpcloakTransport(),
		});
		assert.equal(page.status, 502);
		assert.equal(page.wireBytes, size);
		assert.deepEqual(page.body, body);
	}
});
