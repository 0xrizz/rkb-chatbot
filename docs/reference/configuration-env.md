# Configuration & Environment Matrix

Complete reference for environment variables, secrets, and Cloudflare Worker `wrangler.jsonc` bindings across **Dev** (`.env.dev.example`), **Pre-Production** (`.env.preprod.example`), and **Production** (`.env.prod.example`).

---

## 1. Core Runtime & LLM Router

| Variable | Dev | Pre-Prod | Prod | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | `development` | `staging` | `production` | Environment identifier |
| `TZ` | `Asia/Jakarta` | `Asia/Jakarta` | `Asia/Jakarta` | Fixed timezone across all containers |
| `ROUTER_BASE_URL` | `http://host.docker.internal:20128/v1` | `http://host.docker.internal:20128/v1` | `https://router.classai.id/v1` | OpenAI-compatible LLM router |
| `ROUTER_API_KEY` | Required | Required | Required | Bearer key for LLM router |
| `ROUTER_MODEL` | `gemini-combo` | `gemini-combo` | `gemini hydrogen low` | Exact model ID exposed by router |
| `GEMINI_API_KEY` | Optional | Optional | Required | Tier 2 circuit-breaker fallback (`WF-02`) |

---

## 2. Telegram & Ingress (`WF-01`..`WF-08`)

| Variable | Dev | Pre-Prod | Prod | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `TELEGRAM_API_BASE` | `http://127.0.0.1:8081` | `https://api.telegram.org` | `https://api.telegram.org` | `tg-mock` in Dev |
| `TELEGRAM_BOT_TOKEN` | Mock token | Staging bot token | Public bot token | From `@BotFather` |
| `TELEGRAM_WEBHOOK_SECRET` | Hex secret | Hex secret | Hex secret | Verified via `X-Telegram-Bot-Api-Secret-Token` |
| `TELEGRAM_WEBHOOK_URL` | — | `https://<domain>/webhook/tg` | `https://<domain>/webhook/tg` | Registered webhook endpoint |
| `ADMIN_CHAT_ID` | — | Operator chat ID | Operator chat ID | Manual settlement fallback (`ADR-0002`) |
| `INTERNAL_WEBHOOK_SECRET` | — | Hex secret | Hex secret | Service-to-service auth for `/webhook/checkout` & `/webhook/cancel-order` |

---

## 3. Redis, Hermes, Google Sheets, & Tunnel

| Variable | Dev | Pre-Prod | Prod | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `REDIS_URL` | `redis://127.0.0.1:6379` | `redis://rkb-redis:6379` | `redis://redis:6379` | Redis 7.2 (`noeviction`) |
| `REDIS_TEST_URL` | `redis://127.0.0.1:16379` | — | — | Ephemeral Redis for L3 Lua tests |
| `HERMES_API_SERVER_KEY` | — | Hex (>= 16 chars) | Hex (>= 16 chars) | Bearer key for `hermes:8642` (`API_SERVER_KEY`) |
| `HERMES_API_TIMEOUT` | — | `15` | `15` | Container gateway timeout (seconds) |
| `RKB_WIKI_DB_PATH` | `/opt/rkb-hermes/knowledge/wiki.db` | `/opt/rkb-hermes/knowledge/wiki.db` | `/opt/rkb-hermes/knowledge/wiki.db` | Read-only FTS5 knowledge base |
| `RKB_MEMORY_DB` | `/opt/data/memory/rkb_memory.db` | `/opt/data/memory/rkb_memory.db` | `/opt/data/memory/rkb_memory.db` | SQLite WAL + FTS5 session memory |
| `EXA_API_KEY` | Optional | Optional | Optional | `exa` MCP `web_search_exa` |
| `GOOGLE_SHEETS_SPREADSHEET_ID` | — | Staging Sheet ID | Prod Sheet ID | Spreadsheet containing `Katalog_Kopi` & `Pesanan_B2B` |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | — | `./secrets/google-sa-staging.json` | `/opt/rkb/secrets/google-sa-prod.json` | Mounted `:ro` at `/run/secrets/google-sa.json` |
| `KATALOG_KOPI_DOC_ID` / `PESANAN_B2B_DOC_ID` | — | Sheet tab/doc IDs | Sheet tab/doc IDs | Used by `n8n` workflows |
| `CLOUDFLARE_TUNNEL_TOKEN` | — | Staging token | Prod token | `cloudflared` Zero Trust tunnel |
| `N8N_ENCRYPTION_KEY` | — | Hex key | Hex key | Never rotate without re-encrypting n8n credentials |
| `EXECUTIONS_DATA_SAVE_ON_SUCCESS` | — | `none` (`all` during QA) | `none` | Controls `n8n` execution trace retention |

---

## 4. Workers, Settlement, & SMTP

| Variable / Secret | Scope | Notes |
| :--- | :--- | :--- |
| `SETTLEMENT_SECRET` | `n8n`, `rkb-qris-worker`, `rkb-email-ingest-worker`, MacroDroid | Shared secret for `X-Settlement-Secret` header |
| `INVOICE_API_SECRET` | `n8n`, `rkb-pdf-worker` | `Authorization: Bearer <INVOICE_API_SECRET>` for `/invoice/generate` |
| `STATIC_QRIS_PAYLOAD` | `n8n`, `rkb-qris-worker` | Static merchant EMVCo QRIS string |
| `QRIS_WORKER_URL` / `PDF_WORKER_URL` | `n8n` | Deployed `*.workers.dev` or custom route URLs |
| `ALLOWED_SENDER_DOMAINS` | `rkb-email-ingest-worker` | `shopee.co.id,shopeepay.co.id,airpay.co.id` |
| `SETTLEMENT_WEBHOOK_URL` | `rkb-email-ingest-worker` | Target `WF-04` URL for deferred EOD email forwarding |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_API_KEY` / `SMTP_FROM` | `n8n` (`WF-05`) | Transactional B2B invoice email (`smtp.resend.com:587`) |

---

## 5. Cloudflare Workers `wrangler.jsonc` Targets

| Worker | Config Path | Default Name | `env.preprod` Name |
| :--- | :--- | :--- | :--- |
| `qris` | `workers/src/qris/wrangler.jsonc` | `rkb-qris-worker` | `rkb-qris-worker-preprod` |
| `pdf` | `workers/src/pdf/wrangler.jsonc` | `rkb-pdf-worker` | `rkb-pdf-worker-preprod` |
| `email-ingest` | `workers/src/email-ingest/wrangler.jsonc` | `rkb-email-ingest-worker` | `rkb-email-ingest-worker-preprod` |
