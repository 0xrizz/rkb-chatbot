---
id: TECH-058
title: "Fail-Closed Buyer Metadata Validation in WF-07 Checkout Reservation"
category: technical-spec
status: accepted
domain: inventory-reservation
date: "2026-12-09"
decision_makers:
  - architect
  - user
governing_tickets: []
supersedes: []
---

# TECH-058: Fail-Closed Buyer Metadata Validation in WF-07 Checkout Reservation

> **[One-Way Door] Approval:** Touches `workflows/wf07-checkout.json` (`workflows/**` in `ONE_WAY_DOOR_GLOBS`). Approved for Stage 4 execution under explicit `one_way_doors: ["workflows/**"]` lease scope.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `inventory-reservation` (`ISS-001`) in `workflows/wf07-checkout.json` (`"Validate & Reserve Stock"` / `wf07-validate-reserve` node) and `workflows/tests/checkout.test.ts`.
  - Currently `workflows/wf07-checkout.json:40` defaults missing `customer_name` to `'Pelanggan RKB'`, `customer_email` to `''`, and `shipping_address` to `''`, allowing incomplete checkouts to reserve stock in Redis and write incomplete `order:${orderId}:meta` + `Pesanan_B2B` rows, which causes `WF-05` (`workflows/wf05-delivery.json:136`) to skip customer emails (`skipped_no_email`) and omit `shipping_address` from PDF invoices.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `scripts/lua/reserve_stock.lua`:** *Rationale:* Lua CAS remains a pure atomic stock/gram primitive; buyer metadata validation belongs in `wf07-validate-reserve` before Lua execution.
  - **Modifying `WF-05` or `workers/src/pdf/`:** *Rationale:* Already compliant per `TECH-033`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API"]
    end

    subgraph TZ_EDGE["Trust Zone: Telegram Gateway"]
        BOT["bot:3000 (TECH-057)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        WF07["n8n WF-07 (wf07-validate-reserve)"]
        REDIS[("Redis 7.2 (stock:{sku}, order:{id}:meta)")]
        SHEETS["Pesanan_B2B (Single Append)"]
    end

    TG --> BOT -->|"POST /webhook/checkout"| WF07
    WF07 -->|"Fail-closed INVALID_INPUT if name/email/address invalid"| BOT
    WF07 -->|"EVALSHA reserve_stock.lua (only after buyer info valid)"| REDIS
    WF07 -->|"Single PENDING_PAYMENT append"| SHEETS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero stock reservation (`reserve_stock.lua`) or `Pesanan_B2B` writes when `customer_name`, `customer_email`, or `shipping_address` is missing, blank, or invalid.
  2. `order:${orderId}:meta` MUST always contain non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address` for downstream `WF-05` PDF & email delivery.
  3. Keep `workflows/wf07-checkout.json` `<= 25` nodes and `active: false` in git.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `'Pelanggan RKB'` and `''` fallback defaults | Zero `workflows/**` edits | Reserves stock for incomplete orders; `WF-05` skips email & invoice address | **Rejected** — fails Drivers 1 & 2 |
| **Option 1: Fail-Closed in `wf07-validate-reserve`** | Validate `customer_name`, `customer_email`, `shipping_address` at top of `wf07-validate-reserve` `jsCode` before `cache:katalog_kopi` / Lua CAS; return `INVALID_INPUT` | Zero new n8n nodes; zero Lua changes; defense-in-depth | Touches `workflows/wf07-checkout.json` (`One-Way Door`) | **Accepted** — minimal blast radius |
| **Option 2: Extra Pre-Validation Node** | Add a separate n8n `Code` node before `wf07-validate-reserve` | Separates validation from reservation | Unnecessary node bloat; `wf07-validate-reserve` already owns `INVALID_INPUT` | **Rejected** — violates Driver 3 preference |

- **Decision Outcome & Consequences:**
  - *Positive:* Guarantees `WF-07` fails closed with `INVALID_INPUT` before touching Redis stock or `Pesanan_B2B`, ensuring `order:${orderId}:meta` is always complete for `WF-05`.
  - *Negative / Debt:* Any `workflows/tests/checkout.test.ts` test cases that omit `customer_name`, `customer_email`, or `shipping_address` on happy-path fixtures must be updated to provide valid buyer metadata.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` (`workflows/wf07-checkout.json`). Reversible via `git restore workflows/wf07-checkout.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `wf07-validate-reserve` `jsCode` in `workflows/wf07-checkout.json` and update/add tests in `workflows/tests/checkout.test.ts`.
- **Rollback Path:** `git restore workflows/wf07-checkout.json workflows/tests/checkout.test.ts`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/checkout` | Inbound (`rkb_internal`) | HTTP + `X-Internal-Secret` | `< 10 s` | `order_id` |
| `EVALSHA reserve_stock.lua` | Internal (`rkb_internal`) | Redis RESP3 (`rkb-redis:6379`) | `2000 ms` | `stock:{sku}` |

- **Contract Stability:** `WF-07` continues returning `{ stockReserved: false, errorCode: "INVALID_INPUT", userMessage }` on validation failure (no new error codes added).

### 3.2 Persistence, Cache & Validation Contracts

- **Fail-Closed Validation Rules in `wf07-validate-reserve` (`jsCode`):**
  - `customerName = typeof raw.customer_name === 'string' ? raw.customer_name.trim() : ''`
  - `customerEmail = typeof raw.customer_email === 'string' ? raw.customer_email.trim() : ''`
  - `shippingAddress = typeof raw.shipping_address === 'string' ? raw.shipping_address.trim() : ''`
  - Email check: `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` and `customerEmail.length <= 254`.
  - Length bounds: `customerName.length >= 2 && customerName.length <= 100`, `shippingAddress.length >= 5 && shippingAddress.length <= 500`.
  - If any of `customerName`, `customerEmail`, or `shippingAddress` fails validation, immediately push `failResult(Number.isSafeInteger(chatId) ? chatId : 0, orderId, traceId, 'INVALID_INPUT', triggerSource)` and `continue` BEFORE `cache:katalog_kopi` lookup or `evalReserveLua`.
- **`order:${orderId}:meta` Guarantee:**
  - Because `wf07-validate-reserve` rejects invalid buyer fields up front, downstream `wf07-alloc-paycode` and `order:${orderId}:meta` (`EX 86400`) always receive non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> ValidatingInput: POST /webhook/checkout
    ValidatingInput --> RejectedInvalidInput: Missing or invalid name/email/address
    ValidatingInput --> ReservingStock: Buyer info + items valid
    ReservingStock --> CommittedPendingPayment: Lua CAS + Paycode OK
    ReservingStock --> RejectedLuaOrPrice: CAS / Price error
    RejectedInvalidInput --> [*]
    RejectedLuaOrPrice --> [*]
    CommittedPendingPayment --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> ValidatingInput` | `CHECKOUT_REQUEST` | Webhook / ExecuteWorkflow payload received | `ValidatingInput` | Parse `chat_id`, `order_id`, `customer_*`, `shipping_address`, `items` |
| `ValidatingInput -> RejectedInvalidInput` | `INVALID_BUYER_OR_ITEM` | Empty/invalid `customer_name`, `customer_email`, or `shipping_address` | `RejectedInvalidInput` | Return `INVALID_INPUT`; `0` Redis/Sheets writes |
| `ValidatingInput -> ReservingStock` | `INPUT_VALID` | All buyer & item fields valid | `ReservingStock` | Lookup `cache:katalog_kopi` + `EVALSHA reserve_stock.lua` |
| `ReservingStock -> CommittedPendingPayment` | `CAS_OK` | Lua CAS + `alloc_paycode.lua` succeed | `CommittedPendingPayment` | Write `order:${orderId}:meta` (`EX 86400`) + single `Pesanan_B2B` append |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-058-wf07-request.json",
  "title": "Wf07CheckoutRequest",
  "type": "object",
  "properties": {
    "order_id": { "type": "string", "minLength": 1 },
    "chat_id": { "type": "integer" },
    "customer_name": { "type": "string", "minLength": 2, "maxLength": 100 },
    "customer_email": { "type": "string", "format": "email", "maxLength": 254 },
    "shipping_address": { "type": "string", "minLength": 5, "maxLength": 500 },
    "items": { "type": "array", "minItems": 1 }
  },
  "required": ["order_id", "chat_id", "customer_name", "customer_email", "shipping_address", "items"],
  "unevaluatedProperties": false
}
```

```typescript
export interface Wf07FailResult {
  readonly _trigger_source: "webhook" | "executeWorkflow";
  readonly chat_id: number;
  readonly order_id: string;
  readonly trace_id: string;
  readonly stockReserved: false;
  readonly errorCode: "INVALID_INPUT";
  readonly userMessage: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `wf07-validate-reserve` | Missing/blank `customer_name`, `customer_email`, or `shipping_address` | Would poison `order:${orderId}:meta` & `WF-05` | Sync check before `sendRedis` | Fail closed with `INVALID_INPUT` (`stockReserved: false`); zero Redis/Sheets mutations |
| `wf07-validate-reserve` | Invalid `customer_email` syntax | Resend bounces / rejects in `WF-05` | Regex check before `sendRedis` | Fail closed with `INVALID_INPUT` |

### 4.2 Deterministic Error-Code Matrix

| Code | HTTP / Response | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `INVALID_INPUT` | `400` / `{ stockReserved: false, errorCode: "INVALID_INPUT" }` | No (`4xx`) | Zero state mutated | Fix buyer info in `bot/` before retrying |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | `bot:3000` -> `WF-07` | Authenticated `X-Internal-Secret` `POST /webhook/checkout` | Unvalidated fallback buyer defaults |
| `TZ_INTERNAL -> Redis` | `WF-07` -> `rkb-redis` | `EVALSHA reserve_stock.lua` only after input validation | Stock deduction on invalid buyer input |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthorized caller hits `/webhook/checkout` | Verify `X-Internal-Secret` | `workflows/tests/checkout.test.ts` |
| **Tampering** | Empty/forged buyer fields bypass `bot/` and reserve stock | Fail-closed validation in `wf07-validate-reserve` | `workflows/tests/checkout.test.ts` |
| **Repudiation** | Order committed as `'Pelanggan RKB'` | Reject missing `customer_name` with `INVALID_INPUT` | `workflows/tests/checkout.test.ts` |
| **Info Disclosure** | PII leaked in error messages | `INVALID_INPUT` returns static `ERROR_MESSAGES.INVALID_INPUT` | `workflows/tests/checkout.test.ts` |
| **Denial of Service** | Oversized buyer strings bloat Redis/Sheets | Enforce max lengths (`100` / `254` / `500`) | `workflows/tests/checkout.test.ts` |
| **Elevation of Privilege** | Direct webhook call skips `bot/` buyer gate | `WF-07` independently enforces required buyer fields | `workflows/tests/checkout.test.ts` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `ERROR_MESSAGES.INVALID_INPUT` never echoes raw `customer_email` or `shipping_address`.
- **Rollback Triggers:**
  - Any failure in `mise run lint:workflows`, `mise run validate:workflows:deep`, or `workflows/tests/checkout.test.ts`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `wf07-validate-reserve` MUST reject missing, blank, or invalid `customer_name`, `customer_email`, or `shipping_address` with `INVALID_INPUT` before calling `reserve_stock.lua`. | `L2` (`workflows/tests/checkout.test.ts`) | TBD (Phase 2) |
| **INV-02** | `wf07-validate-reserve` MUST NOT substitute `'Pelanggan RKB'` or `''` for missing buyer metadata. | `L2` (`workflows/tests/checkout.test.ts`) | TBD (Phase 2) |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON schema & node limits | `workflows/` | `mise run lint:workflows` & `mise run validate:workflows:deep` |
| `L2` | `WF-07` `wf07-validate-reserve` unit/contract suite | Bun test runner | `(cd workflows && bun test tests/checkout.test.ts)` |
| `L4` | Full preprod E2E verification | `tests/e2e/**` | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |
