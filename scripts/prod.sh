#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/prod.sh
# Purpose: Production container stack runner for docker-compose.prod.yml
# ==============================================================================

set -euo pipefail

if [[ -d "${HOME}/.local/share/mise/shims" ]]; then
	export PATH="${HOME}/.local/share/mise/shims:${PATH}"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly ROOT_DIR

readonly COMPOSE_FILE="${ROOT_DIR}/docker-compose.prod.yml"
ENV_FILE="${ENV_FILE:-${ROOT_DIR}/.env.prod}"
EXPECTED_SA_FILE="${EXPECTED_SA_FILE:-/opt/rkb/secrets/google-sa-prod.json}"
readonly VALID_SERVICES=(redis hermes n8n n8n-runners bot cloudflared)

err() {
	printf '[prod] ERROR: %s\n' "$*" >&2
}

info() {
	printf '[prod] %s\n' "$*"
}

usage() {
	cat <<'EOF'
Usage: ./scripts/prod.sh <command> [options]

Commands:
  up [--skip-router-check]                              Run strict preflight, start all 6 prod services, and wait for healthchecks
  rebuild [--skip-router-check]                         Run strict preflight, rebuild images, start services, and wait for healthchecks
  down                                                  Stop production containers
  status                                                Show production container status and health
  logs [service]                                        Follow logs for all services or a single service (--tail=100 -f)
  shell <service>                                       Open an interactive shell inside a prod container
  preflight [--skip-docker-check] [--skip-router-check] Run fail-closed production environment and config checks
  help                                                  Show this help message

Valid services:
  redis, hermes, n8n, n8n-runners, bot, cloudflared
EOF
}

is_valid_service() {
	local target="$1"
	local svc
	for svc in "${VALID_SERVICES[@]}"; do
		if [[ "${svc}" == "${target}" ]]; then
			return 0
		fi
	done
	return 1
}

compose_prod() {
	docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

load_env_file() {
	local line key val
	while IFS= read -r line || [[ -n "${line}" ]]; do
		line="${line%$'\r'}"
		[[ -z "${line}" || "${line}" =~ ^[[:space:]]*# ]] && continue
		[[ "${line}" != *"="* ]] && continue

		key="${line%%=*}"
		val="${line#*=}"

		# Trim surrounding whitespace on key
		key="${key#"${key%%[![:space:]]*}"}"
		key="${key%"${key##*[![:space:]]}"}"
		[[ -z "${key}" ]] && continue
		[[ "${key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue

		# Strip matching surrounding single or double quotes while preserving '=' in values
		if [[ "${val}" =~ ^\"(.*)\"$ ]]; then
			val="${BASH_REMATCH[1]}"
		elif [[ "${val}" =~ ^\'(.*)\'$ ]]; then
			val="${BASH_REMATCH[1]}"
		fi

		export "${key}=${val}"
	done <"${ENV_FILE}"
}

check_docker() {
	if ! command -v docker >/dev/null 2>&1; then
		err "docker CLI not found in PATH."
		exit 1
	fi
	if ! docker info >/dev/null 2>&1; then
		err "Docker daemon is not running or current user lacks permission."
		exit 1
	fi
	if ! docker compose version >/dev/null 2>&1; then
		err "Docker Compose v2 ('docker compose') is required."
		exit 1
	fi
}

check_env_and_secrets() {
	if [[ ! -f "${ENV_FILE}" ]]; then
		err "PROD_ENV_MISSING_KEY: Missing ${ENV_FILE}."
		exit 1
	fi

	load_env_file

	local required_keys=(
		NODE_ENV
		BOT_MODE
		TELEGRAM_API_BASE
		TELEGRAM_BOT_TOKEN
		TELEGRAM_WEBHOOK_SECRET
		TELEGRAM_WEBHOOK_URL
		N8N_WEBHOOK_URL
		N8N_ENCRYPTION_KEY
		N8N_RUNNERS_AUTH_TOKEN
		EXECUTIONS_DATA_SAVE_ON_SUCCESS
		ROUTER_BASE_URL
		ROUTER_MODEL
		ROUTER_API_KEY
		EXA_API_KEY
		HERMES_API_SERVER_KEY
		INTERNAL_WEBHOOK_SECRET
		SETTLEMENT_SECRET
		INVOICE_API_SECRET
		CLOUDFLARE_TUNNEL_TOKEN
		QRIS_WORKER_URL
		PDF_WORKER_URL
		STATIC_QRIS_PAYLOAD
		SMTP_HOST
		SMTP_FROM
		SMTP_API_KEY
		GOOGLE_SERVICE_ACCOUNT_FILE
		KATALOG_KOPI_DOC_ID
		PESANAN_B2B_DOC_ID
		ADMIN_CHAT_ID
	)

	local missing_or_placeholder=()
	local key val
	for key in "${required_keys[@]}"; do
		val="${!key:-}"
		if [[ -z "${val}" || "${val}" == replace-with-* ]]; then
			missing_or_placeholder+=("${key}")
		fi
	done

	if ((${#missing_or_placeholder[@]} > 0)); then
		err "PROD_ENV_MISSING_KEY: Invalid or missing required variables in env file:"
		local item
		for item in "${missing_or_placeholder[@]}"; do
			printf '  - %s\n' "${item}" >&2
		done
		exit 1
	fi

	if ((${#HERMES_API_SERVER_KEY} < 16)); then
		err "PROD_ENV_MISSING_KEY: HERMES_API_SERVER_KEY must be at least 16 characters."
		exit 1
	fi
	if ((${#INTERNAL_WEBHOOK_SECRET} < 16)); then
		err "PROD_ENV_MISSING_KEY: INTERNAL_WEBHOOK_SECRET must be at least 16 characters."
		exit 1
	fi
	if ((${#N8N_RUNNERS_AUTH_TOKEN} < 16)); then
		err "PROD_ENV_MISSING_KEY: N8N_RUNNERS_AUTH_TOKEN must be at least 16 characters."
		exit 1
	fi
	if [[ ! "${ADMIN_CHAT_ID}" =~ ^-?[0-9]+(,-?[0-9]+)*$ ]]; then
		err "PROD_ENV_MISSING_KEY: ADMIN_CHAT_ID must be numeric or comma-separated numeric IDs."
		exit 1
	fi

	# Fail closed on staging leaks before file existence when path/URL explicitly references staging
	if [[ "${NODE_ENV}" != "production" ]]; then
		err "PROD_STAGING_LEAK_DETECTED: NODE_ENV must be 'production'."
		exit 1
	fi
	if [[ "${BOT_MODE}" != "webhook" ]]; then
		err "PROD_STAGING_LEAK_DETECTED: BOT_MODE must be 'webhook'."
		exit 1
	fi
	if [[ "${EXECUTIONS_DATA_SAVE_ON_SUCCESS}" != "none" ]]; then
		err "PROD_STAGING_LEAK_DETECTED: EXECUTIONS_DATA_SAVE_ON_SUCCESS must be 'none'."
		exit 1
	fi
	if [[ "${TELEGRAM_API_BASE}" == *tg-mock* || "${TELEGRAM_API_BASE%/}" != "https://api.telegram.org" ]]; then
		err "PROD_STAGING_LEAK_DETECTED: TELEGRAM_API_BASE must be 'https://api.telegram.org'."
		exit 1
	fi
	if [[ "${QRIS_WORKER_URL}" == *staging* || "${QRIS_WORKER_URL}" == *.workers.dev* || "${PDF_WORKER_URL}" == *staging* || "${PDF_WORKER_URL}" == *.workers.dev* ]]; then
		err "PROD_STAGING_LEAK_DETECTED: Worker URLs must use production custom domains."
		exit 1
	fi
	if [[ "${GOOGLE_SERVICE_ACCOUNT_FILE}" == *staging* ]]; then
		err "PROD_STAGING_LEAK_DETECTED: GOOGLE_SERVICE_ACCOUNT_FILE references staging."
		exit 1
	fi
	if [[ "${TELEGRAM_WEBHOOK_URL}" == *staging.* || "${N8N_WEBHOOK_URL}" == *staging.* ]]; then
		err "PROD_STAGING_LEAK_DETECTED: Webhook URL must not reference staging."
		exit 1
	fi

	if [[ ! -f "${GOOGLE_SERVICE_ACCOUNT_FILE}" ]]; then
		err "PROD_SA_FILE_NOT_FOUND: Google Service Account file not found: ${GOOGLE_SERVICE_ACCOUNT_FILE}"
		exit 1
	fi

	if [[ "${GOOGLE_SERVICE_ACCOUNT_FILE}" != "${EXPECTED_SA_FILE}" ]]; then
		err "PROD_STAGING_LEAK_DETECTED: GOOGLE_SERVICE_ACCOUNT_FILE does not match expected production path."
		exit 1
	fi

	if [[ "${ROUTER_BASE_URL}" != "https://router.classai.id/v1" || "${ROUTER_MODEL}" != "coding-china-auto" ]]; then
		err "PROD_ROUTER_CONFIG_INVALID: ROUTER_BASE_URL or ROUTER_MODEL does not match production configuration."
		exit 1
	fi
}

check_router() {
	local router_url="${ROUTER_BASE_URL%/}/models"
	local curl_args=(-fsS --max-time 5)
	if [[ -n "${ROUTER_API_KEY:-}" ]]; then
		curl_args+=(-H "Authorization: Bearer ${ROUTER_API_KEY}")
	fi

	if ! curl "${curl_args[@]}" "${router_url}" >/dev/null 2>&1; then
		err "Production LLM router probe failed at ${router_url}."
		exit 1
	fi
}

run_preflight() {
	local skip_docker_check="$1"
	local skip_router_check="$2"

	info "Running fail-closed production preflight checks..."
	check_env_and_secrets

	if [[ "${skip_docker_check}" != "true" ]]; then
		check_docker
	else
		info "Skipping Docker check (--skip-docker-check)."
	fi

	if [[ "${skip_router_check}" != "true" ]]; then
		check_router
	else
		info "Skipping LLM router check (--skip-router-check)."
	fi

	info "Production preflight checks passed."
}

cmd_preflight() {
	local skip_docker_check="false"
	local skip_router_check="false"
	while (($# > 0)); do
		case "$1" in
		--skip-docker-check)
			skip_docker_check="true"
			shift
			;;
		--skip-router-check)
			skip_router_check="true"
			shift
			;;
		*)
			err "Unknown option for preflight: $1"
			exit 1
			;;
		esac
	done

	run_preflight "${skip_docker_check}" "${skip_router_check}"
}

cmd_up() {
	local build_flag="$1"
	shift

	local skip_router_check="false"
	while (($# > 0)); do
		case "$1" in
		--skip-router-check)
			skip_router_check="true"
			shift
			;;
		*)
			err "Unknown option for up/rebuild: $1"
			exit 1
			;;
		esac
	done

	run_preflight "false" "${skip_router_check}"

	if [[ "${build_flag}" == "true" ]]; then
		info "Building and starting production stack (waiting for healthchecks)..."
		compose_prod up -d --build --wait
	else
		info "Starting production stack (waiting for healthchecks)..."
		compose_prod up -d --wait
	fi

	compose_prod ps
}

cmd_down() {
	check_docker
	info "Stopping production stack..."
	compose_prod down
}

cmd_status() {
	check_docker
	compose_prod ps
}

cmd_logs() {
	check_docker
	local service="${1:-}"
	if [[ -n "${service}" ]]; then
		if ! is_valid_service "${service}"; then
			err "Invalid service '${service}'. Valid services: ${VALID_SERVICES[*]}"
			exit 1
		fi
		compose_prod logs -f --tail=100 "${service}"
	else
		compose_prod logs -f --tail=100
	fi
}

cmd_shell() {
	local service="${1:-}"
	if [[ -z "${service}" ]]; then
		err "Service name is required. Valid services: ${VALID_SERVICES[*]}"
		exit 1
	fi
	if ! is_valid_service "${service}"; then
		err "Invalid service '${service}'. Valid services: ${VALID_SERVICES[*]}"
		exit 1
	fi

	check_docker
	compose_prod exec "${service}" sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'
}

main() {
	local cmd="${1:-help}"
	shift || true

	case "${cmd}" in
	up)
		cmd_up "false" "$@"
		;;
	rebuild)
		cmd_up "true" "$@"
		;;
	down)
		cmd_down "$@"
		;;
	status)
		cmd_status "$@"
		;;
	logs)
		cmd_logs "$@"
		;;
	shell)
		cmd_shell "$@"
		;;
	preflight)
		cmd_preflight "$@"
		;;
	help | -h | --help)
		usage
		;;
	*)
		err "Unknown command: ${cmd}"
		usage >&2
		exit 1
		;;
	esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
	main "$@"
fi
