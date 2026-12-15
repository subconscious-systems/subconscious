#!/usr/bin/env bash
# Promote a release merge on `main`: tag it vX.Y.Z and publish the GitHub
# Release with GitHub-generated notes. The tag push starts npm-publish.yml.
#
# Usage: promote-release.sh <release-merge-sha>
#
# The SHA is the exact commit on `main` that carries the release: the merge
# commit of the rolling release PR (whose second parent is the
# "chore(main): release X.Y.Z" commit) or, for a squash or rebase merge, the
# release commit itself. It becomes the tag and the release target.
#
# Idempotent: safe to re-run by hand for recovery. Every check that can fail
# runs before the first irreversible step, so a failed run leaves the repo
# exactly as it found it, and a canceled run resumes cleanly.
#
# Requires GH_TOKEN = RELEASE_GITHUB_TOKEN: a tag pushed with the default
# GITHUB_TOKEN would not start npm-publish.yml.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/release-lib.sh
source scripts/release-lib.sh

[[ $# -eq 1 && -n "$1" ]] || die "usage: promote-release.sh <release-merge-sha>"

git fetch --prune --tags origin

sha="$(git rev-parse --verify --quiet "$1^{commit}")" || die "$1 is not a commit"
version="$(release_version_of_commit "$sha")" || die "$sha is not a release commit"
release_commit="$(release_commit_of "$sha")"
tag="${TAG_PREFIX}${version}"
echo "release: promoting $version ($sha)"

# --- Pre-flight: everything that can fail, before the first push. ---

# The release commit must be a version bump and nothing else. A pull request
# that smuggles other changes under a release title must not be tagged and
# published through this path.
release_commit_touches_only_version_files "$release_commit" ||
    die "release commit $release_commit touches more than the version files"

# Only a commit that landed on `main` is a release.
git merge-base --is-ancestor "$sha" "origin/${TARGET_BRANCH}" ||
    die "$sha is not on ${TARGET_BRANCH}"

# The version files at the release SHA must agree with the subject. A normal
# merge misdetected as a release, or a hand-edited bump, dies here.
check_versions_at "$sha" "$version"

# The tag may already exist (re-run after a canceled promotion) but must point
# at this exact SHA; a tag elsewhere means a hand-minted collision.
tag_ref="refs/tags/${tag}"
if git rev-parse -q --verify "${tag_ref}" >/dev/null; then
    tagged="$(git rev-parse "${tag}^{commit}")"
    [[ "$tagged" == "$sha" ]] || die "tag $tag already exists at $tagged, refusing to move it"
fi

previous="$(previous_release_tag "$version")"
notes="$(mktemp)"
trap 'rm -f "$notes"' EXIT
generate_notes_file "$tag" "$previous" "$sha" "$notes"

# --- Irreversible steps, each idempotent. ---

if ! git rev-parse -q --verify "${tag_ref}" >/dev/null; then
    git tag "$tag" "$sha"
    git push origin "$tag_ref"
fi

if release_exists "$tag"; then
    echo "release: $tag is already published; promotion complete"
    exit 0
fi

# No --target: the tag above already pins the commit.
gh release create "$tag" --title "$tag" --notes-file "$notes" --verify-tag
echo "release: $tag published; npm-publish.yml publishes the package from the tag"
