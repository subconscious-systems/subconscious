#!/usr/bin/env bash
# Unit tests for the release automation helpers (scripts/release-lib.sh) and
# scripts/set-version.py. Run by test/release.test.js.
#
# Builds a throwaway git fixture with `origin/main` and vX.Y.Z tags, then
# asserts the detection, version math, pending-release scan, and publish gate
# that CI cannot exercise end to end: a release stranded on `main` by a
# canceled run must be found, a tagged release must not be reported twice, a
# release commit that smuggles other changes must be rejected, and a tag on a
# normal commit must not publish.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/release-lib.sh
source "${REPO_ROOT}/scripts/release-lib.sh"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failures=0
expect() {
    # expect <description> <got> <want>
    if [[ "$2" == "$3" ]]; then
        echo "  ok: $1"
    else
        echo "  FAIL: $1: got [$2], want [$3]" >&2
        failures=$(( failures + 1 ))
    fi
}

# write_versions <package.json version> <lock version> <lock root version>
write_versions() {
    printf '{\n  "name": "subconscious-cli",\n  "version": "%s",\n  "description": "CLI \xe2\x80\x94 test"\n}\n' "$1" > package.json
    printf '{\n  "name": "subconscious-cli",\n  "version": "%s",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "subconscious-cli",\n      "version": "%s"\n    }\n  }\n}\n' "$2" "$3" > package-lock.json
}

fixture_commit() {
    git add -A
    git commit --quiet --allow-empty -m "$1"
}

git init --quiet --initial-branch=main "$work/fixture"
cd "$work/fixture"
git config user.email selftest@example.invalid
git config user.name "release selftest"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath /dev/null

# Base history: an older release, then 9.4.0 at main's tip. An old cli-v tag
# family sits on the same history and must never match.
write_versions 9.3.0 9.3.0 9.3.0
fixture_commit "chore(main): release 9.3.0"
git tag v9.3.0
git tag cli-v99.0.0
write_versions 9.4.0 9.4.0 9.4.0
fixture_commit "chore(main): release 9.4.0"
git tag v9.4.0
git update-ref refs/remotes/origin/main HEAD

echo "detection"
expect "release subject detected" "$(release_version_of HEAD)" "9.4.0"
echo feature-a > feature.txt
fixture_commit "feat(cli): normal feature"
normal="$(git rev-parse HEAD)"
expect "normal commit is not a release" "$(release_version_of "$normal" || echo none)" "none"

echo "version math"
expect "patch bump" "$(next_version 9.4.1 patch)" "9.4.2"
expect "minor bump" "$(next_version 9.4.9 minor)" "9.5.0"
expect "major bump" "$(next_version 9.4.1 major)" "10.0.0"
expect "max picks the higher version" "$(max_version 9.4.10 9.4.9)" "9.4.10"
expect "latest tag ignores the cli-v family" "$(latest_release_tag)" "v9.4.0"
expect "previous tag before a version" "$(previous_release_tag 9.4.1)" "v9.4.0"
expect "previous tag skips the version's own tag" "$(previous_release_tag 9.4.0)" "v9.3.0"
expect "package version at a ref" "$(package_version_at origin/main)" "9.4.0"
expect "base version is the latest tag" "$(base_version)" "9.4.0"

echo "pending-release scan"
git update-ref refs/remotes/origin/main "$normal"
expect "a normal merge is not pending" "$(pending_releases)" ""
expect "one commit is unreleased" "$(unreleased_count)" "1"

write_versions 9.4.1 9.4.1 9.4.1
fixture_commit "chore(main): release 9.4.1 (#7)"
stranded="$(git rev-parse HEAD)"
git update-ref refs/remotes/origin/main "$stranded"
expect "squash PR-number suffix tolerated" "$(release_version_of_commit "$stranded")" "9.4.1"
expect "stranded squash release is pending" \
    "$(pending_releases)" \
    "$(printf '%s\t%s' "$stranded" 9.4.1)"
expect "stranded release passes the version-files guard" \
    "$(release_commit_touches_only_version_files "$stranded" && echo ok)" "ok"
expect "version files agree at the stranded release" \
    "$( (check_versions_at "$stranded" 9.4.1 && echo ok) 2>/dev/null || echo mismatch)" "ok"
expect "a stranded release lifts the base version" "$(base_version)" "9.4.1"
git tag v9.4.1 "$stranded"
expect "tagged release is no longer pending" "$(pending_releases)" ""
expect "nothing unreleased after the tag" "$(unreleased_count)" "0"

echo "merge-shaped release"
git checkout --quiet -b automation/release
write_versions 9.4.2 9.4.2 9.4.2
fixture_commit "chore(main): release 9.4.2"
side_release="$(git rev-parse HEAD)"
git checkout --quiet main
git reset --quiet --hard "$stranded"
echo feature-b >> feature.txt
fixture_commit "fix(cli): main moves while the release PR is open"
git merge --quiet --no-ff -m "Merge pull request #42 from subconscious-systems/automation/release" "$side_release"
merge_sha="$(git rev-parse HEAD)"
git update-ref refs/remotes/origin/main "$merge_sha"
expect "merge shape detected via second parent" "$(release_merge_version "$merge_sha")" "9.4.2"
expect "release commit of the merge is its second parent" "$(release_commit_of "$merge_sha")" "$side_release"
expect "first-parent scan reports the merge only" \
    "$(pending_releases)" \
    "$(printf '%s\t%s' "$merge_sha" 9.4.2)"
git tag v9.4.2 "$merge_sha"
expect "one tag settles the merge" "$(pending_releases)" ""
# release_exists calls the GitHub API; stub it for the half-done check.
release_exists() { return 1; }
expect "a newest tag without its GitHub Release is half-done" "$(half_done_release)" "$merge_sha"
release_exists() { return 0; }
expect "a newest tag with its GitHub Release is done" "$(half_done_release || echo none)" "none"
expect "publish gate accepts the release tag" \
    "$( (verify_release_tag v9.4.2 >/dev/null && echo ok) 2>/dev/null || echo refused)" "ok"
expect "numeric tag order" "$(latest_release_tag)" "v9.4.2"

echo "publish gate"
echo feature-c >> feature.txt
fixture_commit "feat(cli): a normal commit someone tags by hand"
git update-ref refs/remotes/origin/main HEAD
git tag v9.4.3 HEAD
expect "a tag on a normal commit is refused" \
    "$( (verify_release_tag v9.4.3 >/dev/null && echo ok) 2>/dev/null || echo refused)" "refused"
git tag -d v9.4.3 >/dev/null
git tag v9.4.9 "$merge_sha"
expect "a tag that disagrees with the release is refused" \
    "$( (verify_release_tag v9.4.9 >/dev/null && echo ok) 2>/dev/null || echo refused)" "refused"
git tag -d v9.4.9 >/dev/null
git checkout --quiet -b off-main "$merge_sha"
write_versions 9.4.3 9.4.3 9.4.3
fixture_commit "chore(main): release 9.4.3"
git tag v9.4.3 HEAD
expect "a release tag off main is refused" \
    "$( (verify_release_tag v9.4.3 >/dev/null && echo ok) 2>/dev/null || echo refused)" "refused"
git tag -d v9.4.3 >/dev/null
git checkout --quiet main

echo "release guards"
write_versions 9.4.3 9.4.3 9.4.3
echo rogue > smuggled.js
fixture_commit "chore(main): release 9.4.3"
smuggled="$(git rev-parse HEAD)"
expect "non-version files in a release are rejected" \
    "$(release_commit_touches_only_version_files "$smuggled" || echo rejected)" "rejected"
write_versions 9.4.4 9.4.3 9.4.3
fixture_commit "chore(main): release 9.4.4"
expect "disagreeing version files are rejected" \
    "$( (check_versions_at HEAD 9.4.4 && echo ok) 2>/dev/null || echo mismatch)" "mismatch"

echo "argument parsing"
# Failure paths run in a child bash, mirroring how the entrypoint executes:
# the parser prints usage to stderr and returns nonzero.
child_parse() {
    if bash -c "source '${REPO_ROOT}/scripts/release-lib.sh'; parse_release_args $*" >/dev/null 2>&1; then
        echo kept
    else
        echo rejected
    fi
}
read_parsed() {
    local parsed mode pushed_sha bump promote_sha
    parsed="$(parse_release_args "$@")"
    IFS='|' read -r mode pushed_sha bump promote_sha <<< "$parsed"
    printf '%s|%s|%s|%s' "$mode" "$pushed_sha" "$bump" "$promote_sha"
}
expect "push mode parses sha and bump" "$(read_parsed abc123 patch)" "push|abc123|patch|"
expect "promote without a sha" "$(read_parsed --promote)" "promote|||"
expect "promote with a sha" "$(read_parsed --promote deadbeef)" "promote|||deadbeef"
expect "update-pr parses its bump" "$(read_parsed --update-pr minor)" "update-pr||minor|"
expect "flag in the sha slot is rejected" "$(child_parse --promote --update-pr)" "rejected"
expect "flag in the bump slot is rejected" "$(child_parse --update-pr --no-wait)" "rejected"
expect "unknown flag is rejected" "$(child_parse --wat)" "rejected"
expect "no arguments is rejected" "$(child_parse)" "rejected"

echo "set-version.py"
mkdir -p "$work/setver/scripts"
cp "${REPO_ROOT}/scripts/set-version.py" "$work/setver/scripts/"
cd "$work/setver"
write_versions 9.4.0 9.4.0 9.4.0
cp package.json package.json.orig
cp package-lock.json package-lock.json.orig
python3 scripts/set-version.py 9.4.1 >/dev/null
expect "set-version sets every field" "$(cd "$work/setver" && python3 -c '
import json
p = json.load(open("package.json"))
l = json.load(open("package-lock.json"))
print(p["version"], l["version"], l["packages"][""]["version"])')" "9.4.1 9.4.1 9.4.1"
expect "set-version changes only package.json version lines" \
    "$(diff package.json.orig package.json | grep -cE '^[<>]' || true)" "2"
expect "set-version changes only package-lock.json version lines" \
    "$(diff package-lock.json.orig package-lock.json | grep -cE '^[<>]' || true)" "4"
expect "set-version keeps non-ASCII text as is" \
    "$(grep -c $'\xe2\x80\x94' package.json)" "1"
expect "set-version refuses a non-semver version" \
    "$(python3 scripts/set-version.py 9.4 >/dev/null 2>&1 && echo kept || echo rejected)" "rejected"

if (( failures > 0 )); then
    echo "release automation selftest: $failures failure(s)" >&2
    exit 1
fi
echo "release automation selftest passed"
