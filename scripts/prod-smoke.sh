#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/prod-smoke.sh
# Purpose: Non-destructive production smoke gate (GET-only HTTP + Redis checks)
# ==============================================================================

set -euo pipefail

BOT_HEALTH_URL="${BOT_HEALTH_URL:-https://bot.rkb-chatbot-hobby.my.id/health}"
HERMES_HEALTH_URL="${HERMES_HEALTH_URL:-}"
QRIS_HEALTH_URL="${QRIS_HEALTH_URL:-https://qris.rkb-chatbot-hobby.my.id/qris/generate}"
PDF_HEALTH_URL="${PDF_HEALTH_URL:-https://pdf.rkb-chatbot-hobby.my.id/invoice/generate}"
REDIS_CHECK_CMD="${REDIS_CHECK_CMD:-}"

fail() {
	printf 'OPS_SMOKE_FAILED: %s\n' "$*" >&2
	exit 1
}

probe_http() {
	local name="$1"
	local url="$2"
	local allowed_regex="$3"
	local status

	status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "${url}" || true)"
	status="${status:-000}"

	if [[ ! "${status}" =~ ${allowed_regex} ]]; then
		fail "${name} probe failed (${url} -> HTTP ${status})"
	fi
}

check_hermes() {
	if [[ -n "${HERMES_HEALTH_URL}" ]]; then
		probe_http "hermes" "${HERMES_HEALTH_URL}" '^(200)$'
		return 0
	fi

	if ! docker exec rkb-hermes-prod python -c "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8642/health', timeout=3).status == 200 else 1)" >/dev/null 2>&1; then
		fail "hermes internal health check failed"
	fi
}

check_redis() {
	local redis_output=""

	if [[ -n "${REDIS_CHECK_CMD}" ]]; then
		if ! redis_output="$(bash -c "${REDIS_CHECK_CMD}")"; then
			fail "Redis check command failed"
		fi
	else
		local policy=""
		local aof=""
		if ! policy="$(docker exec rkb-redis-prod redis-cli --raw CONFIG GET maxmemory-policy | tail -n1)"; then
			fail "Redis maxmemory-policy query failed"
		fi
		if ! aof="$(docker exec rkb-redis-prod redis-cli --raw CONFIG GET appendonly | tail -n1)"; then
			fail "Redis appendonly query failed"
		fi
		redis_output="$(printf '%s\n%s\n' "${policy}" "${aof}")"
	fi

	if ! printf '%s\n' "${redis_output}" | grep -Fxq "noeviction" || ! printf '%s\n' "${redis_output}" | grep -Fxq "yes"; then
		fail "Redis requires maxmemory-policy=noeviction and appendonly=yes"
	fi
}

probe_http "bot" "${BOT_HEALTH_URL}" '^(200)$'
check_hermes
probe_http "qris" "${QRIS_HEALTH_URL}" '^(200|401|403|405)$'
probe_http "pdf" "${PDF_HEALTH_URL}" '^(200|401|403|405)$'
check_redis

printf 'OPS_SMOKE_OK: all production smoke checks passed\n'
