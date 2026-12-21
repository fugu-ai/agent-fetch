# Checks and versions

Run the same checks as CI from the repository root.

Use Node.js 22.13 or newer with npm for the full suite. The collector uses
`node:sqlite`. The standalone HTTP client and extraction work on Node.js 22+.

```sh
npm ci --min-release-age=2 --ignore-scripts
bash scripts/check.sh
```

Setup and tooling may download dependencies. Tests use offline fixtures.
The final check installs the packed library in a temporary directory, runs
the CLI and checks imports and TypeScript declarations. For the separate
loopback certificate suite, install OpenSSL and run `npm run test:tls`.

To run just the installed CLI archive fixture after installing dependencies,
use `npm run build && node --test test/archive.test.js`. This test uses a
synthetic twelve-year archive. It reports request and byte counts for links
alone, links with feeds and links with embedded data under the same limits.
It also checks restart behavior during transfer, after blob publication and
before recording a feed cursor.

## Before 1.0

Keep compatible fixes in the patch number. Increment the minor number for
new features or incompatible changes. Describe any migration in the changelog.
Consumers should pin a Git tag or commit and review each minor upgrade.

Update package.json and package-lock.json together.
Add a matching `## X.Y.Z` section to CHANGELOG.md. After the merge passes
CI, tag that commit `vX.Y.Z`. Never move a published tag. Tags run the
same checks and do not upload packages to a registry.
