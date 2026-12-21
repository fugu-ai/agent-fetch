import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	plan,
	collect,
	inspect,
	verify,
	diff,
} from "@fugu-ai/agent-fetch/collector";

const origin = "https://example.org";
const config = { seeds: [origin], origins: [origin] };
function workspace(t) {
	const store = mkdtempSync(join(tmpdir(), "af-test-"));
	t.after(() => rmSync(store, { recursive: true, force: true }));
	return { store, run: "test" };
}
test("planning requires an explicit scope and validates every option", () => {
	assert.equal(plan(config).seeds[0], `${origin}/`);
	assert.deepEqual(plan({ ...config, directMedia: false }), plan(config));
	for (const bad of [
		{ directMedia: "yes" },
		{ proxy: "http://proxy.invalid" },
		{ origins: [] },
		{ seeds: [] },
		{ origins: ["https://elsewhere.org"] },
		{ maxRequests: 0 },
		{ maxDepth: -1 },
		{ maxFileBytes: 1.2 },
		{ sitemap: "yes" },
		{ maxRequest: 10 },
		{ origins: [`${origin}/docs`] },
		{ feeds: ["file:///tmp"] },
		{ robots: false },
	]) {
		assert.throws(() => plan({ ...config, ...bad }));
	}
});
test("pre-cancelled collection persists pending work without network or false completion", async (t) => {
	const job = workspace(t);
	const settings = { ...config, seeds: [`${origin}/?key=secret`] };
	const result = await collect(settings, {
		...job,
		signal: AbortSignal.abort(),
	});
	assert.equal(result.pending, 1);
	assert.equal(result.requests, 0);
	assert.equal(result.coverage, "PARTIAL");
	assert.deepEqual(inspect(job), result);
	assert.ok(!JSON.stringify(result).includes("secret"));
	assert.ok(
		!readFileSync(
			join(job.store, "runs", "test", "manifest.jsonl"),
			"utf8",
		).includes("secret"),
	);
	const checked = verify(job);
	assert.equal(checked.ok, true);
	assert.equal(checked.coverage, "PARTIAL");
	assert.equal(checked.pending, 1);
	assert.equal(checked.verifiedComplete, false);
	assert.equal(checked.checked, 0);
	await assert.rejects(collect(settings, job), /exists/);
	await assert.rejects(
		collect({ ...settings, maxDepth: 1 }, { ...job, resume: true }),
		/policy/,
	);
	await assert.rejects(collect(settings, { ...job, run: "../invalid" }));
});
test("unknown job and corrupted configuration fail explicitly", (t) => {
	const job = workspace(t);
	assert.throws(() => inspect(job));
	assert.throws(() => diff(job.store, "missing", "test"));
	writeFileSync(join(job.store, "collection.sqlite"), "broken");
	assert.throws(() => verify(job));
});
