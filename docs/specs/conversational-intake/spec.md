---
title: Conversational Intake Draft Specification
feature_slug: conversational-intake
target: rkb-chatbot
tier: subfeature
bounded_context: OrderLifecycle
prd_ref: "PRD.md#us-01"
approved_dossiers: []
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-11-30
version: 1.0.0
verified_commit: 7de098303a41a107a909536cc8cef85851c06f50
last_updated: 2026-12-01
---
# Living Spec: Conversational Intake

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/conversational-intake/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/conversational-intake/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature conversational-intake --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
This feature provides Pola A Telegram webhook fast-acknowledgment (`< 50 ms`), 15-minute `update_id` deduplication, 4-slot multi-item order intake with optional `customer_email`, and a 3-tier AI circuit breaker so RKB Roastery customers never experience dropped messages or duplicate turns during LLM outages.

### Problem Statement
- **Trigger**: Telegram delivers webhook updates expecting fast HTTP `200 OK` acknowledgment; synchronous LLM turns take `1,500-4,000 ms`, causing Telegram retries, duplicate order drafts, and stalled checkout when Hermes or Gemini fails.
- **Current Behavior**: No `workflows/` or `hermes/` conversational intake boundary exists yet in the repository.
- **Impact**: B2B and retail customers face silent timeouts, duplicate replies, or unvalidated grind-size and packaging combinations reaching inventory reservation.

### Proposed Solution
n8n Webhook ingress verifies `X-Telegram-Bot-Api-Secret-Token`, acquires `idemp:tg:{update_id}` (`SET NX EX 900`), stores error context (`errctx:exec:{execution_id}`), and returns `200 OK` in `< 50 ms` before dispatching asynchronously to a 3-tier AI pipeline (Hermes `http://hermes:8642` primary, Gemini Flash warm failover, deterministic InlineKeyboard cold fallback) that enforces the 4-slot tuple, `brewing_method_confirmed` grinding gate, multi-item `OrderItemPayload`, and optional `customer_email`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Pola A Fast-ACK & 15-Minute Deduplication
- **Actor**: `Telegram Webhook Ingress (n8n)`
- **Why this priority**: Telegram retries unacknowledged webhooks, causing duplicate order turns and cascading timeouts.
- **Independent Test**: Send duplicate and unique `POST /webhook/tg` payloads with valid and invalid secret tokens to the n8n ingress seam against Redis (`16379`) and `tg-mock` (`8081`).
- **Acceptance Scenarios**:
  1. **Given** a valid Telegram `update_id` not yet in Redis, **When** `POST /webhook/tg` arrives with a valid `X-Telegram-Bot-Api-Secret-Token`, **Then** ingress sets `idemp:tg:{update_id}` with `EX 900` and returns `HTTP 200` in `< 50 ms` before invoking downstream AI processing.
  2. **Given** a duplicate `update_id` already present in Redis, **When** Telegram retries `POST /webhook/tg`, **Then** ingress returns `HTTP 200` immediately and drops the duplicate without invoking Hermes.
  3. **Given** an invalid or missing `X-Telegram-Bot-Api-Secret-Token`, **When** `POST /webhook/tg` arrives, **Then** ingress rejects with `HTTP 401` and creates no Redis key or session state.

### Story 2 (P2): 4-Slot Multi-Item Order Intake & Grinding Gate
- **Actor**: `Customer / Hermes Co-Processor`
- **Why this priority**: Downstream inventory reservation requires validated SKUs, packaging tiers (`100g`, `200g`, `1kg`, `25kg`), confirmed grind method, shipping address, and optional `customer_email`.
- **Independent Test**: Exercise Hermes `/v1/chat/completions` boundary with `pytest` (`hermes/tests/test_slots.py`) using complete, incomplete, unconfirmed-grind, and invalid-packaging payloads.
- **Acceptance Scenarios**:
  1. **Given** a customer orders multiple Argopuro items with valid packaging tiers (`100g`, `200g`, `1kg`, `25kg`), `brewing_method_confirmed: true` for non-whole-bean grinds, valid `ShippingAddressVO`, and optional `customer_email`, **When** Hermes validates `OrderDraftPayload`, **Then** it returns a validated draft envelope in Tier 1 `DRAFT` state.
  2. **Given** an item with `grind_size != "Biji Utuh"` and `brewing_method_confirmed: false`, **When** Hermes validates `OrderItemPayload`, **Then** it returns `VALIDATION_FAILED` with `action_required: "EMIT_INLINE_KEYBOARD"` without calling inventory reservation.
  3. **Given** an invalid packaging tier for a SKU (such as `25kg` on `RKB-BLD-RENGG`), **When** Hermes validates `OrderItemPayload`, **Then** it rejects the item with a structured validation error and keeps the session in `DRAFT`.

### Story 3 (P3): Three-Tier Circuit Breaker & Graceful Degradation
- **Actor**: `n8n Orchestrator / Customer`
- **Why this priority**: Keeps order intake operational even if Hermes (`:8642`) or Gemini Flash experiences `429`, `5xx`, or `> 4,000 ms` latency.
- **Independent Test**: Simulate Hermes timeouts, `500` errors, and `422` domain rejections in `bun test` (`workflows/tests/`) against `cb:failures:hermes` and `tg-mock` (`8081`).
- **Acceptance Scenarios**:
  1. **Given** `cb:failures:hermes` reaches `3` consecutive infrastructure failures (`5xx`, `429`, timeout `> 4,000 ms`, or malformed JSON), **When** the next turn arrives, **Then** the breaker transitions to `OPEN` for `60s` and routes directly to Tier 2 Gemini Flash (`temperature: 0.0`).
  2. **Given** Hermes returns `422 ORIGIN_REJECTED` or `VALIDATION_FAILED`, **When** n8n processes the response, **Then** `cb:failures:hermes` resets to `0` because domain rejections prove Hermes is healthy.
  3. **Given** both Tier 1 Hermes and Tier 2 Gemini Flash fail, **When** fallback executes, **Then** n8n dispatches a deterministic Telegram `InlineKeyboardMarkup` (`parse_mode: "HTML"`) within `<= 64` UTF-8 bytes per `callback_data`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**:
  - Duplicate `update_id` within `900s` is absorbed by `SET idemp:tg:{update_id} 1 NX EX 900` with `HTTP 200`.
  - Stale `callback_query` updates receive `answerCallbackQuery` within `< 3,000 ms`; `"query is too old"` 400 responses are treated as idempotent no-ops.
- **Dependency Unavailability**:
  - If Redis is unreachable at ingress, fail closed (`HTTP 503`) to prevent un-deduplicated turn dispatch.
  - If `cb:probe:hermes` (`SET ... 1 NX PX 5000`) fails during `HALF_OPEN` canary, cooldown extends to `120s`.
- **Malformed or Oversized Payload**:
  - Payloads missing `$json.body.update_id` or failing Pydantic `ConfigDict(extra="forbid")` return `400` / `VALIDATION_FAILED` with zero Tier 2 `Pesanan_B2B` mutation.
- **Concurrency & Race Conditions**:
  - Concurrent `HALF_OPEN` turns contend on `cb:probe:hermes` (`NX PX 5000`) so at most one canary probes Hermes while concurrent turns route to Tier 2.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Pola A Fast-ACK & 15-Minute Deduplication
When a verified Telegram webhook delivers an `update_id`, the n8n ingress workflow SHALL execute `SET idemp:tg:{update_id} 1 NX EX 900`, persist `errctx:exec:{execution_id}`, and return `HTTP 200` in `< 50 ms` before asynchronous sub-workflow dispatch.

#### Scenario: Pola A Fast-ACK acquires 15-minute idempotency lease
```gherkin
Background:
  Given the n8n ingress workflow is initialized with Redis noeviction enabled
  And the Telegram webhook secret token is configured

Scenario: Pola A Fast-ACK acquires 15-minute idempotency lease
  Given a Telegram update with update_id 9001001 not present in Redis
  When POST /webhook/tg receives the update with a valid secret token
  Then Redis key "idemp:tg:9001001" is created with TTL 900 seconds
  And the HTTP response status is 200 within 50 ms
  And downstream processing runs asynchronously
```

### Requirement: [REQ-002] 4-Slot Multi-Item Validation & Grinding Gate
While in Tier 1 `DRAFT` state, Hermes SHALL validate `OrderDraftPayload` (`items` non-empty, packaging in `100g`/`200g`/`1kg`/`25kg`, `brewing_method_confirmed == true` for non-whole-bean grinds, valid `ShippingAddressVO`, optional `customer_email`) before emitting a checkout-ready draft.

#### Scenario: Non-whole-bean grind requires confirmed brewing method
```gherkin
Scenario: Non-whole-bean grind requires confirmed brewing method
  Given a customer selects SKU "RKB-ARG-CIKAS" with packaging "200g" and grind_size "Giling Halus"
  And brewing_method_confirmed is false
  When Hermes validates the OrderItemPayload
  Then Hermes returns status "VALIDATION_FAILED" with action_required "EMIT_INLINE_KEYBOARD"
  And no inventory reservation is triggered
```

### Requirement: [REQ-003] Three-Tier Circuit Breaker Failover
If Hermes fails `3` consecutive infrastructure checks (`5xx`, `429`, timeout `> 4,000 ms`, or invalid JSON), then n8n SHALL trip `cb:failures:hermes` to `OPEN` for `60s`, route turns to Tier 2 Gemini Flash, and fall back to Tier 3 deterministic `InlineKeyboardMarkup` if Tier 2 fails.

#### Scenario: Circuit breaker trips to Tier 2 after three Hermes failures
```gherkin
Scenario: Circuit breaker trips to Tier 2 after three Hermes failures
  Given cb:failures:hermes is at 2 consecutive infrastructure failures
  When Hermes times out after 4000 ms on the next turn
  Then cb:failures:hermes reaches 3 and opens the breaker for 60 seconds
  And the turn routes to Tier 2 Gemini Flash with a 4000 ms deadline
```

## MODIFIED Requirements
None.

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `IdempotencyLease` | `idemp:tg:{update_id}` | `unclaimed -> leased (EX 900) -> expired` | Duplicate `update_id` within `900s` MUST NOT trigger a second turn |
| `Tier1Session` | `session:{telegram_chat_id}` | `INIT -> FAQ_CONSULT -> DRAFT` | Ephemeral in `SessionDB` + Redis Hash (`EX 86400`); never mutates Tier 2 `Pesanan_B2B` |
| `OrderDraftPayload` | `chat_id` + `items[]` | `incomplete -> validated` | `items.length >= 1`; `brewing_method_confirmed == true` if `grind_size != "Biji Utuh"` |
| `CircuitBreaker` | `cb:failures:hermes` | `CLOSED -> OPEN (60s/120s) -> HALF_OPEN` | `422` domain rejections reset failures to `0`; single-flight `cb:probe:hermes` (`PX 5000`) |

### State Transition Guardrails
- **Tier Separation**: Tier 1 (`INIT`, `FAQ_CONSULT`, `DRAFT`) lives only in Hermes `SessionDB` and Redis `session:{telegram_chat_id}`; Hermes holds zero privilege to set Tier 2 states (`PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`).
- **Callback Size Guard**: Every Telegram `callback_data` string MUST satisfy `Buffer.byteLength(data, "utf8") <= 64`.
- **HTML Escaping**: Outbound Telegram messages MUST use `parse_mode: "HTML"` with `&`, `<`, `>` escaped in order.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Pola A webhook Fast-ACK latency (`p99`) | `< 50 ms` | `bun test` ingress timing benchmark |
| `SC-002` | Duplicate `update_id` suppression | `100%` within `900s` window | `bun test` against Redis `16379` |
| `SC-003` | 4-slot + grinding gate + packaging validation | `100%` invalid inputs rejected | `uv run pytest` (`hermes/tests/test_slots.py`) |
| `SC-004` | 3-tier circuit breaker failover & recovery | `0` unhandled exceptions on Tier 1/2 outage | `bun test` with mocked Hermes/Gemini failures |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-004-conversational-intake.md` — Pola A `< 50 ms` ingress, 3-tier circuit breaker, `OrderDraftPayload` + `OrderItemPayload` Pydantic v2 contract, and Tier 1 session persistence.
- **Bounded Surfaces Modified**:
  - `workflows/**` (n8n `WF-01` ingress, `WF-02` orchestrator, `WF-06` error handler, and `workflows/tests/**` Bun contract tests)
  - `hermes/**` (FastAPI `/v1/chat/completions`, Pydantic v2 `OrderItemPayload` / `OrderDraftPayload` / `ShippingAddressVO`, SQLite `SessionDB`)
- **Cross-Boundary Interactions**:
  - Telegram -> n8n (`TZ_PUBLIC` -> `TZ_EDGE`): HTTPS webhook with `X-Telegram-Bot-Api-Secret-Token` and `responseMode: "responseNode"`.
  - n8n -> Redis (`TZ_EDGE` -> `TZ_INTERNAL`): `SET idemp:tg:{update_id} 1 NX EX 900`, `SET errctx:exec:{execution_id}`, and `cb:*` breaker keys.
  - n8n -> Hermes (`TZ_INTERNAL`): `POST http://hermes:8642/v1/chat/completions` (`4,000 ms` deadline, `maxTries: 1`).
- **Public-Seam Testing Decisions**:
  - Test HTTP webhook ingress, Redis idempotency/CB state, and `tg-mock` (`127.0.0.1:8081`) payloads via `bun test`.
  - Test `OrderItemPayload`, `OrderDraftPayload`, and `ShippingAddressVO` invariants via `pytest` in `hermes/tests/test_slots.py`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Redis 7.2 runs with `maxmemory-policy noeviction` and `appendonly yes` inside `rkb_internal` (`172.28.10.0/24`).
- Telegram `update_id` values are monotonically increasing positive integers per bot.

### Open Clarifications (Strictly <= 3 Markers)
None; all domain contracts for `conversational-intake` are resolved in `dossiers/TECH-004-conversational-intake.md` pending `[One-Way Door]` human approval.

### Out of Scope
- Atomic inventory reservation and `stock:{sku}` Lua CAS (`inventory-reservation`, `TECH-005`).
- 60-second expiry cron and manual cancel rollback (`expiry-rollback`, `TECH-006`).
- Dynamic QRIS generation and PDF invoice compilation (`PaymentProcessing` / `DocumentFulfillment`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Use `responseMode: "responseNode"` paired with `Respond to Webhook` (`200`). | Use `lastNode` or synchronous Hermes calls on the webhook HTTP thread. |
| Include `"25kg"` in `packaging_grams` and enforce per-SKU exclusions. | Omit `"25kg"` or allow `25kg` on `RKB-BLD-RENGG` / `RKB-DRP-ASSORT`. |
| Reset `cb:failures:hermes` on `422 ORIGIN_REJECTED` / `VALIDATION_FAILED`. | Count valid domain rejections as infrastructure failures. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters and describes observable behavior without raw file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Every requirement uses EARS + RFC 2119 (`SHALL`/`MUST`), is `<= 500` characters, and has >= 1 Gherkin scenario.
- [x] Every `#### Scenario: <Name>` matches its nested `Scenario: <Name>` verbatim.
- [x] `Key Entities & State Invariants` and `Success Criteria (SC-NNN)` are populated with measurable thresholds.
- [x] `[NEEDS CLARIFICATION: ...]` count is `0`.
