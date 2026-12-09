---
id: TECH-064
title: "WF-07 Async QRIS Generation & Google Sheets Decoupling"
category: technical-spec
status: accepted
domain: "inventory-reservation"
date: "2026-12-09"
decision_makers: ["architect", "user"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
one_way_doors:
  - "workflows/wf07-checkout.json"
---

# TECH-064: WF-07 Async QRIS Generation & Google Sheets Decoupling

> **[One-Way Door] Approval Required:** Modifies `workflows/wf07-checkout.json` (`workflows/**` is a protected One-Way Door surface). Human/lead approval is recorded via accepted dossier status prior to Stage 4 `ExecutionLease` grant.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield latency remediation in `OrderLifecycle` (`inventory-reservation` v1.0.4) for `WF-07` (`workflows/wf07-checkout.json`).
  - Live QA (`UF3-01`) measured `6,570 ms` (`5,477 ms` in `UF6-01`) end-to-end checkout latency because `WF-07` executes 22 nodes synchronously before `Respond 200 Checkout`, including Google Sheets `Append Pesanan_B2B` (`~1.5–3 s`), Worker `/qris/generate`, PNG render, and Telegram `sendPhoto` (`~1–2 s`).
  - **Hard Constraints:** Preserve fail-closed buyer metadata validation (`TECH-058` / `INVALID_INPUT` 422), atomic Redis Lua stock reservation (`reserve_stock.lua`), unique paycode allocation (`alloc_paycode.lua`), `active: false` in git, max 25 nodes, `rkb_internal` (`172.28.10.0/24`) network isolation, and automatic compensation (`Compensate Rollback Order`) on post-200 async failures.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `bot/**` or `hermes/**`:** Disjoint scope; `bot-telegram` and `hermes-nousresearch` are handled in separate SDD workspaces.
  - **Introducing a new Redis Stream or separate n8n workflow (`WF-09`):** Unnecessary operational complexity; n8n `Respond to Webhook` natively flushes the HTTP 200 response while continuing downstream node execution in the same workflow instance.
  - **Changing `WF-04` settlement matching or `scripts/lua/**`:** Existing atomic Lua scripts (`reserve_stock.lua`, `alloc_paycode.lua`, `rollback_order.lua`) already satisfy atomicity and idempotency requirements.

```mermaid
flowchart TD
    subgraph TZ_EDGE["Trust Zone: Edge / Bot Gateway (rkb_internal)"]
        BOT["bot/ (:3000)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        N8N_SYNC["n8n WF-07 Sync Path (< 200 ms): Verify -> Validate & Reserve -> Alloc Paycode -> Prepare Ack -> Respond 200"]
        N8N_ASYNC["n8n WF-07 Async Path: Append Pesanan_B2B -> Generate QRIS -> Render PNG -> Send QRIS Photo"]
        N8N_COMP["Compensate Rollback Order -> Send Rollback Notice"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
    end

    subgraph TZ_EXTERNAL["Trust Zone: External / Edge Services"]
        SHEETS["Google Sheets (Pesanan_B2B)"]
        WORKER["CF Worker (/qris/generate)"]
        TG["Telegram Bot API (/sendPhoto)"]
    end

    BOT -->|"POST /webhook/wf07-checkout (X-Settlement-Secret)"| N8N_SYNC
    N8N_SYNC <-->|"EVALSHA reserve_stock / alloc_paycode"| REDIS
    N8N_SYNC -->|"HTTP 200 PENDING_PAYMENT (< 500 ms)"| BOT
    N8N_SYNC -->|"Post-200 Continuation"| N8N_ASYNC
    N8N_ASYNC -->|"Append Row (continueErrorOutput)"| SHEETS
    N8N_ASYNC -->|"POST /qris/generate"| WORKER
    N8N_ASYNC -->|"POST /sendPhoto"| TG
    N8N_ASYNC -.->|"On Error [1]"| N8N_COMP
    N8N_COMP <-->|"EVALSHA rollback_order"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **D-01 (Hard):** Cut `UF3-01` `WF-07` HTTP response latency from `6,570 ms` to `< 500 ms` (`< 200 ms` typical) by returning `HTTP 200` immediately after Redis Lua stock reservation and paycode allocation.
  2. **D-02 (Hard):** Preserve fail-closed `401` (bad secret), `422` (`INVALID_INPUT` / rollback before 200), and `409` (`INSUFFICIENT_STOCK` / `SKU_NOT_FOUND` via `Respond 422 Checkout Error` / error envelope) paths **before** `Respond 200 Checkout`.
  3. **D-03 (Hard):** Preserve `Compensate Rollback Order` + `Send Rollback Notice` if any async step (`Append Pesanan_B2B`, `Generate Dynamic QRIS`, `Render QR PNG & Caption`, `Send QRIS Photo`) fails after `Respond 200 Checkout`, without attempting a duplicate `respondToWebhook` call.
  4. **D-04 (Hard):** Respect n8n governance: `active: false` in git, `<= 25` nodes (23 nodes total), and preserve `executeWorkflowTrigger` (`When Called by WF-02`) compatibility.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep all 22 nodes synchronous before `Respond 200 Checkout` | Zero workflow edit | `UF3-01` stays `5.5–6.6 s`; blocks Telegram UX | **Rejected** — fails D-01 |
| **Option 1: Move `Respond 200 Checkout` Before `Append Pesanan_B2B`** | Route `Alloc Paycode & Init Order [0]` -> `Prepare Webhook Ack` -> `Is Webhook Request?` -> `Checkout Webhook Succeeded?` -> `Respond 200 Checkout` -> `Append Pesanan_B2B` -> QRIS -> `Send QRIS Photo`; add `Should Append Async?` on non-webhook branch; guard `Prepare Webhook Ack` against duplicate response when `Respond 200 Checkout` already executed | Cuts HTTP response to `< 200 ms`; 23 nodes (`<= 25`); zero new infra; preserves rollback compensation | Post-200 failures cannot change HTTP 200 status (compensated via Redis rollback + Telegram notice) | **Accepted** — satisfies D-01..D-04 with minimal blast radius |
| **Option 2: Redis Stream + Separate Async Worker Workflow** | `WF-07` enqueues `XADD` job and a new `WF-09` consumes Sheets/QRIS/Telegram | Decouples process lifetime across restarts | Adds new workflow, stream consumer, DLQ, and `bot/`/infra complexity | **Rejected** — over-engineered for current bottleneck |

- **Decision Outcome & Consequences:**
  - *Positive:* `bot/` receives `200 PENDING_PAYMENT` (`order_id`, `total_tagihan_idr`, `unique_code`, `expires_at`) in `< 200 ms` (`< 500 ms` end-to-end `UF3-01` ack), while Google Sheets append and QRIS `sendPhoto` complete asynchronously right after.
  - *Negative / Debt:* If `Append Pesanan_B2B` or `Send QRIS Photo` fails after `Respond 200 Checkout`, the HTTP caller already received `200`; `Compensate Rollback Order` restores Redis state and `Send Rollback Notice` informs the user directly in Telegram.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` (`workflows/wf07-checkout.json`). Reversible in git via `git checkout -- workflows/wf07-checkout.json` and re-import to n8n.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `workflows/wf07-checkout.json` (keeping `active: false`), update `workflows/tests/checkout.test.ts` harness to traverse downstream `respondToWebhook` connections, verify L1/L2 tests, and import updated workflow to preprod/prod n8n.
- **Rollback Path:** `git restore workflows/wf07-checkout.json workflows/tests/checkout.test.ts` and re-import previous workflow JSON.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Node | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Guard |
| :--- | :--- | :--- | :--- | :--- |
| `Internal Checkout Webhook` -> `Respond 200 Checkout` | Inbound / Sync Ack | HTTP (`rkb_internal`), `X-Settlement-Secret` | `< 500 ms` (`< 200 ms` target) | Unique `order_id`, `reserve_stock.lua` + `alloc_paycode.lua` |
| `Respond 200 Checkout` -> `Append Pesanan_B2B` | Async Post-200 | Google Sheets Service Account | `10,000 ms` (`maxTries: 2`) | `onError: continueErrorOutput` -> `Compensate Rollback Order` |
| `Append Pesanan_B2B` -> `Generate Dynamic QRIS` | Async Post-200 | HTTP `X-Settlement-Secret` | `5,000 ms` | `onError: continueErrorOutput` -> `Compensate Rollback Order` |
| `Render QR PNG & Caption` -> `Send QRIS Photo` | Async Post-200 | Telegram Bot API `multipart/form-data` | `5,000 ms` | `onError: continueErrorOutput` -> `Compensate Rollback Order` |

### 3.2 Node Graph & Data Flow Contract

```typescript
export interface Wf07WebhookAckOutput {
  readonly isWebhook: boolean;
  readonly ok: boolean;
  readonly body: Record<string, unknown>;
  readonly order_id?: string;
  readonly chat_id?: number;
  readonly total_tagihan_idr?: number;
  readonly items_summary?: string;
  readonly created_at?: string;
}
```

1. **Sync Path (`< 200 ms`):** `Internal Checkout Webhook` -> `Verify Checkout Webhook` -> `Webhook Secret Valid?` (`[1]` -> `Respond 401 Unauthorized`; `[0]` -> `Validate & Reserve Stock`) -> `Stock Reserved?` (`[1]` -> `Can Notify Stock Error?` -> `Prepare Webhook Ack` -> `Respond 422 Checkout Error`; `[0]` -> `Alloc Paycode & Init Order`).
2. **Ack & Async Split:**
   - `Alloc Paycode & Init Order [0]` -> `Prepare Webhook Ack` (attaches `order_id`, `total_tagihan_idr`, `chat_id`, `items_summary`, `created_at` alongside `isWebhook`, `ok: true`, `body` for downstream `Append Pesanan_B2B`).
   - `Prepare Webhook Ack` -> `Is Webhook Request?`:
     - `[0]` (webhook) -> `Checkout Webhook Succeeded?`:
       - `[0]` (`ok === true`) -> `Respond 200 Checkout` -> `Append Pesanan_B2B` -> `Generate Dynamic QRIS` -> `Render QR PNG & Caption` -> `Send QRIS Photo`
       - `[1]` (`ok === false`) -> `Respond 422 Checkout Error`
     - `[1]` (non-webhook `executeWorkflowTrigger`) -> `Should Append Async?` (`$json.ok === true`):
       - `[0]` -> `Append Pesanan_B2B` -> ... -> `Send QRIS Photo`
       - `[1]` -> terminate (no Sheets/QRIS on non-webhook error)
3. **Post-200 Rollback Guard:** If `Compensate Rollback Order` runs from `[1]` error output of `Append Pesanan_B2B`, `Generate Dynamic QRIS`, `Render QR PNG & Caption`, or `Send QRIS Photo`, `Send Rollback Notice` routes to `Prepare Webhook Ack`, which checks `$('Respond 200 Checkout').isExecuted`. When `true`, `Prepare Webhook Ack` emits `{ isWebhook: false, ok: false, body: {} }` so `Respond 422 Checkout Error` is never invoked after `Respond 200 Checkout` has already responded.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Validating: Webhook / Exec Trigger
    Validating --> RejectedPre200: Secret Invalid (401) / INVALID_INPUT (422) / Stock Error
    Validating --> ReservedAndAllocated: Lua Reserve + Paycode OK
    ReservedAndAllocated --> AckSent200: Respond 200 Checkout
    AckSent200 --> AsyncFulfilling: Append Pesanan_B2B -> QRIS -> sendPhoto
    AsyncFulfilling --> PendingPaymentReady: sendPhoto OK
    AsyncFulfilling --> RolledBackPost200: Async Node Error -> Compensate Rollback
    RejectedPre200 --> [*]
    PendingPaymentReady --> [*]
    RolledBackPost200 --> [*]
```

| Current | Event | Guard | Next | Side Effect |
| :--- | :--- | :--- | :--- | :--- |
| `Validating` | `Verify` / `Validate & Reserve` fails | `!secretValid` or `!stockReserved` | `RejectedPre200` | `401` or `422` response; zero Sheets/QRIS calls |
| `Validating` | `Alloc Paycode` fails | `allocError` | `RejectedPre200` | `Compensate Rollback Order` + `422` response |
| `ReservedAndAllocated` | `Prepare Webhook Ack` (`ok=true`) | `isWebhook === true` | `AckSent200` | `Respond 200 Checkout` sends `PENDING_PAYMENT` JSON |
| `AckSent200` | Downstream continuation | `always` | `AsyncFulfilling` | `Append Pesanan_B2B` -> `Generate Dynamic QRIS` -> `Render QR PNG` -> `Send QRIS Photo` |
| `AsyncFulfilling` | Any async node error `[1]` | `Respond 200 Checkout` already executed | `RolledBackPost200` | `rollback_order.lua` + `Send Rollback Notice`; no duplicate HTTP response |

## 4. Security & STRIDE Threat Model

| STRIDE | Threat | Trust Zone | Mitigation |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthenticated `/webhook/wf07-checkout` call | `TZ_INTERNAL` | `Verify Checkout Webhook` constant-time `X-Settlement-Secret` check before `Validate & Reserve Stock` |
| **Tampering** | Partial stock deduction if async step fails | `TZ_INTERNAL` | `onError: continueErrorOutput` on all 4 async nodes routes to `Compensate Rollback Order` (`rollback_order.lua`) |
| **Repudiation** | Missing `Pesanan_B2B` row after `200` ack | `TZ_EXTERNAL` | `Append Pesanan_B2B` retries (`maxTries: 2`, `waitBetweenTries: 5000`); on failure, `rollback_order.lua` cancels order and notifies user |
| **Info Disclosure** | Secret leak in post-200 error summary | `TZ_INTERNAL` | `sanitizeSecrets` in `Compensate Rollback Order` and `Prepare Webhook Ack` redacts `TELEGRAM_BOT_TOKEN` and `SETTLEMENT_SECRET` |
| **Denial of Service** | Slow Google Sheets / Telegram API stalls `bot/` | `TZ_INTERNAL` | `Respond 200 Checkout` flushes HTTP 200 before `Append Pesanan_B2B` and `Send QRIS Photo` |
| **Elevation** | Duplicate webhook response crash in n8n | `TZ_INTERNAL` | `Prepare Webhook Ack` suppresses `isWebhook` when `$('Respond 200 Checkout').isExecuted` is `true` |

## 5. Normative Invariants & Verification Mapping

| Invariant | Statement (RFC 2119) | Verification Seam | Layer |
| :--- | :--- | :--- | :--- |
| `INV-WF07-ASYNC-01` | `Respond 200 Checkout` SHALL execute immediately after `Alloc Paycode & Init Order` succeeds and MUST precede `Append Pesanan_B2B` and `Send QRIS Photo` in `workflows/wf07-checkout.json`. | Graph topology + `executedNodes.indexOf(...)` in `workflows/tests/checkout.test.ts` | `L1` / `L2` |
| `INV-WF07-ASYNC-02` | `Verify Checkout Webhook` (`401`), `Validate & Reserve Stock` (`INVALID_INPUT` 422 / `INSUFFICIENT_STOCK`), and `Alloc Paycode & Init Order` rollback (`422`) SHALL fail closed before `Respond 200 Checkout` is ever reached. | `workflows/tests/checkout.test.ts` fail-closed scenarios | `L1` / `L2` |
| `INV-WF07-ASYNC-03` | Post-200 failures in `Append Pesanan_B2B`, `Generate Dynamic QRIS`, `Render QR PNG & Caption`, or `Send QRIS Photo` SHALL trigger `Compensate Rollback Order` without invoking `Respond 422 Checkout Error`. | `workflows/tests/checkout.test.ts` rollback after 200 test | `L1` / `L2` |
| `INV-WF07-ASYNC-04` | `workflows/wf07-checkout.json` SHALL remain `active: false` in git and contain `<= 25` nodes. | `workflows/tests/checkout.test.ts` + `mise run lint:workflows` | `L0` / `L1` |
