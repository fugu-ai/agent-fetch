# ADR 0005: Execution and recovery

- **Status:** Proposed
- **Parent:** [ADR 0001](0001-operator-policy-and-agent-targets.md)

## Decision

Agent mode permits one active acquisition and one serial store writer. Keep the ordinary MCP tool request open until work stops. The stdio reader continues processing control messages while that request is pending. Locked job mode keeps its serial loop.

| During an acquisition | Behavior |
| --- | --- |
| `fetch`, `collect`, `resume` | Return `BUSY` immediately without creating a run or spending budget |
| `capabilities`, `inspect` | Read bounded committed snapshots including current reservation totals |
| `read`, `verify` | Return `BUSY` to keep expensive local work off the control path |
| Matching cancellation | Signal the acquisition and keep its slot until cleanup finishes |

Claim the slot before the first asynchronous startup step. Keep blocking acquisition work off the stdio reader. Serialize output frames, respect backpressure and bound queued output. Coalesce progress when needed. If the caller supplies a progress token, report bounded counts at committed milestones. Requests can finish out of order. Match responses by request ID.

## Stopping

Use [MCP cancellation](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation) for ordinary in-flight requests. These calls do not use MCP Tasks. Match `notifications/cancelled` by request ID, never by run reference. Ignore unknown, duplicate or late cancellations. Do not echo the reason. Suppress the cancelled request's response when cancellation wins. A completed commit survives either ordering.

On cancellation, disconnect, termination signal or task deadline, stop admitting work, abort waits and transfers, settle outstanding charges and discard staging. Keep committed items and pending work. Record the stop reason before releasing the slot. A deadline consumes the run's remaining time. Cancellation grants no new allowance. Use `inspect` to distinguish a stopped run from complete coverage. Only explicit `resume` can restart eligible pending work.

## Restart

Acquire the writer lock before recovery. Reconcile outstanding reservations for all agent runs, including runs from older policies, before reporting available budget or accepting new work. Append one full-limit interruption settlement per unresolved reservation. Replaying a settlement must never charge it twice. If reconciliation fails, refuse new acquisitions until the ledger is consistent.

Discard incomplete staging. A published blob without a committed item cannot satisfy pending work by itself. Verify committed originals before resume. Reopening the server performs no network work. Follow the [collector recovery model](../recovery-model.md) for publication ordering and [ADR 0003](0003-run-and-artifact-identity.md) for lost responses.

## Acceptance examples

- Hold a fixture response open. In the same stdio session obtain progress through inspection, reject a second acquisition and cancel the first before releasing the fixture.
- Cancel during pacing and during transfer. Confirm no later dispatch, no leaked slot and no duplicate settlement. A late notification for the earlier request cannot stop a new one.
- Kill after reservation, settlement, publication and commit in separate trials. Restart twice and start a different run first. Check remaining aggregate balances against the journal and confirm only committed originals are visible.

## Implementation notes

The [agent server](../../src/agent-mcp.ts) shares framing, initialization and tool result encoding with locked mode. It claims one slot before launching an [acquisition worker](../../src/agent-worker.ts). An atomic flag covers cancellation during startup and synchronous work. A message aborts an active wait or transfer. The slot stays occupied through journal cleanup. The terminal worker message confirms journal closure even when an OS lookup remains pending. Outstanding lookups continue to count toward the shared resolver limit until they settle.

A [session worker](../../src/agent-session.ts) owns handles and cursors, replays snapshots and checks originals. The stdio reader can process ping and cancellation while a replay is in progress. The server accepts up to eight pending tool calls. An acquisition waits for earlier idle status checks to release the recovery lock. Cancelling a synchronous local read suppresses its response while the operation finishes.

Progress counts committed start, resume, discovery, acquisition and gap events for the current call. Only one update can be waiting for the reader at a time. The server skips progress while stdout is blocked. Required replies wait for drain in order. A backlog above 128 frames or the larger of 256 KiB and two maximum responses disconnects the client and stops active work.

During acquisition, inspection reads a committed journal snapshot and capabilities reads balances without attempting recovery. Response size is bounded. Fresh inspection time grows with run history and aggregate replay time grows with store history. A new acquisition selects the most recent matching prior run in start order during the accounting pass. Resume retains the stricter check that all prior events preceded the original run. See the [synthetic replay benchmark](../../scripts/journal-replay.mjs).

Before waiting for origin pacing, record the planned wake time. After a crash, charge elapsed time through restart or the planned wake time, whichever comes first. This can include downtime but consumes no request or byte allowance.

A graceful interruption records the transfer settlement and an `INTERRUPTED` stop for pending work. A task deadline records `TIME_BUDGET` and exhausts the stored elapsed allowance. On reopening, the writer settles any remaining reservation before recording a missing stop. A failed recovery append aborts recovery. The next attempt replays durable entries, including any settlement that already succeeded.

The [stdio tests](../../test/agent-mcp.test.js) exercise live cancellation, restart and four hard crash boundaries. The [recovery tests](../../test/recovery-agent.test.js) cover failed recovery writes and deadlines. The [protocol tests](../../test/agent-protocol.test.js) exercise startup separation, bounded output and both retention modes.
