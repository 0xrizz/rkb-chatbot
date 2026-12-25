# Security Policy

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Report suspected vulnerabilities privately to the repository maintainers with:
1. Affected component (`workflows/`, `hermes/`, `workers/`, `scripts/`, or infrastructure config).
2. Reproduction steps or proof-of-concept payload (redacting any real credentials).
3. Potential impact on order integrity, stock reservation, payment reconciliation, or secret exposure.

Maintainers will acknowledge receipt, assess severity against the trust boundaries below, and coordinate a fix before public disclosure.

---

## Security Architecture & Trust Boundaries

| Boundary / Control | Mechanism | Enforcement Location |
| :--- | :--- | :--- |
| **Zero-Port VPS Ingress** | `ufw` drops inbound `80`, `443`, `5678`, `6379`, `8642`; traffic enters only via outbound `cloudflared` QUIC (`UDP/7844`) | `docker-compose.preprod.yml`, `docker-compose.prod.yml` |
| **Internal Network Isolation** | `rkb_internal` (`172.28.10.0/24`, `internal: true`) isolates Redis and Hermes from public routing | `docker-compose.dev.yml`, `docker-compose.preprod.yml`, `docker-compose.prod.yml` |
| **Telegram Webhook Auth** | `X-Telegram-Bot-Api-Secret-Token` verified on every `POST /webhook/tg` request | `bot/` gateway (`:3000`), `workflows/wf01-ingress.json` |
| **Settlement & QRIS Auth** | `X-Settlement-Secret` verified with constant-time `crypto.subtle.timingSafeEqual` against `SETTLEMENT_SECRET` | `workflows/wf04-settlement.json`, `workers/src/qris/handler.ts`, `workers/src/email-ingest/handler.ts` |
| **PDF Invoice Worker Auth** | `Authorization: Bearer <INVOICE_API_SECRET>` required on `POST /invoice/generate` | `workers/src/pdf/index.ts` |
| **Hermes Cognitive Lockdown** | `NousResearch/hermes-agent:v0.23.6` disables 11 host/external toolsets (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`); `rkb_terroir` enforces fail-closed origin & SKU hooks | `hermes/config.yaml`, `hermes/plugins/rkb_terroir/__init__.py` |
| **Email Ingest Hardening** | `ALLOWED_SENDER_DOMAINS` allowlist (`shopee.co.id,shopeepay.co.id,airpay.co.id`) + `512 KB` stream cap | `workers/src/email-ingest/handler.ts` |
| **Secret Hygiene** | `.env`, `.env.dev`, `.env.preprod`, `.env.prod`, and `secrets/` are gitignored; `gitleaks` / `checkov` / `trivy` scan for leaked secrets | `.gitignore`, `.mise.toml` (`lint:security`) |

---

## Secret Rotation

- Rotate `TELEGRAM_WEBHOOK_SECRET`, `SETTLEMENT_SECRET`, `INVOICE_API_SECRET`, `INTERNAL_WEBHOOK_SECRET`, `HERMES_API_SERVER_KEY`, and `ROUTER_API_KEY` independently across Dev, Pre-Production, and Production.
- Never reuse `.env.preprod` secrets in `.env.prod`.
- Never change `N8N_ENCRYPTION_KEY` after n8n initialises its credential store without backing up and re-encrypting stored credentials.
