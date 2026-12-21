// This is a bounded token reader for discovery, not a DOM or HTML sanitizer.
export type Attributes = Record<string, string>;
type Token =
	| { kind: "text"; text: string }
	| { kind: "start"; name: string; attrs: Attributes; empty: boolean }
	| { kind: "end"; name: string }
	| { kind: "invalid" };

const named = new Map(
	Object.entries({
		amp: "&",
		lt: "<",
		gt: ">",
		quot: '"',
		apos: "'",
		nbsp: "\u00a0",
	}),
);
function unescapeText(s: string) {
	return s.replace(
		/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,5});/g,
		(raw, key: string) => {
			if (!key.startsWith("#")) return named.get(key) ?? raw;
			const code =
				key[1] === "x"
					? Number.parseInt(key.slice(2), 16)
					: Number(key.slice(1));
			if (code > 0x10ffff || code === 0 || (code >= 0xd800 && code <= 0xdfff))
				return "\ufffd";
			return String.fromCodePoint(code);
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
			yield { kind: "text", text: unescapeText(source.slice(start, i)) };
			continue;
		}
		if (source.startsWith("<!--", i)) {
			i = source.indexOf("-->", i + 4);
			if (i < 0) {
				yield invalid;
				return;
			}
			i += 3;
			continue;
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
		if (closing) {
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
			attrs[key] ??= unescapeText(value);
			whitespace();
		}
		if (i >= n) {
			yield invalid;
			return;
		}
		const empty = source[i] === "/";
		i += empty ? 2 : 1;
		yield { kind: "start", name, attrs, empty };
		if (!xml && rawElements.has(name)) {
			const start = i;
			while (i < n) {
				i = source.indexOf("</", i);
				if (i < 0) break;
				const end = i + 2 + name.length;
				if (
					source.slice(i + 2, end).toLowerCase() === name &&
					(source[end] === ">" || space(source[end]))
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
