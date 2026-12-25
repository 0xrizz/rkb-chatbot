# Production Deployment Guide

This guide covers the production deployment of `rkb-chatbot` on AWS EC2 (`/opt/rkb/app`), Cloudflare Zero Trust Tunnel, Cloudflare Workers, MacroDroid POS settlement, and live QA verification.

For **Local Development** and **Pre-Production / Staging**, see [`environment-and-deployment-setup.md`](environment-and-deployment-setup.md). For day-to-day production operations, backups, and smoke gates, see [`runbooks/production-operations.md`](runbooks/production-operations.md).

---

## 1. Host Layout and Secrets (`/opt/rkb`)

The production host runs Ubuntu 24.04 LTS on AWS EC2 (`ap-southeast-2`) with the following directory layout:

- `/opt/rkb/app` — git checkout of `rkb-chatbot` containing [`docker-compose.prod.yml`](../../docker-compose.prod.yml) and `.env.prod`.
- `/opt/rkb/secrets/google-sa-prod.json` — production Google Service Account JSON key, mounted read-only (`:ro`) into `rkb-n8n-prod` at `/run/secrets/google-sa.json`.
- `/opt/rkb/backups` — destination directory for encrypted-permission (`0600`) volume archives created by [`scripts/prod-backup.sh`](../../scripts/prod-backup.sh).

---

## 2. Production Environment (`.env.prod`)

Copy [`.env.prod.example`](../../.env.prod.example) to `/opt/rkb/app/.env.prod` and rotate every secret independently from `.env.dev` and `.env.preprod`:

```bash
cp .env.prod.example .env.prod
openssl rand -hex 32   # use for TELEGRAM_WEBHOOK_SECRET and N8N_ENCRYPTION_KEY
openssl rand -hex 24   # use for HERMES_API_SERVER_KEY and N8N_RUNNERS_AUTH_TOKEN (>= 16 chars)
```

[`scripts/prod.sh`](../../scripts/prod.sh) enforces a fail-closed preflight check on `.env.prod` before starting any container. It aborts if any required key is empty, still starts with `replace-with-`, or leaks staging/dev values:

| Variable | Required Production Value / Constraint |
| :--- | :--- |
| `NODE_ENV` | `production` |
| `BOT_MODE` | `webhook` |
| `EXECUTIONS_DATA_SAVE_ON_SUCCESS` | `none` |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` (never `tg-mock`) |
| `TELEGRAM_WEBHOOK_URL` | `https://bot.rkb-chatbot-hobby.my.id/webhook/tg` |
| `N8N_WEBHOOK_URL` | `https://n8n.rkb-chatbot-hobby.my.id` |
| `ROUTER_BASE_URL` | `https://router.classai.id/v1` |
| `ROUTER_MODEL` | `coding-china-auto` |
| `QRIS_WORKER_URL` | `https://qris.rkb-chatbot-hobby.my.id` (no `staging` or `*.workers.dev`) |
| `PDF_WORKER_URL` | `https://pdf.rkb-chatbot-hobby.my.id` (no `staging` or `*.workers.dev`) |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | `/opt/rkb/secrets/google-sa-prod.json` (must exist on disk) |
| `HERMES_API_SERVER_KEY` | At least 16 characters |
| `N8N_RUNNERS_AUTH_TOKEN` | At least 16 characters |
| `INTERNAL_WEBHOOK_SECRET` | At least 16 characters |
| `ADMIN_CHAT_ID` | Numeric or comma-separated numeric Telegram chat IDs |

> [!IMPORTANT]
> Back up `N8N_ENCRYPTION_KEY` securely outside the host. Losing it makes stored `n8n` credentials in `rkb_prod_n8n_data` unreadable.

---

## 3. Container Stack (`docker-compose.prod.yml`)

[`docker-compose.prod.yml`](../../docker-compose.prod.yml) defines the `rkb-prod` Compose project with zero published host ports and two Docker networks (`rkb_internal` at `172.28.10.0/24` with `internal: true`, plus `rkb_prod_egress`):

| Service | Container Name | Resource Limits | Notes |
| :--- | :--- | :--- | :--- |
| `redis` | `rkb-redis-prod` | `0.50` CPU / `128M` | `redis:7.2-alpine`, `--appendonly yes`, `--maxmemory-policy noeviction`, `rkb_internal` only |
| `hermes` | `rkb-hermes-prod` | `1.00` CPU / `1024M` | Internal `:8642` HTTP API, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` |
| `n8n` | `rkb-n8n-prod` | `1.00` CPU / `1024M` | `n8nio/n8n:3.6.8`, `--max-old-space-size=1024`, `EXECUTIONS_DATA_SAVE_ON_ERROR=all`, `N8N_RUNNERS_MODE=external` (`N8N_RUNNERS_TASK_TIMEOUT=60`, `MAX_CONCURRENCY=5`) |
| `n8n-runners` | `rkb-n8n-runners-prod` | `0.50` CPU / `512M` | `n8nio/runners:3.6.8`, external JS + Python sidecar (`:5680/healthz`, `n8n/n8n-task-runners.json`), requires `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars) |
| `bot` | `rkb-bot-prod` | `0.50` CPU / `256M` | `BOT_MODE=webhook` on `:3000`, `HERMES_TIMEOUT_MS=90000` (code default in `bot/src/config.ts` is `60000`) |
| `cloudflared` | `rkb-cloudflared-prod` | `0.50` CPU / `128M` | `cloudflare/cloudflared:2026.11.0`, routes public tunnel traffic to `bot:3000` and `n8n:5678` |

Run preflight, start the stack, and wait for all healthchecks via [`scripts/prod.sh`](../../scripts/prod.sh):

```bash
cd /opt/rkb/app
./scripts/prod.sh preflight
./scripts/prod.sh up
```

To rebuild `hermes` and `bot` images from source:

```bash
./scripts/prod.sh rebuild
```

Pass `--skip-router-check` to `preflight`, `up`, or `rebuild` only if you intentionally need to bypass the live `https://router.classai.id/v1/models` probe.

Register the Telegram webhook once `rkb-bot-prod` and `rkb-cloudflared-prod` are healthy:

```bash
set -a && source .env.prod && set +a
curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d "{
    \"url\": \"${TELEGRAM_WEBHOOK_URL}\",
    \"secret_token\": \"${TELEGRAM_WEBHOOK_SECRET}\"
  }"
```

---

## 4. Cloudflare Workers Production Cutover

Production Workers disable `*.workers.dev` (`"workers_dev": false`) in all three `wrangler.jsonc` manifests and bind custom domains directly:

- **QRIS Worker** ([`workers/src/qris/wrangler.jsonc`](../../workers/src/qris/wrangler.jsonc)): `rkb-qris-worker` → `https://qris.rkb-chatbot-hobby.my.id` (`custom_domain: true`).
- **PDF Invoice Worker** ([`workers/src/pdf/wrangler.jsonc`](../../workers/src/pdf/wrangler.jsonc)): `rkb-pdf-worker` → `https://pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`).
- **Email Ingest Worker** ([`workers/src/email-ingest/wrangler.jsonc`](../../workers/src/email-ingest/wrangler.jsonc)): `rkb-email-ingest-worker` (Cloudflare Email Routing, `ALLOWED_SENDER_DOMAINS="shopee.co.id,shopeepay.co.id,airpay.co.id"`).

Bind production secrets (omit `--env preprod`) and deploy each Worker:

```bash
cd /opt/rkb/app/workers

# Bind production secrets (values must match .env.prod)
bunx wrangler secret put SETTLEMENT_SECRET --config src/qris/wrangler.jsonc
bunx wrangler secret put INVOICE_API_SECRET --config src/pdf/wrangler.jsonc
bunx wrangler secret put SETTLEMENT_SECRET --config src/email-ingest/wrangler.jsonc

# Deploy production Workers
bunx wrangler deploy --config src/qris/wrangler.jsonc
bunx wrangler deploy --config src/pdf/wrangler.jsonc
bunx wrangler deploy --config src/email-ingest/wrangler.jsonc
```

---

## 5. MacroDroid Production Webhook (`WF-04`)

The production MacroDroid macro ([`docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro`](../specs/settlement-matching/artifacts/rkb-qris-settlement.macro)) forwards Shopee Partner notifications to:

- **URL:** `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`
- **Header:** `X-Settlement-Secret: <SETTLEMENT_SECRET from .env.prod>`

For step-by-step Android setup, see [`macrodroid-settlement.md`](macrodroid-settlement.md) and substitute the production URL and `.env.prod` secret.

---

## 6. Live QA Against Production (`@rkbjemberchatbot`)

[`.env.qa.example`](../../.env.qa.example) defaults to the production bot (`TELEGRAM_BOT_USERNAME=rkbjemberchatbot`) and production `n8n` ingress (`N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`):

```bash
cp .env.qa.example .env.qa.local
# Populate TELEGRAM_API_ID, TELEGRAM_API_HASH, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, and SETTLEMENT_SECRET
bun run scripts/qa-live/auth-setup.ts
QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts
```

Run [`scripts/prod-smoke.sh`](../../scripts/prod-smoke.sh) immediately after any deployment; see [`runbooks/production-operations.md`](runbooks/production-operations.md) for details.
