import { fits } from "../tool-result.js";
import {
	representations,
	validFormat,
	evidence as describe,
	type Format,
	type RepresentationRequest,
} from "./representations.js";
import type { DocumentConverter } from "./text.js";
import { randomUUID } from "node:crypto";
import {
	type Report,
	agentRun,
	agentStatus,
	sameOperator,
} from "./acquisition.js";
import { coverageIndex, type Artifact, type State } from "./model.js";
import type { OperatorPolicy } from "./operator.js";
import { excerpt, type Original } from "./original.js";
import { Journal, journalRevision } from "./store.js";
import { verifySnapshot } from "./verification.js";

type Cursor = { run: string; through: bigint; offset: number };
type Handle = Original & { run: string; commit: bigint; url: string };
const maxHandles = 256;
const maxCursors = 32;

function issue<T>(entries: Map<string, T>, value: T, capacity: number) {
	const token = randomUUID();
	entries.set(token, value);
	if (entries.size > capacity) {
		const oldest = entries.keys().next();
		if (!oldest.done) entries.delete(oldest.value);
	}
	return token;
}

// These maps live for one trusted client session. Only the server-generated
// run ID crosses restarts. Never interpret a token as a path or a digest.
export function agentSession(
	operator: OperatorPolicy,
	converter?: DocumentConverter,
) {
	const handles = new Map<string, Handle>();
	const cursors = new Map<string, Cursor>();
	const { store, output } = operator;
	const { formats, render } = representations(operator, resolve, converter);
	function bounded<T extends object>(value: T) {
		return fits(value, output.maxBytes) ? value : { error: "OUTPUT_LIMIT" };
	}
	function visible(value: string) {
		const url = new URL(value);
		return url.origin + url.pathname;
	}
	function identify(run: string, commit: bigint, item: Artifact) {
		const { hash, bytes, url } = item;
		return item.retained === false
			? undefined
			: issue(handles, { run, commit, url, hash, bytes }, maxHandles);
	}

	function withRun<T>(
		run: string,
		visit: (
			state: State,
			through: bigint,
			commits: bigint[],
			encodedBytes: number,
		) => T,
		cursor?: Cursor,
	) {
		let journal: Journal | undefined;
		try {
			journal = new Journal({ store, run });
			const { state, position, commits, encodedBytes } = journal.snapshot(
				cursor?.through,
			);
			if (cursor && position !== cursor.through)
				return { error: "INVALID_CURSOR" };
			if (position === undefined) return { error: "UNKNOWN_RUN" };
			if (!sameOperator(state, operator)) return { error: "POLICY_MISMATCH" };
			return visit(state, position, commits, encodedBytes);
		} catch {
			return { error: "RUN_UNAVAILABLE" };
		} finally {
			journal?.close();
		}
	}

	function project(
		state: State,
		run: string,
		through: bigint,
		commits: bigint[],
	) {
		const { evidence, ...counts } = coverageIndex(state).overall;
		const base = {
			run,
			mode: state.mode,
			...counts,
			requests: state.requests,
			reservedBytes: state.active?.limit ?? 0,
			bytes: state.bytes,
			stoppedBy: state.stopped ?? null,
		};
		return { base, through, commits, evidence, originals: state.items };
	}
	type View = ReturnType<typeof project>;
	let cached: { revision: string; view: View } | undefined;

	function inspect(run: string, token?: string) {
		const cursor = token === undefined ? undefined : cursors.get(token);
		if (token !== undefined && (!cursor || cursor.run !== run))
			return { error: "INVALID_CURSOR" };
		let revision: string;
		try {
			revision = journalRevision(store);
		} catch {
			return { error: "RUN_UNAVAILABLE" };
		}
		if (
			cursor &&
			cached?.view.base.run === run &&
			cached.view.through === cursor.through &&
			cached.revision === revision
		)
			return page(cached.view, cursor.offset);
		return withRun(
			run,
			(state, through, commits, encodedBytes) => {
				const view = project(state, run, through, commits);
				const result = page(view, cursor?.offset ?? 0);
				// Bound retention to one projection. A larger snapshot or an evicted
				// continuation uses the original replay path, with the same cursor.
				if (
					"nextCursor" in result &&
					result.nextCursor &&
					encodedBytes <= 32 * 1024 * 1024 &&
					view.originals.length + view.evidence.length <= 32768
				) {
					cached = { revision, view };
				}
				return result;
			},
			cursor,
		);
	}
	function page(
		{ base: counts, through, commits, originals, evidence }: View,
		offset: number,
	) {
		const { run } = counts;
		const total = originals.length + evidence.length;
		const items: object[] = [],
			gaps: object[] = [];
		const base = { ...counts, items, evidence: gaps };
		let end = offset;
		const placeholder = "0".repeat(36);
		while (
			end < total &&
			end - offset < Math.min(output.maxItems, maxHandles)
		) {
			const item = originals[end];
			const list = item ? items : gaps;
			if (item) {
				const metadata = describe(
					item,
					item.retained === false ? undefined : placeholder,
				);
				list.push(
					operator.disclosure.urls
						? {
								...metadata,
								url: visible(item.url),
								finalUrl: visible(item.finalUrl),
							}
						: metadata,
				);
			} else {
				const { reason, stage, gate, conflicts, status } =
					evidence[end - originals.length];
				list.push({ reason, stage, gate, conflicts, status });
			}
			const candidate = {
				...base,
				nextCursor: end + 1 < total ? placeholder : null,
			};
			if (
				item &&
				operator.disclosure.urls &&
				!fits(candidate, output.maxBytes)
			) {
				// Long optional URLs must never make an original unreachable.
				list[list.length - 1] = describe(
					item,
					item.retained === false ? undefined : placeholder,
				);
			}
			if (!fits(candidate, output.maxBytes)) {
				list.pop();
				if (end === offset) return { error: "OUTPUT_LIMIT" };
				break;
			}
			if (item && item.retained !== false)
				Object.assign(list[list.length - 1], {
					artifact: identify(run, commits[end], item),
				});
			end++;
		}
		const nextCursor =
			end < total
				? issue(cursors, { run, through, offset: end }, maxCursors)
				: null;
		return { ...base, nextCursor };
	}

	function resolve(
		artifact: string,
	): { item: Artifact; handle: Handle } | { error: string } {
		const handle = handles.get(artifact);
		if (!handle) return { error: "INVALID_HANDLE" };
		let journal: Journal | undefined;
		try {
			journal = new Journal({ store, run: handle.run });
			const commit = journal.committed(handle.commit);
			if (!commit) return { error: "INVALID_HANDLE" };
			if (!sameOperator(commit, operator)) return { error: "POLICY_MISMATCH" };
			const { item } = commit;
			if (
				item.url !== handle.url ||
				item.hash !== handle.hash ||
				item.bytes !== handle.bytes
			)
				return { error: "INVALID_HANDLE" };
			return { item, handle };
		} catch {
			return { error: "RUN_UNAVAILABLE" };
		} finally {
			journal?.close();
		}
	}

	function read(
		artifact: string,
		start: number | RepresentationRequest = 0,
		limit = 8192,
	) {
		if (typeof start === "object") return represent(artifact, start);
		const resolved = resolve(artifact);
		if ("error" in resolved) return resolved;
		const { handle } = resolved;
		if (
			!Number.isSafeInteger(start) ||
			start < 0 ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 8192
		)
			return { error: "INVALID_ARGUMENTS" };
		try {
			return bounded(
				excerpt(
					store,
					handle,
					start,
					Math.min(limit, Math.floor((output.maxBytes - 512) / 3)),
				),
			);
		} catch {
			return { error: "ORIGINAL_UNAVAILABLE" };
		}
	}

	function verify(run: string) {
		return withRun(run, (state) => {
			const { failed, ...result } = verifySnapshot(store, state);
			return bounded({ run, ...result, failed: failed.length });
		});
	}
	function capabilities(active = false, operations?: string[]) {
		try {
			const status = agentStatus(operator, active);
			const base = {
				...status,
				...(operations && { operations }),
				formats: [...formats],
				retainOriginals: operator.retainOriginals,
			};
			const full = {
				...base,
				limits: operator.limits,
				output,
				...(operator.disclosure.origins && {
					origins: operator.settings.origins,
					documentOrigins: operator.settings.documentOrigins,
				}),
			};
			return fits(full, output.maxBytes) ? full : bounded(base);
		} catch {
			return { error: "STORE_UNAVAILABLE" };
		}
	}
	async function represent(artifact: string, request: RepresentationRequest) {
		return bounded(await render(artifact, request));
	}

	async function fetchOne(url: string, format?: Format, signal?: AbortSignal) {
		if (format !== undefined && !validFormat(format))
			return { error: "INVALID_ARGUMENTS" };
		let preview: Buffer | undefined;
		const report = await agentRun(
			operator,
			{ kind: "fetch", url },
			signal,
			format
				? (_item, bytes) => {
						preview = bytes;
					}
				: undefined,
		);
		return fetchResult(fetchSummary(report), format, preview);
	}
	async function fetchResult(
		report: ReturnType<typeof fetchSummary>,
		format?: Format,
		preview?: Buffer,
	) {
		const { run } = report;
		if (!report.acquired) {
			const gap = report.gap;
			return bounded({
				run,
				acquisition: report.pending ? "pending" : "failed",
				retention: "not_retained",
				integrity: "unchecked",
				representation: format ? "unavailable" : "not_requested",
				reason: gap?.reason ?? report.stoppedBy,
				status: gap?.status,
			});
		}
		const selected = withRun(run, (state, _through, commits) => {
			const item = state.items[0];
			return { item, artifact: identify(run, commits[0], item) };
		});
		if ("error" in selected) return selected;
		const { item, artifact } = selected;
		const base = { run, ...describe(item, artifact) };
		const result = format
			? await render(artifact, { format }, { run, item, bytes: preview })
			: base;
		const page =
			"error" in result
				? { ...base, representation: "unavailable", reason: result.error }
				: result;
		if (operator.disclosure.urls) {
			const visiblePage = {
				...page,
				url: visible(item.url),
				finalUrl: visible(item.finalUrl),
			};
			if (fits(visiblePage, output.maxBytes)) return visiblePage;
		}
		return bounded(page);
	}
	return { capabilities, inspect, verify, read, fetch: fetchOne, fetchResult };
}

export function fetchSummary(report: Report) {
	const { run, pending, acquired, stoppedBy } = report;
	const gap = report.gaps[0];
	return {
		run,
		pending,
		acquired,
		stoppedBy,
		gap: gap && { reason: gap.reason, status: gap.status },
	};
}
