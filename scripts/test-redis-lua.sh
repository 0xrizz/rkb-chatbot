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

echo "Loading scripts/lua/{alloc_paycode,release_paycode,rollback_order}.lua..."
ALLOC_SHA=$(redis-cli -p "${TEST_PORT}" -x SCRIPT LOAD <"${REPO_ROOT}/scripts/lua/alloc_paycode.lua")
RELEASE_SHA=$(redis-cli -p "${TEST_PORT}" -x SCRIPT LOAD <"${REPO_ROOT}/scripts/lua/release_paycode.lua")
ROLLBACK_SHA=$(redis-cli -p "${TEST_PORT}" -x SCRIPT LOAD <"${REPO_ROOT}/scripts/lua/rollback_order.lua")

echo "Testing alloc_paycode.lua (primary 10..99, overflow 100..999, pending_nominal)..."
SUBTOTAL=150000
NOW=1731760000
TTL=1800
EXPIRES_AT=$((NOW + TTL))
redis-cli -p "${TEST_PORT}" DEL "active_codes:${SUBTOTAL}" "pending_nominal:150010" "pending_nominal:150100" >/dev/null

ALLOC_PRIMARY_OUT=$(redis-cli -p "${TEST_PORT}" EVALSHA "${ALLOC_SHA}" 2 "active_codes:${SUBTOTAL}" "pending_nominal:" "ORD-TEST-001" "${SUBTOTAL}" "${NOW}" "${TTL}")
PRIMARY_CODE=$(echo "${ALLOC_PRIMARY_OUT}" | sed -n '1p')
PRIMARY_TOTAL=$(echo "${ALLOC_PRIMARY_OUT}" | sed -n '2p')
PRIMARY_EXP=$(echo "${ALLOC_PRIMARY_OUT}" | sed -n '3p')
PRIMARY_PENDING=$(redis-cli -p "${TEST_PORT}" GET "pending_nominal:150010")

if [[ "${PRIMARY_CODE}" -eq 10 && "${PRIMARY_TOTAL}" -eq 150010 && "${PRIMARY_EXP}" -eq "${EXPIRES_AT}" && "${PRIMARY_PENDING}" == *'"order_id":"ORD-TEST-001"'* ]]; then
	echo "PASS: alloc_paycode.lua allocated primary code ${PRIMARY_CODE} and wrote pending_nominal:150010."
else
	echo "FAIL: alloc_paycode.lua primary allocation failed (code=${PRIMARY_CODE}, total=${PRIMARY_TOTAL}, exp=${PRIMARY_EXP}, pending=${PRIMARY_PENDING})" >&2
	exit 1
fi

# Occupy remaining primary slots 11..99 to exercise overflow 100..999
ZADD_ARGS=()
for code in $(seq 11 99); do
	ZADD_ARGS+=("${EXPIRES_AT}" "${code}")
done
redis-cli -p "${TEST_PORT}" ZADD "active_codes:${SUBTOTAL}" "${ZADD_ARGS[@]}" >/dev/null

ALLOC_OVERFLOW_OUT=$(redis-cli -p "${TEST_PORT}" EVALSHA "${ALLOC_SHA}" 2 "active_codes:${SUBTOTAL}" "pending_nominal:" "ORD-TEST-002" "${SUBTOTAL}" "${NOW}" "${TTL}")
OVERFLOW_CODE=$(echo "${ALLOC_OVERFLOW_OUT}" | sed -n '1p')
OVERFLOW_TOTAL=$(echo "${ALLOC_OVERFLOW_OUT}" | sed -n '2p')
OVERFLOW_PENDING=$(redis-cli -p "${TEST_PORT}" GET "pending_nominal:150100")

if [[ "${OVERFLOW_CODE}" -eq 100 && "${OVERFLOW_TOTAL}" -eq 150100 && "${OVERFLOW_PENDING}" == *'"order_id":"ORD-TEST-002"'* ]]; then
	echo "PASS: alloc_paycode.lua overflowed to code ${OVERFLOW_CODE} when 10..99 were occupied."
else
	echo "FAIL: alloc_paycode.lua overflow allocation failed (code=${OVERFLOW_CODE}, total=${OVERFLOW_TOTAL}, pending=${OVERFLOW_PENDING})" >&2
	exit 1
fi

echo "Testing release_paycode.lua (stale score 0, owner mismatch 0, valid release 1)..."
STALE_SCORE_RES=$(redis-cli -p "${TEST_PORT}" EVALSHA "${RELEASE_SHA}" 2 "active_codes:${SUBTOTAL}" "pending_nominal:150100" 100 $((EXPIRES_AT - 1)) "ORD-TEST-002")
MISMATCH_OWNER_RES=$(redis-cli -p "${TEST_PORT}" EVALSHA "${RELEASE_SHA}" 2 "active_codes:${SUBTOTAL}" "pending_nominal:150100" 100 "${EXPIRES_AT}" "ORD-WRONG")
VALID_RELEASE_RES=$(redis-cli -p "${TEST_PORT}" EVALSHA "${RELEASE_SHA}" 2 "active_codes:${SUBTOTAL}" "pending_nominal:150100" 100 "${EXPIRES_AT}" "ORD-TEST-002")
SCORE_AFTER_RELEASE=$(redis-cli -p "${TEST_PORT}" ZSCORE "active_codes:${SUBTOTAL}" "100")
PENDING_AFTER_RELEASE=$(redis-cli -p "${TEST_PORT}" GET "pending_nominal:150100")

if [[ "${STALE_SCORE_RES}" -eq 0 && "${MISMATCH_OWNER_RES}" -eq 0 && "${VALID_RELEASE_RES}" -eq 1 && -z "${SCORE_AFTER_RELEASE}" && -z "${PENDING_AFTER_RELEASE}" ]]; then
	echo "PASS: release_paycode.lua enforced stale-score/owner guards and cleaned up on valid release."
else
	echo "FAIL: release_paycode.lua check failed (stale=${STALE_SCORE_RES}, mismatch=${MISMATCH_OWNER_RES}, valid=${VALID_RELEASE_RES}, score=${SCORE_AFTER_RELEASE}, pending=${PENDING_AFTER_RELEASE})" >&2
	exit 1
fi

echo "Testing rollback_order.lua (ABORTED_ALREADY_PAID guard and atomic EXPIRED rollback)..."
redis-cli -p "${TEST_PORT}" SET "order:ORD-PAID-001:status" "PAID" >/dev/null
redis-cli -p "${TEST_PORT}" SET "stock:RKB-ARG-CIKAS" "10.00" >/dev/null
PAID_ABORT_OUT=$(redis-cli -p "${TEST_PORT}" EVALSHA "${ROLLBACK_SHA}" 5 "order:ORD-PAID-001:status" "stock:RKB-ARG-CIKAS" "active_codes:${SUBTOTAL}" "" "pending_nominal:150010" "EXPIRED" "1.50" "10" "ORD-PAID-001" "${EXPIRES_AT}" 2>&1) || true
STOCK_AFTER_PAID_ABORT=$(redis-cli -p "${TEST_PORT}" GET "stock:RKB-ARG-CIKAS")

if [[ "${PAID_ABORT_OUT}" == *"ABORTED_ALREADY_PAID"* && "${STOCK_AFTER_PAID_ABORT}" == "10.00" ]]; then
	echo "PASS: rollback_order.lua aborted with ABORTED_ALREADY_PAID without mutating stock."
else
	echo "FAIL: rollback_order.lua PAID guard failed (out=${PAID_ABORT_OUT}, stock=${STOCK_AFTER_PAID_ABORT})" >&2
	exit 1
fi

redis-cli -p "${TEST_PORT}" SET "order:ORD-TEST-001:status" "PENDING_PAYMENT" >/dev/null
redis-cli -p "${TEST_PORT}" ZADD "orders:pending_expiry" "${EXPIRES_AT}" "ORD-TEST-001" >/dev/null
ROLLBACK_OUT=$(redis-cli -p "${TEST_PORT}" EVALSHA "${ROLLBACK_SHA}" 5 "order:ORD-TEST-001:status" "stock:RKB-ARG-CIKAS" "active_codes:${SUBTOTAL}" "orders:pending_expiry" "pending_nominal:150010" "EXPIRED" "1.50" "10" "ORD-TEST-001" "${EXPIRES_AT}")
ROLLBACK_STATUS=$(echo "${ROLLBACK_OUT}" | sed -n '1p')
ROLLBACK_STOCK=$(echo "${ROLLBACK_OUT}" | sed -n '2p')
STORED_STATUS=$(redis-cli -p "${TEST_PORT}" GET "order:ORD-TEST-001:status")
STORED_STOCK=$(redis-cli -p "${TEST_PORT}" GET "stock:RKB-ARG-CIKAS")
CODE_AFTER_ROLLBACK=$(redis-cli -p "${TEST_PORT}" ZSCORE "active_codes:${SUBTOTAL}" "10")
PENDING_AFTER_ROLLBACK=$(redis-cli -p "${TEST_PORT}" GET "pending_nominal:150010")
EXPIRY_AFTER_ROLLBACK=$(redis-cli -p "${TEST_PORT}" ZSCORE "orders:pending_expiry" "ORD-TEST-001")

if [[ "${ROLLBACK_STATUS}" == "EXPIRED" && "${ROLLBACK_STOCK}" == "11.50" && "${STORED_STATUS}" == "EXPIRED" && "${STORED_STOCK}" == "11.50" && -z "${CODE_AFTER_ROLLBACK}" && -z "${PENDING_AFTER_ROLLBACK}" && -z "${EXPIRY_AFTER_ROLLBACK}" ]]; then
	echo "PASS: rollback_order.lua atomically restored stock (11.50) and released active_codes + pending_nominal."
else
	echo "FAIL: rollback_order.lua check failed (status=${ROLLBACK_STATUS}/${STORED_STATUS}, stock=${ROLLBACK_STOCK}/${STORED_STOCK}, code=${CODE_AFTER_ROLLBACK}, pending=${PENDING_AFTER_ROLLBACK}, expiry=${EXPIRY_AFTER_ROLLBACK})" >&2
	exit 1
fi

redis-cli -p "${TEST_PORT}" FLUSHDB >/dev/null

echo "Running Bun L3 tests for outreach_cap.lua..."
REDIS_TEST_URL="redis://127.0.0.1:${TEST_PORT}" bun test "${REPO_ROOT}/tests/redis/outreach_cap.test.ts"

echo "ALL LUA REGRESSION CHECKS PASSED."
