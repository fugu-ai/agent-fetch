import { verifySnapshot } from "./collector/verification.js";
import { randomUUID } from "node:crypto";
import { openSync, closeSync, readSync, fstatSync } from "node:fs";
import {
	collect,
	type Job,
	type Policy,
	type Report,
} from "./collector/index.js";
import { summary } from "./collector/model.js";
import {
	Journal,
	blobPath,
	checkJob,
	matchesDigest,
} from "./collector/store.js";

const pageSize = 16,
	maxBytes = 8192;
const handle = { type: "string" };
const start = { type: "integer", minimum: 0 };
function tool(
	name: string,
	description: string,
	properties: Record<string, unknown>,
	required: string[],
) {
	return {
		name,
		description,
		inputSchema: {
			type: "object",
			properties,
			required,
			additionalProperties: false,
		},
	};
}
export const tools = [
	tool("collection", "Get the operator's job handle and fixed limits.", {}, []),
	tool(
		"collect",
		"Start this job once. Makes network requests under the configured policy.",
		{ job: handle },
		["job"],
	),
	tool(
		"resume",
		"Continue the same job with its remaining budget.",
		{ job: handle },
		["job"],
	),
	tool(
		"inspect",
		"Get coverage and page through originals and gaps by index.",
		{ job: handle, start },
		["job"],
	),
	tool(
		"verify",
		"Check original integrity and collection coverage. Use verifiedComplete to require both.",
		{ job: handle },
		["job"],
	),
	tool(
		"read",
		"Read untrusted original bytes as base64. start and limit are byte counts.",
		{
			artifact: handle,
			start,
			limit: { type: "integer", minimum: 1, maximum: maxBytes },
		},
		["artifact"],
	),
];

function failure(code: string) {
	return { error: code };
}
function totals(report: Report) {
	const {
		coverage,
		discovery,
		acquisition,
		requests,
		bytes,
		pending,
		acquired,
		stoppedBy,
	} = report;
	return {
		coverage,
		discovery,
		acquisition,
		requests,
		bytes,
		pending,
		acquired,
		stoppedBy,
	};
}
type Item = Report["items"][number];

type Original = Pick<Item, "hash" | "bytes"> & { verified?: string };
function revision(fd: number) {
	const stat = fstatSync(fd, { bigint: true });
	return stat.isFile()
		? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/")
		: undefined;
}
function excerpt(store: string, item: Original, offset: number, limit: number) {
	if (offset > item.bytes) return failure("INVALID_OFFSET");
	const fd = openSync(blobPath(store, item.hash), "r");
	try {
		// Verify on the opened file and avoid hashing the same immutable original for every page.
		const version = revision(fd);
		if (!version || (item.verified !== version && !matchesDigest(fd, item)))
			return failure("DAMAGED_ORIGINAL");
		const length = Math.min(limit, item.bytes - offset);
		const buf = Buffer.alloc(length);
		let copied = 0;
		while (copied < length) {
			const n = readSync(fd, buf, copied, length - copied, offset + copied);
			if (!n) return failure("DAMAGED_ORIGINAL");
			copied += n;
		}
		if (revision(fd) !== version) return failure("DAMAGED_ORIGINAL");
		item.verified = version;
		const display = buf.toString("utf8");
		const warnings = ["UNTRUSTED_CONTENT"];
		if (/\p{Default_Ignorable_Code_Point}|\p{Cf}/u.test(display))
			warnings.push("INVISIBLE_TEXT");
		if (
			/\bhidden\b|(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(display)
		)
			warnings.push("POSSIBLE_HIDDEN_TEXT");
		return {
			base64: buf.toString("base64"),
			start: offset,
			nextStart: offset + copied < item.bytes ? offset + copied : null,
			warnings,
		};
	} finally {
		closeSync(fd);
	}
}

// The operator selects one immutable policy and one run. No client-provided paths or URLs.
export function collectionTools(job: Job, policy: Policy, signal: AbortSignal) {
	checkJob(job);
	const jobId = randomUUID();
	const handles = new Map<string, Original>();
	const ids = new Map<string, string>();
	function describe(item: Item) {
		const artifact = ids.get(item.url) ?? randomUUID();
		ids.set(item.url, artifact);
		if (!handles.has(artifact))
			handles.set(artifact, { hash: item.hash, bytes: item.bytes });
		return { artifact, hash: item.hash, bytes: item.bytes };
	}
	function snapshot() {
		const db = new Journal(job);
		try {
			const state = db.load();
			if (state.map || JSON.stringify(state.policy) !== JSON.stringify(policy))
				return;
			return state;
		} finally {
			db.close();
		}
	}
	// Hold only the current inspection view. A new first page selects a fresh snapshot.
	let view:
		| (Pick<Report, "items" | "evidence"> & ReturnType<typeof totals>)
		| undefined;
	function page(start: number) {
		if (!view) return failure("START_INSPECTION_FIRST");
		const { items, evidence, ...counts } = view;
		const end = start + pageSize;
		const count = Math.max(items.length, evidence.length);
		if (start > count) return failure("INVALID_OFFSET");
		return {
			...counts,
			items: items.slice(start, end).map(describe),
			evidence: evidence
				.slice(start, end)
				.map(({ reason, stage, gate, conflicts }) => ({
					reason,
					stage,
					gate,
					conflicts,
				})),
			nextStart: end < count ? end : null,
		};
	}
	return async (name: string, args: Record<string, unknown>) => {
		const definition = tools.find((t) => t.name === name);
		if (
			!definition ||
			Object.keys(args).some(
				(k) => !Object.hasOwn(definition.inputSchema.properties, k),
			)
		)
			return failure("INVALID_ARGUMENTS");
		const { start = 0, limit = maxBytes } = args;
		if (
			typeof start !== "number" ||
			!Number.isSafeInteger(start) ||
			start < 0 ||
			typeof limit !== "number" ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > maxBytes
		)
			return failure("INVALID_ARGUMENTS");
		if (name === "collection")
			return {
				job: jobId,
				maxRequests: policy.maxRequests,
				maxBytes: policy.maxBytes,
				maxDocuments: policy.maxDocuments,
				timeoutMs: policy.timeoutMs,
			};
		if (name === "read") {
			const item =
				typeof args.artifact === "string" && handles.get(args.artifact);
			if (!item) return failure("UNKNOWN_ARTIFACT");
			try {
				return excerpt(job.store, item, start, limit);
			} catch {
				return failure("ORIGINAL_UNAVAILABLE");
			}
		}
		if (args.job !== jobId) return failure("UNKNOWN_JOB");
		try {
			if (name === "collect")
				return totals(await collect(policy, { ...job, signal }));
			if (name === "inspect") {
				if (start > 0) return page(start);
				view = undefined;
			}
			const state = snapshot();
			if (!state) return failure("POLICY_MISMATCH");
			if (name === "resume")
				return totals(
					await collect(policy, { ...job, resume: true, map: false, signal }),
				);
			if (name === "verify") {
				const { failed, ...result } = verifySnapshot(job.store, state);
				return { ...result, failed: failed.length };
			}
			const report = summary(job.run, state);
			view = {
				...totals(report),
				items: report.items,
				evidence: report.evidence,
			};
			return page(start);
		} catch {
			return failure("JOB_UNAVAILABLE");
		}
	};
}
