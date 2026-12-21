import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { STATUS_CODES } from "node:http";
import https from "node:https";
import net from "node:net";
import { Duplex } from "node:stream";

export const origin = "https://coverage.example.org";
const host = new URL(origin).host;
const doc = (name) => `/originals/${name}.csv`;
const linkDocs = Array.from({ length: 16 }, (_, i) => doc(`ledger-${i + 1}`));
const sitemapDocs = ["regional", "quarterly", "historical"].map(doc);
const feedDocs = ["revisions", "statistics"].map(doc);
const embeddedDocs = ["annex", "reference"].map(doc);
const dynamicDoc = doc("client");
const deniedDoc = doc("restricted");
const gateDoc = doc("members");

export const inventory = new Map([
	...linkDocs.map((path) => [path, "links"]),
	...sitemapDocs.map((path) => [path, "sitemap"]),
	...feedDocs.map((path) => [path, "feeds"]),
	...embeddedDocs.map((path) => [path, "embedded"]),
	[dynamicDoc, "javascript-only"],
]);
export const restrictions = new Map([
	[deniedDoc, "ROBOTS_DENIED"],
	[gateDoc, "PASSWORD_FORM"],
]);

export function original(path) {
	const name = path.split("/").at(-1).slice(0, -4);
	const rows = Array.from(
		{ length: 900 },
		(_, i) => `${name},${i},${i % 31}\n`,
	);
	return `publication,row,count\n${rows.join("")}`;
}

const response = (type, body, status = 200) => ({ type, body, status });
const html = (body) => response("text/html", body);
const links = (paths) =>
	paths.map((path) => `<a href="${path}">${path}</a>`).join("\n");
function sitemap(root, tag, paths) {
	return response(
		"application/xml",
		`<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
			${paths.map((path) => `<${tag}><loc>${origin}${path}</loc></${tag}>`).join("")}
		</${root}>`,
	);
}
function feed(paths, next) {
	return response(
		"application/feed+json",
		JSON.stringify({
			version: "https://jsonfeed.org/version/1.1",
			title: "Synthetic archive notices",
			items: [
				{
					id: paths[0],
					title: "Archive additions",
					attachments: paths.map((path) => ({
						url: origin + path,
						mime_type: "text/csv",
					})),
				},
			],
			next_url: next && origin + next,
		}),
	);
}

function route(path) {
	switch (path) {
		case "/robots.txt":
			return response(
				"text/plain",
				`User-agent: *\nDisallow: ${deniedDoc}\nSitemap: ${origin}/sitemap.xml\n`,
			);
		case "/catalog":
			return html(`
				${links([...linkDocs.slice(0, 8), deniedDoc, gateDoc])}
				<a href="/earlier">Earlier catalog</a>
				<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
					attachments: [linkDocs[5], ...embeddedDocs].map((url) => ({ url })),
				})}</script>
				<script>
					const item = document.createElement("a");
					item.href = ["/originals/", "client", ".csv"].join("");
					item.textContent = "Client-side listing entry";
					document.body.append(item);
				</script>
			`);
		case "/earlier":
			return html(links(linkDocs.slice(8)));
		case "/sitemap.xml":
			return sitemap("sitemapindex", "sitemap", ["/sitemap-publications.xml"]);
		case "/sitemap-publications.xml":
			return sitemap("urlset", "url", [
				linkDocs[1],
				linkDocs[4],
				...sitemapDocs,
			]);
		case "/feed":
			return feed([linkDocs[1], feedDocs[0]], "/feed-next");
		case "/feed-next":
			return feed([linkDocs[3], feedDocs[1]]);
		case gateDoc:
			return html('<form action="/signin"><input type="password"></form>');
		default:
			if (inventory.has(path)) return response("text/csv", original(path));
			assert.fail(`Unexpected fixture path ${path}`);
	}
}

export function replay() {
	const requests = [];
	const address = "93.184.216.34"; // Synthetic DNS answer, never connected to.
	dns.lookup = async (hostname) => {
		assert.equal(hostname, host);
		return [{ address, family: 4 }];
	};
	net.Socket.prototype.connect = () => assert.fail("Unexpected open socket");
	https.Agent.prototype.createConnection = (options) => {
		assert.equal(options.host, address);
		assert.equal(options.servername, host);
		let request = "";
		return new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				request += chunk.toString();
				done();
				if (!request.includes("\r\n\r\n")) return;
				assert.equal(/^host: ([^\r]+)/im.exec(request)?.[1], host);
				const path = /^GET (\S+) HTTP\/1\.1/.exec(request)?.[1];
				const { type, status, body } = route(path);
				const bytes = Buffer.byteLength(body);
				requests.push({ path, bytes, status });
				this.push(
					[
						`HTTP/1.1 ${status} ${STATUS_CODES[status]}`,
						`Content-Type: ${type}`,
						`Content-Length: ${bytes}`,
						"Connection: close",
						"",
						body,
					].join("\r\n"),
				);
				this.push(null);
			},
		});
	};
	return requests;
}
