#!/usr/bin/env bash
set -euo pipefail

umask 077

BACKUP_DIR="${BACKUP_DIR:-/opt/rkb/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
SOURCE_DIRS="${SOURCE_DIRS:-/var/lib/docker/volumes/rkb-prod_rkb_prod_redis_data/_data:/var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data:/var/lib/docker/volumes/rkb-prod_rkb_prod_hermes_data/_data}"
ENV_FILE="${ENV_FILE:-/opt/rkb/app/.env.prod}"
TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
ADMIN_CHAT_ID="${ADMIN_CHAT_ID:-}"
TELEGRAM_ALERT_HOOK="${TELEGRAM_ALERT_HOOK:-}"

trim_ws() {
	local text="$1"
	text="${text#"${text%%[![:space:]]*}"}"
	text="${text%"${text##*[![:space:]]}"}"
	printf '%s' "${text}"
}

load_env_file() {
	local line key val
	while IFS= read -r line || [[ -n "${line}" ]]; do
		line="${line%$'\r'}"
		[[ -z "${line}" || "${line}" =~ ^[[:space:]]*# ]] && continue
		[[ "${line}" != *"="* ]] && continue

		key="$(trim_ws "${line%%=*}")"
		val="${line#*=}"

		[[ -z "${key}" ]] && continue
		[[ "${key}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue

		if [[ "${val}" =~ ^\"(.*)\"$ ]]; then
			val="${BASH_REMATCH[1]}"
		elif [[ "${val}" =~ ^\'(.*)\'$ ]]; then
			val="${BASH_REMATCH[1]}"
		fi

		if [[ "${key}" == "TELEGRAM_BOT_TOKEN" && -z "${TELEGRAM_BOT_TOKEN}" ]]; then
			TELEGRAM_BOT_TOKEN="${val}"
		elif [[ "${key}" == "ADMIN_CHAT_ID" && -z "${ADMIN_CHAT_ID}" ]]; then
			ADMIN_CHAT_ID="${val}"
		fi
	done <"${ENV_FILE}"
}

if [[ (-z "${TELEGRAM_BOT_TOKEN}" || -z "${ADMIN_CHAT_ID}") && -f "${ENV_FILE}" ]]; then
	load_env_file
fi

redact_secrets() {
	local text="$1"
	if [[ -n "${TELEGRAM_BOT_TOKEN}" ]]; then
		text="${text//"${TELEGRAM_BOT_TOKEN}"/[REDACTED]}"
	fi
	printf '%s' "${text}"
}

send_alert() {
	local raw_msg="$1"
	local msg chat_id curl_out
	local -a raw_chat_ids=()
	local -a chat_ids=()
	msg="$(redact_secrets "${raw_msg}")"

	printf '%s\n' "${msg}" >&2

	if [[ -n "${ADMIN_CHAT_ID}" ]]; then
		IFS=',' read -r -a raw_chat_ids <<<"${ADMIN_CHAT_ID}"
		for chat_id in "${raw_chat_ids[@]}"; do
			chat_id="$(trim_ws "${chat_id}")"
			[[ -n "${chat_id}" ]] && chat_ids+=("${chat_id}")
		done
	fi

	if [[ -n "${TELEGRAM_ALERT_HOOK}" ]]; then
		if [[ "${#chat_ids[@]}" -eq 0 ]]; then
			"${TELEGRAM_ALERT_HOOK}" "${msg}" || true
			return 0
		fi
		for chat_id in "${chat_ids[@]}"; do
			"${TELEGRAM_ALERT_HOOK}" "${msg}" "${chat_id}" || true
		done
		return 0
	fi

	if [[ -n "${TELEGRAM_BOT_TOKEN}" && "${#chat_ids[@]}" -gt 0 ]]; then
		for chat_id in "${chat_ids[@]}"; do
			if ! curl_out="$(curl -fsS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
				--data-urlencode "chat_id=${chat_id}" \
				--data-urlencode "text=${msg}" 2>&1)"; then
				printf 'Telegram alert failed for chat_id=%s: %s\n' "${chat_id}" "$(redact_secrets "${curl_out}")" >&2
			fi
		done
	fi
}

fail_backup() {
	local reason="$1"
	send_alert "OPS_BACKUP_FAILED: ${reason}"
	exit 1
}

if [[ ! "${RETENTION_DAYS}" =~ ^[0-9]+$ ]]; then
	fail_backup "invalid RETENTION_DAYS=${RETENTION_DAYS}"
fi

if ! mkdir -p "${BACKUP_DIR}"; then
	fail_backup "cannot create BACKUP_DIR=${BACKUP_DIR}"
fi

IFS=':' read -r -a sources <<<"${SOURCE_DIRS}"
if [[ "${#sources[@]}" -eq 0 ]]; then
	fail_backup "SOURCE_DIRS is empty"
fi

for src in "${sources[@]}"; do
	if [[ -z "${src}" || ! -e "${src}" ]]; then
		fail_backup "missing source path: ${src:-<empty>}"
	fi
done

timestamp="$(date -u +%Y%m%d-%H%M%S)"
archive_path="${BACKUP_DIR}/rkb-backup-${timestamp}.tar.gz"
tmp_path="${archive_path}.tmp.$$"

cleanup_tmp() {
	rm -f "${tmp_path}"
}
trap cleanup_tmp EXIT

if ! tar -czf "${tmp_path}" -- "${sources[@]}"; then
	fail_backup "tar archive creation failed"
fi

if [[ ! -s "${tmp_path}" ]]; then
	fail_backup "created archive is empty"
fi

if ! chmod 0600 "${tmp_path}" || ! mv -f "${tmp_path}" "${archive_path}" || ! chmod 0600 "${archive_path}"; then
	fail_backup "atomic move to ${archive_path} failed"
fi

if ! find "${BACKUP_DIR}" -maxdepth 1 -name 'rkb-backup-*.tar.gz' -type f -mtime "+${RETENTION_DAYS}" -delete; then
	fail_backup "retention prune failed after archive creation"
fi
