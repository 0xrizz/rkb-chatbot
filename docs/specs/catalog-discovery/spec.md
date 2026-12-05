---
title: Catalog Discovery Draft Specification
feature_slug: catalog-discovery
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-07"
approved_dossiers:
  - TECH-001-catalog-discovery.md
  - TECH-018-catalog-preprod-wiring.md
  - TECH-027-live-qa-fixes.md
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-02
version: 1.0.2
verified_commit: 9aeb2005026483a548e328ace317778b676b8165
last_updated: 2026-12-05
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
Expose an accurate, low-latency Argopuro coffee catalog to conversational turns by serving read-only product metadata from a Redis JSON cache and reading live inventory from dedicated numeric stock keys, while shielding Google Sheets from chat-turn quota exhaustion and wiring pre-production credentials and environment parameters safely.

### Problem Statement
- **Trigger**: A customer asks for available coffee variants, tasting notes, or prices during a Telegram chat turn, or an operator updates `Katalog_Kopi` in Google Sheets and runs `/refresh_catalog` in `env.preprod`.
- **Current Behavior**: Querying Google Sheets per chat turn exhausts API read quotas, and the `/refresh_catalog` workflow currently hardcodes `'RKB_ADMIN_CHAT_ID'`, `'KATALOG_KOPI_DOC_ID'`, `'rkb-redis'`, and omits a `googleApi` Service Account credential reference.
- **Impact**: Customers receive stale prices or `429` quota failures, and 100% of `/refresh_catalog` invocations fail authentication and Redis resolution in `env.preprod`.

### Proposed Solution
n8n owns Google Sheets `Katalog_Kopi` reads via a bound `rkb-google-sheets-sa` (`Viewer` IAM) credential and writes a validated JSON snapshot to `cache:katalog_kopi` with a 300-second TTL under a distributed refresh mutex (`lock:refresh:katalog_kopi`). All admin allowlist, spreadsheet ID, and Redis connection settings resolve via `$env.*` with local dev fallbacks. Hermes reads `cache:katalog_kopi` in read-only mode on `rkb_internal`, overlays live `stock:{sku}` decimal balances, and filters strictly to the 8 canonical `RKB-*` SKUs where `status_aktif` is `true`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Read-Only Catalog Discovery & Active SKU Filtering
- **Actor**: `Hermes Co-Processor` / `Telegram End User`
- **Why this priority**: Every advisory and ordering turn depends on accurate SKU metadata, IDR pricing tiers, and `status_aktif` filtering without hitting Google Sheets.
- **Independent Test**: Query `POST /v1/chat/completions` on Hermes with a seeded `cache:katalog_kopi` JSON string and `stock:{sku}` keys in Redis, and assert zero external Google Sheets HTTP calls.
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` contains the 8 canonical `RKB-*` SKUs with `RKB-ARG-CIKAS` active and `RKB-ARG-HONEY` having `status_aktif: false`, **When** a customer asks for available Arabika beans, **Then** Hermes presents `RKB-ARG-CIKAS` and omits `RKB-ARG-HONEY`.
  2. **Given** `RKB-DRP-ASSORT` has `harga_100g_idr: 45000` and `null` for `harga_200g_idr` and `harga_1kg_idr`, **When** Hermes serializes the catalog response, **Then** `RKB-DRP-ASSORT` validates cleanly without schema errors and advertises only the 100g pack.
  3. **Given** `RKB-ARG-TAPAI` has `status_aktif: true` but `stock:RKB-ARG-TAPAI` is `0.0`, **When** a customer requests it, **Then** Hermes reports it as sold out and suggests active in-stock Argopuro SKUs without raising `ORIGIN_REJECTED`.

### Story 2 (P2): Authorized `/refresh_catalog` & Pre-Production Sheets Wiring
- **Actor**: `Barista / Ops Admin` via `n8n`
- **Why this priority**: Operators need immediate catalog price and availability propagation in both local dev and `env.preprod` without committing secrets or granting write access to `Katalog_Kopi`.
- **Independent Test**: Trigger `/refresh_catalog` in the n8n workflow seam with `$env.RKB_ADMIN_CHAT_ID`, `$env.KATALOG_KOPI_DOC_ID`, `$env.REDIS_HOST`, and `rkb-google-sheets-sa` credential binding, verifying `lock:refresh:katalog_kopi` acquisition, `TerroirProductVO` validation, and `SET cache:katalog_kopi ... EX 300`.
- **Acceptance Scenarios**:
  1. **Given** an authorized admin sends `/refresh_catalog` matching `$env.RKB_ADMIN_CHAT_ID`, **When** `lock:refresh:katalog_kopi` is free, **Then** n8n acquires the 5-second mutex, reads `$env.KATALOG_KOPI_DOC_ID` using `rkb-google-sheets-sa` (`Viewer`), validates all rows, and atomically updates `cache:katalog_kopi` with `EX 300`.
  2. **Given** two concurrent `/refresh_catalog` commands arrive simultaneously, **When** both attempt `SET lock:refresh:katalog_kopi {token} NX PX 5000`, **Then** only the lock winner queries Google Sheets and the second caller receives a bounded in-progress notice (`409`).

### Story 3 (P3): Malformed Sheet Row & Cold-Cache Resilience
- **Actor**: `Hermes Co-Processor` / `n8n`
- **Why this priority**: Prevents poisoned `Katalog_Kopi` edits or transient Google Sheets outages from breaking live customer chats or leaking refresh locks.
- **Independent Test**: Inject a negative price, unknown SKU, or Google Sheets `403`/`503` error during `/refresh_catalog` and verify `lock:refresh:katalog_kopi` is released via token-checked Lua `DEL` while the prior valid `cache:katalog_kopi` snapshot remains intact.
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` holds a valid snapshot and Google Sheets returns a row with `harga_100g_idr: -500`, **When** `/refresh_catalog` validates the payload, **Then** the overwrite aborts, `lock:refresh:katalog_kopi` is released, the existing `cache:katalog_kopi` stays untouched, and an operator alert emits.
  2. **Given** `cache:katalog_kopi` has expired and Google Sheets is unreachable, **When** a chat turn requests catalog discovery, **Then** Hermes returns a bounded service-degraded notice (`503` / fallback advisory) without crashing.

### Edge Cases & Unwanted Behavior
- **Duplicate / Concurrent Refresh**: Concurrent `/refresh_catalog` calls or TTL-expiry stampedes MUST serialize via `SET lock:refresh:katalog_kopi {token} NX PX 5000`.
- **Dependency Unavailability**: If Redis is unreachable, Hermes and `/refresh_catalog` MUST fail closed (`503`) without calling Google Sheets or guessing stock.
- **Malformed or Poisoned Cache Payload**: Unknown SKUs outside the 8 canonical `RKB-*` literals or unexpected JSON keys MUST be rejected by `ConfigDict(extra="forbid")`.
- **Missing Preprod Env Vars**: If `$env.RKB_ADMIN_CHAT_ID` is unset (`N8N_BLOCK_ENV_ACCESS_IN_NODE=true`), the admin check MUST fail closed (`403`) without touching Redis or Sheets.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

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

### Requirement: [REQ-002] Nullable Drip Price Tiers & Canonical 8-SKU Schema
The catalog schema SHALL accept the 8 canonical `RKB-*` SKUs with `ConfigDict(extra="forbid")` and allow `null` for `harga_200g_idr` and `harga_1kg_idr` exclusively on `RKB-DRP-ASSORT`.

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
The `WF-03` catalog refresh workflow SHALL resolve admin allowlist (`$env.RKB_ADMIN_CHAT_ID`), spreadsheet ID (`$env.KATALOG_KOPI_DOC_ID`), and Redis host/port (`$env.REDIS_HOST || 'rkb-redis'`, `$env.REDIS_PORT || 6379`) via environment expressions and bind `credentials.googleApi.id = "rkb-google-sheets-sa"` (`Viewer` IAM) with zero literal secrets in git.

#### Scenario: WF-03 resolves preprod environment variables and releases lock on Sheets error
```gherkin
Scenario: WF-03 resolves preprod environment variables and releases lock on Sheets error
  Given WF-03 is configured with RKB_ADMIN_CHAT_ID, KATALOG_KOPI_DOC_ID, and googleApi credential "rkb-google-sheets-sa"
  When an authorized admin triggers /refresh_catalog and Google Sheets returns HTTP 503
  Then WF-03 releases lock:refresh:katalog_kopi via token-checked Lua DEL
  And returns HTTP 503 with code "RKB_CATALOG_UPSTREAM_UNAVAILABLE"
```

### Requirement: [REQ-027-01] Live Redis `stock:<SKU>` Fail-Closed Overlay & `stok_tersedia_kg`
When `rkb_lookup_catalog` executes against a live Redis client, it SHALL read `stok_tersedia_kg` (falling back to `stok` only when absent) and perform a single-roundtrip `MGET stock:<SKU>` overlay, failing closed to `0` kg for any missing `stock:<SKU>` key.

#### Scenario: Live stock overlay filters out-of-stock SKUs via MGET
```gherkin
Scenario: Live stock overlay filters out-of-stock SKUs via MGET
  Given cache:katalog_kopi contains "RKB-ARG-CIKAS" with stok_tersedia_kg 25 and "RKB-ARG-TAPAI" with stok_tersedia_kg 10
  And Redis stock:RKB-ARG-CIKAS is "24.60" and stock:RKB-ARG-TAPAI is missing
  When rkb_lookup_catalog runs with a live Redis client
  Then "RKB-ARG-CIKAS" is returned with stok_tersedia_kg 24.6
  And "RKB-ARG-TAPAI" fails closed to 0 and is excluded
```

### Requirement: [REQ-027-02] `WF-03` Deterministic Catalog Sync, Comma-Decimal Normalization & Tester Exclusion
While parsing `Katalog_Kopi` rows in `WF-03`, the validator SHALL normalize Indonesian comma decimals (`"85,5"` -> `85.5`) for `cupping_score` and `stok_tersedia_kg`, exclude `RKB-ARG-TESTER`, and write the 8 canonical `ALLOWED_SKUS` to `cache:katalog_kopi` with `EX 300`.

#### Scenario: WF-03 normalizes comma decimals and excludes tester SKU
```gherkin
Scenario: WF-03 normalizes comma decimals and excludes tester SKU
  Given Katalog_Kopi contains comma-decimal scores and row RKB-ARG-TESTER
  When WF-03 validates and caches the catalog to Redis
  Then cache:katalog_kopi contains exactly 8 canonical SKUs with EX 300
  And RKB-ARG-TAPAI cupping_score is numeric 85.5
  And RKB-ARG-TESTER is absent from cache:katalog_kopi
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
| `CatalogSnapshot` | `cache:katalog_kopi` | `warm -> stale/expired -> refreshing -> warm` | JSON String with `EX 300`; read-only for Hermes; never mutated by stock reservations |
| `RefreshMutex` | `lock:refresh:katalog_kopi` | `unlocked -> locked -> released \| expired` | Acquired via `SET ... NX PX 5000`; released via token-checked Lua `DEL` on all exit paths |
| `LiveSkuStock` | `stock:{sku}` | `available (> 0) <-> depleted (0)` | Decimal `kg` value under `noeviction` + AOF; authoritative over `stok_tersedia_kg` |
| `Wf03PreprodEnvContract` | `RKB_ADMIN_CHAT_ID` + `KATALOG_KOPI_DOC_ID` | `configured -> active` | `N8N_BLOCK_ENV_ACCESS_IN_NODE="false"`; `rkb-google-sheets-sa` holds strictly `Viewer` IAM |

### State Transition Guardrails
- **Read-Only Cache**: `cache:katalog_kopi` SHALL NOT be rewritten by order reservation or rollback paths.
- **Static SKU Ceiling**: Only the 8 canonical `RKB-*` SKUs (`RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`) are valid.
- **Zero-Write Sheets**: `rkb-google-sheets-sa` MUST hold strictly `Viewer` IAM on `KATALOG_KOPI_DOC_ID` and never be committed in git.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Chat-turn Google Sheets reads | `0` requests per turn | `pytest` with Redis stub & network assertion |
| `SC-002` | Cache read & Pydantic validation latency | `< 15 ms` p99 | `pytest` benchmark on `TerroirProductVO` |
| `SC-003` | Canonical 8-SKU & nullable drip coverage | `100%` pass rate | `pytest` unit suite (`L0`/`L1`) |
| `SC-004` | Poisoned Sheets payload & error lock release | `100%` preserved cache, `0` leaked locks | `bun test workflows/tests/catalog.test.ts` + `L3` Redis |
| `SC-005` | Preprod parameterization & secret hygiene | `0` literal secrets, `17 <= 25` nodes, `active: false` | `mise run test:contracts` + `lint:security` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-001-catalog-discovery.md` — Defines the `cache:katalog_kopi` JSON Schema, `TerroirProductVO` (`Annotated[...]` + `ConfigDict(extra="forbid")`), `stock:{sku}` overlay, and `/refresh_catalog` mutex ownership.
  - `dossiers/TECH-018-catalog-preprod-wiring.md` — `[One-Way Door]` Defines `$env.*` parameterization (`RKB_ADMIN_CHAT_ID`, `KATALOG_KOPI_DOC_ID`, `REDIS_HOST`, `REDIS_PORT`), `rkb-google-sheets-sa` (`Viewer` IAM) binding, and `.env.preprod.example` / `.gitignore` hardening.
  - `dossiers/TECH-027-live-qa-fixes.md` — Defines `stok_tersedia_kg` (with `stok` fallback) and single-roundtrip `MGET stock:<SKU>` fail-closed overlay in `rkb_lookup_catalog` (paired with `preprod-runtime/dossiers/TECH-001-preprod-e2e-readiness.md` for `WF-03` comma-decimal normalization and `RKB-ARG-TESTER` exclusion).
- **Bounded Surfaces Modified**:
  - `hermes/`: Read-only Redis catalog loader, `TerroirProductVO` validation, and FastAPI `/v1/chat/completions` catalog context injection.
  - `workflows/`: n8n `WF-03` `/refresh_catalog` Google Sheets reader, validation gate, `$env.*` parameterization, and `cache:katalog_kopi` writer.
- **Cross-Boundary Interactions**:
  - `n8n` -> `Google Sheets`: Read-only `Katalog_Kopi` fetch during `/refresh_catalog` under `lock:refresh:katalog_kopi` using `rkb-google-sheets-sa`.
  - `n8n` -> `Redis`: `SET cache:katalog_kopi <json> EX 300` via `$env.REDIS_HOST || 'rkb-redis'`.
  - `Hermes` -> `Redis` (`rkb_internal`): `GET cache:katalog_kopi` and `MGET stock:{sku}`.
- **Public-Seam Testing Decisions**:
  - Test Hermes via `pytest` + FastAPI `TestClient` against `/v1/chat/completions` with an injected fake Redis client.
  - Test `WF-03` parameterization, credential binding, and lock release via `workflows/tests/catalog.test.ts` and `mise run test:contracts`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Redis 7.2 runs with `noeviction` and AOF enabled inside `rkb_internal`.
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is set in `docker-compose.preprod.yml` and `rkb-google-sheets-sa` is provisioned out-of-band in n8n from `GOOGLE_SERVICE_ACCOUNT_FILE`.

### Open Clarifications (Strictly <= 3 Markers)
None; all clarifications resolved in `TECH-001-catalog-discovery.md` and `TECH-018-catalog-preprod-wiring.md`.

### Out of Scope
- Atomic stock decrement and reservation rollback (`OrderLifecycle`, `scripts/lua/**`).
- Google Sheets writes to `Katalog_Kopi` (prohibited by Zero-Write Sheets invariant).
- Three-Layer Terroir Defense redirection rules (`terroir-defense`, `TECH-002`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Keep `cache:katalog_kopi` read-only for Hermes and `stock:{sku}` authoritative for quantity. | Rewrite `cache:katalog_kopi` during order reservation or cancellation. |
| Bind `rkb-google-sheets-sa` (`Viewer`) and resolve `$env.*` with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`. | Commit Service Account JSON keys or hardcode `KATALOG_KOPI_DOC_ID` / `RKB_ADMIN_CHAT_ID`. |
| Use `bun run .agents/scripts/sdd/cli.ts ...` for SDD lifecycle commands. | Reference retired `bin/rkb` or commit `RSH-*` files into the repo. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, `tier: "subfeature"`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters without implementation file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Requirements use EARS + RFC 2119 (`<= 500` chars) with matching `#### Scenario:` and `Scenario:` names.
- [x] `[NEEDS CLARIFICATION: ...]` count is `0`.
- [ ] `bun run .agents/scripts/sdd/cli.ts validate --feature catalog-discovery --json` passes with zero errors.

---

## Pre-Production Integration Addendum (`TECH-013`)

- **`WF-03` Auto-Refresh Schedule:** Adds a 4-minute `Schedule Trigger` (`*/4 * * * *`) alongside `POST /webhook/refresh_catalog` so `cache:katalog_kopi` (`EX 300`) stays warm continuously in pre-production.


## Staging Remediation Addendum (`TECH-023`)

- **`WF-03` Stock NX Initialization (`TECH-023`):** After `Validate Canonical 8 SKUs`, `WF-03` seeds `SET stock:{sku} <stok_kg_fixed_2> NX` for active SKUs so `reserve_stock.lua` never fails with `SKU_NOT_FOUND` on cold Redis while preserving active order stock deductions (`<= 25` nodes, `active: false` in git).
- **Pre-Production Catalog SKU Updates (`TECH-023` -> superseded by `TECH-001-preprod-e2e-readiness`):** `RKB-ARG-CIKAS` (`48000` IDR, 100g) remains canonical; `RKB-ARG-TESTER` is excluded from `cache:katalog_kopi` and `stock:RKB-ARG-TESTER` is purged from pre-prod Redis to preserve the strict 8-SKU invariant.
