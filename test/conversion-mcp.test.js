import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const origin = "https://archive.example.org";
const launcher = join(import.meta.dirname, "../extras/conversion/mcp.mjs");
const mock = join(import.meta.dirname, "fixtures/archive.js");

async function launch(t, version, dockerEnv = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "agent-fetch-conversion-mcp-"));
	writeFileSync(
		join(cwd, "operator.json"),
		JSON.stringify({
			version: 1,
			store: "store",
			origins: [origin],
			delayMs: 0,
			documentText: { version },
		}),
	);
	const child = spawn(
		process.execPath,
		["--import", mock, launcher, "--policy", "operator.json"],
		{ cwd, env: { ...process.env, ARCHIVE_PHASE: "", ...dockerEnv } },
	);
	const closed = once(child, "close");
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	child.stdin.on("error", (error) => {
		if (error.code !== "EPIPE") throw error;
	});
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await closed;
		rmSync(cwd, { recursive: true, force: true });
	});
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	let sequence = 0;
	function send(method, params, id) {
		child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
		);
	}
	async function request(method, params) {
		const id = ++sequence;
		send(method, params, id);
		const { value } = await lines.next();
		assert.ok(value, stderr);
		const response = JSON.parse(value);
		assert.equal(response.id, id);
		assert.ok(response.result, value);
		return response.result;
	}
	const initialized = await request("initialize", {
		protocolVersion: "2025-11-25",
	});
	assert.equal(initialized.protocolVersion, "2025-11-25");
	send("notifications/initialized", {});
	return {
		async call(name, args = {}) {
			const result = await request("tools/call", { name, arguments: args });
			return result.structuredContent;
		},
		requests() {
			return readFileSync(join(cwd, "requests.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).path);
		},
		async close() {
			child.stdin.end();
			assert.deepEqual(await closed, [0, null], stderr);
		},
	};
}

test("the MCP launcher preserves originals when the isolated converter is unavailable", {
	timeout: 12_000,
}, async (t) => {
	const client = await launch(t, `sha256:${"1".repeat(64)}`, {
		DOCKER_CONTEXT: "",
		DOCKER_HOST: "tcp://unavailable.example.invalid:2375",
	});
	const capabilities = await client.call("capabilities");
	assert.deepEqual(capabilities.formats, ["raw", "source_text"]);
	const original = await client.call("fetch", {
		url: `${origin}/catalog`,
		format: "document_text",
	});
	assert.equal(original.acquisition, "complete");
	assert.equal(original.integrity, "verified");
	assert.equal(original.representation, "unavailable");
	assert.equal(original.reason, "CONVERTER_UNAVAILABLE");
	const source = await client.call("read", {
		artifact: original.artifact,
		format: "source_text",
	});
	assert.match(source.text, /<a href="\/year\/2024">2024<\/a>/);
	assert.deepEqual(client.requests(), ["/robots.txt", "/catalog"]);
	await client.close();
});

test("the MCP launcher advertises and uses the approved local converter", {
	skip: process.env.AGENT_FETCH_DOCUMENT_TEST !== "1",
	timeout: 25_000,
}, async (t) => {
	const { documentConverter } = await import("../extras/conversion/index.js");
	const converter = await documentConverter();
	assert.ok(
		converter,
		"Build the local conversion image before enabling this test",
	);
	const client = await launch(t, converter.version);
	assert.ok(
		(await client.call("capabilities")).formats.includes("document_text"),
	);
	const result = await client.call("fetch", {
		url: `${origin}/catalog`,
		format: "document_text",
	});
	assert.equal(result.integrity, "verified");
	assert.equal(result.converterVersion, converter.version);
	assert.equal(result.representation, "complete");
	assert.match(result.text, /2024/);
	assert.deepEqual(client.requests(), ["/robots.txt", "/catalog"]);
	await client.close();
});
