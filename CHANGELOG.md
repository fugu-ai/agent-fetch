# Changelog

## Unreleased

- Agent-mode MCP now follows same-origin robots redirects to paths allowed by the operator. Each hop counts against the request budget.

## 0.9.0

- Start an opt-in local MCP server with `agent-fetch mcp --policy operator.json`. The operator sets destinations, retention, disclosure and limits. A trusted client can fetch one URL or collect from approved seeds.
- Use a dedicated agent store. Request and byte allowances and origin pacing persist across runs and restarts. Keep the same effective policy to inspect or resume a run. Existing locked jobs keep their six tools, startup arguments and archive format.
- Use `verifyArchive` in the library for agent archives. The locked collector’s `verify` retains its existing result types.
- Save the returned run reference. Use `inspect` to obtain temporary artifact handles, `verify` to check integrity and coverage, and `read` to page through raw bytes or source text. A checkout-only launcher supports optional isolated HTML and PDF conversion.
- Inspect committed work during acquisition, receive progress and cancel by request ID. Restart settles interrupted reservations without starting network work. Resume pending work explicitly.
- The default installation still has no runtime dependencies. Publishing remains disabled.

## 0.8.0

- Verify file integrity and collection coverage separately. Use `verifiedComplete` in the library or local MCP and `verify --require-complete` in the CLI to require both. The default integrity check and its exit codes are unchanged.
- Keep document expectations when duplicate references disagree about a URL. An existing run can now report partial coverage on replay if a download yielded only an HTML page.
- XML feeds and sitemaps report malformed references and keep previously emitted links. Escape literal ampersands as `&amp;` in XML. Gate classification recognizes forms following implicitly closed hidden paragraphs.
- Add the optional HTTPS transport hook and the separately installed httpcloak peer. Default installations have no runtime dependencies. The adapter stops on ambiguous proxy failures to avoid replaying a GET. Callers handling fetch errors should account for the new `TRANSPORT` code.
- Existing 0.7.0 archives need no migration. Transport configuration is part of the stored collection policy. Keep the same settings when resuming and use a new job to change them.
- Add installed recovery and historical compatibility checks, property tests and machine-readable release evidence. Parser comparisons, the bounded recovery model and CLI benchmarks run separately from the required checks.

## 0.7.0

- Opt in to direct MP4, ID3-tagged MP3 and WAV collection with `directMedia`. Existing configurations keep their stored policy identity. Enabled runs require a reader that understands the new policy to resume.
- Add an optional, separately installed HTML and PDF converter with process isolation and independent conversion results. The collector retains the original regardless of conversion outcome.
- Add a reproducible offline comparison of static discovery channels and check direct dialing under proxy environment settings.

## 0.6.0

- **Import migration** — Use `@fugu-ai/agent-fetch`, `@fugu-ai/agent-fetch/collector` and `@fugu-ai/agent-fetch/extraction`. The executable remains `agent-fetch`. Publishing stays disabled.
- Bound standalone fallback to four dials per hop by default. Share a hard limit of 32 outstanding system lookups across package copies and workers created after import. Lower it per request with `maxLookups`.
- Decode HTML named and numeric references, skip unusable charset hints and recover more links from malformed markup. Decoded references can change the URLs and labels recorded on a revisit.
- Add an opt-in local MCP command scoped to one operator-configured job. Inspect coverage and read verified original bytes using session handles. Existing stores need no migration.

## 0.5.0

- Explain missing items, distinguish link metadata changes from changed originals and show transfer totals and comparable scan history.
- Retry unmatched 304s once within budget. Refresh older records and responses with Vary unconditionally.
- Resume after robots rate limits, rotate repetitive paths and separate eligible link budgets from out-of-scope evidence. Reports can now contain up to twice maxEdges in references.
- Preserve classification conflicts and typed access restrictions in coverage evidence. The new gate field can affect callers constructing Classification objects.
- Inventory unreferenced blobs without deleting them. Back up the complete 0.4 store before upgrading. The first writer indexes existing records in place. Version 0.3 stores remain read-only.

## 0.4.0

- Record per-hop admission, redirect outcomes and pruning reasons. Check the original before committing its reference. Report discovery and acquisition coverage per source with the scope and evidence for each gap.
- Keep ambiguous nested listings uncertain. Require a complete baseline and two comparable complete observations for withdrawal.
- **Storage migration** — Finish existing jobs on 0.3.0. Legacy stores are read-only in 0.4.0. Select a fresh store for new jobs and preserve its private `collection.key` alongside the SQLite database. The README describes backup and restore.

## 0.3.0

- Add streaming transfers, typed errors, cancellation, per-hop admission and redirect history. The client now identifies itself as agent-fetch, refuses local-only names and Azure WireServer, and checks declared response sizes early.
- Migration for callers that accept compressed content — non-identity responses now fail with ENCODED unless the caller explicitly enables bounded gzip or Brotli decoding. Prefer FetchError.code to matching error messages.
- Add offline extraction and a local SQLite collector with exact origin scope, robots handling, immutable originals, conditional revisits, recovery and a JSON Lines CLI. The collector requires Node 22.13+ with node:sqlite. The standalone core still supports Node 22+.

## 0.2.0

- Try approved addresses under one deadline. Document mixed-address policy and offline conformance checks.

## 0.1.0

- Fetch URLs using a caller policy with address pinning and response limits.
