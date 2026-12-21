import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const base = "https://example.org/notes/";
const input =
	'<base href="../downloads/"><a href="annual.pdf?token=secret">Annual</a><script type="application/ld+json">{"contentUrl":"/audio.zip"}</script><script>throw Error("never run")</script>';
function cli(args, data) {
	return spawnSync(process.execPath, ["dist/cli.js", ...args], {
		input: data,
		encoding: "utf8",
		timeout: 10000,
	});
}
test("saved HTML can be inspected offline with an explicit source URL", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "af-import-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "saved.html");
	writeFileSync(file, input);
	const r = cli(["extract", "--file", file, "--base", base]);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(!r.stdout.includes(dir) && !r.stdout.includes("secret"));
	const data = JSON.parse(r.stdout);
	assert.equal(data.source, base);
	assert.equal(data.sha256.length, 64);
	assert.equal(data.edges.length, 2);
	assert.equal(new URL(data.edges[0].url).pathname, "/downloads/annual.pdf");
	assert.equal(data.edges[1].url, "https://example.org/audio.zip");
	const stdin = cli(["extract", "--file", "-", "--base", base], input);
	assert.deepEqual(JSON.parse(stdin.stdout), data);
});
test("local extraction rejects oversized input and invalid web bases", () => {
	const args = ["extract", "--file", "-", "--base"];
	assert.equal(cli([...args, "file:///home/index.html"], input).status, 1);
	assert.equal(cli([...args, base], "x".repeat(4 * 1024 * 1024 + 1)).status, 1);
});
test("link text and title do not echo URL query values", () => {
	const out = cli(
		["extract", "--file", "-", "--base", base],
		'<a href="/x?a=secret" title="/x?a=secret">https://example.org/x?a=secret</a>',
	);
	assert.equal(out.status, 0);
	assert.ok(!out.stdout.includes("secret"));
});

test("one-URL plans derive only the selected origin and reject ambiguous policy", () => {
	const r = cli(["plan", "--url", `${base}?q=secret`]);
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout).origins, ["https://example.org"]);
	assert.ok(!r.stdout.includes("secret"));
	assert.equal(
		cli(["plan", "--url", base, "--config", "other.json"]).status,
		1,
	);
});
