import { randomUUID } from "node:crypto";
import { fits } from "../tool-result.js";
import type { Artifact } from "./model.js";
import type { OperatorPolicy } from "./operator.js";
import { contentWarnings, originalBytes, type Original } from "./original.js";
import {
	decodeSource,
	documentText,
	sourceLimit,
	type DocumentConverter,
	type TextView,
} from "./text.js";

export type Format = "raw" | "source_text" | "document_text";
export type RepresentationRequest = {
	format: Format;
	start?: number;
	cursor?: string;
	limit?: number;
};
type View = TextView & { artifact: string; format: Format; offset: number };
type Association = { item: Artifact; handle: Original };
export function validFormat(value: unknown): value is Format {
	return (
		value === "raw" || value === "source_text" || value === "document_text"
	);
}

function valid(request: RepresentationRequest) {
	if (!request || typeof request !== "object" || !validFormat(request.format))
		return false;
	const { format, start, cursor, limit } = request;
	if (
		Object.keys(request).some(
			(key) => !["format", "start", "cursor", "limit"].includes(key),
		)
	)
		return false;
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
		return false;
	return format === "raw"
		? cursor === undefined &&
				(start === undefined || (Number.isSafeInteger(start) && start >= 0))
		: start === undefined &&
				(cursor === undefined || typeof cursor === "string");
}

export function evidence(item: Artifact, artifact?: string) {
	return {
		acquisition: "complete",
		retention: item.retained === false ? "not_retained" : "retained",
		integrity: "unchecked",
		representation: "not_requested",
		status: item.status,
		mediaType: item.mediaType,
		bytes: item.bytes,
		hash: item.hash,
		...(artifact && { artifact }),
	};
}

// Search in byte units. Round text boundaries back to the start of a scalar.
// A page may shrink further to fit both escaped copies in the MCP envelope.
function page<T extends object>(
	data: Buffer,
	limit: number,
	raw: boolean,
	build: (part: Buffer) => T,
	cap: number,
) {
	const make = (length: number) => {
		if (!raw)
			while (
				length > 0 &&
				length < data.length &&
				(data[length] & 0xc0) === 0x80
			)
				length--;
		return { length, result: build(data.subarray(0, length)) };
	};
	let high = Math.min(data.length, limit, cap);
	let best = make(high);
	if (!best.length && data.length) return { error: "LIMIT_TOO_SMALL" };
	if (fits(best.result, cap)) return best.result;
	let low = 0;
	while (low + 1 < high) {
		const middle = Math.floor((low + high) / 2);
		const candidate = make(middle);
		if (fits(candidate.result, cap)) low = middle;
		else high = middle;
	}
	best = make(low);
	return best.length ? best.result : { error: "OUTPUT_LIMIT" };
}

export function representations(
	operator: OperatorPolicy,
	resolve: (artifact: string) => Association | { error: string },
	adapter?: DocumentConverter,
) {
	const { output, documentText: limits } = operator;
	const converter =
		limits &&
		adapter?.version === limits.version &&
		typeof adapter.convert === "function"
			? { version: adapter.version, convert: adapter.convert.bind(adapter) }
			: undefined;
	const formats: Format[] = ["raw", "source_text"];
	if (converter) formats.push("document_text");
	const views = new Map<string, View>();

	async function render(
		artifact: string | undefined,
		request: RepresentationRequest,
		preview?: { run: string; item: Artifact; bytes?: Buffer },
	) {
		if (!valid(request)) return { error: "INVALID_ARGUMENTS" };
		const { format, cursor, start = 0 } = request;
		const raw = format === "raw";
		const previous = cursor === undefined ? undefined : views.get(cursor);
		if (
			cursor !== undefined &&
			(!previous ||
				previous.artifact !== artifact ||
				previous.format !== format)
		)
			return { error: "INVALID_CURSOR" };
		const resolved = artifact ? resolve(artifact) : undefined;
		if (resolved && "error" in resolved) return resolved;
		const item = resolved?.item ?? preview?.item;
		if (!item) return { error: "INVALID_HANDLE" };
		const retained = item.retained !== false;
		const meta = {
			...evidence(item, artifact),
			format,
			...(preview && { run: preview.run }),
		};
		const limit = preview ? output.maxPreviewBytes : (request.limit ?? 8192);
		function unavailable(reason: string, integrity = "verified") {
			const result = {
				...meta,
				integrity,
				representation: "unavailable",
				reason,
			};
			if (integrity === "failed") delete result.artifact;
			return result;
		}
		if (!limit) return unavailable("PREVIEW_DISABLED", "unchecked");
		if (start > item.bytes) return { error: "INVALID_OFFSET" };
		let input = preview?.bytes;
		if (resolved) {
			// A zero-length read still verifies the original for a continuation
			// or an unavailable representation.
			let wanted = 0;
			if (!previous) {
				if (raw) wanted = Math.min(limit, output.maxBytes);
				else if (format === "source_text") wanted = sourceLimit;
				else if (converter && limits && item.bytes <= limits.maxInputBytes)
					wanted = item.bytes;
			}
			try {
				const result = originalBytes(
					operator.store,
					resolved.handle,
					start,
					wanted,
				);
				if (!result.buf) return unavailable("DAMAGED_ORIGINAL", "failed");
				input = result.buf;
			} catch {
				return unavailable("ORIGINAL_UNAVAILABLE", "failed");
			}
		}
		if (!input) return unavailable("ORIGINAL_UNAVAILABLE", "unchecked");
		const integrity = retained ? "verified" : "unchecked";
		function previewEvidence<T extends object>(result: T | { error: string }) {
			return preview && "error" in result && typeof result.error === "string"
				? unavailable(result.error, integrity)
				: result;
		}
		if (raw)
			return previewEvidence(
				page(
					input,
					limit,
					true,
					(part) => {
						const more = start + part.length < item.bytes;
						return {
							...meta,
							integrity,
							representation: more ? "truncated" : "complete",
							base64: part.toString("base64"),
							start,
							nextStart: more && retained ? start + part.length : null,
							warnings: contentWarnings(part.toString("utf8")),
							...(more && !retained && { reason: "PREVIEW_LIMIT" }),
						};
					},
					output.maxBytes,
				),
			);

		let view: TextView | { error: string };
		if (previous) view = previous;
		else if (format === "source_text") view = decodeSource(item, input);
		else {
			if (!retained || !converter || !limits)
				return unavailable("CONVERTER_UNAVAILABLE", integrity);
			if (item.bytes > limits.maxInputBytes) return unavailable("INPUT_LIMIT");
			view = await documentText(item, input, limits, converter);
		}
		if ("error" in view) return unavailable(view.error, integrity);
		const { data, reason, converterVersion } = view;
		const offset = previous?.offset ?? 0;
		const token = randomUUID();

		const result = page(
			data.subarray(offset),
			limit,
			false,
			(part) => {
				const more = offset + part.length < data.length;
				const text = part.toString("utf8");
				return {
					...meta,
					integrity,
					representation: more || reason ? "truncated" : "complete",
					text,
					warnings: contentWarnings(text),
					nextCursor: more && retained ? token : null,
					...(converterVersion && { converterVersion }),
					...(!retained && (more || reason)
						? { reason: "PREVIEW_LIMIT" }
						: reason
							? { reason }
							: {}),
				};
			},
			output.maxBytes,
		);
		if (artifact && "nextCursor" in result && result.nextCursor === token) {
			views.set(token, {
				artifact,
				format,
				offset: offset + Buffer.byteLength(result.text),
				data,
				reason,
				converterVersion,
			});
			// Decoded snapshots retain bounded data, independent of inspection cursors.
			const oldest = views.keys().next();
			if (views.size > 8 && !oldest.done) views.delete(oldest.value);
		}
		return previewEvidence(result);
	}

	return { formats, render };
}
