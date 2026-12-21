import type { Edge } from "./edges.js";
import { bodyGate, type AccessGate } from "./gates.js";
import { tokens } from "./markup.js";

export type Classification = { conflicts: string[] } & (
	| { kind: "gate"; gate: AccessGate; reason: string }
	| {
			kind: "html" | "feed" | "sitemap" | "document" | "unknown" | "error";
			gate?: never;
			reason?: string;
	  }
);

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
		kind: Exclude<Classification["kind"], "gate">,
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
	const bytes = Buffer.from(body.subarray(0, 8192));
	const text = bytes.toString("utf8").trimStart();
	const media = mime(header("content-type"));
	const markup = text.startsWith("<");
	const htmlMedia = media === "text/html" || media === "application/xhtml+xml";
	const invalidStatus =
		status < 200 || status >= 300 || [204, 205, 206].includes(status);

	// Specific protocol evidence wins over a generic restriction or body hints.
	let protocolGate: readonly [AccessGate, string] | undefined;
	if (status === 401 || (status === 403 && header("www-authenticate").trim()))
		protocolGate = ["login", "LOGIN"];
	else if (status === 451) protocolGate = ["uncertain", "LEGAL_RESTRICTION"];
	else if (status === 402) protocolGate = ["paywall", "PAYWALL"];
	else if (
		(!invalidStatus || [403, 429, 503].includes(status)) &&
		header("cf-mitigated").trim().toLowerCase() === "challenge"
	)
		protocolGate = ["challenge", "BOT_CHALLENGE"];
	const restriction = status === 403 ? "ACCESS_RESTRICTED" : undefined;
	const scanGate =
		markup && (!invalidStatus || restriction || [429, 503].includes(status));
	if (invalidStatus && !protocolGate && !restriction && !scanGate)
		return result("error", `HTTP_${status}`);
	if (!bytes.length && !protocolGate && !restriction)
		return result("unknown", "EMPTY_BODY");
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
	if (detected && htmlMedia) conflicts.push("DOCUMENT_AS_HTML");
	const expectedDocument =
		expected || disposition[0].trim().toLowerCase() === "attachment";
	const htmlInsteadOfDocument =
		!detected && (markup || htmlMedia) && expectedDocument;
	const gateResult = (gate: AccessGate, reason: string): Classification => {
		if (htmlInsteadOfDocument && bytes.length)
			conflicts.push("EXPECTED_DOCUMENT");
		return { kind: "gate", gate, reason, conflicts };
	};
	if (protocolGate) return gateResult(...protocolGate);

	let xmlKind: "sitemap" | "feed" | undefined;
	if (markup) {
		for (const t of tokens(text, "xml")) {
			if (t.kind === "text" && !t.text.trim()) continue;
			const element =
				t.kind === "start"
					? t.name
					: t.kind === "invalid"
						? t.element
						: undefined;
			if (element) {
				const local = element.split(":").at(-1);
				if (local === "sitemapindex" || local === "urlset") xmlKind = "sitemap";
				if (local === "rss" || local === "feed") xmlKind = "feed";
			}
			break;
		}
	}
	const evidence = scanGate && !xmlKind ? bodyGate(text, url) : undefined;
	if (evidence) return gateResult(...evidence);
	if (restriction) return gateResult("uncertain", restriction);
	if (invalidStatus) return result("error", `HTTP_${status}`);

	if (detected) {
		return conflicts.length
			? result("unknown", "CONFLICTING_FORMAT")
			: result("document");
	}
	if (xmlKind) return result(xmlKind);
	if (markup || htmlMedia) {
		if (htmlInsteadOfDocument) {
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
