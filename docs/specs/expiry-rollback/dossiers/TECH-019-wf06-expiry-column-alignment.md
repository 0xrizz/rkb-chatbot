---
id: TECH-019
title: "WF-06 Expiry Reaper & Pesanan_B2B Dual-Column Alignment"
category: technical-spec
status: draft
domain: "expiry-rollback"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-108"]
supersedes: []
---

# TECH-019: WF-06 Expiry Reaper & Pesanan_B2B Dual-Column Alignment

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 7 (`ExpiryRollback`), governing issue `RKB-108` extending `TECH-006` (`WF-06`).
  - **Live Staging Sheet & Workflow Finding:** Live `Pesanan_B2B!1:1` contains both `status` and `status_pesanan`. Currently `workflows/wf06-expiry-rollback.json` (`Update Pesanan_B2B`) updates only `status_pesanan: "={{ $json.target_status }}"` (`EXPIRED` or `CANCELLED`), leaving `status` as `PENDING_PAYMENT`.
  - `[One-Way Door]` classification: Modifies `workflows/wf06-expiry-rollback.json` to update both `status` and `status_pesanan` to `$json.target_status` (`EXPIRED` | `CANCELLED`) and verifies the 1-minute `Expiry Schedule Trigger` -> `orders:pending_expiry` -> `rollback_order.lua` -> Telegram notice loop.
- **Explicit Non-Goals (with Rationale):**
  - **Changing `WF-06` 60-Second Cron Cadence or `rollback_order.lua`:** Excluded — *Rationale:* `Expiry Schedule Trigger` (60s) and `Execute Atomic Rollback` (`rollback_order.lua`) already satisfy L3 atomic stock/paycode restoration and Redlock mutexes.

```mermaid
flowchart LR
    CRON["WF-06 Expiry Schedule Trigger (60s)"] --> SCAN["Scan orders:pending_expiry (ZRANGEBYSCORE -inf now)"]
    SCAN -->|"Expired IDs"| ROLL["Execute Atomic Rollback (rollback_order.lua -> EXPIRED)"]
    ROLL -->|"committed == true"| GS["Update Pesanan_B2B (status & status_pesanan = EXPIRED)"]
    GS --> TG["Send Telegram Rollback Notice (if chat_id > 0)"]
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Keep `Pesanan_B2B` `status` and `status_pesanan` synchronized when `WF-06` expires or cancels an order (`EXPIRED` / `CANCELLED`), matching `TECH-017` (`WF-04`).
  2. Verify end-to-end 1-minute expiry reaping of `WF-07`-created `orders:pending_expiry` entries in staging.
  3. Keep `WF-06` at `<= 25` nodes (currently 20 nodes).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Keep `status_pesanan` Only in `WF-06`** | Leave `WF-06` unchanged | Zero edits | `status` column remains `PENDING_PAYMENT` on expired orders | **Rejected** — causes split-brain with `WF-04` |
| **Option 1: Write Both `status` & `status_pesanan` in `WF-06`** | Set `status: "={{ $json.target_status }}"` and `status_pesanan: "={{ $json.target_status }}"` in `Update Pesanan_B2B` | Zero node growth (`20` nodes); full parity with `TECH-017` | Updates two columns | **Accepted** — non-destructive & consistent |

- **Decision Outcome & Consequences:**
  - *Positive:* Both `status` and `status_pesanan` transition cleanly to `EXPIRED` or `CANCELLED` in `Pesanan_B2B`, and stock + payment code + `pending_nominal:*` are restored within 60 seconds of expiry.
  - *Negative / Debt:* None; `WF-06` node count remains 20/25.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/wf06-expiry-rollback.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `Update Pesanan_B2B` in `workflows/wf06-expiry-rollback.json` to map both `status` and `status_pesanan` to `={{ $json.target_status }}` and re-import into n8n.
- **Rollback Path:** `git restore workflows/wf06-expiry-rollback.json`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `ZRANGEBYSCORE orders:pending_expiry` | Internal (`WF-06 -> Redis`) | Redis TCP (`-inf`, `nowEpoch`, `LIMIT 0 50`) | `< 1,500 ms` | Read-only scan |
| `rollback_order.lua` | Internal (`WF-06 -> Redis`) | `EVAL` under `lock:order:{id}` + `lock:sku:{sku}` | `< 1,500 ms` | `order_id` (`PENDING_PAYMENT` CAS) |
| `Update Pesanan_B2B` | Outbound (`WF-06 -> Sheets`) | Google Sheets SA (`matchingColumns: ["order_id"]`) | `< 5,000 ms` | `order_id` |
| `POST /bot{token}/sendMessage` | Outbound (`WF-06 -> Telegram`) | HTTPS/HTTP (`chat_id`, `tg_text`, `reorder_callback_data`) | `< 10,000 ms` | `order_id` |

### 3.2 Persistence, Cache & Lock Contracts

- **`WF-06` `Update Pesanan_B2B` Column Mapping:**
  - `order_id`: `={{ $json.order_id }}` (match key)
  - `status`: `={{ $json.target_status }}` (`"EXPIRED"` | `"CANCELLED"`)
  - `status_pesanan`: `={{ $json.target_status }}` (`"EXPIRED"` | `"CANCELLED"`)

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> ExpiredCandidate: ZRANGEBYSCORE orders:pending_expiry
    ExpiredCandidate --> RolledBack: rollback_order.lua OK
    ExpiredCandidate --> Aborted: ABORTED_ALREADY_PAID / TERMINAL -> ZREM
    RolledBack --> SheetsUpdated: Update status & status_pesanan
    SheetsUpdated --> NoticeSent: chat_id > 0 -> sendMessage
    SheetsUpdated --> [*]: chat_id <= 0 -> Skip Notice
    NoticeSent --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `ExpiredCandidate -> RolledBack` | `ROLLBACK_CAS` | `order:{id}:status == PENDING_PAYMENT` | `RolledBack` | Restore `stock:{sku}`, `ZREM active_codes`, `DEL pending_nominal`, `ZREM orders:pending_expiry` |
| `RolledBack -> SheetsUpdated` | `UPDATE_SHEETS` | `committed === true` | `SheetsUpdated` | Set `status` and `status_pesanan` to `EXPIRED` or `CANCELLED` |
| `SheetsUpdated -> NoticeSent` | `SEND_TG_NOTICE` | `chat_id > 0` | `NoticeSent` | Send expiry notice with reorder inline button |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-019-pesanan-b2b-expiry.json",
  "title": "PesananB2BExpiryUpdate",
  "type": "object",
  "properties": {
    "order_id": { "type": "string", "minLength": 4 },
    "status": { "type": "string", "enum": ["EXPIRED", "CANCELLED"] },
    "status_pesanan": { "type": "string", "enum": ["EXPIRED", "CANCELLED"] }
  },
  "required": ["order_id", "status", "status_pesanan"],
  "unevaluatedProperties": false
}
```

```typescript
export interface PesananB2BExpiryUpdate {
  readonly order_id: string;
  readonly status: "EXPIRED" | "CANCELLED";
  readonly status_pesanan: "EXPIRED" | "CANCELLED";
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `Execute Atomic Rollback` | `ABORTED_ALREADY_PAID` | Paid order in expiry ZSET | Lua error reply | `ZREM orders:pending_expiry` and skip Sheets/TG |
| `Update Pesanan_B2B` | Sheets API transient error | Sheet lags behind Redis | `Record Sheets Sync Error` | Stock already restored in Redis; continue to TG notice |
| `Send Telegram Rollback Notice` | `chat_id <= 0` or TG error | User not notified | `Record Telegram Notice Error` | Non-blocking; stock & Sheets already updated |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_ABORTED_ALREADY_PAID` | `409` | No (`4xx`) | Prune from `orders:pending_expiry`; no stock change | No action needed |
| `RKB_ROLLBACK_ITEM_FAILED` | `500` | Yes (`5xx`) | Item stays in `orders:pending_expiry` for next 60s tick | Reaped on next cron run |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `WF-06 -> Redis` | n8n `WF-06` | `ZRANGEBYSCORE orders:pending_expiry`, `rollback_order.lua` | Rolling back `PAID` orders |
| `WF-06 -> Sheets` | Google SA | Update `status` & `status_pesanan` on `Pesanan_B2B` | Modifying `Katalog_Kopi` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Stale `Manual Cancel` callback | `Answer Callback Query` + `Handle Stale Callback Query` | `L1` (`workflows/tests/`) |
| **Tampering** | Race between `/settle` and `WF-06` | Redlock `lock:order:{id}` + Lua `status == PENDING_PAYMENT` guard | `L3` (`test:redis:lua`) |
| **Repudiation** | Silent rollback failure | Structured `ROLLBACK_ITEM_FAILED` log with `traceId` | `L1` |
| **Info Disclosure** | Redis keys leaked in TG notice | User-safe Indonesian expiry message only | `L1` |
| **Denial of Service** | Unbounded expiry batch | `LIMIT 0 50` per 60s tick | `L1` |
| **Elevation of Privilege** | `WF-06` overwrites `PAID` row | `rollback_order.lua` aborts before any mutation if `PAID` | `L3` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Log `traceId`, `orderId`, `target_status`, `restoredItems`, `releasedCode`, and `latencyMs`; redact secrets.
- **Rollback Triggers:**
  - Revert if `WF-06` exceeds 25 nodes or `rollback_order.lua` L3 tests fail.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-06` `Update Pesanan_B2B` MUST write both `status` and `status_pesanan` to `$json.target_status` (`EXPIRED` or `CANCELLED`). | `L1`/`L2` (`bun test`, live Sheets) | `RKB-108` |
| **INV-02** | `WF-06` MUST reap expired `orders:pending_expiry` entries on the 60s cron via `rollback_order.lua` without mutating `PAID` orders. | `L1`/`L3` (`bun test`, `test:redis:lua`) | `RKB-108` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `WF-06` node count `<= 25` & schema | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | `Update Pesanan_B2B` dual-column mapping & cron scan | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-06 -> Redis -> Sheets -> tg-mock` | Docker `rkb_internal` + `tg-mock` | `tdd/cli.ts verify --layer L2` |
| `L3` | `rollback_order.lua` CAS & `PAID` guard | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end 1-minute expiry rollback | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
