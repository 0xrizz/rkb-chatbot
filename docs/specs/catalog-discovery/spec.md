---
title: Catalog Discovery Draft Specification
feature_slug: catalog-discovery
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-07"
approved_dossiers:
  - TECH-001-catalog-discovery.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-11-30
version: 1.0.0
verified_commit: 749b33d5bc9ef5d0bcc01b371f9e40658c52e5ac
last_updated: 2026-11-30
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
Expose an accurate, low-latency Argopuro coffee catalog to conversational turns by serving read-only product metadata from a Redis JSON cache and reading live inventory from dedicated numeric stock keys, while shielding Google Sheets from chat-turn quota exhaustion.

### Problem Statement
- **Trigger**: A customer asks for available coffee variants, tasting notes, or prices during a Telegram chat turn, or an operator updates `Katalog_Kopi` in Google Sheets and runs `/refresh_catalog`.
- **Current Behavior**: Querying Google Sheets per chat turn exhausts API read quotas and adds multi-second latency, while mutating a cached catalog blob during stock reservations causes race conditions.
- **Impact**: Customers receive stale prices, out-of-stock recommendations, or `429` quota failures during peak B2B and retail inquiries.

### Proposed Solution
n8n owns Google Sheets `Katalog_Kopi` reads and writes a validated JSON snapshot to `cache:katalog_kopi` with a 300-second TTL under a distributed refresh mutex (`lock:refresh:katalog_kopi`). Hermes reads `cache:katalog_kopi` in read-only mode on `rkb_internal`, overlays live `stock:{sku}` decimal balances, and filters strictly to the 8 canonical `RKB-*` SKUs where `status_aktif` is `true`.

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

### Story 2 (P2): Authorized `/refresh_catalog` & Stampede-Safe Cache Rebuild
- **Actor**: `Barista / Ops Admin` via `n8n`
- **Why this priority**: Operators need immediate catalog price and availability propagation after editing `Katalog_Kopi` without waiting 300 seconds.
- **Independent Test**: Trigger `/refresh_catalog` in the n8n workflow seam with a mocked Google Sheets response and verify `lock:refresh:katalog_kopi` acquisition, `TerroirProductVO` validation, and `SET cache:katalog_kopi ... EX 300`.
- **Acceptance Scenarios**:
  1. **Given** an authorized admin sends `/refresh_catalog`, **When** `lock:refresh:katalog_kopi` is free, **Then** n8n acquires the 5-second mutex, reads `Katalog_Kopi`, validates all rows, and atomically updates `cache:katalog_kopi` with `EX 300`.
  2. **Given** two concurrent `/refresh_catalog` commands arrive simultaneously, **When** both attempt `SET lock:refresh:katalog_kopi {token} NX PX 5000`, **Then** only the lock winner queries Google Sheets and the second caller receives a bounded in-progress notice.

### Story 3 (P3): Malformed Sheet Row & Cold-Cache Resilience
- **Actor**: `Hermes Co-Processor` / `n8n`
- **Why this priority**: Prevents poisoned `Katalog_Kopi` edits or transient Google Sheets outages from breaking live customer chats.
- **Independent Test**: Inject a negative price or unknown SKU into the Sheets mock payload during `/refresh_catalog` and verify the prior valid `cache:katalog_kopi` snapshot remains intact.
- **Acceptance Scenarios**:
  1. **Given** `cache:katalog_kopi` holds a valid snapshot and Google Sheets returns a row with `harga_100g_idr: -500`, **When** `/refresh_catalog` validates the payload, **Then** the overwrite aborts, the existing `cache:katalog_kopi` stays untouched, and an operator alert emits.
  2. **Given** `cache:katalog_kopi` has expired and Google Sheets is unreachable, **When** a chat turn requests catalog discovery, **Then** Hermes returns a bounded service-degraded notice (`503` / fallback advisory) without crashing.

### Edge Cases & Unwanted Behavior
- **Duplicate / Concurrent Refresh**: Concurrent `/refresh_catalog` calls or TTL-expiry stampedes MUST serialize via `SET lock:refresh:katalog_kopi {token} NX PX 5000`.
- **Dependency Unavailability**: If Redis is unreachable, Hermes MUST fail closed for stock-bound quotes and return a deterministic `503` error envelope rather than guessing stock.
- **Malformed or Poisoned Cache Payload**: Unknown SKUs outside the 8 canonical `RKB-*` literals or unexpected JSON keys MUST be rejected by `ConfigDict(extra="forbid")`.
- **Zero-Stock vs Origin Rejection**: A canonical Argopuro SKU with `stock:{sku} <= 0` MUST return sold-out alternatives, never `ORIGIN_REJECTED`.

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
| `RefreshMutex` | `lock:refresh:katalog_kopi` | `unlocked -> locked -> released \| expired` | Acquired via `SET ... NX PX 5000`; released via token-checked Lua |
| `LiveSkuStock` | `stock:{sku}` | `available (> 0) <-> depleted (0)` | Decimal `kg` value under `noeviction` + AOF; authoritative over `stok_tersedia_kg` |

### State Transition Guardrails
- **Read-Only Cache**: `cache:katalog_kopi` SHALL NOT be rewritten by order reservation or rollback paths.
- **Static SKU Ceiling**: Only the 8 canonical `RKB-*` SKUs (`RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`) are valid.
- **Strict Validation**: All Pydantic v2 models MUST use `Annotated[T, Field(...)]` and `ConfigDict(extra="forbid")`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Chat-turn Google Sheets reads | `0` requests per turn | `pytest` with Redis stub & network assertion |
| `SC-002` | Cache read & Pydantic validation latency | `< 15 ms` p99 | `pytest` benchmark on `TerroirProductVO` |
| `SC-003` | Canonical 8-SKU & nullable drip coverage | `100%` pass rate | `pytest` unit suite (`L0`/`L1`) |
| `SC-004` | Poisoned Sheets payload rejection | `100%` preserved prior cache | `pytest` / `bun test` refresh contract suite |

---

## 6. Architectural & Seam Decisions

- **Proposed Dossier**:
  - `dossiers/TECH-001-catalog-discovery.md` — Defines the `cache:katalog_kopi` JSON Schema, `TerroirProductVO` (`Annotated[...]` + `ConfigDict(extra="forbid")`), `stock:{sku}` overlay, and `/refresh_catalog` mutex ownership.
- **Bounded Surfaces Modified**:
  - `hermes/`: Read-only Redis catalog loader, `TerroirProductVO` validation, and FastAPI `/v1/chat/completions` catalog context injection.
  - `workflows/`: n8n `WF-03` `/refresh_catalog` Google Sheets reader, validation gate, and `cache:katalog_kopi` writer.
- **Cross-Boundary Interactions**:
  - `n8n` -> `Google Sheets`: Read-only `Katalog_Kopi` fetch during `/refresh_catalog` under `lock:refresh:katalog_kopi`.
  - `n8n` -> `Redis`: `SET cache:katalog_kopi <json> EX 300`.
  - `Hermes` -> `Redis` (`rkb_internal`): `GET cache:katalog_kopi` and `MGET stock:{sku}`.
- **Public-Seam Testing Decisions**:
  - Test Hermes via `pytest` + FastAPI `TestClient` against `/v1/chat/completions` with an injected fake Redis client.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Redis 7.2 runs with `noeviction` and AOF enabled inside `rkb_internal`.
- `Katalog_Kopi` retains the 12 canonical columns plus optional `harga_25kg_green_idr` B2B reference.

### Open Clarifications (Strictly <= 3 Markers)
1. `[NEEDS CLARIFICATION: Confirm whether 25kg B2B green-bean pricing is surfaced only as advisory text in catalog discovery or deferred to a future OrderLifecycle tier.]`

### Out of Scope
- Atomic stock decrement and reservation rollback (`OrderLifecycle`, `scripts/lua/**`).
- Google Sheets writes (prohibited by Zero-Write Sheets invariant).
- Three-Layer Terroir Defense redirection rules (`terroir-defense`, `TECH-002`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Keep `cache:katalog_kopi` read-only for Hermes and `stock:{sku}` authoritative for quantity. | Rewrite `cache:katalog_kopi` during order reservation or cancellation. |
| Enforce `Annotated[T, Field(...)]` and `ConfigDict(extra="forbid")` on all catalog models. | Use bare `Field(...)` defaults or allow `extra="ignore"` on untrusted cache JSON. |
| Use `bun run .agents/scripts/sdd/cli.ts ...` for SDD lifecycle commands. | Reference retired `bin/rkb` or commit `RSH-*` files into the repo. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, `tier: "subfeature"`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters without implementation file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Requirements use EARS + RFC 2119 (`<= 500` chars) with matching `#### Scenario:` and `Scenario:` names.
- [x] `[NEEDS CLARIFICATION: ...]` count is `<= 3`.
- [ ] `bun run .agents/scripts/sdd/cli.ts validate --feature catalog-discovery --json` passes with zero errors.
