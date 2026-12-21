import http from "node:http";
import https from "node:https";
import net from "node:net";
import {
	FetchError,
	type FetchTransport,
	type TransportHeaders,
} from "./contracts.js";

// Only a failed TCP dial can advance to another IP. Never replay a sent GET.
const dialErrors = new Set([
	"ECONNREFUSED",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"EADDRNOTAVAIL",
	"EAFNOSUPPORT",
	"ENETDOWN",
	"ETIMEDOUT",
	"ECONNRESET",
]);

function request(
	url: URL,
	address: string,
	headers: http.OutgoingHttpHeaders,
	signal: AbortSignal,
	dialMs?: number,
) {
	return new Promise<http.IncomingMessage | FetchError>((resolve, reject) => {
		let dialing = true;
		let incoming: http.IncomingMessage | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		function connected() {
			dialing = false;
			clearTimeout(timer);
		}
		const secure = url.protocol === "https:";
		const client = secure ? https : http;
		const req = client.get(
			{
				hostname: address,
				port: secure ? 443 : 80,
				insecureHTTPParser: false,
				maxHeaderSize: http.maxHeaderSize,
				path: url.href.slice(url.origin.length),
				headers,
				servername: net.isIP(url.hostname.replace(/^\[|\]$/g, ""))
					? ""
					: url.hostname,
				rejectUnauthorized: true,
				agent: false,
				signal,
			},
			(res) => {
				connected();
				// The parser can fail before the waiting transfer installs its listeners.
				incoming = res;
				res.on("error", reject);
				resolve(res);
			},
		);
		req.once("socket", (socket) => {
			if (!socket.connecting) return connected();
			socket.once("connect", connected);
			if (dialMs !== undefined) {
				timer = setTimeout(
					() =>
						req.destroy(
							Object.assign(new Error("Connection timed out"), {
								code: "ETIMEDOUT",
							}),
						),
					dialMs,
				);
			}
		});
		req.once("close", () => clearTimeout(timer));
		req.on("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			const code = error.code ?? "";
			if (incoming) {
				// Framing errors can arrive on the request after the response event.
				incoming.destroy(error);
				return;
			}
			if (dialing && dialErrors.has(code)) {
				resolve(new FetchError("DIAL_FAILED", "Connection failed", code));
			} else if (
				secure &&
				/^(?:CERT_|ERR_TLS_|ERR_SSL_|DEPTH_|SELF_SIGNED_|UNABLE_TO_)/.test(code)
			) {
				reject(new FetchError("TLS", "TLS verification failed", code));
			} else {
				reject(
					new FetchError(
						"PROTOCOL",
						"HTTP request failed",
						dialErrors.has(code) || code.startsWith("HPE_") ? code : undefined,
					),
				);
			}
		});
		req.on("upgrade", (_response, socket) => {
			socket.destroy();
			reject(new FetchError("PROTOCOL", "Protocol upgrade refused"));
		});
	});
}

export async function connect(
	url: URL,
	addresses: string[],
	headers: http.OutgoingHttpHeaders,
	signal: AbortSignal,
	expires: number,
) {
	for (const [index, address] of addresses.entries()) {
		signal.throwIfAborted();
		const remaining = expires - performance.now();
		if (remaining <= 0) throw new FetchError("TIMEOUT", "Fetch timed out");
		const left = addresses.length - index;
		const response = await request(
			url,
			address,
			headers,
			signal,
			left > 1 ? Math.ceil(remaining / left) : undefined,
		);
		if (!(response instanceof FetchError)) return { response, address };
		if (left === 1) throw response;
	}
	throw new FetchError("DIAL_FAILED", "No approved address");
}

export async function connectTransport(
	transport: FetchTransport,
	url: URL,
	addresses: string[],
	headers: TransportHeaders,
	signal: AbortSignal,
	expires: number,
) {
	for (const [index, address] of addresses.entries()) {
		signal.throwIfAborted();
		const remaining = expires - performance.now();
		if (remaining <= 0) throw new FetchError("TIMEOUT", "Fetch timed out");
		const left = addresses.length - index;
		try {
			const result = await transport.connect({
				url: new URL(url),
				address,
				headers: { ...headers },
				signal,
				expires,
				dialTimeoutMs:
					left > 1 ? Math.ceil(remaining / left) : Math.ceil(remaining),
				timeoutMs: Math.ceil(remaining),
			});
			if (
				!result ||
				result.address !== address ||
				!result.response ||
				typeof result.response.pipe !== "function"
			) {
				result?.response?.destroy?.();
				throw new FetchError("PROTOCOL", "Invalid transport response");
			}
			return result;
		} catch (error) {
			if (signal.aborted) throw error;
			if (
				left === 1 ||
				!(error instanceof FetchError) ||
				error.code !== "DIAL_FAILED"
			) {
				if (error instanceof FetchError) throw error;
				throw new FetchError("TRANSPORT", "Transport failed");
			}
		}
	}
	throw new FetchError("DIAL_FAILED", "No approved address");
}

/** Send one absolute-form HTTP request to a loopback proxy and return its response stream. */
export function connectProxy(
	url: URL,
	port: number,
	headers: TransportHeaders,
	signal: AbortSignal,
) {
	return new Promise<http.IncomingMessage>((resolve, reject) => {
		const req = http.get(
			{
				hostname: "127.0.0.1",
				port,
				path: url.href,
				insecureHTTPParser: false,
				maxHeaderSize: http.maxHeaderSize,
				headers,
				agent: false,
				signal,
			},
			(res) => {
				res.on("error", reject);
				resolve(res);
			},
		);
		req.on("error", (error: NodeJS.ErrnoException) => {
			if (signal.aborted) {
				reject(
					signal.reason ?? new FetchError("ABORTED", "Fetch aborted"),
				);
				return;
			}
			reject(
				new FetchError(
					"PROTOCOL",
					"HTTP request failed",
					error.code?.startsWith("HPE_") ? error.code : undefined,
				),
			);
		});
		req.on("upgrade", (_response, socket) => {
			socket.destroy();
			reject(new FetchError("PROTOCOL", "Protocol upgrade refused"));
		});
	});
}
