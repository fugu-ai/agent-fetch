import { taskPlan, type OperatorPolicy } from "./operator.js";
import { aggregate, balance, interruptedTime } from "./aggregate.js";
import { dispatch } from "./schedule.js";
import { randomUUID } from "node:crypto";
import { FetchError } from "../index.js";
import { plan, type CollectionConfig, type RunPolicy } from "./config.js";
import { processWork, seeds } from "./discover.js";
import {
	displayEvent,
	summary,
	type Event,
	type State,
	type Artifact,
} from "./model.js";
import { Journal, intact } from "./store.js";
import { Network, Stop, Refusal, Deferred, cancelled } from "./network.js";

export type Report = ReturnType<typeof summary>;
type RunProgress = ReturnType<typeof displayEvent> & { run: string };
export type Progress = Exclude<RunProgress, { type: "resume" | "pace" }>;
type Preview = (item: Artifact, bytes: Buffer) => void;
export type CollectOptions = {
	store: string;
	run?: string;
	resume?: boolean;
	signal?: AbortSignal;
	map?: boolean;
};

export function sameScope(a: State, b: State) {
	return (
		a.map === b.map && JSON.stringify(a.policy) === JSON.stringify(b.policy)
	);
}
function previous(journal: Journal, state: State) {
	const ids = journal.runs();
	for (let i = ids.indexOf(journal.job.run) - 1; i >= 0; i--) {
		const other = journal.load(ids[i]);
		if (sameScope(state, other) && journal.precedes(ids[i], journal.job.run))
			return new Map(other.items.map((item) => [item.url, item]));
	}
	return new Map<string, Artifact>();
}

export async function* events(
	config: CollectionConfig,
	options: CollectOptions,
): AsyncGenerator<Progress, Report> {
	return yield* coordinate(plan(config), options);
}

export function sameOperator(
	state: Pick<State, "policy">,
	operator: OperatorPolicy,
) {
	return JSON.stringify(state.policy.operator) === JSON.stringify(operator);
}

export function agentBudget(operator: OperatorPolicy) {
	return agentStatus(operator).budget;
}

// Reconcile before reporting durable budgets. While a writer is active,
// a reader can still report the outstanding reservation from its snapshot.
export function agentStatus(operator: OperatorPolicy, readOnly = false) {
	const job = { store: operator.store, run: "budget" };
	let journal: Journal;
	let recover = !readOnly;
	try {
		journal = new Journal(job, recover ? "agent" : false);
	} catch (error) {
		if (!(error instanceof Error && "errcode" in error && error.errcode === 5))
			throw error;
		recover = false;
		journal = new Journal(job);
	}
	try {
		// Reuse the accounting replay so even a long sequence of incompatible
		// runs only needs one pass. Journal order decides recency, never wall time.
		const status: { latest: ReturnType<typeof runStatus> | null } = {
			latest: null,
		};
		let latestRecovered = false;
		const usage = aggregate(
			journal,
			undefined,
			recover,
			(run, state, recovered) => {
				// Recovery appends new events after all existing events.
				if ((recovered || !latestRecovered) && sameOperator(state, operator)) {
					status.latest = runStatus(run, state);
					latestRecovered = recovered;
				}
			},
		);
		return {
			budget: balance(operator, usage),
			latest: status.latest,
			active: !recover,
		};
	} finally {
		journal.close();
	}
}

function runStatus(run: string, state: State) {
	return {
		run,
		mode: state.mode,
		coverage: state.coverage,
		pending: state.queue.size,
		acquired: state.items.length,
		stoppedBy: state.stopped ?? null,
	};
}

export async function* agentEvents(
	operator: OperatorPolicy,
	task: unknown,
	signal?: AbortSignal,
	preview?: Preview,
): AsyncGenerator<RunProgress, Report> {
	const options: CollectOptions = { store: operator.store, signal };
	let policy: RunPolicy | undefined;
	if (
		task &&
		typeof task === "object" &&
		"kind" in task &&
		task.kind === "resume"
	) {
		if (
			!("run" in task) ||
			typeof task.run !== "string" ||
			Object.keys(task).some((key) => key !== "run" && key !== "kind")
		)
			throw new Error("Invalid resume arguments");
		options.run = task.run;
		options.resume = true;
	} else {
		policy = { ...taskPlan(operator, task), operator };
	}
	return yield* coordinate(policy, options, operator, preview);
}

export async function agentRun(
	operator: OperatorPolicy,
	task: unknown,
	signal?: AbortSignal,
	preview?: Preview,
): Promise<Report> {
	return finish(agentEvents(operator, task, signal, preview));
}

export async function finish(
	iterator: AsyncGenerator<RunProgress, Report>,
): Promise<Report> {
	for (;;) {
		const step = await iterator.next();
		if (step.done) return step.value;
	}
}

// Only agent runs record resume and pacing markers. Keep the
// locked event stream exhaustively matchable by existing consumers.
function coordinate(
	plan: RunPolicy,
	options: CollectOptions,
): AsyncGenerator<Progress, Report>;
function coordinate(
	plan: RunPolicy | undefined,
	options: CollectOptions,
	operator: OperatorPolicy,
	preview?: Preview,
): AsyncGenerator<RunProgress, Report>;
async function* coordinate(
	plan: RunPolicy | undefined,
	options: CollectOptions,
	operator?: OperatorPolicy,
	preview?: Preview,
): AsyncGenerator<RunProgress, Report> {
	const run = options.run ?? randomUUID();
	let exportManifest = false;
	const journal = new Journal(
		{ store: options.store, run },
		operator ? "agent" : true,
	);
	try {
		// At a fresh start every existing commit precedes this run. Reuse
		// accounting replay instead of decrypting the archive a second time.
		const scope = operator && plan ? JSON.stringify(plan) : undefined;
		let priorItems: Artifact[] = [];
		const usage = operator
			? aggregate(journal, run, true, (_id, other) => {
					if (scope && !other.map && JSON.stringify(other.policy) === scope)
						priorItems = other.items;
				})
			: undefined;
		const state = journal.load(run, true);
		const policy = plan ?? state.policy;
		if (!policy) throw new Error("Unknown run");
		if (operator && options.resume && !sameOperator(state, operator))
			throw new Error("POLICY_MISMATCH");
		const pending: RunProgress[] = [];
		const interruptedMs = interruptedTime(state);
		const base = performance.now() - state.elapsed - interruptedMs;
		const elapsed = () => Math.floor(performance.now() - base);
		const remaining = () => policy.timeoutMs - elapsed();
		let status: number | undefined;
		let recordFailure: { cause: unknown } | undefined;
		function record(next: Event) {
			if (recordFailure) throw recordFailure.cause;
			if (
				operator &&
				policy?.single &&
				next.type === "response" &&
				state.active?.purpose !== "robots"
			)
				status = next.status;
			const event =
				next.type === "gap" && status !== undefined
					? { ...next, status }
					: next;
			const deadline =
				operator && event.type === "stop" && event.reason === "TIME_BUDGET";
			const currentElapsed = operator
				? Math.min(elapsed(), policy.timeoutMs)
				: elapsed();
			const entry = {
				event,
				at: new Date().toISOString(),
				elapsed: deadline ? policy.timeoutMs : currentElapsed,
			};
			try {
				state.apply(entry);
				journal.append(entry);
			} catch (cause) {
				// Stop writing when the in-memory state may be ahead of the journal.
				recordFailure = { cause };
				throw cause;
			}
			pending.push({ run, ...displayEvent(entry) });
		}
		if (options.resume) {
			if (!state.policy) throw new Error("Unknown run");
			if (
				JSON.stringify(state.policy) !== JSON.stringify(policy) ||
				(options.map !== undefined && state.map !== options.map)
			)
				throw new Error("Resume policy differs from the stored job");
			if (
				state.items.some(
					(item) => item.retained !== false && !intact(options.store, item),
				)
			)
				throw new Error(
					"A committed artifact is missing or corrupt. Run verify before resuming.",
				);
			if (operator && state.stopped === "TIME_BUDGET")
				return summary(run, state);
			// A resumed older run becomes recoverable before its first new dispatch.
			if (operator && state.queue.size) record({ type: "resume" });
			if (state.active) {
				const { url, limit } = state.active;
				// After a hard crash the exact byte count is unknowable. Charge the entire reservation once.
				record({ type: "response", url, bytes: limit, error: "INTERRUPTED" });
			}
		} else {
			if (
				state.policy ||
				journal.runs().some((id) => id.toLowerCase() === run.toLowerCase())
			)
				throw new Error("Run already exists. Resume it or select a fresh ID.");
			record({
				type: "start",
				version: 1,
				policy,
				map: options.map ?? false,
				next: seeds(policy),
			});
		}
		exportManifest = true;
		const prior = scope
			? new Map(priorItems.map((item) => [item.url, item]))
			: previous(journal, state);
		const signal = options.signal ?? new AbortController().signal;
		const network = new Network(state, record, signal, remaining, usage);
		yield* pending.splice(0);
		let deferred = false;
		for (const work of dispatch(state)) {
			status = undefined;
			let previewBytes: Buffer | undefined;
			try {
				if (cancelled(signal)) throw new Stop("INTERRUPTED");
				if (remaining() <= 0) throw new Stop("TIME_BUDGET");
				const event = await processWork(
					state,
					options.store,
					network,
					work,
					prior.get(work.url),
					preview &&
						((bytes) => {
							previewBytes = bytes;
						}),
				);
				if (operator) {
					if (cancelled(signal)) throw new Stop("INTERRUPTED");
					if (remaining() <= 0) throw new Stop("TIME_BUDGET");
				}
				record(event);
				if (event.type === "acquired" && previewBytes && preview) {
					try {
						preview(event.item, previewBytes);
					} catch {
						// Rendering failure leaves acquisition and its evidence complete.
					}
				}
			} catch (error) {
				if (
					error instanceof Deferred &&
					!cancelled(signal) &&
					(!operator || remaining() > 0)
				) {
					deferred = true;
					yield* pending.splice(0);
					continue;
				}
				if (cancelled(signal) || error instanceof Stop || remaining() <= 0) {
					record({
						type: "stop",
						reason: cancelled(signal)
							? "INTERRUPTED"
							: error instanceof Stop
								? error.message
								: "TIME_BUDGET",
					});
					break;
				}
				if (
					!(error instanceof Refusal || error instanceof FetchError) ||
					(error instanceof FetchError && error.code === "SINK")
				)
					throw error;
				record({
					type: "gap",
					url: work.url,
					refused:
						error instanceof Refusal ||
						["DENIED_URL", "DENIED_ADDRESS", "LOCAL_NAME"].includes(error.code),
					reason: error instanceof Refusal ? error.message : error.code,
				});
			}
			yield* pending.splice(0);
		}
		if (deferred && !state.stopped) {
			const reason =
				operator && cancelled(signal)
					? "INTERRUPTED"
					: operator && remaining() <= 0
						? "TIME_BUDGET"
						: "RETRY_LATER";
			record({ type: "stop", reason });
		}
		yield* pending;
		return summary(run, state);
	} finally {
		try {
			if (exportManifest) journal.export();
		} finally {
			journal.close();
		}
	}
}
