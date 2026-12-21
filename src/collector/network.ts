import { setTimeout as wait } from "node:timers/promises";
import {
	FetchError,
	safeFetch,
	streamFetch,
	type FetchOptions,
	type FetchMetadata,
	type FetchTransport,
	type ResponseInfo,
	type HopContext,
} from "../index.js";
import { httpcloakTransport } from "../transport/httpcloak.js";
import { parseRobots } from "../extraction/index.js";
import type { Event, State, Work, Artifact } from "./model.js";
import type { Stage } from "./store.js";

export class Stop extends Error {}
export class Deferred extends Error {}
export class Refusal extends Error {}
type Rules = ReturnType<typeof parseRobots>;
type RecordEvent = (event: Event) => void;

function retryAt(meta: ResponseInfo) {
	if (meta.status !== 429 && meta.status !== 503) return;
	const value = meta.headers["retry-after"]?.trim();
	const now = Date.now();
	const until =
		value && /^\d+$/.test(value)
			? now + Number(value) * 1000
			: Date.parse(value ?? "");
	return Number.isFinite(until) && until > now ? until : now + 30000;
}

// The collector dispatches serially. Each admission reserves a single hop, including redirects and robots.
export class Network {
	private robots = new Map<string, { rules: Rules; expires: number }>();
	private loadingRules = new Map<string, Promise<Rules>>();
	private transport?: FetchTransport;
	constructor(
		private state: State,
		private record: RecordEvent,
		private signal: AbortSignal,
		private remaining: () => number,
	) {
		if (state.policy.httpcloak)
			this.transport = httpcloakTransport(state.policy.httpcloak);
	}
	private settle(
		bytes: number,
		status?: number,
		error?: string,
		nextAt?: number,
		redirectDecision?: "refused",
		cooldownOrigin?: string,
	) {
		const hop = this.state.active;
		if (hop)
			this.record({
				type: "response",
				url: hop.url,
				bytes: Math.min(bytes, hop.limit),
				status,
				error,
				nextAt,
				redirectDecision,
				cooldownOrigin,
			});
	}
	private async reserve(
		url: URL,
		purpose: string,
		cap: number,
		signal: AbortSignal,
		delay: number,
	) {
		const s = this.state,
			p = s.policy;
		if (s.requests >= p.maxRequests || s.bytes >= p.maxBytes)
			throw new Stop("BUDGET_EXHAUSTED");
		const pause = (s.nextAt.get(url.origin) ?? 0) - Date.now();
		if (pause >= this.remaining() || pause >= p.requestTimeoutMs)
			throw new Deferred();
		if (pause > 0) await wait(pause, undefined, { signal });
		signal.throwIfAborted();
		if (this.remaining() <= 0) throw new Stop("TIME_BUDGET");
		this.record({
			type: "request",
			url: url.href,
			purpose,
			limit: Math.min(cap, p.maxBytes - s.bytes),
			deadline: Date.now() + Math.min(this.remaining(), p.requestTimeoutMs),
			nextAt: Date.now() + Math.max(delay, p.delayMs),
		});
	}
	private async transfer<T extends FetchMetadata>(
		purpose: string,
		cap: number,
		signal: AbortSignal,
		execute: (options: FetchOptions) => Promise<T>,
		robotsOrigin?: string,
	) {
		const p = this.state.policy;
		const isRules = robotsOrigin !== undefined;
		const timeoutMs = Math.min(this.remaining(), p.requestTimeoutMs);
		if (timeoutMs <= 0) throw new Stop("TIME_BUDGET");
		let admissionError: unknown;
		let status: number | undefined;
		let cooldown: number | undefined;
		const admission = (
			url: URL,
			ctx: HopContext,
			decision: "approved" | "refused" | "deferred",
			reason?: string,
		) => {
			this.record({
				type: "admission",
				purpose,
				url: url.href,
				hop: ctx.hop,
				from: ctx.from,
				redirectStatus: ctx.redirectStatus,
				decision,
				reason,
			});
		};
		try {
			const meta = await execute({
				transport: this.transport,
				allow: (u, ctx) => {
					if (ctx.hop) this.settle(0, ctx.redirectStatus);
					const allowed =
						p.origins.includes(u.origin) ||
						p.documentOrigins.includes(u.origin);
					if (!allowed) admission(u, ctx, "refused", "DENIED_URL");
					return allowed;
				},
				signal,
				timeoutMs,
				purpose,
				maxDials: 4,
				maxLookups: 32,
				ceilingBytes: cap,
				maxWireBytes: cap,
				maxBytes: (response) => {
					// Record the server's instructions even if its body is rejected.
					status = response.status;
					cooldown = retryAt(response);
					return this.state.active?.limit ?? 0;
				},
				admit: async (u, ctx) => {
					try {
						ctx.signal.throwIfAborted();
						const rules = isRules
							? undefined
							: await this.rules(u.origin, ctx.signal);
						if (rules && !rules.allowed(u.href))
							throw new Refusal("ROBOTS_DENIED");
						await this.reserve(
							u,
							purpose,
							cap,
							ctx.signal,
							rules?.crawlDelayMs ?? 0,
						);
						admission(u, ctx, "approved");
						return true;
					} catch (e) {
						if (ctx.signal.aborted) return false;
						const reason =
							e instanceof Deferred
								? "RETRY_LATER"
								: e instanceof Refusal || e instanceof Stop
									? e.message
									: e instanceof FetchError
										? e.code
										: "FAILED";
						admission(
							u,
							ctx,
							e instanceof Deferred || e instanceof Stop
								? "deferred"
								: "refused",
							reason,
						);
						admissionError = e;
						return false;
					}
				},
			});
			this.settle(
				meta.wireBytes,
				meta.status,
				undefined,
				cooldown,
				undefined,
				meta.status === 429 ? robotsOrigin : undefined,
			);
			if (isRules && meta.status === 429) throw new Deferred();
			return meta;
		} catch (err) {
			const error = admissionError ?? err;
			const redirectStatus =
				err instanceof FetchError ? err.redirectStatus : undefined;
			if (this.state.active?.purpose === purpose)
				this.settle(
					err instanceof FetchError ? err.wireBytes : 0,
					redirectStatus ?? status,
					err instanceof FetchError ? err.code : "FAILED",
					cooldown,
					redirectStatus ? "refused" : undefined,
					status === 429 ? robotsOrigin : undefined,
				);
			if (isRules && status === 429 && !signal.aborted) throw new Deferred();
			throw error;
		}
	}
	async rules(origin: string, signal = this.signal): Promise<Rules> {
		signal.throwIfAborted();
		const cached = this.robots.get(origin);
		if (cached && cached.expires > Date.now()) return cached.rules;
		const saved = this.state.robots.get(origin);
		if (saved && saved.expires > Date.now()) {
			const rules = parseRobots(saved.body);
			this.robots.set(origin, { rules, expires: saved.expires });
			return rules;
		}

		const inflight = this.loadingRules.get(origin);
		if (inflight) {
			const rules = await inflight;
			signal.throwIfAborted();
			return rules;
		}
		const load = this.loadRules(origin, signal);
		this.loadingRules.set(origin, load);
		try {
			return await load;
		} finally {
			this.loadingRules.delete(origin);
		}
	}
	private async loadRules(origin: string, signal: AbortSignal) {
		const url = `${origin}/robots.txt`;
		const res = await this.transfer(
			"robots",
			1024 * 1024,
			signal,
			(options) => safeFetch(url, options),
			origin,
		);
		const missing = res.status >= 400 && res.status < 500;
		if (
			missing
				? this.state.policy.robotsUnavailable === "deny"
				: res.status < 200 || res.status >= 300
		)
			throw new Refusal("ROBOTS_UNAVAILABLE");
		signal.throwIfAborted();
		const body = missing ? "" : res.body.toString("utf8");
		const rules = parseRobots(body);
		const expires = Date.now() + 86400000;
		this.record({
			type: "robots",
			origin,
			body,
			expires,
			nextAt: Date.now() + rules.crawlDelayMs,
		});
		this.robots.set(origin, { rules, expires });
		return rules;
	}
	async fetch(work: Work, stage: Stage, prior?: Artifact) {
		const p = this.state.policy;
		const cap =
			work.kind === "document"
				? p.maxFileBytes
				: work.kind === "page" && !this.state.map
					? Math.max(p.maxFileBytes, p.maxPageBytes)
					: p.maxPageBytes;
		const validators = prior
			? { etag: prior.etag, lastModified: prior.lastModified }
			: undefined;
		return this.transfer(work.kind, cap, this.signal, (options) =>
			streamFetch(work.url, stage, { ...options, validators }),
		);
	}
}
