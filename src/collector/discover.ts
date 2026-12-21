import { readFileSync } from "node:fs";
import { mediaHint, matchesMedia } from "./media.js";
import { mime } from "../extraction/classify.js";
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
import { allowedPath } from "./operator.js";
import type { State, Event, Work, Gap, Reference, Artifact } from "./model.js";
import { Stage, intact } from "./store.js";
import type { Network } from "./network.js";

// Only disclose known media types. A server can embed arbitrary strings even
// in a syntactically valid subtype or parameter.
const mediaTypes = new Set([
	"application/atom+xml",
	"application/csv",
	"application/feed+json",
	"application/gzip",
	"application/json",
	"application/msword",
	"application/octet-stream",
	"application/pdf",
	"application/rss+xml",
	"application/rtf",
	"application/vnd.ms-excel",
	"application/vnd.ms-powerpoint",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"application/xhtml+xml",
	"application/xml",
	"application/zip",
	"text/csv",
	"text/html",
	"text/plain",
	"text/rtf",
	"text/tab-separated-values",
	"text/xml",
]);

export function seeds(p: Policy): Work[] {
	const work: Work[] = [];
	if (p.sitemap !== "only")
		for (const url of p.seeds)
			work.push({
				url,
				kind:
					isDocumentUrl(url) || (p.directMedia && mediaHint(url))
						? "document"
						: "page",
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
	let excluded = s.excludedEdges,
		eligible = s.edges.length - excluded;
	for (const edge of result.edges) {
		const ref: Reference = { ...edge, parent, decision: "queued" };
		if (
			p.directMedia &&
			(ref.kind === "page" || ref.method === "html") &&
			mediaHint(ref.url)
		)
			ref.kind = "document";
		const { url, kind } = ref;
		const u = new URL(url);
		const pageOrigin = p.origins.includes(u.origin);
		const documentOrigin = p.documentOrigins.includes(u.origin);
		const listing = kind === "sitemap" || kind === "feed";
		const doc = kind === "document" || (!pageOrigin && documentOrigin);
		const depth =
			kind === "sitemap"
				? work.depth + 1
				: work.kind === "sitemap"
					? 0
					: work.depth + 1;
		const outside =
			u.port || (!pageOrigin && (!documentOrigin || (p.operator && listing)));
		const deniedPath = p.operator && !allowedPath(p.operator, u);
		if (outside || deniedPath) {
			const reason = outside ? "OUT_OF_SCOPE" : "DENIED_URL";
			const withinExcludedBudget = excluded++ < p.maxEdges;
			if (!withinExcludedBudget) reasons.add("EXCLUDED_EDGE_LIMIT");
			if (kind !== "page" || deniedPath) reasons.add(reason);
			if (!withinExcludedBudget) continue;
			ref.decision = "outside";
			ref.reason = reason;
		} else if (eligible++ >= p.maxEdges) {
			reasons.add("EDGE_LIMIT");
			continue;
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
		edges.push(ref);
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
	preview?: (bytes: Buffer) => void,
): Promise<Event> {
	const p = s.policy;
	const { url } = work;
	let conflicts: string[] | undefined;
	function gap(reason: string, stage?: Gap["stage"]) {
		return {
			type: "gap" as const,
			url,
			reason,
			stage,
			...(conflicts && { conflicts }),
		};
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
	const unretained = p.operator?.retainOriginals === false;
	const previewLimit = preview ? (p.operator?.output.maxPreviewBytes ?? 0) : 0;
	// A UTF-8 scalar can require up to three bytes beyond the preview boundary.
	const captureBytes = previewLimit > 0 ? previewLimit + 3 : 0;
	let stage = new Stage(
		store,
		unretained ? Math.max(8192, captureBytes) : undefined,
	);
	try {
		const reuse =
			!unretained &&
			prior &&
			prior.finalUrl === url &&
			prior.varies === false &&
			!prior.validated &&
			(prior.etag || prior.lastModified) &&
			intact(store, prior)
				? prior
				: undefined;
		let response = await network.fetch(work, stage, reuse);
		if (response.status === 304) {
			if (unretained) return gap("UNMATCHED_304");
			if (
				reuse &&
				response.url === url &&
				response.redirects.length === 0 &&
				!response.headers.vary &&
				(!response.headers.etag || response.headers.etag === reuse.etag) &&
				(!response.headers["last-modified"] ||
					response.headers["last-modified"] === reuse.lastModified) &&
				intact(store, reuse)
			) {
				if (s.items.length >= p.maxDocuments)
					return gap("DOCUMENT_LIMIT", "acquisition");
				return {
					type: "acquired",
					url,
					item: {
						...reuse,
						validated: true,
						fetchedAt: response.fetchedAt,
						...(p.operator && { status: response.status }),
					},
				};
			}
			// A 304 cannot supply an original. Retry once, through normal admission and accounting.
			const previousStage = stage;
			stage = new Stage(store);
			previousStage.dispose();
			response = await network.fetch(work, stage);
			if (response.status === 304) return gap("UNMATCHED_304");
		}
		const { status, headers, url: finalUrl, fetchedAt } = response;
		const prefix = stage.prefix();
		const info = classifyResponse({
			url: finalUrl,
			status,
			headers,
			body: prefix,
		});
		if (info.conflicts.length) conflicts = info.conflicts;
		if (info.kind === "gate")
			return { ...gap(info.reason), refused: true, gate: info.gate };
		if (info.kind === "error") return gap(info.reason ?? "ACCESS_RESTRICTED");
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
		const mediaType =
			p.directMedia && work.kind === "document" ? mediaHint(url) : undefined;
		if (
			mediaType &&
			!matchesMedia(
				mediaType,
				headers["content-type"] ?? "",
				prefix,
				stage.size,
			)
		)
			return gap("MEDIA_TYPE_MISMATCH", "acquisition");
		const original = info.kind === "document" || mediaType;
		// A one-target plan publishes the page itself. Preserve document-only
		// scope and classification failures even when discovery is disabled.
		const singlePage = p.single && !original;
		if (singlePage) {
			if (documentOnly || conflicts)
				return gap(info.reason ?? "EXPECTED_DOCUMENT");
			if (stage.size > p.maxPageBytes) return gap("PAGE_LIMIT");
		}
		if (!listing && (original || p.single)) {
			if (s.map) return gap("UNEXPECTED_DOCUMENT");
			if ((!singlePage && stage.size > p.maxFileBytes) || !stage.size)
				return gap("INVALID_FILE_SIZE", "acquisition");
			if (s.items.length >= p.maxDocuments)
				return gap("DOCUMENT_LIMIT", "acquisition");
			const contentType = headers["content-type"];
			const reported = p.operator && contentType ? mime(contentType) : "";
			const publicMediaType =
				mediaType ??
				(mediaTypes.has(reported) ? reported : undefined) ??
				(p.operator && !contentType && info.kind === "html"
					? "text/html"
					: undefined);
			const item = stage.publish(
				{
					url,
					finalUrl,
					fetchedAt,
					conflicts: info.conflicts,
					...(publicMediaType && { mediaType: publicMediaType }),
					...(p.operator && { status, contentType }),
					...(singlePage && { page: true as const }),
					varies: !!headers.vary,
					etag: headers.etag,
					lastModified: headers["last-modified"],
				},
				p.expectedSha256[url],
			);
			if (!item) return gap("DIGEST_MISMATCH", "acquisition");
			if (unretained && preview) preview(stage.prefix(captureBytes));
			return { type: "acquired", url, item };
		}
		if (documentOnly) return gap(info.reason ?? "EXPECTED_DOCUMENT");
		if (stage.size > p.maxPageBytes) return gap("PAGE_LIMIT");
		const bytes = readFileSync(stage.path);
		const limits = {
			maxBytes: p.maxPageBytes,
			// Bound the parser separately. Scope is evaluated before charging eligible results.
			maxEdges: 20000,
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
