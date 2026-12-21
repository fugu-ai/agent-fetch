export interface Edge {
	url: string;
	raw: string;
	kind: "page" | "document" | "feed" | "sitemap";
	method: string;
	text?: string;
	title?: string;
	ariaLabel?: string;
	download?: string;
	type?: string;
	heading?: string;
	row?: string;
	field?: string;
	/** Cumulative row evidence for the next JSON page. */
	progress?: { seen: number; total?: number };
}

export interface Extraction {
	edges: Edge[];
	gaps: string[];
}

export interface Limits {
	/** Limit both compressed input and expanded bytes. */
	maxBytes?: number;
	/** Raw entries examined, before filtering. */
	maxEntries?: number;
	/** Edges returned, after filtering. */
	maxEdges?: number;
	maxDepth?: number;
	maxRecords?: number;
	filter?: (edge: Edge) => boolean;
}

export const defaultBytes = 4 * 1024 * 1024;
export const maxReference = 8192;

export function resolve(raw: string, base: string) {
	if (
		!raw.trim() ||
		raw.trimStart().startsWith("#") ||
		raw.length > maxReference
	)
		return;
	try {
		const url = new URL(raw, base);
		if (
			!["https:", "http:"].includes(url.protocol) ||
			url.username ||
			url.password ||
			url.href.length > maxReference
		)
			return;
		url.hash = "";
		return url.href;
	} catch {
		return;
	}
}

export function compact(text: string) {
	return text.slice(0, 512).split(/\s+/).filter(Boolean).join(" ");
}

export class Collection {
	readonly limits;
	readonly edges: Edge[] = [];
	private readonly gaps = new Set<string>();
	private records = 0;
	private entries = 0;
	candidates = 0;
	stopped = false;

	constructor(
		readonly base: string,
		options: Limits,
	) {
		this.limits = {
			maxBytes: options.maxBytes ?? defaultBytes,
			maxEntries: options.maxEntries ?? 20000,
			maxEdges: options.maxEdges ?? 5000,
			maxDepth: options.maxDepth ?? 32,
			maxRecords: options.maxRecords ?? 50000,
			filter: options.filter,
		};
		for (const [key, value] of Object.entries(this.limits)) {
			if (
				key !== "filter" &&
				(!Number.isSafeInteger(value) || Number(value) < 0)
			)
				throw new RangeError(`Invalid ${key}`);
		}
		if (this.limits.maxDepth > 256) throw new RangeError("Invalid maxDepth");
		if (base.length > maxReference) throw new RangeError("Invalid base URL");
		new URL(base);
	}
	gap(reason: string) {
		this.gaps.add(reason);
	}
	stop(reason: string) {
		this.gap(reason);
		this.stopped = true;
	}
	fits(body: string | Uint8Array) {
		if (Buffer.byteLength(body) > this.limits.maxBytes) this.stop("BYTE_LIMIT");
		return !this.stopped;
	}
	record(depth: number) {
		if (++this.records > this.limits.maxRecords) this.stop("RECORD_LIMIT");
		if (depth > this.limits.maxDepth) this.stop("DEPTH_LIMIT");
		return !this.stopped;
	}
	entry() {
		if (++this.entries > this.limits.maxEntries) this.stop("ENTRY_LIMIT");
		return !this.stopped;
	}
	add(edge: Edge) {
		if (this.stopped) return;
		this.candidates++;
		if (this.limits.filter?.(edge) === false) return;
		if (this.edges.length >= this.limits.maxEdges) this.stop("EDGE_LIMIT");
		else this.edges.push(edge);
	}
	reference(raw: string, meta: Omit<Edge, "raw" | "url">, base = this.base) {
		const url = resolve(raw, base);
		if (!url) this.gap("INVALID_REFERENCE");
		else this.add({ ...meta, url, raw });
	}
	result(): Extraction {
		return { edges: this.edges, gaps: [...this.gaps] };
	}
}
