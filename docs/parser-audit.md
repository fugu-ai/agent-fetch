# Parser audit

Keep the current parsers in the default acquisition path. Trial browser-style HTML parsing for gate evidence and strict event-based XML parsing behind separate adapters. Keep broad media identification in optional diagnostic tooling. A parser change can alter which requests the collector sends, which files it accepts, and whether it reports coverage gaps.

## Follow-up

The tables below describe the original comparison on `33fe0b8`. The built-in XML reader now stops at the first invalid reference and preserves earlier complete entries. Gate classification now closes an open paragraph in button scope before a form starts. On Node 24.18.0 the updated readers matched 12/12 XML and 9/9 gate projections, with all 56 synthetic cases matching across the six surfaces. These checks cover the fixtures only.

## Inventory and decisions at the time of the audit

| Surface | Current implementation and boundaries | Decision |
| --- | --- | --- |
| HTML discovery | [`html.ts`](../src/extraction/html.ts) decodes BOM, header and early meta charset evidence, finds the first base, and extracts anchors, areas and selected link relations. [`markup.ts`](../src/extraction/markup.ts) skips inert templates and treats raw elements specially. [`edges.ts`](../src/extraction/edges.ts) defaults to 4 MiB, 50,000 records, 20,000 raw entries, 5,000 returned edges and 8,192 characters per reference. The collector supplies its own byte and edge limits. | **Retain** the bounded reader. The DOM adapters do more work on early limits, and htmlparser2 loses a malformed-input gap. Use parse5 as an HTML recovery reference for disputed fixtures. |
| Embedded JSON | [`extractEmbedded`](../src/extraction/structured.ts) parses JSON-LD media fields and Next.js attachment URLs with native `JSON.parse`. It preserves field provenance and has byte, record, depth, entry and edge limits. The collector enables it via `embedded`. | **Retain** native JSON parsing and the script-boundary checks. Both HTML candidates exposed a URL from an unterminated script in the comparison. Any future adapter must distinguish source-delimited script payloads from browser recovery. |
| Feeds and sitemaps | [`structured.ts`](../src/extraction/structured.ts) handles JSON Feed, RSS, Atom with inherited `xml:base`, XML sitemap indexes and URL sets, and gzipped sitemaps with a cap on expanded bytes. It emits pagination progress and typed gaps. The XML tokenizer rejects DTDs and bounds attributes. The reader bounds records and nesting, with a default depth of 32. | **Isolate** a strict event-based XML replacement trial. Retain the current JSON parser and listing policies. The local XML tokenizer accepts undeclared entities and can emit a spurious URL. Both measured strict alternatives change partial-result behavior. |
| Robots | [`robots.ts`](../src/extraction/robots.ts) evaluates groups, normalized paths, wildcards, precedence, sitemaps and crawl delay. Its 4 MiB, 50,000-directive and 8,192-character rule limits deny requests when exceeded. [`network.ts`](../src/collector/network.ts) owns lookup scope, cache, HTTP status and unavailable-policy decisions. | **Retain** the local evaluator. The candidate passes the normal vectors and differs on the overlong directive. Use it and Google's implemented matcher as differential references, with tests that distinguish RFC rules from local limits and crawl delay. [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309.html) · [Google's robots.txt parser](https://github.com/google/robotstxt) |
| Access gates | [`classify.ts`](../src/extraction/classify.ts) combines protocol evidence, format conflicts and an 8 KiB body prefix. [`gates.ts`](../src/extraction/gates.ts) derives gate types from form controls and dialog context. A gate stops traversal or acquisition in [`discover.ts`](../src/collector/discover.ts). | **Isolate** a tree-aware HTML parsing trial for gate evidence. Both HTML candidates resolve the malformed hidden-paragraph fixture in line with HTML tree construction. Keep protocol precedence, conflict reporting and gate policy in the collector. [HTML parsing rules](https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-inbody) |
| Document and direct media classification | [`classify.ts`](../src/extraction/classify.ts) reconciles declared MIME, filename/extension hints and bounded signatures for supported documents. [`media.ts`](../src/collector/media.ts) identifies MP3, WAV and MP4 candidates by path and requires MIME plus prefix structure. WAV and MP4 checks use the staged length. The direct-media collector path is opt-in. | **Retain** the document policy and direct-media checks. **Isolate** generic magic-number identification in diagnostics if format breadth becomes necessary. Its MIME match accepts inputs that fail the present media admission contract. Prefix checks provide type evidence. Playback or completeness needs container and stream validation. [WHATWG audio and video signatures](https://mimesniff.spec.whatwg.org/#matching-an-audio-or-video-type-pattern) |

## Comparison method

The [audit harness](../scripts/parser-audit/run.mjs) uses generated archive pages, forms, feeds, compressed sitemaps, robots rules and manufactured media headers. The fixture origin uses a reserved `.invalid` name. The cases make zero requests. [Fixtures and expected results](../scripts/parser-audit/fixtures.mjs) define domain output in advance, including partial edges, expected failure gaps and policy denials. Accuracy means exact agreement with those projections. For large fixtures the projection checks edge count and gaps. The score applies to these synthetic cases. The runner reports each departure from the expected result.

The [adapters](../scripts/parser-audit/adapters.mjs) redirect only the built parser imports in memory. For HTML, parse5 and htmlparser2 parse into trees and the adapter emits the token shape consumed by existing discovery, embedded JSON and gate policies. Both keep template contents inert. They parse once for base resolution and again for extraction, matching the current call pattern. Parse5 reports EOF parse errors to the adapter. For XML, saxes emits events in 4,096-character chunks and rejects DTDs through an event hook. XML DOM parses the body up front and rejects warnings, errors and trees with a doctype. Both use the existing listing grammar and collection budgets. The HTML and XML adapters replace tokenizer-level limits. With more than 256 attributes, the built-in readers emit malformed-input gaps and no edge. All four alternatives return a link without a gap. The comparison exercises native JSON, gzip handling, scheme checks, limits and protocol gate precedence through the production functions. The robots adapter retains the production byte cap and maps crawl delay to milliseconds. The media adapter requires the same declared MIME and normalizes the WAV MIME alias. It tests whether the generic detector matches the stricter prefix-and-length contract.

Each surface and implementation runs in its own process with a 30-second deadline. The timed inputs are warmed up, then run in five fixed-size batches. CPU uses process user and system time, wall time uses `performance.now()`, and figures report the median batch divided by its iteration count. Peak RSS covers the entire child and includes V8, fixture allocation, code loading and all measured cases. It indicates process footprint on this host. Values are rounded to avoid implying stable sub-millisecond differences. Package size is the installed file bytes for the pinned direct package and its transitive closure, counting shared dependencies once per closure.

## Results before the corrections

Node 26.9.0 on macOS arm64, Apple M1 Pro. CPU and wall time are in milliseconds per input. Timing values follow the input order shown for each surface. Peak RSS is rounded MiB. These are one-host measurements.

| Surface and representative inputs | Implementation | Exact cases | CPU ms | Wall ms | Peak RSS MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| HTML, 103,395 B archive, full / five edges | Current | 10/10 | 10.9259 / 2.7664 | 14.3267 / 3.5363 | 174 |
| | parse5 | 9/10 | 24.8944 / 16.8576 | 27.3093 / 17.147 | 154 |
| | htmlparser2 | 8/10 | 16.1495 / 8.974 | 14.5626 / 8.8262 | 206 |
| Embedded, 61,452 B catalog | Current | 6/6 | 1.8971 | 1.8986 | 103 |
| | parse5 | 5/6 | 5.7406 | 11.542 | 98 |
| | htmlparser2 | 5/6 | 2.815 | 4.4781 | 101 |
| Gate, 5,094 B page / 8,192 B truncated prefix | Current | 8/9 | 0.1413 / 0.0106 | 0.202 / 0.0154 | 87 |
| | parse5 | 9/9 | 0.3997 / 0.2144 | 0.5039 / 0.3175 | 105 |
| | htmlparser2 | 9/9 | 0.1806 / 0.0456 | 0.206 / 0.0477 | 96 |
| XML, 82,170 B feed, full / five edges | Current | 11/12 | 5.7058 / 0.0235 | 6.2816 / 0.0242 | 119 |
| | saxes | 10/12 | 5.8565 / 0.1054 | 8.4818 / 0.1607 | 110 |
| | @xmldom/xmldom | 10/12 | 14.1954 / 9.0665 | 14.7237 / 9.3496 | 155 |
| Robots, 51,404 B plus two decisions | Current | 8/8 | 1.0999 | 1.0834 | 104 |
| | robots-parser | 7/8 | 1.316 | 1.327 | 89 |
| Media, WAV / MP3 / MP4 | Current | 11/11 | 0.002 / 0.0011 / 0.0015 | 0.0016 / 0.0006 / 0.0006 | 67 |
| | file-type | 7/11 | 0.0192 / 0.0229 / 0.0131 | 0.0073 / 0.0136 / 0.0087 | 81 |

| Candidate version | License | Packages including transitives | Installed KiB |
| --- | --- | ---: | ---: |
| [parse5 8.1.1](https://parse5.js.org/) | MIT | 2 | 698 |
| [htmlparser2 12.0.0](https://github.com/fb55/htmlparser2/releases) | MIT | 7 | 1,137 |
| [saxes 6.0.0](https://registry.npmjs.org/saxes/6.0.0), published in 2021 | ISC | 2 | 218 |
| [@xmldom/xmldom 0.9.12](https://github.com/xmldom/xmldom/releases/tag/0.9.12) | MIT | 1 | 430 |
| [robots-parser 3.1.2](https://registry.npmjs.org/robots-parser/3.1.2) | MIT | 1 | 70 |
| [file-type 22.4.0](https://github.com/sindresorhus/file-type/releases/tag/v22.4.0) | MIT | 10 | 463 |

Current production code adds zero external packages. The table measures each candidate's installed dependency closure. Compatibility, security maintenance and license review would still apply before adding any package.

The HTML adapters preserve selected archive context, skip inert markup and respect the pre-parse byte cap. For the broken trailing anchor, htmlparser2 keeps the earlier link and omits `MALFORMED_HTML`. Both DOM adapters expose JSON from an unterminated script. In the gate fixture, the built-in parser treats the form as inside a hidden paragraph. Both candidates close the paragraph before the form, allowing the classifier to observe the password field.

The XML cases retain the bounded gzip and depth failures. The current XML reader emits the literal undeclared entity inside a URL without a gap. Both XML candidates reject that input. On a mismatched close tag after a valid item, all three emit `MALFORMED_FEED`. The current parser retains the first valid item. Saxes emits a closing callback before reporting the mismatch and the adapter also retains the malformed item. XML DOM aborts before yielding, losing the first valid item. These outcomes count as two distinct partial-result mismatches despite identical scores.

The robots candidate allows a request after receiving an overlong rule that makes the current parser deny it. The byte-cap case denies in both because the adapter supplies the same cap. The media candidate recognizes truncated WAV, wrong RIFF length, untagged MPEG Layer III and an MP4 consisting only of its file-type box. All four are outside the collector's current admission contract. The synthetic media inputs score admission behavior. All invocations completed. Expected failures appeared as typed gaps or boolean rejections.

## Evidence before extending the parsers

- **HTML and embedded.** Assemble redistributable snapshots of representative listing shapes and label links, context and expected gaps independently. Include charset conflicts, invalid bases, high fan-out, nesting, templates, malformed raw-text endings and fragment versus document differences. Require evidence that entry limits curtail parsing work and that recovery preserves the intended edge order, accepted URL set, gap reporting and request budgets.
- **Gates.** Compare false negatives and false positives on paired actual-gate and ordinary-content fixtures, including similar forms, closed dialogs and bodies cut at the 8 KiB boundary. Preserve protocol decisions and conflicts. Adopt a different HTML adapter only once its changed body classifications and collector outcomes have been reviewed together.
- **XML and JSON.** Establish a partial-result policy for malformed feeds, then check malformed suffixes, namespaces, case, entity rules, empty feeds, pagination and gzip boundaries. A strict candidate needs bounded CPU and RSS for maximum admitted bytes, early-stop behavior, no external entity resolution, and a documented gap for unsupported inputs. Identify current consumers relying on tolerant XML entities before changing that behavior.
- **Robots.** Run interpreted RFC 9309 and Google cases alongside local cases for precise token matching, invalid rules, percent normalization, path/query matching and all fail-closed limits. Check the HTTP/cache integration against the scheduler tests and compare request-level decisions.
- **Media.** Collect redistributable valid and damaged files for each requested format, measure false acceptance and false rejection at the same declared MIME, prefix and total length, and verify that rejected leaves never become traversal candidates. A playability claim needs separate bounded decoder evidence.

Before adoption, run parser and collector regression tests on supported Node versions, measure worst-case memory and CPU within the existing budgets, and confirm the candidate's maintenance, dependencies and license. The timing table covers one Node version and synthetic fixtures. A separate Node 24.18.0 run reproduced the same disagreements across all 16 comparisons. The adoption checks remain open.

## Reproduce

From the repository root, build as usual with the root development dependencies installed. The optional package manifest and lockfile are copied to scratch so npm installs the comparison dependencies outside the repository. Package lifecycle scripts, audit and funding requests are disabled. The benchmark itself needs no network.

```sh
npm run build
audit_dir="$(mktemp -d "${TMPDIR:-/tmp}/agent-fetch-parser-audit.XXXXXXXX")"
cp scripts/parser-audit/package.json scripts/parser-audit/package-lock.json "$audit_dir/"
npm ci --prefix "$audit_dir" --ignore-scripts --no-audit --no-fund --cache "$audit_dir/npm-cache"
node scripts/parser-audit/run.mjs --deps "$audit_dir" > "$audit_dir/results.json"
```

The JSON includes each disagreement, case sizes, CPU, wall time and peak RSS. The runner exits nonzero on child-process errors or deadlines. A completed comparison can report disagreements. The project suite passed 205 tests with the opt-in TLS test skipped.
