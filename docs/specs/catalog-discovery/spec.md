---
title: Catalog Discovery Specification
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
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-05
version: 1.0.3
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: "2026-12-05"
---
# Living Spec: Catalog Discovery

## 1. Purpose & Architecture Overview

Expose an accurate, low-latency Argopuro coffee catalog to conversational turns by serving read-only product metadata from a Redis JSON cache (`cache:katalog_kopi`, `EX 300`) and reading live inventory from `stock:{sku}` keys, while shielding Google Sheets from chat-turn quota exhaustion.

- **n8n `WF-03` (`workflows/wf03-refresh-catalog.json`)**: `23` nodes (`<= 25`), `active: false` in git, triggered by a 4-minute `Schedule Trigger` (`*/4 * * * *`) or `POST /webhook/refresh_catalog`. Resolves `$env.ADMIN_CHAT_ID`, `$env.KATALOG_KOPI_DOC_ID`, `$env.REDIS_HOST || 'rkb-redis'`, and `$env.REDIS_PORT || 6379`, binds `rkb-google-sheets-sa` (`Viewer` IAM), acquires `lock:refresh:katalog_kopi` (`NX PX 5000`), validates the `9` allowed SKUs (`8` canonical + `RKB-ARG-TESTER` preprod tester SKU), normalizes Indonesian comma decimals (`"85,5"` -> `85.5`), writes `cache:katalog_kopi` (`EX 300`), and seeds missing `stock:{sku}` via `SET ... NX`.
- **Hermes (`hermes/plugins/rkb_catalog/__init__.py`)**: Runs inside the `NousResearch/hermes-agent` runtime ([hermes-nousresearch](../hermes-nousresearch/spec.md)). `rkb_lookup_catalog` reads `cache:katalog_kopi`, prefers `stok_tersedia_kg` with `stok` fallback, performs a single-roundtrip `MGET stock:{sku}` overlay, and fails closed to `0.0` kg on missing/invalid stock keys.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Read-Only Catalog Discovery & Active SKU Filtering
- **Actor**: `Hermes rkb_catalog Plugin` / `Telegram End User`
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` contains `RKB-ARG-CIKAS` (`status_aktif: true`) and `RKB-ARG-HONEY` (`status_aktif: false`), **When** `rkb_lookup_catalog` runs, **Then** it returns `RKB-ARG-CIKAS` with live `stock:RKB-ARG-CIKAS` balance and omits `RKB-ARG-HONEY` with zero Google Sheets calls.
  2. **Given** `RKB-DRP-ASSORT` has `harga_100g_idr: 45000` and `null` for `harga_200g_idr` and `harga_1kg_idr`, **When** `rkb_lookup_catalog` formats the catalog, **Then** it advertises only the 100g pack without schema errors.
  3. **Given** `RKB-ARG-TAPAI` has `status_aktif: true` and `stock:RKB-ARG-TAPAI` is `0.0` (or missing), **When** `rkb_lookup_catalog` overlays live stock, **Then** it fails closed to `0.0` and excludes/marks it sold out without raising `ORIGIN_REJECTED`.

### Story 2 (P2): Authorized `/refresh_catalog`, Auto-Refresh & Stock NX Seeding
- **Actor**: `Barista / Ops Admin` / `WF-03 Schedule Trigger`
- **Acceptance Scenarios**:
  1. **Given** an authorized admin matching `$env.ADMIN_CHAT_ID` (or the 4-minute `Schedule Trigger`), **When** `lock:refresh:katalog_kopi` is free, **Then** `WF-03` acquires the 5-second mutex, reads `$env.KATALOG_KOPI_DOC_ID` via `rkb-google-sheets-sa`, normalizes comma decimals, writes `cache:katalog_kopi` (`EX 300`), seeds missing `stock:{sku}` via `NX`, and releases the lock.
  2. **Given** two concurrent `/refresh_catalog` commands arrive simultaneously, **When** both attempt `SET lock:refresh:katalog_kopi {token} NX PX 5000`, **Then** only the lock winner queries Google Sheets and the second caller receives HTTP `409` (`RKB_REFRESH_LOCKED`).

### Story 3 (P3): Malformed Sheet Row & Cold-Cache Resilience
- **Actor**: `Hermes Co-Processor` / `WF-03`
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` holds a valid snapshot and Google Sheets returns HTTP `503` or invalid rows, **When** `WF-03` executes, **Then** it aborts the overwrite, releases `lock:refresh:katalog_kopi`, preserves the prior `cache:katalog_kopi`, and returns HTTP `503` with `code: "RKB_CATALOG_UNAVAILABLE"` and `prior_cache_retained: true`.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Read-Only Catalog Discovery & Live `MGET` Stock Overlay
While `cache:katalog_kopi` is present in Redis, `rkb_lookup_catalog` SHALL serve catalog metadata exclusively from `cache:katalog_kopi`, read `stok_tersedia_kg` (falling back to `stok` when absent), and perform a single-roundtrip `MGET stock:<SKU>` overlay failing closed to `0.0` kg for missing keys.

```gherkin
Scenario: Active SKU discovery overlays live stock via MGET without Sheets reads
  Given cache:katalog_kopi contains RKB-ARG-CIKAS (stok_tersedia_kg 25) and RKB-ARG-HONEY (status_aktif false)
  And Redis stock:RKB-ARG-CIKAS is "24.60" and stock:RKB-ARG-TAPAI is missing
  When rkb_lookup_catalog executes with a live Redis client
  Then RKB-ARG-CIKAS is returned with stok_tersedia_kg 24.6
  And RKB-ARG-HONEY is omitted and RKB-ARG-TAPAI fails closed to 0.0
  And zero Google Sheets HTTP requests occur
```

### Requirement: [REQ-002] Stampede-Safe `WF-03` Refresh, `$env.*` Wiring & Stock `NX` Seeding
`WF-03` SHALL resolve `$env.ADMIN_CHAT_ID`, `$env.KATALOG_KOPI_DOC_ID`, and `$env.REDIS_HOST || 'rkb-redis'` with `rkb-google-sheets-sa`, serialize refreshes via `lock:refresh:katalog_kopi` (`NX PX 5000`), normalize comma decimals, seed missing `stock:{sku}` via `NX`, and preserve prior cache on upstream errors (`23 <= 25` nodes, `active: false`).

```gherkin
Scenario: WF-03 releases lock and preserves prior cache on Sheets 503
  Given WF-03 is configured with ADMIN_CHAT_ID, KATALOG_KOPI_DOC_ID, and googleApi credential "rkb-google-sheets-sa"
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

- **Zero-Write Sheets**: `rkb-google-sheets-sa` holds strictly `Viewer` IAM on `KATALOG_KOPI_DOC_ID`.

---

## 5. Success Criteria & Public Test Seams

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Chat-turn Google Sheets reads | `0` requests per turn | `pytest hermes/tests/test_rkb_catalog.py` |
| `SC-002` | Live `MGET stock:<SKU>` fail-closed overlay | `100%` missing/invalid keys -> `0.0` | `pytest hermes/tests/test_rkb_catalog.py` |
| `SC-003` | `WF-03` mutex, comma-decimal, `NX` seed & error release | `23 <= 25` nodes, `active: false`, `0` leaked locks | `bun test workflows/tests/catalog.test.ts` |

- **Owned Dossiers**:
  - [TECH-001-catalog-discovery.md](dossiers/TECH-001-catalog-discovery.md)
  - [TECH-013-preprod-catalog-auto-refresh.md](dossiers/TECH-013-preprod-catalog-auto-refresh.md)
  - [TECH-018-catalog-preprod-wiring.md](dossiers/TECH-018-catalog-preprod-wiring.md)
  - [TECH-023-wf03-stock-nx-seeding.md](dossiers/TECH-023-wf03-stock-nx-seeding.md)
- **Cross-Spec References**:
  - [TECH-027-live-qa-fixes.md](../conversational-intake/dossiers/TECH-027-live-qa-fixes.md) (`REQ-027-01`/`02` `MGET` overlay & comma-decimal sync).
  - [hermes-nousresearch](../hermes-nousresearch/spec.md) (Hermes plugin runtime).
- **Preprod SKU Contract**: `RKB-ARG-TESTER` is retained as the 9th preprod tester SKU (`8 canonical + 1 tester`) across `WF-03` `ALLOWED_SKUS`, `rkb_catalog`, `rkb_terroir`, and `hermes/SOUL.md`.
