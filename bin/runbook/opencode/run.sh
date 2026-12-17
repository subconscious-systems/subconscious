#!/usr/bin/env bash
# Start OpenCode on a private server so this launch's config always applies.
#
# OpenCode 2.x serves a long-lived background service whose model registry is
# fixed at its own config (files plus the env it started with). The provider,
# model, and image modalities subc passes per launch in
# OPENCODE_CONFIG_CONTENT reach a private server (its own process, its own
# env) and never a shared one: through a running service a launch can land on
# a stale model or even a non-Subconscious one, and image inputs are rejected
# as "this model does not support image input". So subc passes --standalone
# to every OpenCode that defines it; sessions still land in the shared
# on-disk store.
#
# OpenCode 1.x has no --standalone at all: it has no shared service to stay
# off of, and a flag its argv parse does not define makes it print its own
# help and exit 1 before any TUI draws. So the flag is gated on the installed
# binary (standalone_supported below): pass it when the binary's own help
# lists it, launch bare otherwise.
#
# The flag's place depends on the command: `opencode run --standalone ...`
# for the run subcommand, `opencode --standalone ...` for the TUI. opencode's
# root parse rejects `--standalone` in front of a subcommand word, so the
# position is decided here, and diagnostic subcommands that take no
# `--standalone` at all are passed through untouched. A launch that already
# names --standalone or --server is passed through too: --server points at an
# existing server on purpose and keeps its config.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/../lib.sh"

# Subcommands from opencode --help that are not the TUI and take no useful
# --standalone of their own at the root position.
SUBCOMMANDS=(
  acp api auth debug mcp mini models plugin serve server session service
  stats uninstall update upgrade web
)

standalone_requested() {
  local word
  for word in "$@"; do
    [[ "$word" == "--standalone" || "$word" == "--server" ]] && return 0
    # --server=URL keeps the whole word one argument.
    [[ "$word" == --server=* ]] && return 0
  done
  return 1
}

is_subcommand() {
  local word
  for word in "${SUBCOMMANDS[@]}"; do
    [[ "$1" == "$word" ]] && return 0
  done
  return 1
}

# A cheap identity for the binary a launch will exec: its resolved path is
# the cache key, and inode, mtime, ctime and size detect a replaced or
# updated binary without starting it. Empty when the metadata tool cannot
# read the file, in which case the launch probes the binary instead.
binary_identity() {
  local target="$1" real
  if [[ -x "$target" ]] && command -v readlink >/dev/null 2>&1; then
    real="$(readlink -f "$target" 2>/dev/null || true)"
    [[ -n "$real" ]] && target="$real"
  fi
  # GNU stat: %.9Y/%.9Z are sub-second mtime/ctime, so a same-size in-place
  # rewrite within one second still changes the identity.
  if stat -L -c '%i:%.9Y:%.9Z:%s' "$target" 2>/dev/null; then
    return 0
  fi
  # BSD/macOS stat reports timestamps in whole seconds only, so ask node
  # (which subc itself runs on) for nanosecond mtime/ctime instead.
  if command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("node:fs");const s=fs.statSync(process.argv[1],{bigint:true});process.stdout.write(`${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}\n`)' "$target" 2>/dev/null && return 0
  fi
  # Without a sub-second metadata tool, identify the binary by content rather
  # than a cache key that can collide after an in-place rewrite.
  local digest=
  if command -v sha256sum >/dev/null 2>&1; then
    digest="$(sha256sum "$target" 2>/dev/null || true)"
  elif command -v shasum >/dev/null 2>&1; then
    digest="$(shasum -a 256 "$target" 2>/dev/null || true)"
  fi
  digest="${digest%% *}"
  [[ -n "$digest" ]] && printf 'sha256:%s\n' "$digest"
  return 0
}

# One cache file per resolved binary path, under the user's cache dir.
capability_cache_file() {
  local resolved="$1" dir key
  dir="${XDG_CACHE_HOME:-${HOME:-}/.cache}/subc"
  key="$(printf '%s' "$resolved" | cksum | { read -r key _; printf '%s' "$key"; })" || return 1
  [[ -n "$key" ]] || return 1
  printf '%s/opencode-standalone-%s' "$dir" "$key"
}

# Whether the opencode this launch will exec defines --standalone, asked
# of the binary itself: 2.x answers --help by listing the flag. Help that
# ran and lists no flag means OpenCode 1.x, which has no shared service to
# stay off of, so the launch stays bare. The answer is cached per binary
# identity so a warm launch does not start opencode twice; a changed
# binary gets a fresh probe. A probe that could not ask the binary at all
# is kept apart from both and never cached: the launch still stays bare -
# a flag the binary's parse may not define is the reported 1.x failure -
# but not silently, because a bare launch on a usable 2.x binary would
# land on its shared service, the exact launch this script exists to
# prevent; the degraded launch says so on stderr. stdin comes from
# /dev/null so a probe never drains a piped headless prompt, and the help
# text is captured whole rather than piped into an early-exiting reader
# because this script runs with pipefail.
standalone_supported() {
  local resolved identity cache_file= cached_identity= cached_decision=
  local help status=0 decision=bare tmp
  resolved="$(command -v opencode 2>/dev/null || true)"
  [[ -n "$resolved" ]] || resolved="opencode"
  identity="$(binary_identity "$resolved")"
  if [[ -n "$identity" ]]; then
    cache_file="$(capability_cache_file "$resolved" || true)"
    if [[ -n "$cache_file" && -f "$cache_file" ]]; then
      { IFS= read -r cached_identity; IFS= read -r cached_decision; } < "$cache_file" || true
      if [[ "$cached_identity" == "$identity" ]]; then
        [[ "$cached_decision" == "standalone" ]] && return 0
        [[ "$cached_decision" == "bare" ]] && return 1
      fi
    fi
  fi

  help="$(opencode --help </dev/null 2>&1)" || status=$?
  if [[ $status -ne 0 ]]; then
    echo "subc: could not ask opencode about --standalone (its --help failed); launching without it" >&2
    return 1
  fi
  if [[ "$help" == *--standalone* ]]; then
    decision=standalone
  fi

  if [[ -n "$identity" && -n "$cache_file" ]]; then
    if mkdir -p "$(dirname "$cache_file")" 2>/dev/null; then
      tmp="${cache_file}.tmp.$$"
      if printf '%s\n%s\n' "$identity" "$decision" > "$tmp" 2>/dev/null &&
        mv -f "$tmp" "$cache_file" 2>/dev/null; then
        :
      else
        rm -f "$tmp" 2>/dev/null || true
      fi
    fi
  fi

  [[ "$decision" == "standalone" ]]
}

argv=("$@")
first="${argv[1]:-}"

if ! standalone_requested "${argv[@]:1}"; then
  if [[ "$first" == "run" ]]; then
    if standalone_supported; then
      argv=("opencode" "run" "--standalone" "${argv[@]:2}")
    fi
  elif ! is_subcommand "$first"; then
    # The TUI: no subcommand word, so the flag belongs to the root command.
    if standalone_supported; then
      argv=("opencode" "--standalone" "${argv[@]:1}")
    fi
  fi
fi

subc_exec -- "${argv[@]}"
