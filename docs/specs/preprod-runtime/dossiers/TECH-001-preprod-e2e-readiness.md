---
id: TECH-001
title: "Pre-Production E2E Readiness: WF-03 Bindings, n8n SQLite Hygiene & WF-07 Timeout Attribution"
category: technical-spec
status: accepted
domain: "preprod-e2e-readiness"
date: "2026-12-04"
decision_makers: ["user", "architect"]
governing_tickets: ["RKB-E2E-001", "RKB-E2E-002"]
supersedes: []
---

# TECH-001: Pre-Production E2E Readiness

> **[One-Way Door] Approval Notice:** This dossier governs edits to `workflows/**` (one of the 5 One-Way Door paths in `rkb-chatbot`). Explicit human approval was granted during `/grilling` Round 1 (`Q1`–`Q4`, `2026-12-04`) prior to Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Pre-production n8n (`WF-01`..`WF-08`), Redis (`rkb-redis-preprod`), and E2E evaluator (`tests/e2e/rkb-preprod-e2e.test.ts`), governed by `RKB-E2E-001` and `RKB-E2E-002`.
  - Brownfield One-Way Door constraint: edits to `workflows/**` must preserve `active: false` in git, `<= 25` nodes per workflow, `rkb_internal` (`172.28.10.0/24`) isolation, Pola A `< 50 ms` ingress, and Zero-Write Google Sheets on `Katalog_Kopi`.
- **Explicit Non-Goals (with Rationale):**
  - **Enabling `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all` permanently:** *Rationale:* Increases SQLite write contention and disk growth; deterministic `422` error attribution in `WF-07` provides visibility without bloating `execution_entity`.
  - **Mutating `scripts/lua/**`, `hermes/**`, or `workers/**`:** *Rationale:* Primary-source research (`RSH-RKB-E2E-001.md`, `RSH-RKB-E2E-002.md`) confirmed Redis, `qris-staging`, `pdf-staging`, and `Hermes` are healthy; failures originate in `WF-03`, `WF-07`, and `rkb-n8n-preprod` SQLite state.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / E2E Evaluator"]
        E2E["tests/e2e/rkb-preprod-e2e.test.ts"]
        GS["Google Sheets (Katalog_Kopi RO / Pesanan_B2B)"]
    end

    subgraph TZ_EDGE["Trust Zone: n8n Pre-Prod (:5678)"]
        WF03["WF-03 Refresh Catalog (rkb-refresh-auth)"]
        WF07["WF-07 Checkout (Bounded Timeout + 422 Attr)"]
        SQLITE[("n8n database.sqlite (Clean 8 Active Rows)")]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("rkb-redis-preprod (:6379)")]
        HERMES["rkb-hermes-preprod (:8642)"]
        QRIS["qris-staging Worker"]
    end

    E2E -->|"POST /webhook/refresh_catalog (X-Settlement-Secret)"| WF03
    WF03 -->|"Read & Normalize 8 SKUs"| GS
    WF03 -->|"SET cache:katalog_kopi EX 300 (rkb-redis-preprod)"| REDIS
    HERMES -->|"rkb_lookup_catalog"| REDIS
    E2E -->|"POST /webhook/checkout"| WF07
    WF07 -->|"Lua CAS + Paycode"| REDIS
    WF07 -->|"POST /qris/generate"| QRIS
    WF07 -->|"Bounded Append"| GS
    WF03 --- SQLITE
    WF07 --- SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Deterministic, idempotent workflow imports into `rkb-n8n-preprod` without manual UI credential re-binding.
  2. Complete removal of SQLite row corruption (`9I1eKvZvnkEBfYna`) and duplicate `active=0` workflows without losing `WF-01`..`WF-08` bindings.
  3. Bounded checkout latency (`executionTimeout` + node timeouts) and zero-blind-spot `422` diagnostics under `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep manual UI bindings and unbounded nodes | Zero code diff | Re-imports break auth/Redis; `53.5 s` opaque `422`s persist | **Rejected** — fails all 3 drivers |
| **Option 1: Declarative Bindings + Clean SQLite + Bounded Timeouts** | Declare `rkb-refresh-auth`/`rkb-redis-preprod` in `WF-03`, clean SQLite + re-import, set `executionTimeout` (`WF-01`..`WF-08`), bound `Append Pesanan_B2B`, attribute `422` errors | Satisfies all drivers with minimal blast radius | Requires backed-up SQLite cleanup on live pre-prod | **Accepted** — minimal, deterministic, reversible |
| **Option 2: Enable `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all`** | Persist all n8n executions to SQLite | Captures `422` runs automatically | Adds SQLite write contention and requires container restart | **Rejected** — violates hygiene & non-restart goal |

- **Decision Outcome & Consequences:**
  - *Positive:* Re-importing `WF-03` preserves `X-Settlement-Secret` auth and Redis writes; `WorkflowPublicationOutboxConsumer` errors stop; `WF-07` cannot hang past bounded timeout and reports failing node on `422`.
  - *Negative / Debt:* `rkb-n8n-preprod` SQLite cleanup is a one-time operational step on the pre-prod volume; credential IDs (`rkb-refresh-auth`, `rkb-redis-preprod`) are coupled to pre-prod bootstrap IDs.
  - *Reversibility / One-Way Door Classification:* `workflows/**` edits are `[One-Way Door]` (approved in `/grilling`); SQLite cleanup is guarded by a pre-cleanup file backup.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Commit/update `workflows/wf03-refresh-catalog.json` (credential bindings + comma-decimal & `RKB-ARG-TESTER` fixes), `workflows/wf07-checkout.json` (bounded `Append Pesanan_B2B` timeout/retry + `422` error attribution), and `settings.executionTimeout` across `WF-01`..`WF-08`.
  2. Back up `/home/node/.n8n/database.sqlite` in `rkb-n8n-preprod`, delete corrupted `9I1eKvZvnkEBfYna` (+ `workflow_history`) and the 7 duplicate `active=0` rows, re-import & activate clean `WF-03`, and `DEL stock:RKB-ARG-TESTER` in `rkb-redis-preprod`.
  3. Run `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts --timeout 60000` until 100% green and author `docs/qa/field-review-e2e-live.md`.
- **Rollback Path:** Restore `/home/node/.n8n/database.sqlite` from backup and `git restore workflows/`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/refresh_catalog` | Inbound -> `WF-03` | HTTPS/HTTP + `X-Settlement-Secret` (`rkb-refresh-auth`) | `executionTimeout: 30s` | `lock:refresh_catalog` |
| `WF-03` -> `rkb-redis-preprod` | Internal (`rkb_internal`) | Redis RESP (`rkb-redis-preprod`, `rkb-redis:6379`) | `< 2 s` | `cache:katalog_kopi` (`EX 300`) |
| `POST /webhook/checkout` | Inbound -> `WF-07` | HTTPS/HTTP + `X-Internal-Secret` | `executionTimeout: 45s`; `Append Pesanan_B2B` timeout `<= 10000 ms`, `maxTries: 2` | `order:{order_id}:status` |

- **Contract Stability:** `cache:katalog_kopi` JSON shape and `ALLOWED_SKUS` (8 SKUs) remain unchanged; `422` error responses retain `{ ok: false, status: "ERROR", error: string }` with failing-node attribution appended to `error`.

### 3.2 Persistence, Cache & Lock Contracts

- **`cache:katalog_kopi`:** JSON array of 8 canonical SKU objects (`RKB-ARG-NAT`, `RKB-ARG-WSH`, `RKB-ARG-HONEY`, `RKB-ARG-TAPAI`, `RKB-ARG-WINE`, `RKB-ROB-NAT`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`), `EX 300`. `cupping_score` and `stok_tersedia_kg` are finite JS numbers (comma decimals normalized). `RKB-ARG-TESTER` is skipped before strict SKU validation.
- **Credential Bindings in `workflows/wf03-refresh-catalog.json`:**
  - `wf03-webhook`: `credentials.httpHeaderAuth = { id: "rkb-refresh-auth", name: "RKB Refresh Header Auth" }`
  - `wf03-set-cache`: `credentials.redis = { id: "rkb-redis-preprod", name: "RKB Redis Preprod" }`
- **`workflow_entity` Hygiene:** Exactly 8 canonical rows (`WF-01`..`WF-08`), all `active=1`, zero duplicate `active=0` rows, zero corrupted JSON columns, and explicit `settings.executionTimeout` (`30`–`60` seconds).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> CorruptedOrStale: RKB-E2E-001 / RKB-E2E-002
    state CleanRuntime {
        [*] --> Synced: SQLite Cleaned & WF-03 Imported
        Synced --> CatalogPopulated: POST /webhook/refresh_catalog (200)
        CatalogPopulated --> CheckoutReady: 8 SKUs Cached (EX 300)
    }
    CorruptedOrStale --> CleanRuntime: Backup + Purge + Import
    CheckoutReady --> OrderPending: POST /webhook/checkout (200)
    CheckoutReady --> OrderRolledBack: Downstream Error (422 + Node Attr)
    OrderPending --> [*]
    OrderRolledBack --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `CorruptedOrStale -> Synced` | `CLEAN_AND_IMPORT` | SQLite backup created | `Synced` | Remove `9I1eKvZvnkEBfYna` + 7 `active=0` rows; import `WF-03`; `DEL stock:RKB-ARG-TESTER` |
| `Synced -> CatalogPopulated` | `REFRESH_CATALOG` | Valid `X-Settlement-Secret` | `CatalogPopulated` | `SET cache:katalog_kopi ... EX 300` (8 SKUs, `RKB-ARG-TESTER` skipped) |
| `CheckoutReady -> OrderPending` | `CHECKOUT_OK` | Stock reserved & QRIS OK | `OrderPending` | `order:{id}:status = PENDING_PAYMENT`, `200 OK` |
| `CheckoutReady -> OrderRolledBack` | `CHECKOUT_FAIL` | Downstream node error/timeout | `OrderRolledBack` | `Compensate Rollback Order`, `422` with failing node name |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-001-checkout-error.json",
  "title": "Wf07CheckoutErrorResponse",
  "type": "object",
  "properties": {
    "ok": { "const": false },
    "status": { "const": "ERROR" },
    "order_id": { "type": "string" },
    "failing_node": { "type": "string", "minLength": 1 },
    "error": { "type": "string", "minLength": 1 }
  },
  "required": ["ok", "status", "error"],
  "unevaluatedProperties": false
}
```

```typescript
export interface Wf07CheckoutErrorResponse {
  readonly ok: false;
  readonly status: "ERROR";
  readonly order_id?: string;
  readonly failing_node?: string;
  readonly error: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `WF-03` Webhook Auth | Missing credential binding on import | `403` on valid secret | E2E Group 2 / `wf03` JSON check | Declare `rkb-refresh-auth` in `workflows/wf03-refresh-catalog.json` |
| `WF-03` Redis Write | Unbound `rkb-redis-preprod` swallowed by `continueErrorOutput` | `cache:katalog_kopi` stays empty | `EXISTS cache:katalog_kopi == 0` | Declare `rkb-redis-preprod` in `workflows/wf03-refresh-catalog.json` |
| `WF-07` `Append Pesanan_B2B` | Google Sheets socket hang / IPv6 `ENETUNREACH` | `53.5 s` stall before `422` | Checkout latency `> 15 s` | Set explicit request timeout (`10000 ms`), cap `maxTries: 2`, set `executionTimeout: 45` |
| `n8n` `workflow_entity` | Corrupted JSON or duplicate `active=0` rows | `SQLITE_CORRUPT` & outbox loop | `JSON.parse(nodes)` / `docker logs` | Backup SQLite, delete corrupted/duplicate rows, clean CLI/API import |

### 4.2 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `AUTH_INVALID` | `403` | No (`4xx`) | Safe; no cache mutation | Verify `X-Settlement-Secret` matches `SETTLEMENT_SECRET` |
| `CATALOG_SCHEMA_ERROR` | `422` | No (`4xx`) | `lock:refresh_catalog` released | Inspect `Katalog_Kopi` sheet for non-canonical SKUs |
| `CHECKOUT_ROLLBACK` | `422` | Yes after inspection | Stock & paycode rolled back atomically | Inspect `failing_node` / `error` before retry |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | E2E / Webhook Client | `X-Settlement-Secret` / `X-Internal-Secret` authenticated `POST` | Unauthenticated catalog refresh or checkout |
| `TZ_EDGE -> TZ_INTERNAL` | `rkb-n8n-preprod` | `rkb_internal` Redis (`rkb-redis:6379`) & Hermes (`:8642`) | Public egress from Hermes or Sheets writes to `Katalog_Kopi` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized `POST /webhook/refresh_catalog` | `rkb-refresh-auth` (`X-Settlement-Secret` = `SETTLEMENT_SECRET`) | Live E2E Group 2 (`403` negative check) |
| **Tampering** | Stale/tester SKU `RKB-ARG-TESTER` enters `cache:katalog_kopi` | `STAGING_TESTER_SKUS` skip + strict 8 `ALLOWED_SKUS` check | `workflows/tests/catalog.test.ts` (L1) |
| **Repudiation** | Silent `422` rollback with unknown failing node | `failing_node` + `error` surfaced in `Prepare Webhook Ack` & Redis log | `WF-07` contract / E2E Group 3 |
| **Info Disclosure** | Secrets printed during SQLite/credential inspection | Never log raw secrets; compare SHA-256 prefixes only | `lint:security` / `RSH-*.md` |
| **Denial of Service** | Unbounded Google Sheets hang stalls `WF-07` for `> 50 s` | Explicit node timeout (`10 s`) + `executionTimeout` (`30`–`60 s`) | `validate:workflows:deep` & E2E Group 3 |
| **Elevation of Privilege** | Duplicate `active=0` or corrupted workflows hijacking webhooks | `workflow_entity` / `webhook_entity` 1-to-1 cleanup | Live SQLite audit |

## 6. Observability, Invariants & Traceability

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON & static lint | In-memory | `mise run validate:workflows:deep` & `mise run lint:code` |
| `L1` | `WF-03` catalog normalization & tester skip | Bun test runner | `(cd workflows && bun test)` |
| `L4` | Live 6-group E2E suite | Pre-prod stack (`5678`, `6379`, `8642`, Workers staging) | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts --timeout 60000` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-03` MUST declare `rkb-refresh-auth` and `rkb-redis-preprod` credential bindings and normalize comma decimals while skipping `RKB-ARG-TESTER`. | `L1` `catalog.test.ts` + `L4` Group 2 | `RKB-E2E-001` |
| **INV-02** | `rkb-n8n-preprod` `workflow_entity` MUST hold zero corrupted rows and zero duplicate `active=0` rows, and Redis MUST hold zero `stock:RKB-ARG-TESTER` keys. | Live SQLite & Redis audit + `L4` Group 2 | `RKB-E2E-001`, `RKB-E2E-002` |
| **INV-03** | `WF-01`..`WF-08` MUST set `executionTimeout` in `settings`, `WF-07` `Append Pesanan_B2B` MUST bound timeout/retry, and `WF-07` `422` responses MUST attribute the failing node. | `L0` `validate:workflows:deep` + `L4` Group 3 | `RKB-E2E-002` |
