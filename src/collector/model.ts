import { createHash } from "node:crypto";
import type { Edge } from "../extraction/index.js";
import type { Policy } from "./config.js";

export type Coverage = "PARTIAL" | "UNKNOWN" | "COMPLETE";
export type Work = {
	url: string;
	kind: Edge["kind"] | "index";
	depth: number;
	progress?: Edge["progress"];
};
export type Gap = { url: string; reason: string };
export type Reference = Edge & {
	parent: string;
	decision: "queued" | "duplicate" | "outside" | "pruned" | "candidate";
};
export type Artifact = {
	url: string;
	finalUrl: string;
	hash: string;
	bytes: number;
	fetchedAt: string;
	etag?: string;
	lastModified?: string;
	validated?: boolean;
	conflicts?: string[];
};
type Expansion = { edges: Reference[]; next: Work[] };
export type Event =
	| { type: "start"; version: 1; policy: Policy; map: boolean; next: Work[] }
	| {
			type: "request";
			url: string;
			purpose: string;
			limit: number;
			deadline: number;
			nextAt: number;
	  }
	| {
			type: "response";
			url: string;
			bytes: number;
			status?: number;
			error?: string;
			nextAt?: number;
	  }
	| ({ type: "discover"; url: string; gaps: Gap[] } & Expansion)
	| { type: "acquired"; url: string; item: Artifact }
	| { type: "gap"; url: string; reason: string }
	| {
			type: "robots";
			origin: string;
			body: string;
			expires: number;
			nextAt: number;
	  }
	| { type: "stop"; reason: string };
export type RecordEntry = { event: Event; elapsed: number; at: string };
export class State {
	readonly robots = new Map<string, Extract<Event, { type: "robots" }>>();
	readonly roots: Work[] = [];
	readonly outcomes = new Map<string, string>();
	readonly queue = new Map<string, Work>();
	readonly seen = new Set<string>();
	readonly items: Artifact[] = [];
	readonly edges: Reference[] = [];
	readonly gaps: Gap[] = [];
	readonly nextAt = new Map<string, number>();
	requests = 0;
	bytes = 0;
	elapsed = 0;
	sitemaps = 0;
	active?: Extract<Event, { type: "request" }>;
	stopped?: string;
	policy!: Policy;
	map = false;
	startedAt = "";
	updatedAt = "";
	apply({ event: e, elapsed, at }: RecordEntry) {
		this.elapsed = elapsed;
		this.updatedAt = at;
		this.stopped = undefined;
		if (e.type === "start") {
			if (this.policy || e.version !== 1)
				throw new Error("Incompatible job log");
			for (const root of e.next) this.roots.push(root);
			this.policy = e.policy;
			this.map = e.map;
			this.startedAt = at;
		}
		if (e.type === "request") {
			if (
				this.active ||
				this.requests >= this.policy.maxRequests ||
				e.limit < 0 ||
				this.bytes + e.limit > this.policy.maxBytes
			)
				throw new Error("Invalid request reservation");
			this.active = e;
			this.requests++;
			this.nextAt.set(new URL(e.url).origin, e.nextAt);
		}
		if (e.type === "response") {
			if (
				!this.active ||
				this.active.url !== e.url ||
				e.bytes < 0 ||
				e.bytes > this.active.limit
			)
				throw new Error("Invalid transfer settlement");
			this.bytes += e.bytes;
			if (e.nextAt !== undefined) {
				const origin = new URL(e.url).origin;
				this.nextAt.set(
					origin,
					Math.max(this.nextAt.get(origin) ?? 0, e.nextAt),
				);
			}
			this.active = undefined;
		}
		if (e.type === "robots") {
			this.robots.set(e.origin, e);
			this.nextAt.set(
				e.origin,
				Math.max(this.nextAt.get(e.origin) ?? 0, e.nextAt),
			);
		}
		if (e.type === "stop") this.stopped = e.reason;
		if (e.type === "acquired" || e.type === "gap" || e.type === "discover") {
			if (this.active || !this.queue.delete(e.url))
				throw new Error("Invalid work transition");
			this.outcomes.set(
				e.url,
				e.type === "gap"
					? e.reason
					: e.type === "discover"
						? (e.gaps[0]?.reason ?? "discovered")
						: "acquired",
			);
			if (e.type === "acquired") {
				if (e.item.url !== e.url || !validHash(e.item.hash))
					throw new Error("Invalid artifact");
				this.items.push(e.item);
			}
			if (e.type === "gap") this.gaps.push({ url: e.url, reason: e.reason });
			if (e.type === "discover") {
				for (const edge of e.edges) this.edges.push(edge);
				for (const gap of e.gaps) this.gaps.push(gap);
			}
		}
		if (e.type === "start" || e.type === "discover") {
			for (const work of e.next) {
				if (this.seen.has(work.url)) continue;
				this.seen.add(work.url);
				if (this.map && work.kind === "document") {
					this.outcomes.set(work.url, "candidate");
					continue;
				}
				this.queue.set(work.url, work);
				if (work.kind === "sitemap") this.sitemaps++;
			}
		}
	}
	get coverage(): Coverage {
		if (
			this.queue.size ||
			this.stopped ||
			this.gaps.some(
				(g) => g.reason !== "EMPTY_FEED" && g.reason !== "EMPTY_LISTING",
			)
		)
			return "PARTIAL";
		return this.gaps.length ? "UNKNOWN" : "COMPLETE";
	}
}
export function validHash(hash: string) {
	return /^[a-f0-9]{64}$/.test(hash);
}
export function publicUrl(input: string) {
	const u = new URL(input);
	if (u.search)
		u.search = `?redacted=${createHash("sha256").update(u.search).digest("hex").slice(0, 16)}`;
	u.hash = "";
	return u.href;
}
export function displayItem(item: Artifact) {
	const { url, finalUrl, hash, bytes, fetchedAt, validated } = item;
	return {
		url: publicUrl(url),
		finalUrl: publicUrl(finalUrl),
		hash,
		bytes,
		fetchedAt,
		validated: !!validated,
		conflicts: item.conflicts ?? [],
	};
}
// Captions can themselves be copies of signed URLs. Keep the original evidence only in the local journal.
function label(value?: string) {
	return value?.includes("?") ? undefined : value;
}
export function displayEdge(e: Reference) {
	return {
		url: publicUrl(e.url),
		parent: publicUrl(e.parent),
		kind: e.kind,
		method: e.method,
		decision: e.decision,
		text: label(e.text),
		title: label(e.title),
		heading: label(e.heading),
		row: label(e.row),
		ariaLabel: label(e.ariaLabel),
	};
}
export function summary(run: string, s: State) {
	return {
		run,
		mode: s.map ? "map" : "collect",
		coverage: s.coverage,
		startedAt: s.startedAt,
		updatedAt: s.updatedAt,
		requests: s.requests,
		bytes: s.bytes,
		elapsedMs: s.elapsed,
		pending: s.queue.size,
		stoppedBy: s.stopped ?? null,
		gaps: s.gaps.map((g) => ({ url: publicUrl(g.url), reason: g.reason })),
		sources: s.roots.map((w) => ({
			url: publicUrl(w.url),
			kind: w.kind,
			outcome: s.outcomes.get(w.url) ?? "pending",
		})),
		items: s.items.map(displayItem),
		edges: s.edges.map((e) => ({
			...displayEdge(e),
			outcome:
				s.outcomes.get(e.url) ?? (s.queue.has(e.url) ? "pending" : e.decision),
		})),
	};
}
export function displayEvent({ event: e, at, elapsed }: RecordEntry) {
	const base = { at, elapsed };
	switch (e.type) {
		case "start":
			return {
				...base,
				type: e.type,
				version: e.version,
				map: e.map,
				seeds: e.next.map((w) => publicUrl(w.url)),
			};
		case "acquired":
			return { ...base, type: e.type, item: displayItem(e.item) };
		case "discover":
			return {
				...base,
				type: e.type,
				url: publicUrl(e.url),
				edges: e.edges.map(displayEdge),
				gaps: e.gaps.map((g) => ({ url: publicUrl(g.url), reason: g.reason })),
			};
		case "robots":
			return { ...base, type: e.type, origin: e.origin, expires: e.expires };
		case "stop":
			return { ...base, type: e.type, reason: e.reason };
		default:
			return { ...base, ...e, url: publicUrl(e.url) };
	}
}
