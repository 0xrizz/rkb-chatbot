#!/usr/bin/env bash
# ==============================================================================
# Script: scripts/preprod.sh
# Purpose: Pre-production container stack runner for docker-compose.preprod.yml
# ==============================================================================

set -euo pipefail

if [[ -d "${HOME}/.local/share/mise/shims" ]]; then
	export PATH="${HOME}/.local/share/mise/shims:${PATH}"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly ROOT_DIR

readonly COMPOSE_FILE="${ROOT_DIR}/docker-compose.preprod.yml"
readonly DEV_COMPOSE_FILE="${ROOT_DIR}/docker-compose.dev.yml"
ENV_FILE="${ENV_FILE:-${ROOT_DIR}/.env.preprod}"
readonly VALID_SERVICES=(redis hermes n8n n8n-runners bot cloudflared)

err() {
	printf '[preprod] ERROR: %s\n' "$*" >&2
}

info() {
	printf '[preprod] %s\n' "$*"
}

usage() {
	cat <<'EOF'
Usage: ./scripts/preprod.sh <command> [options]

Commands:
  up [--skip-router-check]       Run strict preflight, start all 6 preprod services, and wait for healthchecks
  rebuild [--skip-router-check]  Run strict preflight, rebuild images, start services, and wait for healthchecks
  down                           Stop pre-production containers
  status                         Show pre-production container status and health
  logs [service]                 Follow logs for all services or a single service (--tail=100 -f)
  shell <service>                Open an interactive shell inside a preprod container
  reset [--yes|-f]               Stop containers and remove all preprod volumes (destructive)
  help                           Show this help message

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

compose_preprod() {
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

		# Strip matching surrounding single or double quotes from value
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
		err "Missing ${ENV_FILE}. Copy .env.preprod.example to .env.preprod and fill in staging values."
		exit 1
	fi

	load_env_file

	local required_keys=(
		ROUTER_API_KEY
		TELEGRAM_BOT_TOKEN
		TELEGRAM_WEBHOOK_SECRET
		SETTLEMENT_SECRET
		INVOICE_API_SECRET
		CLOUDFLARE_TUNNEL_TOKEN
		N8N_ENCRYPTION_KEY
		N8N_RUNNERS_AUTH_TOKEN
		N8N_WEBHOOK_URL
		SMTP_HOST
		SMTP_API_KEY
		QRIS_WORKER_URL
		PDF_WORKER_URL
		KATALOG_KOPI_DOC_ID
		PESANAN_B2B_DOC_ID
		ADMIN_CHAT_ID
		TELEGRAM_API_BASE
	)

	local missing_or_placeholder=()
	local key val
	for key in "${required_keys[@]}"; do
		val="${!key:-}"
		if [[ -z "${val}" || "${val}" == replace-with-* ]]; then
			missing_or_placeholder+=("${key}")
		fi
	done

	local hermes_key="${HERMES_API_SERVER_KEY:-${API_SERVER_KEY:-}}"
	if [[ -z "${hermes_key}" || "${hermes_key}" == replace-with-* ]]; then
		missing_or_placeholder+=("HERMES_API_SERVER_KEY (or API_SERVER_KEY)")
	fi

	if ((${#missing_or_placeholder[@]} > 0)); then
		err "Invalid or missing required variables in .env.preprod:"
		local item
		for item in "${missing_or_placeholder[@]}"; do
			printf '  - %s\n' "${item}" >&2
		done
		exit 1
	fi

	if ((${#N8N_RUNNERS_AUTH_TOKEN} < 16)); then
		err "Invalid N8N_RUNNERS_AUTH_TOKEN in .env.preprod: must be at least 16 characters."
		exit 1
	fi

	local sa_file="${GOOGLE_SERVICE_ACCOUNT_FILE:-./secrets/google-sa-staging.json}"
	if [[ "${sa_file}" != /* ]]; then
		sa_file="${ROOT_DIR}/${sa_file#./}"
	fi
	if [[ ! -f "${sa_file}" ]]; then
		err "Google Service Account file not found as a regular file: ${sa_file}"
		err "Create it before starting n8n so Docker does not mount an empty directory."
		exit 1
	fi
}

check_dev_conflict() {
	if [[ ! -f "${DEV_COMPOSE_FILE}" ]]; then
		return 0
	fi

	local running_dev
	running_dev="$(docker ps \
		--filter "label=com.docker.compose.project.config_files=${DEV_COMPOSE_FILE}" \
		--filter "status=running" \
		-q 2>/dev/null || true)"
	if [[ -z "${running_dev}" ]]; then
		running_dev="$(docker compose -p rkb-dev -f "${DEV_COMPOSE_FILE}" ps --status running -q 2>/dev/null || true)"
	fi
	if [[ -n "${running_dev}" ]]; then
		err "Dev stack (docker-compose.dev.yml) has running containers."
		err "Stop it first with: mise run mock:down"
		exit 1
	fi
}

check_router() {
	local router_base="${ROUTER_BASE_URL:-http://127.0.0.1:20128/v1}"
	local host_url="${router_base//host.docker.internal/127.0.0.1}"
	host_url="${host_url%/}/models"

	local curl_args=(-fsS --max-time 3)
	if [[ -n "${ROUTER_API_KEY:-}" ]]; then
		curl_args+=(-H "Authorization: Bearer ${ROUTER_API_KEY}")
	fi

	if ! curl "${curl_args[@]}" "${host_url}" >/dev/null 2>&1; then
		err "Host LLM router is unreachable at ${host_url}."
		err "Start 9router on port 20128 or pass --skip-router-check to bypass."
		exit 1
	fi
}

run_preflight() {
	local skip_router_check="$1"
	info "Running strict preflight checks..."
	check_docker
	check_env_and_secrets
	check_dev_conflict
	if [[ "${skip_router_check}" != "true" ]]; then
		check_router
	else
		info "Skipping host LLM router check (--skip-router-check)."
	fi
	info "Preflight checks passed."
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

	run_preflight "${skip_router_check}"

	if [[ "${build_flag}" == "true" ]]; then
		info "Building and starting pre-production stack (waiting for healthchecks)..."
		compose_preprod up -d --build --wait
	else
		info "Starting pre-production stack (waiting for healthchecks)..."
		compose_preprod up -d --wait
	fi

	compose_preprod ps
}

cmd_down() {
	check_docker
	info "Stopping pre-production stack..."
	compose_preprod down
}

cmd_status() {
	check_docker
	compose_preprod ps
}

cmd_logs() {
	check_docker
	local service="${1:-}"
	if [[ -n "${service}" ]]; then
		if ! is_valid_service "${service}"; then
			err "Invalid service '${service}'. Valid services: ${VALID_SERVICES[*]}"
			exit 1
		fi
		compose_preprod logs -f --tail=100 "${service}"
	else
		compose_preprod logs -f --tail=100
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
	compose_preprod exec "${service}" sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'
}

cmd_reset() {
	local force="false"
	while (($# > 0)); do
		case "$1" in
		--yes | -f)
			force="true"
			shift
			;;
		*)
			err "Unknown option for reset: $1"
			exit 1
			;;
		esac
	done

	check_docker

	if [[ "${force}" != "true" ]]; then
		printf "WARNING: This will delete all preprod volumes (redis, hermes, n8n workflows & credentials).\n"
		printf "Ketik 'reset' untuk lanjut: "
		local confirm=""
		IFS= read -r confirm || true
		if [[ "${confirm}" != "reset" ]]; then
			info "Reset cancelled."
			exit 1
		fi
	fi

	info "Stopping pre-production stack and removing volumes..."
	compose_preprod down -v
	info "Volumes removed. Reminder: re-import workflows/wf*.json into n8n after the next 'up'."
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
	reset)
		cmd_reset "$@"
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
