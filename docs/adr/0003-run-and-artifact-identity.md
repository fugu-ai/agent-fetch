# ADR 0003: Run and artifact identity

- **Status:** Proposed
- **Parent:** [ADR 0001](0001-operator-policy-and-agent-targets.md)

## Decision

| Object | Identity and lifetime |
| --- | --- |
| Store | Persistent operator-selected directory, never a tool argument |
| Policy | Immutable versioned settings recorded with a run |
| Run | Server-generated opaque durable reference scoped to one store |
| Artifact | Immutable retained original identified by SHA-256, linked to a committed run item |
| Artifact handle | Random session-local reference to a run item and its original |
| Cursor | Temporary reference to a position in a fixed inspection or text view |

The client saves the durable `run` value for later inspection or resume. It cannot choose a new run ID. A run reference is a lookup key. Every lookup checks store membership and current policy. Resume follows [ADR 0002](0002-policy-and-budgets.md). For the first version apply the same exact policy check to historical tool reads. Operators retain local access to historical evidence.

To recover when a response was lost, `capabilities` returns the latest compatible agent run reference and state, or null. Record the run before dispatch. The active run is the latest while acquisition is in progress. There is no general listing. Clients must save references for older runs.

On restart, reacquire artifact handles through `inspect(run)`. Never resolve a path, URL or caller-supplied digest as a handle. Two items may share stored bytes while retaining distinct provenance. Check the committed association and integrity before serving content.

An initial inspection freezes a journal position. Continuations stay on that snapshot even as new items commit. A fresh inspection sees newer work. Bind cursors to session, view, run and, where applicable, artifact and representation version. Bound live views and handles with eviction. Return `INVALID_CURSOR` or `INVALID_HANDLE` on expiry or mismatch. Never silently restart a page.

## Acceptance examples

- After restart, the run still opens. An old handle and cursor fail. Fresh inspection yields a usable handle for the same digest.
- Two URLs with identical bytes keep distinct run items. Fetching a changed URL later leaves the earlier original readable.
- Commit an item between pages. It appears only in a new snapshot.

## Implementation notes

The internal [agent session](../../src/collector/session.ts) scopes reads to one immutable operator snapshot. The locked MCP interface is unchanged. The session exposes the latest compatible run through `capabilities().latest` and accepts saved run references in `inspect` and `verify`. Latest means most recently updated in journal order. A resume of pending work records its intent before dispatch so that an older run can become discoverable again. A completed run reopened without work keeps its original position.

A session holds up to 256 artifact handles and 32 inspection cursors. Each new issuance beyond capacity evicts the oldest entry of that kind. Create a fresh inspection to reacquire expired references. Raw reads verify the run policy and original commit through indexed journal lookups, then check the opened file with the [same reader](../../src/collector/original.ts) as locked jobs. Separate commits referencing one stored blob have separate handles.

Each inspection page shares one item allowance between retained originals and gap evidence, in that order. It returns at most the smaller of `output.maxItems` and 256 entries. A null `nextCursor` ends the snapshot. A continuation uses the saved event ID, including pending evidence as it existed at that point. For repeated pages of an unchanged store the session may keep one projection with up to 32,768 entries from at most 32 MiB of encrypted journal records. These are input limits, not a heap size guarantee. Changes to the database, write-ahead log or key file metadata cause a replay through the saved position. Larger or evicted views also replay. A fresh inspection always replays. No database transaction stays open between pages. Reads, verification and budget decisions never rely on the inspection cache.

The [offline identity tests](../../test/identity.test.js) exercise restart, concurrent commits, eviction, policy changes, store isolation and integrity. Text representations and their cursors belong to [ADR 0004](0004-representations-and-evidence.md).
