# Developer Environment and Deployment Setup Guide

> [!NOTE]
> This guide covers **Local Development** and **Pre-Production / Staging** (`scripts/preprod.sh`, `docker-compose.preprod.yml`). For the **Production** AWS EC2 deployment and runbooks, see [`production-deployment.md`](production-deployment.md) and [`runbooks/production-operations.md`](runbooks/production-operations.md).

This guide covers every external service, credential, environment variable, and command needed to run `rkb-chatbot` across **Local Development** and **Pre-Production**.

For architectural context, see [docs/PRD.md](../PRD.md) and [docs/architecture/deployment-topology.md](../architecture/deployment-topology.md).

---

## 1. Prerequisites and Toolchain

All runtimes and linters are pinned in [`.mise.toml`](../../.mise.toml):

```bash
mise install
mise doctor
```

Required external accounts for Pre-Production and Production:

- **9router** (local OpenAI-compatible LLM proxy for Dev/Pre-Prod) or **ClassAI Router** (Prod).
- **Telegram** (`@BotFather` staging bot for Pre-Prod, public bot for Prod).
- **Google Cloud** (Google Sheets API enabled + Service Account JSON).
- **Cloudflare** (Workers `qris`, `pdf`, `email-ingest` and Zero Trust Tunnel).
- **MacroDroid Android POS** (dedicated merchant phone forwarding Shopee Partner notifications to `WF-04`).
- **SMTP / Email API Provider** (DKIM/SPF-verified transactional sender, e.g. Resend HTTP API in Pre-Prod).

---

## 2. Environment Files (`.env`)

Never commit real secrets to Git. Copy the environment templates ([`.env.dev.example`](../../.env.dev.example), [`.env.preprod.example`](../../.env.preprod.example), [`.env.prod.example`](../../.env.prod.example), and [`.env.qa.example`](../../.env.qa.example)):

- `.env.dev`: Local `tg-mock` + `redis` + `hermes` + `bot` tests.
- `.env.preprod`: Pre-Production Docker stack (`rkb-redis-preprod`, `rkb-hermes-preprod`, `rkb-n8n-preprod`, `rkb-bot-preprod`, `rkb-cloudflared-preprod`) + Cloudflare Workers `env.preprod`.
- `.env.qa.local`: Automated live QA harness (`scripts/qa-live/run-qa.ts`, gated by `QA_LIVE_RUN=1`).
- `.env.prod`: Production VPS deployment.

Generate random 32-byte hex secrets for webhook and worker headers:

```bash
openssl rand -hex 32
```

### Core Variable Reference

| Variable | Required In | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | All | `development`, `staging`, or `production` |
| `TZ` | All | Fixed to `Asia/Jakarta` |
| `PORT` | All (`bot`) | Internal HTTP port for `bot/` (`3000`) |
| `BOT_MODE` | Pre-Prod, Prod | `polling` or `webhook` (defaults to `webhook` if `TELEGRAM_WEBHOOK_URL` is set, otherwise `polling`) |
| `ROUTER_BASE_URL` | All | `http://host.docker.internal:20128/v1` (9router) or `https://router.classai.id/v1` (Prod) |
| `ROUTER_API_KEY` | All | Bearer key for the OpenAI-compatible LLM router |
| `ROUTER_MODEL` | All | Model ID registered in the router (e.g. `gemini-combo`) |
| `API_SERVER_KEY` / `HERMES_API_SERVER_KEY` | All | Bearer secret (`>= 16` chars) authenticating `bot` and `n8n` calls to `hermes:8642` |
| `HERMES_BASE_URL` | All (`bot`) | Internal Hermes URL (`http://hermes:8642`) |
| `HERMES_TIMEOUT_MS` | All (`bot`) | Hermes request timeout in ms (`90000` in Compose manifests; `60000` code default in `bot/src/config.ts`) |
| `N8N_BASE_URL` | All | Internal `http://n8n:5678` (for `bot`) or public tunnel URL (for `scripts/qa-live`) |
| `TELEGRAM_API_BASE` | All | `http://127.0.0.1:8081` / `http://tg-mock:8081` (Dev) or `https://api.telegram.org` (Pre-Prod/Prod) |
| `TELEGRAM_BOT_TOKEN` | Pre-Prod, Prod | Bot token from `@BotFather` |
| `TELEGRAM_WEBHOOK_SECRET` | Pre-Prod, Prod | Secret verified against `X-Telegram-Bot-Api-Secret-Token` in `bot/` (`POST /webhook/tg`) |
| `REDIS_URL` | All | `redis://127.0.0.1:6379` (host) or `redis://rkb-redis:6379` (inside `rkb_internal`) |
| `REDIS_TEST_URL` | Dev | `redis://127.0.0.1:16379` (ephemeral test Redis) |
| `SETTLEMENT_SECRET` | All | Shared secret for `X-Settlement-Secret` between MacroDroid POS / `rkb-qris-worker` / `email-ingest` and `WF-04` |
| `INTERNAL_WEBHOOK_SECRET` | Pre-Prod, Prod | Shared secret for `X-Internal-Secret` between `bot`/`WF-04` and `WF-05`/`WF-06`/`WF-07` (falls back to `SETTLEMENT_SECRET` if unset) |
| `ADMIN_CHAT_ID` | Pre-Prod, Prod | Comma-separated Telegram operator chat IDs authorised for `/settle` fallback and catalogue notices |
| `INVOICE_API_SECRET` | Pre-Prod, Prod | Bearer secret (`Authorization: Bearer ...`) for `rkb-pdf-worker` `POST /invoice/generate` |
| `STATIC_QRIS_PAYLOAD` | Pre-Prod, Prod | Merchant static EMVCo QRIS string for RKB Roastery |
| `ALLOWED_SENDER_DOMAINS` | `email-ingest` | `shopee.co.id,shopeepay.co.id,airpay.co.id` (configured in `workers/src/email-ingest/wrangler.jsonc`) |
| `KATALOG_KOPI_DOC_ID` / `PESANAN_B2B_DOC_ID` | Pre-Prod, Prod | Google Spreadsheet IDs for `Katalog_Kopi` and `Pesanan_B2B` |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | Pre-Prod, Prod | Host path to gitignored Service Account JSON mounted `:ro` into `rkb-n8n-preprod` |
| `CLOUDFLARE_TUNNEL_TOKEN` | Pre-Prod, Prod | Token from Cloudflare Zero Trust for `rkb-cloudflared-preprod` |
| `N8N_ENCRYPTION_KEY` | Pre-Prod, Prod | Random key used by `n8n` to encrypt stored credentials |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_API_KEY` / `SMTP_API_URL` | Pre-Prod, Prod | Transactional email credentials for `WF-05` B2B invoice delivery |

### `n8n` Task Runner Stability Variables (`docker-compose.preprod.yml`)

`docker-compose.preprod.yml` configures external Task Runners (`n8nio/n8n:3.6.8` + `n8n-runners` sidecar using `n8n/n8n-task-runners.json`) to prevent `Offer expired` drops under load:

- `N8N_RUNNERS_MODE=external`
- `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`
- `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars, shared between `n8n` and `n8n-runners`)
- `N8N_RUNNERS_TASK_TIMEOUT=60`
- `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`
- `N8N_RUNNERS_MAX_CONCURRENCY=5`

---

## 3. Local LLM Proxy Setup (`9router`)

1. Start `9router` on the host listening on port `20128`.
2. Check the exact model identifier exposed by `9router`:

```bash
curl -s http://127.0.0.1:20128/v1/models | jq '.data[].id'
```

3. Set `ROUTER_MODEL` in `.env.preprod` to match that exact string (for example `gemini-combo`).
4. Inside Docker, `rkb-hermes-preprod` reaches the host `9router` via `http://host.docker.internal:20128/v1` (`extra_hosts: ["host.docker.internal:host-gateway"]`).

---

## 4. Telegram Bot Setup (`bot/` Gateway)

1. Create a dedicated **Staging Bot** via `@BotFather` (`/newbot`) for Pre-Production and keep a separate **Public Bot** for Production.
2. Save the token in `TELEGRAM_BOT_TOKEN` and generate `TELEGRAM_WEBHOOK_SECRET` (`openssl rand -hex 32`).
3. Choose an ingress mode via `BOT_MODE`:
   - `polling`: `rkb-bot-preprod` deletes any active webhook and long-polls Telegram directly.
   - `webhook`: `rkb-bot-preprod` listens on `:3000` (`POST /webhook/tg` and `GET /health`). Register the webhook once `cloudflared` and `bot` are healthy:

```bash
curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d "{
    \"url\": \"https://<your-tunnel-domain>/webhook/tg\",
    \"secret_token\": \"${TELEGRAM_WEBHOOK_SECRET}\"
  }"
```

---

## 5. Google Sheets SSOT and Service Account

1. Create separate **Staging** and **Production** spreadsheets containing `Katalog_Kopi` (SKU catalogue, pricing tiers, `stok_tersedia_kg`, tasting notes) and `Pesanan_B2B` (order ledger).
2. In Google Cloud Console:
   - Enable the **Google Sheets API**.
   - Create a **Service Account** and save its JSON key to a gitignored path (e.g. `./secrets/google-sa-staging.json`).
   - Share the spreadsheets with the Service Account's `client_email` (Editor access on `Pesanan_B2B`, Viewer or Editor on `Katalog_Kopi`).
3. Confirm `.gitignore` excludes `secrets/` and `google-sa*.json` before placing keys on disk.

---

## 6. Cloudflare Workers, MacroDroid, and Tunnel

### 6.1 Workers (`qris`, `pdf`, `email-ingest`)

All three Workers define `env.preprod` in their `wrangler.jsonc` (`workers/src/qris/wrangler.jsonc`, `workers/src/pdf/wrangler.jsonc`, `workers/src/email-ingest/wrangler.jsonc`). Authenticate Wrangler once:

```bash
cd workers
bunx wrangler login
```

Bind secrets per Worker (`--env preprod` for Pre-Production) and deploy:

```bash
# Bind secrets
bunx wrangler secret put SETTLEMENT_SECRET --env preprod --config src/qris/wrangler.jsonc
bunx wrangler secret put INVOICE_API_SECRET --env preprod --config src/pdf/wrangler.jsonc
bunx wrangler secret put SETTLEMENT_SECRET --env preprod --config src/email-ingest/wrangler.jsonc

# Deploy preprod Workers
bunx wrangler deploy --env preprod --config src/qris/wrangler.jsonc
bunx wrangler deploy --env preprod --config src/pdf/wrangler.jsonc
bunx wrangler deploy --env preprod --config src/email-ingest/wrangler.jsonc
```

> [!IMPORTANT]
> Always deploy `workers/src/pdf/` (`rkb-pdf-worker-preprod`) before activating `WF-05` changes that forward `shipping_address` or `items[].grind_size`, because `WF-05` fails fast on `4xx` schema rejections.

### 6.2 MacroDroid Real-Time Settlement and Admin Fallback (`ADR-0002`)

1. Configure MacroDroid on the merchant Android POS phone following [`macrodroid-settlement.md`](macrodroid-settlement.md).
2. Set `ADMIN_CHAT_ID` in `.env.preprod` / `.env.prod` so operators can confirm payments with `/settle` in Telegram if the Android POS phone is offline before the 30-minute `WF-06` expiry.

### 6.3 Cloudflare Zero Trust Tunnel (`cloudflared`)

1. Create a tunnel in Cloudflare Zero Trust → **Networks** → **Tunnels**.
2. Route `/webhook/tg` to `http://bot:3000` (when `BOT_MODE=webhook`) and `WF-04`/`WF-03`/`WF-06` webhooks (`/webhook/settlement-matching`, etc.) to `http://n8n:5678` on `rkb_internal`.
3. Store the tunnel token in `CLOUDFLARE_TUNNEL_TOKEN`.

---

## 7. Pre-Production Stack Operations (`scripts/preprod.sh`)

Manage the 6-service Pre-Production stack (`rkb-redis-preprod`, `rkb-hermes-preprod`, `rkb-n8n-preprod`, `rkb-n8n-runners-preprod`, `rkb-bot-preprod`, `rkb-cloudflared-preprod`) using `./scripts/preprod.sh` or `mise run preprod:*`:

```bash
# Run strict preflight checks, start all 6 services, and wait for healthchecks
./scripts/preprod.sh up
# or: mise run preprod:up

# Check container status and health
./scripts/preprod.sh status
# or: mise run preprod:status

# Follow logs (all services or a single service: redis, hermes, n8n, n8n-runners, bot, cloudflared)
./scripts/preprod.sh logs
./scripts/preprod.sh logs bot
# or: mise run preprod:logs

# Rebuild images and restart with preflight
./scripts/preprod.sh rebuild
# or: mise run preprod:rebuild

# Stop all preprod containers
./scripts/preprod.sh down
# or: mise run preprod:down
```

Pass `--skip-router-check` to `up` or `rebuild` if `9router` is intentionally offline during a container-only check.

---

## 8. Automated Live QA Setup (`scripts/qa-live/`)

To run the automated `UF1`–`UF6` live QA suite against `@rkbjemberchatbot` (the default in `.env.qa.example`; set `TELEGRAM_BOT_USERNAME` to your staging bot when targeting Pre-Production):

1. Copy `.env.qa.example` to `.env.qa.local` (never commit `.env.qa.local`).
2. Fill in `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `N8N_BASE_URL`, and `SETTLEMENT_SECRET`.
3. Generate `TELEGRAM_SESSION_STRING` and `GMAIL_REFRESH_TOKEN` (`gmail.readonly` scope):

```bash
bun run scripts/qa-live/auth-setup.ts
```

4. Run the live suite (disabled unless `QA_LIVE_RUN=1` is set):

```bash
QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts
```

---

## 9. Verification Commands

Run layered verification locally before any staging or production rollout:

```bash
# Full L0-L4 verification matrix
mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json

# Granular checks
mise run lint:code
mise run lint:workflows
mise run test:python
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
mise run test:contracts
mise run test:redis:lua
mise run test:edge:local
mise run test:e2e
```
