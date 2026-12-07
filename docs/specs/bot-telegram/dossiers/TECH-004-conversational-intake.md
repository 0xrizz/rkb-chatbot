---
id: TECH-004
title: "Conversational Intake, Pola A Fast-ACK & 3-Tier Circuit Breaker"
category: technical-spec
status: accepted
domain: "conversational-intake"
date: "2026-11-30"
decision_makers: ["architect"]
governing_tickets: ["BOT-04"]
supersedes: []
---

# TECH-004: Conversational Intake, Pola A Fast-ACK & 3-Tier Circuit Breaker

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 2 (`OrderLifecycle`), governing issue `BOT-04` (`US-01`).
  - `[One-Way Door]` classification: This contract defines schemas and workflow topologies under `workflows/**` and `hermes/**`, requiring explicit human approval before Stage 4 execution.
- **Explicit Non-Goals (with Rationale):**
  - **Atomic Stock Deduction & Payment Code Allocation:** Excluded from `TECH-004` — *Rationale:* Owned by `TECH-005` (`inventory-reservation`) so conversational intake never holds inventory mutexes.
  - **Tier 2 `Pesanan_B2B` Persistence:** Excluded from Hermes — *Rationale:* Supervised Two-Tier State Separation restricts Hermes to Tier 1 (`INIT`, `FAQ_CONSULT`, `DRAFT`) while n8n exclusively mutates Tier 2 (`Pesanan_B2B`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N_IN["n8n WF-01 Webhook Ingress (:5678)"]
        N8N_ORCH["n8n WF-02 Orchestrator + 3-Tier CB"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (http://hermes:8642)"]
        SQLITE[("SQLite WAL + FTS5 SessionDB")]
    end

    TG --> CF --> N8N_IN
    N8N_IN -->|"SET idemp:tg:{update_id} 1 NX EX 900"| REDIS
    N8N_IN -->|"Execute Workflow (async)"| N8N_ORCH
    N8N_ORCH -->|"POST /v1/chat/completions (4s deadline)"| HERMES
    N8N_ORCH -->|"Tier 2 Failover: Gemini Flash (4s)"| N8N_ORCH
    HERMES -->|"Local Read/Write"| SQLITE
    HERMES -->|"HSET session:{chat_id} EX 86400"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Pola A Fast-ACK `< 50 ms` p99 at n8n webhook ingress with 15-minute (`900s`) `update_id` deduplication.
  2. Strict 4-slot tuple (`packaging_grams`, `grind_size`, `quantity`, `shipping_address`), `brewing_method_confirmed` grinding gate, multi-item `OrderItemPayload`, and optional `customer_email`.
  3. Three-tier AI circuit breaker (`Hermes -> Gemini Flash -> InlineKeyboardMarkup`) with zero unhandled exceptions.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Synchronous n8n webhook calling LLM directly | Zero setup | Breaches `< 50 ms` ACK; causes Telegram retry storms | **Rejected** — fails Pola A and resilience drivers |
| **Option 1: Pola A + Redis Dedupe + 3-Tier CB** | `responseMode: "responseNode"` + `SET NX EX 900` + async `WF-02` + `Hermes/Gemini/Keyboard` | `< 50 ms` ACK, single-flight canary probe, deterministic validation | Requires `errctx:exec:{id}` correlation for `WF-06` | **Accepted** — satisfies all hard drivers |
| **Option 2: In-Memory n8n Queue + Single LLM** | Queue in n8n memory without Redis CB | Fewer Redis keys | Loses dedupe on restart; stalls on Hermes outage | **Rejected** — fails durability and failover drivers |

- **Decision Outcome & Consequences:**
  - *Positive:* Webhook thread returns `200 OK` in `< 50 ms`; duplicate Telegram retries are dropped deterministically; `422` domain rejections do not trip the circuit breaker.
  - *Negative / Debt:* Requires explicit `errctx:exec:{$execution.id}` persistence in Redis because n8n `Error Trigger` (`WF-06`) omits `$json.body`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — touches `workflows/**` and `hermes/**`; requires `approved_one_way_doors` on `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy Redis `noeviction` + AOF, deploy Hermes `http://hermes:8642` (`rkb_internal`), then activate `WF-01` (`responseMode: "responseNode"`) and `WF-02`.
- **Rollback Path:** `git restore workflows/ hermes/`, flush `cb:*` keys if stale, and revert webhook routing to maintenance fallback.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/tg` (`WF-01`) | Inbound | HTTPS + `X-Telegram-Bot-Api-Secret-Token` | `< 50 ms` (Pola A) | `idemp:tg:{update_id}` |
| `POST http://hermes:8642/v1/chat/completions` | Internal | HTTP (`rkb_internal` `172.28.10.0/24`); Dev `ROUTER_BASE_URL=http://host.docker.internal:20128/v1` (`9router`, `ROUTER_MODEL=gemini hydrogen low`); Prod `https://router.classai.id/v1` | `4,000 ms` hard (`<= 2,500 ms` target) | `chat_id` + `update_id` |
| Tier 2 LLM Failover | Outbound | Dev (`full local`): bypass external key -> Tier 3 `InlineKeyboardMarkup` (or local `9router`); Prod (`full server`): HTTPS Google AI Studio `GEMINI_API_KEY` (`temperature: 0.0`) | `4,000 ms` hard (`maxTries: 1`) | `update_id` |
| Telegram `answerCallbackQuery` / `sendMessage` | Outbound | HTTPS Bot API (`parse_mode: "HTML"`) | `< 3,000 ms` ACK | `callback_query.id` |

- **Contract Stability:** Canonical SKU codes are `RKB-ARG-CIKAS`, `RKB-ARG-KLPK`, `RKB-ARG-MNTG`, `RKB-ARG-GB`, `RKB-BLD-RENGG`, and `RKB-DRP-ASSORT`. Canonical Docker service hostname is `hermes:8642`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `idemp:tg:{update_id}` -> Redis `String`, `SET ... 1 NX EX 900` (`15 min`).
  - `errctx:exec:{$execution.id}` -> Redis `String` JSON (`{"chat_id":..., "update_id":...}`), `EX 3600`.
  - `session:{telegram_chat_id}` -> Redis `Hash`, `EX 86400` (mirrors Tier 1 `INIT`, `FAQ_CONSULT`, `DRAFT`).
  - `cb:failures:hermes` -> Redis `String` integer counter (`CLOSED -> OPEN` at `>= 3`; `OPEN` TTL `60s`, extended canary failure TTL `120s`).
  - `cb:state:hermes` -> Redis `String` (`CLOSED` | `OPEN`, `EX 60` or `EX 120`).
  - `cb:probe:hermes` -> Redis `String`, `SET ... 1 NX PX 5000` (single-flight `HALF_OPEN` canary lock).
- **SessionDB (Hermes Local SQLite):**
  - `WAL` mode + `FTS5` + `busy_timeout = 3000`.
- **Per-SKU Packaging Exclusions:**
  - Allowed tiers: `100g` (`0.1 kg`), `200g` (`0.2 kg`), `1kg` (`1.0 kg`), `25kg` (`25.0 kg` green bean).
  - `RKB-BLD-RENGG` forbids `25kg`. `RKB-DRP-ASSORT` allows `100g` only.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> INIT: First /start or message
    INIT --> FAQ_CONSULT: Terroir / Catalog Query
    INIT --> DRAFT: Order Intent Detected
    FAQ_CONSULT --> DRAFT: Customer Selects SKU
    state DRAFT {
        [*] --> CollectingSlots
        CollectingSlots --> GrindGateCheck: grind_size != Biji Utuh
        GrindGateCheck --> CollectingSlots: brewing_method_confirmed == false
        GrindGateCheck --> ReadyForCheckout: brewing_method_confirmed == true
        CollectingSlots --> ReadyForCheckout: grind_size == Biji Utuh & 4 slots valid
    }
    DRAFT --> [*]: Handed off to TECH-005 (n8n)
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> INIT` | `INGRESS_ACCEPTED` | Valid secret + `idemp:tg:{id}` acquired | `INIT` | Persist `errctx:exec:{id}` |
| `INIT -> FAQ_CONSULT` | `FAQ_INTENT` | Argopuro terroir/catalog question | `FAQ_CONSULT` | Query `SessionDB` FTS5 |
| `FAQ_CONSULT -> DRAFT` | `ORDER_INTENT` | Valid `RKB-*` SKU selected | `DRAFT` | Update `session:{chat_id}` (`EX 86400`) |
| `DRAFT -> DRAFT` | `GRIND_GATE_FAIL` | `grind_size != "Biji Utuh"` & `!brewing_method_confirmed` | `DRAFT` | Return `VALIDATION_FAILED` + `EMIT_INLINE_KEYBOARD` |
| `DRAFT -> ReadyForCheckout` | `SLOTS_COMPLETE` | All `items[]` & `shipping_address` valid | `ReadyForCheckout` | Emit `OrderDraftPayload` to n8n (`TECH-005`) |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-004-order-draft.json",
  "title": "OrderDraftPayload",
  "$defs": {
    "OrderItemPayload": {
      "type": "object",
      "properties": {
        "sku": {
          "type": "string",
          "enum": [
            "RKB-ARG-CIKAS",
            "RKB-ARG-KLPK",
            "RKB-ARG-MNTG",
            "RKB-ARG-GB",
            "RKB-BLD-RENGG",
            "RKB-DRP-ASSORT"
          ]
        },
        "packaging_grams": {
          "type": "string",
          "enum": ["100g", "200g", "1kg", "25kg"]
        },
        "grind_size": {
          "type": "string",
          "enum": ["Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"]
        },
        "brewing_method_confirmed": { "type": "boolean" },
        "quantity": { "type": "integer", "minimum": 1, "maximum": 500 }
      },
      "required": ["sku", "packaging_grams", "grind_size", "brewing_method_confirmed", "quantity"],
      "unevaluatedProperties": false
    },
    "ShippingAddressVO": {
      "type": "object",
      "properties": {
        "recipient_name": { "type": "string", "minLength": 2, "maxLength": 60 },
        "phone_number": { "type": "string", "pattern": "^(?:\\+62|62|08)[0-9]{8,13}$" },
        "address_text": { "type": "string", "minLength": 10, "maxLength": 250 },
        "city": { "type": "string", "minLength": 3, "maxLength": 50 },
        "postal_code": { "type": "string", "pattern": "^[0-9]{5}$" }
      },
      "required": ["recipient_name", "phone_number", "address_text", "city", "postal_code"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "chat_id": { "type": "integer", "minimum": 1 },
    "items": {
      "type": "array",
      "items": { "$ref": "#/$defs/OrderItemPayload" },
      "minItems": 1
    },
    "shipping_address": { "$ref": "#/$defs/ShippingAddressVO" },
    "customer_email": { "type": ["string", "null"], "format": "email" },
    "status": { "type": "string", "enum": ["INIT", "FAQ_CONSULT", "DRAFT"] }
  },
  "required": ["chat_id", "items", "status"],
  "unevaluatedProperties": false
}
```

```typescript
export type PackagingTier = "100g" | "200g" | "1kg" | "25kg";
export type GrindSize = "Biji Utuh" | "Giling Kasar" | "Giling Sedang" | "Giling Halus";
export type CanonicalSku =
  | "RKB-ARG-CIKAS"
  | "RKB-ARG-KLPK"
  | "RKB-ARG-MNTG"
  | "RKB-ARG-GB"
  | "RKB-BLD-RENGG"
  | "RKB-DRP-ASSORT";

export interface OrderItemPayload {
  readonly sku: CanonicalSku;
  readonly packaging_grams: PackagingTier;
  readonly grind_size: GrindSize;
  readonly brewing_method_confirmed: boolean;
  readonly quantity: number;
}

export interface ShippingAddressVO {
  readonly recipient_name: string;
  readonly phone_number: string;
  readonly address_text: string;
  readonly city: string;
  readonly postal_code: string;
}

export interface OrderDraftPayload {
  readonly chat_id: number;
  readonly items: readonly OrderItemPayload[];
  readonly shipping_address?: ShippingAddressVO;
  readonly customer_email?: string | null;
  readonly status: "INIT" | "FAQ_CONSULT" | "DRAFT";
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| n8n Webhook `WF-01` | Duplicate Telegram retry | Double turn risk | `SET idemp:tg:{id} 1 NX EX 900` returns `nil` | Return `HTTP 200` immediately and drop |
| Hermes `:8642` | `5xx`, `429`, `> 4,000 ms`, bad JSON | Turn stalls | `onError: "continueErrorOutput"` (`maxTries: 1`) | Increment `cb:failures:hermes`; trip `OPEN` (`60s`) at `>= 3` |
| `HALF_OPEN` Canary | Concurrent probes stampede Hermes | Cascading overload | `SET cb:probe:hermes 1 NX PX 5000` | Winner probes (`4s`); losers route to Tier 2; failure sets `120s` `OPEN` |
| Tier 2 Gemini Flash | `429` / `5xx` / timeout `> 4,000 ms` | No AI reply | `onError: "continueErrorOutput"` | Route to Tier 3 deterministic `InlineKeyboardMarkup` (`<= 64` bytes) |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INVALID_SECRET` | `401` | No (`4xx`) | Safe; no Redis key written | Reject at edge; do not retry |
| `RKB_VALIDATION_FAILED` | `422` | No (`4xx`) | Safe; resets `cb:failures:hermes` to `0` | Emit `EMIT_INLINE_KEYBOARD` prompt |
| `RKB_ORIGIN_REJECTED` | `422` | No (`4xx`) | Safe; resets `cb:failures:hermes` to `0` | Return Argopuro terroir defense reply |
| `RKB_CB_OPEN_FAILOVER` | `503` | Yes (`5xx`) | Safe via `idemp:tg:{update_id}` | Route turn to Tier 2 / Tier 3 fallback |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Webhook | `POST /webhook/tg` with valid `X-Telegram-Bot-Api-Secret-Token` | Direct Redis, SQLite, or Hermes access |
| `TZ_EDGE -> TZ_INTERNAL` | n8n `WF-01` / `WF-02` | `rkb_internal` (`172.28.10.0/24`) Redis + Hermes `:8642` | Arbitrary shell or unauthenticated egress |
| `TZ_INTERNAL -> Tier 2` | Hermes Agent | Local SQLite `SessionDB` + Redis `session:*` (`INIT`/`FAQ_CONSULT`/`DRAFT`) | Any mutation of Tier 2 `Pesanan_B2B` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged Telegram webhook payload | Verify `X-Telegram-Bot-Api-Secret-Token` before Redis write | `bun test` (`workflows/tests/`) |
| **Tampering** | Extra unvalidated fields injected into Hermes | Pydantic v2 `ConfigDict(extra="forbid")` + `Annotated` types | `pytest` (`hermes/tests/test_slots.py`) |
| **Repudiation** | Lost error context in `WF-06` `Error Trigger` | Persist `errctx:exec:{$execution.id}` (`EX 3600`) in Redis | `bun test` (`workflows/tests/`) |
| **Info Disclosure** | Raw PII or tokens logged on validation error | Redact `phone_number` / `customer_email`; no stack traces | `edge/cli.ts check` |
| **Denial of Service** | Slow LLM stalls Telegram webhook (`> 50 ms`) | Pola A `responseMode: "responseNode"` + `maxTries: 1` (`4s` cap) | `bun test` latency test |
| **Elevation of Privilege** | Hermes attempts to mark order `PAID` | Tier 1/Tier 2 split; Hermes lacks Sheets/settlement credentials | `pytest` + `edge/cli.ts check` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit single-line JSON with `traceId`, `updateId`, `chatId`, `cbTier` (`1 | 2 | 3`), and `latencyMs`. Never log bot secrets, `phone_number`, or `customer_email`.
- **Rollback Triggers:**
  - Halt rollout if Pola A ingress `p99 >= 50 ms` or `cb:state:hermes` stays `OPEN` for `> 5` minutes under healthy Hermes.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-01` MUST verify `X-Telegram-Bot-Api-Secret-Token`, set `idemp:tg:{update_id}` (`NX EX 900`), and return `200` in `< 50 ms`. | `L2` (`bun test`) | `BOT-04` |
| **INV-02** | `OrderItemPayload` MUST support `100g`, `200g`, `1kg`, `25kg` with per-SKU exclusions and require `brewing_method_confirmed == true` for non-whole-bean grinds. | `L0`/`L1` (`pytest`) | `BOT-04` |
| **INV-03** | `422` domain rejections MUST reset `cb:failures:hermes` to `0`; `3` infrastructure failures MUST open the breaker for `60s` (`120s` on canary failure). | `L1`/`L2` (`bun test`) | `BOT-04` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `OrderItemPayload`, `OrderDraftPayload`, `ShippingAddressVO` | `uv run pytest hermes/tests/test_slots.py` | `tdd/cli.ts verify --layer L0` |
| `L1` | 3-tier CB state transitions & HTML/callback_data guardrails | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | Pola A `< 50 ms` ingress + Redis `16379` + `tg-mock` `8081` | `bun test` + Docker `rkb_internal` | `tdd/cli.ts verify --layer L2` |
| `L3` | Redis `idemp:tg:*` & `cb:*` keyspace behavior | Isolated Redis (`16379`) | `scripts/test-redis-lua.sh` |
| `L4` | End-to-end intake -> fallback evaluator | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
