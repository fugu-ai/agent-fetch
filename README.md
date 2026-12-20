# agent-fetch

A bounded HTTP(S) GET for agents on Node.js 22+ (ES modules, TypeScript declarations, zero runtime dependencies). The caller decides which URLs an agent may visit.

Build locally with `npm ci --min-release-age=2` in this checkout. In the consuming project run `npm install --min-release-age=2 /path/to/agent-fetch`.

```js
import { allowOrigins, safeFetch } from "agent-fetch";
const allow = allowOrigins(["https://example.org"]);
const result = await safeFetch("https://example.org/", {
  allow,
  maxBytes: 256_000,
  timeoutMs: 5_000,
});
console.log(result.status, result.url, result.address);
console.log(result.headers["content-type"]);
console.log(result.body.toString("utf8"));
```

## Contract

- `allowOrigins` accepts exact web origins. Scheme matters. Subdomains require separate entries. For shared hosts supply your own synchronous `(url: URL) => boolean` that checks origin and path. Only literal `true` admits a hop.
- Every hop, including up to five redirects, requires HTTP or HTTPS, a default port, no credentials and fresh permission before DNS. By default, a missing answer or any non-global address rejects the request. Set `mixedAddresses: "skip"` to discard non-global addresses from a mixed answer. An entirely disallowed answer always fails. Literal IPs get the same address check. IPv6 is limited to global unicast space with additional special ranges excluded.
- Each hop uses one lookup. Distinct approved IPs are tried in resolver order. A failed TCP connection can advance to the next address. Each dial gets an equal share of the time remaining for untried addresses, so a stalled first dial leaves room for fallback. Host and TLS verification use the requested authority. The response's `address` is the pinned IP of the final hop.
- Once TCP connects, TLS failures, response errors and HTTP statuses are final. No connection pooling or replay after connection.
- One deadline (10 seconds by default) covers lookup through final body. The OS may finish a lookup after timeout, but the result is discarded. The final body is a raw Buffer capped at 2 MiB by default. Oversize responses reject. HTTP errors such as 404 return their status and body.
- The client requests identity encoding. It does not decompress, run JavaScript, store cookies, retry HTTP requests, rate-limit, authenticate, or determine issuer ownership. Treat all content as untrusted. Bound any subsequent decoding separately. IP checks cannot identify private services routed through public addresses.

Run `npm test` for offline tests and `npm run lint` for type and lint checks. See the [egress guard review](GUARD-COVERAGE.md) for the checklist, tested guarantees and integration limits.

[MITNC-1.0](LICENSE)
