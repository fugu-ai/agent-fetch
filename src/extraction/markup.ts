import { htmlEntities } from "./html-entities.js";

// This is a bounded token reader for discovery, not a DOM or HTML sanitizer.
export type Attributes = Record<string, string>;
type Token =
	| { kind: "text"; text: string }
	| { kind: "start"; name: string; attrs: Attributes; empty: boolean }
	| { kind: "end"; name: string }
	| { kind: "invalid"; element?: string };

// DTDs are rejected by the scanner, so only XML's five predefined names exist.
const xmlNamed = new Map(
	Object.entries({
		amp: "&",
		lt: "<",
		gt: ">",
		quot: '"',
		apos: "'",
	}),
);

function xmlCharacter(key: string) {
	if (!key.startsWith("#")) return xmlNamed.get(key);
	const hex = key[1] === "x";
	const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
	// XML 1.0 Char production.
	if (
		code === 9 ||
		code === 10 ||
		code === 13 ||
		(code >= 0x20 && code <= 0xd7ff) ||
		(code >= 0xe000 && code <= 0xfffd) ||
		(code >= 0x10000 && code <= 0x10ffff)
	)
		return String.fromCodePoint(code);
}

function unescapeXml(text: string) {
	let start = text.indexOf("&");
	if (start < 0) return text;
	// Match at each ampersand and stop immediately on a malformed reference.
	const reference = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/y;
	let decoded = "";
	let offset = 0;
	while (start >= 0) {
		reference.lastIndex = start;
		const match = reference.exec(text);
		if (!match) return undefined;
		const value = xmlCharacter(match[1]);
		if (value === undefined) return undefined;
		decoded += text.slice(offset, start) + value;
		offset = reference.lastIndex;
		start = text.indexOf("&", offset);
	}
	return decoded + text.slice(offset);
}

// The HTML numeric reference replacements for 0x80–0x9f.
const controlReplacements = [
	0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030,
	0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d,
	0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e,
	0x178,
];

function unescapeHtml(s: string, attribute = false) {
	if (!s.includes("&")) return s;
	return s.replace(
		/&(?:#(?:[xX][0-9a-fA-F]+|[0-9]+);?|[a-zA-Z][a-zA-Z0-9]{0,30};?)/g,
		(raw, offset: number) => {
			const key = raw.slice(1);
			if (key[0] === "#") {
				const hex = key[1] === "x" || key[1] === "X";
				const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
				if (code > 0x10ffff || code === 0 || (code >= 0xd800 && code <= 0xdfff))
					return "\ufffd";
				return String.fromCodePoint(controlReplacements[code - 0x80] ?? code);
			}
			for (let length = key.length; length > 0; length--) {
				const name = key.slice(0, length);
				if (!Object.hasOwn(htmlEntities, name)) continue;
				const following = s[offset + 1 + length] ?? "";
				if (attribute && !name.endsWith(";") && /[a-zA-Z0-9=]/.test(following))
					return raw;
				return htmlEntities[name] + key.slice(length);
			}
			return raw;
		},
	);
}

const space = (c: string) =>
	c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f";
const rawElements = new Set([
	"script",
	"style",
	"title",
	"textarea",
	"iframe",
	"xmp",
	"noembed",
	"noframes",
]);
const invalid = { kind: "invalid" } as const;

export function* tokens(
	source: string,
	mode: "html" | "xml" | "scripts" = "html",
): Generator<Token> {
	let templates = 0;
	for (const token of scanTokens(source, mode)) {
		if (token.kind === "invalid") {
			yield token;
			return;
		}
		if (mode !== "xml" && "name" in token && token.name === "template") {
			if (token.kind === "start") templates++;
			else if (templates) templates--;
		} else if (!templates) yield token;
	}
	if (templates) yield invalid;
}

function* scanTokens(
	source: string,
	mode: "html" | "xml" | "scripts",
): Generator<Token> {
	const xml = mode === "xml";
	let i = 0;
	const n = source.length;
	const commentEnd = /--!?>/g;
	function whitespace() {
		while (space(source[i])) i++;
	}
	function readName() {
		const start = i;
		while (i < n && !space(source[i]) && !"/=><".includes(source[i])) i++;
		const name = source.slice(start, i);
		return xml ? name : name.toLowerCase();
	}
	while (i < n) {
		if (source[i] !== "<") {
			const start = i;
			const end = source.indexOf("<", i);
			i = end < 0 ? n : end;
			const text = source.slice(start, i);
			const decoded = xml ? unescapeXml(text) : unescapeHtml(text);
			if (decoded === undefined) {
				yield invalid;
				return;
			}
			yield { kind: "text", text: decoded };
			continue;
		}
		if (source.startsWith("<!--", i)) {
			commentEnd.lastIndex = i + 4;
			if (xml) {
				i = source.indexOf("-->", i + 4);
				if (i >= 0) {
					i += 3;
					continue;
				}
			} else if (source[i + 4] === ">" || source.startsWith("->", i + 4)) {
				i += source[i + 4] === ">" ? 5 : 6;
				continue;
			} else if (commentEnd.test(source)) {
				i = commentEnd.lastIndex;
				continue;
			}
			yield invalid;
			return;
		}
		if (xml && source.startsWith("<![CDATA[", i)) {
			const end = source.indexOf("]]>", i + 9);
			if (end < 0) {
				yield invalid;
				return;
			}
			yield { kind: "text", text: source.slice(i + 9, end) };
			i = end + 3;
			continue;
		}
		if (source[i + 1] === "!" || source[i + 1] === "?") {
			if (xml && source[i + 1] === "!") {
				yield invalid;
				return;
			}
			const marker = xml ? "?>" : ">";
			i = source.indexOf(marker, i + 2);
			if (i < 0) {
				yield invalid;
				return;
			}
			i += marker.length;
			continue;
		}
		i++;
		const closing = source[i] === "/";
		if (closing) i++;
		if (!xml && !/[a-zA-Z]/.test(source[i] ?? "")) {
			yield { kind: "text", text: closing ? "</" : "<" };
			continue;
		}
		const name = readName();
		if (!name || name.length > 256) {
			yield invalid;
			return;
		}
		whitespace();
		if (closing && xml) {
			if (source[i] !== ">") {
				yield invalid;
				return;
			}
			i++;
			yield { kind: "end", name };
			continue;
		}
		const attrs: Attributes = Object.create(null);
		let count = 0;
		while (i < n && source[i] !== ">" && !source.startsWith("/>", i)) {
			if (!xml && source[i] === "/") {
				i++;
				whitespace();
				continue;
			}
			const key = readName();
			if (!key || ++count > 256 || key.length > 256) {
				yield invalid;
				return;
			}
			whitespace();
			let value = "";
			if (source[i] === "=") {
				i++;
				whitespace();
				const quote = source[i];
				if (quote === '"' || quote === "'") {
					const end = source.indexOf(quote, i + 1);
					if (end < 0) {
						yield invalid;
						return;
					}
					value = source.slice(i + 1, end);
					i = end + 1;
				} else if (!xml) {
					const start = i;
					while (i < n && !space(source[i]) && source[i] !== ">") i++;
					value = source.slice(start, i);
				} else {
					yield invalid;
					return;
				}
			} else if (xml) {
				yield invalid;
				return;
			}
			if (xml && (key in attrs || value.includes("<"))) {
				yield invalid;
				return;
			}
			if (!closing && !(key in attrs)) {
				const decoded = xml ? unescapeXml(value) : unescapeHtml(value, true);
				if (decoded === undefined) {
					// Retain only the element name for routing. Never expose invalid attributes.
					yield { kind: "invalid", element: name };
					return;
				}
				attrs[key] = decoded;
			}
			whitespace();
		}
		if (i >= n) {
			yield invalid;
			return;
		}
		const empty = source[i] === "/";
		i += empty ? 2 : 1;
		if (closing) {
			yield { kind: "end", name };
			continue;
		}
		yield { kind: "start", name, attrs, empty };
		if (!xml && rawElements.has(name)) {
			const start = i;
			while (i < n) {
				i = source.indexOf("</", i);
				if (i < 0) break;
				const end = i + 2 + name.length;
				if (
					source.slice(i + 2, end).toLowerCase() === name &&
					(source[end] === ">" || source[end] === "/" || space(source[end]))
				)
					break;
				i += 2;
			}
			if (i < 0 || i >= n) {
				yield invalid;
				return;
			}
			if (name === "script" && mode === "scripts")
				yield { kind: "text", text: source.slice(start, i) };
		}
	}
}
