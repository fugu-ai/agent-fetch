import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

type Allow = (url: URL) => boolean;

function webUrl(input: string, base?: URL) {
	const u = new URL(input, base);
	if (
		!["http:", "https:"].includes(u.protocol) ||
		u.port ||
		u.username ||
		u.password
	) {
		throw new Error("Expected HTTP(S) on a default port without credentials");
	}
	u.hash = "";
	return u;
}

/** Permit exactly the given web origins, including their schemes. */
export function allowOrigins(origins: readonly string[]): Allow {
	const allowed = new Set(
		origins.map((input) => {
			const url = webUrl(input);
			if (url.href !== `${url.origin}/` || input.includes("#"))
				throw new Error("Expected an origin");
			return url.origin;
		}),
	);
	return (url) => allowed.has(url.origin);
}

const blocked4 = new net.BlockList(),
	blocked6 = new net.BlockList();
for (const [net4, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const)
	blocked4.addSubnet(net4, bits, "ipv4");
// Only current global unicast space, excluding protocol assignments,
// documentation, 6to4 and deprecated 6bone.
const unicast = new net.BlockList();
unicast.addSubnet("2000::", 3, "ipv6");
for (const [network, bits] of [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
	["3ffe::", 16],
] as const) {
	blocked6.addSubnet(network, bits, "ipv6");
}

function globalAddress(ip: string) {
	if (ip.includes("%")) return false;
	if (net.isIPv4(ip)) return !blocked4.check(ip, "ipv4");
	return (
		net.isIPv6(ip) && unicast.check(ip, "ipv6") && !blocked6.check(ip, "ipv6")
	);
}

type Result = {
	address: string;
	url: string;
	status: number;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
};

// Only a failed dial can advance to another address. Never replay a sent GET.
const dialErrors = new Set([
	"ECONNREFUSED",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"EADDRNOTAVAIL",
	"EAFNOSUPPORT",
	"ENETDOWN",
	"ETIMEDOUT",
	"ECONNRESET",
]);

function get(
	url: URL,
	address: string,
	maxBytes: number,
	signal: AbortSignal,
	dialMs?: number,
) {
	return new Promise<Result | URL | Error>((resolve, reject) => {
		let dialing = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		function connected() {
			dialing = false;
			clearTimeout(timer);
		}
		const client = url.protocol === "https:" ? https : http;
		// Connect by literal IP. Keep HTTP authority and TLS identity bound to the URL.
		const req = client.get(
			{
				hostname: address,
				path: url.pathname + url.search,
				headers: { Host: url.host, "Accept-Encoding": "identity" },
				servername: net.isIP(url.hostname.replace(/^\[|\]$/g, ""))
					? ""
					: url.hostname,
				rejectUnauthorized: true,
				agent: false,
				signal,
			},
			(res) => {
				connected();
				const status = res.statusCode ?? 0;
				res.on("error", reject);
				if (
					[301, 302, 303, 307, 308].includes(status) &&
					res.headers.location
				) {
					res.destroy();
					try {
						resolve(webUrl(res.headers.location, url));
					} catch (error) {
						reject(error);
					}
					return;
				}
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > maxBytes) {
						reject(new Error("Body exceeds maxBytes"));
						res.destroy();
						return;
					}
					chunks.push(chunk);
				});
				res.on("end", () =>
					resolve({
						address,
						url: url.href,
						status,
						headers: res.headers,
						body: Buffer.concat(chunks, size),
					}),
				);
			},
		);
		req.once("socket", (socket) => {
			if (!socket.connecting) return connected();
			socket.once("connect", connected);
			if (dialMs !== undefined) {
				timer = setTimeout(
					() =>
						req.destroy(
							Object.assign(new Error("Connection timed out"), {
								code: "ETIMEDOUT",
							}),
						),
					dialMs,
				);
			}
		});
		req.once("close", () => clearTimeout(timer));
		req.on("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			if (dialing && error.code && dialErrors.has(error.code)) resolve(error);
			else reject(error);
		});
		req.on("upgrade", (_response, socket) => {
			socket.destroy();
			reject(new Error("Protocol upgrade refused"));
		});
	});
}

/** GET with one deadline for all DNS lookups, redirects and response bytes. */
export async function safeFetch(
	input: string,
	{
		allow,
		maxBytes = 2 * 1024 * 1024,
		timeoutMs = 10000,
		mixedAddresses = "reject",
	}: {
		allow: Allow;
		maxBytes?: number;
		timeoutMs?: number;
		mixedAddresses?: "reject" | "skip";
	},
): Promise<Result> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
		throw new RangeError("Invalid maxBytes");
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
		throw new RangeError("Invalid timeoutMs");
	const expires = performance.now() + timeoutMs;
	const controller = new AbortController();
	const { signal } = controller;

	async function follow() {
		let url = webUrl(input);
		for (let hop = 0; hop <= 5; hop++) {
			if (allow(new URL(url)) !== true)
				throw new Error("URL denied by allow-list");
			const host = url.hostname.replace(/^\[|\]$/g, "");
			const addresses = net.isIP(host)
				? [host]
				: (await dns.lookup(host, { all: true, verbatim: true })).map(
						(r) => r.address,
					);
			const unique = [...new Set(addresses)];
			const approved = unique.filter(globalAddress);
			if (
				!approved.length ||
				(mixedAddresses !== "skip" && approved.length !== unique.length)
			)
				throw new Error("Missing or non-global address");
			for (const [index, address] of approved.entries()) {
				// DNS and all dials, TLS handshakes, redirects and body reads share one clock.
				signal.throwIfAborted();
				const remaining = expires - performance.now();
				if (remaining <= 0) throw new Error("Fetch timed out");
				const left = approved.length - index;
				const result = await get(
					url,
					address,
					maxBytes,
					signal,
					left > 1 ? Math.ceil(remaining / left) : undefined,
				);
				if (result instanceof Error) {
					if (left === 1) throw result;
					continue;
				}
				if (!(result instanceof URL)) return result;
				url = result;
				break;
			}
		}
		throw new Error("Too many redirects");
	}

	const timer = setTimeout(
		() => controller.abort(new Error("Fetch timed out")),
		timeoutMs,
	);
	const deadline = new Promise<never>((_, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});
	try {
		return await Promise.race([follow(), deadline]);
	} finally {
		clearTimeout(timer);
	}
}
