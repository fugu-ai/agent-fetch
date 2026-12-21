import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { agentRun } from "../dist/collector/acquisition.js";
import { operatorPolicy } from "../dist/collector/operator.js";
import { agentSession } from "../dist/collector/session.js";
import { blobPath } from "../dist/collector/store.js";

const origin = "http://93.184.216.34";
const maxBytes = 2048;

function fixture(t, body, mediaType, documentText, options = {}) {
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-representations-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const requests = t.mock.method(
		http.Agent.prototype,
		"createConnection",
		() => {
			return new Duplex({
				read() {},
				write(chunk, _encoding, done) {
					const robots = chunk.toString().split(" ")[1] === "/robots.txt";
					const bytes = robots ? Buffer.alloc(0) : Buffer.from(body);
					const contentType = mediaType ? `Content-Type: ${mediaType}\r\n` : "";
					done();
					this.push(
						`HTTP/1.1 ${robots ? 404 : 200} OK\r\nConnection: close\r\n${contentType}Content-Length: ${bytes.length}\r\n\r\n`,
					);
					this.push(bytes);
					this.push(null);
				},
			});
		},
	);
	const operator = operatorPolicy({
		version: 1,
		store,
		origins: [origin],
		delayMs: 0,
		output: { maxBytes },
		...(documentText && { documentText }),
		...options,
	});
	async function acquire(session, name = "original") {
		const { run } = await agentRun(operator, {
			kind: "fetch",
			url: `${origin}/${name}`,
		});
		const item = session.inspect(run).items[0];
		assert.ok(item?.artifact);
		return item;
	}
	return { store, operator, acquire, requests };
}

function envelopeBytes(data) {
	return Buffer.byteLength(
		JSON.stringify({
			jsonrpc: "2.0",
			id: 3,
			result: {
				structuredContent: data,
				isError: "error" in data,
				content: [{ type: "text", text: JSON.stringify(data) }],
			},
		}),
	);
}

test("source text preserves Unicode scalars and escaping under the MCP output cap", async (t) => {
	const source = ["a".repeat(65535), "🙂", '"\\\r\n\t'.repeat(170)].join("");
	const { operator, acquire } = fixture(t, source, "text/plain; charset=utf-8");
	const session = agentSession(operator);
	const { artifact } = await acquire(session);
	let cursor;
	let text = "";
	do {
		const page = await session.read(artifact, {
			format: "source_text",
			...(cursor && { cursor }),
		});
		assert.equal(page.acquisition, "complete");
		assert.equal(page.retention, "retained");
		assert.equal(page.integrity, "verified");
		assert.equal(
			page.representation,
			page.nextCursor ? "truncated" : "complete",
		);
		assert.ok(page.text.length > 0);
		assert.ok(Buffer.from(page.text).toString() === page.text);
		assert.ok(envelopeBytes(page) <= maxBytes);
		text += page.text;
		cursor = page.nextCursor;
	} while (cursor);
	assert.equal(text, source);
});

test("representation positions and cursors are scoped to format, artifact and session", async (t) => {
	const { operator, acquire } = fixture(t, "🙂rest", "text/plain");
	const session = agentSession(operator);
	const { artifact } = await acquire(session);
	const otherItem = await acquire(session, "other");
	const otherSession = agentSession(operator);
	const read = (options) => session.read(artifact, options);

	assert.equal(
		(await read({ format: "source_text", limit: 3 })).error,
		"LIMIT_TOO_SMALL",
	);
	const page = await read({ format: "source_text", limit: 4 });
	assert.equal(page.text, "🙂");
	assert.ok(page.nextCursor);
	assert.equal(
		(await read({ format: "source_text", cursor: page.nextCursor })).text,
		"rest",
	);
	assert.equal(
		(await read({ format: "raw", cursor: page.nextCursor })).error,
		"INVALID_ARGUMENTS",
	);
	assert.equal(
		(await read({ format: "source_text", start: 0 })).error,
		"INVALID_ARGUMENTS",
	);
	assert.equal(
		(await read({ format: "source_text", limit: 0 })).error,
		"INVALID_ARGUMENTS",
	);
	assert.equal(
		(await read({ format: "document_text", cursor: page.nextCursor })).error,
		"INVALID_CURSOR",
	);
	assert.equal(
		(
			await session.read(otherItem.artifact, {
				format: "source_text",
				cursor: page.nextCursor,
			})
		).error,
		"INVALID_CURSOR",
	);
	assert.equal(
		(await otherSession.read(artifact, { format: "source_text" })).error,
		"INVALID_HANDLE",
	);

	const raw = await read({ format: "raw", limit: 3 });
	assert.equal(raw.nextStart, 3);
	const tail = await read({ format: "raw", start: raw.nextStart });
	assert.equal(tail.nextStart, null);
	assert.equal(
		Buffer.concat([
			Buffer.from(raw.base64, "base64"),
			Buffer.from(tail.base64, "base64"),
		]).toString(),
		"🙂rest",
	);
});

test("invalid source encoding and corrupt retained originals withhold content without fetching", async (t) => {
	const bytes = Buffer.from([0x61, 0xc3, 0x28]);
	const { operator, acquire, store, requests } = fixture(
		t,
		bytes,
		"text/plain; charset=utf-8",
	);
	const session = agentSession(operator);
	const item = await acquire(session);
	const count = requests.mock.callCount();
	const read = (format) => session.read(item.artifact, { format });
	const invalid = await read("source_text");
	assert.equal(invalid.acquisition, "complete");
	assert.equal(invalid.integrity, "verified");
	assert.equal(invalid.representation, "unavailable");
	assert.equal(invalid.text, undefined);

	writeFileSync(blobPath(store, item.hash), Buffer.alloc(item.bytes));
	for (const format of ["raw", "source_text", "document_text"]) {
		const damaged = await read(format);
		assert.equal(damaged.acquisition, "complete");
		assert.equal(damaged.retention, "retained");
		assert.equal(damaged.integrity, "failed");
		assert.equal(damaged.representation, "unavailable");
		assert.equal(damaged.text, undefined);
		assert.equal(damaged.base64, undefined);
	}
	assert.equal(requests.mock.callCount(), count);
});

test("document conversion is optional, bounded, redacted and reused for continuation", async (t) => {
	const { operator, acquire, requests } = fixture(
		t,
		"%PDF-1.7\nbody\n",
		"application/pdf",
		{
			version: "test",
			timeoutMs: 20,
			maxInputBytes: 1024,
			maxOutputBytes: 1024,
		},
	);
	const absent = agentSession(operator);
	const { artifact } = await acquire(absent);
	const count = requests.mock.callCount();
	const unavailable = await absent.read(artifact, {
		format: "document_text",
	});
	assert.equal(unavailable.acquisition, "complete");
	assert.equal(unavailable.integrity, "verified");
	assert.equal(unavailable.representation, "unavailable");

	const convert = t.mock.fn(async () => ({
		status: "converted",
		format: "text",
		text: "🙂rest",
	}));
	const available = agentSession(operator, { version: "test", convert });
	const handle = available.inspect(absent.capabilities().latest.run).items[0]
		.artifact;
	const page = await available.read(handle, {
		format: "document_text",
		limit: 4,
	});
	assert.equal(page.converterVersion, "test");
	assert.equal(page.text, "🙂");
	assert.ok(page.nextCursor);
	const tail = await available.read(handle, {
		format: "document_text",
		cursor: page.nextCursor,
	});
	assert.equal(tail.text, "rest");
	assert.equal(convert.mock.callCount(), 1);

	const failing = agentSession(operator, {
		version: "test",
		convert: async () => {
			throw new Error("https://example.invalid/secret");
		},
	});
	const failingHandle = failing.inspect(absent.capabilities().latest.run)
		.items[0].artifact;
	const rejected = await failing.read(failingHandle, {
		format: "document_text",
	});
	assert.equal(rejected.representation, "unavailable");
	assert.doesNotMatch(JSON.stringify(rejected), /example\.invalid|secret/);

	let release;
	const slow = agentSession(operator, {
		version: "test",
		convert: () =>
			new Promise((resolve) => {
				release = resolve;
			}),
	});
	const slowHandle = slow.inspect(absent.capabilities().latest.run).items[0]
		.artifact;
	const watchdog = setTimeout(
		() => release?.({ status: "converted", format: "text", text: "late" }),
		1000,
	);
	try {
		const timeout = await slow.read(slowHandle, {
			format: "document_text",
		});
		assert.equal(timeout.representation, "unavailable");
		assert.equal(timeout.acquisition, "complete");
		assert.equal(timeout.integrity, "verified");
		assert.equal(timeout.text, undefined);
	} finally {
		clearTimeout(watchdog);
		release?.({ status: "converted", format: "text", text: "late" });
	}
	assert.equal(requests.mock.callCount(), count);
});

test("non-retained previews preserve evidence without any artifact or continuation", async (t) => {
	const { operator, requests } = fixture(
		t,
		"test🙂more text",
		"text/plain",
		undefined,
		{ retainOriginals: false, output: { maxPreviewBytes: 6 } },
	);
	const session = agentSession(operator);
	const result = await session.fetch(`${origin}/preview`, "source_text");
	assert.equal(result.text, "test");
	assert.equal(result.nextCursor, null);
	assert.equal(result.status, 200);
	assert.equal(result.mediaType, "text/plain");
	assert.equal(result.retention, "not_retained");
	assert.equal(result.integrity, "unchecked");
	assert.equal(result.representation, "truncated");
	assert.equal(result.reason, "PREVIEW_LIMIT");
	assert.ok(!result.artifact);
	assert.ok(!session.inspect(result.run).items[0].artifact);
	assert.equal(session.verify(result.run).verifiedComplete, false);
	assert.equal(requests.mock.callCount(), 2);
});

test("a retained preview continues locally, with opt-in URLs stripped of queries", async (t) => {
	const { operator, requests } = fixture(
		t,
		"abc🙂more",
		"text/plain; charset=UTF-8",
		undefined,
		{ disclosure: { urls: true }, output: { maxPreviewBytes: 3 } },
	);
	const session = agentSession(operator);
	const result = await session.fetch(
		`${origin}/preview?auth=secret#fragment`,
		"source_text",
	);
	assert.equal(result.text, "abc");
	assert.equal(result.url, `${origin}/preview`);
	assert.equal(result.finalUrl, result.url);
	assert.equal(JSON.stringify(result).includes("secret"), false);
	const tail = await session.read(result.artifact, {
		format: "source_text",
		cursor: result.nextCursor,
	});
	assert.equal(tail.text, "🙂more");
	assert.equal(tail.nextCursor, null);
	assert.equal(requests.mock.callCount(), 2);
});

test("a strict legacy text decoder retains markup", async (t) => {
	const { operator } = fixture(
		t,
		Buffer.from("<p>caf\xe9</p>", "latin1"),
		"text/html; charset=windows-1252",
	);
	assert.equal(
		(await agentSession(operator).fetch(origin, "source_text")).text,
		"<p>café</p>",
	);
});

test("classified HTML without a content type supports source and document views", async (t) => {
	const html = "<html><body><p>Example</p></body></html>";
	const { operator, requests } = fixture(t, html, undefined, {
		version: "test",
	});
	const convert = t.mock.fn(async () => ({
		status: "converted",
		format: "markdown",
		text: "Example",
	}));
	const session = agentSession(operator, { version: "test", convert });
	const source = await session.fetch(origin, "source_text");
	assert.equal(source.mediaType, "text/html");
	assert.equal(source.text, html);
	const converted = await session.read(source.artifact, {
		format: "document_text",
	});
	assert.equal(converted.text, "Example");
	assert.equal(convert.mock.calls[0].arguments[0].toString(), html);
	assert.equal(convert.mock.calls[0].arguments[1].format, "html");
	assert.equal(requests.mock.callCount(), 2);
});

for (const [encoding, hex] of [
	["UTF-32LE", "fffe000041000000"],
	["UTF-32BE", "0000feff00000041"],
])
	test(`source text rejects unsupported ${encoding} BOMs`, async (t) => {
		const body = Buffer.from(hex, "hex");
		const { operator } = fixture(t, body, "text/plain");
		const session = agentSession(operator);
		const result = await session.fetch(origin, "source_text");
		assert.equal(result.representation, "unavailable");
		assert.equal(result.reason, "INVALID_ENCODING");
		assert.equal(result.integrity, "verified");
		const raw = await session.read(result.artifact, { format: "raw" });
		assert.deepEqual(Buffer.from(raw.base64, "base64"), body);
	});

test("a preview limit smaller than a Unicode scalar preserves verification evidence", async (t) => {
	const body = "🙂 example";
	const { operator, requests } = fixture(t, body, "text/plain", undefined, {
		output: { maxPreviewBytes: 1 },
	});
	const session = agentSession(operator);
	const result = await session.fetch(origin, "source_text");
	assert.equal(result.acquisition, "complete");
	assert.equal(result.integrity, "verified");
	assert.equal(result.representation, "unavailable");
	assert.equal(result.format, "source_text");
	assert.equal(result.reason, "LIMIT_TOO_SMALL");
	assert.equal(result.text, undefined);
	assert.equal(
		(await session.read(result.artifact, { format: "source_text" })).text,
		body,
	);
	assert.equal(requests.mock.callCount(), 2);
});

test("a fetched page can exceed the file ceiling and replay under the page ceiling", async (t) => {
	const body = "<html><body>Page</body></html>";
	const { operator } = fixture(t, body, "text/html", undefined, {
		maxPageBytes: Buffer.byteLength(body),
		maxFileBytes: 8,
	});
	const result = await agentSession(operator).fetch(origin, "source_text");
	assert.equal(result.text, body);
	const reopened = agentSession(operator);
	const inspection = reopened.inspect(result.run);
	assert.equal(inspection.items[0].bytes, Buffer.byteLength(body));
	assert.equal(reopened.verify(result.run).verifiedComplete, true);
});

test("the smallest policy budget still permits inspection, text and raw pagination", async (t) => {
	const { operator } = fixture(t, "x".repeat(1024), "text/plain", undefined, {
		output: { maxBytes: 2048 },
	});
	const session = agentSession(operator);
	const result = await session.fetch(origin, "source_text");
	assert.ok(result.text, JSON.stringify(result));
	assert.ok(result.nextCursor);
	const inspected = session.inspect(result.run);
	assert.ok(inspected.items?.length, JSON.stringify(inspected));
	const raw = await session.read(result.artifact, { format: "raw" });
	assert.ok(raw.base64, JSON.stringify(raw));
	for (const value of [result, raw, inspected, session.capabilities()])
		assert.ok(envelopeBytes(value) <= 2048);
});

test("a real local isolated PDF converter yields a verified text page", {
	skip: process.env.AGENT_FETCH_DOCUMENT_TEST !== "1",
}, async (t) => {
	const { documentConverter } = await import("../extras/conversion/index.js");
	const { probePdf, probeText } = await import(
		"../extras/conversion/probe.mjs"
	);
	const adapter = await documentConverter();
	assert.ok(adapter);
	const { operator } = fixture(t, probePdf(), "application/pdf", {
		version: adapter.version,
	});
	const session = agentSession(operator, adapter);
	assert.ok(session.capabilities().formats.includes("document_text"));
	const result = await session.fetch(`${origin}/report.pdf`, "document_text");
	assert.equal(result.integrity, "verified");
	assert.equal(result.text, probeText);
	assert.equal(result.converterVersion, adapter.version);
});

test("invalid encoding and missing originals carry separate evidence without another request", async (t) => {
	const { operator, store, requests } = fixture(
		t,
		"hello",
		"text/plain; charset=unsupported-label",
	);
	const session = agentSession(operator);
	const page = await session.fetch(origin, "source_text");
	assert.equal(page.representation, "unavailable");
	assert.equal(page.reason, "INVALID_ENCODING");
	assert.equal(page.integrity, "verified");
	rmSync(blobPath(store, page.hash));
	const missing = await session.read(page.artifact, { format: "raw" });
	assert.equal(missing.reason, "ORIGINAL_UNAVAILABLE");
	assert.equal(missing.retention, "retained");
	assert.equal(missing.acquisition, "complete");
	assert.equal(missing.integrity, "failed");
	assert.equal(missing.artifact, undefined);
	assert.equal(requests.mock.callCount(), 2);
});

test("a mismatched converter stays disabled and output beyond the configured limit is withheld", async (t) => {
	const { operator } = fixture(t, "%PDF-1.7\n", "application/pdf", {
		version: "expected",
		maxOutputBytes: 3,
	});
	const convert = t.mock.fn(async () => ({
		status: "converted",
		format: "text",
		text: "🙂",
	}));
	const wrong = agentSession(operator, { version: "wrong", convert });
	assert.equal(wrong.capabilities().formats.includes("document_text"), false);
	const page = await wrong.fetch(origin, "document_text");
	assert.equal(page.reason, "CONVERTER_UNAVAILABLE");
	assert.equal(convert.mock.callCount(), 0);
	const current = agentSession(operator, { version: "expected", convert });
	const item = current.inspect(page.run).items[0];
	const result = await current.read(item.artifact, { format: "document_text" });
	assert.equal(result.reason, "OUTPUT_LIMIT");
	assert.equal(result.text, undefined);
	assert.equal(result.integrity, "verified");
});

test("an overlong opt-in URL cannot block inspection of the original", async (t) => {
	const { operator } = fixture(t, "hello", "text/plain", undefined, {
		disclosure: { urls: true },
		output: { maxBytes: 2048 },
	});
	const session = agentSession(operator);
	const result = await session.fetch(`${origin}/${"x".repeat(1500)}`);
	const inspection = session.inspect(result.run);
	assert.ok(inspection.items[0].artifact);
	assert.equal(inspection.items[0].url, undefined);
	assert.ok(envelopeBytes(inspection) <= 2048);
});
