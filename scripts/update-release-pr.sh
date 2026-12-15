#!/usr/bin/env bash
# Rebuild the one rolling release PR (automation/release -> main) from the
# latest `main`.
#
# Usage: update-release-pr.sh [patch|minor|major]
#
# Called by release-automation.sh after a normal merge lands on `main`; also
# safe to run by hand. An empty bump argument resolves from the
# `bump:minor`/`bump:major` labels on the open release PR (default: patch).
#
# The branch is reset onto the current `main` and force-updated, so the
# release PR is always one version-only commit ahead of `main`. The PR body
# carries the GitHub-generated notes for the range, so it doubles as the
# preview of what is about to ship.
#
# Requires GH_TOKEN = RELEASE_GITHUB_TOKEN: pushes with the default
# GITHUB_TOKEN do not trigger CI on the release PR.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/release-lib.sh
source scripts/release-lib.sh

bump="${1:-}"

# Self-contained: a hand-run from any checkout must still see current refs.
git fetch --prune --tags origin

[[ -z "$(git status --porcelain)" ]] || die "working tree is dirty; refusing to move it"

ensure_release_labels
cleanup_release_please_branches

base="$(base_version)" || die "no release tag and no package.json version; refusing to guess the next version"

# Nothing merged since the last release and no open release PR: nothing to
# release. A release merge never creates the next PR as a side effect. The
# count is computed at statement level so a broken ref fails loudly here
# instead of reading as an empty range.
count="$(unreleased_count)"
if [[ "$count" == "0" && -z "$(open_release_pr_number)" ]]; then
    echo "release: nothing to release (${TARGET_BRANCH} is at the last release)"
    exit 0
fi

if [[ -z "$bump" ]]; then
    bump="$(bump_label_on_release_pr)"
    bump="${bump:-patch}"
fi
next="$(next_version "$base" "$bump")"
echo "release: preparing $next (base $base, bump $bump)"

# Rebuild the release branch on the latest main: the release commit is always
# exactly one version-only commit ahead of the branch point.
git checkout --quiet -B "$RELEASE_BRANCH" "origin/${TARGET_BRANCH}"
python3 scripts/set-version.py "$next"

changed="$(git status --porcelain | awk '{print $NF}' | sort)"
expected="$(printf '%s\n' "${VERSION_FILES[@]}" | sort)"
[[ "$changed" == "$expected" ]] ||
    die "version bump touched unexpected files: got [$changed], expected [$expected]"

git add "${VERSION_FILES[@]}"
git -c user.name="github-actions[bot]" \
    -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    -c core.hooksPath=/dev/null \
    commit --quiet -m "chore(${TARGET_BRANCH}): release $next"

# Self-validate the bumped tree with the same check promotion runs.
check_versions_at HEAD "$next"

# First push creates the branch; every later push is a reset, so lease against
# the remote state fetched moments ago (the automation concurrency group
# guarantees no other run pushed in between).
if git ls-remote --exit-code --heads origin "$RELEASE_BRANCH" >/dev/null 2>&1; then
    git fetch --quiet origin "$RELEASE_BRANCH"
    git push --force-with-lease="refs/heads/${RELEASE_BRANCH}" origin "$RELEASE_BRANCH"
else
    git push origin "$RELEASE_BRANCH"
fi

# The release PR body is a preview of the release notes, generated against
# the exact main tip the branch was built from.
target="$(git rev-parse "${RELEASE_BRANCH}^")"
previous="$(previous_release_tag "$next")"
notes="$(mktemp)"
body="$(mktemp)"
trap 'rm -f "$notes" "$body"' EXIT
generate_notes_file "${TAG_PREFIX}${next}" "$previous" "$target" "$notes"
{
    echo "# Release ${TAG_PREFIX}${next}"
    echo
    echo "This release will include:"
    echo
    cat "$notes"
    echo
    echo "---"
    echo
    echo "Merging this pull request is the release. \`promote-release.sh\` tags"
    echo "\`${TAG_PREFIX}${next}\` on the merge commit and publishes the GitHub release with the"
    echo "notes above. The tag push starts \`npm-publish.yml\`, which publishes"
    echo "\`subconscious-cli@${next}\` to npm."
    echo
    echo "To cut a minor or major instead, add the \`bump:minor\` or \`bump:major\`"
    echo "label to this pull request. Then run the Release automation workflow with"
    echo "\`update-pr\`, or let the next merge to \`${TARGET_BRANCH}\` rebuild it."
} >"$body"

pr="$(open_release_pr_number)"
if [[ -z "$pr" ]]; then
    gh pr create --repo "$(repo_slug)" \
        --base "$TARGET_BRANCH" --head "$RELEASE_BRANCH" \
        --title "chore(${TARGET_BRANCH}): release $next" \
        --body-file "$body" \
        --label release >/dev/null
    echo "release: opened release PR for $next"
else
    gh pr edit "$pr" --repo "$(repo_slug)" \
        --title "chore(${TARGET_BRANCH}): release $next" \
        --body-file "$body" >/dev/null
    gh pr edit "$pr" --repo "$(repo_slug)" --add-label release >/dev/null
    echo "release: updated release PR #$pr for $next"
fi
