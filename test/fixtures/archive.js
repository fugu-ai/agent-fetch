// Preloaded only in a CLI child process. Exercise Node's HTTP parser without sockets.
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs, { appendFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { basename } from "node:path";
import { Duplex } from "node:stream";

const archive = "archive.example.org";
const files = "files.example.org";
const interruptedPath = "/2020/report.pdf";
const phase = process.env.ARCHIVE_PHASE;
const revised = phase === "revision";
const html = (body) => ({ body, type: "text/html" });
const pdf = (name) => ({
	body: `%PDF-1.4\n${name}\n%%EOF\n`,
	type: "application/pdf",
});

function route(host, path) {
	if (host === files && path === "/robots.txt" && phase === "denied")
		return { body: "User-agent: *\nDisallow: /\n", type: "text/plain" };
	if (path === "/robots.txt")
		return { body: "User-agent: *\nDisallow: /blocked\n", type: "text/plain" };
	if (host === files) {
		if (path === "/form.pdf")
			return html('<form action="/login"><input type="password"></form>');
		if (path === "/supplement.pdf")
			return { ...pdf("Supplement"), etag: '"supplement-1"' };
		if (path === "/guide.pdf") return pdf("Guide");
		if (path === "/2023/report.pdf")
			return { ...pdf("Report 2023"), etag: '"redirect-target"' };
		if (path === "/calendar.pdf" || path === "/schedule.pdf")
			return pdf("Shared schedule");
		const match = /^\/(20\d\d)\/report\.pdf$/.exec(path);
		if (match) return pdf(`Report ${match[1]}`);
	}
	if (host === archive) {
		if (path === "/catalog" || path === "/older") {
			const first = path === "/catalog";
			if (!first && (revised || phase === "missing-page"))
				return { status: 503, body: "Unavailable", type: "text/plain" };
			const years = Array.from(
				{ length: 6 },
				(_, i) => (first ? 2024 : 2018) - i,
			);
			const links = years
				.map((year) => `<a href="/year/${year}">${year}</a>`)
				.join("");
			if (!first) return html(links);
			return html(`${links}
				<a href="/older">Earlier years</a>
				<a href="/table.csv">Data</a>
				<script type="application/ld+json">{"contentUrl":"/table.csv"}</script>
				<script type="application/json" id="__NEXT_DATA__">{"attachments":[{"url":"https://${files}/guide.pdf"}]}</script>
				${phase === "retired" ? "" : `<a href="https://${files}/calendar.pdf">Calendar</a>`}
				<a href="https://${files}/schedule.pdf">Schedule</a>
				${revised ? `<a href="https://${files}/form.pdf">Terms</a>` : ""}
			`);
		}
		const year = /^\/year\/(20\d\d)$/.exec(path)?.[1];
		if (year) {
			const href =
				year === "2023" ? "/alias.pdf" : `https://${files}/${year}/report.pdf`;
			const title = year === "2024" && revised ? "New title" : `Report ${year}`;
			return html(`<a href="${href}" title="${title}">${title}</a>`);
		}
		if (path === "/alias.pdf")
			return {
				status: 302,
				location: `https://${files}/2023/report.pdf`,
				body: "",
			};
		if (path === "/table.csv")
			return {
				body: `year,count\n2024,${revised ? 9 : 7}\n`,
				type: "text/csv",
			};
		if (path === "/feed" || path === "/next") {
			if (phase === "empty" || phase === "zero")
				return {
					type: "application/feed+json",
					body: phase === "zero" ? '{"items":[],"total":0}' : '{"items":[]}',
				};
			const attachments = [
				{ url: "/table.csv", mime_type: "text/csv" },
				{
					url: `https://${files}/supplement.pdf`,
					mime_type: "application/pdf",
				},
			];
			if (path === "/next") attachments.reverse();
			const next_url =
				path === "/feed" || phase === "cycle"
					? `https://${archive}/next`
					: undefined;
			return {
				type: "application/feed+json",
				body: JSON.stringify({
					items: [{ title: "Extras", attachments }],
					next_url,
				}),
			};
		}
	}
	throw new Error(`Unexpected request ${host}${path}`);
}

const ip = "93.184.216.34";
dns.lookup = async (host) => {
	assert.ok(host === archive || host === files, host);
	return [{ address: ip, family: 4 }];
};
net.Socket.prototype.connect = () => assert.fail("Unexpected network access");
https.Agent.prototype.createConnection = (options) => {
	assert.equal(options.host, ip);
	let request = "";
	return new Duplex({
		read() {},
		write(chunk, _encoding, done) {
			request += chunk.toString();
			done();
			if (!request.includes("\r\n\r\n")) return;
			const host = /^host: ([^\r]+)/im.exec(request)?.[1];
			const path = /^GET (\S+) HTTP\/1\.1/.exec(request)?.[1];
			assert.equal(host, options.servername);
			const response = route(host, path);
			const { location, type, etag } = response;
			const validator = /^if-none-match: ([^\r]+)/im.exec(request)?.[1];
			const unchanged = etag && validator === etag;
			const status = unchanged ? 304 : (response.status ?? 200);
			const body = unchanged ? "" : response.body;
			const bytes = Buffer.byteLength(body);
			appendFileSync(
				"requests.jsonl",
				`${JSON.stringify({ host, path, bytes, status, validator })}\n`,
			);
			const headers = [
				`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}`,
				`Content-Length: ${bytes}`,
				"Connection: close",
			];
			if (type) headers.push(`Content-Type: ${type}`);
			if (etag) headers.push(`ETag: ${etag}`);
			if (status === 503) headers.push("Retry-After: 1");
			if (location) headers.push(`Location: ${location}`);
			this.push(`${headers.join("\r\n")}\r\n\r\n`);
			if (
				(phase === "pause" && path === "/catalog") ||
				(["interrupt", "cancel"].includes(phase) && path === interruptedPath)
			) {
				this.push(body.slice(0, 8));
				setImmediate(() =>
					process.kill(
						process.pid,
						phase === "interrupt" ? "SIGKILL" : "SIGINT",
					),
				);
				return;
			}
			this.push(body);
			this.push(null);
		},
	});
};
if (phase === "reserved") {
	// The request is admitted and its reservation is durable before GET.
	const get = https.get;
	https.get = (options, ...args) => {
		if (options.servername === files && options.path === interruptedPath)
			process.kill(process.pid, "SIGKILL");
		return get(options, ...args);
	};
}
if (phase === "referenced") {
	// The CLI emits acquired progress only after committing the artifact reference.
	const write = process.stdout.write;
	process.stdout.write = function (chunk, ...args) {
		const progress = JSON.parse(chunk);
		if (
			progress.type === "acquired" &&
			progress.item.url === `https://${files}${interruptedPath}`
		)
			process.kill(process.pid, "SIGKILL");
		return write.call(this, chunk, ...args);
	};
}
if (phase === "published") {
	const publish = fs.linkSync;
	fs.linkSync = (from, to) => {
		publish(from, to);
		if (/^[a-f0-9]{64}$/.test(basename(to)))
			process.kill(process.pid, "SIGKILL");
	};
}
if (phase === "cursor") {
	// Kill the child after the feed transfer settles, before it can queue the next page.
	const read = fs.readFileSync;
	fs.readFileSync = (path, ...args) => {
		const data = read(path, ...args);
		if (String(path).endsWith(".part") && data.includes('"next_url"'))
			process.kill(process.pid, "SIGKILL");
		return data;
	};
}
syncBuiltinESMExports();
