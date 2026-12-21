import assert from "node:assert/strict";
import {
	allowOrigins,
	defaultUserAgent,
	FetchError,
	outstandingLookups,
	safeFetch,
	streamFetch,
	type Admission,
	type Allow,
	type FetchErrorCode,
	type FetchMetadata,
	type FetchOptions,
	type FetchResult,
	type HopContext,
	type Redirect,
	type ResponseInfo,
} from "@fugu-ai/agent-fetch";
import {
	collect,
	diff,
	events,
	inspect,
	list,
	plan,
	verify,
	type CollectionConfig,
	type CollectOptions,
	type Coverage,
	type Job,
	type Policy,
	type Progress,
	type Report,
} from "@fugu-ai/agent-fetch/collector";
import {
	classifyResponse,
	decodeBody,
	extractEmbedded,
	extractFeed,
	extractLinks,
	extractSitemap,
	isDocumentUrl,
	parseRobots,
	type AccessGate,
	type Classification,
	type Edge,
	type Extraction,
	type Limits,
} from "@fugu-ai/agent-fetch/extraction";

export type PublicTypes = [
	Admission,
	Allow,
	FetchErrorCode,
	FetchMetadata,
	FetchOptions,
	FetchResult,
	HopContext,
	Redirect,
	ResponseInfo,
	CollectionConfig,
	CollectOptions,
	Coverage,
	Job,
	Policy,
	Progress,
	Report,
	AccessGate,
	Classification,
	Edge,
	Extraction,
	Limits,
];

const origin = "https://archive.example.org";
const allowed: Allow = allowOrigins([origin]);
const policy: Policy = plan({ seeds: [origin], origins: [origin] });
const error = new FetchError("DENIED_URL", "synthetic");
const result: Extraction = extractLinks(
	'<a href="/report.pdf">Report</a>',
	origin,
);
assert.ok(allowed(new URL(origin)));
assert.deepEqual(policy.seeds, [`${origin}/`]);
assert.equal(error.code, "DENIED_URL");
assert.equal(result.edges[0].url, `${origin}/report.pdf`);
assert.match(defaultUserAgent, /^agent-fetch\/\d+\.\d+\.\d+$/);
for (const api of [
	outstandingLookups,
	safeFetch,
	streamFetch,
	collect,
	diff,
	events,
	inspect,
	list,
	verify,
	classifyResponse,
	decodeBody,
	extractEmbedded,
	extractFeed,
	extractSitemap,
	isDocumentUrl,
	parseRobots,
]) {
	assert.equal(typeof api, "function");
}
