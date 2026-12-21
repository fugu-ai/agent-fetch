import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isMainThread, workerData } from "node:worker_threads";

async function serve() {
	const { values } = parseArgs({ options: { policy: { type: "string" } } });
	if (!values.policy)
		throw new Error(
			"Usage: node extras/conversion/mcp.mjs --policy operator.json",
		);
	const { operatorPolicy } = await import("../../dist/collector/operator.js");
	const { serveAgent } = await import("../../dist/agent-mcp.js");
	let operator;
	try {
		operator = operatorPolicy(JSON.parse(readFileSync(values.policy, "utf8")));
	} catch {
		throw new Error("Invalid operator policy");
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
	try {
		await serveAgent(operator, controller, new URL(import.meta.url));
	} finally {
		if (controller.signal.aborted) process.exit(process.exitCode);
	}
}

async function serveSession() {
	const { runSession } = await import("../../dist/agent-session.js");
	const image = workerData.operator.documentText?.version;
	let converter;
	if (/^sha256:[a-f0-9]{64}$/.test(image ?? "")) {
		const { documentConverter } = await import("./index.js");
		converter = await documentConverter({ image });
	}
	await runSession(converter);
}

if (isMainThread) {
	await serve().catch((error) => {
		console.error(
			"agent-fetch:",
			error instanceof Error ? error.message : "Command failed",
		);
		process.exitCode = 1;
	});
} else await serveSession();
