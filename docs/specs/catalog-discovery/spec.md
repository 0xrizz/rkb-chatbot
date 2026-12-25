---
title: "Catalog Discovery Living Specification"
feature_slug: catalog-discovery
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-07"
approved_dossiers:
  - TECH-001-catalog-discovery.md
  - TECH-013-preprod-catalog-auto-refresh.md
  - TECH-018-catalog-preprod-wiring.md
  - TECH-023-wf03-stock-nx-seeding.md
  - TECH-053-catalog-prod-redis-credential.md
status: living
author: architect
created_date: 2026-12-02
version: 1.0.4
verified_commit: 534e7f65df4e594291f6842a732088b8f503d694
last_updated: 2026-12-25
---
# Living Spec: Catalog Discovery

---

## 1. Purpose & Problem Framing

### Capability Purpose
Expose an accurate, low-latency Argopuro coffee catalog to conversational turns by serving read-only product metadata from a Redis JSON cache (`cache:katalog_kopi`, `EX 300`) and reading live inventory from dedicated numeric `stock:{sku}` keys, while shielding Google Sheets from chat-turn quota exhaustion and keeping `WF-03` cache refreshes bound to the production Redis credential (`rkb-redis-prod`).

### Problem Framing & Resolution Summary
- **Sheets Quota Isolation & Preprod Wiring (`TECH-001`, `TECH-013`, `TECH-018`, `TECH-023`)**: Querying Google Sheets per chat turn exhausts API read quotas, and early `/refresh_catalog` drafts hardcoded `'RKB_ADMIN_CHAT_ID'`, `'KATALOG_KOPI_DOC_ID'`, and `'rkb-redis'` without a `googleApi` Service Account credential. Resolved by moving Google Sheets reads into `WF-03` under `lock:refresh:katalog_kopi` (`NX PX 5000`), adding a 4-minute `Schedule Trigger` (`*/4 * * * *`), parameterizing `$env.*` + `rkb-google-sheets-sa` (`Viewer` IAM), and seeding missing `stock:{sku}` keys via `SET ... NX`.
- **Production Redis Credential Alignment (`TECH-053`)**: During production migration, `wf03-set-cache` (`Set Catalog Cache EX 300`) in `workflows/wf03-refresh-catalog.json` previously bound `rkb-redis-preprod` (`RKB Redis Preprod`). **Implemented State**: Live `workflows/wf03-refresh-catalog.json` (`23` nodes, `active: false`) already binds `wf03-set-cache` to `{ id: "rkb-redis-prod", name: "RKB Redis Prod" }` and retains `RKB-ARG-TESTER` as the 9th SKU (`8 canonical + 1 tester`).

### Implemented Architecture
n8n (`WF-03`) owns Google Sheets `Katalog_Kopi` reads via bound `rkb-google-sheets-sa` (`Viewer` IAM) and writes a validated JSON snapshot to `cache:katalog_kopi` (`EX 300`) via `rkb-redis-prod` (`RKB Redis Prod`) under a distributed refresh mutex (`lock:refresh:katalog_kopi`), seeding missing `stock:{sku}` keys via `NX`. All admin allowlist, spreadsheet ID, and Redis connection settings resolve via `$env.*` with local dev fallbacks. Hermes (`rkb_lookup_catalog`, `hermes/plugins/rkb_catalog/__init__.py:173`) reads `cache:katalog_kopi` in read-only mode on `rkb_internal`, performs a single-roundtrip `MGET stock:<SKU>` live-stock overlay failing closed to `0.0`, and filters by `status_aktif`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Read-Only Catalog Discovery & Active SKU Filtering
- **Actor**: `Hermes rkb_catalog Plugin` / `Telegram End User`
- **Why this priority**: Core customer-facing discovery flow; must serve accurate catalog and live stock with zero Google Sheets reads per chat turn.
- **Independent Test**: Execute `rkb_lookup_catalog` against a Redis instance seeded with `cache:katalog_kopi` and `stock:{sku}` keys and assert zero external Google Sheets HTTP calls.
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` contains `RKB-ARG-CIKAS` (`status_aktif: true`) and `RKB-ARG-HONEY` (`status_aktif: false`), **When** `rkb_lookup_catalog` runs, **Then** it returns `RKB-ARG-CIKAS` with live `stock:RKB-ARG-CIKAS` balance and omits `RKB-ARG-HONEY` with zero Google Sheets calls.
  2. **Given** `RKB-DRP-ASSORT` has `harga_100g_idr: 45000` and `null` for `harga_200g_idr` and `harga_1kg_idr`, **When** `rkb_lookup_catalog` formats the catalog, **Then** it advertises only the 100g pack without schema errors.
  3. **Given** `RKB-ARG-TAPAI` has `status_aktif: true` and `stock:RKB-ARG-TAPAI` is `0.0` (or missing), **When** `rkb_lookup_catalog` overlays live stock, **Then** it fails closed to `0.0` and excludes/marks it sold out without raising `ORIGIN_REJECTED`.

### Story 2 (P2): Authorized `/refresh_catalog`, Auto-Refresh & Production Redis Credential
- **Actor**: `Barista / Ops Admin` / `WF-03 Schedule Trigger`
- **Why this priority**: Keeps `cache:katalog_kopi` fresh in production using `rkb-redis-prod` without stampeding Google Sheets or granting write access to `Katalog_Kopi`.
- **Independent Test**: Validate `WF-03` workflow JSON structure, credential bindings, and unit-tested code nodes via `workflows/tests/catalog.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** an authorized admin matching `$env.ADMIN_CHAT_ID` (or the 4-minute `Schedule Trigger`), **When** `lock:refresh:katalog_kopi` is free, **Then** `WF-03` acquires the 5-second mutex, reads `$env.KATALOG_KOPI_DOC_ID` via `rkb-google-sheets-sa`, normalizes comma decimals, writes `cache:katalog_kopi` (`EX 300`) via `rkb-redis-prod`, seeds missing `stock:{sku}` via `NX`, and releases the lock.
  2. **Given** two concurrent `/refresh_catalog` commands arrive simultaneously, **When** both attempt `SET lock:refresh:katalog_kopi {token} NX PX 5000`, **Then** only the lock winner queries Google Sheets and the second caller receives HTTP `409` (`RKB_REFRESH_LOCKED`).

### Story 3 (P3): Malformed Sheet Row & Cold-Cache Resilience
- **Actor**: `Hermes Co-Processor` / `WF-03`
- **Why this priority**: Prevents upstream Google Sheets outages or malformed rows from corrupting the warm catalog cache or leaking refresh locks.
- **Independent Test**: Simulate Google Sheets `503` or invalid `cupping_score` / negative price in `WF-03` test harness and verify prior cache retention and token-checked Lua `DEL` lock release.
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` holds a valid snapshot and Google Sheets returns HTTP `503` or invalid rows (e.g., `harga_100g_idr: -500`), **When** `WF-03` executes, **Then** it aborts the overwrite, releases `lock:refresh:katalog_kopi`, preserves the prior `cache:katalog_kopi`, and returns HTTP `503` with `code: "RKB_CATALOG_UNAVAILABLE"` and `prior_cache_retained: true`.
  2. **Given** `cache:katalog_kopi` has expired and Google Sheets is unreachable, **When** a chat turn requests catalog discovery, **Then** Hermes returns a bounded service-degraded notice (`503` / fallback advisory) without crashing.

### Edge Cases & Unwanted Behavior
- **Duplicate / Concurrent Refresh**: Simultaneous `/refresh_catalog` requests or TTL-expiry stampedes contend on `lock:refresh:katalog_kopi` (`NX PX 5000`); loser returns `409 RKB_REFRESH_LOCKED`.
- **Dependency Unavailability**: Google Sheets `503` or `wf03-set-cache` error triggers `continueErrorOutput`, releases the mutex, and retains prior `cache:katalog_kopi`. If Redis is unreachable, Hermes and `/refresh_catalog` fail closed (`503`).
- **Malformed Payload**: Multi-comma or non-numeric `cupping_score`, unknown SKUs outside `ALLOWED_SKUS`, or unexpected JSON keys are rejected by `ConfigDict(extra="forbid")` before overwriting `cache:katalog_kopi`.
- **Missing Env Vars**: If `$env.ADMIN_CHAT_ID` / `$env.RKB_ADMIN_CHAT_ID` is unset (`N8N_BLOCK_ENV_ACCESS_IN_NODE=true`), the admin check fails closed (`403`) without touching Redis or Sheets.
- **Missing Stock Key**: Missing or invalid `stock:{sku}` fails closed to `0.0` kg in `rkb_lookup_catalog`.

---

## 3. Requirements (OpenSpec + EARS + Gherkin)

### Requirement: [REQ-001] Read-Only Catalog Discovery from Redis
While `cache:katalog_kopi` is present in Redis, Hermes SHALL serve catalog metadata exclusively from `cache:katalog_kopi` and read live stock from `stock:{sku}` without issuing Google Sheets API requests.

#### Scenario: Active SKU discovery overlays live stock without Sheets reads
```gherkin
Background:
  Given Redis holds cache:katalog_kopi with TTL 300s and live stock:{sku} keys
  And Hermes is isolated on rkb_internal without Google Sheets credentials

Scenario: Active SKU discovery overlays live stock without Sheets reads
  Given RKB-ARG-CIKAS has status_aktif true in cache:katalog_kopi and stock:RKB-ARG-CIKAS is "12.5"
  And RKB-ARG-HONEY has status_aktif false in cache:katalog_kopi
  When a client posts a catalog inquiry to POST /v1/chat/completions
  Then Hermes returns RKB-ARG-CIKAS with 12.5 kg availability
  And Hermes omits RKB-ARG-HONEY from recommendations
  And zero Google Sheets HTTP requests occur
```

### Requirement: [REQ-002] Nullable Drip Price Tiers & Canonical SKU Schema
The catalog schema SHALL accept the canonical `RKB-*` SKUs with `ConfigDict(extra="forbid")` and allow `null` for `harga_200g_idr` and `harga_1kg_idr` exclusively on `RKB-DRP-ASSORT`. *(Retains `RKB-ARG-TESTER` as 9th QA SKU per `TECH-053`.)*

#### Scenario: Drip multipack validates with nullable 200g and 1kg tiers
```gherkin
Scenario: Drip multipack validates with nullable 200g and 1kg tiers
  Given a catalog entry for RKB-DRP-ASSORT with harga_100g_idr 45000, harga_200g_idr null, and harga_1kg_idr null
  When Hermes validates the catalog payload using TerroirProductVO
  Then validation succeeds without raising a ValidationError
  And only the 100g tier is exposed for RKB-DRP-ASSORT
```

### Requirement: [REQ-003] Stampede-Safe `/refresh_catalog` Cache Population
When an authorized `/refresh_catalog` trigger executes in n8n, n8n SHALL acquire `lock:refresh:katalog_kopi`, validate every `Katalog_Kopi` row, and write `cache:katalog_kopi` with a 300-second TTL only if all rows pass validation.

#### Scenario: Malformed Sheets row aborts cache overwrite
```gherkin
Scenario: Malformed Sheets row aborts cache overwrite
  Given cache:katalog_kopi already holds a valid snapshot
  And Google Sheets returns a row with unknown SKU "EXT-GAYO-100"
  When n8n executes the /refresh_catalog workflow
  Then n8n acquires lock:refresh:katalog_kopi with NX PX 5000
  And n8n aborts the cache write before calling SET cache:katalog_kopi
  And the prior valid cache:katalog_kopi snapshot remains preserved
```

### Requirement: [REQ-018-01] Pre-Production `$env.*` Parameterization and Read-Only SA Credential Binding
The `WF-03` catalog refresh workflow SHALL resolve admin allowlist (`$env.ADMIN_CHAT_ID` / `$env.RKB_ADMIN_CHAT_ID`), spreadsheet ID (`$env.KATALOG_KOPI_DOC_ID`), and Redis host/port (`$env.REDIS_HOST || 'rkb-redis'`, `$env.REDIS_PORT || 6379`) via environment expressions and bind `credentials.googleApi.id = "rkb-google-sheets-sa"` (`Viewer` IAM) with zero literal secrets in git.

#### Scenario: WF-03 resolves preprod environment variables and releases lock on Sheets error
```gherkin
Scenario: WF-03 resolves preprod environment variables and releases lock on Sheets error
  Given WF-03 is configured with ADMIN_CHAT_ID, KATALOG_KOPI_DOC_ID, and googleApi credential "rkb-google-sheets-sa"
  When an authorized admin triggers /refresh_catalog and Google Sheets returns HTTP 503
  Then WF-03 releases lock:refresh:katalog_kopi via token-checked Lua DEL
  And returns HTTP 503 with code "RKB_CATALOG_UNAVAILABLE" and prior_cache_retained true
```

### Requirement: [REQ-027-01] Live Redis `stock:<SKU>` Fail-Closed Overlay & `stok_tersedia_kg`
When `rkb_lookup_catalog` executes against a live Redis client, it SHALL read `stok_tersedia_kg` (falling back to `stok` only when absent) and perform a single-roundtrip `MGET stock:<SKU>` overlay, failing closed to `0.0` kg for any missing `stock:<SKU>` key.

#### Scenario: Live stock overlay filters out-of-stock SKUs via MGET
```gherkin
Scenario: Live stock overlay filters out-of-stock SKUs via MGET
  Given cache:katalog_kopi contains "RKB-ARG-CIKAS" with stok_tersedia_kg 25 and "RKB-ARG-TAPAI" with stok_tersedia_kg 10
  And Redis stock:RKB-ARG-CIKAS is "24.60" and stock:RKB-ARG-TAPAI is missing
  When rkb_lookup_catalog runs with a live Redis client
  Then "RKB-ARG-CIKAS" is returned with stok_tersedia_kg 24.6
  And "RKB-ARG-TAPAI" fails closed to 0.0 and is excluded
```

### Requirement: [REQ-027-02] `WF-03` Deterministic Catalog Sync & Comma-Decimal Normalization
While parsing `Katalog_Kopi` rows in `WF-03`, the validator SHALL normalize Indonesian comma decimals (`"85,5"` -> `85.5`) for `cupping_score` and `stok_tersedia_kg` and write validated `ALLOWED_SKUS` to `cache:katalog_kopi` with `EX 300`. *(Note: earlier `RKB-ARG-TESTER` exclusion in `TECH-027` was superseded by `TECH-053` / live `WF-03`, which retains `RKB-ARG-TESTER` as the 9th QA SKU.)*

#### Scenario: WF-03 normalizes comma decimals and caches validated SKUs
```gherkin
Scenario: WF-03 normalizes comma decimals and caches validated SKUs
  Given Katalog_Kopi contains comma-decimal scores and active RKB-* rows
  When WF-03 validates and caches the catalog to Redis
  Then cache:katalog_kopi contains validated ALLOWED_SKUS with EX 300
  And RKB-ARG-TAPAI cupping_score is numeric 85.5
```

### Requirement: [REQ-053-01] Production Redis Credential Binding & 9th-SKU Retention (`TECH-053`)
`WF-03` (`workflows/wf03-refresh-catalog.json`) SHALL bind `wf03-set-cache` (`Set Catalog Cache EX 300`) to Redis credential `{ id: "rkb-redis-prod", name: "RKB Redis Prod" }`, retain `RKB-ARG-TESTER` as the 9th SKU (`8 canonical + 1 tester`), seed missing `stock:{sku}` via `NX`, and preserve prior cache on errors (`23 <= 25` nodes, `active: false`).

#### Scenario: WF-03 binds rkb-redis-prod and releases lock on Sheets 503
```gherkin
Scenario: WF-03 binds rkb-redis-prod and releases lock on Sheets 503
  Given WF-03 is configured with ADMIN_CHAT_ID, KATALOG_KOPI_DOC_ID, googleApi credential "rkb-google-sheets-sa", and redis credential "rkb-redis-prod"
  When an authorized admin triggers /refresh_catalog and Google Sheets returns HTTP 503
  Then WF-03 releases lock:refresh:katalog_kopi via token-checked Lua DEL
  And returns HTTP 503 with code "RKB_CATALOG_UNAVAILABLE" and prior_cache_retained true
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `CatalogSnapshot` | `cache:katalog_kopi` | `warm -> stale/expired -> refreshing -> warm` | JSON String with `EX 300`; read-only for Hermes; never mutated by stock reservations |
| `RefreshMutex` | `lock:refresh:katalog_kopi` | `unlocked -> locked -> released \| expired` | Acquired via `SET ... NX PX 5000`; released on all exit paths |
| `LiveSkuStock` | `stock:{sku}` | `available (> 0) <-> depleted (0)` | Decimal `kg` under `noeviction` + AOF; seeded only via `NX` |

### State Transition Guardrails
- **Zero-Write Sheets**: `rkb-google-sheets-sa` holds strictly `Viewer` IAM on `KATALOG_KOPI_DOC_ID`.
- **Preprod/Prod SKU Parity**: `RKB-ARG-TESTER` is retained as the 9th SKU (`8 canonical + 1 tester`) across `WF-03` `ALLOWED_SKUS`, `rkb_catalog`, `rkb_terroir`, and `hermes/SOUL.md`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Chat-turn Google Sheets reads | `0` requests per turn | `pytest hermes/tests/test_rkb_catalog.py` |
| `SC-002` | Live `MGET stock:<SKU>` fail-closed overlay | `100%` missing/invalid keys -> `0.0` | `pytest hermes/tests/test_rkb_catalog.py` |
| `SC-003` | `WF-03` `rkb-redis-prod` credential, mutex, `NX` seed & error release | `23 <= 25` nodes, `active: false`, `0` leaked locks | `bun test workflows/tests/catalog.test.ts` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-001-catalog-discovery.md` — Initial `cache:katalog_kopi` JSON Schema, `TerroirProductVO`, `stock:{sku}` overlay, and `/refresh_catalog` mutex ownership.
  - `dossiers/TECH-013-preprod-catalog-auto-refresh.md` — 4-minute `Schedule Trigger` (`*/4 * * * *`) auto-refresh.
  - `dossiers/TECH-018-catalog-preprod-wiring.md` — `[One-Way Door]` `$env.*` parameterization, `rkb-google-sheets-sa` (`Viewer` IAM) binding, and `.env.preprod.example` / `.gitignore` hardening.
  - `dossiers/TECH-023-wf03-stock-nx-seeding.md` — `stock:{sku}` `SET ... NX` seeding on cold Redis.
  - `dossiers/TECH-053-catalog-prod-redis-credential.md` — Production `rkb-redis-prod` / `RKB Redis Prod` credential alignment on `wf03-set-cache` and 9th-SKU `RKB-ARG-TESTER` retention.
- **Bounded Surfaces Modified**:
  - `hermes/`: Read-only Redis catalog loader (`rkb_lookup_catalog`), `TerroirProductVO` validation, and FastAPI `/v1/chat/completions` catalog context injection.
  - `workflows/wf03-refresh-catalog.json`: `WF-03` `/refresh_catalog` Google Sheets reader, validation gate, `$env.*` parameterization, `wf03-set-cache` (`rkb-redis-prod`), and `stock:{sku}` `NX` seeding.
  - `workflows/tests/catalog.test.ts`: Credential, mutex, and node contract assertions on `WF-03`.
- **Cross-Boundary Interactions**:
  - `WF-03` -> Google Sheets: Read-only `Katalog_Kopi` fetch during `/refresh_catalog` under `lock:refresh:katalog_kopi` using `rkb-google-sheets-sa`.
  - `WF-03` -> Redis (`rkb_internal`): `wf03-set-cache` writes `cache:katalog_kopi` (`EX 300`) via `rkb-redis-prod`; `node:net` RESP2 nodes manage `lock:refresh:katalog_kopi` and `stock:{sku}` `NX` seeding.
  - Hermes (`rkb_catalog`) -> Redis (`rkb_internal`): Read-only `GET cache:katalog_kopi` + `MGET stock:{sku}`.
- **Public-Seam Testing Decisions**:
  - Test Hermes via `pytest` + FastAPI `TestClient` against `/v1/chat/completions` with an injected fake Redis client.
  - Test `WF-03` workflow JSON structure, credential bindings, and node execution contracts via `workflows/tests/catalog.test.ts` and `mise run lint:workflows`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Redis 7.2 runs with `noeviction` and AOF enabled inside `rkb_internal`.
- Production n8n provisions the Redis credential under `id: "rkb-redis-prod"` and `name: "RKB Redis Prod"`.
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is set where `$env.*` expressions are used, and `rkb-google-sheets-sa` is provisioned out-of-band in n8n from `GOOGLE_SERVICE_ACCOUNT_FILE`.
- `rkb_internal` (`172.28.10.0/24`) isolates n8n, Hermes, and `rkb-redis-prod`.

### Open Clarifications
None; all clarifications resolved in accepted dossiers `TECH-001`..`TECH-053`.

### Out of Scope
- Atomic stock decrement and reservation rollback (`OrderLifecycle`, `scripts/lua/**`).
- Google Sheets writes to `Katalog_Kopi` (prohibited by Zero-Write Sheets invariant).
- Three-Layer Terroir Defense redirection rules (`terroir-defense`, `TECH-002`).
- Removing `RKB-ARG-TESTER` from `ALLOWED_SKUS`, `rkb_catalog`, `rkb_terroir`, or `hermes/SOUL.md`.
- Converting `wf03-set-cache` from `n8n-nodes-base.redis` to `node:net` RESP2.

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Keep `cache:katalog_kopi` read-only for Hermes and `stock:{sku}` authoritative for quantity. | Rewrite `cache:katalog_kopi` during order reservation or cancellation. |
| Bind `rkb-google-sheets-sa` (`Viewer`) and `rkb-redis-prod` (`RKB Redis Prod`), resolving `$env.*`. | Commit Service Account JSON keys, bind `rkb-redis-preprod` in prod `WF-03`, or hardcode `KATALOG_KOPI_DOC_ID`. |
| Use `bun .agents/scripts/sdd/cli.ts ...` for SDD lifecycle commands. | Reference retired `bin/rkb` or commit research notes into the repo. |

---

## 9. Living Spec Maintenance Checklist

- [x] Frontmatter uses canonical `status: living`, `last_updated`, `verified_commit`, and `version` (no duplicate `updated_date`).
- [x] `approved_dossiers` lists all 5 accepted `dossiers/TECH-*.md` basenames (`TECH-001`, `TECH-013`, `TECH-018`, `TECH-023`, `TECH-053`).
- [x] Requirements use EARS + RFC 2119 with matching `#### Scenario:` and `Scenario:` names.
- [x] Live `WF-03` credential (`rkb-redis-prod`) and 9th-SKU `RKB-ARG-TESTER` status match `workflows/wf03-refresh-catalog.json`.
- [x] No stale draft banners or staging-path prose references remain.

---

## Pre-Production Integration Addendum (`TECH-013`)

- **`WF-03` Auto-Refresh Schedule:** Adds a 4-minute `Schedule Trigger` (`*/4 * * * *`) alongside `POST /webhook/refresh_catalog` so `cache:katalog_kopi` (`EX 300`) stays warm continuously.

## Staging Remediation Addendum (`TECH-023`)

- **`WF-03` Stock NX Initialization (`TECH-023`):** After `Validate Canonical SKUs`, `WF-03` seeds `SET stock:{sku} <stok_kg_fixed_2> NX` for active SKUs so `reserve_stock.lua` never fails with `SKU_NOT_FOUND` on cold Redis while preserving active order stock deductions (`23 <= 25` nodes, `active: false` in git).
- **Tester SKU Note (`TECH-023` superseded by `TECH-053`):** Earlier `TECH-023` guidance excluded `RKB-ARG-TESTER`; per `TECH-053` and live `workflows/wf03-refresh-catalog.json`, `RKB-ARG-TESTER` is now retained as the 9th SKU (`8 canonical + 1 tester`) to support live QA checkout verification.
