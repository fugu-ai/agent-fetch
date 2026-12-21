import type { Edge } from "./edges.js";
import { tokens } from "./markup.js";

export interface Classification {
	kind: "html" | "feed" | "sitemap" | "document" | "gate" | "unknown" | "error";
	reason?: string;
	conflicts: string[];
}

type Response = {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	url: string;
	body: Uint8Array;
};

const extensions = new Map<string, string>();
for (const [format, list] of Object.entries({
	pdf: ["pdf"],
	zip: [
		"zip",
		"xlsx",
		"docx",
		"pptx",
		"xlsm",
		"docm",
		"pptm",
		"ods",
		"odt",
		"odp",
		"epub",
	],
	ole: ["doc", "xls", "ppt"],
	csv: ["csv", "tsv"],
	rtf: ["rtf"],
	gzip: ["gz", "tgz"],
}))
	for (const ext of list) extensions.set(ext, format);

function filenameFormat(name: string) {
	return extensions.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
}

function pathFormat(url: string) {
	try {
		return filenameFormat(new URL(url).pathname);
	} catch {
		return;
	}
}

export function isDocumentUrl(url: string) {
	return Boolean(pathFormat(url));
}

export function mime(value: string) {
	return value.split(";", 1)[0].trim().toLowerCase();
}

function mimeFormat(type: string) {
	switch (type) {
		case "application/pdf":
			return "pdf";
		case "text/csv":
		case "text/tab-separated-values":
		case "application/csv":
			return "csv";
		case "application/zip":
		case "application/x-zip-compressed":
			return "zip";
		case "application/msword":
		case "application/vnd.ms-excel":
		case "application/vnd.ms-powerpoint":
			return "ole";
		case "text/rtf":
		case "application/rtf":
			return "rtf";
		case "application/gzip":
		case "application/x-gzip":
			return "gzip";
	}
	if (
		type.startsWith("application/vnd.openxmlformats-officedocument.") ||
		type.startsWith("application/vnd.oasis.opendocument.") ||
		type.endsWith(".macroenabled.12")
	)
		return "zip";
}

export function linkKind(
	url: string,
	type = "",
	attachment = false,
): Edge["kind"] {
	const media = mime(type);
	if (attachment || mimeFormat(media) || isDocumentUrl(url)) return "document";
	if (
		[
			"application/atom+xml",
			"application/rss+xml",
			"application/feed+json",
			"application/json",
		].includes(media)
	)
		return "feed";
	return "page";
}

function passwordForm(text: string) {
	let inForm = false;
	for (const t of tokens(text)) {
		if (t.kind === "end" && t.name === "form") inForm = false;
		if (t.kind !== "start") continue;
		if (t.name === "form") inForm = true;
		if (
			inForm &&
			t.name === "input" &&
			t.attrs.type?.toLowerCase() === "password" &&
			!("disabled" in t.attrs)
		)
			return true;
	}
	return false;
}

// Require a media or filename hint *and* delimited text in the prefix.
// A URL suffix alone is not evidence that a server returned a table.
function delimited(text: string) {
	let quoted = false,
		delimiter = false;
	for (const c of text) {
		if (c === '"') quoted = !quoted;
		if (quoted) continue;
		if (c === "," || c === "\t" || c === ";") delimiter = true;
		if (c === "\n" || c === "\r") return delimiter;
	}
	return delimiter && !quoted;
}

function signature(bytes: Buffer) {
	if (/^%PDF-\d\.\d$/.test(bytes.subarray(0, 8).toString("latin1")))
		return "pdf";
	if (
		bytes[0] === 0x50 &&
		bytes[1] === 0x4b &&
		((bytes.length >= 30 && bytes[2] === 3 && bytes[3] === 4) ||
			(bytes.length >= 22 && bytes[2] === 5 && bytes[3] === 6))
	)
		return "zip";
	if (bytes.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1") return "ole";
	if (bytes.subarray(0, 5).toString("latin1") === "{\\rtf") return "rtf";
	if (
		bytes.length >= 10 &&
		bytes[0] === 0x1f &&
		bytes[1] === 0x8b &&
		bytes[2] === 8
	)
		return "gzip";
}

export function classifyResponse({
	url,
	status,
	headers,
	body,
}: Response): Classification {
	const conflicts: string[] = [];
	function result(
		kind: Classification["kind"],
		reason?: string,
	): Classification {
		return reason ? { kind, reason, conflicts } : { kind, conflicts };
	}
	function header(key: string) {
		const raw =
			headers[key] ??
			Object.entries(headers).find(([name]) => name.toLowerCase() === key)?.[1];
		return Array.isArray(raw) ? raw[0] : (raw ?? "");
	}
	if (status === 401) return result("gate", "LOGIN");
	if (status === 402) return result("gate", "PAYWALL");
	if (status === 451) return result("gate", "LEGAL_RESTRICTION");
	if (status === 403) return result("gate", "ACCESS_RESTRICTED");
	if (status < 200 || status >= 300 || [204, 205, 206].includes(status))
		return result("error", `HTTP_${status}`);
	const bytes = Buffer.from(body.subarray(0, 8192));
	const text = bytes.toString("utf8").trimStart();
	const media = mime(header("content-type"));
	const markup = text.startsWith("<");
	if (markup && passwordForm(text)) return result("gate", "PASSWORD_FORM");
	if (!bytes.length) return result("unknown", "EMPTY_BODY");
	const disposition = header("content-disposition").split(";");
	const filename = disposition
		.find((value) => value.trimStart().toLowerCase().startsWith("filename="))
		?.split("=")
		.slice(1)
		.join("=")
		.trim()
		.replace(/^["']|["']$/g, "");
	const declared = mimeFormat(media);
	const named = filename && filenameFormat(filename);
	const extension = pathFormat(url);
	const detected = signature(bytes);
	const expected = declared || named || extension;
	if (new Set([declared, named, extension, detected].filter(Boolean)).size > 1)
		conflicts.push("FORMAT_MISMATCH");
	if (detected) {
		if (media === "text/html" || media === "application/xhtml+xml")
			conflicts.push("DOCUMENT_AS_HTML");
		return conflicts.length
			? result("unknown", "CONFLICTING_FORMAT")
			: result("document");
	}
	if (markup) {
		for (const t of tokens(text, "xml")) {
			if (t.kind === "text" && !t.text.trim()) continue;
			if (t.kind === "start") {
				const local = t.name.split(":").at(-1);
				if (local === "sitemapindex" || local === "urlset")
					return result("sitemap");
				if (local === "rss" || local === "feed") return result("feed");
			}
			break;
		}
	}
	if (markup || media === "text/html" || media === "application/xhtml+xml") {
		if (expected || disposition[0].trim().toLowerCase() === "attachment") {
			conflicts.push("EXPECTED_DOCUMENT");
			return result("unknown", "HTML_INSTEAD_OF_DOCUMENT");
		}
		if (media.endsWith("xml") && media !== "application/xhtml+xml")
			return result("unknown", "UNSUPPORTED_XML");
		return result("html");
	}
	if (text.startsWith("{") || text.startsWith("[")) return result("feed");
	if (
		(declared === "csv" || named === "csv") &&
		!bytes.includes(0) &&
		delimited(text)
	)
		return conflicts.length
			? result("unknown", "CONFLICTING_FORMAT")
			: result("document");
	if (expected) conflicts.push("MISSING_SIGNATURE");
	return result("unknown", "UNRECOGNIZED_BODY");
}
