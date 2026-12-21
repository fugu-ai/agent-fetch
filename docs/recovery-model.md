# Bounded archive recovery model

**Decision for #59.** Keep the dependency-free model as an opt-in study and keep the model-derived regression in the installed CLI suite. Stop short of adding a formal checker or a model gate to the build. The model makes crash ordering cheap to explore. The installed test verifies that the real journal, HTTP fixture and blob store exhibit the expected recovery.

Run the study with `node scripts/recovery-model.mjs`. Run the implementation regressions with `npm run verify:recovery` and the generated implementation tests with `npm run verify:properties`.

## Scope and invariants

The [model](../scripts/recovery-model.mjs) starts with a durable queue of two distinct documents and a serial writer. Each successful body costs one abstract byte unit, the per-file reservation limit is two units, and the budget grid uses one to four requests and one to seven byte units. The actual reservation is the smaller of the file limit and the remaining byte budget.

The checker visits every reachable state and edge for each policy. It can crash before dispatch, during a staged body, after the body finishes, after settlement, after blob publication, after staging disposal, after commit, and again after reopening. Restart clears staging and settles the outstanding reservation before admitting fresh work. A crash preserves the durable ledger, published blobs and acquired references. The visited-state set collapses equivalent histories, including crash and restart cycles that leave the same state.

- Each dispatch follows a durable request reservation. The request and response sequences are append-only, a settlement matches its reservation exactly once, and at most one reservation is active.
- A completed transfer charges the modeled body cost. Recovery charges the full active reservation even if the process died before dispatch. Settled bytes plus reserved bytes stay within the byte budget, and reservations stay within the request budget.
- Publication follows a completed transfer and its settlement. A published blob may be orphaned across restart, and publication alone leaves the document pending. Reacquisition can reuse the same blob.
- Only commit removes a document from the pending queue. A committed reference has its published blob, survives restart, and the next reservation is for pending work. Staging stays separate from committed data and is cleared at startup.
- From every reachable state, a continuation without further crashes reaches completion or a budget stop with no unsettled reservation. Reopening a terminal state adds no request or response record.

The study treats journal appends and file publication as atomic transitions and models immutable, distinct blob contents by document identity. It abstracts the initial program setup, redirects, robots requests, source discovery, concurrent writers, transfer errors other than interruption, wall-clock limits, corruption and machine power loss. The installed suite separately exercises the feed cursor and corrupt or missing originals. The state count describes the abstraction and provides coverage of its modeled transitions.

## From traces to regressions

The checker prints the budget and shortest path found by breadth-first search when a transition invariant fails. Its built-in negative control changes only the model, charging zero for the second interrupted reservation for the same document. With four requests and seven byte units, the counterexample reserves, crashes, reopens and charges the first reservation, then repeats those steps and undercharges the second.

The [installed CLI regression](../test/archive.test.js) extends that trace with a crash after staging a prefix on the second attempt and a successful third attempt on the same document. The job has exactly enough request and byte budget for one earlier committed document, robots lookups and those three attempts. It asserts two separate full 512-byte interruption settlements, exactly one completed response for the target, the byte charge for each completed wire response, and an idle restart after commit. It also checks removal of the partial staging file and the committed blob bytes.

| Model trace or invariant failure | Executable regression in the installed CLI recovery suite |
| --- | --- |
| Reserve, crash before dispatch, then resume at a budget limit | Check both request and byte limits. The reservation is charged once, the document stays pending, and repeated resumes make no wire requests. |
| Reserve, stage a prefix, crash, then resume | Check that the partial file is discarded, its reservation is charged once, and the target is downloaded on resume. |
| Reserve, crash, resume and reserve, crash again, then resume to completion | Check both interruption settlements and the successful response on the same target against the installed fixture ledger. |
| Settle and publish, then crash before commit | Check that the valid blob is temporarily unreferenced, the queue stays pending, and resume publishes a committed reference. |
| Commit, crash, then resume | Check that the prior reference survives and its document is excluded from later wire requests. |

For a new trace, use the printed actions to choose where the CLI fixture kills the child. Assert the durable state with `inspect`, resume the same run, and compare the exported request and response records to the fixture's wire log with `assertLedger`. If a trace needs another kill point, add the hook to the preloaded fixture and run it against the installed CLI.

## Coverage and maintenance

The study checked **5,653 reachable states and 8,747 transitions across 28 policies**. The negative control produced the repeated-crash trace. The generated implementation suite runs 24 redirect scenarios in two link orders, 40 generated budget scenarios, and a deterministic exact-budget case. It covers HTTP policy, input variation, and real collector accounting on synthetic fixtures. It currently leaves out process kills. The recovery suite exercises real process exits, journal replay, staging, publication and manifest output through the installed package on selected schedules.

In one local Node 26 run, the model took about 0.1 seconds, the property test runner took about 5.7 seconds, and the recovery test runner took about 11.4 seconds including its test installation and excluding the TypeScript build. These measurements describe different workloads. A generated process-kill suite would test the implementation directly but would add process launches, fixture hooks and reproducibility work for every generated schedule. The bounded model requires maintaining the transition map and invariants whenever the recovery protocol changes. A formal checker in the build would also require a toolchain and a maintained correspondence with the implementation. The one added regression captures the extra schedule this study surfaced, and the existing build continues to validate the implementation.
