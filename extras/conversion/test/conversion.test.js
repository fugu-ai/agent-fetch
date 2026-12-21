import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { convert } from "../index.js";

const html = Buffer.from("<h1>Hello</h1><p>Clean <strong>page</strong>.</p>");
const pdf = makePdf();
const useDocker = process.env.AGENT_FETCH_CONVERSION_DOCKER_TEST === "1";
const worker = fileURLToPath(new URL("../convert.mjs", import.meta.url));

function makePdf() {
	const content = "BT /F1 12 Tf 36 100 Td (Hello from PDF) Tj ET\n";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${content.length} >>\nstream\n${content}endstream`,
	];
	let source = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = source.length;
		source += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xrefOffset = source.length;
	source += "xref\n0 6\n0000000000 65535 f \n";
	for (const offset of offsets)
		source += `${String(offset).padStart(10, "0")} 00000 n \n`;
	return Buffer.from(
		source +
			`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
	);
}

test("rejects invalid options and oversized input before Docker", async () => {
	const options = { format: "html", maxInputBytes: 2 };
	assert.deepEqual(await convert(html, options), {
		status: "failed",
		reason: "input-limit",
	});
	await assert.rejects(
		convert(html, { ...options, timeoutMs: Infinity }),
		RangeError,
	);
	await assert.rejects(
		convert(html, { ...options, image: "--privileged" }),
		TypeError,
	);
	await assert.rejects(
		convert(html, { ...options, adapter: "/app/plugins/../convert.mjs" }),
		TypeError,
	);
	await assert.rejects(convert(html, { ...options, format: "xml" }), TypeError);
});

test("built-in adapters convert synthetic HTML and PDF in a separate process", () => {
	for (const [format, input, expected] of [
		["html", html, /# Hello\s+Clean \*\*page\*\*\./],
		["pdf", pdf, /Hello from PDF/],
	]) {
		const result = spawnSync(
			process.execPath,
			[worker, "4096", "4096", format, ""],
			{
				input,
				encoding: "utf8",
				timeout: 5000,
				maxBuffer: 8192,
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, expected);
	}
});

function conversionInEnv(env) {
	const moduleUrl = new URL("../index.js", import.meta.url);
	const result = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { convert } from ${JSON.stringify(moduleUrl.href)};
     console.log(JSON.stringify(await convert(Buffer.from('synthetic'), { format: 'html' })))`,
		],
		{ env: { ...process.env, ...env }, encoding: "utf8", timeout: 8000 },
	);
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}

test("rejects a remote Docker host before sending any input", () => {
	assert.deepEqual(
		conversionInEnv({
			DOCKER_CONTEXT: "",
			DOCKER_HOST: "ssh://remote.invalid",
		}),
		{
			status: "failed",
			reason: "unavailable",
		},
	);
});

test("rejects a remote Docker context even when DOCKER_HOST is local", {
	skip: !useDocker,
}, (t) => {
	const config = mkdtempSync(join(tmpdir(), "agent-fetch-conversion-test-"));
	t.after(() => rmSync(config, { recursive: true, force: true }));
	const env = { DOCKER_CONFIG: config, DOCKER_HOST: "", DOCKER_CONTEXT: "" };
	const created = spawnSync(
		"docker",
		[
			"context",
			"create",
			"--docker",
			"host=ssh://remote.invalid",
			"remote-test",
		],
		{ env: { ...process.env, ...env }, encoding: "utf8", timeout: 5000 },
	);
	assert.equal(created.status, 0, created.stderr);
	assert.deepEqual(
		conversionInEnv({
			...env,
			DOCKER_HOST: "unix:///var/run/docker.sock",
			DOCKER_CONTEXT: "remote-test",
		}),
		{ status: "failed", reason: "unavailable" },
	);
});

test("Docker runs both adapters and reports failures separately from the retained input", {
	skip: !useDocker,
}, async () => {
	const fromHtml = { format: "html" };
	const fromPdf = { format: "pdf" };
	const original = Buffer.from(pdf);
	assert.match((await convert(html, fromHtml)).text ?? "", /# Hello/);
	assert.deepEqual(await convert(pdf, fromPdf), {
		status: "converted",
		format: "text",
		text: "Hello from PDF",
	});
	assert.deepEqual(await convert(Buffer.from("invalid PDF"), fromPdf), {
		status: "failed",
		reason: "converter-error",
	});
	assert.deepEqual(await convert(html, { ...fromHtml, maxOutputBytes: 1 }), {
		status: "failed",
		reason: "output-limit",
	});
	assert.deepEqual(
		await convert(html, {
			...fromHtml,
			image: `agent-fetch-missing:${randomUUID()}`,
		}),
		{ status: "failed", reason: "unavailable" },
	);
	assert.deepEqual(pdf, original);
});

test("Docker bounds a custom converter and refuses to run without enforced memory", {
	skip: !useDocker,
}, async (t) => {
	const image = `agent-fetch-conversion-test:${randomUUID()}`;
	const cwd = fileURLToPath(new URL(".", import.meta.url));
	const build = spawnSync("docker", ["build", "--tag", image, "-f", "-", cwd], {
		input:
			"FROM agent-fetch-conversion:local\nCOPY adapter.mjs /app/plugins/adapter.mjs\n",
		encoding: "utf8",
		timeout: 20000,
	});
	assert.equal(build.status, 0, build.stderr);
	t.after(() => spawnSync("docker", ["image", "rm", image], { timeout: 5000 }));
	const options = {
		format: "html",
		image,
		adapter: "/app/plugins/adapter.mjs",
	};
	assert.deepEqual(await convert(Buffer.from("hello"), options), {
		status: "converted",
		format: "markdown",
		text: "HELLO",
	});
	assert.deepEqual(
		await convert(Buffer.from("wait"), { ...options, timeoutMs: 1500 }),
		{
			status: "failed",
			reason: "timeout",
		},
	);
	assert.deepEqual(
		await convert(Buffer.from("allocate"), {
			...options,
			memoryBytes: 128 * 1024 * 1024,
		}),
		{
			status: "failed",
			reason: "resource-limit",
		},
	);
	assert.deepEqual(
		await convert(Buffer.from("write"), { ...options, maxOutputBytes: 1024 }),
		{
			status: "failed",
			reason: "output-limit",
		},
	);
	const unbounded = spawnSync(
		"docker",
		[
			"run",
			"--rm",
			"--pull=never",
			"--interactive",
			"--network=none",
			"agent-fetch-conversion:local",
			"node",
			"/app/watchdog.mjs",
			"268435456",
			"5000",
			"4096",
			"4096",
			"html",
			"",
		],
		{ input: html, encoding: "utf8", timeout: 8000 },
	);
	assert.equal(unbounded.status, 78, unbounded.stderr);
	assert.equal(unbounded.stdout, "");
});

test("Docker startup and delayed completion share one absolute deadline", async (t) => {
	const { default: processes } = await import("node:child_process");
	const { syncBuiltinESMExports } = await import("node:module");
	const { EventEmitter } = await import("node:events");
	const { PassThrough } = await import("node:stream");
	const previous = process.env.DOCKER_HOST;
	const context = process.env.DOCKER_CONTEXT;
	process.env.DOCKER_HOST = "unix:///synthetic.sock";
	delete process.env.DOCKER_CONTEXT;
	let now = 0;
	let startup = 0;
	t.mock.method(performance, "now", () => now);
	const mock = t.mock.method(processes, "spawn", () => {
		const child = Object.assign(new EventEmitter(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
			kill() {},
		});
		now += startup;
		queueMicrotask(() => {
			now += 200;
			child.emit("close", 0);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
		if (previous === undefined) delete process.env.DOCKER_HOST;
		else process.env.DOCKER_HOST = previous;
		if (context !== undefined) process.env.DOCKER_CONTEXT = context;
	});
	for (startup of [0, 200]) {
		const result = await convert(html, { format: "html", timeoutMs: 100 });
		assert.deepEqual(result, { status: "failed", reason: "timeout" });
	}
});
