#!/usr/bin/env bash
# Release orchestration entrypoint (workflow: release-automation.yml).
#
# Push mode (the workflow's push trigger) runs after every push to `main`:
#
#   1. a release merge on the pushed SHA: promote that exact commit
#      (tag vX.Y.Z, publish the GitHub Release; the tag push starts
#      npm-publish.yml)
#   2. a release stranded by a canceled earlier run: promote the oldest one
#   3. a newest tag without its GitHub Release: finish that promotion
#   4. a normal merge: rebuild the one rolling release PR
#      (automation/release -> main) from the latest `main`
#
# Dispatch modes (the workflow's manual trigger), for recovery without a
# laptop that holds the token:
#
#   --promote [sha]   complete the outstanding release: the given SHA, else
#                     the oldest pending one, else a half-done promotion
#   --update-pr [bump]
#                     rebuild the rolling release PR, with an optional forced
#                     bump level
#
# Requires GH_TOKEN = RELEASE_GITHUB_TOKEN.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/release-lib.sh
source scripts/release-lib.sh

# The parser already printed the usage on stderr when it returns nonzero.
parsed_args="$(parse_release_args "$@")" || exit 1
IFS='|' read -r mode pushed_sha bump promote_sha <<< "$parsed_args"

git fetch --prune --tags origin

# oldest_pending_release: the SHA of the oldest untagged release on main,
# empty when there is none.
oldest_pending_release() {
    local pending_file stranded
    pending_file="$(mktemp)"
    pending_releases > "$pending_file"
    stranded="$(head -n1 "$pending_file")"
    rm -f "$pending_file"
    echo "${stranded%%$'\t'*}"
}

case "$mode" in
promote)
    if [[ -z "$promote_sha" ]]; then
        promote_sha="$(oldest_pending_release)"
    fi
    if [[ -z "$promote_sha" ]]; then
        promote_sha="$(half_done_release)" ||
            die "nothing to promote: no untagged release on ${TARGET_BRANCH}, and the newest tag has its GitHub Release"
    fi
    bash scripts/promote-release.sh "$promote_sha"
    ;;
update-pr)
    bash scripts/update-release-pr.sh "$bump"
    ;;
push)
    # 1. A release merge on the pushed SHA: promote that exact commit. Never
    # also create the next release PR in the same run.
    if release_version_of_commit "$pushed_sha" >/dev/null; then
        bash scripts/promote-release.sh "$pushed_sha"
        exit 0
    fi

    # 2. A canceled earlier run can strand an already-merged release. Promote
    # the oldest one; the next push rebuilds the release PR.
    stranded_sha="$(oldest_pending_release)"
    if [[ -n "$stranded_sha" ]]; then
        bash scripts/promote-release.sh "$stranded_sha"
        exit 0
    fi

    # 3. A run canceled between the tag push and the GitHub Release leaves
    # the newest tag without its release. promote-release.sh is idempotent:
    # it keeps the tag and creates the missing release.
    if half_done_sha="$(half_done_release)"; then
        bash scripts/promote-release.sh "$half_done_sha"
        exit 0
    fi

    # 4. A normal merge: rebuild the rolling release PR.
    bash scripts/update-release-pr.sh "$bump"
    ;;
esac
