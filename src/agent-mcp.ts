import { Worker } from "node:worker_threads";
import { agentStatus } from "./collector/acquisition.js";
import type { LocalCall } from "./agent-session.js";
import type { OperatorPolicy } from "./collector/operator.js";
import { validFormat } from "./collector/representations.js";

import type { Work, Outcome } from "./agent-worker.js";
import { lines, object, protocol, type Id } from "./mcp.js";
import { tool } from "./tools.js";
import { toolResult, fits } from "./tool-result.js";

const string = { type: "string" };
const integer = { type: "integer", minimum: 0 };
const format = {
	type: "string",
	enum: ["raw", "source_text", "document_text"],
};
const catalog = [
	tool("capabilities", "Get limits, formats, balance and latest run.", {}, []),
	tool(
		"fetch",
		"Acquire one URL with optional untrusted preview.",
		{ url: string, format },
		["url"],
	),
	tool(
		"collect",
		"Discover and acquire within policy.",
		{
			seeds: { type: "array", items: string },
			depth: integer,
			maxDocuments: { type: "integer", minimum: 1 },
			delayMs: integer,
		},
		["seeds"],
	),
	tool("resume", "Continue pending work.", { run: string }, ["run"]),
	tool(
		"inspect",
		"Page through committed evidence.",
		{ run: string, cursor: string },
		["run"],
	),
	tool("verify", "Check originals and coverage.", { run: string }, ["run"]),
	tool(
		"read",
		"Page through untrusted content.",
		{
			artifact: string,
			format,
			start: integer,
			cursor: string,
			limit: { type: "integer", minimum: 1 },
		},
		["artifact", "format"],
	),
];

function acquire(
	operator: OperatorPolicy,
	task: Work["task"],
	preview: boolean,
	signal: AbortSignal,
	progress: (count: number) => void,
) {
	const flags = new Int32Array(new SharedArrayBuffer(8));
	const worker = new Worker(new URL("./agent-worker.js", import.meta.url), {
		workerData: { operator, task, preview, flags } satisfies Work,
	});
	const stop = () => {
		Atomics.store(flags, 0, 1);
		worker.postMessage(null);
	};
	signal.addEventListener("abort", stop, { once: true });
	return new Promise<Outcome>((resolve) => {
		function done(result: Outcome) {
			signal.removeEventListener("abort", stop);
			// Terminal messages follow journal close. Let OS lookups finish and
			// release their shared slots naturally without holding the acquisition.
			worker.unref();
			resolve(result);
		}
		worker.on("message", (value: Outcome | number) => {
			if (typeof value === "number") {
				Atomics.store(flags, 1, 0);
				if (!signal.aborted) progress(value);
			} else done(value);
		});
		worker.on("error", () => done({ error: "ACQUISITION_FAILED" }));
		worker.once("exit", () => done({ error: "ACQUISITION_FAILED" }));
	});
}

type Call = { name: string; args: Record<string, unknown>; meta: unknown };
const invalid = { error: "INVALID_ARGUMENTS" };
function handler(
	operator: OperatorPolicy,
	local: (call: LocalCall) => Promise<object>,
) {
	const operations = catalog
		.map((t) => t.name)
		.filter((n) => operator.retainOriginals || n !== "collect");
	return async (
		id: Id,
		{ name, args }: Call,
		active: boolean,
		signal: AbortSignal,
		progress: (count: number) => void,
	) => {
		const schema = catalog.find((t) => t.name === name)?.inputSchema;
		if (
			!schema ||
			Object.keys(args).some((key) => !Object.hasOwn(schema.properties, key)) ||
			schema.required.some((key) => !Object.hasOwn(args, key))
		)
			return invalid;
		if (name === "capabilities") return local({ id, name, active, operations });
		if (name === "inspect" || name === "verify" || name === "read")
			return local({ id, name, args });
		const { run, format } = args;
		if (format !== undefined && !validFormat(format)) return invalid;
		const task =
			name === "fetch"
				? { kind: name, url: args.url }
				: { kind: name, ...args };
		if (name === "resume" && typeof run !== "string") return invalid;
		const outcome = await acquire(
			operator,
			task,
			!!format && !operator.retainOriginals,
			signal,
			progress,
		);
		if ("error" in outcome) return outcome;
		if ("collection" in outcome) return outcome.collection;
		if (signal.aborted) return { error: "INTERRUPTED" };
		return local({
			id,
			name: "preview",
			summary: outcome.single,
			format,
			preview: outcome.preview,
		});
	};
}

// Continue accepting control frames while stdout is blocked. A client that
// exceeds the bounded reply queue disconnects, which also stops its work.
export function output(
	stream: NodeJS.WritableStream,
	cap: number,
	controller: AbortController,
) {
	const queue: string[] = [];
	let queued = 0;
	let blocked = false;
	const encode = (message: object) =>
		`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
	function flush() {
		blocked = false;
		while (queue.length && !blocked && !controller.signal.aborted) {
			const frame = queue.shift() as string;
			queued -= Buffer.byteLength(frame);
			blocked = !stream.write(frame);
		}
		if (blocked) stream.once("drain", flush);
	}
	return (message: object, optional = false) => {
		if (controller.signal.aborted || (optional && blocked)) return;
		let frame = encode(message);
		if (Buffer.byteLength(frame) > cap) {
			if (optional) return;
			const id = "id" in message ? message.id : null;
			frame = encode({ id, result: toolResult({ error: "OUTPUT_LIMIT" }) });
			if (Buffer.byteLength(frame) > cap)
				frame = encode({
					id: null,
					error: { code: -32600, message: "Invalid id" },
				});
		}
		queued += Buffer.byteLength(frame);
		if (queue.length >= 128 || queued > Math.max(262144, cap * 2)) {
			controller.abort();
			return;
		}
		queue.push(frame);
		if (!blocked) flush();
	};
}

export async function serveAgent(
	operator: OperatorPolicy,
	controller: AbortController,
	sessionWorker = new URL("./agent-session-worker.js", import.meta.url),
) {
	agentStatus(operator);
	const { signal } = controller;
	if (signal.aborted) return;
	const worker = new Worker(sessionWorker, { workerData: { operator } });
	const pending = new Map<Id, (value: object) => void>();
	const call = handler(
		operator,
		(message) =>
			new Promise((resolve) => {
				pending.set(message.id, resolve);
				worker.postMessage(message);
			}),
	);
	worker.on("message", ({ id, result }) => {
		pending.get(id)?.(result);
		pending.delete(id);
	});
	const disconnect = () => controller.abort();
	let closing = false;
	worker.on("error", disconnect);
	worker.once("exit", () => {
		for (const resolve of pending.values())
			resolve({ error: "SESSION_CLOSED" });
		if (!closing) disconnect();
	});
	type Slot = { cancel: AbortController; done: Promise<void> };
	const slots = new Map<Id, Slot>();
	let current: Slot | undefined;
	const dispatch = protocol(
		catalog,
		(id) => {
			if (typeof id === "string" || typeof id === "number")
				slots.get(id)?.cancel.abort();
		},
		(id) => slots.has(id),
	);
	const stop = () => {
		for (const slot of slots.values()) slot.cancel.abort();
		process.stdin.destroy();
	};
	signal.addEventListener("abort", stop, { once: true });
	process.stdout.on("error", disconnect);
	const send = output(process.stdout, operator.output.maxBytes, controller);
	function start(id: Id, request: Call) {
		const reply = (data: object) => send({ id, result: toolResult(data) });
		const control =
			request.name === "capabilities" || request.name === "inspect";
		if ((!control && current) || slots.size >= 8)
			return reply({ error: "BUSY" });
		if (!fits({ error: "OUTPUT_LIMIT" }, operator.output.maxBytes, id))
			return reply({ error: "OUTPUT_LIMIT" });
		// Earlier idle capabilities calls can take the recovery lock. Finish
		// them before starting a writer. Later polls are strictly read-only.
		const before = control ? [] : [...slots.values()].map((s) => s.done);
		const active = !!current;
		const cancel = new AbortController();
		const token = object(request.meta) ? request.meta.progressToken : undefined;
		const progress = (count: number) => {
			if (typeof token === "string" || Number.isSafeInteger(token))
				send(
					{
						method: "notifications/progress",
						params: { progressToken: token, progress: count },
					},
					true,
				);
		};
		const slot = { cancel, done: Promise.resolve() };
		slots.set(id, slot);
		if (!control) current = slot;
		slot.done = Promise.all(before)
			.then(async () => {
				if (cancel.signal.aborted) return;
				const data = await call(id, request, active, cancel.signal, progress);
				if (!cancel.signal.aborted) reply(data);
			})
			.catch(() => {
				if (!cancel.signal.aborted) reply({ error: "INTERNAL_ERROR" });
			})
			.finally(() => {
				slots.delete(id);
				if (current === slot) current = undefined;
			});
	}
	try {
		for await (const line of lines()) {
			if (signal.aborted) break;
			const message = dispatch(line);
			if (!message) continue;
			if ("call" in message && message.call) start(message.id, message.call);
			else send(message);
		}
	} finally {
		closing = true;
		for (const slot of slots.values()) slot.cancel.abort();
		await Promise.all([...slots.values()].map((s) => s.done));
		await worker.terminate();
		signal.removeEventListener("abort", stop);
	}
}
