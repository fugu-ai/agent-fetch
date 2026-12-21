import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { inspect, verify, verifyArchive } from "@fugu-ai/agent-fetch/collector";
import { agentRun } from "../dist/collector/acquisition.js";
import { operatorPolicy } from "../dist/collector/operator.js";
import { blobPath, Journal } from "../dist/collector/store.js";

const origin = "http://93.184.216.34";
const target = { kind: "fetch", url: `${origin}/record` };
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(t, response, settings) {
	const store = mkdtempSync(join(tmpdir(), "agent-fetch-retention-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	const requests = [];
	t.mock.method(http.Agent.prototype, "createConnection", () => {
		return new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				const request = chunk.toString();
				requests.push(request);
				const robots = request.startsWith("GET /robots.txt ");
				const result = robots ? { status: 404 } : response;
				const body = Buffer.from(result.body ?? "");
				const headers = result.type ? `Content-Type: ${result.type}\r\n` : "";
				done();
				this.push(
					`HTTP/1.1 ${result.status ?? 200} Test\r\n` +
						`Connection: close\r\nContent-Length: ${body.length}\r\n` +
						`ETag: "fixture"\r\n${headers}\r\n`,
				);
				this.push(body);
				this.push(null);
			},
		});
	});
	const operator = operatorPolicy({
		version: 1,
		store,
		origins: [origin],
		delayMs: 0,
		retainOriginals: false,
		output: { maxPreviewBytes: 5 },
		...settings,
	});
	return { operator, requests, store };
}

test("unretained fetch commits digest, status and bounded preview without keeping source bytes", async (t) => {
	const body = Buffer.from(`aaaa🌙${"private-body-fixture".repeat(700)}`);
	const contentType =
		'text/plain; charset=utf-8; name="private-header-fixture"';
	const { operator, requests, store } = fixture(
		t,
		{ body, type: contentType },
		{ expectedSha256: { [target.url]: hash(body) } },
	);
	let preview;
	let staging;
	let committed;
	const report = await agentRun(operator, target, undefined, (item, bytes) => {
		preview = { item, bytes };
		staging = readdirSync(join(store, "staging"));
		const reader = new Journal({ store, run: "preview-check" });
		try {
			committed = reader.load(reader.runs()[0]).items[0];
		} finally {
			reader.close();
		}
		throw new Error("Render fixture");
	});
	assert.deepEqual(preview.bytes, body.subarray(0, 8));
	assert.equal(preview.item.retained, false);
	assert.deepEqual(staging, []);
	assert.equal(committed.contentType, contentType);
	assert.equal(committed.retained, false);
	assert.equal(committed.hash, hash(body));
	assert.equal(report.coverage, "COMPLETE");
	assert.equal(report.items[0].status, 200);
	assert.equal(report.items[0].mediaType, "text/plain");
	assert.equal(report.items[0].bytes, body.length);
	assert.equal(report.items[0].hash, hash(body));
	assert.equal(report.items[0].retained, false);
	assert.equal(existsSync(join(store, "blobs")), false);
	assert.equal(requests.length, 2);

	const job = { store, run: report.run };
	const exported = readFileSync(
		join(store, "runs", report.run, "manifest.jsonl"),
		"utf8",
	);
	assert.doesNotMatch(exported, /private-(?:header|body)-fixture/i);
	assert.throws(() => verify(job), /verifyArchive/);
	const checked = verifyArchive(job);
	assert.equal(checked.checked, 0);
	assert.equal(checked.integrity, "UNCHECKED");
	assert.equal(checked.verifiedComplete, false);
	assert.deepEqual(checked.failed, []);
	assert.deepEqual(inspect(job).items, report.items);
	assert.deepEqual(
		(await agentRun(operator, { kind: "resume", run: report.run })).items,
		report.items,
	);
	assert.equal(requests.length, 2);

	// Even an existing blob of the identical bytes cannot make this acquisition retained.
	const path = blobPath(store, report.items[0].hash);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
	const reader = new Journal(job, "agent");
	try {
		const { commits } = reader.snapshot();
		assert.equal(reader.committed(commits[0]), undefined);
		assert.deepEqual(reader.startupReconciliation.unreferencedBlobs, [
			hash(body),
		]);
	} finally {
		reader.close();
	}
	assert.equal(verifyArchive(job).integrity, "UNCHECKED");
});

test("unretained repetitions send no validators and unmatched 304 is terminal", async (t) => {
	const response = {
		body: "record contents",
		type: "application/private-marker",
	};
	const { operator, requests } = fixture(t, response);
	const first = await agentRun(operator, target);
	assert.equal(first.items[0].mediaType, undefined);
	response.status = 304;
	response.body = "";
	const second = await agentRun(operator, target);
	assert.equal(second.items.length, 0);
	assert.equal(second.gaps[0].reason, "UNMATCHED_304");
	assert.equal(second.gaps[0].status, 304);
	assert.equal(requests.length, 4);
	assert.doesNotMatch(requests.join("\n"), /if-(?:none-match|modified-since)/i);
});

test("digest pin failures keep the status and withhold unretained previews", async (t) => {
	const { operator, requests, store } = fixture(
		t,
		{ body: "different contents", type: "text/plain" },
		{ expectedSha256: { [target.url]: "0".repeat(64) } },
	);
	let previews = 0;
	const report = await agentRun(operator, target, undefined, () => previews++);
	assert.equal(previews, 0);
	assert.equal(requests.length, 2);
	assert.equal(report.items.length, 0);
	assert.deepEqual(report.gaps, [
		{ url: target.url, reason: "DIGEST_MISMATCH", status: 200 },
	]);
	assert.equal(existsSync(join(store, "blobs")), false);
	assert.deepEqual(readdirSync(join(store, "staging")), []);
});
