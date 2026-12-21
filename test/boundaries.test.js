import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep, isAbsolute } from "node:path";
import { isBuiltin } from "node:module";
import test from "node:test";
import ts from "typescript";

const repo = resolve(import.meta.dirname, "..");
const root = resolve(repo, "src");
const extraction = resolve(root, "extraction");
const core = resolve(root, "core");
const conversion = resolve(repo, "extras/conversion");
const manifest = JSON.parse(
	readFileSync(resolve(repo, "package.json"), "utf8"),
);
const converters = JSON.parse(
	readFileSync(resolve(conversion, "package.json"), "utf8"),
);
const converterPackages = [
	converters.name,
	...Object.keys(converters.dependencies),
];

const offline =
	"Extraction is offline. Return candidate edges to the collector scheduler.";
const coreLayer =
	"Use modules in src/core. Keep application dependencies outside the fetch core.";
const conversionLayer = "Keep converter dependencies in extras/conversion.";
const transportLayer =
	"Use the fetch core for network access. Keep HTTP and DNS in their transport owners.";
const transportOwners = {
	http: ["core/request.ts"],
	https: ["core/request.ts"],
	http2: ["core/request.ts"],
	dns: ["core/policy.ts"],
	net: ["core/request.ts", "core/policy.ts"],
	tls: ["core/request.ts"],
	dgram: [],
	undici: [],
};
const httpTypeConsumers = new Set([
	"index.ts",
	"core/contracts.ts",
	"core/transfer.ts",
]);
const networkGlobals = new Set([
	"fetch",
	"WebSocket",
	"EventSource",
	"XMLHttpRequest",
]);
const offlineGlobals = new Set([...networkGlobals, "require", "process"]);

function within(directory, file) {
	const path = relative(directory, file);
	return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function moduleOrSubpath(spec, name) {
	return spec === name || spec.startsWith(`${name}/`);
}

function typeSpecifiers(bindings) {
	return (
		bindings &&
		"elements" in bindings &&
		bindings.elements.length > 0 &&
		bindings.elements.every((element) => element.isTypeOnly)
	);
}

function check(file, source) {
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const name = relative(root, file).replaceAll(sep, "/");
	const adapter = within(extraction, file);
	const fetchCore = within(core, file) || name === "index.ts";

	function fail(node, subject, diagnostic) {
		const { line, character } = tree.getLineAndCharacterOfPosition(
			node.getStart(tree),
		);
		assert.fail(
			`src/${name}:${line + 1}:${character + 1}: ${subject}. ${diagnostic}`,
		);
	}

	function checkModule(node, literal, typeOnly = false) {
		if (!literal || !ts.isStringLiteralLike(literal)) {
			fail(
				node,
				"Nonliteral module specifier",
				adapter
					? offline
					: "Use a literal module specifier so dependency boundaries can be checked.",
			);
		}
		const spec = literal.text;
		const local =
			spec.startsWith("./") || spec.startsWith("../") || isAbsolute(spec);
		const target = local ? resolve(dirname(file), spec) : null;
		const subject = `Dependency "${spec}"`;
		if (
			adapter &&
			spec !== "node:zlib" &&
			!(target && within(extraction, target))
		) {
			fail(node, subject, offline);
		}
		if (
			fetchCore &&
			!(name === "index.ts" && spec === "../package.json") &&
			((target && !within(core, target)) || (!target && !isBuiltin(spec)))
		)
			fail(node, subject, coreLayer);
		if (
			(target && within(conversion, target)) ||
			converterPackages.some((pkg) => moduleOrSubpath(spec, pkg))
		) {
			fail(node, subject, conversionLayer);
		}
		if (["module", "node:module"].includes(spec))
			fail(
				node,
				subject,
				"Use static ESM imports so module ownership is visible.",
			);
		const builtin = spec.replace(/^node:/, "").split("/")[0];
		if (Object.hasOwn(transportOwners, builtin)) {
			const allowedType =
				builtin === "http" && typeOnly && httpTypeConsumers.has(name);
			if (!allowedType && !transportOwners[builtin].includes(name)) {
				fail(node, subject, transportLayer);
			}
		}
	}

	function visit(node) {
		if (ts.isImportDeclaration(node)) {
			const clause = node.importClause;
			checkModule(
				node,
				node.moduleSpecifier,
				clause?.isTypeOnly ||
					(!clause?.name && typeSpecifiers(clause?.namedBindings)),
			);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
			checkModule(
				node,
				node.moduleSpecifier,
				node.isTypeOnly || typeSpecifiers(node.exportClause),
			);
		} else if (
			ts.isImportTypeNode(node) &&
			ts.isLiteralTypeNode(node.argument)
		) {
			checkModule(node, node.argument.literal, true);
		} else if (
			ts.isImportEqualsDeclaration(node) &&
			ts.isExternalModuleReference(node.moduleReference)
		) {
			checkModule(node, node.moduleReference.expression, node.isTypeOnly);
		} else if (ts.isCallExpression(node)) {
			const expression = node.expression;
			if (expression.kind === ts.SyntaxKind.ImportKeyword) {
				if (adapter) fail(node, "Dynamic import", offline);
				checkModule(node, node.arguments[0]);
			} else if (ts.isIdentifier(expression) && expression.text === "require") {
				checkModule(node, node.arguments[0]);
			}
		}

		if (adapter && ts.isIdentifier(node) && offlineGlobals.has(node.text)) {
			fail(node, `Use of "${node.text}"`, offline);
		}
		if (ts.isIdentifier(node) && networkGlobals.has(node.text)) {
			const parent = node.parent;
			const member =
				parent.name === node &&
				(ts.isPropertyAccessExpression(parent) ||
					ts.isMethodDeclaration(parent) ||
					ts.isPropertyAssignment(parent) ||
					ts.isMethodSignature(parent));
			if (!member) fail(node, `Use of "${node.text}"`, transportLayer);
		}
		if (
			(ts.isPropertyAccessExpression(node) ||
				ts.isElementAccessExpression(node)) &&
			ts.isIdentifier(node.expression) &&
			["globalThis", "global", "self"].includes(node.expression.text)
		) {
			const key = ts.isPropertyAccessExpression(node)
				? node.name
				: node.argumentExpression;
			const globals = adapter ? offlineGlobals : networkGlobals;
			if (
				(ts.isIdentifier(key) || ts.isStringLiteralLike(key)) &&
				globals.has(key.text)
			) {
				fail(node, `Use of "${key.text}"`, adapter ? offline : transportLayer);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
}

test("runtime source respects extraction, core, conversion and transport boundaries", () => {
	for (const name of readdirSync(root, { recursive: true })) {
		if (!name.endsWith(".ts")) continue;
		const file = resolve(root, name);
		check(file, readFileSync(file, "utf8"));
	}
});

test("runtime package does not install conversion dependencies", () => {
	for (const field of [
		"dependencies",
		"optionalDependencies",
		"peerDependencies",
	]) {
		for (const pkg of converterPackages) {
			assert.ok(
				!Object.hasOwn(manifest[field] ?? {}, pkg),
				`package.json ${field} includes "${pkg}". ${conversionLayer}`,
			);
		}
	}
});

function rejects(file, diagnostic, ...examples) {
	for (const source of examples) {
		assert.throws(
			() => check(resolve(root, file), `\n${source}`),
			(error) => {
				assert.ok(error.message.startsWith(`src/${file}:2:`), error.message);
				assert.ok(error.message.endsWith(diagnostic), error.message);
				return true;
			},
		);
	}
}

test("boundary diagnostics identify the source and correct dependency owner", () => {
	rejects(
		"extraction/adapter.ts",
		offline,
		'import http from "node:http"',
		'export * from "../index.js"',
		'type Input = import("../core/contracts.js").Input',
		'globalThis["fetch"](url)',
		'await import("node:fs")',
		"fetch(url)",
	);
	rejects(
		"core/contracts.ts",
		coreLayer,
		'import type { Job } from "../collector/index.js"',
	);
	rejects(
		"index.ts",
		coreLayer,
		'import other from "app-layer"',
		'export * from "./cli.js"',
	);
	rejects(
		"core/transfer.ts",
		coreLayer,
		'await import("@fugu-ai/agent-fetch/collector")',
	);
	rejects(
		"collector/store.ts",
		conversionLayer,
		'export { convert } from "../../extras/conversion/index.js"',
	);
	rejects("cli.ts", conversionLayer, 'await import("@mdream/js")');
	rejects(
		"tools.ts",
		conversionLayer,
		'import type { Result } from "@fugu-ai/agent-fetch-conversion"',
	);
	rejects(
		"collector/network.ts",
		transportLayer,
		'import http from "http"',
		'import type { IncomingMessage } from "node:http"',
		"await fetch(url)",
		"const send = fetch;",
		"pages.map(fetch)",
	);
	rejects(
		"core/request.ts",
		transportLayer,
		'export * from "node:dns/promises"',
	);
	rejects("core/transfer.ts", transportLayer, 'await import("node:https")');
	rejects(
		"core/contracts.ts",
		transportLayer,
		'import http = require("node:http")',
	);
	rejects(
		"index.ts",
		transportLayer,
		'import { request, type IncomingMessage } from "node:http"',
	);
});

test("CommonJS loaders cannot hide dependency ownership", () => {
	for (const [file, source] of [
		["index.ts", 'import {createRequire} from "node:module"'],
		["cli.ts", 'import {createRequire as load} from "node:module"'],
	])
		assert.throws(
			() => check(resolve(root, file), source),
			/static ESM imports/,
		);
});

test("approved dependencies work in each layer", () => {
	check(
		resolve(extraction, "adapter.ts"),
		`
		import { resolve } from "./edges.js";
		export type { Edge } from "./edges.js";
		import { gunzipSync } from "node:zlib";
	`,
	);
	check(resolve(core, "request.ts"), 'import https from "node:https"');
	check(resolve(core, "policy.ts"), 'import dns from "node:dns/promises"');
	check(
		resolve(core, "transfer.ts"),
		'type Message = import("node:http").IncomingMessage',
	);
	check(
		resolve(root, "index.ts"),
		'import { type IncomingMessage } from "node:http"',
	);
	check(
		resolve(root, "collector/network.ts"),
		'await import("../index.js"); await network.fetch(url)',
	);
	check(resolve(root, "cli.ts"), 'export { plan } from "./collector/index.js"');
});
