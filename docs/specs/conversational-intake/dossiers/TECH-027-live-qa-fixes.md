---
id: TECH-027
title: "Pre-Prod Live QA Fixes: Catalog Live Stock, Customer Checkout Gate & Deterministic Routing"
category: technical-spec
status: accepted
domain: "preprod-live-qa-fixes"
date: "2026-12-04"
decision_makers:
  - "architect"
  - "human-operator"
governing_tickets:
  - "RKB-LIVE-001"
  - "RKB-LIVE-002"
  - "RKB-LIVE-003"
  - "RKB-LIVE-004"
supersedes: []
---

# TECH-027: Pre-Prod Live QA Fixes: Catalog Live Stock, Customer Checkout Gate & Deterministic Routing

> **[One-Way Door] Explicit Approval:** This dossier governs protected `ONE_WAY_DOOR_GLOBS` (`hermes/**`, `workflows/**`, and `docker-compose*.yml`) and authorizes Stage 4 `ExecutionLease` grants with `approved_one_way_doors: ["hermes/**", "workflows/**", "docker-compose*.yml"]` for `RKB-LIVE-101`..`RKB-LIVE-106`.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield remediation of 3 critical/high pre-prod live Telegram QA failures (`UF2-01`, `UF4-01`, `UF4-02`, and token/routing inefficiencies in `docs/qa/field-review-e2e-live.md`) across `hermes/**` and `workflows/**`.
  - Protected One-Way Door paths: `hermes/**` (`rkb_catalog`, `SOUL.md`, `knowledge/telegram-ui-templates.md`) and `workflows/**` (`wf02-intake.json`, `wf07-checkout.json`).
  - Verified downstream seam: `workflows/wf04-settlement.json` and `workflows/wf05-delivery.json` ALREADY extract `customer_email` from `order:${orderId}:meta` and deliver Resend invoice emails to `customer_email`; no edits to `wf04-settlement.json` or `wf05-delivery.json` are required.
- **Explicit Non-Goals (with Rationale):**
  - **Mutating `WF-03` (`workflows/wf03-refresh-catalog.json`) or Google Sheets:** Excluded — Zero-Write Sheets invariant remains strict; `rkb_catalog` adapts at the read boundary.
  - **Tier 2 Settlement Authority in Hermes:** Excluded — `hermes/` never reserves stock, allocates ZSET paycodes, or generates QRIS; `WF-07` retains exclusive settlement authority.
  - **`email-ingest` Worker or `pdf-staging` Layout Changes:** Excluded — `WF-05` already handles `customer_email` delivery; PDF layout is unchanged.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / User"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        WF01["WF-01 Ingress (:5678)"]
        WF02["WF-02 Intake & Deterministic Router (<= 25 nodes)"]
        WF07["WF-07 Checkout (Lua CAS + ZSET + QRIS)"]
        WF06["WF-06 Cancel / Expiry Rollback"]
        WF05["WF-05 Delivery (Resend Email + TG PDF)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
        WIKIDB[("wiki.db FTS5 (telegram-ui-templates.md)")]
    end

    TG --> CF --> WF01 --> WF02
    WF02 -->|"MGET stock:SKU + GET cache:katalog_kopi (0 tokens)"| REDIS
    WF02 -->|"POST /v1/chat/completions (order_draft)"| HERMES
    HERMES -->|"MGET stock:SKU (read-only)"| REDIS
    HERMES -->|"FTS5 rkb_wiki"| WIKIDB
    WF02 -->|"Confirmed + Customer Data Complete"| WF07
    WF02 -->|"cancel:order_id Confirmed"| WF06
    WF07 -->|"SET order:id:meta (customer_email, shipping_address)"| REDIS
    REDIS -->|"WF-04 -> WF-05 customer_email"| WF05
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Schema Parity & Fail-Closed Live Stock:** `rkb_lookup_catalog` must read `stok_tersedia_kg` (with `stok` fallback) and overlay live `stock:<SKU>` via single `MGET`, failing closed to `0` kg when `stock:<SKU>` is absent in Redis.
  2. **Zero Tier 2 Authority in Hermes & Pre-Checkout Customer Gate:** Hermes emits structured `order_draft` intent only; `WF-02` enforces canonical tiers (`100g`, `200g`, `1kg`) and complete `customer_name`, `customer_email`, `shipping_address` in `session:${chatId}` before calling `WF-07`.
  3. **0-Token Deterministic Routing & Node Budget:** `/menu`, `menu`, `detail:<SKU>`, `brew:<SKU>`, `/batal`, and `cancel:<order_id>` execute deterministically in `WF-02` within the `<= 25` node limit; `WF-02` currently has 25 nodes so zero new nodes may be added.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `stok` key mismatch, unrouted `order_draft`, silent `std->0.25`, and LLM `/menu` | Zero effort | Leaves `UF2-01`, `UF4-01`, `UF4-02` broken in pre-prod | **Rejected** — fails all hard drivers |
| **Option 1: Read-Boundary `MGET` Overlay + `WF-02` Customer Gate + Deterministic Templates** | `rkb_catalog` `MGET` overlay; `order_draft` + `session:${chatId}` form gate in `WF-02` -> `WF-07` `order:meta`; 0-token routes in `WF-02` + `telegram-ui-templates.md` | Preserves `WF-03` & `WF-05`; `<= 25` nodes; unified conversational + button checkout | Requires `rkb-hermes-preprod` rebuild and n8n workflow re-import | **Accepted** — minimal blast radius |
| **Option 2: Rename `WF-03` to `stok` & Add Separate n8n Nodes per Command** | Mutate `WF-03` schema and add Switch/Redis nodes in `WF-02` | Visual node separation | Breaks `WF-02` `<= 25` node cap; still lacks live `stock:<SKU>` overlay | **Rejected** — violates node budget & stale-stock driver |

- **Decision Outcome & Consequences:**
  - *Positive:* Live stock accuracy across Hermes and `/menu`, mandatory customer email/address capture before QRIS generation, zero silent `0.25` kg fallback, and 0-token deterministic UX for catalog/brew/cancel flows.
  - *Negative / Debt:* `rkb-hermes-preprod` Docker image must be rebuilt to bake `hermes/knowledge/telegram-ui-templates.md` into `/opt/data/knowledge/wiki.db` and load updated `rkb_catalog` + `SOUL.md`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` for `hermes/**` and `workflows/**`. Requires `approved_one_way_doors: ["hermes/**", "workflows/**"]` on Stage 4 `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Deploy `rkb_catalog`, `SOUL.md`, and `hermes/knowledge/telegram-ui-templates.md` (rebuild `rkb-hermes-preprod` so `wiki.db` FTS5 index includes templates).
  2. Import `workflows/wf07-checkout.json` first so `order:${orderId}:meta` accepts `customer_email` and `shipping_address`.
  3. Import `workflows/wf02-intake.json` with customer-data gate and deterministic routes.
- **Rollback Path:** `git restore -- hermes/ workflows/`, re-import prior `wf02-intake.json` / `wf07-checkout.json` to n8n, and rebuild `rkb-hermes-preprod`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_lookup_catalog` | Internal (`Hermes -> Redis`) | Redis RESP3 (`rkb_internal`) | `< 250 ms` | Read-only (`GET` + `MGET`) |
| `WF-02 -> Hermes /v1/chat/completions` | Internal (`WF-02 -> Hermes`) | HTTP (`rkb_internal`, bearer) | `15 s` (`max_turns: 2`) | `X-Trace-Id` |
| `WF-02 -> WF-07` (`checkout_delegate`) | Internal (`n8n Execute Workflow`) | Internal sub-workflow call | `< 3 s` | `order_id` (`RKB-<epoch>-<rand>`) |
| `POST /webhook/checkout` | Internal (`E2E -> WF-07`) | HTTP + `X-Internal-Secret` | `< 3 s` | `order_id` |
| `WF-02 -> WF-06` (`cancel:<order_id>`) | Internal (`WF-02 -> WF-06`) | HTTP + `X-Internal-Secret` | `< 2 s` | `order_id` |

- **Contract Stability:** `POST /webhook/checkout` retains backward-compatible safe defaults for `customer_email` and `shipping_address` when called directly by automated E2E tests, while `WF-02` strictly enforces non-empty validated `customer_name`, `customer_email`, and `shipping_address` before calling `WF-07`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `cache:katalog_kopi` -> JSON `{ items: [...] }` written by `WF-03` (`EX 300`). Read-only from `WF-02` and `rkb_catalog`.
  - `stock:<SKU>` -> Non-negative decimal string (e.g. `"24.60"`) under `noeviction` + AOF. `rkb_catalog` and `WF-02` perform read-only `MGET stock:<SKU>` across `ALLOWED_SKUS`; missing key fails closed to `0` kg (offline unit tests without a Redis client retain cache fallback).
  - `session:${chatId}` -> Redis Hash (`EX 86400`) storing `order_id`, `customer_name`, `customer_email`, `shipping_address`, `pending_checkout_sku`, `pending_checkout_tier`, and `checkout_step` (`"" | "awaiting_name" | "awaiting_email" | "awaiting_address" | "awaiting_confirm"`).
  - `order:${orderId}:meta` -> JSON string (`EX 86400`) written by `WF-07`, extended with `customer_email` and `shipping_address`. Verified: `workflows/wf04-settlement.json` already reads `meta.customer_email` and forwards it to `workflows/wf05-delivery.json`, which validates `customer_email` and dispatches via Resend.
- **Locking & Lua Pitfalls:**
  - Neither `WF-02` nor `rkb_catalog` mutates `stock:<SKU>` or ZSET payment codes (`10..99` / `100..999`); all Lua CAS reservations remain inside `WF-07`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Idle: /start or free chat
    Idle --> CustomerForm: order_draft or order:SKU:tier (missing fields)
    Idle --> ReadyForCheckout: order_draft or order:SKU:tier (all fields in session)
    CustomerForm --> CustomerForm: Provide name / email / address
    CustomerForm --> ReadyForCheckout: All 3 fields valid & confirmed
    ReadyForCheckout --> PendingPayment: Invoke WF-07 (Lua CAS + QRIS)
    PendingPayment --> CancelConfirmPrompt: User sends /batal
    CancelConfirmPrompt --> Cancelled: Click cancel:order_id -> WF-06
    CancelConfirmPrompt --> PendingPayment: Click Lanjut Bayar
    PendingPayment --> [*]: Paid (WF-04 -> WF-05) or Expired (WF-06)
    Cancelled --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Idle -> CustomerForm` | `order_draft` or `order:<SKU>:<tier>` | `tier in {100g,200g,1kg}` AND (`name`, `email`, or `address` missing) | `CustomerForm` | `HSET session:{chatId}` pending SKU/tier + prompt missing field |
| `CustomerForm -> ReadyForCheckout` | User reply / confirm | `customer_name` non-empty, `customer_email` valid, `shipping_address` non-empty | `ReadyForCheckout` | Persist fields to `session:{chatId}` (`EX 86400`) |
| `ReadyForCheckout -> PendingPayment` | Confirmed checkout | `WF-07` Lua CAS succeeds | `PendingPayment` | `SET order:{id}:meta` (with `customer_email`, `shipping_address`), send QRIS |
| `PendingPayment -> CancelConfirmPrompt` | `/batal` command | `session:{chatId}.order_id` has `PENDING_PAYMENT` status | `CancelConfirmPrompt` | Render summary + `Ya, Batalkan` (`cancel:{id}`) & `Lanjut Bayar` |
| `CancelConfirmPrompt -> Cancelled` | `cancel:<order_id>` callback | `order:{id}:status == PENDING_PAYMENT` | `Cancelled` | Invoke `WF-06` (`/webhook/cancel-order`), clear `checkout_step` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-027-hermes-wire.json",
  "title": "HermesWireResponse",
  "$defs": {
    "OrderDraft": {
      "type": "object",
      "properties": {
        "sku": {
          "type": "string",
          "enum": [
            "RKB-ARG-CIKAS", "RKB-ARG-TAPAI", "RKB-ARG-WINEY", "RKB-ARG-HONEY",
            "RKB-ARG-FWASH", "RKB-ROB-TAPAI", "RKB-BLD-RENGG", "RKB-DRP-ASSORT"
          ]
        },
        "tier": { "type": "string", "enum": ["100g", "200g", "1kg"] },
        "customer_name": { "type": ["string", "null"] },
        "customer_email": { "type": ["string", "null"] },
        "shipping_address": { "type": ["string", "null"] },
        "confirmed": { "type": "boolean" }
      },
      "required": ["sku", "tier", "confirmed"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "reply": { "type": "string", "minLength": 1, "maxLength": 4096 },
    "domain_status": { "type": "string", "enum": ["OK", "ORIGIN_REJECTED", "VALIDATION_FAILED"] },
    "rkb_ux": { "type": ["object", "null"] },
    "order_draft": {
      "oneOf": [
        { "$ref": "#/$defs/OrderDraft" },
        { "type": "null" }
      ]
    }
  },
  "required": ["reply", "domain_status"],
  "unevaluatedProperties": false
}
```

```typescript
export type CanonicalTier = "100g" | "200g" | "1kg";

export interface OrderDraft {
  readonly sku: string;
  readonly tier: CanonicalTier;
  readonly customer_name?: string | null;
  readonly customer_email?: string | null;
  readonly shipping_address?: string | null;
  readonly confirmed: boolean;
}

export interface HermesWireResponse {
  readonly reply: string;
  readonly domain_status: "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED";
  readonly rkb_ux?: { readonly editInPlace: boolean; readonly microCta: readonly { readonly label: string; readonly callback_data: string }[] } | null;
  readonly order_draft?: OrderDraft | null;
}

export interface OrderMetaPayload {
  readonly chat_id: number;
  readonly customer_name: string;
  readonly customer_email: string;
  readonly shipping_address: string;
  readonly items: readonly Record<string, unknown>[];
  readonly subtotal_idr: number;
  readonly unique_code: number;
  readonly total_tagihan_idr: number;
  readonly expires_at: number;
  readonly trace_id: string;
  readonly created_at: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_lookup_catalog` `MGET` | `stock:<SKU>` missing in Redis | Stale or phantom stock risk | `val is None` in `MGET` result | Fail closed to `0.0` kg (`stok_source: "redis_live"`); never sell unseeded stock |
| `WF-02` `parseQtyKg` | Non-canonical tier (`std`, `500g`) | Wrong quantity ordered | Tier not in `{100g, 200g, 1kg}` | Reject silent `0.25` fallback; return canonical tier selection keyboard |
| `WF-02` Customer Form | Invalid email format or empty address | `WF-05` Resend delivery fails | Regex/length check in `WF-02` | Prompt user to re-enter valid field; do not invoke `WF-07` |
  - `WF-02` `/menu` Cache Miss | `cache:katalog_kopi` missing/expired | Empty menu | `GET cache:katalog_kopi === null` | Return polite Indonesian retry message with `/start` CTA; 0 LLM tokens |
| `WF-02 -> WF-07` Dispatch | `WF07_CHECKOUT_WORKFLOW_ID` unset or sub-workflow error | QRIS never generated; silent `success` | `wf02-invoke-wf07` error output (`continueErrorOutput`) | Declare `WF07_CHECKOUT_WORKFLOW_ID` in `docker-compose.preprod.yml` & `.env.preprod.example`; route `wf02-invoke-wf07` error output (index 1) to `Log Delivery Error` (`wf02-log-err`) to log redacted `checkout_dispatch_failed` and notify user via Telegram `sendMessage` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INVALID_TIER` | `400` | No (`4xx`) | Safe; no state mutated | Prompt user with canonical `100g`/`200g`/`1kg` buttons |
| `RKB_CUSTOMER_DATA_INCOMPLETE` | `422` | No (`4xx`) | Safe; `session:{chatId}` holds partial draft | Collect missing `customer_name`, `customer_email`, or `shipping_address` |
| `RKB_CANCEL_NO_ACTIVE_ORDER` | `404` | No (`4xx`) | Safe; read-only check | Inform user no active `PENDING_PAYMENT` order exists |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram User | Signed webhook `POST`; `order_draft` / `order:` only triggers `WF-07` after form validation | Direct `WF-07` invocation or arbitrary tier injection |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-02` / `Hermes` | Read-only `GET cache:katalog_kopi` & `MGET stock:<SKU>`; `HSET session:{chatId}` | Direct `DECRBY stock:<SKU>` or `SET order:*:status PAID` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `cancel:<order_id>` for another user's order | Verify `session:{chatId}.order_id === order_id` or `order:{id}:meta.chat_id === chatId` before calling `WF-06` | `workflows/tests/intake.test.ts` |
| **Tampering** | Prompt injection crafts `order_draft` with `tier: "std"` or fake price | `WF-02` validates `sku in ALLOWED_SKUS` and `tier in {100g,200g,1kg}`; `WF-07` computes price server-side from `WF-03` | `workflows/tests/intake.test.ts` |
| **Repudiation** | Unconfirmed `/batal` cancels active QRIS order | Two-step `/batal` -> `Ya, Batalkan` (`cancel:<order_id>`) confirmation gate | `workflows/tests/intake.test.ts` |
| **Info Disclosure** | `customer_email` / `shipping_address` logged in plaintext or leaked cross-chat | Keyed per `session:{chatId}` (`EX 86400`); HTML-escaped; never logged in error envelopes | `edge/cli.ts check` |
| **Denial of Service** | `/menu`, `detail:`, `brew:`, `/batal` flood Hermes LLM | Handled 100% deterministically in `WF-02` with 0 LLM tokens | `workflows/tests/intake.test.ts` |
| **Elevation of Privilege** | Hermes attempts Tier 2 stock/order mutation | `rkb_catalog` uses read-only `GET`/`MGET`; `WF-07` owns Lua CAS | `hermes/tests/test_rkb_catalog.py` |

## 6. Observability, Invariants & Traceability

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow schema/node budget (`<= 25`), lint & AST check | In-memory | `mise run validate:workflows:deep` + `edge/cli.ts check` |
| `L1` | `rkb_catalog` `stok_tersedia_kg` + `MGET` overlay & `rkb_wiki` templates | `pytest` (`hermes/tests/`) | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-02` & `WF-07` contract suites (`intake.test.ts`, `checkout.test.ts`) | `bun test` (`workflows/tests/`) | `tdd/cli.ts verify --layer L2` |
| `L4` | Live pre-prod Telegram QA (`UF2-01`, `UF4-01`, `UF4-02`, `/menu`, `/batal`) | `rkb-hermes-preprod` + n8n | `tests/e2e/**` (`architect` / operator) |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-LIVE-01** | `rkb_lookup_catalog` MUST read `stok_tersedia_kg` (with `stok` fallback) and overlay `MGET stock:<SKU>` failing closed to `0` when missing in Redis. | `L1` (`test_rkb_catalog.py`, `test_wire_integration.py`) | `RKB-LIVE-101` |
| **INV-LIVE-02** | `hermes/SOUL.md` MUST support `order_draft` (`100g\|200g\|1kg`) and `hermes/knowledge/telegram-ui-templates.md` MUST index into `wiki.db`. | `L1` (`test_rkb_wiki.py`, `test_lockdown_config.py`) | `RKB-LIVE-102` |
| **INV-LIVE-03** | `WF-07` MUST persist `customer_email` and `shipping_address` into `order:${orderId}:meta` (with safe defaults for direct webhook E2E calls). | `L2` (`workflows/tests/checkout.test.ts`) | `RKB-LIVE-103` |
| **INV-LIVE-04** | `WF-02` MUST reject non-canonical tiers (no silent `std->0.25`) and collect/confirm `customer_name`, `customer_email`, `shipping_address` before `WF-07`. | `L2` (`workflows/tests/intake.test.ts`) | `RKB-LIVE-104` |
| **INV-LIVE-05** | `WF-02` MUST route `/menu`, `menu`, `detail:<SKU>`, `brew:<SKU>`, `/batal`, and `cancel:<order_id>` with 0 LLM tokens within `<= 25` nodes. | `L0`/`L2` (`validate:workflows:deep`, `intake.test.ts`) | `RKB-LIVE-105` |
| **INV-LIVE-06** | `docker-compose.preprod.yml` and `.env.preprod.example` MUST declare `WF07_CHECKOUT_WORKFLOW_ID`; `WF-02` `Invoke WF-07 Checkout` MUST use `continueErrorOutput` routed to `Log Delivery Error` and emit `"⏳ Sedang menyiapkan kode QRIS pembayaran..."` on `checkout_delegate`. | `L0`/`L2` (`validate:workflows:deep`, `intake.test.ts`) | `RKB-LIVE-106` |
