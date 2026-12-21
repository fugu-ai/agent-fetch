import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";

export type Allow = (url: URL) => boolean;
export type Admission = boolean | { release(): void };
export type HopContext = Readonly<{
	hop: number;
	from?: string;
	redirectStatus?: number;
	purpose: string;
	signal: AbortSignal;
}>;
export type ResponseInfo = {
	url: string;
	status: number;
	headers: IncomingHttpHeaders;
};
export type TransportHeaders = OutgoingHttpHeaders;
export type HttpCloakOptions = {
	/** Browser preset from httpcloak. Defaults to chrome-latest. */
	preset?: string;
	/** HTTP protocol selection. Defaults to auto. */
	httpVersion?: "auto" | "h1" | "h2" | "h3";
	/** Apply only the TLS fingerprint and leave request headers as supplied. */
	tlsOnly?: boolean;
};
export type TransportRequest = {
	url: URL;
	address: string;
	headers: TransportHeaders;
	signal: AbortSignal;
	/** Absolute performance.now() deadline for the whole fetch. */
	expires: number;
	/** Time allowed to establish the connection for this address. */
	dialTimeoutMs: number;
	/** Remaining time allowed for the complete response. */
	timeoutMs: number;
};
export type TransportResponse = Readable & {
	statusCode?: number;
	headers: IncomingHttpHeaders;
	complete?: boolean;
};
export type FetchTransport = {
	/** Supply preset request headers, omitting the default User-Agent unless set. */
	browserHeaders?: boolean;
	/** Report the supplied address. Only throw DIAL_FAILED when no GET could have been sent. */
	connect(request: TransportRequest): Promise<{
		response: TransportResponse;
		address: string;
	}>;
};
export type FetchOptions = {
	allow: (url: URL, context: HopContext) => boolean;
	/** Additional restriction on each otherwise eligible address. */
	addresses?: (ip: string, url: URL) => boolean;
	mixedAddresses?: "reject" | "skip";
	/** Maximum dial attempts per hop after full address screening. Defaults to four. */
	maxDials?: number;
	/** Lower the shared limit of 32 outstanding system lookups. */
	maxLookups?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Optional single-hop transport. Redirects, admission and limits stay in the core. */
	transport?: FetchTransport;
	userAgent?: string | ((url: URL) => string);
	admit?: (url: URL, context: HopContext) => Admission | Promise<Admission>;
	purpose?: string;
	maxBytes?: number | ((response: ResponseInfo) => number);
	/** Hard upper bound on a response-specific maxBytes. Defaults to 2 MiB. */
	ceilingBytes?: number;
	maxWireBytes?: number;
	decode?: readonly ("gzip" | "br")[];
	/** Applied only to the original URL, never a redirect. */
	validators?: { etag?: string; lastModified?: string };
	/** Keep query strings in redirect history. The final URL always includes them. */
	rawRedirects?: boolean;
};
export type Redirect = { url: string; status: number; address: string };
export type FetchMetadata = ResponseInfo & {
	address: string;
	redirects: Redirect[];
	fetchedAt: string;
	bytes: number;
	wireBytes: number;
};
export type FetchResult = FetchMetadata & { body: Buffer };

export type FetchErrorCode =
	| "DENIED_URL"
	| "DENIED_ADDRESS"
	| "LOCAL_NAME"
	| "TOO_LARGE"
	| "ENCODED"
	| "TIMEOUT"
	| "ABORTED"
	| "TOO_MANY_REDIRECTS"
	| "DIAL_FAILED"
	| "TLS"
	| "PROTOCOL"
	| "TRANSPORT"
	| "LOOKUP_LIMIT"
	| "SINK";
export class FetchError extends Error {
	override name = "FetchError";
	redirectStatus?: number;
	bytes = 0;
	wireBytes = 0;
	constructor(
		readonly code: FetchErrorCode,
		message: string,
		readonly systemCode?: string,
	) {
		super(message);
	}
}
