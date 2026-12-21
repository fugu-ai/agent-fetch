# Offline discovery coverage study

All static channels recovered **23 of 24 eligible originals (95.8%)**, up from **16 of 24 (66.7%)** with links alone. Each channel added verified originals within the [predeclared protocol](coverage-protocol.md). Keep the static channels available for this workload. Stop the rendering and transport investigations on the evidence from this fixture. [Coverage issue #40](https://github.com/fugu-ai/agent-fetch/issues/40)

## Reproduce

From a checkout with development dependencies installed, build the collector and run the study. The runner prints JSON with every sample, missing URL, access refusal and decision. Each of the 25 runs uses a separate Node process and a fresh store cleaned up after verification.

```sh
npm run build
node scripts/coverage-study.mjs
```

The recorded run used the agent-fetch 0.7.0 development tree, Node v26.9.0 and Darwin 27.0.0 on arm64. Byte totals and counts matched across all five runs per arm. Timing and RSS depend on the host.

| Arm | Verified originals / expected | Original body bytes | Total response body bytes | Requests | Median elapsed (ms) | Maximum peak RSS (KiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Links | 16 / 24 | 230,636 | 232,374 | 20 | 173.4 | 85,296 |
| Links + sitemap | 19 / 24 | 275,399 | 277,752 | 25 | 205.9 | 86,528 |
| Links + feeds | 18 / 24 | 261,378 | 263,849 | 24 | 206.6 | 86,976 |
| Links + embedded | 18 / 24 | 256,878 | 258,616 | 22 | 205.5 | 86,480 |
| All static | 23 / 24 | 332,383 | 335,469 | 31 | 252.4 | 90,544 |

The all-static arm added 11 requests, 103,095 response body bytes, 79.0 ms of median elapsed time and 5,248 KiB of maximum peak RSS over links. It received all 16 link originals.

| Arm | Elapsed samples (ms) | Peak RSS samples (KiB) |
| --- | --- | --- |
| Links | 169.2, 171.2, 173.4, 185.3, 178.8 | 85,296, 85,296, 85,216, 85,088, 85,072 |
| Links + sitemap | 209.8, 215.9, 205.9, 198.7, 193.9 | 86,528, 86,336, 86,352, 86,400, 86,128 |
| Links + feeds | 214, 236.7, 205.5, 203.5, 206.6 | 86,192, 86,272, 86,368, 86,976, 86,480 |
| Links + embedded | 205.5, 227, 224.7, 187.9, 195.1 | 85,952, 86,480, 86,080, 86,192, 85,984 |
| All static | 255, 252.4, 418.5, 250.2, 229.4 | 90,288, 90,528, 90,544, 90,288, 89,824 |

## Misses and regressions

| Arm | Sitemap disabled | Feed disabled | Embedded disabled | JavaScript-only | Robots exclusion | Password form |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Links | 3 | 2 | 2 | 1 | 1 | 1 |
| Links + sitemap | 0 | 2 | 2 | 1 | 1 | 1 |
| Links + feeds | 3 | 0 | 2 | 1 | 1 | 1 |
| Links + embedded | 3 | 2 | 0 | 1 | 1 | 1 |
| All static | 0 | 0 | 0 | 1 | 1 | 1 |

The access controls sit outside the 24 eligible originals. The collector made zero requests to the robots-denied URL and refused the password form in every run. Each acquired URL had the expected content digest on disk. References shared by channels produced one request per URL. The study observed zero unexpected acquisitions, lost link originals, accounting discrepancies or budget stops.

## Decisions

- **Rendering.** Stop. The maximum fixture gain is one additional original and 4.17 percentage points. The threshold requires two originals and 10 percentage points. The study executed zero page scripts and measured zero rendering runs. The isolated worker and rendering trial stay deferred. [Worker #31](https://github.com/fugu-ai/agent-fetch/issues/31) · [Trial #36](https://github.com/fugu-ai/agent-fetch/issues/36)
- **Transport.** Stop. All admitted fixture responses reached the Node HTTP parser without a reproducible protocol compatibility failure. The offline replay exercises request construction, response parsing, admission, classification and storage. Live DNS, TCP, TLS and remote server behavior remain unmeasured. [Transport #30](https://github.com/fugu-ai/agent-fetch/issues/30)

The engineered channel mix establishes whether each option can recover its fixture originals under the same budget. It gives no population estimate of channel prevalence or JavaScript-only content on live archives.
