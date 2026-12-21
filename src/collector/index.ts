import { verifySnapshot } from "./verification.js";
import {
	events,
	finish,
	sameScope,
	type CollectOptions,
	type Report,
} from "./acquisition.js";
import type { CollectionConfig } from "./config.js";
import { publicUrl, summary, type State } from "./model.js";
import { Journal, type Job } from "./store.js";

export {
	events,
	type CollectOptions,
	type Progress,
	type Report,
} from "./acquisition.js";
export { plan, type CollectionConfig, type Policy } from "./config.js";
export type { Coverage } from "./model.js";
export type { Job } from "./store.js";
export async function collect(
	config: CollectionConfig,
	options: CollectOptions,
): Promise<Report> {
	return finish(events(config, options));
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
/** The original collector contract covers retained collection and map jobs. */
export function verify(job: Job) {
	const result = verifyArchive(job);
	const { mode, integrity } = result;
	if (mode === "fetch" || integrity === "UNCHECKED")
		throw new Error("Use verifyArchive for agent runs");
	return { ...result, mode, integrity };
}
/** Includes agent fetches and acquisitions with no retained original. */
export function verifyArchive(job: Job) {
	return read(job, (db, state) => ({
		run: job.run,
		...verifySnapshot(job.store, state),
		reconciliation: db.reconciliation(),
	}));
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
				mode: s.mode,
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
