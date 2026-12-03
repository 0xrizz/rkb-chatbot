---
id: TECH-013
title: "Preprod Catalog Cache Auto-Refresh in WF-03"
category: technical-spec
status: accepted
domain: "catalog-discovery"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-102"]
supersedes: []
---

# TECH-013: Preprod Catalog Cache Auto-Refresh in WF-03

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 1 (`CatalogDiscovery`), governing issue `RKB-102` extending `TECH-001`.
  - `[One-Way Door]` classification: Modifies `workflows/wf03-refresh-catalog.json` (currently 17 nodes, max 25 nodes).
- **Explicit Non-Goals (with Rationale):**
  - **Increasing `cache:katalog_kopi` TTL Beyond `EX 300`:** Excluded — *Rationale:* 5-minute TTL bounds stale price/stock exposure while 4-minute refresh keeps the key warm.
  - **Mutating Google Sheets:** Excluded — *Rationale:* Violates Zero-Write Sheets invariant (`INV-03`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Scheduled"]
        ADMIN["Admin Webhook POST /webhook/refresh_catalog"]
        CRON["n8n Schedule Trigger (*/4 * * * *)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (WF-03 <= 25 nodes)"]
        AUTH["Verify Admin Whitelist (Webhook only)"]
        LOCK["Acquire Refresh Lock (lock:refresh_catalog NX EX 30)"]
        SHEETS["Read Google Sheets Katalog_Kopi (RO)"]
        VALID["Validate Canonical 8 SKUs"]
        RESP["Respond to Webhook (Webhook only)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 cache:katalog_kopi EX 300")]
    end

    ADMIN --> AUTH --> LOCK
    CRON --> LOCK
    LOCK --> SHEETS --> VALID --> REDIS
    VALID --> RESP
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Keep `cache:katalog_kopi` (`EX 300`) continuously warm in pre-production so `Hermes` does not return `503 catalog_unavailable`.
  2. Respect the 25-node n8n workflow limit (`WF-03` currently has 17 nodes).
  3. Preserve `POST /webhook/refresh_catalog` admin-whitelisted manual refresh and `lock:refresh_catalog` mutual exclusion.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Webhook-only refresh | Zero edits | Cache expires every 5 min (`TTL = -2`) | **Rejected** — breaks `Hermes` in preprod |
| **Option 1: Add 4-Min `Schedule Trigger` (`*/4 * * * *`)** | Add `Schedule Trigger` + trigger-source guard into existing lock/Sheets/Redis pipeline | Keeps `EX 300` warm with 60s overlap; preserves manual webhook; `<= 20` nodes | Must skip `Respond to Webhook` on cron runs | **Accepted** — minimal, safe, within node cap |
| **Option 2: Separate Cron Workflow** | Create `WF-08` duplicating Sheets + Redis logic | Zero `WF-03` edits | Duplicates validation & lock logic | **Rejected** — unnecessary duplication |

- **Decision Outcome & Consequences:**
  - *Positive:* `cache:katalog_kopi` refreshes every 4 minutes (`*/4 * * * *`), eliminating `TTL = -2` gaps and `Hermes` `503` circuit-breaker trips.
  - *Negative / Debt:* Cron executions must guard `Respond to Webhook` nodes so n8n does not error on missing HTTP response context.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — edits `workflows/wf03-refresh-catalog.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Add `Schedule Trigger` (`*/4 * * * *`) and webhook-origin guard to `workflows/wf03-refresh-catalog.json`, validate node count `<= 25`, and activate in n8n.
- **Rollback Path:** `git restore workflows/wf03-refresh-catalog.json` and re-import `WF-03`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `Schedule Trigger` (`*/4 * * * *`) | Internal (`WF-03`) | n8n cron scheduler | `< 10 s` | `lock:refresh_catalog` |
| `POST /webhook/refresh_catalog` | Inbound | HTTPS + Admin Whitelist (`ADMIN_CHAT_ID`) | `< 10 s` | `lock:refresh_catalog` |
| `Read Google Sheets Katalog_Kopi` | Outbound (RO) | Service Account OAuth2 (`KATALOG_KOPI_DOC_ID`) | `< 5 s` | Read-only |
| `Set Catalog Cache EX 300` | Internal | Redis `SET cache:katalog_kopi <json> EX 300` | `< 250 ms` | `lock:refresh_catalog` |

### 3.2 Persistence, Cache & Lock Contracts

- **`cache:katalog_kopi`:** Redis `String` JSON array of canonical SKUs, `EX 300` (5 minutes).
- **`lock:refresh_catalog`:** Redis mutex (`SET ... NX EX 30`) with token-checked Lua release so concurrent webhook + schedule triggers never race.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Triggered: Webhook or Schedule (*/4 * * * *)
    Triggered --> LockAcquired: SET lock:refresh_catalog NX EX 30
    Triggered --> Conflict: Lock Held (409 if Webhook)
    LockAcquired --> Validated: Read Sheets & Validate 8 SKUs
    LockAcquired --> Failed: Sheets Error or Invalid Schema
    Validated --> CacheWarm: SET cache:katalog_kopi EX 300
    CacheWarm --> [*]: Release Lock (+ 200 OK if Webhook)
    Failed --> [*]: Release Lock (+ 422/503 if Webhook)
    Conflict --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Triggered` | `CRON_TICK` | `*/4 * * * *` | `Triggered` | `trigger_source = "schedule"` |
| `[*] -> Triggered` | `WEBHOOK_POST` | Admin whitelist valid | `Triggered` | `trigger_source = "webhook"` |
| `Triggered -> LockAcquired` | `ACQUIRE_LOCK` | `SET NX EX 30` returns `OK` | `LockAcquired` | Hold token until completion |
| `Validated -> CacheWarm` | `SCHEMA_OK` | All canonical SKUs valid | `CacheWarm` | `SET cache:katalog_kopi EX 300` + release lock |
| `CacheWarm -> [*]` | `COMPLETE` | `trigger_source == "webhook"` | `[*]` | Emit `Respond 200 OK`; skip if `schedule` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-013-refresh-trigger.json",
  "title": "CatalogRefreshTriggerContext",
  "type": "object",
  "properties": {
    "trigger_source": { "type": "string", "enum": ["webhook", "schedule"] },
    "lock_token": { "type": "string", "minLength": 8 },
    "cache_ttl_seconds": { "type": "integer", "const": 300 }
  },
  "required": ["trigger_source", "lock_token", "cache_ttl_seconds"],
  "unevaluatedProperties": false
}
```

```typescript
export interface CatalogRefreshTriggerContext {
  readonly trigger_source: "webhook" | "schedule";
  readonly lock_token: string;
  readonly cache_ttl_seconds: 300;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `Schedule` + `Webhook` | Simultaneous trigger | `409` or duplicate Sheets read | `Acquire Refresh Lock` returns `nil` | Mutex drops duplicate; cron exits cleanly without error |
| Google Sheets API | `429` / `503` transient failure | Refresh aborted | `onError` branch in Sheets node | Release lock, retain existing `cache:katalog_kopi` if TTL > 0; retry next 4-min tick |
| `Respond to Webhook` | Executed during `schedule` run | n8n execution error | `trigger_source == "schedule"` | Guard webhook response nodes with `trigger_source == "webhook"` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_REFRESH_LOCKED` | `409` | Yes (`409` / backoff) | Safe; active refresh in flight | Skip or retry after 5 s |
| `RKB_CATALOG_SCHEMA_INVALID` | `422` | No (`4xx`) | Safe; `cache:katalog_kopi` untouched | Fix `Katalog_Kopi` sheet row |
| `RKB_SHEETS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; `cache:katalog_kopi` untouched | Wait for next 4-min schedule tick |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Admin Webhook | `POST /webhook/refresh_catalog` (whitelisted) | Unauthenticated refresh |
| `TZ_EDGE -> Google Sheets` | `WF-03` | Read-only `Katalog_Kopi` | Any `append`/`update` on Sheets |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Non-admin calls `/webhook/refresh_catalog` | `Verify Admin Whitelist` rejects with `403` | `L1` (`workflows/tests/`) |
| **Tampering** | Malformed Sheets row overwrites cache | `Validate Canonical 8 SKUs` aborts before Redis `SET` | `L1` (`workflows/tests/`) |
| **Repudiation** | Unlogged scheduled refresh failure | Structured log with `trigger_source` & `status` | `L1` (`workflows/tests/`) |
| **Info Disclosure** | Service account key in error payload | `Respond 503` omits credentials and stack traces | `L0` (`edge/cli.ts check`) |
| **Denial of Service** | Overlapping cron + webhook stampedes Sheets | `lock:refresh_catalog` (`NX EX 30`) | `L3` Redis (`16379`) |
| **Elevation of Privilege** | `WF-03` writes back to Google Sheets | Read-only Sheets node; Zero-Write invariant | `L0` (`validate:workflows:deep`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit `traceId`, `trigger_source` (`webhook` | `schedule`), `skuCount`, and `latencyMs`.
- **Rollback Triggers:**
  - Revert if `WF-03` exceeds 25 nodes or scheduled runs fail due to unguarded `Respond to Webhook` calls.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-03` MUST include a `*/4 * * * *` `Schedule Trigger` refreshing `cache:katalog_kopi` (`EX 300`) while remaining `<= 25` nodes. | `L0`/`L1` (`validate:workflows:deep`, `bun test`) | `RKB-102` |
| **INV-02** | `WF-03` MUST acquire `lock:refresh_catalog` (`NX EX 30`) before reading Sheets and release it on all exit paths. | `L1`/`L3` (`bun test`, Redis `16379`) | `RKB-102` |
| **INV-03** | Scheduled runs MUST bypass `Respond to Webhook` nodes cleanly without execution errors. | `L1` (`workflows/tests/`) | `RKB-102` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow node count `<= 25` & schema validation | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | Cron + webhook trigger branching & lock guard | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-03` container + Redis `cache:katalog_kopi` | Docker `rkb_internal` | `tdd/cli.ts verify --layer L2` |
| `L3` | Redis `lock:refresh_catalog` & `EX 300` TTL | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end warm-cache Hermes lookup | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
