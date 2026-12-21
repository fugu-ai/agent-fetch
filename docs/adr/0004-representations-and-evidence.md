# ADR 0004: Representations and evidence

- **Status:** Proposed
- **Parent:** [ADR 0001](0001-operator-policy-and-agent-targets.md)

## Decision

Report acquisition, retention, integrity and rendering independently. For example, a complete download with a partial text preview can produce the following evidence.

```json
{
  "acquisition": "complete",
  "retention": "retained",
  "integrity": "verified",
  "representation": "truncated",
  "artifact": "opaque-session-handle",
  "format": "source_text",
  "nextCursor": "opaque-continuation"
}
```

| Field | Values | Meaning |
| --- | --- | --- |
| `acquisition` | `pending`, `complete`, `failed` | Outcome for the individual resource |
| `retention` | `retained`, `not_retained` | Whether an original was committed |
| `integrity` | `unchecked`, `verified`, `failed` | Local original checked against its recorded size and digest |
| `representation` | `not_requested`, `complete`, `truncated`, `unavailable` | Whether the requested view was delivered in full |

Return status, media type, byte count and digest when known. Include a bounded reason code for failure or unavailability. Only return a usable artifact handle for a retained original. A missing or corrupt committed file keeps its retention history and fails integrity. Withhold its content. Keep run coverage and gaps separate from file checks. A correct digest says nothing about the publication's subject or reporting period.

## Reading content

| Format | Position | Contract |
| --- | --- | --- |
| `raw` | Zero-based byte `start`, then `nextStart` | Independently decodable base64 pages of the original |
| `source_text` | Opaque `cursor`, then `nextCursor` | Strictly decoded textual source, including markup when present |
| `document_text` | Opaque `cursor`, then `nextCursor` | Derived text from an available operator-configured isolated converter |

Reject mixed position types. A positive `limit` bounds original bytes for raw pages and UTF-8 bytes for text pages. Never split a Unicode scalar. Reject a limit too small to advance. Keep decoding state across pages or read from a stable decoded snapshot. Unsupported encodings and invalid text yield `unavailable`. Preserve the original.

A null continuation ends the view. If a hard extraction limit cut off the source, return `truncated` with a reason even on the last page. Without retention, allow only a bounded inline preview with no handle or continuation. Account for JSON escaping, base64 expansion and envelope overhead before sending. Validate that the operator cap can fit a minimal result. Output limits apply independently of [acquisition limits](0002-policy-and-budgets.md).

Advertise `document_text` only when configured and available. Require a verified retained original, bound converter time and output, and identify the converter version in derived evidence. A missing or failed converter yields `unavailable` without changing acquisition. Keep Docker and document parsers optional.

## Visibility and checks

Omit local paths, requested and final URLs, redirects and origin lists by default, including in errors and progress. Origin-list disclosure and result URL disclosure require separate operator opt-ins. Even when enabled omit user information, query strings and fragments. Treat returned content as untrusted data. Metadata redaction cannot remove sensitive strings from source bytes or extracted text.

Test a multibyte character spanning decoder buffers, escaped text near the output cap, a missing original, a converter timeout and a URL embedded in a diagnostic. Confirm a failed preview never triggers another download.

## Implementation notes

The [agent session](../../src/collector/session.ts) implements these contracts internally. The locked MCP command keeps its existing arguments and base64 response. The following JavaScript runs from a built checkout inside a trusted host with a validated operator snapshot and an admitted target.

```js
import { agentSession } from "./dist/collector/session.js";

const session = agentSession(operator);
const first = await session.fetch(target, "source_text");
if (first.nextCursor) {
  const next = await session.read(first.artifact, {
    format: "source_text",
    cursor: first.nextCursor,
    limit: 4096,
  });
}
```

A fetch with no format returns metadata. A preview failure leaves the recorded acquisition available for inspection. For raw bytes use `session.read(artifact, { format: "raw", start: 0, limit: 4096 })`. Each page is independently decodable. An unsupported text encoding, invalid byte sequence or unsupported media type withholds text. A successful source view preserves markup and whitespace. Byte order marks take priority over declared encodings, followed by HTML charset hints and the UTF-8 default.

| Limit | Behavior |
| --- | --- |
| `output.maxBytes` | Defaults to 65,536 with a minimum of 2,048. Page sizing includes both MCP payload copies, JSON escaping, framing and the actual request ID. Direct session calls reserve space for a 36-character ID. |
| `output.maxPreviewBytes` | Defaults to 8,192. Zero disables preview content. |
| Source decoding | The first 4 MiB of a retained original form a stable decoded view. The final page reports `truncated` and `SOURCE_LIMIT` if more source bytes exist. Use raw reads to access the complete original. |
| Text cursors | A session keeps the eight most recently issued continuations. Each binds the artifact, representation and decoded snapshot. A new read starts at the beginning after eviction. |
| Conversion | Defaults to 2 MiB each for input and output and 5 seconds. Operator ceilings are 32 MiB input and 8 MiB output. An empty text layer yields `NO_TEXT`. |

With `retainOriginals: false`, single fetches stream through a memory-only stage that computes the digest and keeps a bounded prefix. A preview cannot be continued. The journal keeps acquisition metadata and accounting, including the URL and headers needed for provenance. No target body is published, even when identical bytes already exist in the store. Verification reports `UNCHECKED`.

## Optional document text

For stdio, run `node extras/conversion/mcp.mjs --policy operator.json` from a built checkout. The standard CLI has no converter dependency. The [conversion extra](../../extras/conversion/README.md) probes a local Docker image with a synthetic PDF. Configure the operator with the approved image ID. The session advertises document text only when the supplied adapter matches that version. Keep the configured version fixed if the adapter is temporarily unavailable so historical runs remain compatible.

```js
import { documentConverter } from "./extras/conversion/index.js";
import { operatorPolicy } from "./dist/collector/operator.js";
import { agentSession } from "./dist/collector/session.js";

const converter = await documentConverter();
const operator = operatorPolicy({
  ...settings,
  documentText: { version: approvedImageId, timeoutMs: 5000 },
});
const session = agentSession(operator, converter);
const result = await session.fetch(target, "document_text");
```

The adapter extracts embedded PDF text and converts HTML to Markdown. It provides no OCR. Derived text is session-local. Continuations check the retained original and reuse the same conversion. Converter diagnostics never appear in tool results.

Run `AGENT_FETCH_DOCUMENT_TEST=1 node --test test/representations.test.js` after building the checkout and the optional local image. The integration test uses a synthetic PDF and a simulated HTTP connection.
