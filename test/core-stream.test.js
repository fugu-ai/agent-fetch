import assert from "node:assert/strict";
import http from "node:http";
import { Duplex, Readable, Writable } from "node:stream";
import test from "node:test";
import { allowOrigins, streamFetch } from "@fugu-ai/agent-fetch";
import { limits, transfer } from "../dist/core/transfer.js";

test("the transfer cap holds even if the parsed body exceeds its length hint", async () => {
	const stream = Readable.from([Buffer.from("ab"), Buffer.from("c")]);
	const sink = new Writable({ write: (_data, _encoding, done) => done() });
	const progress = { bytes: 0, wireBytes: 0 };
	await assert.rejects(
		transfer(
			stream,
			{ status: 200, headers: { "content-length": "1" } },
			limits({ maxBytes: 2, maxWireBytes: 10 }),
			sink,
			progress,
			new AbortController().signal,
		),
		{ code: "TOO_LARGE" },
	);
	assert.deepEqual(progress, { bytes: 2, wireBytes: 3 });
});

test("500 MiB transfer stays bounded with a backpressured sink", async (t) => {
	const MiB = 1024 * 1024;
	const total = 500 * MiB;
	const chunkSize = 64 * 1024;
	const origin = "http://93.184.216.34";
	let sent = 0,
		received = 0,
		maxOutstanding = 0;
	const before = process.memoryUsage.rss();
	t.mock.method(
		http.Agent.prototype,
		"createConnection",
		() =>
			new Duplex({
				read() {
					if (!sent)
						this.push(`HTTP/1.1 200 OK\r\nContent-Length: ${total}\r\n\r\n`);
					if (sent === total) return this.push(null);
					sent += chunkSize;
					maxOutstanding = Math.max(maxOutstanding, sent - received);
					this.push(Buffer.alloc(chunkSize, 1));
				},
				write(_chunk, _encoding, done) {
					done();
				},
			}),
	);
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, done) {
			received += chunk.length;
			setImmediate(done);
		},
	});
	const result = await streamFetch(origin, sink, {
		allow: allowOrigins([origin]),
		maxBytes: total,
		timeoutMs: 30000,
	});
	const growth = process.resourceUsage().maxRSS * 1024 - before;
	t.diagnostic(
		`Peak RSS growth ${Math.round(growth / MiB)} MiB, peak in-flight payload ${maxOutstanding} bytes`,
	);
	assert.equal(result.bytes, total);
	assert.equal(result.wireBytes, total);
	assert.equal(received, total);
	assert.ok(maxOutstanding < 8 * MiB);
	assert.ok(growth < total / 2);
});
