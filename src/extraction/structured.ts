import { gunzipSync } from "node:zlib";
import { linkKind, mime } from "./classify.js";
import {
	Collection,
	compact,
	type Edge,
	type Limits,
	maxReference,
	resolve,
} from "./edges.js";
import { decodeBody, htmlBase } from "./html.js";
import { tokens } from "./markup.js";

function pagination(
	c: Collection,
	raw: string,
	field: string,
	base = c.base,
	progress?: Edge["progress"],
) {
	if (!c.entry()) return;
	let url: string | undefined;
	if (raw.trim() && raw.length <= maxReference) {
		if (field === "next_cursor" || field === "next_page") {
			const next = new URL(c.base);
			const key = field === "next_cursor" ? "cursor" : "page";
			// Re-serializing the entire query can change encoding in unrelated parameters.
			const query = next.search ? next.search.slice(1).split("&") : [];
			const param = new URLSearchParams([[key, raw]]).toString();
			const index = query.findIndex((pair) =>
				new URLSearchParams(pair).has(key),
			);
			if (index < 0) query.push(param);
			else if (
				next.searchParams.getAll(key).length > 1 ||
				next.searchParams.get(key) === raw
			) {
				c.gap("PAGINATION_INCOMPLETE");
				return;
			} else query[index] = param;
			next.search = query.join("&");
			url = resolve(next.href, c.base);
		} else url = resolve(raw, base);
	}
	if (!url || url === resolve(c.base, c.base)) c.gap("PAGINATION_INCOMPLETE");
	else
		c.add({
			url,
			raw,
			field,
			kind: "feed",
			method: "pagination",
			...(progress && { progress }),
		});
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attachment(
	c: Collection,
	row: Record<string, unknown>,
	field: string,
	parentTitle?: string,
) {
	const raw = row.url;
	if (typeof raw !== "string") {
		c.gap("MALFORMED_FEED");
		return;
	}
	const title =
		typeof row.title === "string" ? compact(row.title) : parentTitle;
	const type =
		typeof row.mime_type === "string" ? compact(row.mime_type) : undefined;
	const meta: Omit<Edge, "raw" | "url"> = {
		kind: linkKind(resolve(raw, c.base) ?? "", type, parentTitle !== undefined),
		method: "json-feed",
		field,
	};
	if (title) meta.title = title;
	if (type) meta.type = type;
	c.reference(raw, meta);
}

function jsonFeed(value: unknown, c: Collection, previous?: Edge["progress"]) {
	if (!object(value) || !Array.isArray(value.items)) {
		c.gap("MALFORMED_FEED");
		return;
	}
	const rows = value.items;
	for (const [i, item] of rows.entries()) {
		if (!c.entry() || !c.record(1)) return;
		if (!object(item)) {
			c.gap("MALFORMED_FEED");
			continue;
		}
		if (item.url !== undefined) attachment(c, item, `items[${i}].url`);
		if (item.attachments === undefined) continue;
		if (!Array.isArray(item.attachments)) {
			c.gap("MALFORMED_FEED");
			continue;
		}
		for (const [j, file] of item.attachments.entries()) {
			if (!c.record(2)) return;
			if (!object(file)) c.gap("MALFORMED_FEED");
			else
				attachment(
					c,
					file,
					`items[${i}].attachments[${j}].url`,
					typeof item.title === "string" ? compact(item.title) : "",
				);
		}
	}
	const seen = (previous?.seen ?? 0) + rows.length;
	const total = typeof value.total === "number" ? value.total : previous?.total;
	if (
		total !== undefined &&
		(!Number.isSafeInteger(total) ||
			total < seen ||
			(previous?.total !== undefined && total !== previous.total))
	)
		c.gap("PAGINATION_INCOMPLETE");
	for (const field of ["next_url", "next_cursor", "next_page"]) {
		const next = value[field];
		if (next === undefined || next === null) continue;
		if (typeof next === "string" || typeof next === "number")
			pagination(c, String(next), field, c.base, { seen, total });
		else c.gap("PAGINATION_INCOMPLETE");
		return;
	}
	if (value.has_more === true || (total !== undefined && seen !== total))
		c.gap("PAGINATION_INCOMPLETE");
	else if (
		!c.candidates &&
		(rows.length > 0 || value.total !== 0) &&
		!c.result().gaps.length
	)
		c.gap("EMPTY_FEED");
}

function xmlEntries(text: string, c: Collection, map: boolean) {
	const path: { name: string; base: string }[] = [];
	let root = "";
	let payload = "";
	let capturing = false;
	let found = false;

	const malformed = map ? "MALFORMED_SITEMAP" : "MALFORMED_FEED";
	function close(name: string) {
		if (path.at(-1)?.name !== name) {
			c.stop(malformed);
			return;
		}
		if (capturing) {
			const raw = payload.trim();
			const kind =
				root === "sitemapindex"
					? "sitemap"
					: linkKind(resolve(raw, c.base) ?? "");
			if (!raw) c.gap(malformed);
			else
				c.reference(raw, {
					kind,
					method: map ? "sitemap" : "rss",
					field: name,
				});
			capturing = false;
			found = true;
		}
		if (map && path.length === 2 && !found) c.gap(malformed);
		path.pop();
	}
	for (const t of tokens(text, "xml")) {
		if (c.stopped) break;
		if (t.kind === "invalid") {
			c.stop(malformed);
			break;
		}
		if (t.kind === "text") {
			if (capturing) payload += t.text;
			else if (!path.length && t.text.trim()) c.stop(malformed);
			continue;
		}
		if (t.kind === "end") {
			close(t.name);
			continue;
		}
		if (!c.record(path.length + 1)) break;
		if (capturing) {
			c.stop(malformed);
			break;
		}
		const name = t.name;
		const containing = path.at(-1);
		const parent = containing?.name;
		if (!parent) {
			if (
				root ||
				!(map ? ["urlset", "sitemapindex"] : ["rss", "feed"]).includes(name)
			) {
				c.stop(malformed);
				break;
			}
			root = name;
		}
		const inherited = containing?.base ?? c.base;
		const xmlBase = root === "feed" ? t.attrs["xml:base"]?.trim() : undefined;
		const base = xmlBase ? resolve(xmlBase, inherited) : inherited;
		if (!base) {
			c.stop(malformed);
			break;
		}
		path.push({ name, base });
		if (parent && map) {
			if (path.length === 2) {
				if (name !== (root === "sitemapindex" ? "sitemap" : "url")) {
					c.stop(malformed);
					break;
				}
				if (!c.entry()) break;
				found = false;
			} else if (path.length === 3 && name === "loc") {
				if (found) {
					c.stop(malformed);
					break;
				}
				capturing = true;
				payload = "";
			}
		} else if (parent) {
			const item = parent === "item" || parent === "entry";
			const link = name === "link" || name === "atom:link";
			const rel = t.attrs.rel;
			if (
				link &&
				rel === "next" &&
				(parent === "feed" || parent === "channel")
			) {
				pagination(c, t.attrs.href ?? "", "href", base);
			} else if (item && link && root === "rss" && !t.attrs.href) {
				if (!c.entry()) break;
				capturing = true;
				payload = "";
			} else if (
				item &&
				(name === "enclosure" ||
					(link && (!rel || rel === "enclosure" || rel === "alternate")))
			) {
				if (!c.entry()) break;
				const field = name === "enclosure" ? "url" : "href";
				const raw = t.attrs[field] ?? "";
				const type = t.attrs.type;
				const kind = linkKind(
					resolve(raw, base) ?? "",
					type,
					name === "enclosure" || rel === "enclosure",
				);
				c.reference(
					raw,
					{
						kind,
						method: root,
						field,
						...(type ? { type: compact(type) } : {}),
					},
					base,
				);
			}
		}
		if (t.empty) close(name);
	}
	if (c.stopped) return;
	if (path.length || !root) c.gap(malformed);
	else if (!map && !c.candidates && !c.result().gaps.length)
		c.gap("EMPTY_FEED");
}

/** JSON Feed, RSS 2.0 and Atom. The caller tracks cycles spanning multiple pages. */
export function extractFeed(
	text: string,
	baseUrl: string,
	limits: Limits = {},
	previous?: Edge["progress"],
) {
	const c = new Collection(baseUrl, limits);
	if (!c.fits(text)) return c.result();
	const source = text.trimStart();
	if (source.startsWith("<")) xmlEntries(source, c, false);
	else {
		let data: unknown;
		try {
			data = JSON.parse(source);
		} catch {
			c.gap("MALFORMED_FEED");
			return c.result();
		}
		jsonFeed(data, c, previous);
	}
	return c.result();
}

export function extractSitemap(
	body: Uint8Array,
	baseUrl: string,
	limits: Limits = {},
) {
	const c = new Collection(baseUrl, limits);
	if (!c.fits(body)) return c.result();
	if (body[0] === 0x1f && body[1] === 0x8b) {
		try {
			body = gunzipSync(body, { maxOutputLength: c.limits.maxBytes });
		} catch (error) {
			c.gap(
				(error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
					? "BYTE_LIMIT"
					: "MALFORMED_SITEMAP",
			);
			return c.result();
		}
	}
	xmlEntries(decodeBody(body), c, true);
	return c.result();
}

function embeddedRecords(
	data: unknown,
	c: Collection,
	method: string,
	base: string,
) {
	function visit(
		value: unknown,
		field: string,
		depth: number,
		attachment: boolean,
	) {
		if (!c.record(depth)) return;
		if (Array.isArray(value)) {
			for (const [i, v] of value.entries()) {
				visit(v, `${field}[${i}]`, depth + 1, attachment);
				if (c.stopped) return;
			}
		} else if (object(value)) {
			for (const key in value) {
				if (!Object.hasOwn(value, key)) continue;
				const path = field ? `${field}.${key}` : key;
				if (path.length > 1024) {
					c.gap("FIELD_LIMIT");
					continue;
				}
				const child = value[key];
				const content = method === "json-ld" && key === "contentUrl";
				if (
					typeof child === "string" &&
					(content || (key === "url" && attachment))
				) {
					if (!c.entry()) return;
					c.reference(child, { kind: "document", method, field: path }, base);
				} else {
					const container =
						method === "json-ld"
							? ["distribution", "encoding", "associatedMedia"].includes(key)
							: key === "attachments";
					visit(child, path, depth + 1, container);
				}
				if (c.stopped) return;
			}
		}
	}
	visit(data, "", 0, false);
}

/** Read only JSON-LD media fields and the attachments[].url convention in __NEXT_DATA__. */
export function extractEmbedded(
	html: string,
	baseUrl: string,
	limits: Limits = {},
) {
	const c = new Collection(baseUrl, limits);
	if (!c.fits(html)) return c.result();
	const base = htmlBase(html, baseUrl);
	let method: string | undefined;
	for (const t of tokens(html, "scripts")) {
		if (c.stopped) break;
		if (t.kind === "start" && t.name === "script") {
			const type = mime(t.attrs.type ?? "");
			if (type === "application/ld+json") method = "json-ld";
			else if (type === "application/json" && t.attrs.id === "__NEXT_DATA__")
				method = "next-data";
		} else if (method && t.kind === "text") {
			let data: unknown;
			try {
				data = JSON.parse(t.text);
			} catch {
				c.gap("MALFORMED_EMBEDDED");
				method = undefined;
				continue;
			}
			embeddedRecords(data, c, method, base);
			method = undefined;
		}
	}
	if (method) c.gap("MALFORMED_EMBEDDED");
	return c.result();
}
