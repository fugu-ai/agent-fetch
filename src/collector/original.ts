import { openSync, closeSync, readSync, fstatSync } from "node:fs";
import type { Artifact } from "./model.js";
import { blobPath, matchesDigest } from "./store.js";

export type Original = Pick<Artifact, "hash" | "bytes"> & { verified?: string };
function revision(fd: number) {
	const stat = fstatSync(fd, { bigint: true });
	return stat.isFile()
		? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/")
		: undefined;
}
export function originalBytes(
	store: string,
	item: Original,
	offset: number,
	limit: number,
) {
	if (offset > item.bytes) return { error: "INVALID_OFFSET" };
	const fd = openSync(blobPath(store, item.hash), "r");
	try {
		// Verify on the opened file and avoid hashing the same immutable original for every page.
		const version = revision(fd);
		if (!version || (item.verified !== version && !matchesDigest(fd, item)))
			return { error: "DAMAGED_ORIGINAL" };
		const length = Math.min(limit, item.bytes - offset);
		const buf = Buffer.alloc(length);
		let copied = 0;
		while (copied < length) {
			const n = readSync(fd, buf, copied, length - copied, offset + copied);
			if (!n) return { error: "DAMAGED_ORIGINAL" };
			copied += n;
		}
		if (revision(fd) !== version) return { error: "DAMAGED_ORIGINAL" };
		item.verified = version;
		return { buf };
	} finally {
		closeSync(fd);
	}
}

export function contentWarnings(display: string) {
	const warnings = ["UNTRUSTED_CONTENT"];
	if (/\p{Default_Ignorable_Code_Point}|\p{Cf}/u.test(display))
		warnings.push("INVISIBLE_TEXT");
	if (
		/\bhidden\b|(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(display)
	)
		warnings.push("POSSIBLE_HIDDEN_TEXT");
	return warnings;
}

export function excerpt(
	store: string,
	item: Original,
	offset: number,
	limit: number,
) {
	const result = originalBytes(store, item, offset, limit);
	if (!result.buf) return result;
	const { buf } = result;
	const copied = buf.length;
	const warnings = contentWarnings(buf.toString("utf8"));
	return {
		base64: buf.toString("base64"),
		start: offset,
		nextStart: offset + copied < item.bytes ? offset + copied : null,
		warnings,
	};
}
