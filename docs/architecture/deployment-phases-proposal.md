> [!NOTE]
> **Historical Proposal:** This document is a historical Phase 0/1 rollout proposal. Milestone 1 (local dev) and Milestone 2 (pre-production with `bot/` `:3000`, `hermes`, `n8n`, `redis`, `cloudflared`, and staging Workers) are now live; the `GEMINI_API_KEY` Tier 2 fallback and `n8n`-only ingress described below are superseded. See the living specs under [`docs/specs/`](../specs/preprod-runtime/spec.md) (especially [`preprod-runtime`](../specs/preprod-runtime/spec.md) and [`bot-telegram`](../specs/bot-telegram/spec.md)) alongside [`docs/architecture/README.md`](README.md) and [`deployment-topology.md`](deployment-topology.md).

# Deployment Phases Proposal: Local Development, Pre-Production, and Production Blueprint

**Document Identifier**: `ARCH-RKB-PHASES-2026-V1`  
**Target Enterprise**: Rumah Kopi Banjarsengon (*RKB Roastery* / *RKB Jember*)  
**Baseline Product Specification**: `RFC-RKB-BOT-2026-V1` ([docs/PRD.md](../PRD.md))  
**Companion Architecture**: `ARCH-RKB-DDD-2026-V1` ([docs/architecture/domain-design-proposal.md](./domain-design-proposal.md))  
**Developer Setup Guide**: [docs/guide/environment-and-deployment-setup.md](../guide/environment-and-deployment-setup.md)  
**Publication Date**: December 2026  
**Status**: Historical Architectural Baseline (Superseded in part by `docs/adr/` and `docs/specs/preprod-runtime/spec.md`)  

---

## 1. Purpose and Single-PRD Principle

This document defines the three-milestone rollout architecture for `rkb-chatbot`: **Milestone 1 (Local Development)**, **Milestone 2 (Pre-Production)**, and **Milestone 3 (Production)**. Product scope, user stories (`US-01` through `US-07`), and SLA targets remain unified inside a single graduated PRD ([docs/PRD.md](../PRD.md)). Separating deployment milestones in this blueprint prevents specification drift while allowing distinct infrastructure topologies, secret boundaries, and verification gates per phase.

---

## 2. Three-Milestone Overview

| Dimension | Milestone 1: Local Development | Milestone 2: Pre-Production | Milestone 3: Production |
| :--- | :--- | :--- | :--- |
| **Status** | **Complete** (`11/11` `L0`–`L4` checks pass) | **Next** (Local full-stack + CF staging) | **Planned** (VPS cutover) |
| **Host Environment** | Developer workstation | Developer workstation + Cloudflare edge staging | Unmanaged Linux VPS (`2 vCPU / 4 GB RAM`, Ubuntu 24.04 LTS + `4 GB` swap) |
| **Docker Stack** | `docker-compose.dev.yml` (`tg-mock`, `redis`) | `docker-compose.preprod.yml` (`n8n`, `hermes`, `redis`, `cloudflared`) | `docker-compose.prod.yml` (`n8n`, `hermes`, `redis`, `cloudflared`) |
| **Telegram Transport** | Local `tg-mock` (`127.0.0.1:8081`) | Real Telegram Test Bot via `cloudflared` tunnel | Real Telegram Public Bot via `cloudflared` tunnel |
| **LLM Router** | Mocked in `pytest` / local 9router | Local 9router (`http://host.docker.internal:20128/v1`) | `https://router.classai.id/v1` + `GEMINI_API_KEY` Tier 2 fallback |
| **Settlement Trigger** | Fixture payloads (`email-ingest` / `WF-04` tests) | MacroDroid Android POS -> `WF-04` + `ADMIN_CHAT_ID` fallback (`ADR-0002`) | MacroDroid Android POS -> `WF-04` + `ADMIN_CHAT_ID` fallback (`email-ingest` EOD audit only) |
| **Cloudflare Workers** | Miniflare local V8 isolate (`bun test`) | Wrangler `env.preprod` for `qris` & `pdf` (`email-ingest` deferred per `ADR-0002`) | Wrangler production routes for `qris` & `pdf` (`email-ingest` optional for EOD audit) |
| **Google Sheets SSOT** | Fixture mocks in unit/contract tests | Dedicated Staging Spreadsheet + Service Account JSON | Production Spreadsheet + Service Account JSON |
| **Primary Exit Gate** | `tdd/cli.ts verify --layer all` (`L0`–`L4`) | Live Telegram E2E order cycle + `k6` SLA benchmark | VPS security audit (`ufw`), secret rotation, AOF backup, live smoke check |

---

## 3. Milestone 1: Local Development (Completed Baseline)

### 3.1 Delivered Capabilities

All four bounded contexts defined in `ARCH-RKB-DDD-2026-V1` have implemented modules and automated verification suites:

- **Hermes Cognitive Co-Processor** (`hermes/src/`): FastAPI `/v1/chat/completions`, Three-Layer Argopuro Terroir Defense, slot extraction, catalog loader, and SQLite FTS5 `SessionDB`.
- **Cloudflare Workers** ([workers/src/](../../workers/src/)): EMVCo dynamic QRIS mutator (`qris`), stateless A4 PDF invoice generator (`pdf`), and `postal-mime` settlement parser (`email-ingest`).
- **Atomic Redis Lua Controls** ([scripts/lua/](../../scripts/lua/)): `reserve_stock.lua`, `alloc_paycode.lua`, `release_paycode.lua`, and `rollback_order.lua` using integer-gram arithmetic and CAS status guards.
- **n8n Workflows** ([workflows/](../../workflows/)): `wf01-ingress.json` through `wf06-expiry-rollback.json` (`active: false` in Git, `<= 25` nodes each, passing `n8n-lint` and contract tests).

### 3.2 Carried Runtime Gaps

Milestone 1 verified components in isolation and via Miniflare/ephemeral Redis (`16379`). Containerizing `hermes`, running a live `n8n` container wired to `hermes` and `redis`, and deploying Workers to Cloudflare edge are intentionally scoped to Milestone 2.

---

## 4. Milestone 2: Pre-Production (Local Full-Stack + Cloudflare Staging)

### 4.1 Container Topology (`docker-compose.preprod.yml`)

Keep [docker-compose.dev.yml](../../docker-compose.dev.yml) minimal for fast `L3`/`L4` test runs. Introduce two new runtime artifacts in Milestone 2:

1. **`hermes/Dockerfile`**: Multi-stage Python image running `uvicorn` on `0.0.0.0:8642` inside `rkb_internal` without dev/agent dependencies.
2. **`docker-compose.preprod.yml`**: Orchestrates four services sharing `rkb_internal` (`172.28.10.0/24`), serving as the direct structural template for `docker-compose.prod.yml`:
   - `cloudflared`: Outbound QUIC tunnel (`UDP/7844`) terminating webhook traffic to `n8n:5678` (`128M` memory limit).
   - `n8n`: Ingress gateway master with `N8N_PROXY_HOPS=1`, Redis idempotency access, and active `WF-01`..`WF-06` (`1280M` limit).
   - `hermes`: Cognitive co-processor reaching host 9router via `extra_hosts: ["host.docker.internal:host-gateway"]` (`1024M` limit).
   - `redis`: `redis:7.2-alpine` with `--appendonly yes` and `--maxmemory-policy noeviction` (`128M` limit).

### 4.2 LLM Router Configuration

Configure `hermes` strictly through environment variables (`ROUTER_BASE_URL`, `ROUTER_API_KEY`, `ROUTER_MODEL`) so switching between Pre-Production and Production requires zero code changes. In Pre-Production, point `ROUTER_BASE_URL` to `http://host.docker.internal:20128/v1` (9router) with the exact model identifier registered in 9router (such as `gemini 4 hydrogen low` or `gemini hydrogen low`).

### 4.3 Cloudflare Workers Pre-Production (`env.preprod`) and Settlement (`ADR-0002`)

Extend Wrangler configurations under [workers/src/](../../workers/src/) (`qris` and `pdf`) with an `env.preprod` block:

- Deploy `qris` and `pdf` to isolated `*-preprod.*.workers.dev` subdomains (or dedicated preprod routes).
- Provision independent pre-production secrets (`SETTLEMENT_SECRET` / `QRIS_API_SECRET`, `INVOICE_API_SECRET`) via `wrangler secret put --env preprod`.
- Per [ADR-0002](../adr/0002-macrodroid-realtime-settlement.md), **`workers/src/email-ingest` `env.preprod` deployment is deferred** because Airpay Shopee Partner delivers 1x/day EOD summary emails rather than real-time notifications. Real-time settlement runs directly from MacroDroid on the merchant Android POS to `WF-04` (`POST /webhook/settlement-matching` with `x-settlement-secret`), backed by an `ADMIN_CHAT_ID`-restricted Telegram manual fallback.

### 4.4 Google Sheets Staging SSOT

Provision a dedicated **Staging Spreadsheet** containing `Katalog_Kopi` and `Pesanan_B2B` tabs matching the canonical schema. Authenticate via a Google Service Account JSON key file mounted read-only into `n8n` (and `hermes` if direct read is enabled), excluded from Git via `.gitignore`.

### 4.5 Milestone 2 Exit Criteria

Milestone 2 closes only when both gates pass:

1. **Live Telegram E2E Cycle**: One complete order executed through a real Telegram Test Bot (`WF-01` -> `WF-02` -> `hermes` -> `reserve_stock.lua` -> `alloc_paycode.lua` -> QRIS `env.preprod` Worker -> MacroDroid `WF-04` settlement or `ADMIN_CHAT_ID` fallback -> `Pesanan_B2B` update -> `pdf` `env.preprod` Worker -> Telegram `sendDocument` + optional SMTP).
2. **`k6` SLA Smoke Benchmark**: Measured P99 latency confirms `< 50 ms` Fast-Acknowledge Ingress ACK and `< 200 ms` PDF compilation.

---

## 5. Milestone 3: Production (VPS Cutover & Hardening)

### 5.1 VPS Sizing and Zero-Trust Network Posture

- **Host**: Single unmanaged VPS (`2 vCPU / 4 GB RAM`, Ubuntu 24.04 LTS Minimal) with a `4 GB` `/swapfile` (`vm.swappiness=10`).
- **Host Firewall (`ufw`)**: Drop 100% of inbound traffic on ports `80`, `443`, `5678`, `6379`, and `8642`. All external ingress enters solely through `cloudflared` outbound QUIC (`UDP/7844`).
- **Docker Bindings**: Never publish internal service ports (`5678`, `6379`, `8642`) on `0.0.0.0`. Keep inter-service traffic on `rkb_internal`.
- **Memory Budget**: Total container limits remain below `50%` of host RAM (`~1,760 MB` peak across `cloudflared`, `redis`, `n8n`, and `hermes`).

### 5.2 Production Cutover Controls

- **LLM Routing**: Switch `ROUTER_BASE_URL` to `https://router.classai.id/v1` and configure `GEMINI_API_KEY` for Tier 2 fallback.
- **Secret Rotation**: Generate fresh cryptographically random values for `TELEGRAM_WEBHOOK_SECRET`, `SETTLEMENT_SECRET`, `INVOICE_API_SECRET`, and `N8N_ENCRYPTION_KEY` in `.env.prod`.
- **Cloudflare Edge & Settlement**: Deploy `qris` and `pdf` to production routes, keep MacroDroid Android POS pointing to production `WF-04` (`POST /webhook/settlement-matching`) with `ADMIN_CHAT_ID` manual fallback active, and optionally bind `email-ingest` for EOD audit/reconciliation (`ADR-0002`).
- **Persistence & Recovery**: Enable Redis AOF (`appendonly yes`), verify `noeviction`, and schedule periodic offsite backups of Redis AOF and n8n workflow/credential exports.

---

## 6. Hybrid SDD Governance Strategy for Subsequent Phases

When planning implementation sessions for Milestone 2 and Milestone 3, follow a **hybrid SDD lifecycle** rather than duplicating existing specifications:

1. **Re-open Living Features** (`.scratch/<existing-slug>/`): Use for changes that harden or wire existing PRD features (for example, updating `workflows/wf01`–`wf06` credential bindings or adding `env.preprod` to `dynamic-qris`, `pdf-compilation`, and `settlement-matching`). Re-opening preserves `US-NN -> TECH-XXX -> living spec` traceability.
2. **Define New Cross-Cutting Features** (`.scratch/<new-slug>/`): Use only for infrastructure that spans multiple bounded contexts and has no single existing feature home:
   - `preprod-runtime`: `hermes/Dockerfile`, `docker-compose.preprod.yml`, `.env.example` completion, `k6` SLA scripts.
   - `prod-cutover`: `docker-compose.prod.yml`, VPS hardening scripts, backup automation, production cutover checklist.
3. **One-Way Door Gate**: Any ticket touching `scripts/lua/**`, `docker-compose*.yml`, `workers/**`, `workflows/**`, or `hermes/**` requires explicit `[One-Way Door]` human approval in its `TECH-XXX` dossier before Stage 4 execution.

---

## 7. Environment Variable Matrix Across Milestones

| Variable | Milestone 1 (Dev) | Milestone 2 (Pre-Prod) | Milestone 3 (Prod) |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | `development` | `staging` | `production` |
| `ROUTER_BASE_URL` | `http://host.docker.internal:20128/v1` | `http://host.docker.internal:20128/v1` | `https://router.classai.id/v1` |
| `ROUTER_MODEL` | `gemini hydrogen low` | `gemini 4 hydrogen low` (9router ID) | Production router model ID |
| `GEMINI_API_KEY` | Empty (optional) | Empty or staging key | Required (Tier 2 fallback) |
| `TELEGRAM_API_BASE` | `http://127.0.0.1:8081` | `https://api.telegram.org` | `https://api.telegram.org` |
| `TELEGRAM_BOT_TOKEN` | Dummy / mock | Staging test bot token | Public production bot token |
| `REDIS_URL` | `redis://127.0.0.1:6379` | `redis://redis:6379` | `redis://redis:6379` |
| `GOOGLE_SHEETS_SPREADSHEET_ID` | Empty (mocked) | Staging Spreadsheet ID | Production Spreadsheet ID |
| `CLOUDFLARE_TUNNEL_TOKEN` | Not used (`dev-tunnel.sh`) | Staging tunnel token | Production tunnel token |
| `SETTLEMENT_SECRET` / `INVOICE_API_SECRET` | Local test secret | Wrangler `env.preprod` secret | Rotated production secret |
