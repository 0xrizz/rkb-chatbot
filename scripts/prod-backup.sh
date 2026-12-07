#!/usr/bin/env bash
set -euo pipefail

umask 077

BACKUP_DIR="${BACKUP_DIR:-/opt/rkb/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
SOURCE_DIRS="${SOURCE_DIRS:-/var/lib/docker/volumes/rkb-prod_rkb_prod_redis_data/_data:/var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data:/var/lib/docker/volumes/rkb-prod_rkb_prod_hermes_data/_data}"
TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
ADMIN_CHAT_ID="${ADMIN_CHAT_ID:-}"
TELEGRAM_ALERT_HOOK="${TELEGRAM_ALERT_HOOK:-}"

redact_secrets() {
  local text="$1"
  if [[ -n "${TELEGRAM_BOT_TOKEN}" ]]; then
    text="${text//"${TELEGRAM_BOT_TOKEN}"/[REDACTED]}"
  fi
  printf '%s' "${text}"
}

send_alert() {
  local raw_msg="$1"
  local msg
  msg="$(redact_secrets "${raw_msg}")"

  printf '%s\n' "${msg}" >&2

  if [[ -n "${TELEGRAM_ALERT_HOOK}" ]]; then
    "${TELEGRAM_ALERT_HOOK}" "${msg}" || true
    return 0
  fi

  if [[ -n "${TELEGRAM_BOT_TOKEN}" && -n "${ADMIN_CHAT_ID}" ]]; then
    curl -fsS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${ADMIN_CHAT_ID}" \
      --data-urlencode "text=${msg}" \
      >/dev/null 2>&1 || true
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

IFS=':' read -r -a sources <<< "${SOURCE_DIRS}"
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
