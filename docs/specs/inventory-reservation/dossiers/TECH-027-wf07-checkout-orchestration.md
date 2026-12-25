---
id: TECH-027
title: "WF-07 Checkout Orchestration: Delegation, Fail-Closed Buyer Info & Async Post-200 Delivery"
category: technical-spec
status: accepted
feature_slug: inventory-reservation
domain: "inventory-reservation"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect", "user"]
governing_tickets: ["RKB-103", "ISS-001", "TKT-001"]
supersedes: ["TECH-014", "TECH-058", "TECH-064"]
---

# TECH-027: `WF-07` Checkout Orchestration: Delegation, Fail-Closed Buyer Info & Async Post-200 Delivery

> **[One-Way Door]** Governs `workflows/wf02-intake.json` and `workflows/wf07-checkout.json` (`workflows/**` in `ONE_WAY_DOOR_GLOBS`). Requires `approved_one_way_doors: ["workflows/**"]` on Stage 4 `ExecutionLease`.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Unifies `WF-02 -> WF-07` delegation, fail-closed buyer metadata validation, and post-200 async Google Sheets / QRIS delivery inside `workflows/wf07-checkout.json` (**`23 <= 25` nodes**, `active: false` in git).
  - Resolves all prior contradictions & drift:
    - **Cross-slug `TECH-014` collision resolved** (formerly shared with `dynamic-qris`).
    - **QRIS outbound secret fixed:** `WF-07` calls `QRIS_WORKER_URL/qris/generate` with **`X-Settlement-Secret` (`$env.SETTLEMENT_SECRET`)**, **never** `INVOICE_API_SECRET` (fixing old `TECH-014:78`).
    - **Webhook path & auth header clarified:** Live path is **`POST /webhook/checkout`** (superseding `/webhook/wf07-checkout`). Inbound webhook is guarded by **`X-Internal-Secret`** (validated against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`, blocked from public `cloudflared`); outbound call to QRIS Worker uses **`X-Settlement-Secret`**.
    - **Group `chat_id` fixed:** Accepts non-zero safe integers including negative Telegram group IDs (`Number.isSafeInteger(chatId) && chatId !== 0`), superseding old `TECH-014`'s `minimum: 1`.
    - **Sync vs Async Sheets reconciled:** `Respond 200 Checkout` fires **immediately after** `Alloc Paycode & Init Order` (`< 200 ms` target / `< 500 ms` hard), **before** `Append Pesanan_B2B` -> `Generate Dynamic QRIS` -> `Render QR PNG & Caption` -> `Send QRIS Photo`.
    - **TTL reconciled:** `order:{order_id}:status` / `order:{order_id}:meta` use **`EX 86400`** (matching `TECH-026` / `TECH-058`).
- **Explicit Non-Goals:**
  - Modifying `scripts/lua/**` (`TECH-026`) or `workers/src/qris/**` (`dynamic-qris/TECH-022`).
  - Introducing a Redis Stream or separate `WF-09` workflow (n8n `Respond to Webhook` natively flushes HTTP 200 and continues downstream nodes).

```mermaid
flowchart TD
    subgraph TZ_EDGE["Trust Zone: Edge / Bot Gateway (rkb_internal)"]
        BOT["bot/ (:3000)"]
        WF02["WF-02 Intake (Execute Workflow: WF07_CHECKOUT_WORKFLOW_ID)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (WF-07: 23 nodes, active: false)"]
        SYNC["Sync Path (< 200 ms): Verify X-Internal-Secret -> Fail-Closed Buyer Check -> reserve_stock.lua -> alloc_paycode.lua -> Respond 200"]
        ASYNC["Async Post-200 Path: Append Pesanan_B2B -> Generate QRIS (X-Settlement-Secret) -> Render QR PNG -> Send QRIS Photo"]
        COMP["Compensate Rollback Order (rollback_order.lua) -> Send Rollback Notice"]
        REDIS[("Redis 7.2 (EX 86400 order meta, noeviction + AOF)")]
    end

    subgraph TZ_EXT["Trust Zone: External"]
        SHEETS["Google Sheets (Pesanan_B2B)"]
        QRIS["CF Worker (/qris/generate, TECH-022)"]
        TG["Telegram Bot API (/sendPhoto)"]
    end

    BOT -->|"POST /webhook/checkout (X-Internal-Secret)"| SYNC
    WF02 -->|"Execute Workflow"| SYNC
    SYNC <-->|"EVALSHA reserve_stock / alloc_paycode"| REDIS
    SYNC -->|"HTTP 200 PENDING_PAYMENT (< 500 ms)"| BOT
    SYNC -->|"Post-200 Continuation"| ASYNC
    ASYNC -->|"Append Row [continueErrorOutput]"| SHEETS
    ASYNC -->|"POST /qris/generate (X-Settlement-Secret)"| QRIS
    ASYNC -->|"POST /sendPhoto (TECH-023)"| TG
    ASYNC -.->|"On Error [1] (all 4 async nodes)"| COMP
    COMP <-->|"EVALSHA rollback_order"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Cut `UF3-01` checkout HTTP ack latency from `5.5–6.6 s` to **`< 500 ms`** (`< 200 ms` typical) by flushing `Respond 200 Checkout` before Google Sheets & QRIS delivery.
  2. Fail closed with `INVALID_INPUT` before `reserve_stock.lua` if `customer_name`, `customer_email`, or `shipping_address` is missing/invalid (zero `'Pelanggan RKB'`/`''` defaults).
  3. Preserve pre-200 fail-closed responses (`401`, `422`) and post-200 compensating rollback (`Compensate Rollback Order` + `Send Rollback Notice`) without duplicate HTTP responses.
  4. Keep `WF-02` and `WF-07` `<= 25` nodes (`WF-07` live: `23` nodes) and `active: false` in git.

## 3. Interface, Validation & Execution Contracts

### 3.1 Boundary Interface Matrix

| Interface / Node | Direction | Protocol & Auth | Timeout / Budget | Guard |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/checkout` | Inbound (`bot/ -> WF-07`, `rkb_internal`) | HTTP + `X-Internal-Secret` (`timingSafeEqual`) | `< 500 ms` (`< 200 ms` target) | Blocked from public `cloudflared` |
| `WF-02 -> WF-07` (`Execute Workflow`) | Internal | n8n sub-workflow (`WF07_CHECKOUT_WORKFLOW_ID`) | `< 5,000 ms` | `idemp:tg:{update_id}` |
| `Append Pesanan_B2B` | Async Post-200 | Google Sheets SA | `10,000 ms` (`maxTries: 2`) | `continueErrorOutput` -> `Compensate Rollback Order` |
| `Generate Dynamic QRIS` | Async Post-200 | HTTP + **`X-Settlement-Secret`** (`$env.SETTLEMENT_SECRET`) | `5,000 ms` | `continueErrorOutput` -> `Compensate Rollback Order` |
| `Render QR PNG & Caption` -> `Send QRIS Photo` | Async Post-200 | Telegram `sendPhoto` (`multipart/form-data`, `TECH-023`) | `5,000 ms` | `continueErrorOutput` -> `Compensate Rollback Order` |

### 3.2 Fail-Closed Buyer Metadata Validation (`wf07-validate-reserve`)

Runs at the top of `wf07-validate-reserve` **before** `cache:katalog_kopi` lookup or `reserve_stock.lua`:
- `customer_name`: trimmed string, length `2..100` (NO `'Pelanggan RKB'` default).
- `customer_email`: trimmed string, matches `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`, length `<= 254` (NO `''` default).
- `shipping_address`: trimmed string, length `5..500` (NO `''` default).
- `chat_id`: `Number.isSafeInteger(chatId) && chatId !== 0` (allows negative Telegram group `chat_id`s).
- On any failure -> return `{ stockReserved: false, errorCode: "INVALID_INPUT", userMessage }` (`0` Redis stock or Sheets writes).

### 3.3 Post-200 Ack & Rollback Guard

1. **Sync Path:** `Verify Checkout Webhook` (`[1]` -> `401`) -> `Validate & Reserve Stock` (`[1]` -> `Can Notify Stock Error?` -> `Prepare Webhook Ack` -> `Respond 422 Checkout Error`) -> `Alloc Paycode & Init Order` (`EX 86400` `order:{id}:status` + `meta`).
2. **Ack & Async Split:** `Alloc Paycode & Init Order [0]` -> `Prepare Webhook Ack` -> `Is Webhook Request?`:
   - `[0]` (webhook) -> `Checkout Webhook Succeeded?` -> `[0]` `Respond 200 Checkout` -> `Append Pesanan_B2B` -> `Generate Dynamic QRIS` -> `Render QR PNG & Caption` -> `Send QRIS Photo`; `[1]` `Respond 422 Checkout Error`.
   - `[1]` (`executeWorkflowTrigger`) -> `Should Append Async?` (`$json.ok === true`) -> `[0]` `Append Pesanan_B2B` -> ...; `[1]` terminate.
3. **Duplicate-Response Guard:** On any post-200 async error (`[1]` of all 4 async nodes), `Compensate Rollback Order` (`rollback_order.lua`) -> `Send Rollback Notice` -> `Prepare Webhook Ack`, which checks **`$('Respond 200 Checkout').isExecuted`**: when `true`, emits `{ isWebhook: false, ok: false, body: {} }` so `Respond 422 Checkout Error` is never invoked twice.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-027-wf07-request.json",
  "title": "Wf07CheckoutRequest",
  "type": "object",
  "properties": {
    "order_id": { "type": "string", "minLength": 1 },
    "chat_id": { "type": "integer", "not": { "const": 0 } },
    "customer_name": { "type": "string", "minLength": 2, "maxLength": 100 },
    "customer_email": { "type": "string", "format": "email", "maxLength": 254 },
    "shipping_address": { "type": "string", "minLength": 5, "maxLength": 500 },
    "items": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "properties": {
          "sku": { "type": "string", "pattern": "^RKB-[A-Z0-9-]+$" },
          "qty_kg": { "type": "string", "pattern": "^[0-9]+(\\.[0-9]{1,2})?$" }
        },
        "required": ["sku", "qty_kg"],
        "unevaluatedProperties": false
      }
    }
  },
  "required": ["order_id", "chat_id", "customer_name", "customer_email", "shipping_address", "items"],
  "unevaluatedProperties": false
}
```

## 4. Security Threat Model

- **Spoofing:** Inbound `/webhook/checkout` enforces `X-Internal-Secret`; outbound `/qris/generate` uses `X-Settlement-Secret` (`$env.SETTLEMENT_SECRET`).
- **Tampering / Repudiation:** Fail-closed buyer validation prevents `'Pelanggan RKB'`/`''` orders; `onError: continueErrorOutput` on all 4 async nodes triggers `rollback_order.lua`.
- **Info Disclosure:** `sanitizeSecrets` redacts `TELEGRAM_BOT_TOKEN`, `SETTLEMENT_SECRET`, and `INTERNAL_WEBHOOK_SECRET`; `INVALID_INPUT` returns static `ERROR_MESSAGES.INVALID_INPUT`.
- **DoS / Privilege:** Async post-200 ack prevents slow Sheets/Telegram calls from stalling `bot/`; `Respond 200 Checkout` `isExecuted` guard prevents duplicate HTTP response crashes.

## 5. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-WF07-01** | `WF-02` MUST delegate checkout triggers to `WF-07` (`WF07_CHECKOUT_WORKFLOW_ID`), and `WF-07` MUST expose `/webhook/checkout` (`X-Internal-Secret`), accept negative group `chat_id`s (`!== 0`), and call QRIS Worker with **`X-Settlement-Secret`**. | `bun test workflows/tests/checkout.test.ts` (`L1`/`L2`) | `RKB-103` |
| **INV-WF07-02** | `wf07-validate-reserve` MUST reject missing/invalid `customer_name` (`2..100`), `customer_email` (`<= 254`), or `shipping_address` (`5..500`) with `INVALID_INPUT` prior to `reserve_stock.lua`, with zero `'Pelanggan RKB'`/`''` defaults. | `bun test workflows/tests/checkout.test.ts` (`L1`/`L2`) | `ISS-001` |
| **INV-WF07-03** | `Respond 200 Checkout` MUST execute immediately after `Alloc Paycode & Init Order` (`< 500 ms` hard), before `Append Pesanan_B2B` and `Send QRIS Photo`. | `bun test workflows/tests/checkout.test.ts` (`L1`/`L2`) | `TKT-001` |
| **INV-WF07-04** | Post-200 failures on any of the 4 async nodes MUST trigger `Compensate Rollback Order` + `Send Rollback Notice` guarded by `$('Respond 200 Checkout').isExecuted` (`23 <= 25` nodes, `active: false`). | `bun test workflows/tests/checkout.test.ts`, `mise run lint:workflows` (`L0`/`L1`) | `TKT-001` |
