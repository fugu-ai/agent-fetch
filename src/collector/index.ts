import { dispatch } from "./schedule.js";
import { randomUUID } from "node:crypto";
import { FetchError } from "../index.js";
import { plan, type CollectionConfig } from "./config.js";
import { processWork, seeds } from "./discover.js";
import {
	displayEvent,
	publicUrl,
	summary,
	type Event,
	type State,
	type Artifact,
} from "./model.js";
import { Journal, intact, type Job } from "./store.js";
import { Network, Stop, Refusal, Deferred } from "./network.js";

export { plan, type CollectionConfig, type Policy } from "./config.js";
export type { Coverage } from "./model.js";
export type { Job } from "./store.js";
export type Report = ReturnType<typeof summary>;
export type Progress = ReturnType<typeof displayEvent> & { run: string };
export type CollectOptions = {
	store: string;
	run?: string;
	resume?: boolean;
	signal?: AbortSignal;
	map?: boolean;
};

function sameScope(a: State, b: State) {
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
	const policy = plan(config);
	const run = options.run ?? randomUUID();
	let exportManifest = false;
	const journal = new Journal({ store: options.store, run }, true);
	try {
		const state = journal.load(run, true);
		const pending: Progress[] = [];
		const interruptedMs = state.active
			? Math.max(
					0,
					Math.min(Date.now(), state.active.deadline) -
						Date.parse(state.updatedAt),
				)
			: 0;
		const base = performance.now() - state.elapsed - interruptedMs;
		const elapsed = () => Math.floor(performance.now() - base);
		const remaining = () => policy.timeoutMs - elapsed();
		function record(event: Event) {
			const entry = { event, at: new Date().toISOString(), elapsed: elapsed() };
			state.apply(entry);
			journal.append(entry);
			pending.push({ run, ...displayEvent(entry) });
		}
		if (options.resume) {
			if (!state.policy) throw new Error("Unknown run");
			if (
				JSON.stringify(state.policy) !== JSON.stringify(policy) ||
				(options.map !== undefined && state.map !== options.map)
			)
				throw new Error("Resume policy differs from the stored job");
			if (state.items.some((item) => !intact(options.store, item)))
				throw new Error(
					"A committed artifact is missing or corrupt. Run verify before resuming.",
				);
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
		const prior = previous(journal, state);
		const signal = options.signal ?? new AbortController().signal;
		const network = new Network(state, record, signal, remaining);
		yield* pending.splice(0);
		let deferred = false;
		for (const work of dispatch(state)) {
			try {
				if (signal.aborted) throw new Stop("INTERRUPTED");
				if (remaining() <= 0) throw new Stop("TIME_BUDGET");
				const event = await processWork(
					state,
					options.store,
					network,
					work,
					prior.get(work.url),
				);
				record(event);
			} catch (error) {
				if (error instanceof Deferred && !signal.aborted) {
					deferred = true;
					yield* pending.splice(0);
					continue;
				}
				if (signal.aborted || error instanceof Stop || remaining() <= 0) {
					record({
						type: "stop",
						reason: signal.aborted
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
		if (deferred && !state.stopped)
			record({ type: "stop", reason: "RETRY_LATER" });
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

export async function collect(
	config: CollectionConfig,
	options: CollectOptions,
): Promise<Report> {
	const iterator = events(config, options);
	for (;;) {
		const step = await iterator.next();
		if (step.done) return step.value;
	}
}

function read<T>(job: Job, fn: (db: Journal, state: State) => T) {
	const db = new Journal(job);
	try {
		return fn(db, db.load());
	} finally {
		db.close();
	}
}
export function inspect(job: Job) {
	return read(job, (_, state) => summary(job.run, state));
}
export function verify(job: Job) {
	return read(job, (db, state) => {
		const failed = state.items
			.filter((item) => !intact(job.store, item))
			.map((item) => ({ url: publicUrl(item.url), hash: item.hash }));
		return {
			run: job.run,
			ok: !failed.length,
			checked: state.items.length,
			reconciliation: db.reconciliation(),
			failed,
		};
	});
}
// Compare sets of recorded link descriptions, ignoring order and scheduling decisions.
function descriptions(state: State) {
	const result = new Map<string, Set<string>>();
	for (const e of state.edges) {
		const details = result.get(e.url) ?? new Set<string>();
		details.add(
			JSON.stringify([
				e.parent,
				e.method,
				e.field,
				e.title,
				e.text,
				e.heading,
				e.row,
				e.ariaLabel,
				e.download,
				e.type,
			]),
		);
		result.set(e.url, details);
	}
	return result;
}

function causes(before: State, after: State) {
	// Carry one nearest observed gap down the baseline graph. Direct evidence takes priority.
	const reasons = new Map<string, { url: string; reason: string }>();
	for (const { url, reason } of after.gaps)
		reasons.set(url, { url: publicUrl(url), reason });
	for (const url of after.queue.keys())
		reasons.set(url, {
			url: publicUrl(url),
			reason: after.stopped ?? "PENDING",
		});
	const direct = new Set(reasons.keys());
	for (const [url, issue] of reasons) {
		for (const child of before.children.get(url) ?? []) {
			if (!after.seen.has(child) && !reasons.has(child))
				reasons.set(child, issue);
		}
	}
	return { direct, reasons };
}
export function diff(store: string, from: string, to: string) {
	return read({ store, run: to }, (db, b) => {
		const a = db.load(from);
		const old = new Map(a.items.map((i) => [i.url, i.hash]));
		const current = new Map(b.items.map((i) => [i.url, i.hash]));
		const left = descriptions(a),
			right = descriptions(b);
		const metadataChanged: string[] = [];
		const added: string[] = [],
			changed: string[] = [],
			unobserved: string[] = [],
			withdrawn: string[] = [];
		for (const [url, hash] of current) {
			if (!old.has(url)) added.push(publicUrl(url));
			else if (hash !== old.get(url)) changed.push(publicUrl(url));
			else if (
				JSON.stringify([...(left.get(url) ?? [])].sort()) !==
				JSON.stringify([...(right.get(url) ?? [])].sort())
			)
				metadataChanged.push(publicUrl(url));
		}
		const ids = db.runs();
		const priorIndex = ids.indexOf(to) - 1;
		const prior =
			priorIndex > ids.indexOf(from) ? db.load(ids[priorIndex]) : undefined;
		const comparable =
			prior &&
			db.precedes(from, ids[priorIndex]) &&
			db.precedes(ids[priorIndex], to) &&
			sameScope(a, b) &&
			sameScope(prior, b) &&
			a.coverage === "COMPLETE" &&
			prior.coverage === "COMPLETE" &&
			b.coverage === "COMPLETE";
		const previousUrls = new Set(prior?.items.map((i) => i.url));
		const dbOrder = db.precedes(from, to);
		const missing = [];
		const scopeMatches = sameScope(a, b);
		const { direct, reasons } = causes(a, b);
		for (const url of old.keys()) {
			if (current.has(url)) continue;
			const confirmed = comparable && !previousUrls.has(url);
			const issue = scopeMatches ? reasons.get(url) : undefined;
			let reason: string;
			if (confirmed) reason = "REPEATED_ABSENCE";
			else if (!scopeMatches) reason = "SCOPE_CHANGED";
			else if (issue) reason = direct.has(url) ? "ITEM_GAP" : "SOURCE_GAP";
			else if (a.coverage !== "COMPLETE" || b.coverage !== "COMPLETE")
				reason = "INCOMPLETE_COVERAGE";
			else if (!dbOrder) reason = "NON_SEQUENTIAL";
			else reason = "AWAITING_CONFIRMATION";
			const display = publicUrl(url);
			(confirmed ? withdrawn : unobserved).push(display);
			missing.push({ url: display, reason, evidence: issue ? [issue] : [] });
		}
		const transfer = ({ requests, bytes }: State) => ({ requests, bytes });
		return {
			from,
			to,
			added,
			changed,
			metadataChanged,
			unobserved,
			withdrawn,
			missing,
			transfer: { from: transfer(a), to: transfer(b) },
		};
	});
}

export function list(store: string) {
	const db = new Journal({ store, run: "list" });
	try {
		const latest = new Map<
			string,
			{ lastAttempted: string; lastSuccessful: string | null }
		>();
		const history = db.runs("updated").map((run) => {
			const s = db.load(run);
			const key = JSON.stringify([s.map, s.policy]);
			const scans = latest.get(key) ?? {
				lastAttempted: run,
				lastSuccessful: null,
			};
			scans.lastAttempted = run;
			if (s.coverage === "COMPLETE") scans.lastSuccessful = run;
			latest.set(key, scans);
			return {
				scans,
				run,
				mode: s.map ? "map" : "collect",
				startedAt: s.startedAt,
				updatedAt: s.updatedAt,
				coverage: s.coverage,
				items: s.items.length,
				pending: s.queue.size,
				gaps: s.gaps.length,
				bytes: s.bytes,
			};
		});
		// Return the latest comparable scan IDs even on earlier rows, preserving start order.
		const order = new Map(db.runs().map((run, i) => [run, i]));
		return history
			.sort((a, b) => (order.get(a.run) ?? 0) - (order.get(b.run) ?? 0))
			.map(({ scans, ...row }) => ({ ...row, ...scans }));
	} finally {
		db.close();
	}
}
