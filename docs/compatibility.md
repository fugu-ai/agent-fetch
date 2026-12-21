# Archive and package compatibility

Run `npm ci --ignore-scripts` in a checkout with Git history, then run
`node scripts/compatibility.mjs`. CI runs this check on Node 22 and 24. The
script compiles pinned historical revisions with the checkout's TypeScript
toolchain and installs local tarballs in separate temporary directories. It
uses the shared synthetic archive fixture and performs no live HTTP requests.

| Historical version | Compatibility checked against the candidate |
| --- | --- |
| 0.7.0 at `9175ef0` | List, inspect, verify and compare completed and interrupted runs. Resume pending work under the same policy, retain committed artifacts and transfer accounting, and compare a later revision with the original baseline. The public scoped imports, TypeScript declarations and CLI entry points work from the installed tarball. The default verify command still fails with exit status one when an original is damaged. |
| 0.3.0 at `1dd5161` | List, inspect, verify and compare plaintext runs in place. Attempts to create or resume a run in that store fail. Start new work in a fresh directory and finish any interrupted 0.3.0 jobs with the original writer. |
| 0.6.0 at `9aca896` | Rejects resume of a 0.7.0 job using `directMedia: true`. Supplying the flag fails config validation. Removing it changes the policy and also fails. Use 0.7.0 or later with the original policy to continue. |

The suite compares saved files before and after read-only commands and rejected
writes, including journal bytes, keys, manifests and original blobs. SQLite can
recreate the WAL index and empty WAL as part of opening a database. The suite
excludes those transient files and includes any WAL containing records.

Starting with 0.6.0, import from `@fugu-ai/agent-fetch`,
`@fugu-ai/agent-fetch/collector` and `@fugu-ai/agent-fetch/extraction`.
The executable is still `agent-fetch`. The 0.7.0 `verify` contract reports
originals' integrity by default and exits zero if they all pass, even when
collection was partial. The candidate adds `verify --require-complete` to
require both integrity and complete collection.

Stop writers before backing up an archive and retain the full store and its
matching `collection.key` for encrypted checkpoints. See the
[storage and recovery guidance](../README.md#local-data).
