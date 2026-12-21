import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { base } from "./fixtures.mjs";

const fromRepo = (file) => new URL(`../../dist/${file}`, import.meta.url);
const fromExtraction = (file) => fromRepo(`extraction/${file}`);
const moduleFromSource = (source) =>
	`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const packageModule = (root, name) =>
	pathToFileURL(createRequire(resolve(root, "package.json")).resolve(name))
		.href;

const treeAdapter = `
const raw = new Set(["script", "style", "title", "textarea", "iframe", "xmp", "noembed", "noframes"]);
const voidElements = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
export function* tokens(source, mode = "html") {
	if (mode === "xml") {
		yield* originalTokens(source, mode);
		return;
	}
	const { root, invalid } = parseTree(source);
	const stack = [{ nodes: children(root), index: 0 }];
	while (stack.length) {
		const frame = stack.at(-1);
		if (frame.index === frame.nodes.length) {
			if (frame.name) yield { kind: "end", name: frame.name };
			stack.pop();
			continue;
		}
		const node = frame.nodes[frame.index++];
		if (isText(node)) {
			yield { kind: "text", text: textOf(node) };
			continue;
		}
		const name = nameOf(node)?.toLowerCase();
		if (!name || name === "template") continue;
		const empty = voidElements.has(name);
		yield { kind: "start", name, attrs: attrsOf(node), empty };
		if (empty) continue;
		const nodes = children(node);
		if (raw.has(name)) {
			if (name === "script" && mode === "scripts" && nodes.length)
				yield { kind: "text", text: nodes.map(textOf).join("") };
			yield { kind: "end", name };
		} else stack.push({ nodes, index: 0, name });
	}
	if (invalid) yield { kind: "invalid" };
}
`;

function htmlTokens(root, candidate) {
	const parse =
		candidate === "parse5"
			? `
	import { parseFragment } from ${JSON.stringify(packageModule(root, candidate))};
	function parseTree(source) {
		let invalid = false;
		const root = parseFragment(source, {
			onParseError(error) { invalid ||= error.code.startsWith("eof-in-"); }
		});
		return { root, invalid };
	}
	const children = (node) => node.childNodes ?? [];
	const isText = (node) => node.nodeName === "#text";
	const textOf = (node) => node.value;
	const nameOf = (node) => node.tagName;
	const attrsOf = (node) => Object.assign(Object.create(null), Object.fromEntries(node.attrs.map(a => [a.name, a.value])));
	`
			: `
	import { parseDocument } from ${JSON.stringify(packageModule(root, candidate))};
	const parseTree = (source) => ({ root: parseDocument(source), invalid: false });
	const children = (node) => node.children ?? [];
	const isText = (node) => node.type === "text";
	const textOf = (node) => node.data;
	const nameOf = (node) => ["tag", "script", "style"].includes(node.type) ? node.name : undefined;
	const attrsOf = (node) => Object.assign(Object.create(null), node.attribs);
	`;
	return moduleFromSource(`
		import { tokens as originalTokens } from ${JSON.stringify(fromExtraction("markup.js").href)};
		${parse}
		${treeAdapter}
	`);
}

function saxesTokens(root) {
	return moduleFromSource(`
	import { SaxesParser } from ${JSON.stringify(packageModule(root, "saxes"))};
	import { tokens as originalTokens } from ${JSON.stringify(fromExtraction("markup.js").href)};
	export function* tokens(source, mode = "html") {
		if (mode !== "xml") {
			yield* originalTokens(source, mode);
			return;
		}
		const parser = new SaxesParser({ xmlns: false });
		const rejectedDoctype = new Error("DOCTYPE rejected by audit adapter");
		let pending = [];
		const text = (text) => pending.push({ kind: "text", text });
		parser.on("text", text);
		parser.on("cdata", text);
		parser.on("doctype", () => { throw rejectedDoctype; });
		parser.on("opentag", ({ name, attributes }) => {
			pending.push({ kind: "start", name, attrs: attributes, empty: false });
		});
		parser.on("closetag", ({ name }) => pending.push({ kind: "end", name }));
		function* pump(write) {
			let invalid = false;
			try { write(); }
			catch { invalid = true; }
			yield* pending;
			pending = [];
			if (invalid) yield { kind: "invalid" };
			return invalid;
		}
		for (let i = 0; i < source.length; i += 4096) {
			if (yield* pump(() => parser.write(source.slice(i, i + 4096)))) return;
		}
		yield* pump(() => parser.close());
	}
	`);
}

function xmlDomTokens(root) {
	return moduleFromSource(`
	import { DOMParser } from ${JSON.stringify(packageModule(root, "@xmldom/xmldom"))};
	import { tokens as originalTokens } from ${JSON.stringify(fromExtraction("markup.js").href)};
	export function* tokens(source, mode = "html") {
		if (mode !== "xml") {
			yield* originalTokens(source, mode);
			return;
		}
		let document;
		try {
			document = new DOMParser({
				onError(_level, message) { throw new Error(message); },
			}).parseFromString(source, "application/xml");
		} catch {
			yield { kind: "invalid" };
			return;
		}
		if (document.doctype) {
			yield { kind: "invalid" };
			return;
		}
		const stack = [{ nodes: document.childNodes, index: 0 }];
		while (stack.length) {
			const frame = stack.at(-1);
			if (frame.index === frame.nodes.length) {
				if (frame.name) yield { kind: "end", name: frame.name };
				stack.pop();
				continue;
			}
			const node = frame.nodes.item(frame.index++);
			if (node.nodeType === 3 || node.nodeType === 4) {
				yield { kind: "text", text: node.data };
				continue;
			}
			if (node.nodeType !== 1) continue;
			const name = node.nodeName;
			const attrs = Object.create(null);
			for (let i = 0; i < node.attributes.length; i++) {
				const attr = node.attributes.item(i);
				attrs[attr.name] = attr.value;
			}
			yield { kind: "start", name, attrs, empty: false };
			stack.push({ nodes: node.childNodes, index: 0, name });
		}
	}
	`);
}

// Reuse built extraction and policy code. Redirect only the selected imports in
// an in-memory module so the regular build and production entry points stay intact.
function swapImports(file, replacements) {
	const original = fromExtraction(file);
	const source = readFileSync(original, "utf8");
	return moduleFromSource(
		source.replace(
			/from "(\.\/[^"]+)"/g,
			(_, relative) =>
				`from ${JSON.stringify(replacements[relative] ?? new URL(relative, original).href)}`,
		),
	);
}

function projection(result, fixture) {
	const { edges, gaps } = result;
	if ("count" in fixture.expected) return { count: edges.length, gaps };
	const paths = edges.map(({ url }) => url);
	if (!fixture.context) return { paths, gaps };
	const context = edges.map(({ text, heading, row, kind }) => [
		text ?? null,
		heading ?? null,
		row ?? null,
		kind,
	]);
	return { paths, gaps, context };
}

export async function makeOperation(family, candidate, root) {
	if (family === "robots") {
		const { parseRobots } = await import(fromExtraction("robots.js"));
		if (candidate === "current")
			return ({ input, paths }) => {
				const policy = parseRobots(input);
				return {
					allowed: paths.map(policy.allowed),
					delayMs: policy.crawlDelayMs,
					sitemaps: policy.sitemaps,
				};
			};
		const { default: parse } = await import(packageModule(root, candidate));
		return ({ input, paths }) => {
			// Preserve the production byte cap before invoking the candidate.
			if (Buffer.byteLength(input) > 4 * 1024 * 1024)
				return { allowed: paths.map(() => false), delayMs: 0, sitemaps: [] };
			const policy = parse(new URL("/robots.txt", base).href, input);
			return {
				allowed: paths.map((path) => policy.isAllowed(path, "agent-fetch")),
				delayMs: Math.ceil((policy.getCrawlDelay("agent-fetch") ?? 0) * 1000),
				sitemaps: policy.getSitemaps(),
			};
		};
	}
	if (family === "media") {
		const { matchesMedia } = await import(fromRepo("collector/media.js"));
		if (candidate === "current")
			return ({ input, type, header, total }) =>
				matchesMedia(type, header, input, total);
		const { mime } = await import(fromExtraction("classify.js"));
		const { fileTypeFromBuffer } = await import(packageModule(root, candidate));
		return async ({ input, type, header }) => {
			if (mime(header) !== type) return false;
			const detected = (await fileTypeFromBuffer(input))?.mime;
			return (detected === "audio/x-wav" ? "audio/wav" : detected) === type;
		};
	}
	const htmlTokenizer =
		candidate === "current" || family === "xml"
			? undefined
			: htmlTokens(root, candidate);
	let tokenizer = htmlTokenizer;
	if (candidate === "saxes") tokenizer = saxesTokens(root);
	if (candidate === "@xmldom/xmldom") tokenizer = xmlDomTokens(root);
	const tokenImport = tokenizer ? { "./markup.js": tokenizer } : {};
	if (family === "gate") {
		const gates = tokenizer ? swapImports("gates.js", tokenImport) : null;
		const { classifyResponse } = await import(
			gates
				? swapImports("classify.js", { "./gates.js": gates })
				: fromExtraction("classify.js")
		);
		return ({ input, status }) => {
			const result = classifyResponse({
				url: base,
				status: status ?? 200,
				body: Buffer.from(input),
				headers: { "content-type": "text/html" },
			});
			return result.kind === "gate" ? [result.gate, result.reason] : null;
		};
	}
	const html = htmlTokenizer
		? swapImports("html.js", tokenImport)
		: fromExtraction("html.js").href;
	if (family === "html") {
		const { extractLinks } = await import(html);
		return (fixture) =>
			projection(extractLinks(fixture.input, base, fixture.limits), fixture);
	}
	const { extractEmbedded, extractFeed, extractSitemap } = await import(
		tokenizer
			? swapImports("structured.js", { ...tokenImport, "./html.js": html })
			: fromExtraction("structured.js")
	);
	return (fixture) => {
		const extract =
			family === "embedded"
				? extractEmbedded
				: fixture.sitemap
					? extractSitemap
					: extractFeed;
		return projection(extract(fixture.input, base, fixture.limits), fixture);
	};
}
