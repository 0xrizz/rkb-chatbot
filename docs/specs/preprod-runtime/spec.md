---
title: "Pre-Production Runtime, Container Topology, and SLA Gate Draft Specification"
feature_slug: preprod-runtime
target: rkb-chatbot
tier: macro
bounded_context: preprod-runtime
prd_ref: "PRD.md#us-01-preprod-runtime"
approved_dossiers:
  - TECH-012
  - TECH-013
  - TECH-001-preprod-e2e-readiness
  - TECH-028
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-02
version: 1.0.1
verified_commit: 9aeb2005026483a548e328ace317778b676b8165
last_updated: 2026-12-05
---
# Living Spec: Pre-Production Runtime, Container Topology, and SLA Gate

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/preprod-runtime/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/preprod-runtime/spec.md` (`status: living`) via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature preprod-runtime --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Provision an isolated, reproducible pre-production container runtime for the Telegram chatbot stack, wiring Hermes to Redis and upstream LLM routing, parameterizing n8n workflows for Staging Google Sheets and Edge Workers, and enforcing automated `k6` SLA and live Telegram Test Bot E2E gates.

### Problem Statement
- **Trigger**: Advancing `rkb-chatbot` from local L3 mocked verification (`tg-mock`, dev compose) to a live pre-production environment with real Telegram webhooks, Staging Google Sheets, and Cloudflare Workers (`env.preprod`).
- **Current Behavior**: No pre-production Compose topology or Hermes container image exists, Hermes ignores `REDIS_URL`, `ROUTER_API_KEY`, and `ROUTER_MODEL` at startup, `.gitignore` does not exclude Service Account JSONs, and n8n workflows hardcode `tg-mock` and `rkb-pdf-worker:8787` literals.
- **Impact**: Hermes boots with `redis_client=None` (disabling catalog loading), secrets risk accidental git commits, and neither Pola A `< 50 ms` ingress ACK nor `< 200 ms` PDF compilation SLAs can be verified before production cutover.

### Proposed Solution
Define a dedicated pre-production Compose stack (`n8n`, `hermes`, `redis`, `cloudflared`) with `rkb_internal` (`172.28.10.0/24`, `internal: true`) isolation, build a locked `uv` Hermes image, wire Hermes startup environment variables with graceful unit-test fallback, harden `.gitignore` and `.env*` parity, parameterize `WF-01`..`WF-06` via `$env.*` against Staging Google Sheets (`:ro` SA mount), and gate pre-production readiness with `k6` (`0.57.0`) SLA thresholds and live Telegram Test Bot E2E checks.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Isolated Pre-Production Container Stack & Hermes Env Wiring
- **Actor**: `Platform Operator / Hermes Service`
- **Why this priority**: Core runtime prerequisite; without isolated `rkb_internal` networking, Redis AOF/noeviction, secret hygiene, and Hermes `REDIS_URL`/`ROUTER_API_KEY` wiring, no pre-production turn can execute.
- **Independent Test**: Lint the Compose and Dockerfile definitions (`mise run lint:containers`) and run Hermes unit tests (`mise run test:python`) verifying `create_app()` honors `REDIS_URL`, `ROUTER_API_KEY`, and `ROUTER_MODEL` while preserving `redis_client=None` unit-test injection.
- **Acceptance Scenarios**:
  1. **Given** `REDIS_URL`, `ROUTER_API_KEY`, and `ROUTER_MODEL` are configured in the container environment, **When** `hermes` starts via `uvicorn`, **Then** `create_app()` initializes Redis via `REDIS_URL`, executes `ping()`, and attaches `Authorization: Bearer` and `ROUTER_MODEL` to upstream LLM calls.
  2. **Given** `REDIS_URL` is unset and no `redis_client` is injected, **When** `create_app()` runs in unit tests, **Then** Hermes boots cleanly with `redis_client=None` without failing startup.
  3. **Given** `secrets/` or Service Account JSON credentials exist locally, **When** git status or container mounts are inspected, **Then** `.gitignore` excludes all secret files and `n8n` mounts the SA JSON read-only (`:ro`).

### Story 2 (P2): Parameterized n8n Workflows & Staging Google Sheets SSOT
- **Actor**: `n8n Workflow Engine / Staging Operator`
- **Why this priority**: Enables a single canonical workflow set (`WF-01`..`WF-06`) to run against both local `tg-mock` L3 and `env.preprod` Workers/Telegram without duplicating JSON files.
- **Independent Test**: Run `mise run validate:workflows:deep` and verify all six workflows remain `active: false`, `<= 25` nodes, and resolve URLs/secrets/Sheet IDs via `$env.*`.
- **Acceptance Scenarios**:
  1. **Given** `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` and `.env.preprod` variables are loaded, **When** `WF-01`..`WF-06` execute, **Then** Telegram, QRIS Worker, PDF Worker, and Staging Google Sheets endpoints resolve dynamically from `$env.*`.
  2. **Given** the Staging Service Account JSON is mounted read-only at `/run/secrets/google-sa.json`, **When** `WF-03` refreshes `Katalog_Kopi` and `WF-04`/`WF-06` update `Pesanan_B2B`, **Then** `Katalog_Kopi` remains strictly read-only while `Pesanan_B2B` records settlement state.

### Story 3 (P3): Automated k6 SLA & Live Telegram Test Bot E2E Gate
- **Actor**: `Release Evaluator / k6 Load Runner`
- **Why this priority**: Provides deterministic pre-cutover proof that Pola A ingress meets `p(99) < 50 ms` and PDF compilation meets `p(95) < 200 ms` under load.
- **Independent Test**: Execute the `k6` (`0.57.0`) SLA smoke script against the pre-production stack and assert exit code `0` with machine-readable JSON summary output.
- **Acceptance Scenarios**:
  1. **Given** the pre-production stack is healthy, **When** `k6` sends signed `POST /webhook/tg` requests with unique `update_id` values and `POST /invoice/generate` requests, **Then** `pola_a_ack` `p(99) < 50 ms`, `pdf_generate` `p(95) < 200 ms`, and `http_req_failed` `< 1%`.
  2. **Given** a live Telegram Test Bot and Staging `Pesanan_B2B` sheet, **When** an end-to-end checkout and `WF-04` MacroDroid settlement (or `ADMIN_CHAT_ID` fallback) runs, **Then** a dynamic QRIS and `LUNAS` A4 PDF invoice are delivered within SLA.

### Edge Cases & Unwanted Behavior
- **Unreachable Redis at Startup**: When `REDIS_URL` is non-empty in pre-production and `ping()` fails, Hermes MUST fail fast so the container healthcheck marks it unhealthy rather than serving requests without catalog data.
- **Duplicate `k6` `update_id` Skew**: `k6` MUST generate unique `update_id` values (`1000000000 + __VU * 100000 + __ITER`) so Redis `SET NX EX 900` exercises the full write path rather than short-circuiting on idempotency hits.
- **Accidental `tg-mock` Boot in Pre-Production**: `docker-compose.preprod.yml` MUST NOT define `tg-mock` or expose `hermes`/`redis` ports to the host.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-012-01] Pre-Production Container Topology and Network Isolation
The pre-production Compose runtime SHALL run `n8n`, `hermes`, `redis` (`rkb-redis`, `noeviction` + AOF), and `cloudflared` such that `hermes` and `redis` attach exclusively to `rkb_internal` (`172.28.10.0/24`, `internal: true`) with zero published host ports.

#### Scenario: Internal services remain isolated on rkb_internal
```gherkin
Background:
  Given the pre-production Compose configuration is loaded

Scenario: Internal services remain isolated on rkb_internal
  When the network and port bindings for hermes and redis are inspected
  Then both services attach only to rkb_internal with internal true
  And neither service publishes host ports
  And redis enforces maxmemory-policy noeviction with appendonly yes
```

### Requirement: [REQ-012-02] Hermes Environment-Driven Startup
When `REDIS_URL` is non-empty and no `redis_client` is injected, `create_app()` SHALL initialize Redis via `REDIS_URL`, execute `ping()` at startup, and forward `ROUTER_API_KEY` (`Authorization: Bearer`) and `ROUTER_MODEL` to upstream LLM requests; when `REDIS_URL` is unset, `create_app()` SHALL boot with `redis_client=None`.

#### Scenario: Hermes wires REDIS_URL and ROUTER_API_KEY when configured
```gherkin
Scenario: Hermes wires REDIS_URL and ROUTER_API_KEY when configured
  Given REDIS_URL, ROUTER_API_KEY, and ROUTER_MODEL are set in the environment
  When create_app() initializes the FastAPI application
  Then it connects to Redis using REDIS_URL and executes ping()
  And outbound LLM requests include Authorization Bearer ROUTER_API_KEY and ROUTER_MODEL
```

### Requirement: [REQ-012-03] Secret Hygiene and Env Example Parity
The repository `.gitignore` SHALL exclude `secrets/` and Service Account JSON patterns, `.env.example` and `.env.preprod.example` SHALL define `ADMIN_CHAT_ID`, `QRIS_WORKER_URL`, `PDF_WORKER_URL`, and `ROUTER_MODEL=gemini 4 hydrogen low`, and `n8n` SHALL mount the Google SA JSON read-only (`:ro`).

#### Scenario: Secret files are ignored and env examples align
```gherkin
Scenario: Secret files are ignored and env examples align
  Given a Service Account credential file exists under secrets/
  When gitignore rules and env example templates are checked
  Then secrets/ and google-sa*.json are excluded from git tracking
  And .env.example and .env.preprod.example both define ADMIN_CHAT_ID, QRIS_WORKER_URL, PDF_WORKER_URL, and ROUTER_MODEL
```

### Requirement: [REQ-013-01] Workflow Env Parameterization and Staging Sheets SSOT
The six n8n workflows (`WF-01`..`WF-06`, `active: false`, `<= 25` nodes) SHALL resolve Telegram, Worker, secret, and Staging Google Sheet IDs via `$env.*` expressions, keeping `Katalog_Kopi` strictly read-only.

#### Scenario: Workflows resolve endpoints and secrets via environment variables
```gherkin
Scenario: Workflows resolve endpoints and secrets via environment variables
  Given WF-01 through WF-06 are validated against the workflow schema
  When node URLs, auth headers, and Google Sheet document IDs are inspected
  Then all six workflows remain active false with at most 25 nodes
  And all environment-specific endpoints and secrets reference $env.*
```

### Requirement: [REQ-013-02] Pre-Production k6 SLA and E2E Gate
When the `k6` (`0.57.0`) SLA smoke benchmark executes against pre-production ingress and PDF endpoints, it SHALL enforce `pola_a_ack` `p(99) < 50 ms`, `pdf_generate` `p(95) < 200 ms`, and `http_req_failed < 0.01`, emitting a machine-readable JSON summary.

#### Scenario: k6 SLA benchmark enforces Pola A and PDF thresholds
```gherkin
Scenario: k6 SLA benchmark enforces Pola A and PDF thresholds
  Given the k6 pre-production SLA script targets Pola A ingress and PDF generation
  When the benchmark runs with unique synthetic update_id values
  Then thresholds require pola_a_ack p(99)<50, pdf_generate p(95)<200, and http_req_failed rate<0.01
  And handleSummary emits machine-readable JSON metrics
```

### Requirement: [REQ-001-01] Declarative `WF-03` Credential Bindings
When `WF-03` is imported into n8n, it SHALL declare explicit `rkb-refresh-auth` (`httpHeaderAuth`) and `rkb-redis-preprod` (`redis`) credential bindings so webhook auth and Redis caching operate deterministically without manual UI binding.

#### Scenario: Declarative WF-03 credential bindings survive clean import
```gherkin
Scenario: Declarative WF-03 credential bindings survive clean import
  Given the updated WF-03 workflow definition is imported and activated in n8n
  When an authorized POST /webhook/refresh_catalog request arrives with X-Settlement-Secret
  Then n8n authenticates the request using rkb-refresh-auth
  And WF-03 writes cache:katalog_kopi with EX 300 using rkb-redis-preprod
```

### Requirement: [REQ-001-02] `WF-01`..`WF-08` `executionTimeout` Bounds & `WF-07` `422` Failure Attribution
`WF-01`..`WF-08` SHALL enforce explicit `executionTimeout` bounds in `settings`, `WF-07` `Append Pesanan_B2B` SHALL enforce a bounded node timeout and retry cap, and `WF-07` `422` responses SHALL attribute the failing node and error reason even when `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`.

#### Scenario: WF-07 bounded failure attribution on downstream error
```gherkin
Scenario: WF-07 bounded failure attribution on downstream error
  Given WF-07 has explicit executionTimeout and bounded Append Pesanan_B2B timeout settings
  When a downstream node fails and triggers Compensate Rollback Order
  Then WF-07 completes rollback and responds with HTTP 422 within the bounded timeout
  And the 422 response error field identifies the failing node and error reason
```

### Requirement: [REQ-001-03] Pre-Prod SQLite (`workflow_entity`) & Redis (`stock:RKB-ARG-TESTER`) Hygiene
Pre-production `workflow_entity` SHALL contain zero corrupted rows and zero duplicate `active=0` rows for `WF-01`..`WF-08`, and pre-prod Redis SHALL contain zero stale `stock:RKB-ARG-TESTER` keys.

#### Scenario: Clean pre-production workflow and Redis keyspace state
```gherkin
Scenario: Clean pre-production workflow and Redis keyspace state
  Given a verified backup of the pre-production n8n SQLite database exists
  When corrupted and duplicate inactive workflow rows are removed and WF-03 is re-imported
  Then workflow_entity contains exactly one active row per canonical workflow WF-01 through WF-08
  And Redis contains only the 8 canonical stock keys without stock:RKB-ARG-TESTER
```

### Requirement: [REQ-028-03] Hermes `/opt/rkb-hermes` Volume Isolation & Timeout Alignment
Hermes SHALL set `HERMES_HOME=/opt/rkb-hermes` (outside `VOLUME /opt/data`) while keeping `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` on `rkb_preprod_hermes_data`, and SHALL enforce `run_budget_seconds: 14`, `request_timeout_seconds: 12`, and `api_max_retries: 0` inside `WF-02`'s `20s` HTTP timeout (`retryOnFail: false`).

#### Scenario: Hermes rebuild serves image-baked config and honors 14s run budget
```gherkin
Scenario: Hermes rebuild serves image-baked config and honors 14s run budget
  Given HERMES_HOME is /opt/rkb-hermes and rkb_memory.db is mounted at /opt/data/memory
  When Hermes container is rebuilt and invoked by WF-02
  Then image-baked plugins, config.yaml, and wiki.db remain active without anonymous volume shadowing
  And Hermes completes or aborts within 14s inside WF-02's 20s timeout
```

## MODIFIED Requirements
None.

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `PreprodContainerStack` | `compose_project` | `booting -> healthy \| failed` | `hermes` and `redis` attach only to `rkb_internal` (`172.28.10.0/24`); SA JSON mounted `:ro` |
| `PreprodSlaGateResult` | `run_id` | `running -> passed \| failed` | `pola_a_ack p(99) < 50 ms`, `pdf_generate p(95) < 200 ms`, `http_req_failed < 1%` |

### State Transition Guardrails
- **Monotonic Fail-Closed Startup**: If `REDIS_URL` is configured and `ping()` fails, Hermes MUST exit non-zero rather than silently degrading in pre-production.
- **Zero-Write Catalog SSOT**: Staging `Katalog_Kopi` MUST remain read-only (`Viewer` SA permission) across all workflows.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Hermes env & unit test suite | `100%` pass, `0` regressions | `mise run test:python` |
| `SC-002` | Container & Compose static lint | `0` errors (`hadolint` / compose check) | `mise run lint:containers` |
| `SC-003` | Pola A Ingress ACK latency (`k6`) | `p(99) < 50 ms`, error `< 1%` | `scripts/k6/preprod-sla.js` (`L3`/`L4`) |
| `SC-004` | PDF Worker preprod latency (`k6`) | `p(95) < 200 ms` | `scripts/k6/preprod-sla.js` (`L3`/`L4`) |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers (`[One-Way Door]`):**
  - `dossiers/TECH-012-preprod-container-topology.md` — `docker-compose.preprod.yml`, `hermes/Dockerfile` (`uv.lock`), `hermes/src/api/app.py` env wiring, and secret hygiene.
  - `dossiers/TECH-013-preprod-sla-and-e2e-gate.md` — `$env.*` parameterization across `WF-01`..`WF-06`, Staging Google Sheets SSOT, `k6` (`0.57.0`) SLA gate, and live Telegram Test Bot E2E.
  - `dossiers/TECH-001-preprod-e2e-readiness.md` — Declarative `WF-03` credential bindings (`rkb-refresh-auth`, `rkb-redis-preprod`), `WF-01`..`WF-08` `executionTimeout`, `WF-07` bounded timeout & `422` attribution, and SQLite/Redis hygiene.
  - `dossiers/TECH-028-live-qa-round2-fixes.md` — Hermes `/opt/rkb-hermes` volume isolation, bounded compaction, and `WF-02`/`Hermes` timeout alignment.
- **Bounded Surfaces Modified:**
  - Container & Env Hygiene (`docker-compose.preprod.yml`, `.gitignore`, `.env.example`, `.env.preprod.example`).
  - Hermes Packaging & Startup (`hermes/Dockerfile`, `hermes/uv.lock`, `hermes/src/api/app.py`).
  - Workflow Parameterization & SLA Gate (`workflows/wf01`..`wf06`, `scripts/k6/preprod-sla.js`, `.mise.toml`, `tests/e2e/preprod/`).
- **Public-Seam Testing Decisions:**
  - Verify Hermes env wiring through `create_app()` FastAPI `TestClient` (`hermes/tests/test_app_env.py`), container syntax via `mise run lint:containers`, and SLA thresholds via `scripts/k6/preprod-sla.js`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `uv` (`0.6.2`) generates a reproducible `hermes/uv.lock` without adding agent tooling to `hermes/pyproject.toml`.
- `cloudflared` tunnel tokens and Staging Google Sheets IDs are provisioned out-of-band in `.env.preprod` and `secrets/`.

### Open Clarifications (Strictly <= 3 Markers)
None; all open questions (`TECH-012` `Q-01`..`Q-04`, `TECH-013` `Q-01`..`Q-03`) are resolved.

### Out of Scope
- Cloudflare Worker `env.preprod` configuration (`dynamic-qris` / `TECH-014` and `pdf-compilation` / `TECH-015`).
- Real-time `email-ingest` deployment (deferred per `ADR-0002`).
