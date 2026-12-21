# Changelog

## 0.3.0

- Add streaming transfers, typed errors, cancellation, per-hop admission and redirect history. The client now identifies itself as agent-fetch, refuses local-only names and Azure WireServer, and checks declared response sizes early.
- Migration for callers that accept compressed content — non-identity responses now fail with ENCODED unless the caller explicitly enables bounded gzip or Brotli decoding. Prefer FetchError.code to matching error messages.
- Add offline extraction and a local SQLite collector with exact origin scope, robots handling, immutable originals, conditional revisits, recovery and a JSON Lines CLI. The collector requires Node 22.13+ with node:sqlite. The standalone core still supports Node 22+.

## 0.2.0

- Try approved addresses under one deadline. Document mixed-address policy and offline conformance checks.

## 0.1.0

- Fetch URLs using a caller policy with address pinning and response limits.
