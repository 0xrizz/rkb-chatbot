---
title: "Pre-Production Runtime, Container Topology, and SLA Gate Specification"
feature_slug: preprod-runtime
target: rkb-chatbot
tier: macro
bounded_context: preprod-runtime
prd_ref: "PRD.md#us-01-preprod-runtime"
approved_dossiers:
  - TECH-001-preprod-e2e-readiness.md
  - TECH-012-preprod-container-topology.md
  - TECH-013-preprod-sla-and-e2e-gate.md
status: living
author: architect
created_date: 2026-12-02
version: 1.0.2
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-25
---
# Living Spec: Pre-Production Runtime, Container Topology, and SLA Gate

## 1. Purpose & Architecture Overview

Provision an isolated, reproducible pre-production container runtime (`docker-compose.preprod.yml`), parameterize `WF-01`..`WF-08` for Staging Google Sheets and Edge Workers, and enforce automated `k6` SLA and live E2E gates (`tests/e2e/rkb-preprod-e2e.test.ts`).

- **Compose Stack (`docker-compose.preprod.yml`)**: Runs `redis` (`rkb-redis-preprod`, `maxmemory-policy noeviction`, `appendonly yes`, exclusively on `rkb_internal`), `hermes` (`rkb-hermes-preprod`), `n8n` (`rkb-n8n-preprod`, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `:ro` mount of `${GOOGLE_SERVICE_ACCOUNT_FILE:-./secrets/google-sa-staging.json}:/run/secrets/google-sa.json:ro`), `n8n-runners` (`rkb-n8n-runners-preprod`, `n8nio/runners:3.6.8`, `rkb_internal`), `bot` (`rkb-bot-preprod`, built from `./bot`, `rkb_internal` + `rkb_preprod_egress`), and `cloudflared` (`cloudflare/cloudflared:2026.11.0`). Zero `tg-mock` in `docker-compose.preprod.yml`; zero published host ports on `redis` or `hermes`.
- **Hermes Topology & Timeouts**: `hermes` attaches to `rkb_internal` and `rkb_preprod_egress` (with `extra_hosts: host.docker.internal:host-gateway` for `9router` and Exa MCP). Runs `nousresearch/hermes-agent:v0.23.6` with `HERMES_HOME=/opt/rkb-hermes` and `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` on `rkb_preprod_hermes_data` ([hermes-nousresearch](../hermes-nousresearch/spec.md)). `hermes/config.yaml` sets `request_timeout_seconds: 20` and `run_budget_seconds: 28`; `WF-02` `Call Hermes Coprocessor` uses `options.timeout: 45000`.
- **Secret Hygiene & Env Parity (`.gitignore`, `.env.example`, `.env.preprod.example`)**: Excludes `secrets/` and `google-sa*.json`. Both `.env.example` and `.env.preprod.example` define `ADMIN_CHAT_ID`, `QRIS_WORKER_URL`, `PDF_WORKER_URL`, and `ROUTER_MODEL=gemini-combo`.
- **Workflow Bounds & `WF-03` Bindings**: All 8 workflows (`WF-01`..`WF-08`) set `settings.executionTimeout` (`30`–`60`s), `active: false`, `<= 25` nodes. `WF-03` declares `rkb-refresh-auth` (`httpHeaderAuth`), `rkb-redis-prod` (`redis`, `"RKB Redis Prod"`), and `rkb-google-sheets-sa` (`googleApi`). `WF-07` `Append Pesanan_B2B` sets `options.timeout: 10000`, `retryOnFail: true`, `maxTries: 2`, `waitBetweenTries: 5000`, and `Respond 422 Checkout Error` surfaces failure attribution.
- **`k6` SLA Gate (`scripts/k6/preprod-sla.js`)**: Enforces `http_req_duration{endpoint:pola_a_ack}: ["p(99)<50"]`, `http_req_duration{endpoint:pdf_generate}: ["p(95)<200"]`, `http_req_failed: ["rate<0.01"]`, unique `updateId = 1000000000 + __VU * 100000 + __ITER`, and `handleSummary` JSON output (`scripts/k6/preprod-sla-summary.json`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Isolated Pre-Production Container Stack & Secret Hygiene
- **Actor**: `Platform Operator`
- **Acceptance Scenarios**:
  1. **Given** `docker-compose.preprod.yml` is inspected, **When** network and port bindings are checked, **Then** `redis` attaches strictly to `rkb_internal`, `hermes` attaches to `rkb_internal` + `rkb_preprod_egress` with zero published ports, `tg-mock` is absent, and `n8n` mounts Google SA JSON `:ro`.
  2. **Given** `.gitignore` and `.env*.example` are checked, **When** secret rules are audited, **Then** `secrets/` and `google-sa*.json` are ignored and `ROUTER_MODEL=gemini-combo` is aligned.

### Story 2 (P2): Parameterized `WF-01`..`WF-08` & Declarative `WF-03` Bindings
- **Actor**: `n8n Workflow Engine`
- **Acceptance Scenarios**:
  1. **Given** `WF-01`..`WF-08` are validated, **When** settings and expressions are inspected, **Then** all 8 workflows remain `active: false`, `<= 25` nodes, with explicit `executionTimeout` (`30`–`60`s) and `$env.*` resolution.
  2. **Given** `WF-03` is imported into n8n, **When** `Webhook Refresh Catalog`, `Set Catalog Cache EX 300`, and `Read Google Sheets Katalog_Kopi` are inspected, **Then** they bind `rkb-refresh-auth`, `rkb-redis-prod`, and `rkb-google-sheets-sa`.

### Story 3 (P3): Automated `k6` SLA & Live E2E Gate
- **Actor**: `Release Evaluator`
- **Acceptance Scenarios**:
  1. **Given** the pre-production stack is healthy, **When** `scripts/k6/preprod-sla.js` runs, **Then** `pola_a_ack` `p(99) < 50 ms`, `pdf_generate` `p(95) < 200 ms`, and `http_req_failed < 1%`.
  2. **Given** `tests/e2e/rkb-preprod-e2e.test.ts` runs against pre-production, **When** end-to-end checkout and settlement execute, **Then** dynamic QRIS and `LUNAS` A4 PDF invoice are delivered within SLA.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Pre-Production Container Topology & Secret Hygiene
`docker-compose.preprod.yml` SHALL run `redis` (`rkb_internal` only, `noeviction` + AOF), `hermes` (`rkb_internal` + `rkb_preprod_egress`, zero ports, `HERMES_HOME=/opt/rkb-hermes`, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`), `n8n` (`:ro` SA mount), `n8n-runners` (`rkb-n8n-runners-preprod`, `rkb_internal`), `bot` (`rkb-bot-preprod`, `rkb_internal` + `rkb_preprod_egress`), and `cloudflared`, with `.gitignore` excluding `secrets/` and `google-sa*.json`.

```gherkin
Scenario: Internal services remain isolated without published ports
  Given docker-compose.preprod.yml is loaded
  When the network and port bindings for hermes and redis are inspected
  Then redis attaches only to rkb_internal with maxmemory-policy noeviction and appendonly yes
  And hermes attaches to rkb_internal and rkb_preprod_egress with zero published host ports
  And secrets/ and google-sa*.json are excluded from git tracking
```

### Requirement: [REQ-002] `WF-01`..`WF-08` Bounds, `WF-03` Bindings & `k6` SLA Gate
`WF-01`..`WF-08` SHALL remain `active: false`, `<= 25` nodes, and set `executionTimeout` (`30`–`60`s); `WF-03` SHALL declare `rkb-refresh-auth`, `rkb-redis-prod`, and `rkb-google-sheets-sa`; and `scripts/k6/preprod-sla.js` SHALL enforce `pola_a_ack p(99)<50` and `pdf_generate p(95)<200`.

```gherkin
Scenario: k6 SLA benchmark enforces Pola A and PDF thresholds
  Given the k6 pre-production SLA script targets Pola A ingress and PDF generation
  When the benchmark runs with unique synthetic update_id values
  Then thresholds require pola_a_ack p(99)<50, pdf_generate p(95)<200, and http_req_failed rate<0.01
  And handleSummary emits machine-readable JSON metrics
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `PreprodContainerStack` | `docker-compose.preprod.yml` | `booting -> healthy \| failed` | `redis` on `rkb_internal` only; SA JSON `:ro`; zero `tg-mock` |
| `PreprodSlaGateResult` | `scripts/k6/preprod-sla.js` | `running -> passed \| failed` | `pola_a_ack p(99) < 50 ms`, `pdf_generate p(95) < 200 ms` |

---

## 5. Success Criteria & Public Test Seams

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Hermes test suite & container static lint | `100%` pass, `0` lint errors | `mise run test:python` + `mise run lint:containers` |
| `SC-002` | Pola A & PDF preprod latency (`k6`) | `p(99) < 50 ms`, `p(95) < 200 ms` | `scripts/k6/preprod-sla.js` + `tests/e2e/rkb-preprod-e2e.test.ts` |

- **Owned Dossiers**:
  - [TECH-001-preprod-e2e-readiness.md](dossiers/TECH-001-preprod-e2e-readiness.md)
  - [TECH-012-preprod-container-topology.md](dossiers/TECH-012-preprod-container-topology.md)
  - [TECH-013-preprod-sla-and-e2e-gate.md](dossiers/TECH-013-preprod-sla-and-e2e-gate.md)
- **Cross-Spec References**:
  - [hermes-nousresearch](../hermes-nousresearch/spec.md) (Hermes container packaging, lockdown & plugins).
  - [TECH-028-live-qa-round2-fixes.md](../bot-telegram/dossiers/TECH-028-live-qa-round2-fixes.md) (Hermes `/opt/rkb-hermes` volume isolation & timeout alignment).
