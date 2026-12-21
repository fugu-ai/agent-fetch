import { readFileSync } from "node:fs";
import {
	classifyResponse,
	isDocumentUrl,
	decodeBody,
	extractLinks,
	extractEmbedded,
	extractFeed,
	extractSitemap,
	type Edge,
	type Extraction,
} from "../extraction/index.js";
import type { Policy } from "./config.js";
import { normalize } from "./config.js";
import type { State, Event, Work, Gap, Reference, Artifact } from "./model.js";
import { Stage, intact } from "./store.js";
import type { Network } from "./network.js";

export function seeds(p: Policy): Work[] {
	const work: Work[] = [];
	if (p.sitemap !== "only")
		for (const url of p.seeds)
			work.push({
				url,
				kind: isDocumentUrl(url) ? "document" : "page",
				depth: 0,
			});
	for (const url of p.feeds) work.push({ url, kind: "feed", depth: 0 });
	if (p.sitemap !== "skip")
		for (const origin of new Set(p.seeds.map((s) => new URL(s).origin)))
			work.push({ url: `${origin}/robots.txt`, kind: "index", depth: 0 });
	return work;
}

function expand(
	s: State,
	work: Work,
	parent: string,
	result: Extraction,
): Event {
	const p = s.policy;
	const next: Work[] = [],
		edges: Reference[] = [];
	const queued = new Set<string>();
	const reasons = new Set(result.gaps);
	let maps = s.sitemaps;
	for (const edge of result.edges) {
		if (edges.length + s.edges.length >= p.maxEdges) {
			reasons.add("EDGE_LIMIT");
			break;
		}
		const ref: Reference = { ...edge, parent, decision: "queued" };
		edges.push(ref);
		const { url, kind } = ref;
		const u = new URL(url);
		const doc =
			kind === "document" ||
			(!p.origins.includes(u.origin) && p.documentOrigins.includes(u.origin));
		const depth =
			kind === "sitemap"
				? work.depth + 1
				: work.kind === "sitemap"
					? 0
					: work.depth + 1;
		if (
			u.port ||
			(!p.origins.includes(u.origin) && !p.documentOrigins.includes(u.origin))
		) {
			ref.decision = "outside";
			ref.reason = "OUT_OF_SCOPE";
			if (kind !== "page") reasons.add("OUT_OF_SCOPE");
		} else if (s.map && doc) ref.decision = "candidate";
		else if (s.seen.has(url) || queued.has(url) || url === parent) {
			ref.decision = "duplicate";
			if (edge.method === "pagination") reasons.add("PAGINATION_INCOMPLETE");
		} else if (
			!doc &&
			(kind === "sitemap"
				? maps >= p.maxSitemaps || depth > p.maxSitemapDepth + 1
				: depth > p.maxDepth && kind !== "feed")
		) {
			ref.decision = "pruned";
			ref.reason = kind === "sitemap" ? "SITEMAP_LIMIT" : "DEPTH_LIMIT";
			reasons.add(ref.reason);
		} else {
			if (kind === "sitemap") maps++;
			queued.add(url);
			next.push({
				url,
				kind: doc ? "document" : kind,
				depth,
				...(edge.progress && { progress: edge.progress }),
			});
		}
	}
	const gaps: Gap[] = Array.from(reasons, (reason) => ({
		url: work.url,
		reason,
	}));
	return { type: "discover", url: work.url, edges, next, gaps };
}

export async function processWork(
	s: State,
	store: string,
	network: Network,
	work: Work,
	prior?: Artifact,
): Promise<Event> {
	const p = s.policy;
	const { url } = work;
	function gap(reason: string, stage?: Gap["stage"]): Event {
		return { type: "gap", url, reason, stage };
	}
	if (work.kind === "index") {
		const origin = new URL(url).origin;
		const rules = await network.rules(origin);
		const edges: Edge[] = [],
			gaps: string[] = [];
		const targets = rules.sitemaps.length
			? rules.sitemaps
			: [`${origin}/sitemap.xml`];
		for (const raw of targets) {
			try {
				edges.push({
					url: normalize(raw),
					raw,
					method: "robots",
					kind: "sitemap",
				});
			} catch {
				gaps.push("INVALID_SITEMAP");
			}
		}
		return expand(s, work, url, { edges, gaps });
	}
	if (work.kind === "document" && s.items.length >= p.maxDocuments)
		return gap("DOCUMENT_LIMIT", "acquisition");
	const stage = new Stage(store);
	try {
		const reuse =
			prior &&
			prior.finalUrl === url &&
			!prior.validated &&
			(prior.etag || prior.lastModified) &&
			intact(store, prior)
				? prior
				: undefined;
		const response = await network.fetch(work, stage, reuse);
		const { status, headers, url: finalUrl, fetchedAt } = response;
		if (
			status === 304 &&
			reuse &&
			finalUrl === url &&
			response.redirects.length === 0
		) {
			if (s.items.length >= p.maxDocuments)
				return gap("DOCUMENT_LIMIT", "acquisition");
			if (!intact(store, reuse)) return gap("MISSING_BLOB", "acquisition");
			return {
				type: "acquired",
				url,
				item: { ...reuse, validated: true, fetchedAt },
			};
		}
		const prefix = stage.prefix();
		const info = classifyResponse({
			url: finalUrl,
			status,
			headers,
			body: prefix,
		});
		if (info.kind === "gate" || info.kind === "error")
			return {
				type: "gap",
				url,
				refused: info.kind === "gate",
				reason: info.reason ?? "ACCESS_RESTRICTED",
			};
		if (status !== 200) return gap(`HTTP_${status}`);
		const listing = work.kind === "sitemap" || work.kind === "feed";
		const documentOnly =
			work.kind === "document" || !p.origins.includes(new URL(finalUrl).origin);
		if (listing && documentOnly) return gap("LISTING_OUT_OF_SCOPE");
		if (
			listing &&
			info.kind === "document" &&
			!(work.kind === "sitemap" && prefix[0] === 0x1f && prefix[1] === 0x8b)
		)
			return gap("EXPECTED_LISTING");
		if (!listing && info.kind === "document") {
			if (s.map) return gap("UNEXPECTED_DOCUMENT");
			if (stage.size > p.maxFileBytes || !stage.size)
				return gap("INVALID_FILE_SIZE", "acquisition");
			if (s.items.length >= p.maxDocuments)
				return gap("DOCUMENT_LIMIT", "acquisition");
			const item = stage.publish(
				{
					url,
					finalUrl,
					fetchedAt,
					conflicts: info.conflicts,
					etag: headers.etag,
					lastModified: headers["last-modified"],
				},
				p.expectedSha256[url],
			);
			if (!item) return gap("DIGEST_MISMATCH", "acquisition");
			return { type: "acquired", url, item };
		}
		if (documentOnly) return gap(info.reason ?? "EXPECTED_DOCUMENT");
		if (stage.size > p.maxPageBytes) return gap("PAGE_LIMIT");
		const bytes = readFileSync(stage.path);
		const limits = {
			maxBytes: p.maxPageBytes,
			maxEdges: p.maxEdges - s.edges.length,
		};
		if (work.kind === "sitemap" || info.kind === "sitemap")
			return expand(s, work, finalUrl, extractSitemap(bytes, finalUrl, limits));
		const text = decodeBody(bytes, headers["content-type"]);
		if (work.kind === "feed" || info.kind === "feed")
			return expand(
				s,
				work,
				finalUrl,
				extractFeed(text, finalUrl, limits, work.progress),
			);
		if (info.kind !== "html") return gap(info.reason ?? "UNSUPPORTED");
		const result = extractLinks(text, finalUrl, limits);
		if (p.embedded) {
			const extra = extractEmbedded(text, finalUrl, limits);
			for (const edge of extra.edges) result.edges.push(edge);
			result.gaps.push(...extra.gaps);
		}
		if (!result.edges.length && !result.gaps.length)
			result.gaps.push("EMPTY_LISTING");
		return expand(s, work, finalUrl, result);
	} finally {
		stage.dispose();
	}
}
