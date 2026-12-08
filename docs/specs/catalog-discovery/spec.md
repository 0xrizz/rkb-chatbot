---
title: Catalog Discovery Draft Specification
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
updated_date: 2026-12-08
version: 1.0.4
verified_commit: 534e7f65df4e594291f6842a732088b8f503d694
last_updated: 2026-12-08
---
# Living Spec: Catalog Discovery

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/catalog-discovery/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/catalog-discovery/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature catalog-discovery --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Expose an accurate, low-latency Argopuro coffee catalog to conversational turns by serving read-only product metadata from a Redis JSON cache (`cache:katalog_kopi`, `EX 300`) and reading live inventory from `stock:{sku}` keys, while shielding Google Sheets from chat-turn quota exhaustion and aligning `WF-03` cache writes to the production Redis credential (`rkb-redis-prod`).

### Problem Statement
- **Trigger**: Production migration of `WF-03` catalog refresh workflow (`wf03-set-cache`).
- **Current Behavior**: `WF-03` (`workflows/wf03-refresh-catalog.json`) binds node `wf03-set-cache` (`Set Catalog Cache EX 300`) to the preprod Redis credential (`rkb-redis-preprod` / `RKB Redis Preprod`).
- **Impact**: Production n8n instances provisioning `rkb-redis-prod` fail credential resolution on `wf03-set-cache`, preventing `cache:katalog_kopi` refreshes.

### Proposed Solution
Update `wf03-set-cache` in `WF-03` to bind the production Redis credential `{ id: "rkb-redis-prod", name: "RKB Redis Prod" }` while preserving `RKB-ARG-TESTER` as the 9th SKU (`8 canonical + 1 tester`), `lock:refresh:katalog_kopi` (`NX PX 5000`), `stock:{sku}` `NX` seeding, `23 <= 25` nodes, `active: false` in git, and Hermes `rkb_lookup_catalog` `MGET` live-stock overlay.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Read-Only Catalog Discovery & Active SKU Filtering
- **Actor**: `Hermes rkb_catalog Plugin` / `Telegram End User`
- **Why this priority**: Core customer-facing discovery flow; must serve accurate catalog and live stock with zero Google Sheets reads per chat turn.
- **Independent Test**: Execute `rkb_lookup_catalog` against a Redis instance seeded with `cache:katalog_kopi` and `stock:{sku}` keys.
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` contains `RKB-ARG-CIKAS` (`status_aktif: true`) and `RKB-ARG-HONEY` (`status_aktif: false`), **When** `rkb_lookup_catalog` runs, **Then** it returns `RKB-ARG-CIKAS` with live `stock:RKB-ARG-CIKAS` balance and omits `RKB-ARG-HONEY` with zero Google Sheets calls.
  2. **Given** `RKB-DRP-ASSORT` has `harga_100g_idr: 45000` and `null` for `harga_200g_idr` and `harga_1kg_idr`, **When** `rkb_lookup_catalog` formats the catalog, **Then** it advertises only the 100g pack without schema errors.
  3. **Given** `RKB-ARG-TAPAI` has `status_aktif: true` and `stock:RKB-ARG-TAPAI` is `0.0` (or missing), **When** `rkb_lookup_catalog` overlays live stock, **Then** it fails closed to `0.0` and excludes/marks it sold out without raising `ORIGIN_REJECTED`.

### Story 2 (P2): Authorized `/refresh_catalog`, Auto-Refresh & Production Redis Credential
- **Actor**: `Barista / Ops Admin` / `WF-03 Schedule Trigger`
- **Why this priority**: Keeps `cache:katalog_kopi` fresh in production using `rkb-redis-prod` without stampeding Google Sheets.
- **Independent Test**: Validate `WF-03` workflow JSON structure, credential bindings, and unit-tested code nodes via `workflows/tests/catalog.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** an authorized admin matching `$env.ADMIN_CHAT_ID` (or the 4-minute `Schedule Trigger`), **When** `lock:refresh:katalog_kopi` is free, **Then** `WF-03` acquires the 5-second mutex, reads `$env.KATALOG_KOPI_DOC_ID` via `rkb-google-sheets-sa`, normalizes comma decimals, writes `cache:katalog_kopi` (`EX 300`) via `rkb-redis-prod`, seeds missing `stock:{sku}` via `NX`, and releases the lock.
  2. **Given** two concurrent `/refresh_catalog` commands arrive simultaneously, **When** both attempt `SET lock:refresh:katalog_kopi {token} NX PX 5000`, **Then** only the lock winner queries Google Sheets and the second caller receives HTTP `409` (`RKB_REFRESH_LOCKED`).

### Story 3 (P3): Malformed Sheet Row & Cold-Cache Resilience
- **Actor**: `Hermes Co-Processor` / `WF-03`
- **Why this priority**: Prevents upstream Google Sheets outages or malformed rows from corrupting the warm catalog cache.
- **Independent Test**: Simulate Google Sheets `503` or invalid `cupping_score` in `WF-03` test harness and verify prior cache retention and lock release.
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` holds a valid snapshot and Google Sheets returns HTTP `503` or invalid rows, **When** `WF-03` executes, **Then** it aborts the overwrite, releases `lock:refresh:katalog_kopi`, preserves the prior `cache:katalog_kopi`, and returns HTTP `503` with `code: "RKB_CATALOG_UNAVAILABLE"` and `prior_cache_retained: true`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Concurrent Refresh**: Simultaneous `/refresh_catalog` requests contend on `lock:refresh:katalog_kopi` (`NX PX 5000`); loser returns `409 RKB_REFRESH_LOCKED`.
- **Dependency Unavailability**: Google Sheets `503` or `wf03-set-cache` error triggers `continueErrorOutput`, releases the mutex, and retains prior `cache:katalog_kopi`.
- **Malformed Payload**: Multi-comma or non-numeric `cupping_score` fails validation before overwriting `cache:katalog_kopi`.
- **Missing Stock Key**: Missing or invalid `stock:{sku}` fails closed to `0.0` kg in `rkb_lookup_catalog`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Read-Only Catalog Discovery & Live `MGET` Stock Overlay
While `cache:katalog_kopi` is present in Redis, `rkb_lookup_catalog` SHALL serve catalog metadata exclusively from `cache:katalog_kopi`, read `stok_tersedia_kg` (falling back to `stok` when absent), and perform a single-roundtrip `MGET stock:<SKU>` overlay failing closed to `0.0` kg for missing keys.

#### Scenario: Active SKU discovery overlays live stock via MGET without Sheets reads
```gherkin
Scenario: Active SKU discovery overlays live stock via MGET without Sheets reads
  Given cache:katalog_kopi contains RKB-ARG-CIKAS (stok_tersedia_kg 25) and RKB-ARG-HONEY (status_aktif false)
  And Redis stock:RKB-ARG-CIKAS is "24.60" and stock:RKB-ARG-TAPAI is missing
  When rkb_lookup_catalog executes with a live Redis client
  Then RKB-ARG-CIKAS is returned with stok_tersedia_kg 24.6
  And RKB-ARG-HONEY is omitted and RKB-ARG-TAPAI fails closed to 0.0
  And zero Google Sheets HTTP requests occur
```

## MODIFIED Requirements

### Requirement: [REQ-002] Stampede-Safe `WF-03` Refresh, Production Redis Credential & Stock `NX` Seeding
`WF-03` SHALL bind `wf03-set-cache` to Redis credential `rkb-redis-prod` (`RKB Redis Prod`), resolve `$env.ADMIN_CHAT_ID`, `$env.KATALOG_KOPI_DOC_ID`, and `$env.REDIS_HOST || 'rkb-redis'`, serialize refreshes via `lock:refresh:katalog_kopi`, normalize comma decimals, seed missing `stock:{sku}` via `NX`, retain `RKB-ARG-TESTER`, and preserve prior cache on errors (`23 <= 25` nodes, `active: false`).

#### Scenario: WF-03 binds rkb-redis-prod and releases lock on Sheets 503
```gherkin
Scenario: WF-03 binds rkb-redis-prod and releases lock on Sheets 503
  Given WF-03 is configured with ADMIN_CHAT_ID, KATALOG_KOPI_DOC_ID, googleApi credential "rkb-google-sheets-sa", and redis credential "rkb-redis-prod"
  When an authorized admin triggers /refresh_catalog and Google Sheets returns HTTP 503
  Then WF-03 releases lock:refresh:katalog_kopi via token-checked Lua DEL
  And returns HTTP 503 with code "RKB_CATALOG_UNAVAILABLE" and prior_cache_retained true
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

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
  - `dossiers/TECH-001-catalog-discovery.md` — Initial catalog cache & `MGET` overlay contract.
  - `dossiers/TECH-013-preprod-catalog-auto-refresh.md` — 4-minute schedule trigger & auto-refresh.
  - `dossiers/TECH-018-catalog-preprod-wiring.md` — `$env.*` wiring and `rkb-google-sheets-sa` binding.
  - `dossiers/TECH-023-wf03-stock-nx-seeding.md` — `stock:{sku}` `SET ... NX` seeding.
  - `dossiers/TECH-053-catalog-prod-redis-credential.md` — Production `rkb-redis-prod` / `RKB Redis Prod` credential alignment on `wf03-set-cache`.
- **Bounded Surfaces Modified**:
  - `workflows/wf03-refresh-catalog.json`: `wf03-set-cache` Redis credential binding (`rkb-redis-prod`).
  - `workflows/tests/catalog.test.ts`: Credential assertion on `wf03-set-cache`.
- **Cross-Boundary Interactions**:
  - `WF-03` -> Redis (`rkb_internal`): `wf03-set-cache` writes `cache:katalog_kopi` (`EX 300`) via `rkb-redis-prod`; `node:net` RESP2 nodes manage `lock:refresh:katalog_kopi` and `stock:{sku}` `NX` seeding.
  - Hermes (`rkb_catalog`) -> Redis (`rkb_internal`): Read-only `GET cache:katalog_kopi` + `MGET stock:{sku}`.
- **Public-Seam Testing Decisions**:
  - Verify `WF-03` workflow JSON structure, credential bindings, and node execution contracts via `workflows/tests/catalog.test.ts` and `mise run lint:workflows`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Production n8n provisions the Redis credential under `id: "rkb-redis-prod"` and `name: "RKB Redis Prod"`.
- `rkb_internal` (`172.28.10.0/24`) isolates n8n, Hermes, and `rkb-redis-prod`.

### Open Clarifications (Strictly <= 3 Markers)
None. All clarifications resolved in `ISS-001` and `TECH-053`.

### Out of Scope
- Removing `RKB-ARG-TESTER` from `ALLOWED_SKUS`, `rkb_catalog`, `rkb_terroir`, or `hermes/SOUL.md` (retained per Q2).
- Converting `wf03-set-cache` from `n8n-nodes-base.redis` to `node:net` RESP2.
