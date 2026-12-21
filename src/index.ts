import type { OutgoingHttpHeaders } from "node:http";
import metadata from "../package.json" with { type: "json" };
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import {
	FetchError,
	type FetchMetadata,
	type FetchOptions,
	type FetchResult,
	type Redirect,
	type TransportResponse,
} from "./core/contracts.js";
import { admitHop, resolveApproved, webUrl } from "./core/policy.js";
import { connect, connectTransport } from "./core/request.js";
import { limits, transfer } from "./core/transfer.js";

export * from "./core/contracts.js";
export { allowOrigins, outstandingLookups } from "./core/policy.js";

export const defaultUserAgent = `agent-fetch/${metadata.version}`;

function headersFor(
	url: URL,
	options: FetchOptions,
	decode: string[],
	hop: number,
	browserHeaders: boolean,
) {
	const headers: OutgoingHttpHeaders = {
		Host: url.host,
		"Accept-Encoding": decode.join(", ") || "identity",
	};
	if (!browserHeaders || options.userAgent !== undefined) {
		const ua =
			typeof options.userAgent === "function"
				? options.userAgent(new URL(url))
				: (options.userAgent ?? defaultUserAgent);
		if (typeof ua !== "string" || !ua.trim())
			throw new FetchError("PROTOCOL", "Invalid User-Agent");
		headers["User-Agent"] = ua;
	}
	if (!hop) {
		if (options.validators?.etag)
			headers["If-None-Match"] = options.validators.etag;
		if (options.validators?.lastModified)
			headers["If-Modified-Since"] = options.validators.lastModified;
	}
	return headers;
}

function checkOptions({
	timeoutMs = 10000,
	maxDials,
	maxLookups,
	transport,
}: FetchOptions) {
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
		throw new RangeError("Invalid timeoutMs");
	if (
		transport !== undefined &&
		(transport === null ||
			typeof transport !== "object" ||
			typeof transport.connect !== "function" ||
			(transport.browserHeaders !== undefined &&
				typeof transport.browserHeaders !== "boolean"))
	)
		throw new RangeError("Invalid transport");
	if (
		maxDials !== undefined &&
		(!Number.isSafeInteger(maxDials) || maxDials < 1)
	)
		throw new RangeError("Invalid maxDials");
	if (
		maxLookups !== undefined &&
		(!Number.isSafeInteger(maxLookups) || maxLookups < 1)
	)
		throw new RangeError("Invalid maxLookups");
	return timeoutMs;
}

/** Stream the final response into a fresh sink. Ends it on success and destroys it on failure. */
export async function streamFetch(
	input: string,
	sink: Writable,
	options: FetchOptions,
): Promise<FetchMetadata> {
	if (!sink.writable) throw new FetchError("SINK", "Expected a writable sink");
	// Keep operator policy fixed across redirects even if callbacks mutate the input options.
	options = Object.assign(Object.create(null), options);
	const controller = new AbortController();
	const signal = options.signal
		? AbortSignal.any([options.signal, controller.signal])
		: controller.signal;
	const progress = { bytes: 0, wireBytes: 0 };
	const redirects: Redirect[] = [];
	const sinkDone = finished(sink, { readable: false, cleanup: true }).catch(
		() => {
			controller.abort(new FetchError("SINK", "Sink failed"));
		},
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let release: (() => void) | undefined;
	let onAbort: (() => void) | undefined;
	function relinquish() {
		const fn = release;
		release = undefined;
		try {
			fn?.();
		} catch {
			throw new FetchError("PROTOCOL", "Failed to release admission");
		}
	}
	const aborted = () =>
		controller.signal.aborted
			? (controller.signal.reason as FetchError)
			: new FetchError("ABORTED", "Fetch aborted");
	try {
		const timeoutMs = checkOptions(options);
		const bounds = limits(options);
		const expires = performance.now() + timeoutMs;
		timer = setTimeout(
			() => controller.abort(new FetchError("TIMEOUT", "Fetch timed out")),
			timeoutMs,
		);
		const cancelled = new Promise<never>((_, reject) => {
			onAbort = () => reject(aborted());
			signal.addEventListener("abort", onAbort, { once: true });
		});

		async function follow() {
			signal.throwIfAborted();
			let url = webUrl(input);
			let from: string | undefined;
			let redirectStatus: number | undefined;
			for (let hop = 0; hop <= 5; hop++) {
				release = await admitHop(url, options, {
					hop,
					from,
					redirectStatus,
					purpose: options.purpose ?? "fetch",
					signal,
				});
				let response: TransportResponse | undefined;
				try {
					signal.throwIfAborted();
					const transport =
						url.protocol === "https:" ? options.transport : undefined;
					const headers = headersFor(
						url,
						options,
						bounds.decode,
						hop,
						transport?.browserHeaders === true,
					);
					const approved = await resolveApproved(url, options, signal);
					const connection = transport
						? await connectTransport(
								transport,
								url,
								approved,
								headers,
								signal,
								expires,
							)
						: await connect(url, approved, headers, signal, expires);
					response = connection.response;
					const { address } = connection;
					signal.throwIfAborted();
					const status = response.statusCode ?? 0;
					const info = { url: url.href, status, headers: response.headers };
					if (
						[301, 302, 303, 307, 308].includes(status) &&
						response.headers.location
					) {
						from = url.href;
						redirectStatus = status;
						redirects.push({
							url: options.rawRedirects ? url.href : url.origin + url.pathname,
							status,
							address,
						});
						try {
							url = webUrl(response.headers.location, url);
						} catch (error) {
							if (error instanceof FetchError) error.redirectStatus = status;
							throw error;
						}
						continue;
					}
					await transfer(response, info, bounds, sink, progress, signal);
					await sinkDone;
					signal.throwIfAborted();
					return {
						...info,
						address,
						redirects,
						...progress,
						fetchedAt: new Date().toISOString(),
					};
				} finally {
					response?.destroy();
					relinquish();
				}
			}
			const error = new FetchError("TOO_MANY_REDIRECTS", "Too many redirects");
			error.redirectStatus = redirectStatus;
			throw error;
		}

		return await Promise.race([follow(), cancelled]);
	} catch (err) {
		sink.destroy();
		if (err instanceof RangeError && !timer) throw err;
		const error = signal.aborted
			? aborted()
			: err instanceof FetchError
				? err
				: new FetchError("PROTOCOL", "HTTP transfer failed");
		throw Object.assign(error, progress);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal.removeEventListener("abort", onAbort);
		relinquish();
	}
}

/** GET with a bounded Buffer and a single deadline across admission, DNS, redirects and body. */
export async function safeFetch(
	input: string,
	options: FetchOptions,
): Promise<FetchResult> {
	const chunks: Buffer[] = [];
	const sink = new Writable({
		write(chunk: Buffer, _encoding, next) {
			chunks.push(chunk);
			next();
		},
	});
	const metadata = await streamFetch(input, sink, options);
	return { ...metadata, body: Buffer.concat(chunks, metadata.bytes) };
}
