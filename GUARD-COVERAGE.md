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
- [Scheduler checks](test/scheduler.test.js) exercise per-origin robots rules, redirect admission, independent sources, Retry-After, quotas and cancellation. [Boundary tests](test/boundaries.test.js) check extraction imports and common network APIs. This source check catches accidental coupling and does not sandbox untrusted code.
- [Installed CLI](test/archive.test.js) tests synthetic snapshots and process kills. [State and storage tests](test/invariants.test.js) cover log replay, writer exclusion, reader snapshots and publishing failures.

## Deployment assumptions

Run trusted policy callbacks, use a dedicated local archive directory, and constrain network access at deployment. A public IP can route to an internal service. URL checks cannot establish who owns a host or what a service will do. For shared origins, restrict paths with a positive allow predicate in the standalone core. The collector accepts whole origins only.

Apply the same checks to every side request, including robots.txt, sitemaps, feeds, previews and conditional requests. A hostname with a trailing dot can resolve like the undotted name while comparing differently in a deny predicate. Prefer an explicit allowlist. The exact-origin check treats the two names as distinct.

The transport uses a direct connection to a checked IP with `agent: false`. It deliberately ignores `HTTP_PROXY`, `HTTPS_PROXY` and `NODE_USE_ENV_PROXY`. Enforce any mandatory routing outside the process. Reproduce the direct-dial checks with the in-memory connection fixtures after building.

```sh
NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:1 HTTPS_PROXY=http://127.0.0.1:1 NO_PROXY='' node --test test/fetch.test.js
```

Untrusted documents, URLs, headers and page labels remain untrusted after collection. Avoid logging raw responses. Keep the local journal and configuration protected.
