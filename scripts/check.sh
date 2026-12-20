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
for (const pkg of [require("./package.json"), lock, lock.packages[""]]) {
  assert.equal(pkg.version, process.argv[2], "Package versions disagree");
}
JS

npm run lint
npm test
npm pack --ignore-scripts --offline --pack-destination "$tmp" --silent
(
  cd "$tmp"
  npm install --min-release-age=2 --offline --ignore-scripts --no-audit --no-fund ./*.tgz
  node --input-type=module -e "import 'agent-fetch'"
  test -s node_modules/agent-fetch/dist/index.d.ts
  test -s node_modules/agent-fetch/LICENSE
)
