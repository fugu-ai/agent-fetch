import { linkKind } from "./classify.js";
import {
	Collection,
	compact,
	type Edge,
	type Limits,
	maxReference,
	resolve,
} from "./edges.js";
import { type Attributes, tokens } from "./markup.js";

function charset(type: string) {
	for (const param of type.split(";")) {
		const [key, value] = param.split("=");
		if (key.trim().toLowerCase() === "charset" && value)
			return value.trim().replace(/^["']|["']$/g, "");
	}
}

export function* charsetLabels(body: Uint8Array, contentType: string) {
	yield charset(contentType);
	const prefix = Buffer.from(body.subarray(0, 1024)).toString("latin1");
	for (const t of tokens(prefix)) {
		if (t.kind !== "start" || t.name !== "meta") continue;
		if (t.attrs.charset) yield t.attrs.charset;
		else if (t.attrs["http-equiv"]?.toLowerCase() === "content-type")
			yield charset(t.attrs.content ?? "");
	}
}

export function decodeBody(body: Uint8Array, contentType = "") {
	if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf)
		return new TextDecoder().decode(body);
	if (body[0] === 0xff && body[1] === 0xfe)
		return new TextDecoder("utf-16le").decode(body);
	if (body[0] === 0xfe && body[1] === 0xff)
		return new TextDecoder("utf-16be").decode(body);
	for (const label of charsetLabels(body, contentType)) {
		if (!label) continue;
		try {
			return new TextDecoder(label).decode(body);
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
		}
	}
	return new TextDecoder().decode(body);
}

export function htmlBase(html: string, base: string) {
	for (const t of tokens(html)) {
		if (t.kind === "start" && t.name === "base" && "href" in t.attrs)
			return resolve(t.attrs.href, base) ?? base;
	}
	return base;
}

function candidate(a: Attributes, base: string, collection: Collection) {
	const raw = a.href;
	const url = resolve(raw, base);
	if (!url) {
		if (raw.length > maxReference) collection.gap("REFERENCE_LIMIT");
		return;
	}
	const edge: Edge = {
		raw,
		url,
		kind: linkKind(url, a.type, "download" in a),
		method: "html",
	};
	if ("aria-label" in a) edge.ariaLabel = compact(a["aria-label"]);
	for (const name of ["title", "download", "type"] as const)
		if (name in a) edge[name] = compact(a[name]);
	return edge;
}

export function extractLinks(
	html: string,
	baseUrl: string,
	limits: Limits = {},
) {
	const result = new Collection(baseUrl, limits);
	if (!result.fits(html)) return result.result();
	const base = htmlBase(html, baseUrl);
	let anchor: Edge | undefined;
	let inHeading = false;
	let heading = "";
	type Row = { text: string; links: Edge[] };
	const tables: (Row | undefined)[] = [];
	let row: Row | undefined;
	let anchorRow: Row | undefined;
	function closeRow() {
		if (!row) return;
		if (row === anchorRow) anchor = undefined;
		if (row.text) for (const edge of row.links) edge.row = row.text;
		row = undefined;
	}
	for (const t of tokens(html)) {
		if (result.stopped) break;
		if (t.kind === "invalid") {
			result.gap("MALFORMED_HTML");
			break;
		}
		if (t.kind === "text") {
			if (inHeading && heading.length < 512)
				heading = compact(`${heading} ${t.text}`);
			if (row && row.text.length < 512)
				row.text = compact(`${row.text} ${t.text}`);
			if (anchor && (anchor.text?.length ?? 0) < 512)
				anchor.text = compact(`${anchor.text ?? ""} ${t.text}`);
			continue;
		}
		const start = t.kind === "start";
		if (start && !result.record(0)) break;
		if (t.name === "table") {
			if (start) {
				tables.push(row);
				row = undefined;
			} else {
				closeRow();
				row = tables.pop();
			}
		} else if (["tr", "thead", "tbody", "tfoot"].includes(t.name)) {
			closeRow();
			if (start && t.name === "tr") row = { text: "", links: [] };
		}
		if (["h1", "h2", "h3", "h4", "h5", "h6", "caption"].includes(t.name)) {
			if (start) heading = "";
			inHeading = start;
		}
		if (t.name === "a") anchor = undefined;
		if (!start || !("href" in t.attrs)) continue;
		if (t.name !== "a" && t.name !== "area" && t.name !== "link") continue;
		if (t.name === "link") {
			const rel = (t.attrs.rel ?? "").toLowerCase().split(/\s+/);
			if (
				!rel.includes("next") &&
				!(rel.includes("alternate") && linkKind("", t.attrs.type) === "feed")
			)
				continue;
		}
		if (!result.entry()) break;
		const edge = candidate(t.attrs, base, result);
		if (!edge) continue;
		if (heading) edge.heading = heading;
		if (t.name === "a") {
			anchor = edge;
			anchorRow = row;
		}
		const before = result.edges.length;
		result.add(edge);
		if (result.edges.length > before) row?.links.push(edge);
	}
	closeRow();
	while (tables.length) {
		row = tables.pop();
		closeRow();
	}
	return result.result();
}
