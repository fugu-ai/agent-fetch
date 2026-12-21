import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
	FetchError,
	type FetchTransport,
	type HttpCloakOptions,
	type TransportHeaders,
	type TransportResponse,
} from "../core/contracts.js";
import { connectProxy } from "../core/request.js";

type HttpCloakSession = { close(): void };
type HttpCloakProxy = {
	readonly port: number;
	registerSession(id: string, session: HttpCloakSession): void;
	unregisterSession(id: string): boolean;
	close(): void;
};
type HttpCloakModule = {
	Session: new (options: Record<string, unknown>) => HttpCloakSession;
	LocalProxy: new (options: Record<string, unknown>) => HttpCloakProxy;
};

let loading: Promise<HttpCloakModule> | undefined;

function load(): Promise<HttpCloakModule> {
	loading ??= import("httpcloak")
		.then((imported) => {
			const module = (
				imported && typeof imported === "object" && "default" in imported
					? imported.default
					: imported
			) as Partial<HttpCloakModule>;
			if (
				typeof module.Session !== "function" ||
				typeof module.LocalProxy !== "function"
			)
				throw new Error("Unsupported httpcloak module");
			return module as HttpCloakModule;
		})
		.catch(() => {
			loading = undefined;
			throw new FetchError(
				"TRANSPORT",
				"Optional httpcloak package is unavailable or not installed",
			);
		});
	return loading;
}

function normalize(options: HttpCloakOptions | undefined) {
	if (options !== undefined) {
		if (
			options === null ||
			typeof options !== "object" ||
			Array.isArray(options)
		)
			throw new RangeError("Invalid httpcloak options");
		for (const key of Object.keys(options))
			if (!["preset", "httpVersion", "tlsOnly"].includes(key))
				throw new RangeError(`Unknown httpcloak option: ${key}`);
	}
	const preset = options?.preset ?? "chrome-latest";
	if (typeof preset !== "string" || !preset.trim())
		throw new RangeError("Invalid httpcloak preset");
	const httpVersion = options?.httpVersion ?? "auto";
	if (!["auto", "h1", "h2", "h3"].includes(httpVersion))
		throw new RangeError("Invalid httpcloak httpVersion");
	const tlsOnly = options?.tlsOnly ?? false;
	if (typeof tlsOnly !== "boolean")
		throw new RangeError("Invalid httpcloak tlsOnly");
	return { preset, httpVersion, tlsOnly } as const;
}

function peek(
	stream: TransportResponse,
	limit: number,
	signal: AbortSignal,
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let settled = false;
		function cleanup() {
			stream.off("readable", onReadable);
			stream.off("end", onEnd);
			stream.off("error", onError);
			signal.removeEventListener("abort", onAbort);
		}
		function finish(error?: unknown) {
			if (settled) return;
			settled = true;
			cleanup();
			stream.pause();
			if (error) reject(error);
			else resolve(Buffer.concat(chunks, total));
		}
		function pump() {
			while (total < limit) {
				const chunk = stream.read(limit - total) as
					| Buffer
					| string
					| null;
				if (chunk === null) break;
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				chunks.push(bytes);
				total += bytes.length;
			}
			if (total >= limit || stream.readableEnded) finish();
		}
		const onReadable = () => pump();
		const onEnd = () => finish();
		const onError = (error: Error) => finish(error);
		const onAbort = () =>
			finish(
				signal.reason instanceof Error
					? signal.reason
					: new FetchError("ABORTED", "Fetch aborted"),
			);
		stream.on("readable", onReadable);
		stream.once("end", onEnd);
		stream.once("error", onError);
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) {
			onAbort();
			return;
		}
		pump();
	});
}

function replay(prefix: Buffer, source: TransportResponse): TransportResponse {
	let completed = false;
	const out = Readable.from(
		(async function* () {
			try {
				if (prefix.length) yield prefix;
				if (!source.readableEnded)
					for await (const chunk of source) yield chunk;
				completed = true;
			} finally {
				if (!source.readableEnded) source.destroy();
			}
		})(),
		{ objectMode: false },
	) as TransportResponse;
	out.statusCode = source.statusCode;
	out.headers = source.headers;
	out.complete = false;
	out.once("end", () => {
		out.complete = completed;
	});
	return out;
}

function proxyFailure(message: string) {
	if (
		/x509:|tls_handshake|failed to verify certificate|certificate (?:is not trusted|signed by unknown)/i.test(
			message,
		)
	)
		return new FetchError("TLS", "TLS verification failed");
	if (/deadline exceeded|i\/o timeout|dial timeout/i.test(message))
		return new FetchError("DIAL_FAILED", "Connection failed", "ETIMEDOUT");
	return new FetchError("DIAL_FAILED", "Connection failed");
}

/** Use httpcloak as the HTTPS transport for a single admitted hop. */
export function httpcloakTransport(
	options?: HttpCloakOptions,
): FetchTransport {
	const config = normalize(options);
	return {
		browserHeaders: true,
		async connect(request) {
			const module = await load();
			if (request.url.protocol !== "https:")
				throw new FetchError(
					"PROTOCOL",
					"httpcloak transport requires HTTPS",
				);
			const hostname = request.url.hostname.replace(/^\[|\]$/g, "");
			const seconds = Math.max(1, Math.ceil(request.timeoutMs / 1000));
			let proxy: HttpCloakProxy | undefined;
			let session: HttpCloakSession | undefined;
			let response: TransportResponse | undefined;
			const id = randomUUID();
			let cleaned = false;
			function cleanup() {
				if (cleaned) return;
				cleaned = true;
				try {
					proxy?.unregisterSession(id);
				} catch {
					// The proxy may already be stopping.
				}
				try {
					session?.close();
				} catch {
					// Releasing native handles is best effort.
				}
				try {
					proxy?.close();
				} catch {
					// Releasing native handles is best effort.
				}
			}
			try {
				proxy = new module.LocalProxy({
					preset: config.preset,
					timeout: seconds,
					maxConnections: 1,
					verify: true,
				});
				session = new module.Session({
					preset: config.preset,
					httpVersion: config.httpVersion,
					tlsOnly: config.tlsOnly,
					timeout: seconds,
					verify: true,
					allowRedirects: false,
					retry: 0,
					connectTo: { [hostname]: request.address },
					withoutCookieJar: true,
					withoutConditionalCache: true,
					disableEch: true,
				});
				proxy.registerSession(id, session);
				const headers: TransportHeaders = {
					...request.headers,
					"X-HTTPCloak-Session": id,
				};
				const dial = new AbortController();
				const forwardAbort = () => dial.abort(request.signal.reason);
				if (request.signal.aborted) forwardAbort();
				else
					request.signal.addEventListener("abort", forwardAbort, {
						once: true,
					});
				let dialExpired = false;
				const timer = setTimeout(() => {
					dialExpired = true;
					dial.abort(new FetchError("DIAL_FAILED", "Connection failed"));
				}, request.dialTimeoutMs);
				try {
					response = await connectProxy(
						request.url,
						proxy.port,
						headers,
						dial.signal,
					);
				} catch (error) {
					if (request.signal.aborted)
						throw (
							request.signal.reason ??
							new FetchError("ABORTED", "Fetch aborted")
						);
					if (dialExpired)
						throw new FetchError(
							"DIAL_FAILED",
							"Connection failed",
							"ETIMEDOUT",
						);
					if (error instanceof FetchError) throw error;
					throw new FetchError("DIAL_FAILED", "Connection failed");
				} finally {
					clearTimeout(timer);
					request.signal.removeEventListener("abort", forwardAbort);
				}
				response.once("close", cleanup);
				if (response.statusCode === 502) {
					const prefix = await peek(response, 2048, request.signal);
					const message = prefix.toString("utf8");
					if (message.startsWith("Request failed:")) {
						response.destroy();
						throw proxyFailure(message);
					}
					return {
						response: replay(prefix, response),
						address: request.address,
					};
				}
				return { response, address: request.address };
			} catch (error) {
				response?.destroy();
				cleanup();
				if (error instanceof FetchError) throw error;
				if (request.signal.aborted)
					throw (
						request.signal.reason ??
						new FetchError("ABORTED", "Fetch aborted")
					);
				throw new FetchError("TRANSPORT", "httpcloak request failed");
			}
		},
	};
}
