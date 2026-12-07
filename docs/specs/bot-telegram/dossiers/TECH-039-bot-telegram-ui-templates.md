---
id: TECH-039
title: "Telegram Bot UI Templates, Wire Sync & Interactive Guardrails"
category: technical-spec
status: accepted
domain: "bot-telegram"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-004"]
supersedes: ["TECH-021"]
---

# TECH-039: Telegram Bot UI Templates, Wire Sync & Interactive Guardrails

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `RKB-004` (`bot-telegram`) and reactivates `services.bot` (`bot/`, TypeScript/Bun + `grammy@1.48.0`, port `3000`) as the active Telegram Bot API gateway in front of `n8n` (`:5678`) and `hermes` (`:8642`), replacing `services.bot`'s retired status in `TECH-004` (`docs/specs/hermes-nousresearch/dossiers/TECH-004-preprod-runtime-parity-and-soul.md`) and superseding `TECH-021`'s legacy HTTP `422` wire contract.
  - `bot/` owns `/webhook/tg` ingress, `idemp:tg:{update_id}` deduplication, centralized Telegram HTML templates, interactive `InlineKeyboard` builders (`detail:<SKU>`, `brew:<SKU>`, `order:<SKU>:<0.1|0.2|1>`, `grind_size`, `editInPlace`), `:8642` cognitive calls (`Authorization: Bearer ${API_SERVER_KEY}`, `X-Hermes-Session-Id`, `45000 ms` timeout), and deterministic webhook delegation to `n8n` (`WF-07` `/webhook/checkout`, `WF-06` `/webhook/cancel-order`, `WF-04` `/webhook/settlement-matching`).
- **Explicit Non-Goals (with Rationale):**
  - **Mutating Redis Stock, ZSET Payment Codes, or QRIS/PDF Generation in `bot/`:** *Rationale:* Settlement, Lua CAS stock reservation, dynamic QRIS (`dynamic-qris`), expiry rollback (`expiry-rollback`), and stateless PDF invoices (`pdf-compilation`) remain owned by `n8n`, `scripts/lua/**`, and `workers/`.
  - **Modifying `hermes/` Cognitive Plugins or `rkb_wiki`:** *Rationale:* Cognitive terroir defense and FTS5 retrieval are owned by `hermes-nousresearch`; `bot/` only consumes the `:8642` wire envelope and removes presentation ownership from `hermes/knowledge/telegram-ui-templates.md` in a separate cleanup.
  - **Direct Google Sheets Access:** *Rationale:* Violates Zero-Write Sheets and `rkb_internal` isolation; `bot/` reads catalog only from Redis `cache:katalog_kopi` + `MGET stock:{sku}` (`harga_100g_idr`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (bot/ :3000 + n8n :5678)"]
        BOT["services.bot (Bun + grammY :3000)"]
        N8N["n8n Workflows (WF-04/06/07 :5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
        SQLITE[("SQLite FTS5 SessionDB")]
    end

    TG --> CF --> BOT
    BOT -->|"SET idemp:tg:{id} NX EX 900 + MGET stock"| REDIS
    BOT -->|"POST /v1/chat/completions (Bearer + X-Hermes-Session-Id)"| HERMES
    BOT -->|"POST /webhook/checkout|cancel-order|settlement-matching"| N8N
    N8N -->|"Lua CAS + ZSET"| REDIS
    HERMES -->|"Local Read/Write"| SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Single Presentation Owner (`ADR-0003`):** Centralize Telegram HTML templates, `InlineKeyboard` builders, and `editInPlace` UX in `bot/` while keeping `hermes/` free of Telegram Bot API coupling.
  2. **Wire Parity (`TECH-004` / `TECH-027` / `TECH-031`):** Synchronize `bot/` `:8642` client to authenticated `200` `choices[0].message.content` JSON (`{ reply, domain_status, rkb_ux, order_draft, handoff_admin }`), `45000 ms` timeout, `harga_100g_idr` + `MGET stock:{sku}`, and `grind_size` + `brewing_method_confirmed` intake gates.
  3. **Telegram API Guardrails:** Enforce `answerCallbackQuery` `< 3,000 ms` before slow work, `query is too old` idempotent catch, `bot.catch(...)`, `callback_data <= 64` UTF-8 bytes, `chunkTelegramHtml` `openTags` preservation, no double HTML escaping, and zero `tsc --noEmit` errors.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Keep `bot/` Retired** | Route all Telegram UI through `WF-01`/`WF-02` n8n JSON | Zero `bot/` changes | Leaves `bot/` broken (`5` `tsc` errors, `422` wire drift) and splits UI logic | **Rejected** — violates Q4/Q5 settled decision |
| **Option 1: Reactivate & Align `bot/` Gateway** | Reactivate `services.bot` in front of `n8n` + `hermes` with centralized UI templates, `:8642` wire sync, and guardrails | Satisfies all 3 hard drivers; preserves `WF-04/06/07` downstream contracts | Requires `docker-compose` reactivation and `bot/src/` updates in Phase 2 | **Accepted** — minimal blast radius, clean seam separation |
| **Option 2: Move Checkout/QRIS into `bot/`** | Bypass `n8n` `WF-06`/`WF-07` and call Redis Lua / Workers directly from `bot/` | Fewer HTTP hops | Duplicates `TECH-024`/`TECH-025` business logic and violates `bot-telegram` scope | **Rejected** — duplicates sibling specs |

- **Decision Outcome & Consequences:**
  - *Positive:* Clean separation between Telegram presentation (`bot/`), cognitive consultation (`hermes/`), and transactional orchestration (`n8n` + `workers/` + Redis Lua).
  - *Negative / Debt:* `bot/` adds one hop before `n8n` for checkout/cancel/settle webhooks; mitigated by `rkb_internal` local bridge latency (`< 5 ms`).
  - *Reversibility / One-Way Door Classification:* Reversible via `cloudflared` ingress routing between `bot:3000` and `n8n:5678` without schema migration.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Fix `bot/` typecheck (`UserFromGetMe` + `PrivateChat.first_name`), wire `:8642` Bearer/Session headers and envelope parser, implement centralized HTML templates + `editInPlace` + callback/chunking guardrails, verify against `tg-mock` (`127.0.0.1:8081`) and `16379`, then route `/webhook/tg` to `services.bot:3000`.
- **Rollback Path:** Point `cloudflared` `/webhook/tg` back to `n8n:5678` and stop `services.bot`; Redis `idemp:tg:*` and `session:*` keys expire via TTL.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/tg` | Inbound | HTTPS + `X-Telegram-Bot-Api-Secret-Token` (SHA-256 `timingSafeEqual`) | `< 50 ms` ack (`200 accepted`) | `idemp:tg:{update_id}` (`NX EX 900`) |
| `POST /v1/chat/completions` | Internal (`bot -> hermes:8642`) | HTTP (`rkb_internal`) + `Authorization: Bearer ${API_SERVER_KEY}` + `X-Hermes-Session-Id` | `45000 ms` (`HERMES_TIMEOUT_MS`) | `rkb:tg:{chatId}:v{ver}` |
| `POST /webhook/checkout` | Internal (`bot -> n8n:5678`) | HTTP (`rkb_internal`) + `X-Internal-Secret` | `10000 ms` | `order_id` |
| `POST /webhook/cancel-order` | Internal (`bot -> n8n:5678`) | HTTP (`rkb_internal`) + `X-Internal-Secret` | `10000 ms` | `order_id` |
| `POST /webhook/settlement-matching` | Internal (`bot -> n8n:5678`) | HTTP (`rkb_internal`) + `X-Settlement-Secret` | `10000 ms` | `order_id` |

- **Contract Stability:** `bot/` MUST parse `choices[0].message.content` JSON first and fall back to plain-text `reply` (`domain_status: "OK"`, `rkb_ux: null`, `order_draft: null`, `handoff_admin: null`) if Hermes returns non-JSON text.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `idemp:tg:{update_id}` -> `SET ... NX EX 900` (returns `503` if Redis unavailable; `200 duplicate` if already acquired).
  - `cache:katalog_kopi` -> Read-only JSON catalog array using `harga_100g_idr` (canonical field per `TECH-024`/`TECH-027`), overlaid with `MGET stock:{sku}`.
  - `session:{chatId}` -> Stores active `order_draft` (`sku`, `tier`, `grind_size`, `brewing_method_confirmed`, `customer_name`, `customer_email`, `shipping_address`, `confirmed`) and `sessionVersion` for `X-Hermes-Session-Id: rkb:tg:{chatId}:v{sessionVersion}` (`/reset_preferensi` increments `sessionVersion`).
  - `cb:state:hermes`, `cb:failures:hermes`, `cb:probe:hermes` -> Circuit breaker state for `:8642`.
- **Callback & HTML Guardrails:**
  - Every `callback_data` MUST pass `Buffer.byteLength(data, "utf8") <= 64` (never throw uncaught `RangeError` into webhook loop; omit/truncate or fail closed safely).
  - `answerCallbackQuery` MUST execute `< 3,000 ms` **before** Redis/n8n/Hermes calls; `400 Bad Request: query is too old` is caught as a non-fatal warning.
  - Hermes `reply` is pre-formatted Telegram HTML (`<b>`, `<i>`, `<u>`, `<s>`, `<code>`, `<pre>`, `<a href="...">`, `<blockquote>`) and MUST NOT be passed through `escapeTelegramHtml` (no double escaping). Only dynamic catalog/user strings interpolated by `bot/` templates pass through `escapeTelegramHtml` (`&` -> `<` -> `>`).
  - `chunkTelegramHtml` MUST preserve `openTags` across chunks even when `current.length <= reopenPrefix(openTags).length` and split oversized text tokens cleanly without dropping tags.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Idle: /start or /menu
    state InteractiveFlow {
        [*] --> CatalogView: Render Menu (harga_100g_idr + stock)
        CatalogView --> ProductDetail: detail:<SKU> (editInPlace)
        ProductDetail --> BrewGuide: brew:<SKU> (editInPlace)
        ProductDetail --> GrindGate: order:<SKU>:<0.1|0.2|1>
        BrewGuide --> GrindGate: order:<SKU>:<0.1|0.2|1>
        GrindGate --> AwaitingConfirm: grind_size + brewing_method_confirmed
    }
    Idle --> InteractiveFlow: User Action
    AwaitingConfirm --> CheckoutDelegated: checkout:confirm -> WF-07
    InteractiveFlow --> AdminHandoff: handoff_admin != null
    InteractiveFlow --> Cancelled: cancel:<order_id> -> WF-06
    CheckoutDelegated --> [*]
    AdminHandoff --> [*]
    Cancelled --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Idle -> CatalogView` | `/menu` or `cb:menu` | `answerCallbackQuery` `< 3000 ms` | `CatalogView` | Read `cache:katalog_kopi` + `MGET stock:*`, render HTML + `InlineKeyboard` |
| `CatalogView -> ProductDetail` | `cb:detail:<SKU>` | `SKU` in catalog & `<= 64` bytes | `ProductDetail` | `editMessageText` (`editInPlace`) with `harga_100g_idr`, stock, `brew:<SKU>`, `order:<SKU>:<tier>` |
| `ProductDetail -> BrewGuide` | `cb:brew:<SKU>` | `SKU` in catalog | `BrewGuide` | `editMessageText` (`editInPlace`) with brew recipe & order CTAs |
| `ProductDetail -> GrindGate` | `cb:order:<SKU>:<0.1\|0.2\|1>` | `stock > 0` | `GrindGate` | Set `order_draft` in `session:{chatId}`; prompt `grind_size` + `brewing_method_confirmed` |
| `GrindGate -> AwaitingConfirm` | `grind_size` selected | `Whole Bean` OR `brewing_method_confirmed === true` | `AwaitingConfirm` | Render summary card + confirm button |
| `AwaitingConfirm -> CheckoutDelegated` | `checkout:confirm` | Valid `order_draft` & customer fields | `CheckoutDelegated` | `POST /webhook/checkout` (`WF-07`) with `X-Internal-Secret` |
| `Any -> AdminHandoff` | `handoff_admin != null` | `ADMIN_CHAT_ID` configured | `AdminHandoff` | Send structured handoff card to `ADMIN_CHAT_ID` + confirm to customer |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-039-hermes-wire.json",
  "title": "HermesWireEnvelope",
  "$defs": {
    "MicroCta": {
      "type": "object",
      "properties": {
        "label": { "type": "string", "minLength": 1, "maxLength": 40 },
        "callback_data": { "type": "string", "minLength": 1, "maxLength": 64 }
      },
      "required": ["label", "callback_data"],
      "unevaluatedProperties": false
    },
    "RkbUx": {
      "type": "object",
      "properties": {
        "editInPlace": { "type": "boolean" },
        "microCta": { "type": "array", "maxItems": 6, "items": { "$ref": "#/$defs/MicroCta" } }
      },
      "required": ["editInPlace", "microCta"],
      "unevaluatedProperties": false
    },
    "OrderDraft": {
      "type": "object",
      "properties": {
        "sku": { "type": "string", "minLength": 1 },
        "tier": { "type": "string", "enum": ["100g", "200g", "1kg"] },
        "grind_size": {
          "type": ["string", "null"],
          "enum": ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus", null]
        },
        "brewing_method_confirmed": { "type": "boolean" },
        "customer_name": { "type": ["string", "null"] },
        "customer_email": { "type": ["string", "null"] },
        "shipping_address": { "type": ["string", "null"] },
        "confirmed": { "type": "boolean" }
      },
      "required": ["sku", "tier", "brewing_method_confirmed", "confirmed"],
      "unevaluatedProperties": false
    },
    "HandoffAdmin": {
      "type": "object",
      "properties": {
        "reason": { "type": "string", "minLength": 1 },
        "summary": { "type": "string", "minLength": 1 },
        "ticket_id": { "type": ["string", "null"] },
        "priority": { "type": "string", "enum": ["normal", "high", "urgent"] }
      },
      "required": ["reason", "summary"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "reply": { "type": "string" },
    "domain_status": { "type": "string", "enum": ["OK", "ORIGIN_REJECTED", "VALIDATION_FAILED"] },
    "rkb_ux": { "oneOf": [{ "$ref": "#/$defs/RkbUx" }, { "type": "null" }] },
    "order_draft": { "oneOf": [{ "$ref": "#/$defs/OrderDraft" }, { "type": "null" }] },
    "handoff_admin": { "oneOf": [{ "$ref": "#/$defs/HandoffAdmin" }, { "type": "null" }] }
  },
  "required": ["reply", "domain_status", "rkb_ux", "order_draft"],
  "unevaluatedProperties": false
}
```

```typescript
export type DomainStatus = "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED";
export type CanonicalTier = "100g" | "200g" | "1kg";
export type GrindSize = "Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus";

export interface MicroCta {
  readonly label: string;
  readonly callback_data: string;
}

export interface RkbUxPayload {
  readonly editInPlace: boolean;
  readonly microCta: readonly MicroCta[];
}

export interface OrderDraft {
  readonly sku: string;
  readonly tier: CanonicalTier;
  readonly grind_size?: GrindSize | null;
  readonly brewing_method_confirmed: boolean;
  readonly customer_name?: string | null;
  readonly customer_email?: string | null;
  readonly shipping_address?: string | null;
  readonly confirmed: boolean;
}

export interface HandoffAdminPayload {
  readonly reason: string;
  readonly summary: string;
  readonly ticket_id?: string | null;
  readonly priority?: "normal" | "high" | "urgent";
}

export interface HermesWireEnvelope {
  readonly reply: string;
  readonly domain_status: DomainStatus;
  readonly rkb_ux: RkbUxPayload | null;
  readonly order_draft: OrderDraft | null;
  readonly handoff_admin?: HandoffAdminPayload | null;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Telegram Callback | `400: query is too old` | Exception if uncaught | `GrammyError` `400` description | Catch as idempotent no-op and log warning |
| `editMessageText` | `400: message is not modified` or uneditable | UI edit fails | `GrammyError` `400` | Ignore `not modified`; fall back to `ctx.reply` if message deleted |
| Telegram Rate Limit | `429 Too Many Requests` / `HttpError` | Outbound drop | `@grammyjs/auto-retry` | `autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 })` |
| Middleware / Webhook | Uncaught exception in `bot.handleUpdate` | Dropped update / crash | `bot.catch` + `handleBotError` | Log `update_id` + error class (`GrammyError`/`HttpError`), never crash `Bun.serve` |
| Hermes `:8642` | `401` / `5xx` / `45000 ms` timeout | No AI reply | HTTP status / `AbortSignal.timeout` | Redis circuit breaker (`cb:state:hermes`); return fallback menu + admin option |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INVALID_WEBHOOK_SECRET` | `401` | No (`4xx`) | Safe; no state mutated | Reject unauthenticated `/webhook/tg` request |
| `RKB_BUTTON_DATA_INVALID` | `400` | No (`4xx`) | Safe; no state mutated | Skip/reject `callback_data > 64` UTF-8 bytes before Telegram send |
| `RKB_RATE_LIMITED` | `429` | Yes (`429`) | Safe via `autoRetry` | Wait `retry_after <= 60s` |
| `RKB_HERMES_TIMEOUT` | `504` | Yes (`5xx`) | Safe; `:8642` is stateless read/session | Trip circuit breaker after threshold; prompt `/menu` fallback |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Webhook | `X-Telegram-Bot-Api-Secret-Token` verified `POST /webhook/tg` | Direct Redis, Hermes, or `n8n` access |
| `TZ_EDGE -> TZ_INTERNAL` | `services.bot` | `POST /v1/chat/completions` (`Bearer API_SERVER_KEY`), read `cache:katalog_kopi` / `stock:*`, `session:*` | Direct `stock:*` decrement, ZSET code allocation, Google Sheets writes |
| `TZ_EDGE -> n8n` | `services.bot` | `POST /webhook/checkout`, `/webhook/cancel-order`, `/webhook/settlement-matching` with internal secrets | Unauthenticated webhook calls |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `/webhook/tg` or `/settle` command | SHA-256 `timingSafeEqual` on secret token; `ADMIN_CHAT_ID` allowlist on `/settle` | `L1` webhook test |
| **Tampering** | Stale/forged `callback_data` price or invalid SKU | Re-read `cache:katalog_kopi` + `MGET stock:{sku}` server-side; `WF-07` computes price | `L1` routing test |
| **Repudiation** | Missing trace on checkout/handoff | Log `update_id`, `chat_id`, `order_id`, and `X-Hermes-Session-Id` | `L1` unit test |
| **Info Disclosure** | Leaking `API_SERVER_KEY` or `TELEGRAM_BOT_TOKEN` | Never log headers/tokens; redact customer PII in error logs | `L0` lint + `edge/cli.ts check` |
| **Denial of Service** | Slow `:8642` stalls webhook or hangs spinner | `answerCallbackQuery` `< 3,000 ms` first; async `handleUpdate`; `45000 ms` timeout + breaker | `L1` / `L3` `tg-mock` |
| **Elevation of Privilege** | Prompt injection triggers settlement in `bot/` | `bot/` holds zero Tier 2 authority; `order_draft` requires `awaiting_confirm` -> `WF-07` | `L1` / `L2` contract test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Every boundary transition MUST emit single-line JSON with `updateId`, `chatId`, `action`, and `latencyMs`, redacting `TELEGRAM_BOT_TOKEN`, `API_SERVER_KEY`, and `X-Internal-Secret`.
- **Rollback Triggers:** Revert `/webhook/tg` to `n8n:5678` if webhook `5xx` exceeds `1%`, `tsc --noEmit` fails, or `tg-mock` parity emits any `400 Bad Request`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `tsc --noEmit -p bot/tsconfig.json` (0 errors) + `biome` | In-memory | `tdd/cli.ts verify --layer L0` |
| `L1` | `bot/tests/*.test.ts` (HTML, routing, webhook, wire envelope) | Bun test runner | `tdd/cli.ts verify --layer L1` |
| `L2` | `:8642` wire contract & `WF-06`/`WF-07` payload parity | Contract mocks | `tdd/cli.ts verify --layer L2` |
| `L3` | `tg-mock` (`127.0.0.1:8081`) + Redis (`16379`) | Local ephemeral services | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-BOT-01** | `bot/` MUST answer every `callback_query` within `< 3,000 ms` before downstream I/O and treat `query is too old` as an idempotent no-op. | `L1` (`bot/tests/routing.test.ts`) + `L3` (`tg-mock`) | `RKB-004` |
| **INV-BOT-02** | `bot/` MUST send `Authorization: Bearer ${API_SERVER_KEY}`, `X-Hermes-Session-Id`, and `45000 ms` timeout to `:8642`, parse `200` `choices[0].message.content` JSON without double-escaping HTML, and fall back safely to plain text. | `L1` (`bot/tests/`) + `L2` | `RKB-004` |
| **INV-BOT-03** | All `callback_data` MUST pass `Buffer.byteLength(data, "utf8") <= 64`, and `chunkTelegramHtml` MUST preserve `openTags` across chunks within `4096` chars. | `L1` (`bot/tests/html.test.ts`) | `RKB-004` |
| **INV-BOT-04** | Interactive `detail:<SKU>`, `brew:<SKU>`, and `rkb_ux.editInPlace` MUST use `editMessageText`/`editMessageReplyMarkup` with `harga_100g_idr` + live `stock:{sku}` and enforce `grind_size` + `brewing_method_confirmed` before `WF-07`. | `L1` (`bot/tests/routing.test.ts`) | `RKB-004` |
| **INV-BOT-05** | `bot/` MUST install `bot.catch(...)` and pass `bunx tsc --noEmit -p bot/tsconfig.json` with `0` errors. | `L0` (`tsc --noEmit`) + `L1` | `RKB-004` |
