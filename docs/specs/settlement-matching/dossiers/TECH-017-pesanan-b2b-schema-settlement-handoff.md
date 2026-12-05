---
id: TECH-017
title: "Pesanan_B2B Dual-Column Alignment & WF-04 -> WF-05 Settlement Handoff"
category: technical-spec
status: accepted
domain: "settlement-matching"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-106"]
supersedes: []
---

# TECH-017: Pesanan_B2B Dual-Column Alignment & WF-04 -> WF-05 Settlement Handoff

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 6 (`SettlementMatching`), governing issue `RKB-106` extending `TECH-009` (`WF-04`).
  - **Live Staging Sheet Finding:** Read-only inspection of live `Pesanan_B2B!1:1` (`1mQxrBvVsMoOLxhD0TRUO6-PRSSGt9aQdSdtcCu24IQ0`) confirmed row 1 headers are:
    `["order_id", "status", "status_pesanan", "settlement_ref_id", "amount_paid", "chat_id", "items_summary", "created_at"]`.
  - `[One-Way Door]` classification: Aligns `workflows/wf04-settlement.json` (`Update Pesanan_B2B PAID`) to update both `status` and `status_pesanan` to `"PAID"` (preventing split-brain between `WF-04` and `WF-06`) and verifies the `WF-04` -> `WF-05` handoff (`WF05_DELIVERY_WORKFLOW_ID`) for both MacroDroid webhook and `/settle` flows.
- **Explicit Non-Goals (with Rationale):**
  - **Dropping `status` or `status_pesanan` from Live Sheet:** Excluded — *Rationale:* Removing a column from an active staging sheet risks breaking existing formulas/views; writing `"PAID"` to both columns in `WF-04` and terminal status to both in `WF-06` (`TECH-019`) is non-destructive and backward-compatible.
  - **Modifying `WF-04` Settlement Lua CAS:** Excluded — *Rationale:* `Execute Settlement Lua CAS` in `wf04-settlement.json` already atomically checks `idemp:settle:{refId}`, `pending_nominal:{amountPaid}`, and `order:{id}:status == PENDING_PAYMENT`.

```mermaid
flowchart LR
    TRIG["MacroDroid / /settle -> POST /webhook/settlement (X-Settlement-Secret)"] --> WF04["WF-04 Settlement (14 nodes)"]
    WF04 -->|"EVAL Settlement Lua CAS"| REDIS[("Redis 7.2: order:{id}:status = PAID")]
    WF04 -->|"Update status='PAID' & status_pesanan='PAID'"| GS[("Pesanan_B2B (order_id match)")]
    WF04 -->|"Execute Workflow (WF05_DELIVERY_WORKFLOW_ID)"| WF05["WF-05 Delivery (TECH-018)"]
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Eliminate status column drift in `Pesanan_B2B` (`WF-04` currently writes `status: "PAID"` while `WF-06` writes `status_pesanan`).
  2. Ensure `WF-04` reads `order:{id}:meta` populated by `WF-07` (`TECH-014`/`TECH-015`) and forwards all required fields (`order_id`, `invoice_number`, `chat_id`, `customer_name`, `customer_email`, `items`, `subtotal_idr`, `unique_code`, `grand_total_idr`, `trace_id`, `order_status`) to `WF-05`.
  3. Keep `WF-04` at `<= 25` nodes (currently 14 nodes).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Write Only `status` in `WF-04`** | Keep `WF-04` writing `status` only | Zero edits to `WF-04` | `status_pesanan` stays `PENDING_PAYMENT` after `PAID` | **Rejected** — causes ledger inconsistency |
| **Option 1: Write Both `status` & `status_pesanan` in `WF-04` (and `WF-06`)** | Update `Update Pesanan_B2B PAID` to set both `status: "PAID"` and `status_pesanan: "PAID"` | Zero schema migration on live Sheet; 100% consistent across `WF-04`, `WF-06`, `WF-07` | Writes two columns with identical value | **Accepted** — non-destructive & backward-compatible |
| **Option 2: Rename Column in Live Sheet** | Delete `status_pesanan` or `status` | Single column | Breaks any reader expecting the other column | **Rejected** — destructive in staging |

- **Decision Outcome & Consequences:**
  - *Positive:* `Pesanan_B2B` `status` and `status_pesanan` remain synchronized on every `PAID` transition, and `WF-04 -> WF-05` handoff delivers the invoice end-to-end.
  - *Negative / Debt:* `order:{id}:meta` written by `WF-07` must match the exact field names expected by `WF-04` (`chat_id`, `items` with `unitPriceIdr`/`subtotalIdr`/`qty`/`description`, `customer_email`, `grand_total_idr`).
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/wf04-settlement.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `Update Pesanan_B2B PAID` in `workflows/wf04-settlement.json` to include `"status_pesanan": "PAID"` alongside `"status": "PAID"`, verify `WF05_DELIVERY_WORKFLOW_ID` in `.env.preprod`, and re-import `WF-04`.
- **Rollback Path:** `git restore workflows/wf04-settlement.json`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/settlement` | Inbound (`MacroDroid / /settle -> WF-04`) | HTTPS + `X-Settlement-Secret` (`$env.SETTLEMENT_SECRET`) | `< 5,000 ms` | `idemp:settle:{settlement_ref_id}` |
| `Update Pesanan_B2B PAID` | Outbound (`WF-04 -> Sheets`) | Google Sheets SA (`matchingColumns: ["order_id"]`) | `< 5,000 ms` | `order_id` |
| `Execute WF-05 Delivery` | Internal (`WF-04 -> WF-05`) | n8n `Execute Workflow` (`$env.WF05_DELIVERY_WORKFLOW_ID`) | Async (`waitForSubWorkflow: false`) | `order_id` |

### 3.2 Persistence, Cache & Lock Contracts

- **Live `Pesanan_B2B` Row 1 Headers (Verified):**
  - `order_id`, `status`, `status_pesanan`, `settlement_ref_id`, `amount_paid`, `chat_id`, `items_summary`, `created_at`.
- **`WF-04` Update Mapping:**
  - `order_id`: `={{ $json.order_id }}` (match key)
  - `status`: `"PAID"`
  - `status_pesanan`: `"PAID"`
  - `settlement_ref_id`: `={{ $json.settlement_ref_id }}`
  - `amount_paid`: `={{ $json.amount_paid }}`

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Authorized: X-Settlement-Secret & Body Valid
    Authorized --> Paid: Lua CAS (PENDING_PAYMENT -> PAID)
    Authorized --> NonPaidOutcome: duplicate_ref / unmatched / expired / cancelled
    Paid --> SheetsSynced: Update status & status_pesanan = PAID
    Paid --> SheetsSyncFailed: Record Sheets Sync Error (non-blocking)
    SheetsSynced --> DeliveryDispatched: Execute WF-05 Delivery
    SheetsSyncFailed --> DeliveryDispatched: Execute WF-05 Delivery
    DeliveryDispatched --> [*]: Respond 200 Settlement
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Authorized -> Paid` | `LUA_SETTLE_CAS` | `pending_nominal:{amount}` & `status == PENDING_PAYMENT` | `Paid` | `SET order:{id}:status PAID`, `ZREM active_codes`, `DEL pending_nominal` |
| `Paid -> SheetsSynced` | `UPDATE_SHEETS` | `Pesanan_B2B` row matched by `order_id` | `SheetsSynced` | Set `status="PAID"`, `status_pesanan="PAID"`, `settlement_ref_id`, `amount_paid` |
| `SheetsSynced -> DeliveryDispatched` | `EXEC_WF05` | `WF05_DELIVERY_WORKFLOW_ID` configured | `DeliveryDispatched` | Pass `order:{id}:meta` + CAS fields to `WF-05` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-017-pesanan-b2b-update.json",
  "title": "PesananB2BPaidUpdate",
  "type": "object",
  "properties": {
    "order_id": { "type": "string", "minLength": 4 },
    "status": { "type": "string", "const": "PAID" },
    "status_pesanan": { "type": "string", "const": "PAID" },
    "settlement_ref_id": { "type": "string", "minLength": 1, "maxLength": 128 },
    "amount_paid": { "type": "integer", "minimum": 1 }
  },
  "required": ["order_id", "status", "status_pesanan", "settlement_ref_id", "amount_paid"],
  "unevaluatedProperties": false
}
```

```typescript
export interface PesananB2BPaidUpdate {
  readonly order_id: string;
  readonly status: "PAID";
  readonly status_pesanan: "PAID";
  readonly settlement_ref_id: string;
  readonly amount_paid: number;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `Pesanan_B2B` Update | Sheets API transient error | Sheet lags behind Redis `PAID` | `onError: continueErrorOutput` | `Record Sheets Sync Error` logs failure; `WF-05` still runs |
| `Execute WF-05 Delivery` | `WF05_DELIVERY_WORKFLOW_ID` missing/stale | Invoice not delivered | n8n execution error | Verify `WF05_DELIVERY_WORKFLOW_ID` in preprod `.env.preprod` & workflow test |
| `order:{id}:meta` | Missing `items` or `chat_id` | `WF-05` PDF/TG fails | `WF-04` fallback defaults | Ensure `WF-07` writes complete `order:{id}:meta` JSON |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_SETTLEMENT_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Provide valid `X-Settlement-Secret` |
| `RKB_SETTLEMENT_INVALID_BODY` | `400` | No (`4xx`) | Safe; no state mutated | Send `{ settlement_ref_id, amount_paid }` |
| `RKB_SETTLEMENT_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe to retry with same `settlement_ref_id` | Retry settlement webhook |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `MacroDroid / /settle -> WF-04` | Settlement Secret Holder | `POST /webhook/settlement` with `X-Settlement-Secret` | Unauthenticated settlement |
| `WF-04 -> Sheets` | Google SA | Update `Pesanan_B2B` row matched by `order_id` | Appending/deleting rows in `WF-04` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged settlement webhook | SHA-256 `timingSafeEqual` on `X-Settlement-Secret` | `L1` (`workflows/tests/`) |
| **Tampering** | Replay of `settlement_ref_id` | `idemp:settle:{refId}` (`EX 86400`) returns `duplicate_ref` | `L1`/`L3` |
| **Repudiation** | Unmatched nominal silently dropped | `Record Silent Drop Audit` writes `audit:settlement:unmatched` | `L1` |
| **Info Disclosure** | Secret leaked in 401/400 response | Fixed JSON `{ code, status }` error body | `L1` |
| **Denial of Service** | Flood of invalid payloads | Early 401/400 exit before Redis TCP connection | `L1` |
| **Elevation of Privilege** | `WF-04` triggers `WF-05` for non-`PAID` | `Is Paid Outcome?` IF node gates `outcome === 'paid'` | `L1` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Log `traceId`, `order_id`, `settlement_ref_id`, `amount_paid`, `outcome`, and `sheets_synced`; redact `SETTLEMENT_SECRET`.
- **Rollback Triggers:**
  - Revert if `WF-04` exceeds 25 nodes or `WF-04` settlement tests regress.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-04` `Update Pesanan_B2B PAID` MUST write both `status: "PAID"` and `status_pesanan: "PAID"` matched by `order_id`. | `L1`/`L2` (`bun test`, live Sheets) | `RKB-106` |
| **INV-02** | `WF-04` MUST dispatch `WF-05` via `WF05_DELIVERY_WORKFLOW_ID` only when `outcome === "paid"` and forward complete `order:{id}:meta` fields. | `L1`/`L2` (`bun test`, preprod E2E) | `RKB-106` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `WF-04` node count `<= 25` & schema | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | `Pesanan_B2B` dual-column mapping & `WF-05` handoff | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-04 -> Redis -> Sheets -> WF-05` | Docker `rkb_internal` | `tdd/cli.ts verify --layer L2` |
| `L3` | Settlement Lua CAS | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end `/settle` -> `Pesanan_B2B` + `WF-05` | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
