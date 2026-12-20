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
