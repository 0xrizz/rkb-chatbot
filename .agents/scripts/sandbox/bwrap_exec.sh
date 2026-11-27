#!/usr/bin/env bash
set -euo pipefail

BWRAP_BIN="${BWRAP_BIN:-/usr/bin/bwrap}"
if [[ ! -x "$BWRAP_BIN" ]]; then
  echo "BWRAP_NOT_FOUND: $BWRAP_BIN is missing or not executable" >&2
  exit 2
fi

RAW_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)"
WORKSPACE_ROOT="$(realpath -e "$RAW_ROOT")"
HOST_HOME="${HOME:-/root}"

RW_BIND_ARGS=()

validate_and_add_rw() {
  local raw="$1"
  local resolved
  if ! resolved="$(realpath -e "$raw" 2>/dev/null)"; then
    echo "RW_PATH_REJECTED: path does not exist: $raw" >&2
    exit 2
  fi
  if [[ ! -d "$resolved" ]]; then
    echo "RW_PATH_REJECTED: path is not a directory: $raw ($resolved)" >&2
    exit 2
  fi
  if [[ "$resolved" == "$WORKSPACE_ROOT" ]]; then
    echo "RW_PATH_REJECTED: cannot mount WORKSPACE_ROOT itself read-write: $resolved" >&2
    exit 2
  fi
  if [[ "$resolved" != "$WORKSPACE_ROOT/"* ]]; then
    echo "RW_PATH_REJECTED: path escapes WORKSPACE_ROOT ($WORKSPACE_ROOT): $resolved" >&2
    exit 2
  fi
  local rel="${resolved#"$WORKSPACE_ROOT/"}"
  if [[ "$rel" == ".git" || "$rel" == ".git/"* ]]; then
    echo "RW_PATH_REJECTED: cannot mount .git directory read-write: $resolved" >&2
    exit 2
  fi
  if [[ "$rel" =~ ^\.products/[^/]+/components(/.*)?$ ]]; then
    echo "RW_PATH_REJECTED: cannot mount INV-01 quarantined components directory read-write: $resolved" >&2
    exit 2
  fi
  RW_BIND_ARGS+=(--bind "$resolved" "$resolved")
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --rw)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "RW_PATH_REJECTED: --rw requires a directory argument" >&2
        exit 2
      fi
      validate_and_add_rw "$2"
      shift 2
      ;;
    --rw=*)
      val="${1#--rw=}"
      if [[ -z "$val" ]]; then
        echo "RW_PATH_REJECTED: --rw requires a directory argument" >&2
        exit 2
      fi
      validate_and_add_rw "$val"
      shift
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "E_USAGE: Unknown option '$1'" >&2
      exit 2
      ;;
    *)
      break
      ;;
  esac
done

if [[ $# -eq 0 ]]; then
  echo "E_USAGE: Missing command to execute" >&2
  exit 2
fi

exec "$BWRAP_BIN" \
  --unshare-all \
  --unshare-net \
  --ro-bind / / \
  --proc /proc \
  --dev /dev \
  --tmpfs /tmp \
  "${RW_BIND_ARGS[@]}" \
  --setenv HOME /tmp \
  --setenv XDG_DATA_HOME "${XDG_DATA_HOME:-${HOST_HOME}/.local/share}" \
  --setenv XDG_CONFIG_HOME "${XDG_CONFIG_HOME:-${HOST_HOME}/.config}" \
  --setenv XDG_STATE_HOME "${XDG_STATE_HOME:-${HOST_HOME}/.local/state}" \
  --setenv MISE_STATE_DIR "/tmp/mise-state" \
  --setenv MISE_CACHE_DIR "/tmp/mise-cache" \
  --setenv PATH "$PATH" \
  --setenv MISE_OFFLINE "1" \
  --setenv UV_OFFLINE "1" \
  --setenv npm_config_offline "true" \
  --die-with-parent \
  --chdir "$WORKSPACE_ROOT" \
  -- "$@"
