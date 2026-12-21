import { parentPort, workerData } from "node:worker_threads";
import { agentEvents } from "./collector/acquisition.js";
import { InvalidTask, type OperatorPolicy } from "./collector/operator.js";
import { fetchSummary } from "./collector/session.js";
import { totals } from "./tools.js";

export type Work = {
	operator: OperatorPolicy;
	task: { kind: string };
	preview: boolean;
	flags: Int32Array;
};
export type Outcome =
	| { error: string }
	| { single: ReturnType<typeof fetchSummary>; preview?: Uint8Array }
	| { collection: ReturnType<typeof totals> & { run: string } };

async function execute({
	operator,
	task,
	preview,
	flags,
}: Work): Promise<Outcome> {
	const controller = new AbortController();
	// The atomic flag also covers startup and synchronous replay, before a
	// cancellation message can run. The message wakes timers and live transfers.
	const signal = Object.assign(controller.signal, {
		cancelled: () => Atomics.load(flags, 0) !== 0,
	});
	parentPort?.once("message", () => controller.abort());
	if (signal.cancelled()) return { error: "INTERRUPTED" };
	let bytes: Buffer | undefined;
	const events = agentEvents(
		operator,
		task,
		signal,
		preview
			? (_item, data) => {
					bytes = data;
				}
			: undefined,
	);
	let progress = 0;
	for (;;) {
		const step = await events.next();
		if (step.done) {
			const report = step.value;
			return task.kind === "fetch"
				? { single: fetchSummary(report), preview: bytes }
				: { collection: { run: report.run, ...totals(report) } };
		}
		// At most one unacknowledged notification, even during a burst of commits.
		if (
			["start", "resume", "acquired", "discover", "gap"].includes(
				step.value.type,
			)
		) {
			progress++;
			if (Atomics.exchange(flags, 1, 1) === 0)
				parentPort?.postMessage(progress);
		}
	}
}

function failure(error: unknown) {
	if (error instanceof InvalidTask) return "INVALID_ARGUMENTS";
	if (error instanceof Error) {
		if ("errcode" in error && error.errcode === 5) return "BUSY";
		if (error.message === "POLICY_MISMATCH") return "POLICY_MISMATCH";
		if (error.message === "Unknown run") return "UNKNOWN_RUN";
	}
	return "ACQUISITION_FAILED";
}

if (parentPort) {
	try {
		parentPort.postMessage(await execute(workerData));
	} catch (error) {
		parentPort.postMessage({ error: failure(error) });
	} finally {
		parentPort.close();
	}
}
