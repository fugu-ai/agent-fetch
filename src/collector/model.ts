import { createHash } from "node:crypto";
import type { AccessGate, Edge } from "../extraction/index.js";
import type { RunPolicy as Policy } from "./config.js";

export type Coverage = "PARTIAL" | "UNKNOWN" | "COMPLETE";
export type Work = {
	url: string;
	kind: Edge["kind"] | "index";
	depth: number;
	progress?: Edge["progress"];
};
export type Gap = {
	url: string;
	reason: string;
	status?: number;
	gate?: AccessGate;
	conflicts?: string[];
	stage?: "discovery" | "acquisition";
};
export type Reference = Edge & {
	parent: string;
	reason?: string;
	decision: "queued" | "duplicate" | "outside" | "pruned" | "candidate";
};
export type Artifact = {
	mediaType?: string;
	contentType?: string;
	status?: number;
	retained?: false;
	page?: true;
	url: string;
	finalUrl: string;
	hash: string;
	bytes: number;
	fetchedAt: string;
	varies?: boolean;
	etag?: string;
	lastModified?: string;
	validated?: boolean;
	conflicts?: string[];
};
type Expansion = { edges: Reference[]; next: Work[] };
export type Event =
	| { type: "pace"; until: number }
	| { type: "resume" }
	| {
			type: "admission";
			url: string;
			purpose: string;
			hop: number;
			from?: string;
			redirectStatus?: number;
			decision: "approved" | "refused" | "deferred";
			reason?: string;
	  }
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
			redirectDecision?: "refused";
			cooldownOrigin?: string;
			nextAt?: number;
	  }
	| ({ type: "discover"; url: string; gaps: Gap[] } & Expansion)
	| { type: "acquired"; url: string; item: Artifact }
	| ({ type: "gap"; refused?: boolean } & Gap)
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
	constructor(private readonly legacy = false) {}
	readonly robots = new Map<string, Extract<Event, { type: "robots" }>>();
	readonly roots: Work[] = [];
	readonly outcomes = new Map<
		string,
		{
			state: "candidate" | "acquired" | "discovered" | "failed" | "refused";
			reason?: string;
		}
	>();
	readonly queue = new Map<string, Work>();
	readonly seen = new Map<string, Work>();
	// Key by requested URL. The final URL after redirects is retained on the edge.
	readonly children = new Map<string, string[]>();
	readonly items: Artifact[] = [];
	readonly edges: Reference[] = [];
	readonly gaps: Gap[] = [];
	private readonly documentHints = new Set<string>();
	readonly nextAt = new Map<string, number>();
	requests = 0;
	bytes = 0;
	elapsed = 0;
	sitemaps = 0;
	excludedEdges = 0;
	pacingUntil?: number;
	active?: Extract<Event, { type: "request" }>;
	stopped?: string;
	policy!: Policy;
	map = false;
	startedAt = "";
	updatedAt = "";
	apply({ event: e, elapsed, at }: RecordEntry) {
		this.pacingUntil = e.type === "pace" ? e.until : undefined;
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
				for (const origin of [new URL(e.url).origin, e.cooldownOrigin])
					if (origin)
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
			if (this.active || !this.queue.has(e.url))
				throw new Error("Invalid work transition");
			if (
				e.type === "acquired" &&
				(this.map ||
					e.item.url !== e.url ||
					(e.item.retained === false) !==
						(this.policy.operator?.retainOriginals === false) ||
					!validHash(e.item.hash) ||
					!Number.isSafeInteger(e.item.bytes) ||
					e.item.bytes <= 0 ||
					(e.item.page && !this.policy.single) ||
					e.item.bytes >
						(e.item.page
							? this.policy.maxPageBytes
							: this.policy.maxFileBytes) ||
					(!this.legacy && this.items.length >= this.policy.maxDocuments))
			)
				throw new Error("Invalid artifact");
			// Preserve what the old writer committed without treating an overrun as complete.
			if (
				this.legacy &&
				e.type === "acquired" &&
				this.items.length >= this.policy.maxDocuments
			)
				this.gaps.push({
					url: e.url,
					reason: "DOCUMENT_LIMIT",
					stage: "acquisition",
				});
			if (
				this.legacy &&
				e.type === "discover" &&
				!e.edges.length &&
				!e.gaps.length &&
				this.queue.get(e.url)?.kind === "page"
			)
				this.gaps.push({ url: e.url, reason: "EMPTY_LISTING" });
			this.queue.delete(e.url);
			if (e.type === "gap")
				this.outcomes.set(e.url, {
					state: e.refused ? "refused" : "failed",
					reason: e.reason,
				});
			else if (e.type === "discover")
				this.outcomes.set(e.url, {
					state: "discovered",
					reason: primaryReason(e.gaps),
				});
			else this.outcomes.set(e.url, { state: "acquired" });
			if (e.type === "acquired") {
				this.items.push(e.item);
			}
			if (e.type === "gap")
				this.gaps.push({
					url: e.url,
					reason: e.reason,
					...(e.status !== undefined && { status: e.status }),
					stage: e.stage,
					gate: e.gate,
					conflicts: e.conflicts,
				});
			if (e.type === "discover") {
				// A deduplicated download may arrive before or after a page was processed.
				if (this.documentHints.has(e.url))
					this.gaps.push({
						url: e.url,
						stage: "acquisition",
						reason: "EXPECTED_DOCUMENT",
					});
				this.children.set(
					e.url,
					e.edges
						.filter(
							(edge) =>
								edge.decision === "queued" || edge.decision === "duplicate",
						)
						.map((edge) => edge.url),
				);
				for (const edge of e.edges) {
					this.edges.push(edge);
					if (
						!this.map &&
						edge.kind === "document" &&
						edge.decision === "duplicate"
					) {
						const url =
							edge.url === edge.parent && !this.seen.has(edge.url)
								? e.url
								: edge.url;
						if (!this.documentHints.has(url)) {
							this.documentHints.add(url);
							if (this.outcomes.get(url)?.state === "discovered")
								this.gaps.push({
									url,
									stage: "acquisition",
									reason: "EXPECTED_DOCUMENT",
								});
						}
					}
					if (edge.decision === "outside") this.excludedEdges++;
				}
				for (const gap of e.gaps) this.gaps.push(gap);
			}
		}
		if (e.type === "start" || e.type === "discover") {
			for (const work of e.next) {
				if (this.seen.has(work.url)) {
					if (e.type === "start" && this.seen.get(work.url)?.kind !== work.kind)
						this.gaps.push({
							url: work.url,
							reason: "CONFLICTING_SOURCE_ROLES",
						});
					continue;
				}
				this.seen.set(work.url, work);
				if (this.map && work.kind === "document") {
					this.outcomes.set(work.url, { state: "candidate" });
					continue;
				}
				this.queue.set(work.url, work);
				if (work.kind === "sitemap") this.sitemaps++;
			}
		}
	}
	get mode(): "fetch" | "map" | "collect" {
		return this.policy.single ? "fetch" : this.map ? "map" : "collect";
	}
	get coverage(): Coverage {
		return this.queue.size || this.stopped ? "PARTIAL" : grade(this.gaps);
	}
}
function uncertain(reason: string) {
	return reason === "EMPTY_FEED" || reason === "EMPTY_LISTING";
}
function primaryReason(gaps: Gap[]) {
	const reasons = gaps.map((g) => g.reason).sort();
	return reasons.find((reason) => !uncertain(reason)) ?? reasons[0];
}
function outcome(s: State, url: string) {
	const value = s.outcomes.get(url);
	const state = value?.state ?? "pending";
	return { state, outcome: value?.reason ?? state };
}
function grade(gaps: Gap[]): Coverage {
	if (gaps.some((g) => !uncertain(g.reason))) return "PARTIAL";
	return gaps.length ? "UNKNOWN" : "COMPLETE";
}

export function publicScope(policy: Policy) {
	const {
		seeds,
		feeds,
		expectedSha256,
		operator: _operator,
		...limits
	} = policy;
	return {
		...limits,
		origins: [...policy.origins],
		documentOrigins: [...policy.documentOrigins],
		seeds: seeds.map(publicUrl),
		feeds: feeds.map(publicUrl),
		expectedSha256: Object.fromEntries(
			Object.entries(expectedSha256).map(([url, hash]) => [
				publicUrl(url),
				hash,
			]),
		),
	};
}

export function coverageIndex(s: State) {
	const problems = new Map<
		string,
		Map<string, Gap & { stage: NonNullable<Gap["stage"]> }>
	>();
	function add({ url, reason, stage, gate, conflicts, status }: Gap) {
		let reasons = problems.get(url);
		if (!reasons) {
			reasons = new Map();
			problems.set(url, reasons);
		}
		const phase =
			stage ??
			(s.policy.single || s.seen.get(url)?.kind === "document"
				? "acquisition"
				: "discovery");
		reasons.set(`${phase}/${reason}`, {
			url: publicUrl(url),
			stage: phase,
			...(gate && { gate }),
			...(conflicts && { conflicts }),
			...(status !== undefined && { status }),
			reason,
		});
	}
	for (const g of s.gaps) add(g);
	for (const url of s.queue.keys())
		add({ url, reason: s.stopped ?? "PENDING" });
	function assess(urls: Iterable<string>) {
		const evidence = [];
		let acquired = 0,
			pending = 0;
		for (const url of urls) {
			if (s.outcomes.get(url)?.state === "acquired") acquired++;
			if (s.queue.has(url)) pending++;
			const reasons = problems.get(url);
			if (!reasons) continue;
			for (const issue of reasons.values()) evidence.push(issue);
		}
		evidence.sort(
			(a, b) => a.url.localeCompare(b.url) || a.reason.localeCompare(b.reason),
		);
		return {
			coverage: grade(evidence),
			discovery: grade(evidence.filter((g) => g.stage === "discovery")),
			acquisition: s.map
				? null
				: grade(evidence.filter((g) => g.stage === "acquisition")),
			acquired,
			pending,
			evidence,
		};
	}
	return { overall: assess(s.seen.keys()), assess };
}
function coverageReport(s: State) {
	const { overall, assess } = coverageIndex(s);
	const sources = s.roots.map((w) => {
		// Follow duplicate references too, so every root sees shared failures.
		const reachable = new Set([w.url]);
		for (const parent of reachable)
			for (const child of s.children.get(parent) ?? []) reachable.add(child);
		return {
			url: publicUrl(w.url),
			kind: w.kind,
			...outcome(s, w.url),
			...assess(reachable),
		};
	});
	return { ...overall, sources };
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
		...(item.status !== undefined && { status: item.status }),
		...(item.retained === false && { retained: false as const }),
		...(item.mediaType && { mediaType: item.mediaType }),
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
		reason: e.reason,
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
		mode: s.mode,
		scope: publicScope(s.policy),
		...coverageReport(s),
		startedAt: s.startedAt,
		updatedAt: s.updatedAt,
		requests: s.requests,
		bytes: s.bytes,
		elapsedMs: s.elapsed,
		reservedBytes: s.active?.limit ?? 0,
		stoppedBy: s.stopped ?? null,
		gaps: s.gaps.map((g) => ({
			url: publicUrl(g.url),
			reason: g.reason,
			...(g.status !== undefined && { status: g.status }),
		})),
		items: s.items.map(displayItem),
		edges: s.edges.map((e) => ({
			...displayEdge(e),
			...(e.decision === "queued" || e.decision === "duplicate"
				? outcome(s, e.url)
				: { state: e.decision, outcome: e.decision }),
		})),
	};
}
export function displayEvent({ event: e, at, elapsed }: RecordEntry) {
	const base = { at, elapsed };
	switch (e.type) {
		case "pace":
			return { ...base, ...e };
		case "resume":
			return { ...base, type: e.type };
		case "admission":
			return {
				...base,
				...e,
				url: publicUrl(e.url),
				from: e.from && publicUrl(e.from),
			};
		case "start":
			return {
				...base,
				type: e.type,
				version: e.version,
				map: e.map,
				scope: publicScope(e.policy),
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
