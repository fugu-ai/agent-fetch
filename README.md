# agent-fetch

Collect original web documents, keep their discovery history and compare snapshots from the command line or Node.js. A small standalone HTTP client enforces your URL policy at every hop. There are no runtime packages by default, no required background services and no browser installation. An optional transport can add browser TLS fingerprints.

## Try it locally

Use Node 22.13+ with `node:sqlite` for collection. The HTTP client and offline extraction work on Node 22+. The project is ESM with TypeScript declarations. Use this checkout or a local tarball. The package name is `@fugu-ai/agent-fetch`. It remains private and unpublished. The CLI command stays `agent-fetch`.

```sh
npm ci --min-release-age=2
node dist/cli.js --help
node dist/cli.js plan --url https://example.org/archive
printf '<a href="guide.pdf">Guide</a>' | node dist/cli.js extract --file - --base https://example.org/archive/
```

These two commands work offline. To install the CLI and library in another project, run `npm pack` here, then `npm install /path/to/fugu-ai-agent-fetch-0.9.0.tgz` there. Run the installed command with `npx --no-install agent-fetch`. This project is independent of the similarly named projects by Parassharmaa and teng-lin.

Imports through the old bare package name must move to `@fugu-ai/agent-fetch` and its subpaths. The command name and local store layout are unchanged from 0.5.

## Optional tools in the source checkout

- [Offline coverage study](docs/coverage-study.md) compares ordinary links, sitemaps, feeds and embedded data under the same budgets. Run `npm run study:coverage` to reproduce it.
- [Journal replay](scripts/journal-replay.mjs) measures recovery, status, pagination and new runs against synthetic encrypted stores. Run `npm run build && node scripts/journal-replay.mjs`.
- [Packed CLI performance](docs/performance.md) compares startup, time to the first retained file, memory, transfer costs and verified results across two revisions.
- [Isolated conversion](extras/conversion/README.md) converts retained HTML to Markdown or PDFs to text using a separate, locally built container. The caller selects the input bytes and handles conversion failures separately. The main package installs no converters.

## Collect an archive

For a single approved origin, use `agent-fetch collect --url https://example.org/archive --run first`. This permits traversal of that **entire origin** within the configured limits. For multiple sources, write a JSON configuration. Replace these example addresses with sources you have permission to collect.

```json
{
  "origins": ["https://example.org", "https://news.example.org"],
  "documentOrigins": ["https://files.example.org"],
  "seeds": ["https://example.org/archive/"],
  "feeds": ["https://news.example.org/releases.json"],
  "embedded": true,
  "sitemap": "skip",
  "maxRequests": 100,
  "maxDepth": 3,
  "delayMs": 500
}
```

```sh
agent-fetch plan --config collection.json
agent-fetch map --config collection.json --run preview
agent-fetch collect --config collection.json --run first --quiet
agent-fetch list
agent-fetch inspect --run first
agent-fetch verify --run first --require-complete
agent-fetch collect --config collection.json --run second --quiet
agent-fetch diff --from first --to second
```

- `plan` validates the settings without fetching. A discovered URL never grants permission. Each allowed origin includes a scheme. Put shared file hosts in `documentOrigins` to prevent traversal of their pages.
- `map` reads listings and records document candidates. It skips recognized document links. A page URL may still return a file, in which case map records a gap and discards the bytes.
- `collect` emits JSON Lines with a run ID, progress events and a final report. Omit `--run` to generate an ID. Use `--quiet` for just the report. Both modes persist progress before emitting it.
- Press Ctrl-C to interrupt. Run `agent-fetch resume --config collection.json --run first` to continue pending work with the same configuration. Completed work, spent limits and failed outcomes remain recorded. Start a new run for a new attempt or a larger budget.
- `list` returns runs in start order. Each row gives the latest `lastAttempted` and `lastSuccessful` run IDs for that mode and policy in journal update order. Only COMPLETE counts as successful. `inspect` shows sources, items, gaps, edges and pending work. `verify` checks the size and SHA-256 of every recorded original. It exits 1 on damage. A valid set of blobs can still belong to a partial run. The store-wide `reconciliation` inventory lists unreferenced digests and staging filenames. An active writer may still be using them.
- `diff` compares requested document URLs and hashes. `metadataChanged` flags equal bytes with changed link descriptions or sources. `transfer` gives requests and charged bytes for each run. `missing` explains each absence with a reason and, where available, one direct or nearest upstream gap along the earlier discovery path. An unobserved URL becomes a withdrawal only after two consecutive complete, comparable observations following a complete baseline, with no overlap between those three jobs. This describes the observed collection, not the publisher's intent.

### Verify before using a collection

Use `agent-fetch verify --run first --require-complete` in automation. It exits 0 only when `verifiedComplete` is true. This requires an intact collection with COMPLETE coverage and no unfinished work. Map-only runs, uncertain or partial coverage, and damaged originals exit 1. Verification reads local state and never downloads missing data.

Without the flag, the exit status and `ok` still describe file integrity alone. A broken pagination cursor can leave every recorded file intact while discovery is partial. The same report includes `integrity` (VERIFIED or DAMAGED), `mode`, `coverage`, `discovery`, `acquisition`, `pending`, `gapCount` and `checked`. A check of zero files can pass. If your application expects particular publications, check the inventory and identities separately.

### Collect direct audio and video files

Set `"directMedia": true` in the collection config. A seed or a discovered page link ending in `.mp4`, `.mp3` or `.wav` becomes a file candidate. Map mode skips its download. Collection uses the same robots checks, redirects, streaming, digest pins and file limits as documents. Check `maxFileBytes`, `maxBytes` and `requestTimeoutMs` before collecting large files.

The response must match both the requested path and its declared MIME type. Supported prefixes are MP4 with an `mp4` brand in the first file-type box (`video/mp4`), ID3-tagged MP3 (`audio/mpeg`) and RIFF WAVE (`audio/wav`). The first 8 KiB must contain the identifying headers, including the first MP3 frame header after the tag or the WAVE format and data headers. Large metadata blocks can therefore produce a gap. Retained items expose `mediaType`. These checks identify a container or tag. They do not establish playability, duration or track identity. Use `expectedSha256` when a trusted digest is available. Player pages, HLS and DASH manifests are never treated as retained recordings.

### Read the report

A command can succeed with incomplete coverage. Check `coverage` in the final JSON. COMPLETE means the configured traversal exhausted its work with no known gaps. PARTIAL means a known gap or pending work. UNKNOWN means the available evidence was insufficient, such as an ambiguous empty feed. These states say nothing about sources outside the configured traversal or links the parser could not recognize.

The report includes the effective `scope`, observation window (`startedAt` through `updatedAt`), spent budgets and any outstanding `reservedBytes`. The run and each entry in `sources` have the same coverage fields.

- `discovery` describes the listings that were visited. An ambiguous empty listing gives UNKNOWN even on a later page.
- `acquisition` describes the known documents. It can be COMPLETE while discovery is PARTIAL. In map mode it is null. Check `acquired` for the actual count.
- `evidence` lists the URL, stage and reason for each distinct gap or pending task. A shared download can affect several sources. The run counts each acquired URL once. An edge keeps its original decision and its current state, including the reason for pruning.
- The JSON Lines history includes hop admission decisions, redirect status and redacted addresses of requested resources. An invalid target can be refused before admission. In that case the response records the refusal and omits the target.

If a listing refuses access while an independently configured feed succeeds, the report retains both the refusal and the acquired files. Check `sources` for each starting URL, `edges` for parent and discovery method, `items` for the requested URL, final URL, hash and size, and `gaps` for failures. For rejected responses, `evidence` can include format `conflicts` and a `gate` of challenge, consent, login, declaration, registration, paywall or uncertain. Detection uses HTTP signals and selected form or modal structures in the first 8 KiB. It can miss dynamic gates or mistake a sign-in form for a restriction.

### Scope and limits

| Option | Default | Meaning |
| --- | ---: | --- |
| `maxRequests` | 100 | Includes robots, redirects, conditional requests and failed attempts |
| `maxBytes` | 128 MiB | Cumulative HTTP payload budget, specified in bytes |
| `maxFileBytes` | 32 MiB | Per document |
| `maxPageBytes` | 4 MiB | Page parsing and sitemap inflation limit |
| `maxDocuments` | 100 | Acquired document references |
| `maxEdges` | 10,000 | Eligible edges including duplicates, plus a separate equal allowance for out-of-scope evidence |
| `maxDepth` | 3 | Link depth from a seed at depth zero. Documents are leaves |
| `timeoutMs` | 300,000 | Active collection time budget across restarts |
| `requestTimeoutMs` | 30,000 | Per transfer including admission and redirects |
| `delayMs` | 500 | Minimum spacing per origin. Collection is serial |
| `robotsUnavailable` | allow | Set to deny for stricter handling of 4xx robots responses. 429 leaves work pending for resume. Server failures deny access |
| `sitemap` | skip | include or only. Use declared sitemaps or fall back to `/sitemap.xml`. Explicit feeds run in either mode |
| `maxSitemaps` / `maxSitemapDepth` | 16 / 3 | File and nesting caps |
| `embedded` | false | Look for supported JSON data in HTML |
| `directMedia` | false | Treat supported direct audio and video URLs as file leaves |
| `expectedSha256` | {} | Map of requested document URLs to expected lowercase hex digests. Mismatches are rejected before publication |

Only explicitly configured origins are eligible. Subdomains and separate tenants stay separate. After eight similar paths the serial scheduler alternates repetitive work with other queued paths. It preserves literal categories, years and request queries. Extractors cap raw entries at 20,000 per pass before scope filtering. Look for `ENTRY_LIMIT`, `EDGE_LIMIT` and `EXCLUDED_EDGE_LIMIT` in the report.

The collector loads robots through the same client, applies the original authority's rules, caches within the job for 24 hours, and observes crawl delays and retry instructions. Long waits may leave pending work for resume. It makes at most four dial attempts per hop. A page of unknown type may be staged up to the larger of the file and page limits, then checked against the detected type. Payload accounting excludes protocol overhead. A crash with a live reservation charges its full byte allowance once.

### Optional browser fingerprints with httpcloak

Install the optional [httpcloak](https://github.com/sardanioss/httpcloak) package to use its browser TLS, HTTP/2 and HTTP/3 fingerprints for HTTPS requests. The default transport does not load it.

```sh
npm install httpcloak
```

For the library, pass the transport explicitly:

```js
import { httpcloakTransport } from "@fugu-ai/agent-fetch/httpcloak";

const page = await safeFetch("https://example.org/", {
  allow,
  transport: httpcloakTransport({ preset: "chrome-latest", httpVersion: "auto" }),
});
```

For the collector, add `httpcloak` to the configuration. `true` selects `chrome-latest` with automatic protocol selection. An object accepts `preset`, `httpVersion` (`auto`, `h1`, `h2` or `h3`) and `tlsOnly`. The option becomes part of the stored policy, so resume and comparison require the same setting.

```json
{
  "origins": ["https://example.org"],
  "seeds": ["https://example.org/archive/"],
  "httpcloak": { "preset": "chrome-latest", "httpVersion": "auto" }
}
```

The core still applies admission, robots rules, redirects, DNS screening and byte limits on every hop. The approved address is pinned through httpcloak's `connectTo` setting, while the original hostname stays in Host and SNI. Plain HTTP hops use the built-in direct transport. httpcloak does not follow redirects or retry inside the request; cookies, conditional caching and ECH are disabled, certificate verification stays enabled, and no proxy setting is accepted. An ambiguous proxy error stops the request without trying another address. Each HTTPS hop uses a short-lived loopback proxy with its own session and closes it when the response ends or is aborted. The httpcloak preset supplies request headers on HTTPS; set `userAgent` to override the browser identifier, or use `tlsOnly` to keep only its TLS fingerprint. Missing or unsupported httpcloak installations fail with `FetchError.code` `TRANSPORT`. httpcloak's loopback proxy decompresses response bodies, so size limits apply to the delivered bytes and compressed `Content-Encoding` is not exposed to the core.

### Local data

Use `--store DIR` on job commands to select a dedicated trusted local directory. The default is `.agent-fetch`. Keep this directory private. The encrypted SQLite records hold full request URLs, raw references, robots data, validators and extraction context. Use public URLs without credentials or signed query tokens. Exported URL fields replace query strings with short fingerprints. These are linkable and unsuitable for secrets. Paths, titles, document contents and other source text can contain sensitive information. Review exports before sharing.

See the [archive compatibility matrix](docs/compatibility.md) for the tested upgrade and downgrade paths.

**Upgrade from 0.3.0.** Finish interrupted jobs with the original version before switching. The current CLI can list, inspect, verify and compare legacy runs in their original store. Legacy stores remain plaintext and read-only. Replay preserves excess references from older validator runs as budget overruns and treats empty page observations without exhaustion evidence as uncertain. Assign distinct URLs to page and feed sources. Start new jobs in a fresh directory. Budgets, history and comparisons do not cross stores.

- New stores require a local filesystem supporting Unix file permissions, directory sync, hard links and SQLite locking. A private `collection.key` file (mode `0600`) beside the database protects event payloads with AES-256-GCM. A missing or mismatched key prevents reads and resume. Anyone with both files can read the events. Run IDs, blob digests, exported manifests and original blobs remain unencrypted.
- Stop writers before backup. Preserve the complete store, including SQLite side files and blobs. Keep a separate protected backup of the matching key. Restore that key with its original permissions before opening the store. A manifest alone cannot resume a job.
- `collection.sqlite` is the authoritative append-only event history. One writer owns the store at a time. Readers use snapshots.
- `runs/<run>/manifest.jsonl` is regenerated from that history on clean exit. After a hard kill, use inspect or resume.
- `blobs/sha256/<first-two-hex>/<digest>` holds immutable originals. Download into staging, hash and sync, publish by exclusive hard link, then commit the reference. Identical bytes share a blob. Use a local filesystem with hard links and SQLite locking.
- Writers inventory blobs and clean stale transfer parts on restart. The first write to a 0.4 store builds a digest index from its encrypted history. Back up the store before upgrading. A crash after publication can leave an unreferenced blob. It can be reused after verification and is never automatically deleted. Process interruptions are tested. Power-loss durability depends on the filesystem.

Direct document revisits may send an ETag or Last-Modified validator after the prior blob verifies. Validators stay on the original request. Responses with `Vary` and older records lacking that check require a full refresh. A 304 without a usable match gets one unconditional retry within the same budgets. A successful 304 is followed by an unconditional refresh on the next comparable run.

## Library

```js
import { allowOrigins, safeFetch, streamFetch } from "@fugu-ai/agent-fetch";
import { createWriteStream } from "node:fs";

const allow = allowOrigins(["https://example.org"]);
const page = await safeFetch("https://example.org/", {
  allow, maxBytes: 256_000, timeoutMs: 5_000,
  signal: AbortSignal.timeout(5_000),
});
console.log(page.status, page.bytes, page.redirects.length);

const sink = createWriteStream("download.part", { flags: "wx" });
const transfer = await streamFetch("https://example.org/guide.pdf", sink, {
  allow, maxBytes: 32 * 1024 * 1024,
});
console.log(transfer.status, transfer.bytes);
```

The client returns HTTP errors as responses. Validate status and content before using bytes. A sink can contain partial or error content. The client ends the sink on success and destroys it on failure. The caller owns cleanup and publication. Use the collector for managed storage.

- `allow` is mandatory, synchronous and must return literal true. Every hop must use HTTP(S), a default port and no URL credentials. When origin scope is too broad, supply a path-aware predicate. The veto receives the same frozen hop context as a second argument. Optional async `admit(url, context)` can deny or reserve a hop before DNS under the same deadline. Return true, false or an object with a synchronous `release()`.
- One DNS lookup per hop. Mixed non-global answers fail by default. `mixedAddresses: "skip"` drops disallowed answers. `addresses(ip, url)` can narrow approval. The default `maxDials` is four per hop after screening all answers. At 32 outstanding OS lookups, new lookups fail with `LOOKUP_LIMIT`. Set `maxLookups` to impose a lower threshold. `outstandingLookups()` includes timed-out OS calls until they settle. Import the package before starting worker threads to share that count. Workers started earlier have their own counters. Forced worker termination during a lookup can strand a slot. See [resolver tradeoffs](GUARD-COVERAGE.md).
- Distinct approved addresses are tried in resolver order with a share of the remaining time per dial. Only a failed TCP connection permits fallback. No pooling or HTTP replay. The requested hostname drives Host, SNI and certificate checks.
- One deadline (10 seconds by default) covers admission, DNS, connections, up to five redirects and final transfer. `safeFetch` buffers at most 2 MiB by default. For a dynamic `maxBytes(response)`, provide a fixed `ceilingBytes`. Use `decode: ["gzip", "br"]` and `maxWireBytes` for deliberate bounded decompression. Otherwise encoded bodies fail.
- `transport` replaces the single-hop network caller while admission, DNS screening, redirects, deadlines and byte limits remain in the core. Use trusted implementations only. A custom transport must dial the supplied address, report that same address, honor cancellation and use `DIAL_FAILED` only when it can guarantee no GET was sent. The core validates reported metadata but cannot observe a custom transport’s actual socket.
- The default identifier is `agent-fetch/<version>` on the default transport. Set `userAgent` to a string or per-hop function for operator identification. On failures inspect `FetchError.code`, `bytes` and `wireBytes`. A refused hop returns no address or redirect history. On success, history omits queries unless `rawRedirects` is enabled. The final URL, response headers and pinned addresses are sensitive.

```js
import { collect, verify } from "@fugu-ai/agent-fetch/collector";
const report = await collect({
  seeds: ["https://example.org/archive/"],
  origins: ["https://example.org"],
}, { store: ".agent-fetch" });
console.log(report.coverage, report.gaps);
const result = verify({ store: ".agent-fetch", run: report.run });
if (!result.verifiedComplete) {
  console.error(result.integrity, result.coverage, result.gapCount);
  process.exitCode = 1;
}
```

The collector exports `plan`, `events` (an async generator), `collect`, `list`, `inspect`, `diff` and `verify`. Use `map: true` or `resume: true` in collection options. SQLite, file operations and parsing are synchronous. Use a separate process for latency-sensitive applications.

### Offline extraction

The [parser audit](docs/parser-audit.md) compares extraction accuracy, failure behavior and resource costs on bounded synthetic inputs.

`@fugu-ai/agent-fetch/extraction` exports `decodeBody`, `extractLinks`, `extractFeed`, `extractSitemap`, `extractEmbedded`, `parseRobots`, `isDocumentUrl` and `classifyResponse`. Extractors return edges and gaps. They support ordinary HTML links, JSON Feed, RSS 2.0, Atom, simple XML sitemaps including gzip, JSON-LD media fields and Next.js JSON attachment arrays. The bounded token reader decodes HTML named and numeric character references and recovers selected malformed tags and table rows. It skips inert templates. It does not construct a browser DOM or fully validate XML. The HTML character table comes from Python’s `html.entities.html5` data. XML uses separate decoding rules. File classification uses bounded prefix evidence. A recognized type does not prove the entire file is valid.

For saved HTML, run `agent-fetch extract --file page.html --base https://example.org/archive/`. It reads up to 4 MiB, returns candidate links and a source digest, and never executes page code. Links rewritten by a browser during saving may differ from the original references.

## Local MCP tools

### Locked job mode

Start a separate stdio server for each job. Use absolute paths in a desktop client's command configuration. The operator selects the policy, store and run before starting the client.

```sh
agent-fetch mcp --config collection.json --store .agent-fetch --run first
```

The server uses [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) with protocol version `2025-11-25`. It accepts newline-delimited requests up to 64 KiB and processes them serially. It opens no listening socket. Only connect trusted clients. A client can initiate collection and read the contents of this job's files. This mode exposes one operator-prepared job.

1. Call `collection` with no arguments for an opaque `job` handle and budget ceilings.
2. Call `collect` with that handle to start a new job, or `resume` to continue an existing job with the exact same policy. Reusing the run ID cannot reset spent budgets.
3. Call `inspect` with `job` and optional `start`. It returns coverage, up to 16 items and 16 pieces of gap evidence per page. Pass `nextStart` as the next `start` until it is null. Each inspection starts at zero and keeps one snapshot for subsequent pages. Restart at zero to see changes after a resume. Use `verify` with `job` for integrity counts, coverage and `verifiedComplete`. MCP returns a failure count without disclosing file paths or URLs.
4. Call `read` with an `artifact` handle from `inspect`, optional byte offset `start` and optional byte `limit` up to 8192. Decode each base64 page individually and concatenate the bytes. The server checks the digest before reading and rechecks when file metadata changes.

Handles expire on restart. Keep the configured store private and under the operator's control. The tools reject extra arguments, including origins, paths, transports and budget overrides. Results omit URLs and local paths. Original bytes may themselves contain sensitive data or misleading instructions. Treat them as untrusted data. Warnings flag possible hidden markup and invisible characters in the current UTF-8 excerpt. They can miss split sequences or encoded content and never modify the original.

### Agent mode

Use a dedicated private store and a trusted local client. Save an operator policy as `operator.json` and run `agent-fetch mcp --policy operator.json`. This option stands alone. Relative store paths resolve against the server working directory.

```json
{
  "version": 1,
  "store": "./agent-store",
  "origins": ["https://example.org"],
  "paths": { "https://example.org": ["/public"] },
  "maxRequests": 12,
  "maxBytes": 4194304,
  "aggregate": { "maxRequests": 100, "maxBytes": 33554432 }
}
```

In agent mode, an explicit `maxWireBytes` requires the direct transport. The optional httpcloak adapter exposes only delivered bytes, so the policy parser rejects that combination.

1. Call `capabilities` for available operations, formats, limits, remaining allowance and the latest compatible run. Omitted aggregate limits are unlimited. Requests for robots rules and redirects count toward the limits.
2. Call `fetch` with `{"url":"https://example.org/public/report.html","format":"source_text"}` or `collect` with `{"seeds":["https://example.org/public/"]}`. Save the returned `run`. Treat all preview and read content as untrusted. Metadata hides URLs by default.
3. Call `inspect` with `run` to see committed items, pending work and gaps. Pass `nextCursor` as `cursor` to continue that snapshot. Omit it to refresh. Call `verify` with `run` to check retained originals and coverage.
4. Call `read` with an `artifact` handle and `format`. Continue `raw` base64 with `nextStart` as `start`, or `source_text` with `nextCursor` as `cursor`. Handles and cursors expire. Reacquire handles with `inspect` after restarting.

From Node, use `verifyArchive({ store, run })` from `@fugu-ai/agent-fetch/collector` for agent runs. It supports `fetch` and reports `UNCHECKED` when originals were deliberately discarded. The existing `verify` API keeps its locked collection and map result types.

The standard CLI supports `raw` and `source_text`. For `document_text`, use the [optional checkout launcher](extras/conversion/README.md#mcp-stdio-from-a-checkout) with a pinned local conversion image. Check `capabilities.formats` before requesting a conversion.

One acquisition runs at a time. Keep stdin open until it finishes. Match replies by request ID. While it runs, `inspect` and `capabilities` remain available and other tools return `BUSY`. The session accepts up to eight pending tool calls including the acquisition. Wait for a reply before retrying a busy call. Supply `_meta.progressToken` in the tool call parameters for progress updates. To stop work, send `notifications/cancelled` with the original request ID in `params.requestId`. If cancellation wins, there is no reply to that request. Wait for `active` to clear and check `latest` if the run reference was lost.

Restart performs local recovery only. Use `resume` with the saved `run` to continue pending work under the same policy and remaining budget. A crash can consume the full outstanding byte reservation. See [operator settings](docs/adr/0002-policy-and-budgets.md), [representations](docs/adr/0004-representations-and-evidence.md) and [execution and recovery](docs/adr/0005-execution-and-recovery.md).

## Verification

Run `npm run verify` for type checking, lint, the offline archive fixture, regression tests and a clean package installation. `npm run test:tls` additionally needs OpenSSL and permission to bind loopback. See [tested guarantees and deployment limits](GUARD-COVERAGE.md).

Run `node scripts/recovery-model.mjs` to explore repeated crashes in the [bounded recovery model](docs/recovery-model.md). Run `npm run verify:recovery` to test the installed CLI against real process interruptions.

### Release evidence

After installing the development dependencies, use a Git checkout with full history, Bash, OpenSSL and loopback access.

```sh
npm run --silent verify:release > ../release-checks.json
```

The JSON records the revision, working tree status, runtime and the command and exit status for each workflow. Save it outside the checkout so creating the file does not mark the tree dirty. The installed CLI suite includes MCP and recovery. The installation check covers package contents, offline installation without runtime dependencies, public imports and TypeScript consumers. The compatibility check builds historical writers and verifies their archives with the candidate. Rerun a failed command locally for diagnostics. The report omits child output, absolute paths and timings.

A failed required workflow or missing revision metadata makes the command exit 1. A build failure skips checks that need fresh output. Conversion is skipped by default. After [preparing the local converter image and test dependencies](extras/conversion/README.md), use `npm run --silent verify:release -- --conversion` to require the converter suite and the MCP and PDF integration checks.

[MITNC-1.0](LICENSE)
