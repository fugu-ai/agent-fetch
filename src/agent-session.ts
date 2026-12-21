import { parentPort, workerData } from "node:worker_threads";
import { agentSession, type fetchSummary } from "./collector/session.js";
import { validFormat, type Format } from "./collector/representations.js";
import type { DocumentConverter } from "./collector/text.js";
import { requestId } from "./tool-result.js";
import type { Id } from "./mcp.js";

export type LocalCall = { id: Id } & (
	| { name: "capabilities"; active: boolean; operations: string[] }
	| { name: "inspect" | "read" | "verify"; args: Record<string, unknown> }
	| {
			name: "preview";
			summary: ReturnType<typeof fetchSummary>;
			format?: Format;
			preview?: Uint8Array;
	  }
);

export function runSession(converter?: DocumentConverter) {
	const port = parentPort;
	if (!port) throw new Error("Expected a session worker");
	const session = agentSession(workerData.operator, converter);
	function invoke(call: LocalCall) {
		if (call.name === "capabilities")
			return session.capabilities(call.active, call.operations);
		if (call.name === "preview")
			return session.fetchResult(
				call.summary,
				call.format,
				call.preview && Buffer.from(call.preview),
			);
		const { run, cursor, format, artifact, ...rest } = call.args;
		const invalid = { error: "INVALID_ARGUMENTS" };
		if (cursor !== undefined && typeof cursor !== "string") return invalid;
		if (call.name === "read")
			return typeof artifact === "string" && validFormat(format)
				? session.read(artifact, { ...rest, format, cursor })
				: invalid;
		if (typeof run !== "string") return invalid;
		return call.name === "inspect"
			? session.inspect(run, cursor)
			: session.verify(run);
	}
	port.on("message", async (call: LocalCall) => {
		const { id } = call;
		try {
			const result = await requestId.run(id, () => invoke(call));
			port.postMessage({ id, result });
		} catch {
			port.postMessage({ id, result: { error: "INTERNAL_ERROR" } });
		}
	});
}
