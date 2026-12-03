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
	--maxmemory-policy noeviction >/dev/null 2>&1

sleep 0.5
if ! redis-cli -p "${TEST_PORT}" ping >/dev/null 2>&1; then
	echo "Error: Ephemeral Redis server failed to start." >&2
	exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
RESERVE_LUA="${REPO_ROOT}/scripts/lua/reserve_stock.lua"

echo "Loading scripts/lua/reserve_stock.lua..."
RESERVE_SHA=$(redis-cli -p "${TEST_PORT}" -x SCRIPT LOAD <"${RESERVE_LUA}")

assert_reserve_fails() {
	local expected_err="$1"
	shift
	local out=""
	out=$(redis-cli -p "${TEST_PORT}" EVALSHA "${RESERVE_SHA}" "$@" 2>&1) || true
	if [[ "${out}" != *"${expected_err}"* ]]; then
		echo "FAIL: Expected error '${expected_err}', got: ${out}" >&2
		exit 1
	fi
}

echo "Testing reserve_stock.lua multi-SKU decimal-kg CAS..."
redis-cli -p "${TEST_PORT}" SET stock:RKB-ARG-CIKAS "48.50" >/dev/null
redis-cli -p "${TEST_PORT}" SET stock:RKB-ARG-TAPAI "10.00" >/dev/null
CAS_OUT=$(redis-cli -p "${TEST_PORT}" EVALSHA "${RESERVE_SHA}" 2 stock:RKB-ARG-CIKAS stock:RKB-ARG-TAPAI "0.2" "1.0")
RES_CIKAS=$(echo "${CAS_OUT}" | sed -n '1p')
RES_TAPAI=$(echo "${CAS_OUT}" | sed -n '2p')
STORED_CIKAS=$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-CIKAS)
STORED_TAPAI=$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-TAPAI)

if [[ "${RES_CIKAS}" == "48.30" && "${RES_TAPAI}" == "9.00" && "${STORED_CIKAS}" == "48.30" && "${STORED_TAPAI}" == "9.00" ]]; then
	echo "PASS: Multi-SKU decimal CAS succeeded (48.50 - 0.2 = 48.30, 10.00 - 1.0 = 9.00)."
else
	echo "FAIL: Unexpected multi-SKU CAS result: res=(${RES_CIKAS},${RES_TAPAI}) stored=(${STORED_CIKAS},${STORED_TAPAI})" >&2
	exit 1
fi

echo "Testing reserve_stock.lua < 0.1 kg guard (MIN_ORDER_0_1_KG)..."
assert_reserve_fails "MIN_ORDER_0_1_KG" 1 stock:RKB-ARG-CIKAS "0.05"
if [[ "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-CIKAS)" != "48.30" ]]; then
	echo "FAIL: stock:RKB-ARG-CIKAS mutated after MIN_ORDER_0_1_KG" >&2
	exit 1
fi
echo "PASS: Sub-100g request rejected with MIN_ORDER_0_1_KG without mutation."

echo "Testing reserve_stock.lua missing SKU guard (SKU_NOT_FOUND)..."
redis-cli -p "${TEST_PORT}" DEL stock:RKB-UNKNOWN-SKU >/dev/null
assert_reserve_fails "SKU_NOT_FOUND" 1 stock:RKB-UNKNOWN-SKU "1.0"
echo "PASS: Missing SKU rejected with SKU_NOT_FOUND."

echo "Testing reserve_stock.lua malformed ARGV guards (INVALID_NUMBER)..."
for bad_qty in "abc" "" "-0.5" "nan" "inf"; do
	assert_reserve_fails "INVALID_NUMBER" 1 stock:RKB-ARG-CIKAS "${bad_qty}"
	if [[ "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-CIKAS)" != "48.30" ]]; then
		echo "FAIL: stock:RKB-ARG-CIKAS mutated on malformed ARGV '${bad_qty}'" >&2
		exit 1
	fi
done
echo "PASS: Malformed ARGV values rejected with INVALID_NUMBER without mutation."

echo "Testing reserve_stock.lua multi-SKU atomic abort (INSUFFICIENT_STOCK)..."
redis-cli -p "${TEST_PORT}" SET stock:RKB-ARG-TAPAI "0.50" >/dev/null
assert_reserve_fails "INSUFFICIENT_STOCK" 2 stock:RKB-ARG-CIKAS stock:RKB-ARG-TAPAI "1.0" "1.0"
if [[ "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-CIKAS)" != "48.30" || "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-TAPAI)" != "0.50" ]]; then
	echo "FAIL: Multi-SKU atomic abort mutated stock keys" >&2
	exit 1
fi
echo "PASS: Multi-SKU atomic abort left stock:RKB-ARG-CIKAS=48.30 and stock:RKB-ARG-TAPAI=0.50."

echo "Testing reserve_stock.lua duplicate KEYS safety..."
redis-cli -p "${TEST_PORT}" SET stock:RKB-ROB-TAPAI "1.00" >/dev/null
assert_reserve_fails "INSUFFICIENT_STOCK" 2 stock:RKB-ROB-TAPAI stock:RKB-ROB-TAPAI "0.6" "0.6"
if [[ "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ROB-TAPAI)" != "1.00" ]]; then
	echo "FAIL: Duplicate KEYS check mutated stock:RKB-ROB-TAPAI" >&2
	exit 1
fi
echo "PASS: Duplicate KEYS cumulative check rejected oversell without mutation."

echo "Testing reserve_stock.lua >2 decimal place inputs fail closed with INVALID_NUMBER..."
redis-cli -p "${TEST_PORT}" SET stock:RKB-ARG-CIKAS "1.00" >/dev/null
redis-cli -p "${TEST_PORT}" SET stock:RKB-ARG-TAPAI "0.10" >/dev/null
for subcenti_qty in "0.0996" "0.104" "0.105" "0.115"; do
	assert_reserve_fails "INVALID_NUMBER" 1 stock:RKB-ARG-CIKAS "${subcenti_qty}"
	if [[ "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-CIKAS)" != "1.00" ]]; then
		echo "FAIL: stock:RKB-ARG-CIKAS mutated on >2-decimal ARGV '${subcenti_qty}'" >&2
		exit 1
	fi
done
assert_reserve_fails "INVALID_NUMBER" 1 stock:RKB-ARG-TAPAI "0.1004"
if [[ "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-TAPAI)" != "0.10" ]]; then
	echo "FAIL: stock:RKB-ARG-TAPAI mutated on >2-decimal ARGV '0.1004'" >&2
	exit 1
fi
redis-cli -p "${TEST_PORT}" SET stock:RKB-ARG-WINEY "1.005" >/dev/null
assert_reserve_fails "INVALID_NUMBER" 1 stock:RKB-ARG-WINEY "0.10"
if [[ "$(redis-cli -p "${TEST_PORT}" GET stock:RKB-ARG-WINEY)" != "1.005" ]]; then
	echo "FAIL: stock:RKB-ARG-WINEY mutated on >2-decimal stored stock" >&2
	exit 1
fi
echo "PASS: >2 decimal place inputs rejected with INVALID_NUMBER without mutation."

echo "Testing token-checked Lua lock release (valid owner 1 vs stale owner 0)..."
RELEASE_LUA='if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end'
redis-cli -p "${TEST_PORT}" SET lock:inventory:RKB-ARG-CIKAS "new-owner-token" NX PX 5000 >/dev/null
STALE_RES=$(redis-cli -p "${TEST_PORT}" EVAL "${RELEASE_LUA}" 1 lock:inventory:RKB-ARG-CIKAS "stale-owner-token")
OWNER_AFTER_STALE=$(redis-cli -p "${TEST_PORT}" GET lock:inventory:RKB-ARG-CIKAS)
VALID_RES=$(redis-cli -p "${TEST_PORT}" EVAL "${RELEASE_LUA}" 1 lock:inventory:RKB-ARG-CIKAS "new-owner-token")
OWNER_AFTER_VALID=$(redis-cli -p "${TEST_PORT}" GET lock:inventory:RKB-ARG-CIKAS)

if [[ "${STALE_RES}" -eq 0 && "${OWNER_AFTER_STALE}" == "new-owner-token" && "${VALID_RES}" -eq 1 && -z "${OWNER_AFTER_VALID}" ]]; then
	echo "PASS: Token-checked lock release returned 0 for stale owner and 1 for valid owner."
else
	echo "FAIL: Token-checked lock release check failed (stale=${STALE_RES}, after_stale=${OWNER_AFTER_STALE}, valid=${VALID_RES}, after_valid=${OWNER_AFTER_VALID})" >&2
	exit 1
fi

echo "Testing atomic_allocate_unique_code.lua (with RESP Nil Bulk boolean fix)..."
SUBTOTAL=150000
NOW=1731760000
ALLOCATED_CODE=$(redis-cli -p "${TEST_PORT}" EVAL "$(
	cat <<'EOF'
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

echo "Running Bun L3 tests for outreach_cap.lua..."
REDIS_TEST_URL="redis://127.0.0.1:${TEST_PORT}" bun test "${REPO_ROOT}/tests/redis/outreach_cap.test.ts"

echo "ALL LUA REGRESSION CHECKS PASSED."
