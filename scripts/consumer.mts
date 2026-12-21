import { allowOrigins, safeFetch, streamFetch } from "@fugu-ai/agent-fetch";
import { collect, events, verify, type CollectionConfig } from "@fugu-ai/agent-fetch/collector";
import { extractLinks } from "@fugu-ai/agent-fetch/extraction";
import { httpcloakTransport } from "@fugu-ai/agent-fetch/httpcloak";
import type { Writable } from "node:stream";

const origin = "https://example.org";
const config: CollectionConfig = { seeds: [origin], origins: [origin] };
const options = { store: ".agent-fetch" };
const allow = allowOrigins(config.origins);

export async function exercise(sink: Writable) {
	const page = await safeFetch(origin, { allow });
	const browserPage = await safeFetch(origin, {
		allow,
		transport: httpcloakTransport({ preset: "chrome-latest", httpVersion: "h2" }),
	});
	const refs = extractLinks(page.body.toString(), page.url);
	const meta = await streamFetch(origin, sink, { allow });
	for await (const e of events(config, options)) {
		const kind: "admission" | "start" | "request" | "response" | "discover" | "acquired" | "gap" | "robots" | "stop" = e.type;
		if (e.type === "acquired") console.log(kind, e.item.hash);
		if (e.type === "discover") console.log(e.edges.length);
		if (e.type === "stop") console.log(e.reason);
	}
	const report = await collect(config, options);
	const coverage: "COMPLETE" | "PARTIAL" | "UNKNOWN" = report.coverage;
	const checked = verify({ ...options, run: report.run });
	const integrity: "VERIFIED" | "DAMAGED" = checked.integrity;
	const mode: "map" | "collect" = checked.mode;
	const verifiedComplete: boolean = checked.verifiedComplete;
	return { integrity, mode, coverage, refs, bytes: meta.bytes, verifiedComplete, browserBytes: browserPage.bytes };
}
