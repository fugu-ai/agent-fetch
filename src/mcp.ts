import { toolResult } from "./tool-result.js";
import { once } from "node:events";
import { defaultUserAgent } from "./index.js";
import type { Job, Policy } from "./collector/index.js";
import { collectionTools, tools } from "./tools.js";

export function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

// Discard oversized frames through the next newline without accumulating their tails.
export async function* lines() {
	const frame = Buffer.alloc(65536);
	let size = 0;
	for await (const chunk of process.stdin) {
		let pos = 0;
		while (pos < chunk.length) {
			const newline = chunk.indexOf(10, pos);
			const end = newline < 0 ? chunk.length : newline;
			if (size + end - pos <= frame.length) chunk.copy(frame, size, pos, end);
			size += end - pos;
			if (newline < 0) break;
			yield size > frame.length ? undefined : frame.toString("utf8", 0, size);
			size = 0;
			pos = end + 1;
		}
	}
}

export type Id = string | number;
export function protocol(
	catalog: typeof tools,
	cancel?: (id: unknown) => void,
	busy?: (id: Id) => boolean,
) {
	let phase: "new" | "initializing" | "ready" = "new";
	return function dispatch(line: string | undefined) {
		if (line === undefined)
			return { id: null, error: { code: -32600, message: "Frame too large" } };
		let request: unknown;
		try {
			request = JSON.parse(line);
		} catch {
			return { id: null, error: { code: -32700, message: "Parse error" } };
		}
		const error = (code: number, message: string, id: unknown = null) => ({
			id,
			error: { code, message },
		});
		if (
			!object(request) ||
			request.jsonrpc !== "2.0" ||
			typeof request.method !== "string"
		)
			return error(-32600, "Invalid request");
		const { id, method, params = {} } = request;
		if (id === undefined) {
			if (method === "notifications/cancelled" && object(params))
				cancel?.(params.requestId);
			if (method === "notifications/initialized" && phase === "initializing")
				phase = "ready";
			return;
		}
		if (
			typeof id !== "string" &&
			(typeof id !== "number" || !Number.isSafeInteger(id))
		)
			return error(-32600, "Invalid id");
		if (busy?.(id)) return error(-32600, "Duplicate request id");
		if (!object(params)) return error(-32602, "Invalid params", id);
		if (method === "ping") return { id, result: {} };
		if (
			phase === "new" &&
			method === "initialize" &&
			typeof params.protocolVersion === "string"
		) {
			phase = "initializing";
			return {
				id,
				result: {
					protocolVersion: "2025-11-25",
					capabilities: { tools: {} },
					serverInfo: {
						name: "agent-fetch",
						version: defaultUserAgent.split("/")[1],
					},
				},
			};
		}
		if (phase !== "ready") return error(-32002, "Not initialized", id);
		if (method === "tools/list") return { id, result: { tools: catalog } };
		if (method !== "tools/call") return error(-32601, "Method not found", id);
		const { name, arguments: args = {} } = params;
		if (
			typeof name !== "string" ||
			!catalog.some((t) => t.name === name) ||
			!object(args)
		)
			return error(-32602, "Invalid tool or arguments", id);
		return { id, call: { name, args, meta: params._meta } };
	};
}
export async function serve(job: Job, policy: Policy, signal: AbortSignal) {
	const call = collectionTools(job, policy, signal);
	const dispatch = protocol(tools);
	for await (const line of lines()) {
		if (signal.aborted) break;
		const message = dispatch(line);
		let response: object | undefined;
		try {
			response =
				message && "call" in message && message.call
					? {
							id: message.id,
							result: toolResult(
								await call(message.call.name, message.call.args),
							),
						}
					: message;
		} catch {
			response = {
				id: null,
				error: { code: -32603, message: "Internal error" },
			};
		}
		if (signal.aborted) break;
		if (
			response &&
			!process.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", ...response })}\n`,
			)
		) {
			try {
				await once(process.stdout, "drain", { signal });
			} catch (error) {
				if (!signal.aborted) throw error;
				return;
			}
		}
	}
}
