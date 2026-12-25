# Configuration & Environment Matrix

Complete reference for environment variables, secrets, Cloudflare Worker `wrangler.jsonc` targets, and live QA settings across **Dev** (`.env.dev.example`), **Pre-Production** (`.env.preprod.example`), and **Production** (`.env.prod.example`).

---

## 1. Core Runtime & LLM Router

| Variable | Dev | Pre-Prod | Prod | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | `development` | `staging` | `production` | Environment identifier |
| `TZ` | `Asia/Jakarta` | `Asia/Jakarta` | `Asia/Jakarta` | Fixed timezone across all containers |
| `ROUTER_BASE_URL` | `http://host.docker.internal:20128/v1` | `http://host.docker.internal:20128/v1` | `https://router.classai.id/v1` | OpenAI-compatible LLM router (`9router`) |
| `ROUTER_API_KEY` | Optional (local) / Required | Required | Required | Bearer key for LLM router |
| `ROUTER_MODEL` | `gemini-combo` | `gemini-combo` | `coding-china-auto` | Exact model ID exposed by router |

---

## 2. Bot Gateway (`bot/`) & Telegram Ingress

| Variable | Dev (`docker-compose.dev.yml`) | Pre-Prod (`docker-compose.preprod.yml`) | Prod | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `BOT_MODE` | `polling` (default if `TELEGRAM_WEBHOOK_URL` empty) | `webhook` | `webhook` | Explicit `polling` or `webhook` ingress mode |
| `PORT` | `3000` | `3000` | `3000` | HTTP listen port for `bot/` (`GET /health`, `POST /webhook/tg`) |
| `TELEGRAM_API_BASE` | `http://tg-mock:8081` (`http://127.0.0.1:8081` host) | `https://api.telegram.org` | `https://api.telegram.org` | `tg-mock` in Dev |
| `TELEGRAM_BOT_TOKEN` | Mock token | Staging bot token | Public bot token | From `@BotFather` |
| `TELEGRAM_WEBHOOK_SECRET` | Hex secret | Hex secret | Hex secret | Verified via `X-Telegram-Bot-Api-Secret-Token` |
| `TELEGRAM_WEBHOOK_URL` | `""` | `https://<domain>/webhook/tg` | `https://<domain>/webhook/tg` | Registered webhook endpoint |
| `ADMIN_CHAT_ID` | Optional | Operator chat ID(s) | Operator chat ID(s) | Comma-separated IDs for `/settle` & `handoff_admin` |
| `N8N_BASE_URL` | `http://n8n:5678` | `http://n8n:5678` | `http://n8n:5678` | Internal n8n base URL used by `bot/` |
| `INTERNAL_WEBHOOK_SECRET` | Optional | Hex secret | Hex secret | `X-Internal-Secret` auth for `/webhook/checkout`, `/webhook/delivery`, `/webhook/cancel-order` |
| `HERMES_BASE_URL` | `http://hermes:8642` | `http://hermes:8642` | `http://hermes:8642` | Internal Hermes base URL used by `bot/` |
| `HERMES_TIMEOUT_MS` | `90000` | `90000` | `90000` | `bot/` request timeout to Hermes (ms; `60000` default in `bot/src/config.ts`, clamped `>= 5500`) |

---

## 3. Redis, Hermes, Google Sheets, & n8n Runners

| Variable | Dev | Pre-Prod | Prod | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `REDIS_URL` | `redis://redis:6379/0` (`127.0.0.1:6379` host) | `redis://rkb-redis:6379` | `redis://rkb-redis:6379` | Redis 7.2 (`noeviction`) |
| `REDIS_TEST_URL` | `redis://127.0.0.1:16379` | — | — | Ephemeral Redis for L3 Lua tests |
| `API_SERVER_KEY` (`HERMES_API_SERVER_KEY`) | `dev-hermes-api-key-16ch` | Hex (`>= 16` chars) | Hex (`>= 16` chars) | Bearer key for `hermes:8642` (`bot/` & `n8n` read `API_SERVER_KEY`) |
| `HERMES_API_TIMEOUT` | `15` | `15` | `15` | Container gateway timeout (seconds; `hermes/config.yaml` sets `request_timeout_seconds: 20`, `run_budget_seconds: 28`, `max_turns: 5`) |
| `HERMES_HOME` / `HERMES_WRITE_SAFE_ROOT` | `/opt/rkb-hermes` | `/opt/rkb-hermes` | `/opt/rkb-hermes` | Baked into `hermes/Dockerfile` |
| `RKB_WIKI_DB_PATH` | `/opt/rkb-hermes/knowledge/wiki.db` | `/opt/rkb-hermes/knowledge/wiki.db` | `/opt/rkb-hermes/knowledge/wiki.db` | Read-only FTS5 knowledge base |
| `RKB_MEMORY_DB` | `/opt/data/memory/rkb_memory.db` | `/opt/data/memory/rkb_memory.db` | `/opt/data/memory/rkb_memory.db` | SQLite WAL + FTS5 session memory (UID `10000`) |
| `EXA_API_KEY` | Optional | Optional | Optional | `exa` MCP `web_search_exa` |
| `KATALOG_KOPI_DOC_ID` / `PESANAN_B2B_DOC_ID` | — | Sheet tab/doc IDs | Sheet tab/doc IDs | Used by `n8n` workflows (`Katalog_Kopi`, `Pesanan_B2B`) |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | — | `./secrets/google-sa-staging.json` | `/opt/rkb/secrets/google-sa-prod.json` | Mounted `:ro` at `/run/secrets/google-sa.json` |
| `CLOUDFLARE_TUNNEL_TOKEN` | — | Staging token | Prod token | `cloudflared` Zero Trust tunnel |
| `N8N_ENCRYPTION_KEY` | — | Hex key | Hex key | Never rotate without re-encrypting n8n credentials |
| `EXECUTIONS_DATA_SAVE_ON_SUCCESS` | — | `none` (`all` during QA) | `none` | Controls `n8n` execution trace retention |
| `EXECUTIONS_DATA_SAVE_ON_ERROR` | — | — | `all` | Retains failed `n8n` execution traces in production |
| `N8N_RUNNERS_MODE` | — | `external` | `external` | Routes Code-node execution to the `n8n-runners` sidecar (`n8nio/runners:3.6.8`) |
| `N8N_RUNNERS_BROKER_LISTEN_ADDRESS` | — | `0.0.0.0` | `0.0.0.0` | Task Runner broker bind address on `rkb_internal` |
| `N8N_RUNNERS_AUTH_TOKEN` | — | Secret (`>= 16` chars) | Secret (`>= 16` chars) | Shared token authenticating `n8n-runners` to `n8n` |
| `N8N_RUNNERS_TASK_TIMEOUT` | — | `60` | `60` | Task Runner execution timeout (seconds) |
| `N8N_RUNNERS_HEARTBEAT_INTERVAL` | — | `5` | `5` | Task Runner heartbeat interval (seconds) |
| `N8N_RUNNERS_MAX_CONCURRENCY` | — | `5` | `5` | Prevents Task Runner `Offer expired` drops |

---

## 4. Workers, Settlement, & Email Delivery

| Variable / Secret | Scope | Notes |
| :--- | :--- | :--- |
| `SETTLEMENT_SECRET` | `bot`, `n8n`, `rkb-qris-worker`, `rkb-email-ingest-worker`, MacroDroid | Shared secret for `X-Settlement-Secret` header |
| `INVOICE_API_SECRET` | `n8n`, `rkb-pdf-worker` | `Authorization: Bearer <INVOICE_API_SECRET>` for `/invoice/generate` |
| `STATIC_QRIS_PAYLOAD` | `n8n`, `rkb-qris-worker` | Static merchant EMVCo QRIS string |
| `QRIS_WORKER_URL` / `PDF_WORKER_URL` | `n8n` | Prod custom domains (`https://qris.rkb-chatbot-hobby.my.id`, `https://pdf.rkb-chatbot-hobby.my.id`, `workers_dev: false`); `env.preprod` uses `*.workers.dev` |
| `ALLOWED_SENDER_DOMAINS` | `rkb-email-ingest-worker` | `shopee.co.id,shopeepay.co.id,airpay.co.id` |
| `SETTLEMENT_WEBHOOK_URL` | `rkb-email-ingest-worker` | Target `WF-04` URL for email settlement forwarding |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_API_KEY` / `SMTP_FROM` / `SMTP_API_URL` | `n8n` (`WF-05`) | Transactional B2B invoice email (preprod uses Resend HTTPS API `https://api.resend.com/emails`) |

---

## 5. Cloudflare Workers `wrangler.jsonc` Targets

| Worker | Config Path | Prod Name (`workers_dev: false`) | Prod Custom Domain | `env.preprod` (`workers_dev: true`) |
| :--- | :--- | :--- | :--- | :--- |
| `qris` | `workers/src/qris/wrangler.jsonc` | `rkb-qris-worker` | `qris.rkb-chatbot-hobby.my.id` | `rkb-qris-worker-preprod` |
| `pdf` | `workers/src/pdf/wrangler.jsonc` | `rkb-pdf-worker` | `pdf.rkb-chatbot-hobby.my.id` | `rkb-pdf-worker-preprod` |
| `email-ingest` | `workers/src/email-ingest/wrangler.jsonc` | `rkb-email-ingest-worker` | Email Routing trigger | `rkb-email-ingest-worker-preprod` |

---

## 6. Automated Live QA Harness (`scripts/qa-live/`)

Templated from `.env.qa.example` (repo root) into `.env.qa.local` (never committed). Live MTProto, Gmail, and `WF-04` calls remain disabled unless `QA_LIVE_RUN=1`.

| Variable | Required | Default / Notes |
| :--- | :--- | :--- |
| `QA_LIVE_RUN` | Gate | Must equal `"1"` to execute live QA; otherwise `run-qa.ts` exits `0` (`QA_LIVE_GATE_DISABLED`) |
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` | Yes | From `https://my.telegram.org` (GramJS MTProto user client) |
| `TELEGRAM_SESSION_STRING` | Yes | Generated via `bun run scripts/qa-live/auth-setup.ts` |
| `TELEGRAM_BOT_USERNAME` | No | Defaults to `rkbjemberchatbot` |
| `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` / `GMAIL_REFRESH_TOKEN` | Yes | OAuth2 `gmail.readonly` credentials generated by `auth-setup.ts` |
| `GMAIL_FROM_FILTER` | No | Defaults to `invoice@rkb-chatbot-hobby.my.id` |
| `N8N_BASE_URL` / `SETTLEMENT_SECRET` | Yes | Production `WF-04` endpoint (`https://n8n.rkb-chatbot-hobby.my.id`) and shared secret |
| `QA_CUSTOMER_NAME` / `QA_CUSTOMER_EMAIL` / `QA_CUSTOMER_ADDRESS` | Yes | Deterministic test customer profile for `UF2`–`UF6` |
