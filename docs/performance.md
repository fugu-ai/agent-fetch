# Packed CLI performance

Run this opt-in benchmark from a checkout with Node 22.13 or newer, Git, tar, npm and the repository's dev dependencies installed.

```sh
node scripts/performance.mjs --baseline 9175ef0 --candidate 8a2a3bd --runs 7 > /tmp/agent-fetch-performance.json
```

The example pins both revisions from the table below. Omit `--candidate` to compare against the current `HEAD`. The runner builds clean source snapshots of both commits using the same installed TypeScript compiler. It packs each with `npm pack` and installs the tarball offline into a scratch directory. It uses the current checkout's archive fixture for both revisions and records the fixture digest, collection settings, source commits, package checksums and runtime versions in the JSON. Each pair runs serially, with baseline and candidate order swapped on alternating iterations. Each sample gets a fresh working directory and archive. Its repeat collection uses a second run ID in that archive against the same unchanged responses.

The fixture exercises HTML listings across 12 years, robots rules, a cross-origin redirect, duplicate content, paginated feed data, embedded JSON and an ETag. The replay uses Node's HTTP parser and rejects actual socket connections. Both collections have to retain every expected URL with the expected final URL and byte-for-byte content. The installed CLI's `verify` command checks each run as well.

- Startup runs `--help` and measures from parent process spawn to the first stdout chunk.
- Time to first retained original ends at the first streamed `acquired` event, which follows the collector's durable journal write. Completion ends when the collection process and its stdio close. A repeat may report an original retained by revalidation.
- Peak RSS is the collection process's `process.resourceUsage().maxRSS` in KiB at exit. This includes the Node runtime and replay preload.
- Requests and response-body bytes include discovery pages, robots, redirects and validators. The runner checks both totals against the fixture ledger and divides by verified original URLs. Two URLs that share a blob each contribute to that denominator.
- Repeat downloads count original-body HTTP 200 responses on final URLs that returned a body in the cold run. The report also counts HTTP 304 responses.
- Packed size is the compressed npm tarball size in bytes. The JSON includes unpacked bytes and file count.

Latency and RSS are descriptive host measurements, with every sample and the observed range in the JSON. The replay has no real-network delays and uses small files. These results support comparison on the same host and fixture, with timing kept out of mandatory CI.

## Recorded comparison

Seven paired samples compared release `9175ef0` with candidate `8a2a3bd` on an Apple M1 Pro, Darwin 27.0.0 arm64, with Node 26.9.0, npm 11.19.1 and TypeScript 5.9.3. The columns show median and [minimum, maximum] for latency and RSS.

| Measurement | 0.7.0 baseline | Candidate |
| --- | ---: | ---: |
| Startup (ms) | 106.33 [62.80, 784.59] | 76.30 [63.26, 192.73] |
| Cold time to first retained (ms) | 267.31 [166.92, 785.38] | 229.44 [169.05, 347.64] |
| Repeat time to first retained (ms) | 231.86 [157.83, 392.43] | 241.37 [149.91, 321.68] |
| Cold completion (ms) | 605.92 [440.67, 1384.32] | 507.84 [399.72, 731.72] |
| Repeat completion (ms) | 551.07 [384.61, 740.43] | 503.82 [354.50, 653.31] |
| Cold peak RSS (KiB) | 88,256 [83,120, 88,480] | 88,672 [83,440, 89,024] |
| Repeat peak RSS (KiB) | 89,008 [87,376, 89,264] | 88,992 [88,896, 89,648] |
| Packed size (bytes) | 73,759 | 74,957 |
| Unpacked size (bytes) | 270,063 | 275,228 |

The package grew by 1,198 bytes compressed (+1.62%) and 5,165 bytes unpacked (+1.91%). The candidate's median repeat time to first retained original rose 9.51 ms, and its median cold peak RSS rose 416 KiB. Latency and RSS ranges overlapped in every comparison, with a 784.59 ms first startup sample for the baseline. These measurements did not establish a reproducible latency or memory regression.

Both revisions verified 17 of 17 original URLs, with 16 distinct stored blobs and zero gaps on every cold and repeat sample. The candidate also reported `verifiedComplete: true` on every sample.

| Per-run cost | Cold, both revisions | Repeat, both revisions |
| --- | ---: | ---: |
| Requests | 36 | 36 |
| Response-body bytes | 2,684 | 2,658 |
| Requests per verified original URL | 2.12 | 2.12 |
| Response-body bytes per verified original URL | 157.88 | 156.35 |
| Original-body downloads | 17 | 16 |
| Original-body bytes | 451 | 425 |
| HTTP 304 responses | 0 | 1 |

All 16 original-body downloads in the repeat run were redownloads of final URLs from the cold run. ETag revalidation of the supplement avoided one 26-byte body, with the same request count.
