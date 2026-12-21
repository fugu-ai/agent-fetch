import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { webUrl } from "../core/policy.js";
import {
	type CollectionConfig,
	type HttpCloakPolicy,
	type Policy,
	limitKeys,
	operatorDefaults,
	plan,
} from "./config.js";

const settingKeys = [
	"origins",
	"documentOrigins",
	"feeds",
	"sitemap",
	"embedded",
	"directMedia",
	"expectedSha256",
	"robotsUnavailable",
	"httpcloak",
] as const;
const maxTimer = 2147483647;
// A minimal page includes provenance, a continuation, Unicode warnings and
// both serialized copies of the tool result.
const minOutputBytes = 2048;

type Limits = Pick<Policy, (typeof limitKeys)[number]>;
type Settings = Readonly<{
	origins: readonly string[];
	documentOrigins: readonly string[];
	feeds: readonly string[];
	sitemap: Policy["sitemap"];
	embedded: boolean;
	directMedia: boolean;
	expectedSha256: Readonly<Record<string, string>>;
	robotsUnavailable: Policy["robotsUnavailable"];
	httpcloak: false | Readonly<HttpCloakPolicy>;
}>;

export type OperatorPolicy = Readonly<{
	version: 1;
	id: string;
	store: string;
	limits: Readonly<Limits>;
	settings: Settings;
	aggregate: Readonly<{ maxRequests: number | null; maxBytes: number | null }>;
	maxWireBytes: number;
	paths: Readonly<Record<string, readonly string[]>>;
	output: Readonly<{
		maxBytes: number;
		maxItems: number;
		maxPreviewBytes: number;
	}>;
	disclosure: Readonly<{ origins: boolean; urls: boolean }>;
	retainOriginals: boolean;
	documentText?: Readonly<{
		version: string;
		maxInputBytes: number;
		maxOutputBytes: number;
		timeoutMs: number;
	}>;
}>;

function record(input: unknown, label: string, keys?: readonly string[]) {
	if (
		!input ||
		typeof input !== "object" ||
		![null, Object.prototype].includes(Object.getPrototypeOf(input))
	)
		throw new Error(`Invalid ${label}`);
	if (
		keys &&
		Reflect.ownKeys(input).some(
			(key) => typeof key !== "string" || !keys.includes(key),
		)
	)
		throw new Error(`Unknown ${label} option`);
	return input as Record<string, unknown>;
}

function strings(input: unknown, label: string) {
	if (
		!Array.isArray(input) ||
		[...input].some((value) => typeof value !== "string" || !value.trim())
	)
		throw new Error(`Invalid ${label}`);
	return input as string[];
}

function optionalInteger<T extends number | null>(
	input: unknown,
	fallback: T,
	label: string,
	minimum: number,
	maximum = Number.MAX_SAFE_INTEGER,
): number | T {
	if (input === undefined) return fallback;
	if (
		typeof input !== "number" ||
		!Number.isSafeInteger(input) ||
		input < minimum ||
		input > maximum
	)
		throw new Error(`Invalid ${label}`);
	return input === 0 ? 0 : input;
}

function flag(input: unknown, label: string) {
	if (input === undefined) return false;
	if (typeof input !== "boolean") throw new Error(`Invalid ${label}`);
	return input;
}

function canonicalPath(path: string) {
	if (!path.startsWith("/") || path.includes("//")) return undefined;
	try {
		const parts = path.split("/").map(decodeURIComponent);
		if (
			parts.some(
				(part) =>
					part === "." || part === ".." || /[/\\%?#;\p{Cc}]/u.test(part),
			)
		)
			return undefined;
		return parts.map(encodeURIComponent).join("/");
	} catch {
		return undefined;
	}
}

function taskUrl(input: unknown) {
	if (typeof input !== "string") throw new Error("Invalid target URL");
	const parts = /^https?:\/\/[^/?#]+(\/[^?#]*)?/i.exec(input.trim());
	// Check the spelling before URL parsing removes dot segments and backslashes.
	if (
		!parts ||
		/[\\\p{Cc}]/u.test(input) ||
		canonicalPath(parts[1] ?? "/") === undefined
	)
		throw new Error("Invalid target path");
	return webUrl(input);
}

export function allowedPath(operator: OperatorPolicy, url: URL): boolean {
	const path = canonicalPath(url.pathname);
	if (path === undefined) return false;
	const prefixes = operator.paths[url.origin];
	return (
		!prefixes ||
		prefixes.some(
			(prefix) =>
				prefix === "/" ||
				path === prefix ||
				path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
		)
	);
}

function pathsFor(input: unknown, origins: readonly string[]) {
	const paths = new Map<string, readonly string[]>();
	for (const [key, value] of Object.entries(record(input, "paths"))) {
		const origin = taskUrl(key);
		if (
			origin.href !== `${origin.origin}/` ||
			key.includes("#") ||
			!origins.includes(origin.origin) ||
			paths.has(origin.origin)
		)
			throw new Error("Invalid or duplicate path origin");
		const prefixes = strings(value, "path prefixes").map((path) => {
			const prefix = canonicalPath(path);
			if (prefix === undefined) throw new Error("Invalid path prefix");
			return prefix;
		});
		paths.set(origin.origin, Object.freeze([...new Set(prefixes)].sort()));
	}
	return Object.freeze(Object.fromEntries([...paths].sort()));
}

function settingsFrom(parsed: Policy): Settings {
	return Object.freeze({
		origins: Object.freeze(parsed.origins.sort()),
		documentOrigins: Object.freeze(parsed.documentOrigins.sort()),
		feeds: Object.freeze(parsed.feeds),
		sitemap: parsed.sitemap,
		embedded: parsed.embedded,
		directMedia: parsed.directMedia ?? false,
		expectedSha256: Object.freeze(parsed.expectedSha256),
		robotsUnavailable: parsed.robotsUnavailable,
		httpcloak: parsed.httpcloak ? Object.freeze(parsed.httpcloak) : false,
	});
}

function conversion(input: unknown) {
	const options = record(input, "documentText", [
		"version",
		"maxInputBytes",
		"maxOutputBytes",
		"timeoutMs",
	]);
	const { version } = options;
	if (typeof version !== "string" || !/^[a-zA-Z0-9._:+-]{1,80}$/.test(version))
		throw new Error("Invalid converter version");
	return Object.freeze({
		version,
		maxInputBytes: optionalInteger(
			options.maxInputBytes,
			2 * 1024 * 1024,
			"converter input",
			1,
			32 * 1024 * 1024,
		),
		maxOutputBytes: optionalInteger(
			options.maxOutputBytes,
			2 * 1024 * 1024,
			"converter output",
			1,
			8 * 1024 * 1024,
		),
		timeoutMs: optionalInteger(
			options.timeoutMs,
			5000,
			"converter timeout",
			1,
			maxTimer,
		),
	});
}

export function operatorPolicy(input: unknown): OperatorPolicy {
	const raw = record(input, "operator policy", [
		"version",
		"store",
		...limitKeys,
		...settingKeys,
		"aggregate",
		"maxWireBytes",
		"paths",
		"output",
		"disclosure",
		"retainOriginals",
		"documentText",
	]);
	if (raw.version !== 1) throw new Error("Unsupported operator policy version");
	if (
		typeof raw.store !== "string" ||
		!raw.store.trim() ||
		raw.store.includes("\0")
	)
		throw new Error("Invalid operator store");
	const retainOriginals =
		raw.retainOriginals === undefined || flag(raw.retainOriginals, "retention");
	if (!retainOriginals && raw.documentText !== undefined)
		throw new Error("Conversion requires retained originals");

	const collector = Object.fromEntries(
		[...limitKeys, ...settingKeys].map((key) => [key, raw[key]]),
	);
	const origins = strings(raw.origins, "origins");
	if (!origins.length) throw new Error("Expected at least one page origin");
	if (raw.documentOrigins !== undefined)
		strings(raw.documentOrigins, "documentOrigins");
	const feeds =
		raw.feeds === undefined
			? []
			: strings(raw.feeds, "feeds").map((feed) => taskUrl(feed).href);
	if (raw.expectedSha256 !== undefined)
		record(raw.expectedSha256, "expectedSha256");
	if (raw.httpcloak !== undefined && typeof raw.httpcloak !== "boolean") {
		const transport = record(raw.httpcloak, "httpcloak", [
			"preset",
			"httpVersion",
			"tlsOnly",
		]);
		if (Object.values(transport).some((value) => value === null))
			throw new Error("Invalid httpcloak option");
	}
	const parsed = operatorDefaults({ ...collector, origins, feeds });
	if (parsed.httpcloak && raw.maxWireBytes !== undefined)
		throw new Error("maxWireBytes requires the direct transport");
	const limits = Object.freeze(
		Object.fromEntries(
			limitKeys.map((key) => [key, parsed[key] === 0 ? 0 : parsed[key]]),
		) as Limits,
	);
	const settings = settingsFrom(parsed);
	const aggregate = record(
		raw.aggregate === undefined ? {} : raw.aggregate,
		"aggregate",
		["maxRequests", "maxBytes"],
	);
	const output = record(raw.output === undefined ? {} : raw.output, "output", [
		"maxBytes",
		"maxItems",
		"maxPreviewBytes",
	]);
	const disclosure = record(
		raw.disclosure === undefined ? {} : raw.disclosure,
		"disclosure",
		["origins", "urls"],
	);
	const snapshot = {
		version: 1 as const,
		store: resolve(raw.store),
		limits,
		settings,
		aggregate: Object.freeze({
			maxRequests: optionalInteger(
				aggregate.maxRequests,
				null,
				"aggregate maxRequests",
				0,
			),
			maxBytes: optionalInteger(
				aggregate.maxBytes,
				null,
				"aggregate maxBytes",
				0,
			),
		}),
		maxWireBytes: optionalInteger(
			raw.maxWireBytes,
			Math.max(limits.maxPageBytes, limits.maxFileBytes, 1024 * 1024),
			"maxWireBytes",
			1,
		),
		paths: pathsFor(raw.paths === undefined ? {} : raw.paths, [
			...settings.origins,
			...settings.documentOrigins,
		]),
		output: Object.freeze({
			maxBytes: optionalInteger(
				output.maxBytes,
				65536,
				"output maxBytes",
				minOutputBytes,
				maxTimer,
			),
			maxItems: optionalInteger(output.maxItems, 50, "output maxItems", 1),
			maxPreviewBytes: optionalInteger(
				output.maxPreviewBytes,
				8192,
				"output maxPreviewBytes",
				0,
				maxTimer,
			),
		}),
		disclosure: Object.freeze({
			origins: flag(disclosure.origins, "origin disclosure"),
			urls: flag(disclosure.urls, "URL disclosure"),
		}),
		retainOriginals,
		...(raw.documentText !== undefined && {
			documentText: conversion(raw.documentText),
		}),
	};
	const id = createHash("sha256")
		.update(JSON.stringify(snapshot))
		.digest("hex");
	const operator = Object.freeze({ ...snapshot, id });
	if (settings.feeds.some((feed) => !allowedPath(operator, new URL(feed))))
		throw new Error("Feed outside operator path policy");
	return operator;
}

export class InvalidTask extends Error {}
export function taskPlan(operator: OperatorPolicy, input: unknown): Policy {
	try {
		return validateTask(operator, input);
	} catch (error) {
		throw new InvalidTask(
			error instanceof Error ? error.message : "Invalid task",
			{ cause: error },
		);
	}
}

function validateTask(operator: OperatorPolicy, input: unknown): Policy {
	const task = record(input, "task");
	const { settings, limits } = operator;
	const config: CollectionConfig = {
		...settings,
		...limits,
		origins: [...settings.origins],
		documentOrigins: [...settings.documentOrigins],
		feeds: [...settings.feeds],
		seeds: [],
	};
	function admitted(input: unknown, origins: readonly string[]) {
		const url = taskUrl(input);
		if (!origins.includes(url.origin) || !allowedPath(operator, url))
			throw new Error("Target denied by operator policy");
		return url.href;
	}
	if (task.kind === "fetch") {
		record(task, "fetch task", ["kind", "url"]);
		const origins = [...settings.origins, ...settings.documentOrigins];
		const url = admitted(task.url, origins);
		const parsed = plan({
			...config,
			origins,
			seeds: [url],
			feeds: [],
			sitemap: "skip",
			embedded: false,
			maxDepth: 0,
			maxDocuments: 1,
		});
		return { ...parsed, origins: config.origins, single: true };
	}
	if (task.kind !== "collect" || !operator.retainOriginals)
		throw new Error("Invalid task kind");
	record(task, "collect task", [
		"kind",
		"seeds",
		"depth",
		"maxDocuments",
		"delayMs",
	]);
	return plan({
		...config,
		seeds: strings(task.seeds, "seeds").map((seed) =>
			admitted(seed, settings.origins),
		),
		maxDepth: optionalInteger(
			task.depth,
			limits.maxDepth,
			"depth",
			0,
			limits.maxDepth,
		),
		maxDocuments: optionalInteger(
			task.maxDocuments,
			limits.maxDocuments,
			"maxDocuments",
			1,
			limits.maxDocuments,
		),
		delayMs: optionalInteger(
			task.delayMs,
			limits.delayMs,
			"delayMs",
			limits.delayMs,
			maxTimer,
		),
	});
}
