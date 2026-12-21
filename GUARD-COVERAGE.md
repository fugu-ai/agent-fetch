# Egress guard contract review

An independent pass compared the six requirements in [issue 2](https://github.com/fugu-ai/agent-fetch/issues/2) with the implementation at `8405542`. The review used the exported API, a synthetic resolver and in-memory sockets with Node's HTTP parser. No real hosts or certificates were contacted. This is an offline conformance review. Deployment-specific network controls and TLS validation remain separate integration checks.

Run `npm test` to reproduce the [checks](test/fetch.test.js). Test names below are abbreviated.

| Requirement | Contract and evidence |
| --- | --- |
| Address literals | “Non-global literal categories” tests decimal, octal and hexadecimal IPv4, mapped and compatible IPv6, NAT64, both unspecified addresses, link-local, unique-local and scoped literals. These cases stop before lookup or connection. “IPv6 literals” checks a permitted literal with a bracketed Host header. |
| DNS | “Only the checked IP reaches connect” checks one lookup and a literal socket destination. “Mixed answers” and “filtering still refuses” verify the default whole-set rejection and optional filtering. “Unreachable IPv6” checks fallback within the same approved set. |
| URL authority | “Invalid policies, ports, credentials” checks rejected userinfo and non-default ports. “Same canonical hostname” checks an explicit default port, IDNA, punycode, case and percent encoding across the exact-origin policy, lookup and request. A trailing dot is distinct from an undotted origin. |
| Redirects | “Every hop requires permission”, “relative redirect”, “bound redirect chains” and “HTTP redirect requires separate permission” verify a fresh decision before lookup, fresh address checks and a five-redirect cap. The predicate controls HTTPS-to-HTTP transitions. Use only HTTPS origins to require HTTPS throughout. |
| Responses | “Chunked payload cap” checks exact size, one excess byte and trailers. The body budget measures payload bytes. Trailers are excluded from the returned headers and body. “Runtime header byte limit” exercises Node's parser limit separately. A caller-set header count ceiling and rejection based on field count are outside this API. The library leaves count handling to Node. “Periodic body progress” advances a test clock across a redirect and multiple body chunks to verify a single deadline. |
| TLS | “Only the checked IP”, “same canonical hostname” and the fallback tests verify literal destination, original DNS hostname for SNI, certificate verification enabled, and no retry on a simulated certificate error. IP literals omit the DNS SNI name. Real handshakes, trust stores and certificate name matching by the TLS implementation are outside these in-memory tests. |

## Changes in 0.3.0

The table above records the original review. The newer tests below extend that evidence. They do not constitute a new independent audit.

- [Core conformance](test/fetch.test.js) covers local-only names, Azure WireServer, address predicates, explicit request settings, dial and lookup limits, pre-hop admission and release, typed cancellation, redirect history, first-hop validators, encoding limits and early rejection of oversized declared bodies. The client requests identity by default and refuses other encodings unless opted in. The OS can continue a lookup after cancellation.
- [Streaming](test/core-stream.test.js) feeds 500 MiB from an in-memory socket into a slow sink and checks peak process memory growth and outstanding payload. HTTP payload bytes exclude headers, trailers, TCP overhead and bytes rejected by the parser. Buffer mode also needs memory for concatenation. Callers control their own sinks and subsequent processing.
- [Local TLS](test/tls.test.js) runs separately with `npm run test:tls`. It maps the dial to a temporary loopback server and tests actual TLS with matching, wrong-name and untrusted certificates. It does not exercise public DNS, the deployment trust store or real external routes.
- [Scheduler checks](test/scheduler.test.js) exercise per-origin robots rules, redirect admission, independent sources, Retry-After, quotas and cancellation. [Boundary tests](test/boundaries.test.js) check extraction imports and common network APIs. Run `npm run verify:architecture` to check core imports, extraction, converter separation and ownership of HTTP and DNS calls. This source check catches accidental coupling and does not sandbox untrusted code.
- [Installed CLI](test/archive.test.js) tests synthetic snapshots and process kills. [State and storage tests](test/invariants.test.js) cover log replay, writer exclusion, reader snapshots and publishing failures.

## Deployment assumptions

Run trusted policy callbacks, use a dedicated local archive directory, and constrain network access at deployment. A public IP can route to an internal service. URL checks cannot establish who owns a host or what a service will do. For shared origins, restrict paths with a positive allow predicate in the standalone core. Locked collection accepts whole origins. Agent mode also supports operator-defined path prefixes. The robots lookup is restricted to the exact rules URL on an admitted origin. See the [operator](test/operator.test.js) and [discovery and redirect](test/schedule-robots.test.js) tests.

Apply the same checks to every side request, including robots.txt, sitemaps, feeds, previews and conditional requests. A hostname with a trailing dot can resolve like the undotted name while comparing differently in a deny predicate. Prefer an explicit allowlist. The exact-origin check treats the two names as distinct.

The default transport uses a direct connection to a checked IP with `agent: false`. It deliberately ignores `HTTP_PROXY`, `HTTPS_PROXY` and `NODE_USE_ENV_PROXY`. The optional httpcloak transport also connects to the checked IP and rejects proxy settings. Enforce any mandatory routing outside the process. Reproduce the direct-dial checks with the in-memory connection fixtures after building.

```sh
proxy=http://synthetic-user:synthetic-secret@proxy.invalid:8080
NODE_USE_ENV_PROXY=1 NO_PROXY='' no_proxy='' HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" \
  http_proxy="$proxy" https_proxy="$proxy" node --test test/fetch.test.js
```

The controlled proxy-environment regression checks a failed direct dial, confirms
there is no proxy retry, and checks the public error for synthetic credentials
and the destination address. It does not test transparent network routing or
the deployment's firewall. Deployments that mandate a proxy must enforce their
routing and egress restrictions outside this process and verify the effective
route in their own environment. If direct egress cannot meet that requirement,
do not deploy this transport there. The collector rejects unknown settings
such as `proxy`. Future route support would require explicit opt-in and a
separate review of destination validation, DNS resolution, redirects and
credential handling. A failed route must never trigger an automatic switch.

Untrusted documents, URLs, headers and page labels remain untrusted after collection. Avoid logging raw responses. Keep the local journal and configuration protected.

## Optional httpcloak transport

The `@fugu-ai/agent-fetch/httpcloak` adapter and the collector's `httpcloak` option are opt-in and lazily load the optional `httpcloak` peer package. Missing or unsupported installations fail with `FetchError.code` `TRANSPORT` before an address is used.

- **Scope and policy.** Admission, robots rules, redirect handling, DNS screening, address predicates, dial fallback budgets, deadlines and payload limits stay in the core. Only HTTPS hops use httpcloak; plain HTTP hops use the built-in direct transport. A redirect or robots fetch re-enters the same core path on every hop.
- **Address pinning.** Each approved address is passed to httpcloak through `connectTo` for the original hostname. The hostname remains in Host and SNI. This adapter uses one approved address. The proxy cannot reliably distinguish a failed dial from an interrupted response, so proxy failures stop the hop without trying another address. httpcloak's local-proxy `502` diagnostic is consumed and mapped to a typed error without including the destination hostname or address.
- **Session boundaries.** Each HTTPS hop starts a short-lived loopback `LocalProxy` and one registered `Session`, then closes both when the response closes or the attempt is aborted. Redirects are disabled, retries are zero, cookies and the conditional cache are disabled, ECH is disabled, certificate verification is enabled and no proxy or custom trust setting is accepted. The `LocalProxy` binds `127.0.0.1` on an ephemeral port for the hop. Other local processes can reach that port during the request; assume a trusted local host.
- **Deadlines and limits.** The fetch deadline bounds the local proxy request. A timeout waiting for headers cannot safely authorize another GET. Aborting or timing out the core response destroys the Node response stream and closes the proxy/session, cancelling upstream work. Bodies stream through the existing Node parser, backpressure and byte accounting. httpcloak's proxy decompresses upstream responses and removes `Content-Encoding` and `Content-Length`, so `maxBytes` and `maxWireBytes` observe delivered bytes rather than wire bytes when a server returns compressed content.
- **Client identification.** On HTTPS hops the httpcloak preset supplies browser headers and its User-Agent. The core omits its default `agent-fetch` User-Agent for that transport unless the caller sets `userAgent`. Use `tlsOnly` to omit preset HTTP headers and keep only the TLS fingerprint.
- **Evidence.** Offline tests use synthetic transports to check admission, redirects, DNS pinning and limits, and the native package to check a refused dial. The loopback TLS suite checks certificate rejection and error redaction. Real public-host behavior and trust-store integration remain deployment checks for the chosen httpcloak build.

## Dial and system resolver bounds

Each hop screens the full set of distinct answers before limiting connection
attempts to four by default. An explicit `maxDials` overrides that default.
The well-known NAT64 prefix `64:ff9b::/96` and the local-use prefix
`64:ff9b:1::/48` fall outside the allowed IPv6 global unicast range.
Widening that range for NAT64 would require screening the translated
destination and identifying the deployment's translation prefixes. A
deployment can use a network-specific prefix within global unicast space.
Use deployment egress controls where such translation is configured.

The system resolver rejects a 33rd outstanding lookup with `LOOKUP_LIMIT`.
`maxLookups` can set a lower admission threshold for an individual call.
`outstandingLookups()` includes submitted work queued by the system resolver
and calls that have timed out or been aborted while the underlying lookup
remains pending. Package copies share an atomic counter. Import the library in
the main thread before creating workers so they inherit that counter via
[Node worker environment data](https://nodejs.org/api/worker_threads.html#worker_threadssetenvironmentdatakey-value).
Already-running workers with a separate import have independent counters.
Let lookups settle before terminating a worker. Forced termination can
strand a reservation until the process exits. Centralize fetching in the
main thread when workers must be disposable.

Run `npm run build && node scripts/lookup-bench.mjs` for an offline
simulation of 128 simultaneous submissions with four resolver workers and
20 ms of simulated service time. One run admitted 32 and denied 96 at the
default, with a longest queue wait of 148 ms. A threshold of four admitted
four and denied 124, with a longest queue wait below 1 ms. These results
measure the synthetic burst and exclude unrelated pool contention and live
DNS latency. The OS-backed `dns.lookup` path preserves system name service
behavior, including hosts files and platform-specific resolver policies.
Node's c-ares-backed `dns.resolve*` APIs avoid the libuv worker pool by
sending DNS queries directly. Switching to them would change name service
semantics and require handling separate record queries and resolver
cancellation before screening and pinning their answers.
