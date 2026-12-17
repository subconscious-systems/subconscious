#!/usr/bin/env bash
# ── Subconscious API Gateway — GitHub Copilot in VS Code setup ────────────────
# Point GitHub Copilot Chat in VS Code at your gateway and install the prompt
# hook that chains Copilot turns into one conversation.
#
# Quick start:
#   ./install.sh                        # reads GATEWAY_URL + API_KEY from ../.env
#   ./install.sh --gateway-url https://your-gateway.example --api-key sk-gw-...
#   ./install.sh status                 # show current config + hooks
#   ./install.sh uninstall              # remove provider + hooks
#
# `install` is the default subcommand. It does two things:
#   1. Writes a Custom Endpoint provider into VS Code's chatLanguageModels.json
#   2. Installs a VS Code UserPromptSubmit hook (~/.copilot/hooks/)
#
# The API key for the model provider is NOT passed on the command line — VS Code
# requires it to be entered through its UI (the script writes a stable
# ${input:chat.lm.secret.*} reference, and you paste the key once via Manage
# Language Models). The API key for the hooks is read from .env or --api-key
# and stored in ~/.copilot/subconscious-hooks.env (mode 600).
#
# Assumes VS Code is installed globally (Code or Code - Insiders). Restart
# VS Code after install so it reloads chatLanguageModels.json and hooks.
#
# ── What this does under the hood ────────────────────────────────────────────
# Writes a Custom Endpoint provider entry into chatLanguageModels.json:
#
#   [
#     {
#       "name": "Subconscious Gateway",
#       "vendor": "customendpoint",
#       "apiKey": "${input:chat.lm.secret.subconscious-gateway}",
#       "apiType": "messages",
#       "models": [
#         {
#           "id": "subconscious/deepseek-v4.1-flash-1214-marathon",
#           "name": "Subconscious DeepSeek V4.1 Flash 1214 Marathon",
#           "url": "https://your-gateway.example/v1/messages",
#           "toolCalling": true,
#           "vision": false,
#           "maxInputTokens": 5000000,
#           "maxOutputTokens": 65536,
#           "thinking": true,
#           "streaming": true,
#           "requestHeaders": { "x-subconscious-client": "copilot" }
#         }
#       ]
#     }
#   ]
#
# And installs a VS Code agent hook (~/.copilot/hooks/) that POSTs to
# /v1/agent-hooks:
#   UserPromptSubmit -> conversation_ensure
# The gateway fingerprints prompts and chains turns. It does not track
# compactions or subagents, so they need no hooks. The
# x-subconscious-client: copilot header (hook script + model requestHeaders)
# classifies the traffic.
#
# Older versions also registered a PreCompact hook and kept pending-compaction
# markers in ~/.copilot/subconscious-compact-pending. install rewrites the
# hooks file without PreCompact and deletes that directory.
# hooks: https://code.visualstudio.com/docs/copilot/customization/hooks
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../lib.sh"
HOOK_SRC="${SCRIPT_DIR}/hook.sh"
HOOKS_TEMPLATE="${SCRIPT_DIR}/hooks.json"

# Default to `install` so `./install.sh --gateway-url URL` works without an
# explicit `install` subcommand. `status` / `uninstall` still work.
COMMAND="install"
GATEWAY_URL="${GATEWAY_URL:-}"
API_KEY="${COPILOT_API_KEY:-${API_KEY:-}}"
MAX_INPUT_TOKENS="${COPILOT_MAX_INPUT_TOKENS:-}"
MAX_OUTPUT_TOKENS="${COPILOT_MAX_OUTPUT_TOKENS:-}"
VSCODE_APP="${VSCODE_APP:-}"  # auto-detected: Code | Code - Insiders | VSCodium

# VS Code's customendpoint provider requires the apiKey to be a
# ${input:chat.lm.secret.<id>} reference into its OS secret store — a plaintext
# key is silently dropped (microsoft/vscode#322299). The secret itself must be
# entered through VS Code's UI ("Add Models" → "Custom Endpoint"). The script
# writes a stable secret id so you only enter the key once.
SECRET_ID="chat.lm.secret.subconscious-gateway"

# Hooks are installed user-wide under ~/.copilot (VS Code user hooks dir).
COPILOT_DIR="${HOME}/.copilot"
HOOKS_DIR="${COPILOT_DIR}/hooks"
HOOK_DST="${HOOKS_DIR}/subconscious-hook.sh"
HOOKS_JSON="${HOOKS_DIR}/subconscious-hooks.json"
ENV_FILE="${COPILOT_DIR}/subconscious-hooks.env"
# Pending-compaction markers written by the PreCompact hook of older versions.
LEGACY_PENDING_DIR="${COPILOT_DIR}/subconscious-compact-pending"

usage() {
  cat <<'EOF'
Usage:
  subc copilot install [--gateway-url URL] [--api-key KEY]
  subc copilot uninstall
  subc copilot status

`install` is the default subcommand. It writes a "Subconscious Gateway"
Custom Endpoint provider into VS Code's user-wide chatLanguageModels.json
AND installs a VS Code UserPromptSubmit hook that chains Copilot turns into
one conversation. It also removes the PreCompact hook and the pending-compaction
markers that older versions installed.

The API key for the model provider is NOT passed on the command line — VS Code
requires it to be entered through its UI (the script writes a stable
${input:chat.lm.secret.*} reference into chatLanguageModels.json, and you
paste the key once via Manage Language Models).

The API key for the hooks is read from the profile env or --api-key and
stored in ~/.copilot/subconscious-hooks.env (mode 600).

Reads GATEWAY_URL, API_KEY, the model catalog, and the COPILOT_* settings
from the env subc passes. Restart VS Code after install.

Options:
  --gateway-url URL         Gateway origin (default: $GATEWAY_URL)
  --api-key KEY             Gateway API key for hooks (default: $API_KEY)
  --max-input-tokens N      Model context window input tokens (default: COPILOT_MAX_INPUT_TOKENS)
  --max-output-tokens N     Model max output tokens (default: COPILOT_MAX_OUTPUT_TOKENS)
  --vscode-app APP          Code, Code - Insiders, or VSCodium (auto-detected)

Requires: jq, curl. Restart VS Code after install, then enter your model API
key once via Manage Language Models.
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
    --max-input-tokens)
      MAX_INPUT_TOKENS="${2:-}"
      shift 2
      ;;
    --max-output-tokens)
      MAX_OUTPUT_TOKENS="${2:-}"
      shift 2
      ;;
    --vscode-app)
      VSCODE_APP="${2:-}"
      shift 2
      ;;
    -h|--help)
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

PROVIDER_NAME="Subconscious Gateway"
MARKER='Subconscious Gateway'

require_cmds() {
  local missing=0
  for c in jq curl; do
    if ! command -v "$c" >/dev/null 2>&1; then
      echo "missing required command: $c" >&2
      missing=1
    fi
  done
  if [[ "$missing" -ne 0 ]]; then
    exit 1
  fi
}

# Resolve the VS Code User directory across platforms.
# macOS:   ~/Library/Application Support/Code/User
# Linux:   ~/.config/Code/User
# Windows: %APPDATA%\Code\User (Git Bash: ~/AppData/Roaming/Code/User)
detect_vscode_dir() {
  local app="${VSCODE_APP:-}"
  if [[ -z "$app" ]]; then
    if [[ -d "${HOME}/Library/Application Support/Code/User" ]]; then
      app="Code"
    elif [[ -d "${HOME}/Library/Application Support/Code - Insiders/User" ]]; then
      app="Code - Insiders"
    elif [[ -d "${HOME}/.config/Code/User" ]]; then
      app="Code"
    elif [[ -d "${HOME}/.config/Code - Insiders/User" ]]; then
      app="Code - Insiders"
    elif [[ -d "${HOME}/.config/VSCodium/User" ]]; then
      app="VSCodium"
    elif [[ -d "${HOME}/AppData/Roaming/Code/User" ]]; then
      app="Code"
    else
      echo "could not find a VS Code User directory; pass --vscode-app explicitly" >&2
      exit 1
    fi
  fi

  local user_dir=""
  case "$(uname -s)" in
    Darwin)
      user_dir="${HOME}/Library/Application Support/${app}/User"
      ;;
    Linux)
      user_dir="${HOME}/.config/${app}/User"
      ;;
    MINGW*|MSYS*|CYGWIN*)
      user_dir="${HOME}/AppData/Roaming/${app}/User"
      ;;
    *)
      echo "unsupported platform: $(uname -s)" >&2
      exit 1
      ;;
  esac

  if [[ ! -d "$user_dir" ]]; then
    echo "VS Code User directory not found: $user_dir" >&2
    echo "pass --vscode-app with the correct app name" >&2
    exit 1
  fi
  echo "$user_dir"
}

# The ${input:...} prefix VS Code uses to reference secrets in chatLanguageModels.json.
INPUT_PREFIX='${input:'

# Strip any prior Subconscious provider entry, preserving other providers.
strip_subconscious() {
  local file="$1"
  if [[ ! -f "$file" ]]; then
    echo "[]"
    return
  fi
  jq --arg name "$PROVIDER_NAME" '
    if type != "array" then error("model configuration must be an array")
    elif any(.[]; type != "object") then error("model providers must be objects")
    else map(select(.name != $name)) end
  ' "$file"
}

write_config() {
  local user_dir="$1"
  local models_json="${user_dir}/chatLanguageModels.json"
  local base_url="${GATEWAY_URL%/}"
  local messages_url
  case "$base_url" in
    */v1/messages) messages_url="$base_url" ;;
    */v1/chat/completions) messages_url="${base_url%/chat/completions}/messages" ;;
    */v1/responses) messages_url="${base_url%/responses}/messages" ;;
    */v1) messages_url="${base_url}/messages" ;;
    *) messages_url="${base_url}/v1/messages" ;;
  esac

  mkdir -p "$user_dir"
  local existing
  if ! existing="$(strip_subconscious "$models_json")"; then
    echo "Cannot read $models_json; leaving it unchanged" >&2
    return 1
  fi

  local provider_models='[]' model_id vision
  while IFS= read -r model_id; do
    vision=false
    if subc_model_supports_vision "$model_id"; then vision=true; fi
    provider_models=$(jq -cn \
      --argjson models "$provider_models" \
      --arg modelId "$model_id" \
      --arg modelName "Subconscious ${model_id}" \
      --arg url "$messages_url" \
      --argjson vision "$vision" \
      --argjson maxIn "$MAX_INPUT_TOKENS" \
      --argjson maxOut "$MAX_OUTPUT_TOKENS" \
      '$models + [{
        id: $modelId,
        name: $modelName,
        url: $url,
        toolCalling: true,
        vision: $vision,
        maxInputTokens: $maxIn,
        maxOutputTokens: $maxOut,
        thinking: true,
        streaming: true,
        requestHeaders: { "x-subconscious-client": "copilot" }
      }]') || return 1
  done <<< "$SUBC_MODEL_IDS"

  local new_provider
  new_provider=$(jq -n \
    --arg name "$PROVIDER_NAME" \
    --arg apiKeyRef "${INPUT_PREFIX}${SECRET_ID}}" \
    --argjson models "$provider_models" \
    '{
      name: $name,
      vendor: "customendpoint",
      apiKey: $apiKeyRef,
      apiType: "messages",
      models: $models
    }') || return 1

  local merged
  merged=$(echo "$existing" | jq --argjson p "$new_provider" '. + [$p]') || return 1

  local tmp
  tmp="$(mktemp "${models_json}.XXXXXX")" || return 1
  if ! printf '%s\n' "$merged" >"$tmp" || ! mv "$tmp" "$models_json"; then
    rm -f "$tmp"
    return 1
  fi
  echo "$models_json"
}

uninstall_config() {
  local user_dir="$1"
  local models_json="${user_dir}/chatLanguageModels.json"
  if [[ -f "$models_json" ]]; then
    local existing
    if ! existing="$(strip_subconscious "$models_json")"; then
      echo "Cannot read $models_json; leaving it unchanged" >&2
      return 1
    fi
    if jq -e --arg name "$PROVIDER_NAME" 'any(.[]; .name == $name)' "$models_json" >/dev/null; then
      local tmp
      tmp="$(mktemp "${models_json}.XXXXXX")"
      if ! printf '%s\n' "$existing" >"$tmp" || ! mv "$tmp" "$models_json"; then
        rm -f "$tmp"
        return 1
      fi
      echo "Removed Subconscious provider from $models_json"
    else
      echo "No Subconscious provider found in $models_json"
    fi
  else
    echo "No chatLanguageModels.json at $models_json"
  fi
}

# ── Hooks installation ────────────────────────────────────────────────────────

write_hooks_env() {
  umask 077
  {
    echo '# Generated by subc — do not commit secrets.'
    subc_env_line SUBCONSCIOUS_GATEWAY_URL "$GATEWAY_URL"
    subc_env_line SUBCONSCIOUS_API_KEY "$API_KEY"
  } >"$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

install_hook_script() {
  mkdir -p "$HOOKS_DIR"
  cp "$HOOK_SRC" "$HOOK_DST"
  chmod +x "$HOOK_DST"
}

write_hooks_json() {
  local hook_command
  hook_command="$(jq -rn --arg path "$HOOK_DST" '$path | @sh')"
  jq --arg command "$hook_command" '.hooks[][].command = $command' \
    "$HOOKS_TEMPLATE" >"$HOOKS_JSON"
}

remove_legacy_compaction() {
  rm -rf "$LEGACY_PENDING_DIR"
}

uninstall_hooks() {
  rm -f "$HOOK_DST" "$HOOKS_JSON" "$ENV_FILE"
  remove_legacy_compaction
}

hooks_status() {
  echo "hooks dir: $HOOKS_DIR"
  if [[ -x "$HOOK_DST" ]]; then
    echo "hook script: $HOOK_DST (executable)"
  else
    echo "hook script: missing"
  fi
  if [[ -f "$HOOKS_JSON" ]]; then
    echo "hooks json: $HOOKS_JSON (present)"
  else
    echo "hooks json: missing"
  fi
  if [[ -f "$ENV_FILE" ]]; then
    echo "hooks env: $ENV_FILE (present)"
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    echo "gateway: ${SUBCONSCIOUS_GATEWAY_URL:-unset}"
    if [[ -n "${SUBCONSCIOUS_API_KEY:-}" ]]; then
      echo "hooks api key: set (${#SUBCONSCIOUS_API_KEY} chars)"
    else
      echo "hooks api key: unset"
    fi
  else
    echo "hooks env: missing"
  fi
}

status() {
  local user_dir="$1"
  echo "scope: user"
  echo "vscode user dir: $user_dir"
  local models_json="${user_dir}/chatLanguageModels.json"
  echo "config: $models_json"
  if [[ -f "$models_json" ]] && grep -qi "$MARKER" "$models_json" 2>/dev/null; then
    echo "model provider: installed"
    echo "models: $(jq -r --arg name "$PROVIDER_NAME" '.[] | select(.name == $name) | [.models[].id] | join(", ")' "$models_json" 2>/dev/null || echo 'unknown')"
    echo "url: $(jq -r --arg name "$PROVIDER_NAME" '.[] | select(.name == $name) | .models[0].url' "$models_json" 2>/dev/null || echo 'unknown')"
  else
    echo "model provider: not installed"
  fi
  echo ""
  hooks_status
}

case "$COMMAND" in
  install)
    require_cmds
    if [[ -z "$GATEWAY_URL" ]]; then
      echo "--gateway-url is required for install (or set GATEWAY_URL in .env)" >&2
      exit 1
    fi
    if [[ -z "$API_KEY" ]]; then
      echo "--api-key is required for hooks (or set API_KEY in .env)" >&2
      exit 1
    fi
    USER_DIR="$(detect_vscode_dir)"
    WRITTEN="$(write_config "$USER_DIR")"
    echo "Installed Subconscious Copilot provider into $WRITTEN"
    echo "Gateway base URL: ${GATEWAY_URL%/}/v1"
    install_hook_script
    write_hooks_env
    write_hooks_json
    remove_legacy_compaction
    echo "Installed Subconscious Copilot prompt hook into $COPILOT_DIR"
    echo ""
    echo "IMPORTANT: VS Code requires the model API key to be stored in its"
    echo "secret store — a plaintext key in the JSON is silently dropped."
    echo "Enter the key once through the VS Code UI:"
    echo ""
    echo "  1. Restart VS Code (fully quit, not just reload)."
    echo "  2. Open Chat → model picker (gear) → Manage Language Models."
    echo "  3. Find 'Subconscious Gateway' → click the key icon to set the API key."
    echo "  4. Paste your gateway API key (sk-gw-...)."
    echo ""
    echo "The hook uses a separate API key from ~/.copilot/subconscious-hooks.env."
    echo "Both keys can be the same gateway API key."
    echo ""
    echo "After restart, choose a Subconscious model from the model picker."
    ;;
  uninstall)
    require_cmds
    USER_DIR="$(detect_vscode_dir)"
    uninstall_config "$USER_DIR"
    uninstall_hooks
    echo "Removed Subconscious Copilot hooks from $COPILOT_DIR"
    echo "Restart VS Code for the change to take effect."
    ;;
  status)
    require_cmds
    USER_DIR="$(detect_vscode_dir)"
    status "$USER_DIR"
    ;;
esac
