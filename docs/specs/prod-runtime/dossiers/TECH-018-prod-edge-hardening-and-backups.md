---
id: TECH-018
title: "Production Cloudflare Edge Cutover, EC2 Hardening, Automated Backups & Smoke Gate"
status: accepted
feature_slug: prod-runtime
last_updated: 2026-12-25
supersedes: [TECH-049, TECH-050]
---

# TECH-018: Production Cloudflare Edge Cutover, EC2 Hardening, Automated Backups & Smoke Gate

> **[One-Way Door]:** Governs `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc` and `scripts/prod-{backup,smoke}.sh` (`ONE_WAY_DOOR_GLOBS`).

## 1. Context, Scope & Non-Goals

- **Context:** Consolidates Cloudflare Zero Trust Tunnel `rkb-production` ingress split, custom-domain Workers, and Email Routing (`TECH-049`) with EC2 VPS hardening, daily 7-day rotating backups, `ADMIN_CHAT_ID` failure alerting, and non-destructive production smoke gate (`TECH-050`).
- **Explicit Non-Goals:**
  - Modifying EMVCo QRIS CRC-16, `pdf-lib` invoice layout, or `postal-mime` parsing logic (owned by `dynamic-qris`, `pdf-compilation`, `settlement-matching`).
  - Re-provisioning existing Resend DKIM/SPF or Email Routing MX records.
  - Deploying heavy Prometheus/Grafana containers on the `4 GiB` RAM EC2 VPS or running destructive write-heavy load tests in production.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Internet & Operator"]
        TG["Telegram Bot API"]
        POS["MacroDroid / Customer"]
        SHOPEE["ShopeePay Settlement Email"]
        ADMIN["Admin Operator (SSH IPv4 /32 only)"]
        TG_ADMIN["Telegram ADMIN_CHAT_ID"]
    end

    subgraph TZ_EDGE["Trust Zone: Cloudflare Edge (rkb-chatbot-hobby.my.id)"]
        TUNNEL["Tunnel: rkb-production (61534479-0290-4656-89fa-aeb2c8b18ada)"]
        QRIS_W["rkb-qris-worker (qris.*)"]
        PDF_W["rkb-pdf-worker (pdf.*)"]
        EMAIL_W["rkb-email-ingest-worker (settlement@...)"]
    end

    subgraph TZ_EC2["Trust Zone: EC2 Host (Ubuntu 24.04 LTS, ufw + 4 GB swap)"]
        BOT["bot:3000 (/webhook/tg)"]
        N8N["n8n:5678 (/webhook/*)"]
        CRON["scripts/prod-backup.sh (0600, 7d retention)"]
        SMOKE["scripts/prod-smoke.sh (read-only)"]
    end

    TG -->|"HTTPS bot.*"| TUNNEL --> BOT
    POS -->|"HTTPS n8n.*"| TUNNEL --> N8N
    N8N --> QRIS_W
    N8N --> PDF_W
    SHOPEE -->|"Email Routing"| EMAIL_W -->|"POST + X-Settlement-Secret"| TUNNEL
    ADMIN -->|"TCP 22 (/32 only)"| CRON
    CRON -->|"On Failure"| TG_ADMIN
    SMOKE -->|"Probe /health + Redis + Workers"| TG_ADMIN
```

## 2. Cloudflare Zero Trust Tunnel, DNS & Production Workers

### 2.1 Tunnel `rkb-production` (`61534479-0290-4656-89fa-aeb2c8b18ada`)

- Zone: `rkb-chatbot-hobby.my.id`.
- Ingress split:
  - `bot.rkb-chatbot-hobby.my.id` -> `http://bot:3000`
  - `n8n.rkb-chatbot-hobby.my.id` -> `http://n8n:5678`
  - Catch-all fallback -> `http_status:404`
- Proxied `CNAME` records for `bot` and `n8n` point to `61534479-0290-4656-89fa-aeb2c8b18ada.cfargotunnel.com`.
- Direct tunnel access to `hermes:8642` or `rkb-redis:6379` is explicitly denied.

### 2.2 Production Worker Configs (`workers/src/*/wrangler.jsonc`)

- **Exact Config Paths:** `workers/src/qris/wrangler.jsonc`, `workers/src/pdf/wrangler.jsonc`, `workers/src/email-ingest/wrangler.jsonc`.
- Top-level production sets `workers_dev: false` and `observability.logs.enabled: true` (`head_sampling_rate: 1`), preserving `env.preprod` untouched.
- **Custom Domains & Routing:**
  - `rkb-qris-worker`: `qris.rkb-chatbot-hobby.my.id` (`custom_domain: true`).
  - `rkb-pdf-worker`: `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`).
  - `rkb-email-ingest-worker`: Cloudflare Email Routing rule for `settlement@rkb-chatbot-hobby.my.id`.
- **Secrets (bound exclusively via `wrangler secret put`, zero literal secrets in `workers/src/*/wrangler.jsonc`):**
  - `rkb-qris-worker`: `STATIC_QRIS_PAYLOAD`
  - `rkb-pdf-worker`: `INVOICE_API_SECRET`
  - `rkb-email-ingest-worker`: `SETTLEMENT_SECRET`, `SETTLEMENT_WEBHOOK_URL=https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`
- Unauthenticated edge Worker requests fail closed with HTTP `401`/`403` (`EDGE_UNAUTHORIZED`, `EDGE_FORBIDDEN_SENDER`).

## 3. EC2 VPS Hardening (`rkb-chatbot-prod`)

- `ap-southeast-2a`, `c7i-flex.large`, Ubuntu 24.04 LTS, `30 GiB gp3` encrypted volume, termination protection ON, **IMDSv2 `required`**.
- Security Group & `ufw`: allow SSH `TCP 22` from operator IPv4 `/32` only; HTTP `80` and HTTPS `443` remain closed.
- `4 GB` `/swapfile` enabled to prevent OOM kills on `4 GiB` RAM.
- `/opt/rkb/secrets/google-sa-prod.json` stored `0600` inside `0700` directory.

## 4. Automated Backups, Alerting & Smoke Gate

### 4.1 `scripts/prod-backup.sh`

- Runs via root/sudo cron (`02:00 UTC`) to read `/var/lib/docker/volumes/rkb-prod_*`.
- Archives (1) Redis AOF, (2) n8n SQLite & encryption metadata (`/home/node/.n8n`), and (3) Hermes `SessionDB` (`rkb_memory.db`) into compressed `.tar.gz` files with `umask 077` / `chmod 0600` in `/opt/rkb/backups/` (`BACKUP_DIR` configurable for unit tests).
- **Retention Rule:** Prunes archives older than `7` days (`RETENTION_DAYS=7`) **only after** the new archive succeeds (`tar` exits `0`).
- **Alerting:** Dispatches a concise, redacted Telegram alert to `ADMIN_CHAT_ID` on failure; logs failure locally to stderr/syslog if Telegram API is unreachable.
- Weekly AWS EBS snapshots complement local 7-day archives.

### 4.2 `scripts/prod-smoke.sh` (Non-Destructive Read-Only Probes)

- `GET https://bot.rkb-chatbot-hobby.my.id/health` -> HTTP `200`
- `hermes` container `/health` -> HTTP `200`
- `rkb-redis` `CONFIG GET maxmemory-policy` -> `noeviction` and `CONFIG GET appendonly` -> `yes`
- `qris.rkb-chatbot-hobby.my.id` & `pdf.rkb-chatbot-hobby.my.id` reachability (`401`/`403` on unauthenticated probe or `200` on `/health`)
- Zero production order or Google Sheets mutations (`OPS_SMOKE_FAILED` on any probe failure).

## 5. Normative Invariants & Verification Matrix

| ID | Normative Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **PR-INV-07** | Top-level production `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc` MUST set `workers_dev: false`, preserve `env.preprod`, bind custom domains (`qris.*`, `pdf.*`), and contain zero literal secrets. | `L0` (`edge/cli.ts check`, `lint:security`) + `L1` (`workers/` `bun test`) |
| **PR-INV-08** | `rkb-production` tunnel ingress MUST split `bot.* -> http://bot:3000` and `n8n.* -> http://n8n:5678` with `http_status:404` catch-all. | `L1` tunnel ingress contract |
| **PR-INV-09** | EC2 hardening MUST keep ports `80`/`443` closed, restrict SSH `22` to operator IPv4 `/32`, enable `4 GB` `/swapfile` + `ufw`, and enforce IMDSv2. | Host runbook + cutover checklist |
| **PR-INV-10** | `scripts/prod-backup.sh` MUST create `0600` archives for Redis, n8n, and Hermes, prune `> 7d` archives only after success, and dispatch redacted alerts to `ADMIN_CHAT_ID` on failure. | `L0` `shellcheck` + `L1` temp-dir test |
| **PR-INV-11** | `scripts/prod-smoke.sh` MUST execute read-only health and Redis `noeviction`/AOF probes with zero order mutations. | `L0` `shellcheck` + `L4` smoke gate |
