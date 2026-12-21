#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { once } from "node:events";
import { defaultUserAgent } from "./index.js";
import { normalize } from "./collector/config.js";
import { displayEdge, publicScope, publicUrl } from "./collector/model.js";

const usage = `agent-fetch — collect and verify web publications

  agent-fetch extract --file PAGE.html --base URL    (use - for stdin)
  agent-fetch plan    --config collection.json
  agent-fetch collect --config collection.json [--run NAME]
  agent-fetch map     --config collection.json [--run NAME]
  agent-fetch resume  --config collection.json --run NAME
  agent-fetch mcp     --config collection.json --store DIR --run NAME
  agent-fetch mcp     --policy operator.json
  agent-fetch list    [--store DIR]
  agent-fetch inspect --run NAME
  agent-fetch diff    --from OLD --to NEW
  agent-fetch verify  --run NAME [--require-complete]

Use --url URL instead of --config for a single seed within one exact origin.
Use --store DIR to select the archive (default .agent-fetch).
Commands print JSON. Collection streams JSON Lines ending in a report.
Check coverage and gaps for incomplete results. --quiet prints only the report.

Example configuration
  {"origins":["https://example.org"],"seeds":["https://example.org/archive"]}
`;
async function print(value: unknown) {
	if (!process.stdout.write(`${JSON.stringify(value)}\n`))
		await once(process.stdout, "drain");
}
async function extract(file: string, source: string) {
	const { decodeBody, extractLinks, extractEmbedded } = await import(
		"./extraction/index.js"
	);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of file === "-"
		? process.stdin
		: createReadStream(file)) {
		size += chunk.length;
		if (size > 4 * 1024 * 1024) throw new Error("Saved HTML exceeds 4 MiB");
		chunks.push(chunk);
	}
	const bytes = Buffer.concat(chunks, size);
	const html = decodeBody(bytes);
	const results = [extractLinks(html, source), extractEmbedded(html, source)];
	const edges = results.flatMap((r) =>
		r.edges.map((edge) =>
			displayEdge({ ...edge, parent: source, decision: "candidate" }),
		),
	);
	const gaps = [...new Set(results.flatMap((r) => r.gaps))];
	return print({
		source: publicUrl(source),
		sha256: createHash("sha256").update(bytes).digest("hex"),
		bytes: size,
		edges,
		gaps,
	});
}
async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			version: { type: "boolean", short: "v" },
			file: { type: "string" },
			url: { type: "string" },
			base: { type: "string" },
			store: { type: "string" },
			config: { type: "string" },
			policy: { type: "string" },
			run: { type: "string" },
			from: { type: "string" },
			to: { type: "string" },
			quiet: { type: "boolean", short: "q" },
			"require-complete": { type: "boolean" },
		},
	});
	if (values.version) return console.log(defaultUserAgent);
	if (values.help || !positionals.length) return console.log(usage);
	const [command] = positionals;
	const allowed: Record<string, string[]> = {
		extract: ["file", "base"],
		mcp: ["config", "store", "run", "policy"],
		list: ["store"],
		plan: ["config", "url"],
		collect: ["store", "config", "url", "run", "quiet"],
		map: ["store", "config", "url", "run", "quiet"],
		resume: ["store", "config", "url", "run", "quiet"],
		diff: ["store", "from", "to"],
		inspect: ["store", "run"],
		verify: ["store", "run", "require-complete"],
	};
	if (
		positionals.length !== 1 ||
		!Object.hasOwn(allowed, command) ||
		Object.keys(values).some((k) => !allowed[command].includes(k))
	)
		throw new Error("Unknown command or option. See agent-fetch --help");
	function required(
		name: "store" | "file" | "base" | "run" | "from" | "to" | "config",
	) {
		const value = values[name];
		if (!value) throw new Error(`Missing --${name}`);
		return value;
	}
	if (command === "extract")
		return extract(required("file"), normalize(required("base")));
	const store = values.store ?? ".agent-fetch";
	const { list, diff, inspect, verifyArchive, plan, events } = await import(
		"./collector/index.js"
	);
	if (command === "list") return print(list(store));
	if (command === "diff")
		return print(diff(store, required("from"), required("to")));
	if (command === "inspect")
		return print(inspect({ store, run: required("run") }));
	if (command === "verify") {
		const result = verifyArchive({ store, run: required("run") });
		if (values["require-complete"] ? !result.verifiedComplete : !result.ok)
			process.exitCode = 1;
		return print(result);
	}
	const controller = new AbortController();
	process.once("SIGINT", () => {
		process.exitCode = 130;
		controller.abort();
	});
	process.once("SIGTERM", () => {
		process.exitCode = 143;
		controller.abort();
	});
	if (values.policy !== undefined) {
		if (Object.keys(values).length !== 1)
			throw new Error("Use --policy alone for agent mode");
		const { operatorPolicy } = await import("./collector/operator.js");
		const { serveAgent } = await import("./agent-mcp.js");
		const raw = readFileSync(values.policy, "utf8");
		let operator: ReturnType<typeof operatorPolicy>;
		try {
			operator = operatorPolicy(JSON.parse(raw));
		} catch {
			throw new Error("Invalid operator policy");
		}
		try {
			await serveAgent(operator, controller);
		} finally {
			if (controller.signal.aborted) process.exit(process.exitCode);
		}
		return;
	}
	let config: import("./collector/index.js").CollectionConfig;
	if (values.url !== undefined) {
		if (values.config !== undefined)
			throw new Error("Choose --url or --config");
		const url = normalize(values.url);
		config = { seeds: [url], origins: [new URL(url).origin] };
	} else {
		const raw = readFileSync(required("config"), "utf8");
		try {
			config = JSON.parse(raw);
		} catch {
			throw new Error("Invalid JSON configuration");
		}
	}
	const policy = plan(config);
	if (command === "plan") return print(publicScope(policy));
	if (command === "mcp") {
		const { serve } = await import("./mcp.js");
		controller.signal.addEventListener("abort", () => process.stdin.destroy(), {
			once: true,
		});
		try {
			await serve(
				{ store: required("store"), run: required("run") },
				policy,
				controller.signal,
			);
		} finally {
			// Let the collector finish journal cleanup first. A disconnected client may never drain stdout.
			if (controller.signal.aborted) process.exit(process.exitCode);
		}
		return;
	}
	const resume = command === "resume";
	const iterator = events(policy, {
		store,
		run: resume ? required("run") : values.run,
		resume,
		map: resume ? undefined : command === "map",
		signal: controller.signal,
	});
	for (;;) {
		const step = await iterator.next();
		if (step.done) return print(step.value);
		if (!values.quiet) await print(step.value);
	}
}
main().catch((error) => {
	console.error(
		"agent-fetch:",
		error instanceof Error ? error.message : "Command failed",
	);
	process.exitCode = 1;
});
