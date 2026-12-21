import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve, dirname } from "node:path";
import test from "node:test";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../src");
const extraction = resolve(root, "extraction");
const diagnostic =
	"Extraction is offline. Return candidate edges to the collector scheduler.";
function check(file, source) {
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	function visit(node) {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
			const spec = node.moduleSpecifier?.text;
			if (spec && spec !== "node:zlib") {
				const path = relative(extraction, resolve(dirname(file), spec));
				assert.ok(spec.startsWith(".") && !path.startsWith(".."), diagnostic);
			}
		}
		if (
			ts.isIdentifier(node) &&
			["fetch", "WebSocket", "require", "process", "EventSource"].includes(
				node.text,
			)
		)
			assert.fail(diagnostic);
		if (node.kind === ts.SyntaxKind.ImportKeyword) assert.fail(diagnostic);
		ts.forEachChild(node, visit);
	}
	visit(tree);
}
test("extraction has no application, file or network dependencies", () => {
	for (const name of readdirSync(extraction, { recursive: true })) {
		if (!name.endsWith(".ts")) continue;
		const file = resolve(extraction, name);
		check(file, readFileSync(file, "utf8"));
	}
});
test("boundary diagnostics direct adapter authors back to the scheduler", () => {
	const file = resolve(extraction, "adapter.ts");
	for (const example of [
		'import http from "node:http"',
		'export * from "../index.js"',
		"globalThis.fetch(url)",
		'await import("node:fs")',
		"fetch(url)",
	]) {
		assert.throws(() => check(file, example), /collector scheduler/);
	}
	check(
		file,
		'import {resolve} from "./edges.js"; const href = resolve(raw, base);',
	);
});
