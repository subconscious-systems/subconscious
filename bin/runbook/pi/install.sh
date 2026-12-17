#!/usr/bin/env bash
# ── Subconscious API Gateway — Pi setup ───────────────────────────────────────
# Point the Pi CLI at your gateway. Writes a model config with session headers
# so the gateway can group Pi requests into Conversations.
#
# Quick start:
#   ./install.sh --gateway-url https://your-gateway.example --api-key sk-gw-...
#   ./install.sh status                 # show current config
#   ./install.sh uninstall              # revert to default model config
#
# Writes ~/.pi/agent/models.json (user config). Restart Pi after install.
#
# ── What this does under the hood ────────────────────────────────────────────
# Equivalent manual setup (writes ~/.pi/agent/models.json):
#
#   {
#     "providers": {
#       "subconscious": {
#         "baseUrl": "https://your-gateway.example/v1",
#         "api": "openai-completions",
#         "apiKey": "sk-gw-...",
#         "headers": { "x-subconscious-client": "pi" },
#         "models": [{
#           "id": "subconscious/deepseek-v4.1-flash-1214-marathon",
#           "contextWindow": 5000000,
#           "maxTokens": 65536,
#           "compat": {
#             "sendSessionAffinityHeaders": true,
#             "sessionAffinityFormat": "openai-nosession"
#           }
#         }]
#       }
#     }
#   }
#
# The compat flags make Pi send x-session-affinity headers (openai-nosession)
# so the gateway groups requests into Conversations.
#
# Also installs ~/.pi/agent/extensions/subconscious-image-window, which keeps
# each request at the newest screenshots under a byte budget before upload.
# Older versions also installed a compaction reporting extension and
# ~/.pi/agent/subconscious.env; install and uninstall remove both.
# Docs: https://pi.dev/docs/latest/extensions
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../lib.sh"
IMAGE_WINDOW_SRC="${SCRIPT_DIR}/../image-window"

COMMAND="install"
GATEWAY_URL="${GATEWAY_URL:-}"
API_KEY="${PI_API_KEY:-${API_KEY:-}}"
CONTEXT_WINDOW="${PI_CONTEXT_WINDOW:-5000000}"
MAX_TOKENS="${PI_MAX_TOKENS:-65536}"
CONTEXT_WINDOW_FLAG=""
MAX_TOKENS_FLAG=""

usage() {
  cat <<'EOF'
Usage:
  subc pi install [--gateway-url URL] [--api-key KEY] [--context-window N]
             [--max-tokens N]
  subc pi uninstall
  subc pi status

Merges a Subconscious provider into ~/.pi/agent/models.json without replacing
other providers. Launch Pi with subc pi after install.

Requires: jq. Restart Pi after install (or /reload for the extensions).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    install|uninstall|status)
      COMMAND="$1"
      shift
      ;;
    --gateway-url)
      GATEWAY_URL="${2:-}"
      shift 2
      ;;
    --api-key)
      API_KEY="${2:-}"
      shift 2
      ;;
    --context-window)
      CONTEXT_WINDOW="${2:-}"
      CONTEXT_WINDOW_FLAG=1
      shift 2
      ;;
    --max-tokens)
      MAX_TOKENS="${2:-}"
      MAX_TOKENS_FLAG=1
      shift 2
      ;;
    -h|--help|help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

PI_DIR="${PI_CODING_AGENT_DIR:-${HOME}/.pi/agent}"
MODELS_JSON="${PI_DIR}/models.json"
EXTENSIONS_DIR="${PI_DIR}/extensions"
# Keeps requests at the newest 30 images so a long session's upload stops growing.
IMAGE_WINDOW_DST="${EXTENSIONS_DIR}/subconscious-image-window"
# Written by older versions for compaction reporting; removed on every run.
LEGACY_FILES=(
  "${EXTENSIONS_DIR}/subconscious-compaction.ts"
  "${PI_DIR}/subconscious.env"
)
MARKER='x-subconscious-client'

require_cmds() {
  local missing=0
  for c in jq; do
    if ! command -v "$c" >/dev/null 2>&1; then
      echo "missing required command: $c" >&2
      missing=1
    fi
  done
  if [[ "$missing" -ne 0 ]]; then
    exit 1
  fi
}

build_models_json() {
  local metadata_json ids_json vision_json
  metadata_json="$(printf '%s' "${SUBC_MODEL_METADATA:-[]}" | jq -c 'if type == "array" then . else [] end' 2>/dev/null)" || metadata_json='[]'
  ids_json="$(printf '%s\n' "${SUBC_MODEL_IDS:-}" | jq -R -s 'split("\n") | map(select(length > 0))')" || return 1
  vision_json="$(printf '%s\n' "${SUBC_VISION_MODELS:-}" | jq -R -s 'split("\n") | map(select(length > 0))')" || return 1
  local context_override=false max_tokens_override=false
  if [[ -n "$CONTEXT_WINDOW_FLAG" || ( -n "${PI_CONTEXT_WINDOW:-}" && "${PI_CONTEXT_WINDOW}" != "5000000" ) ]]; then
    context_override=true
  fi
  if [[ -n "$MAX_TOKENS_FLAG" || ( -n "${PI_MAX_TOKENS:-}" && "${PI_MAX_TOKENS}" != "65536" ) ]]; then
    max_tokens_override=true
  fi
  jq -nc \
    --argjson metadata "$metadata_json" \
    --argjson ids "$ids_json" \
    --argjson vision "$vision_json" \
    --argjson fallbackContext "$CONTEXT_WINDOW" \
    --argjson fallbackMaxTokens "$MAX_TOKENS" \
    --argjson contextOverride "$context_override" \
    --argjson maxTokensOverride "$max_tokens_override" \
    '
    ($metadata
      | map(select(type == "object" and (.id | type) == "string"))
      | map({key: .id, value: .})
      | from_entries) as $byId
    | [ $ids[] as $id
        | ($byId[$id] // {}) as $e
        | ($e.limits? // {}) as $limits
        | ($e.modalities? // {}) as $modalities
        | ($e.capabilities? // {}) as $capabilities
        | ($capabilities.reasoning? // {}) as $reasoningInfo
        | (if $contextOverride then $fallbackContext
           elif ($limits.context_length | type) == "number" and $limits.context_length > 0 then $limits.context_length
           else $fallbackContext end) as $context
        | (if $maxTokensOverride then $fallbackMaxTokens
           elif ($limits.max_output_tokens | type) == "number" and $limits.max_output_tokens > 0 then $limits.max_output_tokens
           else $fallbackMaxTokens end) as $maxTokens
        | (($modalities.input? // []) | if type == "array" then map(select(. == "text" or . == "image")) else [] end) as $metaInput
        | (if ($metaInput | length) > 0 then $metaInput
           elif ($vision | index($id)) != null then ["text", "image"]
           else null end) as $input
        | ($reasoningInfo.supported? == true or $e.reasoning? == true) as $reasoning
        | ($e.cost? // null) as $cost
        | (if ($cost | type) == "object"
              and ($cost.input | type) == "number"
              and ($cost.output | type) == "number"
              and ($cost.cache_read | type) == "number"
           then {input: $cost.input, output: $cost.output, cacheRead: $cost.cache_read, cacheWrite: 0}
           else null end) as $piCost
        | ({id: $id, contextWindow: $context, maxTokens: $maxTokens,
            compat: {sendSessionAffinityHeaders: true, sessionAffinityFormat: "openai-nosession"}}
           + (if $reasoning then {reasoning: true} else {} end)
           + (if $piCost != null then {cost: $piCost} else {} end)
           + (if $input != null then {input: $input} else {} end))
      ]
    '
}

write_config() {
  mkdir -p "$PI_DIR"
  local base_url="${GATEWAY_URL%/}/v1"
  # Built with jq --arg, not a heredoc: the key and the URL are user-supplied and
  # a quote or backslash in either produced a models.json jq then rejected, or
  # one it accepted with an extra field. build_models_json also turns the
  # catalog metadata into Pi's per-model cost, limits, reasoning and input.
  local models_json
  models_json="$(build_models_json)" || return 1
  local provider
  provider=$(jq -n \
    --arg baseUrl "$base_url" \
    --arg apiKey "$API_KEY" \
    --argjson models "$models_json" \
    '{
      baseUrl: $baseUrl,
      api: "openai-completions",
      apiKey: $apiKey,
      headers: { "x-subconscious-client": "pi" },
      models: $models
    }') || return 1
  if [[ -f "$MODELS_JSON" ]]; then
    local tmp
    tmp="$(mktemp)"
    jq --argjson provider "$provider" '
      .providers = (.providers // {})
      | .providers.subconscious = $provider
    ' "$MODELS_JSON" >"$tmp"
    mv "$tmp" "$MODELS_JSON"
  else
    jq -n --argjson provider "$provider" '{providers: {subconscious: $provider}}' >"$MODELS_JSON"
  fi
  chmod 600 "$MODELS_JSON"
}

remove_legacy_files() {
  rm -f "${LEGACY_FILES[@]}"
}

write_extension() {
  mkdir -p "$EXTENSIONS_DIR"
  rm -rf "$IMAGE_WINDOW_DST"
  cp -R "$IMAGE_WINDOW_SRC" "$IMAGE_WINDOW_DST"
}

uninstall_config() {
  if [[ -f "$MODELS_JSON" ]]; then
    local tmp
    tmp="$(mktemp)"
    jq 'del(.providers.subconscious)' "$MODELS_JSON" >"$tmp"
    mv "$tmp" "$MODELS_JSON"
    echo "Removed Subconscious provider from $MODELS_JSON"
  else
    echo "No Pi models.json at $MODELS_JSON"
  fi
  remove_legacy_files
  rm -rf "$IMAGE_WINDOW_DST"
}

status() {
  echo "scope: user"
  echo "pi dir: $PI_DIR"
  echo "config: $MODELS_JSON"
  if [[ -f "$MODELS_JSON" ]] && grep -q "$MARKER" "$MODELS_JSON" 2>/dev/null; then
    echo "status: installed"
    echo "models: $(jq -r '[.providers.subconscious.models[].id] | join(", ")' "$MODELS_JSON" 2>/dev/null || echo 'unknown')"
    echo "contextWindow: $(jq -r '.providers.subconscious.models[0].contextWindow // "unset"' "$MODELS_JSON" 2>/dev/null || echo 'unknown')"
  else
    echo "status: not installed"
  fi
  if [[ -d "$IMAGE_WINDOW_DST" ]]; then
    echo "image window extension: $IMAGE_WINDOW_DST (installed)"
  else
    echo "image window extension: not installed"
  fi
  local file
  for file in "${LEGACY_FILES[@]}"; do
    if [[ -e "$file" ]]; then
      echo "old file: $file (removed by subc pi install or uninstall)"
    fi
  done
}

case "$COMMAND" in
  install)
    require_cmds
    if [[ -z "$GATEWAY_URL" || -z "$API_KEY" ]]; then
      echo "--gateway-url and --api-key are required for install" >&2
      exit 1
    fi
    write_config
    write_extension
    remove_legacy_files
    echo "Merged Subconscious Pi provider into $MODELS_JSON"
    echo "Installed image window extension at $IMAGE_WINDOW_DST"
    echo "Restart any running Pi sessions (or /reload for the extensions)."
    ;;
  uninstall)
    uninstall_config
    ;;
  status)
    status
    ;;
esac
