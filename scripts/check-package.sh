#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

version=$(node -p 'require("./package.json").version')
[[ "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
grep -Fxq "## $version" CHANGELOG.md
if [[ "${GITHUB_REF_TYPE:-}" == tag ]]; then
  [[ "$GITHUB_REF_NAME" == "v$version" ]]
fi
node - "$version" <<'JS'
const assert = require("node:assert/strict");
const lock = require("./package-lock.json");
assert.equal(require("./package.json").private,true);
for (const pkg of [require("./package.json"), lock, lock.packages[""]]) {
  assert.equal(pkg.name, "@fugu-ai/agent-fetch");
  assert.equal(pkg.version, process.argv[2], "Package versions disagree");
}
JS

# Node reads its proxy settings at process startup.
proxy=http://synthetic-user:synthetic-secret@proxy.invalid:8080
NODE_USE_ENV_PROXY=1 NO_PROXY='' no_proxy='' HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" \
  http_proxy="$proxy" https_proxy="$proxy" \
  node --test --test-name-pattern='proxy environment|only the checked IP' test/fetch.test.js
npm pack --ignore-scripts --offline --pack-destination "$tmp" --silent
tar -tzf "$tmp"/*.tgz > "$tmp/actual"
node - "$tmp/actual" <<'JS'
const fs = require("node:fs");
const assert = require("node:assert/strict");
const files = ["LICENSE", "README.md", "package.json"];
for (const file of fs.readdirSync("src", {recursive: true})) {
  if (!file.endsWith(".ts")) continue;
  const stem = file.slice(0, -3);
  files.push(`dist/${stem}.js`, `dist/${stem}.d.ts`);
}
const actual = fs.readFileSync(process.argv[2], "utf8").trim().split("\n");
assert.deepEqual(actual.sort(), files.map(name => "package/" + name).sort());
JS
(
  cd "$tmp"
  npm install --min-release-age=2 --offline --ignore-scripts --no-audit --no-fund ./*.tgz
  # The installed consumer must have no transitive packages, including optional peers.
  node - <<'JS'
const assert = require("node:assert/strict");
const installed = require("./package-lock.json").packages;
assert.deepEqual(Object.keys(installed).filter(Boolean), ["node_modules/@fugu-ai/agent-fetch"]);
assert.throws(() => require.resolve("httpcloak"), {code: "MODULE_NOT_FOUND"});
JS
  node --input-type=module -e "import '@fugu-ai/agent-fetch'; import '@fugu-ai/agent-fetch/collector'; import '@fugu-ai/agent-fetch/extraction'; import '@fugu-ai/agent-fetch/httpcloak'"
  node_modules/.bin/agent-fetch --version | grep -Fx "agent-fetch/$version"
  node_modules/.bin/agent-fetch plan --url https://example.org >/dev/null
  test -s node_modules/@fugu-ai/agent-fetch/dist/index.d.ts
  test -s node_modules/@fugu-ai/agent-fetch/LICENSE
)

AGENT_FETCH_INSTALLED_CLI="$tmp/node_modules/.bin/agent-fetch" \
  node --test --test-name-pattern='agent stdio fetch and evidence' test/agent-protocol.test.js

cp scripts/consumer.mts "$tmp/consumer.mts"
node_modules/.bin/tsc --module nodenext --target ES2022 --strict --noEmit \
  --typeRoots "$PWD/node_modules/@types" "$tmp/consumer.mts"
