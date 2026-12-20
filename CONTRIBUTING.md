# Checks and versions

Run the same checks as CI from the repository root.

Use Node.js 22 or newer with npm.

```sh
npm ci --min-release-age=2 --ignore-scripts
bash scripts/check.sh
```

Setup and tooling may download dependencies. Tests use offline fixtures.
The final check installs each built package in a temporary directory and imports it.

## Before 1.0

Keep compatible fixes in the patch number. Increment the minor number for
new features or incompatible changes. Describe any migration in the changelog.
Consumers should pin a Git tag or commit and review each minor upgrade.

Update package.json and package-lock.json together.
Add a matching `## X.Y.Z` section to CHANGELOG.md. After the merge passes
CI, tag that commit `vX.Y.Z`. Never move a published tag. Tags run the
same checks and do not upload packages to a registry.
