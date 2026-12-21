import type { Journal } from "./store.js";
import type { OperatorPolicy } from "./operator.js";
import type { Event, State } from "./model.js";

export function interruptedTime(state: State) {
	const deadline = state.active?.deadline ?? state.pacingUntil;
	return deadline === undefined
		? 0
		: Math.max(0, Math.min(Date.now(), deadline) - Date.parse(state.updatedAt));
}

// Sum other runs while holding the writer lock. The current State supplies
// live reservations and settlements without a second durable counter.
export function aggregate(
	journal: Journal,
	current?: string,
	recover = true,
	observe?: (run: string, state: State, recovered: boolean) => void,
) {
	let requests = 0,
		bytes = 0,
		reservedBytes = 0;
	const nextAt = new Map<string, number>();
	// New acquisitions also select prior validators by start order. Status
	// instead needs the last updated compatible run, including explicit resumes.
	for (const run of journal.runs(current ? "started" : "updated")) {
		const state = journal.load(run);
		if (!state.policy.operator)
			throw new Error("Agent mode requires a dedicated store");
		const recovered =
			recover && (state.active || (state.queue.size && !state.stopped));
		if (recovered) {
			const elapsed = Math.min(
				state.policy.timeoutMs,
				state.elapsed + interruptedTime(state),
			);
			const at = new Date().toISOString();
			function record(event: Event) {
				const entry = { event, at, elapsed };
				state.apply(entry);
				journal.append(entry, run);
			}
			if (state.active) {
				const { url, limit } = state.active;
				record({ type: "response", url, bytes: limit, error: "INTERRUPTED" });
			}
			record({ type: "stop", reason: "INTERRUPTED" });
			journal.export(run);
		}
		observe?.(run, state, !!recovered);
		if (run === current) continue;
		requests += state.requests;
		bytes += state.bytes;
		reservedBytes += state.active?.limit ?? 0;
		if (
			!Number.isSafeInteger(requests) ||
			!Number.isSafeInteger(bytes + reservedBytes)
		)
			throw new Error("Aggregate usage exceeds safe integer range");
		for (const [origin, time] of state.nextAt)
			nextAt.set(origin, Math.max(nextAt.get(origin) ?? 0, time));
	}
	return { requests, bytes, reservedBytes, nextAt };
}

export type Usage = ReturnType<typeof aggregate>;

export function balance(operator: OperatorPolicy, prior: Usage, state?: State) {
	const requests = prior.requests + (state?.requests ?? 0);
	const bytes = prior.bytes + (state?.bytes ?? 0);
	const reservedBytes = prior.reservedBytes + (state?.active?.limit ?? 0);
	const { maxRequests, maxBytes } = operator.aggregate;
	return {
		requests,
		bytes,
		reservedBytes,
		remainingRequests:
			maxRequests === null ? null : Math.max(0, maxRequests - requests),
		remainingBytes:
			maxBytes === null ? null : Math.max(0, maxBytes - bytes - reservedBytes),
	};
}
