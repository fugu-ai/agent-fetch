import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { allowOrigins, safeFetch } from "@fugu-ai/agent-fetch";
import { httpcloakTransport } from "@fugu-ai/agent-fetch/httpcloak";

const host = "archive.example.org";
const ip = "93.184.216.34";

function selfSigned(t, name) {
	const dir = mkdtempSync(join(tmpdir(), "agent-fetch-tls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	execFileSync(
		"openssl",
		[
			"req",
			"-new",
			"-x509",
			"-nodes",
			"-days",
			"1",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-subj",
			`/CN=${name}`,
			"-addext",
			`subjectAltName=DNS:${name}`,
			"-keyout",
			"key.pem",
			"-out",
			"cert.pem",
		],
		{ cwd: dir, stdio: "pipe" },
	);
	return {
		cert: readFileSync(join(dir, "cert.pem")),
		key: readFileSync(join(dir, "key.pem")),
	};
}

test("TLS authenticates the original hostname while dialing the approved IP", {
	skip: process.env.AGENT_FETCH_TLS_TEST !== "1",
}, async (t) => {
	const { cert, key } = selfSigned(t, host);
	const requests = [];
	const server = https.createServer({ key, cert }, (req, res) => {
		requests.push([req.socket.servername, req.headers.host]);
		res.end("ok");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => new Promise((resolve) => server.close(resolve)));

	t.mock.method(dns, "lookup", async () => [{ family: 4, address: ip }]);
	const create = https.Agent.prototype.createConnection;
	const names = [];
	let trustCertificate = true;
	t.mock.method(https.Agent.prototype, "createConnection", function (options) {
		assert.equal(options.host, ip);
		assert.equal(options.rejectUnauthorized, true);
		names.push(options.servername);
		// Replace the TCP route and trust store only. Node performs real TLS.
		return create.call(this, {
			...options,
			ca: trustCertificate ? cert : [],
			socket: connect(server.address().port, "127.0.0.1"),
		});
	});
	const origin = `https://${host}`;
	const wrong = "https://wrong.example.org";
	const allow = allowOrigins([origin, wrong]);
	const result = await safeFetch(origin, { allow });
	assert.equal(result.address, ip);
	assert.equal(result.body.toString(), "ok");
	await assert.rejects(safeFetch(wrong, { allow }), { code: "TLS" });
	trustCertificate = false;
	await assert.rejects(safeFetch(origin, { allow }), { code: "TLS" });
	assert.deepEqual(names, [host, "wrong.example.org", host]);
	assert.deepEqual(requests, [[host, host]]);
});

test("httpcloak transport verifies the origin certificate and redacts failures", {
	skip: process.env.AGENT_FETCH_TLS_TEST !== "1",
}, async (t) => {
	const { cert, key } = selfSigned(t, host);
	const server = https.createServer({ key, cert }, (_req, res) => {
		res.end("ok");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const port = server.address().port;
	const transport = httpcloakTransport({
		preset: "chrome-latest",
		httpVersion: "h1",
	});
	await assert.rejects(
		transport.connect({
			url: new URL(`https://${host}:${port}/`),
			address: "127.0.0.1",
			headers: { Host: `${host}:${port}`, "Accept-Encoding": "identity" },
			signal: new AbortController().signal,
			expires: performance.now() + 5000,
			dialTimeoutMs: 4000,
			timeoutMs: 5000,
		}),
		(error) => {
			assert.equal(error.code, "TLS");
			for (const value of [host, "127.0.0.1"])
				assert.ok(!error.message.includes(value));
			assert.ok(!JSON.stringify(error).includes(host));
			return true;
		},
	);
});
