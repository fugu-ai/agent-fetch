import type { OperatorPolicy } from "./operator.js";
import type { HttpCloakOptions } from "../core/contracts.js";
import { allowOrigins, webUrl } from "../core/policy.js";

import { validHash } from "./model.js";
const limits = {
	maxRequests: 100,
	maxBytes: 128 * 1024 * 1024,
	maxFileBytes: 32 * 1024 * 1024,
	maxPageBytes: 4 * 1024 * 1024,
	maxDocuments: 100,
	maxEdges: 10000,
	maxDepth: 3,
	delayMs: 500,
	timeoutMs: 300000,
	requestTimeoutMs: 30000,
	maxSitemaps: 16,
	maxSitemapDepth: 3,
};
export const limitKeys = Object.keys(limits) as (keyof typeof limits)[];
export type CollectionConfig = Partial<typeof limits> & {
	seeds: string[];
	origins: string[];
	documentOrigins?: string[];
	feeds?: string[];
	sitemap?: "skip" | "include" | "only";
	embedded?: boolean;
	directMedia?: boolean;
	expectedSha256?: Record<string, string>;
	robotsUnavailable?: "allow" | "deny";
	httpcloak?: boolean | HttpCloakOptions;
};
export type HttpCloakPolicy = Required<HttpCloakOptions>;
export type Policy = Required<
	Omit<CollectionConfig, "directMedia" | "httpcloak">
> & {
	single?: true;
	directMedia?: true;
	httpcloak?: HttpCloakPolicy;
};
export type RunPolicy = Policy & { operator?: OperatorPolicy };
export function normalize(input: string) {
	return webUrl(input).href;
}
export function plan(config: CollectionConfig): Policy {
	return validate(config, false);
}

// Operator defaults are validated before any agent has selected a target.
export function operatorDefaults(
	config: Omit<CollectionConfig, "seeds">,
): Policy {
	return validate({ ...config, seeds: [] }, true);
}

function validate(config: CollectionConfig, defaults: boolean): Policy {
	if (!config || typeof config !== "object")
		throw new Error("Expected a collection configuration");
	const keys = new Set([
		...limitKeys,
		"seeds",
		"origins",
		"documentOrigins",
		"feeds",
		"sitemap",
		"embedded",
		"directMedia",
		"expectedSha256",
		"robotsUnavailable",
		"httpcloak",
	]);
	for (const key of Object.keys(config))
		if (!keys.has(key)) throw new Error(`Unknown configuration option: ${key}`);
	function list(
		key: "origins" | "seeds" | "documentOrigins" | "feeds",
		optional = false,
	) {
		const value = config[key];
		if (optional && value === undefined) return [];
		if (
			!Array.isArray(value) ||
			(!optional && !value.length) ||
			value.some((s) => typeof s !== "string" || !s.trim())
		)
			throw new Error(`Expected URL array for ${key}`);
		return value;
	}
	const origins = list("origins"),
		documents = list("documentOrigins", true);
	const allowed = allowOrigins(origins);
	allowOrigins(documents);
	function sources(key: "seeds" | "feeds") {
		return list(key, key === "feeds" || defaults).map((input) => {
			const url = normalize(input);
			if (!allowed(new URL(url)))
				throw new Error(`${key} must be within origins`);
			return url;
		});
	}
	const numeric = { ...limits };
	for (const key of limitKeys) {
		const n = config[key] === undefined ? limits[key] : config[key];
		if (
			!Number.isSafeInteger(n) ||
			n < (["delayMs", "maxDepth", "maxSitemapDepth"].includes(key) ? 0 : 1) ||
			(["timeoutMs", "delayMs", "requestTimeoutMs", "maxPageBytes"].includes(
				key,
			) &&
				n > 2147483647)
		)
			throw new Error(`Invalid ${key}`);
		numeric[key] = n;
	}
	const {
		sitemap = "skip",
		embedded = false,
		directMedia = false,
		robotsUnavailable = "allow",
	} = config;
	if (
		!["skip", "include", "only"].includes(sitemap) ||
		typeof embedded !== "boolean" ||
		typeof directMedia !== "boolean" ||
		!["allow", "deny"].includes(robotsUnavailable)
	)
		throw new Error("Invalid discovery options");
	const pins = config.expectedSha256 === undefined ? {} : config.expectedSha256;
	if (!pins || typeof pins !== "object" || Array.isArray(pins))
		throw new Error("Expected a URL to SHA-256 map");
	const expectedSha256: Record<string, string> = {};
	for (const [raw, digest] of Object.entries(pins)) {
		const key = normalize(raw);
		if (
			typeof digest !== "string" ||
			!validHash(digest) ||
			Object.hasOwn(expectedSha256, key)
		)
			throw new Error("Invalid or duplicate expected SHA-256");
		expectedSha256[key] = digest;
	}
	let httpcloak: HttpCloakPolicy | undefined;
	if (config.httpcloak !== undefined && config.httpcloak !== false) {
		if (config.httpcloak === true)
			httpcloak = {
				preset: "chrome-latest",
				httpVersion: "auto",
				tlsOnly: false,
			};
		else {
			const value = config.httpcloak;
			if (!value || typeof value !== "object" || Array.isArray(value))
				throw new Error("Invalid httpcloak options");
			for (const key of Object.keys(value))
				if (!["preset", "httpVersion", "tlsOnly"].includes(key))
					throw new Error(`Unknown httpcloak option: ${key}`);
			const preset = value.preset ?? "chrome-latest";
			const httpVersion = value.httpVersion ?? "auto";
			const tlsOnly = value.tlsOnly ?? false;
			if (typeof preset !== "string" || !preset.trim())
				throw new Error("Invalid httpcloak preset");
			if (!["auto", "h1", "h2", "h3"].includes(httpVersion))
				throw new Error("Invalid httpcloak httpVersion");
			if (typeof tlsOnly !== "boolean")
				throw new Error("Invalid httpcloak tlsOnly");
			httpcloak = { preset, httpVersion, tlsOnly };
		}
	}
	const seeds = sources("seeds"),
		feeds = sources("feeds");
	const feedSet = new Set(feeds);
	if (sitemap !== "only" && seeds.some((url) => feedSet.has(url)))
		throw new Error(
			"A URL has conflicting source roles. Choose either seeds or feeds.",
		);
	return canonicalPolicy({
		expectedSha256,
		...numeric,
		origins: origins.map((s) => new URL(s).origin),
		documentOrigins: documents.map((s) => new URL(s).origin),
		seeds,
		feeds,
		sitemap,
		embedded,
		// Keep existing journal policy identities unchanged when disabled.
		...(directMedia && { directMedia }),
		...(httpcloak && { httpcloak }),
		robotsUnavailable,
	});
}

// Retain first-seen order for work. Earlier journals can contain canonical aliases.
export function canonicalPolicy(policy: RunPolicy): RunPolicy {
	return {
		...policy,
		expectedSha256: Object.fromEntries(
			Object.entries(policy.expectedSha256).sort(),
		),
		origins: [...new Set(policy.origins)],
		documentOrigins: [...new Set(policy.documentOrigins)],
		seeds: [...new Set(policy.seeds)],
		feeds: [...new Set(policy.feeds)],
	};
}
