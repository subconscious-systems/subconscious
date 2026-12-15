#!/usr/bin/env bash
# Shared helpers for the release automation. Sourced by release-automation.sh,
# update-release-pr.sh, promote-release.sh, and npm-publish.yml; not run
# directly.
#
# Ported from houston and api-gateway (scripts/release-lib.sh). The CLI keeps
# one branch: the rolling release PR targets `main`, and promotion tags the
# release merge on `main`. There is no `dev` branch and no `main`
# fast-forward.
#
# Every caller that writes must run from the repo root with GH_TOKEN set to
# RELEASE_GITHUB_TOKEN. Pushes made with the default GITHUB_TOKEN do not
# trigger workflows: the release branch push must start CI on the release PR,
# and the tag push must start npm-publish.yml.

# The release commit subject, exactly: "chore(main): release X.Y.Z".
# GitHub appends " (#N)" when a pull request is squash-merged, so detection
# tolerates that suffix too.
RELEASE_SUBJECT_RE='^chore\(main\): release ([0-9]+)\.([0-9]+)\.([0-9]+)( \(#[0-9]+\))?$'

# The branch carrying the rolling release pull request, and its base.
RELEASE_BRANCH="automation/release"
TARGET_BRANCH="main"

# Release tags are vX.Y.Z, the format every earlier CLI release used.
TAG_PREFIX="v"

# The version-bearing files: the ones set-version.py touches and the only
# ones a release commit may change. Consumed by update-release-pr.sh after
# this file is sourced.
# shellcheck disable=SC2034
VERSION_FILES=(
    package-lock.json
    package.json
)

die() {
    echo "release: $*" >&2
    exit 1
}

# Owner/repository slug, parsed from the origin remote URL.
repo_slug() {
    git remote get-url origin |
        sed -E 's#^git@[^:]+:##; s#^https?://[^/]+/##; s#\.git$##'
}

# release_tags_on_main: every vX.Y.Z tag reachable from origin/main, oldest
# version first. Older tag families (cli-vX.Y.Z) never match. Each grep stage
# must tolerate no match: a bare grep exit kills the pipeline under pipefail.
release_tags_on_main() {
    git tag --list --merged "origin/${TARGET_BRANCH}" |
        { grep -E "^${TAG_PREFIX}[0-9]+\.[0-9]+\.[0-9]+$" || true; } |
        sort -t. -k1.2,1n -k2,2n -k3,3n
}

# Newest release tag reachable from origin/main. Empty when there is none.
latest_release_tag() {
    release_tags_on_main | tail -n1
}

# previous_release_tag <version>: newest release tag reachable from
# origin/main, excluding the tag of <version> itself. A re-run after a
# canceled promotion finds its own tag already pushed, and the notes must
# still span from the release before it. Empty output means the first
# release: generate-notes then spans the whole history.
previous_release_tag() {
    release_tags_on_main | { grep -vxF "${TAG_PREFIX}$1" || true; } | tail -n1
}

# next_version <X.Y.Z> [patch|minor|major] -> next X.Y.Z (patch default).
next_version() {
    local version="$1" bump="${2:-patch}"
    local major minor patch
    IFS='.' read -r major minor patch <<<"$version"
    case "$bump" in
        patch) echo "$major.$minor.$((patch + 1))" ;;
        minor) echo "$major.$((minor + 1)).0" ;;
        major) echo "$((major + 1)).0.0" ;;
        *) die "unknown bump level: $bump" ;;
    esac
}

# max_version <a> <b>: prints the semver-higher of two X.Y.Z versions.
max_version() {
    local a1 a2 a3 b1 b2 b3
    IFS='.' read -r a1 a2 a3 <<<"$1"
    IFS='.' read -r b1 b2 b3 <<<"$2"
    if (( a1 > b1 || (a1 == b1 && (a2 > b2 || (a2 == b2 && a3 > b3))) )); then
        echo "$1"
    else
        echo "$2"
    fi
}

# release_version_of <sha>: prints the version when <sha> itself is a release
# commit (subject match), returns 1 otherwise.
release_version_of() {
    local subject
    subject="$(git log -1 --format=%s "$1")"
    if [[ "$subject" =~ $RELEASE_SUBJECT_RE ]]; then
        echo "${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.${BASH_REMATCH[3]}"
        return 0
    fi
    return 1
}

# release_merge_version <merge-sha>: prints the version when <merge-sha> is a
# merge commit whose second parent is the release commit (the tip the rolling
# release PR was merged from), returns 1 otherwise.
release_merge_version() {
    local parent
    parent="$(git rev-parse --verify --quiet "$1^2")" || return 1
    release_version_of "$parent"
}

# release_version_of_commit <sha>: the version of the release carried by <sha>,
# whether <sha> is the release commit itself (squash or rebase shape) or a
# merge of it. Prints the version, returns 1 when <sha> releases nothing.
release_version_of_commit() {
    local version
    if version="$(release_merge_version "$1")"; then :
    elif version="$(release_version_of "$1")"; then :
    else return 1
    fi
    echo "$version"
}

# release_commit_of <sha>: the release commit that <sha> carries: its second
# parent for a merge of the release PR, else <sha> itself. Returns 1 when
# <sha> releases nothing.
release_commit_of() {
    local parent
    if parent="$(git rev-parse --verify --quiet "$1^2")" && release_version_of "$parent" >/dev/null; then
        echo "$parent"
    elif release_version_of "$1" >/dev/null; then
        git rev-parse "$1"
    else
        return 1
    fi
}

# pending_releases: untagged releases on main since the latest release tag,
# oldest first, one "SHA<TAB>VERSION" per line. The scan follows first parents
# only, so it sees what landed on `main`: the merge commit of a merged release
# PR, or the release commit itself after a squash or rebase merge. A canceled
# automation run can leave one of these without its tag.
pending_releases() {
    local range commit version latest
    latest="$(latest_release_tag)"
    range="origin/${TARGET_BRANCH}"
    if [[ -n "$latest" ]]; then
        range="${latest}..origin/${TARGET_BRANCH}"
    fi
    while read -r commit; do
        [[ -z "$commit" ]] && continue
        if version="$(release_version_of_commit "$commit")"; then
            if ! git rev-parse -q --verify "refs/tags/${TAG_PREFIX}${version}" >/dev/null 2>&1; then
                printf '%s\t%s\n' "$commit" "$version"
            fi
        fi
    done < <(git rev-list --first-parent --reverse "$range")
}

# unreleased_count: commits on main since the latest release tag.
unreleased_count() {
    local latest
    latest="$(latest_release_tag)"
    if [[ -n "$latest" ]]; then
        git rev-list --count "${latest}..origin/${TARGET_BRANCH}"
    else
        git rev-list --count "origin/${TARGET_BRANCH}"
    fi
}

# release_commit_touches_only_version_files <release-commit>: a release commit
# is a version bump and nothing else. Anything else riding along under a
# release title must not be tagged and published through the promotion path.
release_commit_touches_only_version_files() {
    local file
    while read -r file; do
        [[ -z "$file" ]] && continue
        case "$file" in
            package.json | package-lock.json) ;;
            *) return 1 ;;
        esac
    done < <(git diff --name-only "$1^" "$1")
    return 0
}

# versions_at <ref>: prints the three version fields at <ref>, space
# separated: package.json, package-lock.json, and the lockfile's root package.
versions_at() {
    python3 - "$1" <<'PY'
import json
import subprocess
import sys

ref = sys.argv[1]


def load(path):
    return json.loads(subprocess.check_output(["git", "show", f"{ref}:{path}"]))


pkg = load("package.json")
lock = load("package-lock.json")
print(pkg.get("version"), lock.get("version"), lock.get("packages", {}).get("", {}).get("version"))
PY
}

# package_version_at <ref>: the package.json version at a git ref.
package_version_at() {
    local pkg _lock _root
    read -r pkg _lock _root <<<"$(versions_at "$1")"
    echo "$pkg"
}

# check_versions_at <ref> <version>: every version field at <ref> equals
# <version>. Dies with the fields it found otherwise.
check_versions_at() {
    local pkg lock root
    read -r pkg lock root <<<"$(versions_at "$1")"
    if [[ "$pkg" != "$2" || "$lock" != "$2" || "$root" != "$2" ]]; then
        die "version files at $1 disagree with $2: package.json=$pkg package-lock.json=$lock packages[\"\"]=$root"
    fi
}

# base_version: the version the next release bumps from. Normally the newest
# release tag. A stranded, unpromoted release can leave main's tree ahead of
# the tag, so the higher of the tag and package.json on main wins.
base_version() {
    local tag pkg
    tag="$(latest_release_tag)"
    tag="${tag#"$TAG_PREFIX"}"
    pkg="$(package_version_at "origin/${TARGET_BRANCH}")"
    if [[ -z "$tag" && -z "$pkg" ]]; then
        return 1
    fi
    max_version "${tag:-0.0.0}" "${pkg:-0.0.0}"
}

# verify_release_tag <tag>: the publish gate. The tag must be vX.Y.Z, point at
# a release on `main`, and match the version files there. A tag pushed by hand
# on any other commit is refused, so only a merged release PR can publish.
verify_release_tag() {
    local tag="$1" version sha carried
    [[ "$tag" =~ ^${TAG_PREFIX}([0-9]+\.[0-9]+\.[0-9]+)$ ]] || die "$tag is not ${TAG_PREFIX}X.Y.Z"
    version="${BASH_REMATCH[1]}"
    sha="$(git rev-parse "${tag}^{commit}")"
    git merge-base --is-ancestor "$sha" "origin/${TARGET_BRANCH}" ||
        die "$tag ($sha) is not on ${TARGET_BRANCH}"
    carried="$(release_version_of_commit "$sha")" || die "$tag ($sha) is not a release commit"
    [[ "$carried" == "$version" ]] || die "$tag ($sha) carries release $carried"
    check_versions_at "$sha" "$version"
    echo "release: $tag is the release of $version at $sha"
}

# generate_notes_file <tag> <previous-tag-or-empty> <target-sha> <out-file>:
# GitHub-generated release notes via the API. target_commitish must be passed
# explicitly: without it GitHub compares against the default branch tip.
generate_notes_file() {
    local tag="$1" previous="$2" target="$3" out="$4" args=()
    args=(
        --method POST "repos/$(repo_slug)/releases/generate-notes"
        -f tag_name="$tag"
        -f target_commitish="$target"
    )
    if [[ -n "$previous" ]]; then
        args+=(-f previous_tag_name="$previous")
    fi
    gh api "${args[@]}" --jq .body >"$out" ||
        die "could not generate release notes for $tag"
    [[ -s "$out" ]] || die "generated release notes for $tag are empty"
}

# release_exists <tag>: 0 when the GitHub Release for the tag exists.
release_exists() {
    gh api "repos/$(repo_slug)/releases/tags/$1" >/dev/null 2>&1
}

# half_done_release: prints the SHA of the newest release tag when that tag
# carries a release but has no GitHub Release: a run canceled between the tag
# push and `gh release create`. The pending scan cannot see this shape,
# because the tag exists. Returns 1 otherwise. Tags whose commit is not a
# release by this automation's rules (the Release Please era) never match.
half_done_release() {
    local latest sha
    latest="$(latest_release_tag)"
    [[ -n "$latest" ]] || return 1
    sha="$(git rev-parse "${latest}^{commit}")"
    release_version_of_commit "$sha" >/dev/null || return 1
    release_exists "$latest" && return 1
    echo "$sha"
}

# ensure_release_labels: create the automation labels if missing. Idempotent.
ensure_release_labels() {
    local label color description
    while IFS='|' read -r label color description; do
        [[ -z "$label" ]] && continue
        gh label create "$label" --color "$color" --description "$description" >/dev/null 2>&1 || true
    done <<'EOF'
release|0e8a16|Rolling release PR; excluded from generated release notes
bump:minor|d4c5f0|Rebuild the release PR with a minor version bump
bump:major|b60205|Rebuild the release PR with a major version bump
EOF
}

# open_release_pr_number: number of the open rolling release PR, empty if none.
open_release_pr_number() {
    gh pr list --repo "$(repo_slug)" --head "$RELEASE_BRANCH" --base "$TARGET_BRANCH" --state open \
        --json number --jq '.[0].number // empty'
}

# bump_label_on_release_pr: prints minor|major|empty, from the labels of the
# open rolling release PR.
bump_label_on_release_pr() {
    local pr labels
    pr="$(open_release_pr_number)"
    [[ -n "$pr" ]] || return 0
    labels="$(gh pr view "$pr" --repo "$(repo_slug)" --json labels --jq '[.labels[].name] | join(",")')"
    if [[ "$labels" == *"bump:major"* ]]; then
        echo "major"
    elif [[ "$labels" == *"bump:minor"* ]]; then
        echo "minor"
    fi
}

# cleanup_release_please_branches: one-time migration cleanup. Release Please
# is gone; close any pull request it left open and delete its branch. No-op
# once nothing matches.
cleanup_release_please_branches() {
    local pr
    while read -r pr; do
        [[ -z "$pr" ]] && continue
        echo "release: closing stale Release Please PR #$pr"
        gh pr close "$pr" --repo "$(repo_slug)" --delete-branch >/dev/null 2>&1 || true
    done < <(gh pr list --repo "$(repo_slug)" --base "$TARGET_BRANCH" --state open \
        --json number,headRefName \
        --jq '.[] | select(.headRefName | startswith("release-please--")) | .number')
}

# RELEASE_USAGE: the entrypoint's argument contract, owned here so the parser
# and the script cannot drift apart.
RELEASE_USAGE="usage: release-automation.sh <pushed-sha> [bump]
       release-automation.sh --promote [sha]
       release-automation.sh --update-pr [bump]"

# parse_release_args "$@": prints "mode|pushed_sha|bump|promote_sha" for the
# entrypoint to read. Returns 1 with the usage on stderr for anything
# malformed, above all a positional argument that looks like a flag.
# Mode is push|promote|update-pr.
parse_release_args() {
    local mode="push" pushed_sha="" bump="" promote_sha=""
    case "${1:-}" in
        --promote)
            mode="promote"
            promote_sha="${2:-}"
            ;;
        --update-pr)
            mode="update-pr"
            bump="${2:-}"
            ;;
        --* | "")
            printf '%s\n' "$RELEASE_USAGE" >&2
            return 1
            ;;
        *)
            pushed_sha="$1"
            bump="${2:-}"
            ;;
    esac
    if [[ "$promote_sha" == --* || "$bump" == --* ]]; then
        printf '%s\n' "$RELEASE_USAGE" >&2
        return 1
    fi
    # Pipe-delimited because tab collapses under read's IFS-whitespace rules;
    # no field can contain a pipe.
    printf '%s|%s|%s|%s\n' "$mode" "$pushed_sha" "$bump" "$promote_sha"
}
