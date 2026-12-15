#!/usr/bin/env bash
# Write the temporary Codex model catalog, remove the hooks that older subc
# versions installed, then start the codex argv subc built. Nothing is written
# to ~/.codex/config.toml.
#
# This needs a gateway that round-trips Codex's namespaced tools. Codex sends
# them as `type: "namespace"` and resolves an incoming call by namespace plus
# name, so a gateway that flattens the namespace for the model must restore it
# on the way back, or every call fails with "unsupported call: spawn_agent".

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../lib.sh"

# Codex snapshots every exported variable of its environment into
# ~/.codex/shell_snapshots/*.sh, mode 644, and a killed session leaves the
# file behind (openai/codex#30971). subc already keeps the gateway key out of
# that file by data: the launch passes shell_environment_policy.exclude, and
# API_KEY, CODEX_API_KEY and SUBC_API_KEY never reach the process. A -c
# exclude list replaces every list the user configured, so the launcher
# unions their names — user-level config.toml, profile config files, and the
# project-scoped layers — into the override it passes. Codex
# applies that exclude list to snapshots only since 0.158.0
# (openai/codex#48099); on older versions the snapshot would still capture
# SUBCONSCIOUS_API_KEY, so the snapshot feature is turned off there instead:
# no snapshot, nothing to leak. A pre-release such as 0.158.0-rc.2 sorts
# before the release by semver and is cut from before the fix, so it counts
# as old too. A version that cannot be read at all is treated like an old
# one, so a wrapper hiding `codex --version` cannot silently re-enable
# snapshots.

# True when version $1 sorts strictly before $2 by semver, both x.y.z with an
# optional -prerelease suffix. A pre-release sorts before its own release;
# the gate never compares two pre-releases, so their mutual order is not
# needed here.
subc_version_lt() {
  local a="$1" b="$2" IFS='.'
  local a_core="${a%%-*}" b_core="${b%%-*}"
  set -- $a_core
  local a1=$((10#$1)) a2=$((10#$2)) a3=$((10#$3))
  set -- $b_core
  local n=$((a1 * 1000000 + a2 * 1000 + a3))
  local m=$((10#$1 * 1000000 + 10#$2 * 1000 + 10#$3))
  if [ "$n" -eq "$m" ]; then
    [ "$a_core" != "$a" ] && [ "$b_core" = "$b" ]
    return
  fi
  [ "$n" -lt "$m" ]
}

# The installed Codex version, pre-release suffix included, or empty when it
# cannot be read. The probe reads no stdin, so a headless caller's input is
# left for the agent.
subc_codex_version() {
  codex --version </dev/null 2>/dev/null |
    grep -oE '[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?' | head -n 1 || true
}

# The launcher read the user's own shell_environment_policy.exclude from
# config.toml and unioned it into the exclude override the argv carries,
# because Codex keeps one list and a -c list would replace theirs.
# SUBC_CODEX_SNAPSHOT_OFF is its signal that the policy exists but could
# not be read with certainty: the override is dropped here so the launch
# leaves their config alone, and snapshots are turned off below instead, so
# neither a hidden value of theirs nor the gateway key can be written. Only
# template words are touched; a passthrough argument never is.
if [[ "${SUBC_CODEX_SNAPSHOT_OFF:-}" == "1" ]]; then
  rewritten=()
  index=0
  dropped=0
  for word in "$@"; do
    if
      [[ $index -lt ${SUBC_TEMPLATE_WORDS:-0} ]] &&
      [[ "$word" == shell_environment_policy.exclude=* ]]
    then
      dropped=1
      # The value's own -c flag goes with it: a dangling flag would make
      # Codex read the next word as its value and reject the launch.
      count=${#rewritten[@]}
      if
        [[ $count -gt 0 ]] &&
        [[ "${rewritten[$((count - 1))]}" == -c ]]
      then
        unset "rewritten[$((count - 1))]"
      fi
    else
      rewritten+=("$word")
    fi
    index=$((index + 1))
  done
  set -- ${rewritten[@]+"${rewritten[@]}"}
  if [[ $dropped -eq 1 ]]; then
    SUBC_TEMPLATE_WORDS=$(( ${SUBC_TEMPLATE_WORDS:-0} - 2 ))
  fi
fi

version="$(subc_codex_version)"
# Fail closed: a version that cannot be read turns snapshots off too. A
# wrapper can hide or reformat `codex --version`, and trusting an unread
# version would let a pre-0.158 Codex write the key into its snapshots.
# The dropped override above means SUBC_CODEX_SNAPSHOT_OFF needs the same
# guard on every Codex version.
if
  [ -z "$version" ] ||
  subc_version_lt "$version" "0.158.0" ||
  [ "${SUBC_CODEX_SNAPSHOT_OFF:-}" = "1" ]
then
  # Insert right after the binary word, where the template's own -c words
  # go; both inserted words are template words too, so the rewrite window
  # grows with them and the {tempFile} substitution still reaches the
  # catalog flag.
  set -- "${1:?codex argv is empty}" -c features.shell_snapshot=false "${@:2}"
  SUBC_TEMPLATE_WORDS=$(( ${SUBC_TEMPLATE_WORDS:-0} + 2 ))
fi

# Internal snapshot-policy plumbing must not reach the Codex environment,
# which its shell snapshots would persist.
unset SUBC_CODEX_SNAPSHOT_OFF SUBC_CODEX_USER_EXCLUDES

write_model_catalog() {
  local catalog_file="$1" model_id vision_fields index=0 multi_agent_json="null"
  if [[ -n "$CODEX_MULTI_AGENT_VERSION" ]]; then
    multi_agent_json="\"${CODEX_MULTI_AGENT_VERSION}\""
  fi
  {
    printf '{\n  "models": [\n'
    # The requested model comes first; the rest fill Codex's /model picker.
    while IFS= read -r model_id; do
      # Codex assumes ["text", "image"] when the field is missing, so a
      # text-only model must say so or Codex sends it images anyway.
      vision_fields=', "input_modalities": ["text"]'
      if subc_model_supports_vision "$model_id"; then
        vision_fields=', "input_modalities": ["text", "image"]'
      fi
      if [[ "$index" -gt 0 ]]; then
        printf ',\n'
      fi
      cat <<EOF
    {
      "slug": "${model_id}",
      "display_name": "${model_id}",
      "description": "Subconscious API Gateway model ${model_id}",
      "context_window": ${CODEX_CONTEXT_WINDOW},
      "max_context_window": ${CODEX_MAX_CONTEXT_WINDOW},
      "auto_compact_token_limit": ${CODEX_AUTO_COMPACT_TOKEN_LIMIT},
      "effective_context_window_percent": 95,
      "supported_reasoning_levels": [
        { "effort": "none", "description": "No additional reasoning" },
        { "effort": "low", "description": "Fast responses with lighter reasoning" },
        { "effort": "medium", "description": "Balances speed and reasoning depth" },
        { "effort": "high", "description": "Greater reasoning depth for complex problems" },
        { "effort": "max", "description": "Maximum reasoning depth for the hardest problems" }
      ],
      "shell_type": "shell_command",
      "visibility": "list",
      "supported_in_api": true,
      "priority": 0,
      "service_tiers": [
        {
          "id": "priority",
          "name": "Priority",
          "description": "Route requests through the configured priority service tier"
        }
      ],
      "availability_nux": null,
      "upgrade": null,
      "base_instructions": "You are Codex, a coding agent.",
      "supports_reasoning_summaries": false,
      "support_verbosity": false,
      "default_verbosity": null,
      "apply_patch_tool_type": "freeform",
      "truncation_policy": { "mode": "tokens", "limit": 10000 },
      "supports_parallel_tool_calls": true,
      "multi_agent_version": ${multi_agent_json},
      "use_responses_lite": false,
      "experimental_supported_tools": []${vision_fields}
    }
EOF
      index=$((index + 1))
    done <<< "$SUBC_MODEL_IDS"
    printf '\n  ]\n}\n'
  } >"$catalog_file"
}

# Replace CATALOG_FILE only when its content changes. The temp file sits in
# the same directory, so the rename is atomic and a reader never sees half a
# catalog.
replace_model_catalog() {
  local catalog_file="$1" next
  next="$(mktemp "$(dirname "$catalog_file")/.catalog.XXXXXX")"
  chmod 600 "$next"
  write_model_catalog "$next"
  if cmp -s "$next" "$catalog_file"; then
    rm -f "$next"
  else
    mv -f "$next" "$catalog_file"
  fi
}

# A protocol launch is one a host such as T3 Code starts many times to probe
# Codex (`subc t3`). It sets SUBC_CODEX_PROTOCOL_LAUNCH=1 and
# SUBC_CODEX_CATALOG_FILE, and reuses one catalog file instead of a new temp
# file per probe. It skips the hook cleanup below: `subc t3 install` already
# removed what older versions left. Every other launch leaves both unset.
if [[ "${SUBC_CODEX_PROTOCOL_LAUNCH:-}" == "1" ]]; then
  CATALOG_FILE="${SUBC_CODEX_CATALOG_FILE:?protocol launches need SUBC_CODEX_CATALOG_FILE}"
  unset SUBC_CODEX_PROTOCOL_LAUNCH SUBC_CODEX_CATALOG_FILE
  replace_model_catalog "$CATALOG_FILE"
  subc_exec "{tempFile}" "$CATALOG_FILE" -- "$@"
fi

# Remove the compaction hooks older subc versions merged into hooks.json.
# This writes nothing when none are left.
# shellcheck source=legacy-hooks.sh
source "${SCRIPT_DIR}/legacy-hooks.sh"
if codex_has_legacy_hooks; then
  codex_remove_legacy_hooks quiet >&2 || true
fi

# Without a catalog Codex prints "model metadata not found", and a catalog
# cannot be passed with -c. Codex replaces this shell, so the file outlives it.
CATALOG_FILE="$(mktemp -t codex-model-catalog.XXXXXX.json)"
write_model_catalog "$CATALOG_FILE"

subc_exec "{tempFile}" "$CATALOG_FILE" -- "$@"
