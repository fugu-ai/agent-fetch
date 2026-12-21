// Preload in the stdio process and its acquisition worker. No sockets leave the test.
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { appendFileSync, existsSync } from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename } from "node:path";
import { Duplex } from "node:stream";
import timers from "node:timers/promises";
import { Journal, Stage } from "../../dist/collector/store.js";

const phase = process.env.AGENT_MCP_FIXTURE;
const ip = "93.184.216.34";
function trace(event) {
	appendFileSync("wire.jsonl", `${JSON.stringify(event)}\n`);
}

dns.lookup = async (host) => {
	assert.ok(["archive.example.org", "files.example.org"].includes(host), host);
	if (phase === "hold-dns" && host === "archive.example.org") {
		trace({ event: "lookup-held" });
		while (!existsSync("release-dns.csv")) await timers.setTimeout(10);
		trace({ event: "lookup-released" });
	}
	return [{ address: ip, family: 4 }];
};
net.Socket.prototype.connect = () => assert.fail("Unexpected network access");
https.Agent.prototype.createConnection = (options) => {
	assert.equal(options.host, ip);
	let request = "",
		release;
	return new Duplex({
		read() {},
		destroy(error, callback) {
			clearInterval(release);
			callback(error);
		},
		write(chunk, _encoding, done) {
			request += chunk.toString();
			done();
			if (!request.includes("\r\n\r\n")) return;
			const path = /^GET (\S+) HTTP\/1\.1/.exec(request)?.[1];
			if (phase === "rules-redirect" && path === "/robots.txt") {
				trace({ event: "request", host: options.servername, path, bytes: 0 });
				this.push(
					"HTTP/1.1 302 Found\r\nLocation: /media/rules.txt\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
				);
				this.push(null);
				return;
			}
			const robots = path === "/robots.txt" || path === "/media/rules.txt";
			assert.ok(robots || /^\/[a-z]+\.csv$/.test(path), path);
			const body =
				path === "/media/rules.txt"
					? "User-agent: *\nDisallow: /blocked.csv\n"
					: robots
						? "User-agent: *\nDisallow:\n"
						: `name,count\n${path},7\n`;
			const type = robots ? "text/plain" : "text/csv";
			const bytes = Buffer.byteLength(body);
			this.push(
				`HTTP/1.1 200 OK\r\nContent-Length: ${bytes}\r\nContent-Type: ${type}\r\nConnection: close\r\n\r\n`,
			);
			trace({ event: "request", host: options.servername, path, bytes });
			if (phase === "hold" && ["/held.csv", "/next.csv"].includes(path)) {
				this.push(body.slice(0, 8));
				release = setInterval(() => {
					if (!existsSync(`release-${basename(path)}`)) return;
					clearInterval(release);
					this.push(body.slice(8));
					this.push(null);
				}, 10);
				return;
			}
			this.push(body);
			this.push(null);
		},
	});
};

if (phase === "pacing") {
	const wait = timers.setTimeout;
	timers.setTimeout = (ms, ...args) => {
		if (ms > 10_000) trace({ event: "pacing" });
		return wait(ms, ...args);
	};
}

// Freeze the exact transition. The parent kills the process after seeing
// the marker, so dispatch cannot race asynchronous delivery of SIGKILL.
function hold(name) {
	trace({ event: name });
	const gate = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + 10000;
	while (!existsSync(`release-${name}.csv`)) {
		assert.ok(Date.now() < deadline, "Fixture gate was not released");
		Atomics.wait(gate, 0, 0, 10);
	}
}

const crashes = {
	reservation: "request",
	settlement: "response",
	commit: "acquired",
};
if (Object.hasOwn(crashes, phase)) {
	const append = Journal.prototype.append;
	Journal.prototype.append = function (entry, ...args) {
		append.call(this, entry, ...args);
		if (
			entry.event.type === crashes[phase] &&
			entry.event.url.endsWith("/crash.csv")
		)
			hold("crash");
	};
}
if (phase === "commit-hold") {
	const append = Journal.prototype.append;
	Journal.prototype.append = function (entry, ...args) {
		append.call(this, entry, ...args);
		if (entry.event.type !== "acquired") return;
		hold("commit");
	};
}
if (phase === "publication") {
	const publish = Stage.prototype.publish;
	Stage.prototype.publish = function (...args) {
		const item = publish.apply(this, args);
		if (item) hold("crash");
		return item;
	};
}
syncBuiltinESMExports();

if (phase === "replay-hold") {
	const snapshot = Journal.prototype.snapshot;
	Journal.prototype.snapshot = function (...args) {
		trace({ event: "replaying" });
		hold("replay");
		trace({ event: "resumed" });
		return snapshot.apply(this, args);
	};
}
