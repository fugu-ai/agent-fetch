# ADR 0002: Policy and budget lifetime

- **Status:** Proposed
- **Parent:** [ADR 0001](0001-operator-policy-and-agent-targets.md)

## Decision

Validate and freeze a versioned operator policy at startup. Persist its identity, canonical effective settings including defaults, and the validated task plan with each run. Resume requires the same version and exact canonical policy equality. Reuse the stored plan, elapsed time and spending. Return `POLICY_MISMATCH` before dispatch on any difference, even a tighter limit. Keep historical evidence intact. A new policy takes effect on restart. There is no automatic migration.

The operator selects the private store, retention, transport, origins for pages and documents, optional path restrictions, robots refusal behavior, representation and disclosure settings. Reject unknown settings and invalid bounds. A client may reduce depth or document count and increase minimum spacing. Reject requests outside policy instead of silently changing them.

Validate all seeds before any DNS lookup. Apply the relevant origin and path rules again to every discovered target and redirect. Match normalized URL origins and whole path segments. Reject ambiguous path encodings. Robots lookups have a dedicated rules path on admitted origins and grant no document access. Use the collector's robots handling for both plans. Preserve core scheme, port, address screening, pinning, redirect, size and deadline checks on every hop. Only the operator may select a transport or supply trusted predicates.

## Accounting

| Scope | Limits | Lifetime |
| --- | --- | --- |
| Resource | Page, file and wire byte caps, request timeout | Each applicable transfer |
| Task | Requests, documents, accounted body bytes, elapsed time | One run across all resumes |
| Aggregate | Optional total requests and accounted body bytes | All agent runs in this store across processes and policy changes |
| Output | Serialized response bytes, page items and preview size | Each response, including local reads |

Use the collector's response byte accounting for both ledgers. The direct transport guards wire and decoded sizes independently. Reject an explicit `maxWireBytes` with httpcloak because it delivers decoded bytes without an upstream wire count. Track usage even when aggregate ceilings are absent. Report an absent ceiling as `null`, exhausted as zero. Start with lifetime totals. Daily windows would require a separate reset rule. Use a dedicated agent store so locked jobs cannot be confused with aggregate usage.

Under the single writer lock, derive both balances from the same durable request and response records. Before dispatch, charge one request and reserve the smallest of the resource cap and remaining task and aggregate bytes. Count robots, redirects and retries individually. Stop before dispatch if any applicable allowance is exhausted. Settlement replaces reserved bytes with the recorded charge. Include outstanding reservations in remaining balances. [Interrupted transfers](0005-execution-and-recovery.md) consume their entire reservation once.

`delayMs` is a floor. Carry the per-origin next eligible time across runs and restarts. Honor the longest applicable operator, task, robots and cooldown constraint. Waiting consumes task time.

## Acceptance examples

- With 100 aggregate bytes left, a 200-byte resource cap and 80 task bytes left, reserve 80. A 30-byte settlement leaves 70 aggregate bytes. A crash before settlement leaves 20 after recovery.
- A new run cannot reset an exhausted total or skip a previous origin's cooldown. A local read uses no acquisition budget.
- A refused seed among valid seeds causes zero lookups. A refused redirect creates no request to its destination. Changing only transport settings prevents resume.

## Implementation notes

The internal [operator policy parser](../../src/collector/operator.ts) validates a version 1 snapshot before work begins. The [coordinator](../../src/collector/acquisition.ts) accepts fetch, collect and resume tasks against that snapshot. The locked MCP command still takes its existing collection configuration. Use this example with `agent-fetch mcp --policy operator.json`.

```json
{
  "version": 1,
  "store": "./agent-store",
  "origins": ["https://example.org"],
  "paths": { "https://example.org": ["/public"] },
  "maxRequests": 12,
  "maxBytes": 4194304,
  "maxWireBytes": 2097152,
  "delayMs": 500,
  "aggregate": { "maxRequests": 100, "maxBytes": 33554432 }
}
```

Limits at the top level constrain a resource or a run. Omit either aggregate limit for unlimited use of that dimension. Zero prohibits spending it. An omitted origin entry under `paths` imposes no additional prefix restriction on that admitted origin. An empty array permits no targets there. Only the dedicated rules lookup may request the exact `/robots.txt` URL on an admitted origin outside its path prefixes. Redirects to any other URL must stay on the original rules origin and satisfy its path policy at every hop. The resulting rules apply to the original origin.

The store path resolves at policy creation. A dedicated agent store records the snapshot inside the encrypted run start event. A locked writer cannot append to it. The [aggregate calculation](../../src/collector/aggregate.ts) replays journal history when a run opens or a balance is requested. This makes startup cost proportional to history. Live reservations use the current run state and the totals for all other runs. A concurrent reader reports reserved bytes without settling them. Only a writer can settle an interruption.

Single fetches may disable retention. Collections and document conversion require retained originals. Output and disclosure settings participate in policy identity. Their application to agent-facing responses belongs to [ADR 0004](0004-representations-and-evidence.md). Internal collector reports contain operator-facing URLs and must stay behind that boundary.
