# Optional HTML and PDF conversion

Use this Node.js 22+ package after acquisition to turn retained HTML into Markdown with [mdream’s JavaScript engine](https://github.com/harlan-zw/mdream/tree/main/packages/js) or extract embedded PDF text with [unpdf](https://github.com/unjs/unpdf). PDF conversion extracts the text layer and can return an empty string for scans. Decode legacy HTML encodings to UTF-8 before submitting the HTML to this package.

Conversion takes the original bytes and returns its own result. Keep acquisition status and the original independently of the returned text.

## Use

Build the image once on a trusted local Docker engine running Linux containers with cgroup v2 memory and swap accounting. Run this command from the repository root.

```sh
docker build --tag agent-fetch-conversion:local extras/conversion
```

The image build installs dependencies from the package lockfile. The host module runs with Node.js built-ins. Each conversion uses an already-local image with pulls disabled.

```js
import { readFile } from "node:fs/promises";
import { convert } from "./extras/conversion/index.js";

const retainedBytes = await readFile("retained.html");
const conversion = await convert(retainedBytes, { format: "html" });

if (conversion.status === "converted") {
  console.log(conversion.text);
}
```

Pass `format: "pdf"` for PDF text. A successful result includes `text` and its output `format` (`markdown` or `text`). A failed result reports `input-limit`, `output-limit`, `timeout`, `resource-limit`, `unavailable` or `converter-error`. Invalid API arguments raise a JavaScript error.

Defaults are 2 MiB each for input and output, 256 MiB of memory including non-heap allocations, zero swap, and five seconds of wall time including Docker startup. Override the caps through `maxInputBytes`, `maxOutputBytes`, `memoryBytes` and `timeoutMs`. Apply any application-wide concurrency cap at the call site.

Docker must resolve to a local Unix socket or Windows named pipe, and the client pins that endpoint for execution and cleanup. Use a trusted Docker client, engine and socket without remote forwarding. The converter runs with networking disabled, a read-only root filesystem, an unprivileged user and per-container memory, CPU and process limits. It checks the cgroup memory and swap limits before starting the parser. A missing local engine, image or memory control produces `unavailable`. The host bounds returned output, and a watchdog inside the container enforces a wall-clock limit if the host client disconnects. [Docker resource constraints](https://docs.docker.com/engine/containers/resource_constraints/)

## Custom adapters

Extend the built image with a trusted adapter and copy it into `/app/plugins`. The module exports `convert(input: Uint8Array): string | Promise<string>`. The adapter receives bytes on each invocation and returns the UTF-8 text to publish. Use stderr for diagnostic output.

```dockerfile
FROM agent-fetch-conversion:local
COPY custom.mjs /app/plugins/custom.mjs
```

Build your derivative image locally, then pass its tag and its adapter path to the same API.

```js
await convert(retainedBytes, {
  format: "html",
  image: "my-conversion-image:local",
  adapter: "/app/plugins/custom.mjs",
});
```

## Tests

Run `npm ci --prefix extras/conversion` and `npm test --prefix extras/conversion` for the synthetic adapter and argument tests. With the image built and a local Docker engine available, run `npm run test:docker --prefix extras/conversion` to check conversion and enforced limits end to end.
