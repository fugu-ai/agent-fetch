import type { IncomingMessage } from "node:http";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip } from "node:zlib";
import {
	FetchError,
	type FetchOptions,
	type ResponseInfo,
} from "./contracts.js";

const defaultLimit = 2 * 1024 * 1024;

function byteLimit(value: number, name: string) {
	if (!Number.isSafeInteger(value) || value < 0)
		throw new RangeError(`Invalid ${name}`);
	return value;
}

export function limits(options: FetchOptions) {
	const max = options.maxBytes ?? options.ceilingBytes ?? defaultLimit;
	const ceiling = byteLimit(
		options.ceilingBytes ?? (typeof max === "number" ? max : defaultLimit),
		"ceilingBytes",
	);
	const wire = byteLimit(options.maxWireBytes ?? ceiling, "maxWireBytes");
	const decode = [...(options.decode ?? [])];
	if (decode.some((x) => x !== "gzip" && x !== "br"))
		throw new RangeError("Invalid decode");
	if (typeof max !== "function" && byteLimit(max, "maxBytes") > ceiling)
		throw new RangeError("maxBytes exceeds ceilingBytes");
	return { max, ceiling, wire, decode };
}

export type Progress = { bytes: number; wireBytes: number };

export async function transfer(
	res: IncomingMessage,
	info: ResponseInfo,
	bounds: ReturnType<typeof limits>,
	sink: Writable,
	progress: Progress,
	signal: AbortSignal,
) {
	const { max, ceiling, wire, decode } = bounds;
	const limit =
		typeof max === "function"
			? max({ ...info, headers: { ...info.headers } })
			: max;
	if (!Number.isSafeInteger(limit) || limit < 0 || limit > ceiling)
		throw new FetchError("TOO_LARGE", "Invalid response maxBytes");
	const bodyless = info.status === 204 || info.status === 304;
	const encoding = bodyless
		? "identity"
		: (info.headers["content-encoding"] ?? "identity").trim().toLowerCase();
	if (encoding !== "identity" && !decode.some((x) => x === encoding))
		throw new FetchError("ENCODED", "Unsupported Content-Encoding");
	const length = Number(info.headers["content-length"] ?? 0);
	if (
		!bodyless &&
		(length > wire || (encoding === "identity" && length > limit))
	)
		throw new FetchError(
			"TOO_LARGE",
			"Declared body exceeds maxBytes or maxWireBytes",
		);

	const meter = new Transform({
		transform(chunk: Buffer, _encoding, next) {
			progress.wireBytes += chunk.length;
			if (progress.wireBytes > wire)
				return next(new FetchError("TOO_LARGE", "Body exceeds maxWireBytes"));
			next(null, chunk);
		},
	});
	// Count only acknowledged writes. Serial writes give a slow sink backpressure.
	const destination = new Writable({
		write(chunk: Buffer, _encoding, next) {
			if (chunk.length > limit - progress.bytes)
				return next(new FetchError("TOO_LARGE", "Body exceeds maxBytes"));
			sink.write(chunk, (err) => {
				if (!err) progress.bytes += chunk.length;
				next(err);
			});
		},
		final(next) {
			sink.end(next);
		},
	});
	const decoder =
		encoding === "gzip"
			? createGunzip()
			: encoding === "br"
				? createBrotliDecompress()
				: undefined;
	await pipeline([res, meter, ...(decoder ? [decoder] : []), destination], {
		signal,
	});
	if (!res.complete)
		throw new FetchError("PROTOCOL", "Incomplete HTTP response");
}
