# Contributing

This repository is the `subc` CLI, published as `subconscious-cli`.

## Prerequisites

- Node.js 22.20 or newer. CI uses Node 22.
- Go, because `npm run test:tui` and `prepack` build the native TUI.

## Setup

From the repository root:

```bash
npm install
```

`npm install` runs the `prepare` script, which installs the git `commit-msg` hook. If a checkout skipped lifecycle scripts, install the hook yourself:

```bash
npm run prepare
```

## Commit messages

Every commit subject must be a [conventional commit](https://www.conventionalcommits.org/):

```text
<type>: <subject>
<type>(<scope>): <subject>
```

Allowed types: `feat`, `fix`, `perf`, `revert`, `refactor`, `docs`, `test`, `build`, `ci`, and `chore`. A scope is optional, as in `fix(cli): accept arrow keys in the base URL prompt`. The type does not set the release version. See [Publishing](#publishing).

The hook rejects any other subject. The same rules run in CI on every commit in the pull request, so `--no-verify` still fails in review.

## Do not edit by hand

- `version` in `package.json` and `package-lock.json`

The release automation sets the version in the release pull request. GitHub Releases are the changelog.

## Agents

Each agent's data lives only in `bin/runbook/<id>/agent.json`, and the code reads it at runtime. To change a default, flag, env value, argv, or help text, edit that file. The exception is a file a runbook writes, such as the Codex model catalog or the DeepSeek Harness overlay: its contents live in the runbook, and on Windows in `bin/windows/launch.js` and `bin/windows/setup.js`. See [bin/runbook/README.md](bin/runbook/README.md).

## Checks before a pull request

```bash
npm test
npm run test:tui
npm run lint
npm run typecheck
```

Windows verification is described in [WINDOWS_TESTING.md](WINDOWS_TESTING.md). Run `npm run test:windows` there.

Open one pull request per change. `main` accepts changes only through a pull request. Do not bump the version yourself.

## Publishing

`.github/workflows/release-automation.yml` cuts releases. It is the release automation that houston and api-gateway use, with `main` as the only branch.

1. Every merge to `main` rebuilds one rolling release pull request, `chore(main): release X.Y.Z`, from the `automation/release` branch. Its body previews the GitHub-generated release notes.
2. The version is a patch bump by default. For a minor or major release, add the `bump:minor` or `bump:major` label to the release pull request. Then run the `Release automation` workflow with `update-pr`, or wait for the next merge to `main`.
3. Merging the release pull request is the release. The automation tags the merge commit `vX.Y.Z` and publishes the GitHub Release with the generated notes.
4. The tag push starts `.github/workflows/npm-publish.yml`. It refuses a tag that is not a release merge on `main`, then publishes `subconscious-cli` to npm.

Laptop `npm publish` is refused.

To recover a release, run the `Release automation` workflow by hand. The `promote` command finishes an outstanding release, and `update-pr` rebuilds the release pull request. To retry npm, re-run the failed `npm publish` run.

## Daily vulnerability scan

`.github/workflows/supply-chain-daily.yml` runs at 13:00 UTC. It can also be started with `workflow_dispatch`. It runs `govulncheck` on the published npm tag and on `main`. Called findings open or update one public GitHub issue, `Go vulnerabilities in subconscious-cli`, labeled `bug` and `help wanted`. A later clean scan comments and closes that issue. The workflow is not a required pull-request check. It uses the job's `GITHUB_TOKEN` and does not need a new repository secret.

## Maintainers: protect main

`main` is covered by the repository ruleset `Protect main` (ruleset `24016657`). It requires a pull request, blocks force pushes, and requires the status checks below. The release automation pushes only the `automation/release` branch and `vX.Y.Z` tags, and a person merges the release pull request. The token user does not need a bypass on `main`.

Required status checks, matching the job names GitHub reports:

- `windows (20)`
- `windows (22)`
- `windows (24)`
- `unix (ubuntu-latest)`
- `unix (macos-latest)`
- `commitlint`
- `supply-chain`

Also require a pull request before merging, and block force pushes.

`supply-chain` is listed here so the ruleset stays in sync with CI. A maintainer still has to add that exact job name to the `Protect main` ruleset (`24016657`). This repository change cannot update the ruleset.

Repository secret, supplied by a maintainer:

- `RELEASE_GITHUB_TOKEN`: a fine-grained PAT for `subconscious-systems/subconscious` with Contents read and write, and Pull requests read and write. Metadata read is included automatically. Contents write covers the release branch, the tags, and the GitHub Releases.

npm publish uses [trusted publishing](https://docs.npmjs.com/trusted-publishers), not a long-lived token. On the `subconscious-cli` package settings, add one GitHub Actions trusted publisher:

- Organization or user: `subconscious-systems`
- Repository: `subconscious`
- Workflow filename: `npm-publish.yml`
- Environment name: leave empty
- Allowed actions: allow direct `npm publish`

After a publish succeeds, set the package's publishing access to require two-factor authentication and disallow tokens.
