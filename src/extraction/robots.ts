import { defaultBytes } from "./edges.js";

function normalize(raw: string) {
	let path = "";
	for (let i = 0; i < raw.length; ) {
		if (raw[i] === "%" && /^[\da-f]{2}$/i.test(raw.slice(i + 1, i + 3))) {
			const char = String.fromCharCode(
				Number.parseInt(raw.slice(i + 1, i + 3), 16),
			);
			path += /[a-z\d._~-]/i.test(char)
				? char
				: raw.slice(i, i + 3).toUpperCase();
			i += 3;
		} else {
			const code = raw.codePointAt(i) ?? 0;
			if (code <= 0x20 || code >= 0x7f) {
				for (const b of Buffer.from(String.fromCodePoint(code)))
					path += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
			} else path += raw[i];
			i += code > 0xffff ? 2 : 1;
		}
	}
	return path;
}

// Match wildcard-separated literal segments without compiling rules into regular expressions.
function compile(raw: string, allow: boolean) {
	const exact = raw.endsWith("$");
	const pattern = normalize(exact ? raw.slice(0, -1) : raw);
	const parts = pattern.split("*");
	const prefix = parts.shift() ?? "";
	const suffix = exact ? parts.pop() : undefined;
	const weight = pattern.replace(/%[\da-f]{2}/gi, ".").length;
	return {
		weight,
		allow,
		matches(path: string) {
			if (!path.startsWith(prefix)) return false;
			if (exact && suffix === undefined) return path === prefix;
			let offset = prefix.length;
			for (const literal of parts) {
				const i = path.indexOf(literal, offset);
				if (i === -1) return false;
				offset = i + literal.length;
			}
			return (
				suffix === undefined ||
				(path.endsWith(suffix) && path.length - offset >= suffix.length)
			);
		},
	};
}

function group() {
	return { rules: [] as ReturnType<typeof compile>[], crawlDelayMs: 0 };
}

/** Parse an original authority's robots policy. HTTP status and caching belong to the scheduler. */
export function parseRobots(text: string, token = "agent-fetch") {
	const specific = group();
	const fallback = group();
	const sitemaps: string[] = [];
	const agent = token.toLowerCase();
	const reject = {
		allowed: (_url: string) => false,
		crawlDelayMs: 0,
		sitemaps: [] as string[],
	};
	if (Buffer.byteLength(text) > defaultBytes) return reject;
	let matched = false;
	let named = false;
	let wildcard = false;
	let directives = false;
	let count = 0;
	for (const [line] of text.matchAll(/[^\r\n]+/g)) {
		const rule = line.split("#", 1)[0];
		const colon = rule.indexOf(":");
		if (colon < 0) continue;
		const key = rule.slice(0, colon).trim().toLowerCase();
		const value = rule.slice(colon + 1).trim();
		if (key === "sitemap") {
			if (value && ++count > 50000) return reject;
			if (value) sitemaps.push(value);
			continue;
		}
		if (key === "user-agent") {
			if (directives) {
				named = false;
				wildcard = false;
				directives = false;
			}
			named ||= value.toLowerCase() === agent;
			matched ||= named;
			wildcard ||= value === "*";
			continue;
		}
		if (key !== "allow" && key !== "disallow" && key !== "crawl-delay")
			continue;
		directives = true;
		if (!value || (!named && !wildcard)) continue;
		if (++count > 50000) return reject;
		if (value.length > 8192) return reject;
		const active = named ? specific : fallback;
		if (key === "crawl-delay") {
			if (!/^\d+(?:\.\d+)?$/.test(value)) continue;
			const delay = Math.ceil(Number(value) * 1000);
			if (Number.isSafeInteger(delay))
				active.crawlDelayMs = Math.max(active.crawlDelayMs, delay);
		} else if (value.startsWith("/"))
			active.rules.push(compile(value, key === "allow"));
	}
	const { rules, crawlDelayMs } = matched ? specific : fallback;
	rules.sort(
		(a, b) => b.weight - a.weight || Number(b.allow) - Number(a.allow),
	);
	return {
		sitemaps,
		crawlDelayMs,
		allowed(url: string) {
			const target = new URL(url);
			if (target.pathname === "/robots.txt") return true;
			const path = normalize(target.pathname + target.search);
			return rules.find((rule) => rule.matches(path))?.allow ?? true;
		},
	};
}
