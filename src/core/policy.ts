import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
import dns from "node:dns/promises";
import net from "node:net";
import {
	type Allow,
	FetchError,
	type FetchOptions,
	type HopContext,
} from "./contracts.js";

export function webUrl(input: string, base?: URL) {
	let u: URL;
	try {
		u = new URL(input, base);
	} catch {
		throw new FetchError("DENIED_URL", "Invalid URL", "ERR_INVALID_URL");
	}
	if (
		!["http:", "https:"].includes(u.protocol) ||
		u.port ||
		u.username ||
		u.password
	) {
		throw new FetchError(
			"DENIED_URL",
			"Expected HTTP(S) on a default port without credentials",
		);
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

export async function admitHop(
	url: URL,
	options: FetchOptions,
	context: HopContext,
) {
	context.signal.throwIfAborted();
	if (
		typeof options.allow !== "function" ||
		options.allow(new URL(url), Object.freeze(context)) !== true
	)
		throw new FetchError("DENIED_URL", "URL denied by allow-list");
	context.signal.throwIfAborted();
	if (!options.admit) return;
	const reservation = await options.admit(new URL(url), context);
	if (reservation === true) return;
	if (!reservation || typeof reservation.release !== "function")
		throw new FetchError("DENIED_URL", "URL denied by admission");
	return () => reservation.release();
}

const blocked4 = new net.BlockList(),
	blocked6 = new net.BlockList();
for (const [net4, bits] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["168.63.129.16", 32], // Azure WireServer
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

const defaultMaxDials = 4;
const maxSystemLookups = 32;
// New worker threads inherit the same backing memory. Package copies reuse it too.
const counterKey = "@fugu-ai/agent-fetch/lookup-count/v1";
const inherited = getEnvironmentData(counterKey);
const counter =
	inherited instanceof Int32Array
		? inherited
		: new Int32Array(new SharedArrayBuffer(4));
if (!inherited) setEnvironmentData(counterKey, counter);

/** Includes timed-out calls whose system resolver has yet to settle. */
export const outstandingLookups = () => Atomics.load(counter, 0);

async function lookup(host: string, maxLookups = maxSystemLookups) {
	const limit = Math.min(maxLookups, maxSystemLookups);
	for (;;) {
		const count = outstandingLookups();
		if (count >= limit)
			throw new FetchError("LOOKUP_LIMIT", "Too many outstanding lookups");
		if (Atomics.compareExchange(counter, 0, count, count + 1) === count) break;
	}
	try {
		const result = await dns.lookup(host, { all: true, verbatim: true });
		return result.map((r) => r.address);
	} catch {
		throw new FetchError("DIAL_FAILED", "DNS lookup failed");
	} finally {
		// Timed-out system lookups still occupy a worker until the OS returns.
		Atomics.sub(counter, 0, 1);
	}
}

export async function resolveApproved(
	url: URL,
	options: FetchOptions,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const host = url.hostname.replace(/^\[|\]$/g, "");
	if (/(?:^|\.)(?:localhost|local|internal)\.?$/i.test(host))
		throw new FetchError("LOCAL_NAME", "Local-only name denied");
	const addresses = net.isIP(host)
		? [host]
		: await lookup(host, options.maxLookups);
	signal.throwIfAborted();
	const unique = [...new Set(addresses)];
	const approved = unique.filter(
		(ip) =>
			globalAddress(ip) &&
			(!options.addresses || options.addresses(ip, new URL(url)) === true),
	);
	if (
		!approved.length ||
		(options.mixedAddresses !== "skip" && approved.length !== unique.length)
	)
		throw new FetchError(
			"DENIED_ADDRESS",
			"Missing or non-global address, or address denied by policy",
		);
	return approved.slice(0, options.maxDials ?? defaultMaxDials);
}
