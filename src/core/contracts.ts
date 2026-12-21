import type { IncomingHttpHeaders } from "node:http";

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
