#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/dev-tunnel.sh
# Purpose: Orchestrates ephemeral Cloudflare Quick Tunnels (trycloudflare.com) on Debian 13
# Author: Edge Networking and Cloudflare Infrastructure Specialist
# ==============================================================================

set -euo pipefail

# Ensure mise shims are available if invoked outside an activated shell
if [[ -d "${HOME}/.local/share/mise/shims" ]]; then
  export PATH="${HOME}/.local/share/mise/shims:${PATH}"
fi

TARGET_PORT="5678"
TARGET_NAME="n8n"
LOG_DIR="${HOME}/.cache/rkb-chatbot/tunnels"

while [[ $# -gt 0 ]]; do
  case $1 in
    --port|-p)
      TARGET_PORT="$2"
      shift 2
      ;;
    --target|-t)
      TARGET_NAME="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

LOG_FILE="${LOG_DIR}/tunnel-${TARGET_NAME}.log"
PID_FILE="${LOG_DIR}/tunnel-${TARGET_NAME}.pid"

mkdir -p "${LOG_DIR}"

if [[ -f "${PID_FILE}" ]]; then
  EXISTING_PID=$(cat "${PID_FILE}")
  if kill -0 "${EXISTING_PID}" 2>/dev/null; then
    echo "Terminating existing tunnel (PID: ${EXISTING_PID})..."
    kill "${EXISTING_PID}" || true
    sleep 1
  fi
  rm -f "${PID_FILE}"
fi

echo "===================================================================="
echo " Starting Ephemeral Cloudflare Quick Tunnel on Port ${TARGET_PORT}"
echo " Target Application: ${TARGET_NAME}"
echo "===================================================================="

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Error: cloudflared binary not found in PATH." >&2
  exit 1
fi

TUNNEL_PID=""
CLEANUP_ON_EXIT=1

cleanup() {
  if [[ "${CLEANUP_ON_EXIT}" -eq 1 ]]; then
    if [[ -n "${TUNNEL_PID}" ]] && kill -0 "${TUNNEL_PID}" 2>/dev/null; then
      echo "Cleaning up background tunnel process (PID: ${TUNNEL_PID})..." >&2
      kill "${TUNNEL_PID}" 2>/dev/null || true
    fi
    rm -f "${PID_FILE}"
  fi
}

trap cleanup EXIT INT TERM

nohup cloudflared tunnel \
  --url "http://127.0.0.1:${TARGET_PORT}" \
  --no-autoupdate \
  --metrics "127.0.0.1:20241" \
  --loglevel info > "${LOG_FILE}" 2>&1 &

TUNNEL_PID=$!
echo "${TUNNEL_PID}" > "${PID_FILE}"
echo "Tunnel daemon launched in background (PID: ${TUNNEL_PID})."

echo -n "Waiting for public URL assignment..."
ASSIGNED_URL=""
for _ in {1..30}; do
  if [[ -f "${LOG_FILE}" ]]; then
    ASSIGNED_URL=$(grep -oE "https://[a-zA-Z0-9-]+\.trycloudflare\.com" "${LOG_FILE}" | head -n 1 || true)
    if [[ -n "${ASSIGNED_URL}" ]]; then
      echo " Connected!"
      break
    fi
  fi
  echo -n "."
  sleep 1
done

if [[ -z "${ASSIGNED_URL}" ]]; then
  echo " Failed to obtain Quick Tunnel URL within 30 seconds." >&2
  cat "${LOG_FILE}" >&2
  exit 1
fi

CLEANUP_ON_EXIT=0
trap - EXIT INT TERM

ENV_FILE=".env.tunnel.${TARGET_NAME}"
cat <<EOF > "${ENV_FILE}"
TUNNEL_URL=${ASSIGNED_URL}
TUNNEL_TARGET=http://127.0.0.1:${TARGET_PORT}
TUNNEL_PID=${TUNNEL_PID}
TUNNEL_ASSIGNED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
EOF

echo "===================================================================="
echo " Ephemeral Quick Tunnel Active"
echo " Public Ingress URL: ${ASSIGNED_URL}"
echo " Forwarding Target:  http://127.0.0.1:${TARGET_PORT}"
echo " Environment File:   ${ENV_FILE}"
echo " Process PID:        ${TUNNEL_PID}"
echo " To terminate:       kill \$(cat ${PID_FILE})"
echo "===================================================================="
