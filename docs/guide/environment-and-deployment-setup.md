# Developer Environment and Deployment Setup Guide

This guide documents every external service, credential, environment variable, and verification command required to run `rkb-chatbot` across **Local Development**, **Pre-Production**, and **Production**.

For architectural context, see [docs/PRD.md](file:///home/rizz/dev/rkb-chatbot/docs/PRD.md) and [docs/architecture/deployment-phases-proposal.md](file:///home/rizz/dev/rkb-chatbot/docs/architecture/deployment-phases-proposal.md).

---

## 1. Prerequisites and Toolchain

All runtimes and linters are pinned in [.mise.toml](file:///home/rizz/dev/rkb-chatbot/.mise.toml).

```bash
# Install pinned tools (Bun, Python/uv, Redis CLI, Biome, Ruff, k6)
mise install

# Verify toolchain
mise doctor
```

Required external accounts for Pre-Production and Production:
- **9router** (local OpenAI-compatible LLM proxy for Dev/Pre-Prod) or **ClassAI Router + Google AI Studio** (Prod)
- **Telegram** (`@BotFather` test bot for Pre-Prod, public bot for Prod)
- **Google Cloud** (Google Sheets API enabled + Service Account JSON)
- **Cloudflare** (Workers `qris`/`pdf` and Zero Trust Tunnel; `email-ingest` Email Routing is deferred to EOD audit per `ADR-0002`)
- **MacroDroid Android POS** (dedicated merchant phone running Shopee Partner notification forwarding to `WF-04`)
- **SMTP Provider** (DKIM/SPF-verified transactional email sender for B2B invoices)

---

## 2. Environment Files (`.env`)

Never commit real secrets to Git. Copy the phase-specific templates ([.env.dev.example](file:///home/rizz/dev/rkb-chatbot/.env.dev.example), [.env.preprod.example](file:///home/rizz/dev/rkb-chatbot/.env.preprod.example), [.env.prod.example](file:///home/rizz/dev/rkb-chatbot/.env.prod.example)) or [.env.example](file:///home/rizz/dev/rkb-chatbot/.env.example):

- `.env.dev`: Local `tg-mock` + `redis` tests
- `.env.preprod`: Local full-stack Docker (`n8n` + `hermes` + `redis` + `cloudflared`) + Cloudflare Workers `env.preprod`
- `.env.prod`: Production VPS deployment

Generate random 32-byte hex secrets for webhook and worker headers:

```bash
openssl rand -hex 32
```

### Variable Reference

| Variable | Required In | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | All | `development`, `staging`, or `production` |
| `TZ` | All | Fixed to `Asia/Jakarta` |
| `ROUTER_BASE_URL` | All | `http://host.docker.internal:20128/v1` (9router) or `https://router.classai.id/v1` (Prod) |
| `ROUTER_API_KEY` | All | Bearer key for the OpenAI-compatible LLM router |
| `ROUTER_MODEL` | All | Model ID registered in router (for example `gemini 4 hydrogen low` or `gemini hydrogen low`) |
| `GEMINI_API_KEY` | Prod | Google AI Studio key for Tier 2 circuit-breaker fallback |
| `TELEGRAM_API_BASE` | All | `http://127.0.0.1:8081` (Dev) or `https://api.telegram.org` (Pre-Prod/Prod) |
| `TELEGRAM_BOT_TOKEN` | Pre-Prod, Prod | Bot token from `@BotFather` |
| `TELEGRAM_WEBHOOK_SECRET` | Pre-Prod, Prod | Secret verified against `X-Telegram-Bot-Api-Secret-Token` in `WF-01` |
| `REDIS_URL` | All | `redis://127.0.0.1:6379` (host) or `redis://redis:6379` (inside Docker `rkb_internal`) |
| `REDIS_TEST_URL` | Dev | `redis://127.0.0.1:16379` (ephemeral test Redis) |
| `SETTLEMENT_SECRET` | All | Shared secret for `X-Settlement-Secret` between MacroDroid POS / deferred `email-ingest` and `WF-04` |
| `ADMIN_CHAT_ID` | Pre-Prod, Prod | Telegram operator chat ID authorized for manual settlement fallback (`ADR-0002`) and catalog notices |
| `QRIS_API_SECRET` | All | Shared secret for `qris` Worker authentication |
| `INVOICE_API_SECRET` | Pre-Prod, Prod | Bearer secret (`Authorization: Bearer ...`) for `pdf` Worker `/invoice/generate` |
| `STATIC_QRIS_PAYLOAD` | Pre-Prod, Prod | Merchant static EMVCo QRIS string for RKB Roastery |
| `ALLOWED_SENDER_DOMAINS` | Deferred (EOD) | Only for deferred `email-ingest` EOD audit (`shopee.co.id,shopeepay.co.id,airpay.co.id`); MacroDroid `sender_domain` is logged as-is |
| `GOOGLE_SHEETS_SPREADSHEET_ID` | Pre-Prod, Prod | Staging or Production Google Sheet ID (`Katalog_Kopi` + `Pesanan_B2B`) |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | Pre-Prod, Prod | Host path to gitignored Service Account JSON mounted read-only into containers |
| `CLOUDFLARE_TUNNEL_TOKEN` | Pre-Prod, Prod | Token from Cloudflare Zero Trust for `cloudflared` container |
| `N8N_ENCRYPTION_KEY` | Pre-Prod, Prod | Random key used by n8n to encrypt stored credentials |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_API_KEY` | Pre-Prod, Prod | Transactional SMTP credentials for `WF-05` B2B email delivery |

---

## 3. Local LLM Proxy Setup (`9router`)

1. Start `9router` on the host listening on port `20128`.
2. Verify the exact model identifier exposed by `9router`:

```bash
curl -s http://127.0.0.1:20128/v1/models | jq '.data[].id'
```

3. Set `ROUTER_MODEL` in `.env.preprod` to match that exact string (for example `gemini 4 hydrogen low` or `gemini hydrogen low`).
4. Inside Docker containers, use `http://host.docker.internal:20128/v1` (with `extra_hosts: ["host.docker.internal:host-gateway"]` in Compose) so `hermes` can reach the host `9router`.

---

## 4. Telegram Bot Setup

1. Create a dedicated **Staging Bot** via `@BotFather` (`/newbot`) for Pre-Production and keep a separate **Public Bot** for Production.
2. Save the bot token in `TELEGRAM_BOT_TOKEN`.
3. Generate `TELEGRAM_WEBHOOK_SECRET` (`openssl rand -hex 32`).
4. Once `cloudflared` and `n8n` are up, register the webhook with the secret header:

```bash
curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H "Content-Type: application/json" \
  -d "{
    \"url\": \"https://<your-tunnel-domain>/webhook/telegram-rkb\",
    \"secret_token\": \"${TELEGRAM_WEBHOOK_SECRET}\"
  }"
```

---

## 5. Google Sheets SSOT and Service Account

1. Create two spreadsheets: one **Staging** sheet for Pre-Production and one **Production** sheet.
2. Ensure both contain `Katalog_Kopi` (SKU catalog, pricing tiers, `stok_tersedia_kg`, tasting notes) and `Pesanan_B2B` (order ledger).
3. In Google Cloud Console:
   - Enable the **Google Sheets API**.
   - Create a **Service Account** and download its JSON key to a local gitignored path (for example `./secrets/google-sa.json`).
   - Share both spreadsheets with the Service Account's `client_email` (Editor access on `Pesanan_B2B` / Viewer on `Katalog_Kopi` if split, or Editor on the Staging sheet).
4. Verify `.gitignore` ignores `secrets/` and `*.json` credential files before placing the key on disk.

---

## 6. Cloudflare Workers, MacroDroid Settlement, and Tunnel

### 6.1 Workers (`qris`, `pdf` Active; `email-ingest` Deferred)

Per [ADR-0002](file:///home/rizz/dev/rkb-chatbot/docs/adr/0002-macrodroid-realtime-settlement.md), only `qris` and `pdf` are deployed to `env.preprod` for real-time order fulfillment (`email-ingest` is deferred for EOD audit). Authenticate Wrangler once:

```bash
cd workers
bunx wrangler login
```

Set secrets per environment (`--env preprod` for Pre-Production, default/production for Production):

```bash
# Example for preprod (qris & pdf)
bunx wrangler secret put SETTLEMENT_SECRET --env preprod
bunx wrangler secret put INVOICE_API_SECRET --env preprod

# Deploy preprod workers
bunx wrangler deploy --env preprod --config src/qris/wrangler.jsonc
bunx wrangler deploy --env preprod --config src/pdf/wrangler.jsonc
```

### 6.2 MacroDroid Real-Time Settlement and Admin Fallback (`ADR-0002`)

1. Install MacroDroid on the dedicated merchant Android POS device and disable Android battery optimization for MacroDroid and Shopee Partner.
2. Trigger on Shopee Partner notification matching `Pembayaran sebesar Rp([\d.,]+) telah diterima pada transaksi (\d+)\.`.
3. Strip `.` / `,` to an integer `amount_paid`, format `settlement_ref_id` as `sp-{trx_id}`, and `HTTP POST` to `https://<your-tunnel-domain>/webhook/settlement-matching` with header `x-settlement-secret: ${SETTLEMENT_SECRET}` and `sender_domain: "macrodroid.shopeepartner"`.
4. Set `ADMIN_CHAT_ID` in `.env.preprod` / `.env.prod` so an operator can manually confirm settlement in Telegram if the Android POS phone is offline before the 30-minute `WF-06` expiry.
5. *(Deferred EOD Audit)*: Cloudflare Email Routing -> `email-ingest` is not used for real-time invoicing and remains optional for end-of-day reconciliation.

### 6.3 Cloudflare Zero Trust Tunnel (`cloudflared`)

1. Create a tunnel in Cloudflare Zero Trust -> **Networks** -> **Tunnels**.
2. Point the public hostname (`https://<subdomain>.<domain>`) to internal service `http://n8n:5678` (on `rkb_internal`).
3. Store the tunnel token in `CLOUDFLARE_TUNNEL_TOKEN`.

---

## 7. Verification Commands

Run layered verification locally before any staging or production rollout:

```bash
# Full L0-L4 verification matrix
mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json

# Granular checks
mise run lint:code
mise run lint:workflows
mise run test:python
mise run test:contracts
mise run test:redis:lua
mise run test:edge:local
mise run test:e2e
```
