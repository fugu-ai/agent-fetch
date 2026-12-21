# ADR 0001: Operator policy with agent-requested MCP targets

- **Status:** Proposed
- **Date:** 2026-12-21
- **Scope:** Local MCP server and its tools

## Context

The [current stdio server](../../README.md#local-mcp-tools) controls one prepared collection. The operator fixes the job, storage and run ID at startup. This works well for audited batches. To fetch one new filing, the operator must prepare another job and restart the server. Even a saved text file takes a base64 decoding step to read.

## Decision

The operator grants permissions. The agent chooses work within them. Support two explicit startup modes for one operator, one trusted client context and one private local store per server.

- **Locked job** preserves the existing command, serial dispatch, six tools, job handles, redaction and byte reads. Existing configurations stay locked.
- **Agent fetch** requires an explicit operator policy. The server creates a run for each new acquisition and can handle successive runs without restarting. Reject conflicting startup modes and invalid policies before accepting work.

Both modes use the collector for acquisition. Extract one coordinator from the [collector](../../src/collector/index.ts) with one owner for [network accounting and robots](../../src/collector/network.ts), journal events, publication and verification. A single fetch has one target and no discovery. Robots requests and admitted redirects still count. A collection adds a bounded discovery queue. Calling `safeFetch()` directly from MCP would omit collector responsibilities.

### Agent mode tools

Reject unknown fields. The table names required arguments first and encloses optional fields in brackets.

| Tool | Arguments | Result |
| --- | --- | --- |
| `capabilities` | none | Operations, formats, retention, effective limits, remaining aggregate allowance, activity and latest run reference |
| `fetch` | `url`, [`format`] | Run reference, acquisition evidence and an optional bounded preview |
| `collect` | `seeds`, [`depth`, `maxDocuments`, `delayMs`] | Run reference and coverage for the bounded crawl |
| `resume` | `run` | Continue pending work under its original limits |
| `inspect` | `run`, [`cursor`] | One snapshot page of progress, artifacts and gaps |
| `verify` | `run` | Local integrity results and separate coverage evidence |
| `read` | `artifact`, `format`, [`start`, `cursor`, `limit`] | One bounded representation page |

An agent can submit a public document URL, receive a run reference and inspect that run for an artifact handle. It can then request decoded text or raw bytes without another network request. A failed preview leaves the acquisition evidence intact.

### Supporting decisions

1. [Policy and budget lifetime](0002-policy-and-budgets.md) defines admission, pacing, accounting and resume compatibility.
2. [Run and artifact identity](0003-run-and-artifact-identity.md) defines durable references, temporary handles and pagination.
3. [Representations and evidence](0004-representations-and-evidence.md) defines disclosure, output limits and optional conversion.
4. [Execution and recovery](0005-execution-and-recovery.md) defines concurrency, cancellation and crash ordering.

## Tradeoffs and alternatives

A fixed job alone forces operator intervention for every new target. Letting the agent edit configuration or select unrestricted destinations would give fetched instructions influence over permissions. The two modes cost an extra schema and compatibility suite. One active acquisition limits throughput and makes budget and recovery ordering easier to audit.

Defer multi-user access, scheduling, search, run enumeration, deletion, export and policy editing. Keep conversion optional and isolated.

## Implementation order

1. Characterize locked mode in tests. Extract the coordinator and exercise one-target and discovery plans against the same fixture ledger.
2. Add immutable policy snapshots and durable accounting. Test restart and compatibility before exposing agent-selected targets.
3. Add run references, bounded views and evidence. Exercise an entire fetch, restart, inspect and read sequence.
4. Wire the opt-in stdio mode and test concurrent control requests, cancellation and process interruption. Re-run locked mode compatibility checks.

The [README](../../README.md#local-mcp-tools) documents both startup modes and the available tools.
