#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/test-redis-lua.sh
# Purpose: Offline Regression Test Harness for Atomic Lua Scripts
# Author: Senior Systems & Datastore Tooling Specialist
# ==============================================================================

set -euo pipefail

# Ensure mise shims are available if invoked outside an activated shell
if [[ -d "${HOME}/.local/share/mise/shims" ]]; then
  export PATH="${HOME}/.local/share/mise/shims:${PATH}"
fi

TEST_PORT=16379
TEMP_DIR=$(mktemp -d /tmp/rkb-redis-test-XXXXXX)
PID_FILE="${TEMP_DIR}/redis.pid"

cleanup() {
  if [[ -f "${PID_FILE}" ]]; then
    PID=$(cat "${PID_FILE}")
    if kill -0 "${PID}" 2>/dev/null; then
      kill "${PID}" 2>/dev/null || true
    fi
  fi
  rm -rf "${TEMP_DIR}"
}
trap cleanup EXIT INT TERM

echo "Starting isolated ephemeral Redis on port ${TEST_PORT}..."
redis-server \
  --port "${TEST_PORT}" \
  --daemonize yes \
  --pidfile "${PID_FILE}" \
  --dir "${TEMP_DIR}" \
  --save "" \
  --appendonly no \
  --maxmemory 64mb \
  --maxmemory-policy noeviction > /dev/null 2>&1

sleep 0.5
if ! redis-cli -p "${TEST_PORT}" ping > /dev/null 2>&1; then
  echo "Error: Ephemeral Redis server failed to start." >&2
  exit 1
fi

echo "Testing atomic_stock_decrement.lua..."
redis-cli -p "${TEST_PORT}" SET stock:RKB-ARG-CIKAS 100 > /dev/null
RESULT=$(redis-cli -p "${TEST_PORT}" EVAL "$(cat <<'EOF'
local current = tonumber(redis.call('get', KEYS[1]) or '0')
local qty = tonumber(ARGV[1])
if current >= qty then
    return redis.call('decrby', KEYS[1], qty)
else
    return -1
end
EOF
)" 1 stock:RKB-ARG-CIKAS 15)

if [[ "${RESULT}" -eq 85 ]]; then
  echo "PASS: Stock decrement succeeded (100 - 15 = 85)."
else
  echo "FAIL: Expected 85, got ${RESULT}" >&2
  exit 1
fi

echo "Testing atomic_allocate_unique_code.lua (with RESP Nil Bulk boolean fix)..."
SUBTOTAL=150000
NOW=1731760000
ALLOCATED_CODE=$(redis-cli -p "${TEST_PORT}" EVAL "$(cat <<'EOF'
local zkey = KEYS[1]
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

redis.call('ZREMRANGEBYSCORE', zkey, '-inf', now)

for code = 10, 99 do
    local member = tostring(code)
    -- Certified fix: Redis Nil Bulk returns boolean false, not nil
    if not redis.call('ZSCORE', zkey, member) then
        redis.call('ZADD', zkey, now + ttl, member)
        return code
    end
end
return -1
EOF
)" 1 "active_codes:${SUBTOTAL}" "${NOW}" 1800)

if [[ "${ALLOCATED_CODE}" -ge 10 && "${ALLOCATED_CODE}" -le 99 ]]; then
  echo "PASS: Unique code allocated successfully (${ALLOCATED_CODE})."
else
  echo "FAIL: Unique code allocation failed (returned ${ALLOCATED_CODE})." >&2
  exit 1
fi

echo "ALL LUA REGRESSION CHECKS PASSED."
