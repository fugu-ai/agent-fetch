import { once } from "node:events";
import { defaultUserAgent } from "./index.js";
import type { Job, Policy } from "./collector/index.js";
import { collectionTools, tools } from "./tools.js";

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

// Discard oversized frames through the next newline without accumulating their tails.
async function* lines() {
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

export async function serve(job: Job, policy: Policy, signal: AbortSignal) {
	const call = collectionTools(job, policy, signal);
	let phase: "new" | "initializing" | "ready" = "new";
	async function dispatch(request: unknown) {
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
			if (method === "notifications/initialized" && phase === "initializing")
				phase = "ready";
			return;
		}
		if (typeof id !== "string" && !Number.isSafeInteger(id))
			return error(-32600, "Invalid id");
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
		if (method === "tools/list") return { id, result: { tools } };
		if (method !== "tools/call") return error(-32601, "Method not found", id);
		const { name, arguments: args = {} } = params;
		if (
			typeof name !== "string" ||
			!tools.some((t) => t.name === name) ||
			!object(args)
		)
			return error(-32602, "Invalid tool or arguments", id);
		const data = await call(name, args);
		return {
			id,
			result: {
				structuredContent: data,
				content: [{ type: "text", text: JSON.stringify(data) }],
				isError: "error" in data,
			},
		};
	}
	for await (const line of lines()) {
		if (signal.aborted) break;
		let response: Awaited<ReturnType<typeof dispatch>>;
		try {
			response =
				line === undefined
					? { id: null, error: { code: -32600, message: "Frame too large" } }
					: await dispatch(JSON.parse(line));
		} catch (error) {
			response = {
				id: null,
				error:
					error instanceof SyntaxError
						? { code: -32700, message: "Parse error" }
						: { code: -32603, message: "Internal error" },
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
