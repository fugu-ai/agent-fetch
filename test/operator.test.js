import assert from "node:assert/strict";
import test from "node:test";
import {
	allowedPath,
	operatorPolicy,
	taskPlan,
} from "../dist/collector/operator.js";

const origin = "https://example.org";
const documents = "https://files.example.org";
const config = {
	version: 1,
	store: "private-store",
	origins: [origin],
	documentOrigins: [documents],
};

test("operator identity captures canonical effective policy and transport", () => {
	const input = {
		...config,
		origins: ["HTTPS://EXAMPLE.ORG:443/", origin],
		httpcloak: true,
		paths: { [`${origin}/`]: ["/filings", "/%66ilings"] },
	};
	const policy = operatorPolicy(input);
	const explicit = operatorPolicy({
		...config,
		...policy.limits,
		aggregate: {},
		httpcloak: { ...policy.settings.httpcloak },
		paths: { [origin]: ["/filings"] },
		disclosure: { urls: false, origins: false },
		output: { ...policy.output },
		retainOriginals: true,
	});
	assert.deepEqual(policy, explicit);
	assert.match(policy.id, /^[0-9a-f]{64}$/);
	assert.notEqual(
		policy.id,
		operatorPolicy({ ...input, httpcloak: { tlsOnly: true } }).id,
	);
	assert.notEqual(policy.id, operatorPolicy({ ...input, maxBytes: 1 }).id);
	assert.deepEqual(policy.aggregate, { maxRequests: null, maxBytes: null });
	assert.deepEqual(
		operatorPolicy({ ...config, aggregate: { maxRequests: 0 } }).aggregate,
		{ maxRequests: 0, maxBytes: null },
	);
	input.origins.push("https://outside.example.org");
	input.paths[`${origin}/`].push("/outside");
	assert.deepEqual(policy.settings.origins, [origin]);
	assert.deepEqual(policy.paths[origin], ["/filings"]);
	assert.throws(() => policy.paths[origin].push("/outside"), TypeError);
	assert.throws(() => {
		policy.settings.httpcloak.tlsOnly = true;
	}, TypeError);
});

test("operator rejects unsupported settings and invalid limits", () => {
	for (const overrides of [
		{ version: 2 },
		{ store: " " },
		{ origins: [] },
		{ origins: [new URL(origin)] },
		{ origins: [undefined, origin] },
		{ documentOrigins: ["https://user@example.org"] },
		{ paths: { [documents]: "/filings" } },
		{ paths: { "https://outside.example.org": ["/filings"] } },
		{ paths: { [origin]: ["/filings%2f2026"] } },
		{ maxRequests: 0 },
		{ maxWireBytes: -1 },
		{ httpcloak: true, maxWireBytes: 1024 },
		{ aggregate: { maxRequests: null } },
		{ aggregate: { maxBytes: 1.5 } },
		{ aggregate: { maxDocuments: 1 } },
		{ output: { maxBytes: 2047 } },
		{ output: { maxItems: 0 } },
		{ output: { maxPreviewBytes: -1 } },
		{ disclosure: { urls: 1 } },
		{ disclosure: { paths: true } },
		{ httpcloak: { tlsOnly: null } },
		{ retainOriginals: null },
		{ documentText: { version: "bad/version" } },
		{ documentText: { version: "ok", timeoutMs: 0 } },
		{ documentText: true },
		{ seeds: [origin] },
	]) {
		assert.throws(() => operatorPolicy({ ...config, ...overrides }));
	}
});

test("path admission matches whole segments and rejects ambiguous escapes", () => {
	const policy = operatorPolicy({
		...config,
		paths: { [origin]: ["/filings", "/direct/"], [documents]: [] },
	});
	for (const path of [
		"/filings",
		"/filings/2026",
		"/%66ilings",
		"/direct/2026",
	]) {
		assert.equal(allowedPath(policy, new URL(`${origin}${path}`)), true, path);
	}
	for (const path of [
		"/filings2",
		"/direct",
		"/filings%2F2026",
		"/filings/%252f",
		"/filings/%5c2026",
		"/filings/%00",
		"/filings/%ZZ",
		"/filings//2026",
	]) {
		assert.equal(allowedPath(policy, new URL(`${origin}${path}`)), false, path);
	}
	assert.equal(allowedPath(policy, new URL(`${documents}/filings`)), false);
	assert.throws(() =>
		taskPlan(policy, {
			kind: "fetch",
			url: `${origin}/outside/%2e%2e/filings`,
		}),
	);
	assert.throws(() =>
		taskPlan(policy, { kind: "fetch", url: `${origin}\\filings` }),
	);
});

test("fetch allows document-only targets and disables discovery", () => {
	const policy = operatorPolicy({
		...config,
		feeds: [`${origin}/feed`],
		sitemap: "include",
		embedded: true,
	});
	const url = `${documents}/report.pdf`;
	const fetch = taskPlan(policy, { kind: "fetch", url });
	assert.equal(fetch.single, true);
	assert.deepEqual(fetch.seeds, [url]);
	assert.deepEqual(fetch.origins, [origin]);
	assert.deepEqual(fetch.documentOrigins, [documents]);
	assert.deepEqual(fetch.feeds, []);
	assert.equal(fetch.sitemap, "skip");
	assert.equal(fetch.embedded, false);
	assert.equal(fetch.maxDocuments, 1);
	assert.throws(() => taskPlan(policy, { kind: "fetch", url, delayMs: 600 }));
});

test("collect validates every seed and permits only tighter task overrides", () => {
	const policy = operatorPolicy({
		...config,
		maxDepth: 2,
		maxDocuments: 5,
		delayMs: 30,
	});
	const task = {
		kind: "collect",
		seeds: [`${origin}/new`, `${origin}/old#section`],
	};
	const collect = taskPlan(policy, {
		...task,
		depth: 0,
		maxDocuments: 3,
		delayMs: 50,
	});
	assert.deepEqual(collect.seeds, [`${origin}/new`, `${origin}/old`]);
	assert.equal(collect.maxDepth, 0);
	assert.equal(collect.maxDocuments, 3);
	assert.equal(collect.delayMs, 50);
	for (const overrides of [
		{ depth: 3 },
		{ depth: null },
		{ maxDocuments: 6 },
		{ delayMs: 29 },
		{ maxRequests: 5 },
		{ seeds: [] },
		{ seeds: [origin, `${documents}/report.pdf`] },
		{ seeds: [origin, "https://outside.example.org"] },
	]) {
		assert.throws(() => taskPlan(policy, { ...task, ...overrides }));
	}
	assert.throws(() =>
		operatorPolicy({
			...config,
			feeds: [`${origin}/feed`],
			paths: { [origin]: ["/filings"] },
		}),
	);
});
