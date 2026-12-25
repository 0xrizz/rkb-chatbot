---
id: TECH-011
title: "Pre-Production Runtime, Container Topology, WF-03/WF-07 Hygiene & k6 SLA Gate"
status: accepted
feature_slug: preprod-runtime
last_updated: 2026-12-25
supersedes: [TECH-001, TECH-012, TECH-013]
---

# TECH-011: Pre-Production Runtime, Container Topology, `WF-03`/`WF-07` Hygiene & `k6` SLA Gate

> **[One-Way Door]:** Governs `docker-compose*.yml`, `workflows/**`, `hermes/**`, and `scripts/**` (`ONE_WAY_DOOR_GLOBS`). `tests/e2e/**` is protected by `evaluateTestsE2eLock` (`architect` / `planner` only).
>
> **Note:** Consolidates `TECH-001`, `preprod-runtime/TECH-012`, and `TECH-013` (resolving the `TECH-012` ID collision with `bot-telegram`). Obsolete FastAPI `hermes/src/api/app.py` references and dead forensic research citations have been removed; see [`TECH-009-hermes-wire-cb-and-observability.md`](../../bot-telegram/dossiers/TECH-009-hermes-wire-cb-and-observability.md) for `/opt/rkb-hermes` volume isolation and live `hermes/config.yaml` timeout alignment.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Provisions the isolated pre-production container stack (`docker-compose.preprod.yml`), secret hygiene (`.gitignore`, `.env.example`, `.env.preprod.example`), `WF-01`..`WF-08` `$env.*` parameterization, `WF-03` declarative credential bindings, n8n SQLite `workflow_entity` hygiene, `WF-07` bounded timeout/422 attribution, Staging Google Sheets SSOT, live Telegram E2E (`tests/e2e/rkb-preprod-e2e.test.ts`), and `k6 0.57.0` SLA gate (`scripts/k6/preprod-sla.js`).
- **Explicit Non-Goals (with Rationale):**
  - **Real-Time `email-ingest` Deployment:** Deferred per `ADR-0002` (Airpay batches settlement emails); preprod uses MacroDroid `WF-04` + `ADMIN_CHAT_ID` manual fallback.
  - **Enabling `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all` Permanently:** Increases SQLite contention; deterministic `422` failing-node attribution in `WF-07` replaces execution bloat.
  - **Production Bot / Sheet Access:** Violates Staging SSOT isolation.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG_TEST["Telegram Test Bot (@BotFather)"]
        POS["Android POS (MacroDroid / Shopee Partner)"]
        K6["k6 0.57.0 Load Runner"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway & Workers (env.preprod)"]
        CF_TUNNEL["cloudflared (cloudflare/cloudflared:2026.11.0)"]
        BOT["rkb-bot-preprod (:3000)"]
        QRIS_W["rkb-qris-worker-preprod (< 10 ms CPU)"]
        PDF_W["rkb-pdf-worker-preprod (p95 < 200 ms)"]
        SHEETS[("Staging Google Sheets (Katalog_Kopi :ro, Pesanan_B2B)")]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        N8N["rkb-n8n-preprod (:5678, N8N_PROXY_HOPS=1)"]
        RUNNERS["rkb-n8n-runners-preprod (n8nio/runners:3.6.8)"]
        REDIS[("rkb-redis-preprod (7.2-alpine, noeviction + AOF)")]
        HERMES["rkb-hermes-preprod (nousresearch/hermes-agent:v0.23.6, :8642)"]
    end

    TG_TEST --> CF_TUNNEL --> BOT
    POS -->|"POST /webhook/settlement-matching"| CF_TUNNEL --> N8N
    K6 -->|"Pola A Burst + Unique update_id"| CF_TUNNEL
    N8N --- RUNNERS
    N8N --> REDIS
    N8N --> HERMES
    BOT --> REDIS
    BOT --> HERMES
    N8N --> QRIS_W
    N8N --> PDF_W
    N8N -->|"SA JSON (:ro /run/secrets/google-sa.json)"| SHEETS
```

## 2. Architecture Decisions (MADR 4.0)

1. **Dedicated `docker-compose.preprod.yml` (Zero `tg-mock`):**
   - `redis` (`rkb-redis-preprod`, `redis:7.2-alpine`, `--save "" --appendonly yes --maxmemory 128mb --maxmemory-policy noeviction`, network alias `rkb-redis`): attached strictly to `rkb_internal`, zero published host ports.
   - `hermes` (`rkb-hermes-preprod`, `nousresearch/hermes-agent:v0.23.6`): attached to `rkb_internal` + `rkb_preprod_egress` (with `extra_hosts: host.docker.internal:host-gateway`), zero published host ports, `HERMES_HOME=/opt/rkb-hermes`, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` on `rkb_preprod_hermes_data`.
   - `n8n` (`rkb-n8n-preprod`): `N8N_PROXY_HOPS=1`, `N8N_WEBHOOK_URL=${N8N_WEBHOOK_URL}`, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `GENERIC_TIMEZONE: Asia/Jakarta`, `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE=336`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000`, `:ro` mount `${GOOGLE_SERVICE_ACCOUNT_FILE:-./secrets/google-sa-staging.json}:/run/secrets/google-sa.json:ro`.
   - `n8n-runners` (`rkb-n8n-runners-preprod`, `n8nio/runners:3.6.8`, `rkb_internal`), `bot` (`rkb-bot-preprod`, built from `./bot`, `rkb_internal` + `rkb_preprod_egress`), `cloudflared` (`cloudflare/cloudflared:2026.11.0`).
2. **Secret Hygiene & Env Parity:**
   - `.gitignore` excludes `secrets/`, `*-sa*.json`, `*service-account*.json`, `google-sa*.json`.
   - Both `.env.example` and `.env.preprod.example` declare `ADMIN_CHAT_ID`, `QRIS_WORKER_URL`, `PDF_WORKER_URL`, and `ROUTER_MODEL=gemini-combo`.
3. **Single Canonical Workflow Set (`WF-01`..`WF-08`) & `WF-03` Bindings:**
   - All 8 workflows remain `active: false` in git, `<= 25` nodes, with explicit `settings.executionTimeout` (`30`–`60`s) and `$env.*` expressions.
   - `WF-03` declares `rkb-refresh-auth` (`httpHeaderAuth`), `rkb-redis-prod` / `rkb-redis-preprod` (`redis`), and `rkb-google-sheets-sa` (`googleApi`). Normalizes comma decimals to finite JS numbers and enforces the canonical 9-SKU contract (`RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`, `RKB-ARG-TESTER` as the 9th QA SKU) per [`TECH-021-catalog-discovery.md`](../../catalog-discovery/dossiers/TECH-021-catalog-discovery.md). `cache:katalog_kopi` TTL `EX 300`.
4. **n8n SQLite Hygiene & `WF-07` Timeout Attribution:**
   - `workflow_entity` MUST hold exactly 8 canonical active rows (zero corrupted JSON, zero duplicate `active=0` rows); Redis `stock:{sku}` keys are seeded via `SET stock:{sku} <fixed2> NX` for active SKUs in the canonical 9-SKU contract (including `RKB-ARG-TESTER`, per [`TECH-021`](../../catalog-discovery/dossiers/TECH-021-catalog-discovery.md)).
   - `WF-07` `Append Pesanan_B2B` sets `options.timeout: 10000`, `retryOnFail: true`, `maxTries: 2`, `waitBetweenTries: 5000`; `Respond 422 Checkout Error` surfaces failing node attribution (`{ ok: false, status: "ERROR", order_id?, failing_node?, error }`).
5. **Staging Sheets SSOT & `ADR-0002` Settlement:**
   - Dedicated Staging SA (`:ro` mount) holds `Viewer`-only on `KATALOG_KOPI_DOC_ID` (Zero-Write SSOT) and `Editor` strictly on Staging `PESANAN_B2B_DOC_ID`.
   - Live E2E verifies MacroDroid `WF-04` (`x-settlement-secret` via `timingSafeEqual`, `sp-{trx_id}`) and `ADMIN_CHAT_ID` manual fallback.
6. **`k6 0.57.0` SLA Gate (`scripts/k6/preprod-sla.js`):**
   - `http_req_duration{endpoint:pola_a_ack}: ["p(99)<50"]`
   - `http_req_duration{endpoint:pdf_generate}: ["p(95)<200"]`
   - `http_req_failed: ["rate<0.01"]`
   - Unique `updateId = 1000000000 + __VU * 100000 + __ITER` signed with `X-Telegram-Bot-Api-Secret-Token`.
   - `handleSummary` writes machine-readable JSON (`scripts/k6/preprod-sla-summary.json`).

## 3. Interface & Schema Contracts

### 3.1 Workflow `$env.*` Parameterization Map

- `TELEGRAM_API_BASE` & `TELEGRAM_BOT_TOKEN` (`WF-02`, `WF-05`, `WF-06`)
- `TELEGRAM_WEBHOOK_SECRET` (`WF-01`, `k6`)
- `ADMIN_CHAT_ID` (`WF-03`, manual settlement fallback)
- `SETTLEMENT_SECRET` (`WF-04`, `WF-02` QRIS Worker call)
- `QRIS_WORKER_URL` (`WF-02` -> `${QRIS_WORKER_URL}/qris/generate`)
- `PDF_WORKER_URL` & `INVOICE_API_SECRET` (`WF-05` -> `${PDF_WORKER_URL}/invoice/generate`)
- `SMTP_API_KEY` (`WF-05`)
- `KATALOG_KOPI_DOC_ID` (`WF-03`, read-only) & `PESANAN_B2B_DOC_ID` (`WF-04`, `WF-06`)

### 3.2 `Wf07CheckoutErrorResponse` & `PreprodSlaGateResult`

```typescript
export interface Wf07CheckoutErrorResponse {
  readonly ok: false;
  readonly status: "ERROR";
  readonly order_id?: string;
  readonly failing_node?: string;
  readonly error: string;
}

export interface PreprodSlaGateResult {
  readonly runId: string;
  readonly polaAP99Ms: number;   // < 50
  readonly pdfP95Ms: number;     // < 200
  readonly errorRate: number;    // < 0.01
  readonly settlementPath: "macrodroid_wf04" | "admin_chat_fallback";
  readonly passed: boolean;
}
```

## 4. Security & Failure Modes

| Failure Mode / Threat | Mitigation |
| :--- | :--- |
| Public exposure of `redis` or `hermes` | Zero published host ports; `redis` strictly on `rkb_internal` |
| SA JSON or `.env.preprod` committed | `.gitignore` exclusions + `:ro` container mount + `lint:security` |
| `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` breaks `$env.*` | Lock `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` in Compose |
| `WF-07` Google Sheets hang (`> 50 s`) | `timeout: 10000`, `maxTries: 2`, `executionTimeout: 45`, `422` failing-node attribution |
| Unbounded n8n execution DB | `EXECUTIONS_DATA_PRUNE=true` + Redis `128mb` `noeviction` |
| Write attempt to `Katalog_Kopi` | Drive ACL `Viewer`-only on Staging SA |
| MacroDroid phone offline | `ADMIN_CHAT_ID` manual settlement fallback (`ADR-0002`) |

## 5. Normative Invariants & Verification Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer |
| :--- | :--- | :--- |
| **INV-PRE-01** | `redis` MUST attach only to `rkb_internal` (`noeviction` + AOF, zero ports); `hermes` (`HERMES_HOME=/opt/rkb-hermes`) MUST attach to `rkb_internal` + `rkb_preprod_egress` (zero ports); `tg-mock` MUST be absent; `n8n` MUST mount SA JSON `:ro`. | `L0` (`mise run lint:containers`) |
| **INV-PRE-02** | `.gitignore` MUST exclude `secrets/` and SA JSON patterns; `.env.example` and `.env.preprod.example` MUST define `ADMIN_CHAT_ID`, `QRIS_WORKER_URL`, `PDF_WORKER_URL`, and `ROUTER_MODEL=gemini-combo`. | `L0` (`lint:security` + env audit) |
| **INV-PRE-03** | `WF-01`..`WF-08` MUST stay `active: false`, `<= 25` nodes, with `executionTimeout` (`30`–`60`s) and `$env.*` expressions; `WF-03` MUST declare `rkb-refresh-auth`, Redis credential, and `rkb-google-sheets-sa`, normalize comma decimals, and validate the canonical 9 SKUs (including `RKB-ARG-TESTER`, per [`TECH-021`](../../catalog-discovery/dossiers/TECH-021-catalog-discovery.md)). | `L0` / `L1` (`validate:workflows:deep`, `workflows/tests/catalog.test.ts`) |
| **INV-PRE-04** | `rkb-n8n-preprod` `workflow_entity` MUST hold 8 clean active rows (zero corrupted/duplicate `active=0` rows); `WF-07` `Append Pesanan_B2B` MUST bound timeout (`10000 ms`, `maxTries: 2`) and attribute failing nodes on `422`. | SQLite audit + `L4` (`tests/e2e/rkb-preprod-e2e.test.ts`) |
| **INV-PRE-05** | `k6 0.57.0` (`scripts/k6/preprod-sla.js`) MUST enforce `pola_a_ack p(99)<50`, `pdf_generate p(95)<200`, and `http_req_failed rate<0.01` with unique signed `update_id` payloads and JSON summary output. | `L3` (`k6 run scripts/k6/preprod-sla.js`) |
