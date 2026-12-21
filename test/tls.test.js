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

const host = "archive.example.org";
const ip = "93.184.216.34";

test("TLS authenticates the original hostname while dialing the approved IP", {
	skip: process.env.AGENT_FETCH_TLS_TEST !== "1",
}, async (t) => {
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
			`/CN=${host}`,
			"-addext",
			`subjectAltName=DNS:${host}`,
			"-keyout",
			"key.pem",
			"-out",
			"cert.pem",
		],
		{ cwd: dir, stdio: "pipe" },
	);
	const cert = readFileSync(join(dir, "cert.pem"));
	const key = readFileSync(join(dir, "key.pem"));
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
