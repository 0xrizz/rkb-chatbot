---
id: TECH-057
title: "Mandatory Buyer-Info FSM & Checkout Gate in Telegram Gateway"
category: technical-spec
status: accepted
domain: bot-telegram
date: "2026-12-09"
decision_makers:
  - architect
  - user
governing_tickets: []
supersedes: []
---

# TECH-057: Mandatory Buyer-Info FSM & Checkout Gate in Telegram Gateway

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `bot-telegram` (`ISS-001`) in brownfield `bot/` (`bot/src/clients.ts`, `bot/src/templates.ts`, `bot/src/bot.ts`, `bot/tests/bot.test.ts`, `bot/tests/routing.test.ts`).
  - In production (`BOT_MODE=webhook`), `POST /webhook/tg` routes directly to `bot:3000` (`bot/src/server.ts`), bypassing `workflows/wf02-intake.json`. Currently `OrderDraft` and `Wf07CheckoutPayload` omit/optionalize `customer_name`, `customer_email`, and `shipping_address`, `isCheckoutAllowed` only checks `grind_size` / `brewing_method_confirmed`, and `/order`, `reorder:`, `checkout:confirm`, and `bot.on("message:text")` skip buyer-info collection.
  - Zero `ONE_WAY_DOOR_GLOBS` are modified by `TECH-057` (`bot/` is outside the 5 protected globs; `workflows/wf07-checkout.json` fail-closed validation is governed separately by `TECH-058`).
- **Explicit Non-Goals (with Rationale):**
  - **Changing `WF-05` or `workers/src/pdf/`:** *Rationale:* `docs/specs/multi-channel-delivery/spec.md` (`TECH-033`) already forwards `shipping_address` and `customer_email` when `order:${orderId}:meta` contains them.
  - **External Address Geocoding / Shipping Carrier API:** *Rationale:* Adds latency and external dependencies not needed for B2B order capture.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Telegram Gateway (Pola A < 50 ms)"]
        BOT["bot:3000 (grammY + Bun)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (draft:{chatId}, idemp:tg:{id})")]
        HERMES["Hermes Co-Processor (:8642)"]
        WF07["n8n WF-07 Checkout (:5678)"]
    end

    TG --> CF --> BOT
    BOT -->|"SET idemp:tg:{id} NX EX 900 + draft:{chatId}"| REDIS
    BOT -->|"Free-text only when no checkout_step active"| HERMES
    BOT -->|"POST /webhook/checkout (with customer_name, customer_email, shipping_address)"| WF07
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Pola A Fast-ACK `< 50 ms` p99 at `POST /webhook/tg` (`idemp:tg:{update_id}` `NX EX 900`).
  2. `100%` of `checkout:confirm` delegations to `WF-07` MUST carry non-empty `customer_name`, valid `customer_email`, and non-empty `shipping_address`.
  3. Zero new runtime dependencies; `callback_data` stays `<= 64` UTF-8 bytes; HTML output remains tag-safe.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep gating only on `grind_size` / `brewing_method_confirmed` | Zero code changes | `WF-05` skips customer emails and omits invoice `shipping_address` | **Rejected** — fails Driver 2 |
| **Option 1: Sequential `OrderDraft` FSM in `bot/`** | Track `checkout_step` in `draft:{chatId}`, intercept `bot.on("message:text")` before Hermes, gate `isCheckoutAllowed`, forward in `Wf07CheckoutPayload` | Deterministic across `/order`, `order:`, `reorder:`, `order_draft`; zero new deps; `< 50 ms` ingress | Requires updating `bot.test.ts` and `routing.test.ts` assertions | **Accepted** — minimal blast radius |
| **Option 2: Delegate to Hermes `:8642`** | Require Hermes LLM to extract buyer info before `order_draft` | Conversational flexibility | Misses `/order`, `order:`, `reorder:` button flows; non-deterministic validation | **Rejected** — fails Driver 2 |

- **Decision Outcome & Consequences:**
  - *Positive:* Deterministic buyer-info collection across all entry points (`/order`, `order:<SKU>:<tier>`, `reorder:<orderId>`, and Hermes `order_draft`) with strict `isCheckoutAllowed` enforcement.
  - *Negative / Debt:* `bot/tests/bot.test.ts:352-408` and `bot/tests/routing.test.ts:416-455` (which previously asserted `checkout:confirm` succeeding without buyer info) must be updated to supply/test buyer info.
  - *Reversibility / One-Way Door Classification:* Fully reversible inside `bot/` (no `ONE_WAY_DOOR_GLOBS` touched).

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `OrderDraft` & `Wf07CheckoutPayload` in `bot/src/clients.ts`, update `isCheckoutAllowed` & `renderOrderSummary` in `bot/src/templates.ts`, update FSM handlers in `bot/src/bot.ts`, and update `bot/tests/{bot,routing}.test.ts`.
- **Rollback Path:** `git restore bot/src/ bot/tests/` and redeploy `rkb-bot`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/tg` | Inbound | HTTPS + `X-Telegram-Bot-Api-Secret-Token` | `< 50 ms` (Pola A) | `idemp:tg:{update_id}` |
| `POST /v1/chat/completions` | Outbound (`rkb_internal`) | HTTP + `Bearer API_SERVER_KEY` | `45000 ms` | `X-Hermes-Session-Id` |
| `POST /webhook/checkout` (`WF-07`) | Outbound (`rkb_internal`) | HTTP + `X-Internal-Secret` | `10000 ms` | `order_id` (`ORD-...`) |

- **Contract Stability:** `Wf07CheckoutPayload` adds required `customer_name`, `customer_email`, and `shipping_address` strings; backward-incompatible with empty-buyer payloads by design (`TECH-058`).

### 3.2 Persistence, Cache & Validation Contracts

- **Keyspace & TTL Policy (`draft:{chatId}`):**
  - Stored as JSON in Redis under `draft:{chatId}` (existing `loadOrderDraft` / `saveOrderDraft` / `clearOrderDraft` helpers).
  - `OrderDraft` tracks `checkout_step?: "awaiting_grind" | "awaiting_name" | "awaiting_email" | "awaiting_address" | "awaiting_confirm"`.
- **Field Validation Rules (`bot/src/templates.ts` / `bot/src/bot.ts`):**
  - `customer_name`: `trimmed.length >= 2 && trimmed.length <= 100` (non-empty after `.trim()`).
  - `customer_email`: `trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)`.
  - `shipping_address`: `trimmed.length >= 5 && trimmed.length <= 500` (non-empty after `.trim()`).
  - Helper `nextMissingStep(draft)` deterministically computes the first unsatisfied step:
    1. `!draft.grind_size` -> `"awaiting_grind"`
    2. `draft.grind_size !== "Whole Bean" && !draft.brewing_method_confirmed` -> `"awaiting_grind"`
    3. `!isValidCustomerName(draft.customer_name)` -> `"awaiting_name"`
    4. `!isValidCustomerEmail(draft.customer_email)` -> `"awaiting_email"`
    5. `!isValidShippingAddress(draft.shipping_address)` -> `"awaiting_address"`
    6. Otherwise -> `"awaiting_confirm"`
- **Pre-filled `order_draft` & Bypass Prevention:**
  - When Hermes returns `envelope.order_draft` (preserving `grind_size` reset rules per `[REQ-005]`), if Hermes already extracted valid `customer_name`, `customer_email`, or `shipping_address`, `nextMissingStep(draft)` advances directly to the first missing field instead of re-prompting already-valid fields; otherwise it prompts sequentially starting from the first missing field.
  - `/order <SKU> <qty> whole` and `reorder:<orderId>` MUST NOT invoke `submitCheckout` directly unless `isCheckoutAllowed(draft)` is `true` (i.e. all buyer fields are already valid). Otherwise they persist `draft:{chatId}` with `checkout_step: nextMissingStep(draft)` and prompt for the first missing buyer field.
  - `bot.on("message:text")`: Before invoking `checkHermesBreaker` / `callHermesChat`, check `loadOrderDraft(redis, chatId)`. If `draft` exists and `draft.checkout_step` is `"awaiting_name"`, `"awaiting_email"`, or `"awaiting_address"`, intercept the text message, validate against the corresponding rule, update `draft:{chatId}`, advance `checkout_step = nextMissingStep(updatedDraft)`, and either prompt the next missing field or render `renderOrderSummary(updatedDraft)` (`awaiting_confirm`). Never forward buyer-info turns to Hermes `:8642`.
  - `/cancel` or `checkout:cancel` clears `draft:{chatId}` (`clearOrderDraft`). `checkout:edit` resets `checkout_step` (preserving `grind_size` per `[REQ-005]` and allowing re-entry or summary re-display).
  - `renderOrderSummary(draft)` displays `• Nama: <b>...</b>`, `• Email: <code>...</code>`, `• Alamat: ...` (escaped via `escapeTelegramHtml`) when present, and ONLY appends the `checkout:confirm` button when `isCheckoutAllowed(draft)` is `true`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> awaiting_grind: /order | order:SKU:tier | reorder | order_draft
    state BuyerInfoIntake {
        awaiting_name --> awaiting_email: Valid customer_name
        awaiting_email --> awaiting_address: Valid customer_email
    }
    awaiting_grind --> BuyerInfoIntake: Grind & Brew OK (missing buyer info)
    awaiting_grind --> awaiting_confirm: Grind & Brew OK + pre-filled buyer info valid
    BuyerInfoIntake --> awaiting_confirm: Valid shipping_address
    awaiting_confirm --> delegated: checkout:confirm [isCheckoutAllowed == true]
    awaiting_grind --> [*]: /cancel
    BuyerInfoIntake --> [*]: /cancel
    awaiting_confirm --> [*]: /cancel
    delegated --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> awaiting_grind` | `ORDER_INITIATED` | `/order`, `order:`, `reorder:`, or `order_draft` | `nextMissingStep(draft)` | Save `draft:{chatId}`; prompt grind or first missing buyer field |
| `awaiting_grind -> awaiting_name` | `GRIND_AND_BREW_OK` | `grind_size` valid & brew confirmed (if ground) & `!isValidCustomerName` | `awaiting_name` | Prompt customer full name |
| `awaiting_name -> awaiting_email` | `TEXT_INPUT` | `isValidCustomerName(text)` | `nextMissingStep(draft)` | Save `customer_name`; prompt email (or skip if valid) |
| `awaiting_email -> awaiting_address` | `TEXT_INPUT` | `isValidCustomerEmail(text)` | `nextMissingStep(draft)` | Save `customer_email`; prompt shipping address (or skip if valid) |
| `awaiting_address -> awaiting_confirm` | `TEXT_INPUT` | `isValidShippingAddress(text)` | `awaiting_confirm` | Save `shipping_address`; `renderOrderSummary` with `checkout:confirm` |
| `awaiting_confirm -> delegated` | `checkout:confirm` | `isCheckoutAllowed(draft) === true` | `delegated` | Call `invokeWf07Checkout` with `customer_name`, `customer_email`, `shipping_address` |
| `Any -> [*]` | `/cancel` | User cancels active draft | `[*]` | `clearOrderDraft(redis, chatId)` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-057-wf07-checkout-payload.json",
  "title": "Wf07CheckoutPayload",
  "$defs": {
    "CheckoutItem": {
      "type": "object",
      "properties": {
        "sku": { "type": "string", "pattern": "^RKB-[A-Z0-9-]+$" },
        "qty_kg": { "type": "number", "minimum": 0.1 },
        "grind_size": { "type": ["string", "null"], "enum": ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus", null] }
      },
      "required": ["sku", "qty_kg"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "order_id": { "type": "string", "minLength": 1 },
    "chat_id": { "type": "integer" },
    "customer_name": { "type": "string", "minLength": 2, "maxLength": 100 },
    "customer_email": { "type": "string", "format": "email", "maxLength": 254 },
    "shipping_address": { "type": "string", "minLength": 5, "maxLength": 500 },
    "items": { "type": "array", "minItems": 1, "items": { "$ref": "#/$defs/CheckoutItem" } },
    "callback_query_id": { "type": "string" }
  },
  "required": ["order_id", "chat_id", "customer_name", "customer_email", "shipping_address", "items"],
  "unevaluatedProperties": false
}
```

```typescript
export type CheckoutStep =
  | "awaiting_grind"
  | "awaiting_name"
  | "awaiting_email"
  | "awaiting_address"
  | "awaiting_confirm";

export interface OrderDraft {
  readonly sku: string;
  readonly tier: CanonicalTier;
  readonly qty_kg?: number | null;
  readonly grind_size?: GrindSize | null;
  readonly brewing_method_confirmed: boolean;
  readonly customer_name?: string | null;
  readonly customer_email?: string | null;
  readonly shipping_address?: string | null;
  readonly checkout_step?: CheckoutStep;
  readonly confirmed: boolean;
}

export interface Wf07CheckoutPayload {
  readonly order_id: string;
  readonly chat_id: number;
  readonly customer_name: string;
  readonly customer_email: string;
  readonly shipping_address: string;
  readonly items: readonly CheckoutItem[];
  readonly callback_query_id?: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Buyer Input Validation | Blank name/address or invalid email | Would corrupt `Pesanan_B2B` / `WF-05` | Sync regex/length check in `bot.ts` | Reject turn, re-prompt same `checkout_step`, do not advance `OrderDraft` |
| Redis `draft:{chatId}` | Redis unavailable during intake | Draft state lost/unreadable | Redis client error | Fail safely with user retry prompt; never fall back to empty buyer checkout |
| `WF-07` `POST /webhook/checkout` | `422` / `5xx` upstream error | Checkout fails | `!res.ok` in `submitCheckout` | Surface error message; keep `draft:{chatId}` intact for retry |

### 4.2 Deterministic Error-Code Matrix

| Code | HTTP / Trigger | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `INVALID_BUYER_NAME` | User text `< 2` chars | Yes (user re-entry) | No state mutated | Re-prompt `awaiting_name` |
| `INVALID_BUYER_EMAIL` | User text fails email regex | Yes (user re-entry) | No state mutated | Re-prompt `awaiting_email` |
| `INVALID_SHIPPING_ADDRESS` | User text `< 5` chars | Yes (user re-entry) | No state mutated | Re-prompt `awaiting_address` |
| `WF07_UPSTREAM_ERROR` | `5xx` / timeout from `WF-07` | Yes | Unique `order_id` per attempt | Prompt retry without clearing draft |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram User | Signed `/webhook/tg` updates; buyer text bounded to `draft:{chatId}` | Injecting raw HTML into `renderOrderSummary` or bypassing `isCheckoutAllowed` |
| `TZ_EDGE -> TZ_INTERNAL` | `bot:3000` | `rkb_internal` calls to Redis, Hermes `:8642`, `WF-07` | Direct Google Sheets writes or `WF-05` bypass |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `POST /webhook/tg` update | `X-Telegram-Bot-Api-Secret-Token` check | `bot/tests/routing.test.ts` |
| **Tampering** | HTML injection via `customer_name` / `shipping_address` | Escape all buyer fields with `escapeTelegramHtml()` | `bot/tests/templates.test.ts` |
| **Repudiation** | Checkout delegated without buyer attribution | `Wf07CheckoutPayload` requires `customer_name`, `customer_email`, `shipping_address` | `bot/tests/bot.test.ts` |
| **Info Disclosure** | PII leaked in startup/error logs | Never log `customer_email` or `shipping_address` in `console.warn` | `edge/cli.ts check` |
| **Denial of Service** | Oversized text input in `shipping_address` | Enforce max lengths (`name <= 100`, `email <= 254`, `address <= 500`) | `bot/tests/bot.test.ts` |
| **Elevation of Privilege** | Direct `/order ... whole` or `reorder:` bypasses buyer gate | Both handlers route through `isCheckoutAllowed(draft)` before `submitCheckout` | `bot/tests/routing.test.ts` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Never log raw `customer_email`, `shipping_address`, or `BOT_TOKEN` in `bot/` logs.
- **Rollback Triggers:**
  - Any `tsc --noEmit` failure, `bot/tests/` regression, or `POST /webhook/tg` latency `> 50 ms`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `isCheckoutAllowed(draft)` MUST return `false` unless `grind_size`, `brewing_method_confirmed` (if ground), `customer_name`, valid `customer_email`, and `shipping_address` are all present. | `L1` (`bot/tests/bot.test.ts`) | TBD (Phase 2) |
| **INV-02** | `bot.on("message:text")` MUST intercept `awaiting_name`, `awaiting_email`, and `awaiting_address` turns before Hermes `:8642` and advance `draft:{chatId}` deterministically. | `L1` (`bot/tests/routing.test.ts`) | TBD (Phase 2) |
| **INV-03** | `/order <SKU> <qty> whole` and `reorder:<orderId>` MUST NOT invoke `submitCheckout` without valid buyer info; `invokeWf07Checkout` MUST include `customer_name`, `customer_email`, and `shipping_address`. | `L1`/`L2` (`bot/tests/bot.test.ts`, `routing.test.ts`) | TBD (Phase 2) |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | TypeScript & Biome lint | `bot/` | `(cd bot && bunx tsc --noEmit -p tsconfig.json)` & `mise run lint:code` |
| `L1` | Unit & FSM tests (`isCheckoutAllowed`, `renderOrderSummary`, `OrderDraft` FSM) | Bun test runner | `(cd bot && bun test tests/bot.test.ts tests/routing.test.ts)` |
| `L4` | Full preprod E2E verification | `tests/e2e/**` | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` |
