---
title: Conversational Intake Draft Specification
feature_slug: conversational-intake
target: rkb-chatbot
tier: subfeature
bounded_context: OrderLifecycle
prd_ref: "PRD.md#us-01"
approved_dossiers:
  - TECH-017
  - TECH-027
  - TECH-028
  - TECH-029
status: living
author: architect
created_date: 2026-12-02
updated_date: 2026-12-02
version: 1.0.2
verified_commit: 9aeb2005026483a548e328ace317778b676b8165
last_updated: 2026-12-05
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
Provide Pola A Telegram webhook fast-acknowledgment (`< 50 ms`), 15-minute `update_id` deduplication, 4-slot multi-item order intake with optional `customer_email`, a 3-tier AI circuit breaker, pre-production `$env.*` parameterization, and `ADMIN_CHAT_ID` `/settle` command routing so RKB Roastery customers never experience dropped messages or duplicate turns across dev and pre-prod.

### Problem Statement
- **Trigger**: Telegram delivers webhook updates expecting fast HTTP `200 OK` acknowledgment, while pre-production deployment requires live Telegram Bot API endpoints, secret tokens, and an operator `/settle` fallback.
- **Current Behavior**: `WF-01` and `WF-02` hardcode `http://tg-mock:8081/botRKB_TELEGRAM_BOT_TOKEN/...`, literal `'RKB_TELEGRAM_WEBHOOK_SECRET'`, `'WF02_INTAKE_WORKFLOW_ID'`, and fixed `'rkb-redis'`, blocking pre-production execution and lacking an `ADMIN_CHAT_ID` `/settle` route.
- **Impact**: Pre-production Telegram webhooks fail validation and outbound replies fail to reach live Telegram Bot APIs, while operators lack a manual settlement command when the Android POS is offline.

### Proposed Solution
Parameterize `WF-01` (`$env.RKB_TELEGRAM_WEBHOOK_SECRET`, `$env.REDIS_HOST || 'rkb-redis'`, `$env.WF02_INTAKE_WORKFLOW_ID`) and `WF-02` (`$env.TELEGRAM_API_BASE || 'http://tg-mock:8081'`, `$env.RKB_TELEGRAM_BOT_TOKEN`, `$env.REDIS_HOST || 'rkb-redis'`, `$env.HERMES_BASE_URL || 'http://hermes:8642'`) with dev defaults, add token redaction in `wf02-log-err`, and add an `ADMIN_CHAT_ID` `/settle <order_id>` branch in `WF-02` (`<= 25` nodes total) that invokes `WF-04`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Pola A Fast-ACK, 15-Minute Deduplication & `$env.*` Secret Verification
- **Actor**: `Telegram Webhook Ingress (WF-01)`
- **Why this priority**: Telegram retries unacknowledged webhooks, and hardcoded dev secrets block pre-production ingress validation.
- **Independent Test**: Send duplicate and unique `POST /webhook/tg` payloads with valid and invalid `$env.RKB_TELEGRAM_WEBHOOK_SECRET` tokens to `WF-01` against Redis (`16379`) and `tg-mock` (`8081`).
- **Acceptance Scenarios**:
  1. **Given** a valid Telegram `update_id` not yet in Redis, **When** `POST /webhook/tg` arrives with `X-Telegram-Bot-Api-Secret-Token` matching `$env.RKB_TELEGRAM_WEBHOOK_SECRET`, **Then** `WF-01` sets `idemp:tg:{update_id}` (`EX 900`) on `$env.REDIS_HOST || 'rkb-redis'` and returns `HTTP 200` in `< 50 ms` before dispatching `$env.WF02_INTAKE_WORKFLOW_ID`.
  2. **Given** a duplicate `update_id` already present in Redis, **When** Telegram retries `POST /webhook/tg`, **Then** ingress returns `HTTP 200` immediately and drops the duplicate without invoking `WF-02`.
  3. **Given** an invalid or missing `X-Telegram-Bot-Api-Secret-Token`, **When** `POST /webhook/tg` arrives, **Then** ingress rejects with `HTTP 401` and creates no Redis key or session state.

### Story 2 (P2): 4-Slot Multi-Item Order Intake, Grinding Gate & `ADMIN_CHAT_ID` `/settle` Routing
- **Actor**: `Customer / Admin Operator / Hermes Co-Processor`
- **Why this priority**: Downstream inventory reservation requires validated 4-slot drafts, and pre-production operations require an `ADMIN_CHAT_ID`-restricted `/settle <order_id>` fallback in `WF-02`.
- **Independent Test**: Exercise Hermes `/v1/chat/completions` (`hermes/tests/test_slots.py`) and `WF-02` `/settle` routing in `bun test` with admin and non-admin `chat_id` payloads.
- **Acceptance Scenarios**:
  1. **Given** a customer orders multiple Argopuro items with valid packaging tiers (`100g`, `200g`, `1kg`, `25kg`), `brewing_method_confirmed: true` for non-whole-bean grinds, valid `ShippingAddressVO`, and optional `customer_email`, **When** Hermes validates `OrderDraftPayload`, **Then** it returns a validated draft envelope in Tier 1 `DRAFT` state.
  2. **Given** an operator in `$env.RKB_ADMIN_CHAT_ID` sends `/settle ORD-100`, **When** `WF-02` routes the command, **Then** it resolves the active order nominal in Redis, invokes `WF-04` (`admin-ORD-100`, `admin.manual`), and replies via `$env.TELEGRAM_API_BASE`.
  3. **Given** a non-admin `chat_id` sends `/settle ORD-100`, **When** `WF-02` evaluates the route, **Then** it denies or ignores the command without invoking `WF-04`.

### Story 3 (P3): Three-Tier Circuit Breaker, Graceful Degradation & Token Redaction
- **Actor**: `n8n Orchestrator (WF-02) / Customer`
- **Why this priority**: Keeps order intake operational during Hermes/Gemini outages and prevents `RKB_TELEGRAM_BOT_TOKEN` leakage in `wf02-log-err`.
- **Independent Test**: Simulate Hermes timeouts, `500` errors, `422` domain rejections, and `sendMessage` errors in `bun test` against `cb:failures:hermes` and `tg-mock` (`8081`).
- **Acceptance Scenarios**:
  1. **Given** `cb:failures:hermes` reaches `3` consecutive infrastructure failures (`5xx`, `429`, timeout `> 4,000 ms`, or malformed JSON), **When** the next turn arrives, **Then** the breaker transitions to `OPEN` for `60s` and routes directly to Tier 2 Gemini Flash (`temperature: 0.0`).
  2. **Given** Hermes returns `422 ORIGIN_REJECTED` or `VALIDATION_FAILED`, **When** `WF-02` processes the response, **Then** `cb:failures:hermes` resets to `0`.
  3. **Given** an outbound Telegram HTTP error occurs, **When** `wf02-log-err` formats the error payload, **Then** any `bot<TOKEN>` URL segment is stripped before logging.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: Duplicate `update_id` within `900s` is absorbed by `SET idemp:tg:{update_id} 1 NX EX 900` with `HTTP 200`; stale `callback_query` 400 responses are treated as idempotent no-ops.
- **Dependency Unavailability**: If Redis is unreachable at ingress, fail closed (`HTTP 503`); if `cb:probe:hermes` fails during `HALF_OPEN`, cooldown extends to `120s`.
- **Malformed or Oversized Payload**: Missing `$json.body.update_id` or Pydantic `extra="forbid"` violations return `400` / `VALIDATION_FAILED` with zero `Pesanan_B2B` mutation.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Pola A Fast-ACK & 15-Minute Deduplication
When a verified Telegram webhook delivers an `update_id`, `WF-01` SHALL verify `$env.RKB_TELEGRAM_WEBHOOK_SECRET`, execute `SET idemp:tg:{update_id} 1 NX EX 900` on `$env.REDIS_HOST || 'rkb-redis'`, persist `errctx:exec:{execution_id}`, and return `HTTP 200` in `< 50 ms` before dispatching `$env.WF02_INTAKE_WORKFLOW_ID`.

#### Scenario: Pola A Fast-ACK acquires 15-minute idempotency lease
```gherkin
Background:
  Given the n8n ingress workflow is initialized with Redis noeviction enabled
  And RKB_TELEGRAM_WEBHOOK_SECRET and WF02_INTAKE_WORKFLOW_ID are configured

Scenario: Pola A Fast-ACK acquires 15-minute idempotency lease
  Given a Telegram update with update_id 9001001 not present in Redis
  When POST /webhook/tg receives the update with a valid secret token
  Then Redis key "idemp:tg:9001001" is created with TTL 900 seconds
  And the HTTP response status is 200 within 50 ms
  And WF-02 is dispatched asynchronously via WF02_INTAKE_WORKFLOW_ID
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
If Hermes fails `3` consecutive infrastructure checks (`5xx`, `429`, timeout `> 4,000 ms`, or invalid JSON), then `WF-02` SHALL trip `cb:failures:hermes` to `OPEN` for `60s`, route turns to Tier 2 Gemini Flash, and fall back to Tier 3 deterministic `InlineKeyboardMarkup` if Tier 2 fails.

#### Scenario: Circuit breaker trips to Tier 2 after three Hermes failures
```gherkin
Scenario: Circuit breaker trips to Tier 2 after three Hermes failures
  Given cb:failures:hermes is at 2 consecutive infrastructure failures
  When Hermes times out after 4000 ms on the next turn
  Then cb:failures:hermes reaches 3 and opens the breaker for 60 seconds
  And the turn routes to Tier 2 Gemini Flash with a 4000 ms deadline
```

### Requirement: [REQ-004] `WF-01` & `WF-02` `$env.*` Parameterization & Token Redaction
`WF-01` and `WF-02` SHALL parameterize `TELEGRAM_API_BASE`, `RKB_TELEGRAM_BOT_TOKEN`, `RKB_TELEGRAM_WEBHOOK_SECRET`, `WF02_INTAKE_WORKFLOW_ID`, `HERMES_BASE_URL`, and `REDIS_HOST || 'rkb-redis'` via `$env.*` with zero literal secrets in git, and `wf02-log-err` SHALL strip `bot<TOKEN>` segments from logged URLs.

#### Scenario: Outbound error logger redacts Telegram bot token
```gherkin
Scenario: Outbound error logger redacts Telegram bot token
  Given WF-02 is configured with $env.TELEGRAM_API_BASE and $env.RKB_TELEGRAM_BOT_TOKEN
  When an outbound Telegram API request fails and enters wf02-log-err
  Then the logged error payload strips the bot token segment
  And zero plaintext secrets appear in workflow JSON or error logs
```

### Requirement: [REQ-005] `ADMIN_CHAT_ID` `/settle` Command Routing in `WF-02`
When an inbound message matches `/settle <order_id>` and `chat_id === $env.RKB_ADMIN_CHAT_ID`, `WF-02` SHALL resolve the order nominal from Redis, invoke `WF-04` with `settlement_ref_id: "admin-{order_id}"` and `sender_domain: "admin.manual"`, and stay within `<= 25` nodes.

#### Scenario: Non-admin user is denied manual settle routing
```gherkin
Scenario: Non-admin user is denied manual settle routing
  Given $env.RKB_ADMIN_CHAT_ID is "100200300"
  When a user from chat_id "999888777" sends "/settle ORD-100"
  Then WF-02 does not invoke WF-04 settlement matching
  And the workflow remains within 25 nodes
```

### Requirement: [REQ-027-03] Structured `order_draft` & 3-Step Pre-Checkout Customer Data Gate
While `session:${chatId}` lacks valid `customer_name`, `customer_email`, or `shipping_address`, `WF-02` SHALL pause `order_draft`, `order:<SKU>:<tier>`, or `/order` checkouts and run the 3-step customer-data gate before entering `awaiting_confirm` or invoking `WF-07`.

#### Scenario: Incomplete customer profile pauses checkout for form collection
```gherkin
Scenario: Incomplete customer profile pauses checkout for form collection
  Given session:1001 has no customer_email or shipping_address
  When Hermes returns confirmed order_draft for "RKB-ARG-CIKAS" tier "200g"
  Then intake stores the pending SKU and tier in session:1001
  And prompts the user for the missing customer details without calling WF-07
```

### Requirement: [REQ-027-04] Zero-Token Deterministic Routing
When a user sends `/menu`, `menu`, `detail:<SKU>`, `brew:<SKU>`, `/batal`, or `cancel:<order_id>`, `WF-02` SHALL respond deterministically with zero Hermes LLM calls and require explicit confirmation before cancelling a `PENDING_PAYMENT` order.

#### Scenario: /batal prompts confirmation before cancelling active order
```gherkin
Scenario: /batal prompts confirmation before cancelling active order
  Given session:1001 has active order "RKB-101" with status "PENDING_PAYMENT"
  When the user sends "/batal"
  Then intake replies deterministically with the order summary and buttons "cancel:RKB-101" and "lanjut_bayar"
  And WF-06 cancellation is not invoked until "cancel:RKB-101" is clicked
```

### Requirement: [REQ-029-01] Mandatory 3-Button `awaiting_confirm` Summary Gate
Whenever a user initiates checkout (`order:<SKU>:<tier>`, `/order <SKU> <tier>`, or confirmed `order_draft`), `WF-02` SHALL present an `awaiting_confirm` summary (product name, tier, tier price, `customer_name`, `customer_email`, `shipping_address`) with 3 inline buttons (`checkout:confirm`, `checkout:edit` -> 3-step form preserving item, `checkout:cancel` -> clear pending checkout keeping profile in `session:${chatId}`) for BOTH new and returning users before `WF-07`.

#### Scenario: Returning user sees confirmation summary before WF-07 checkout
```gherkin
Scenario: Returning user sees confirmation summary before WF-07 checkout
  Given session:1001 already has valid customer_name, customer_email, and shipping_address
  When the user clicks callback_data "order:RKB-ARG-CIKAS:100g"
  Then WF-02 stores pending_checkout_sku "RKB-ARG-CIKAS", pending_checkout_tier "100g", and checkout_step "awaiting_confirm"
  And renders the order and shipping summary with buttons "checkout:confirm", "checkout:edit", and "checkout:cancel"
  And WF-07 is not invoked until the user clicks "checkout:confirm" or replies with confirmation text
```

### Requirement: [REQ-029-02] Task-Runner-Safe `this.helpers.httpRequest` Transport for `WF-02` -> `WF-06` Cancel
Within `WF-02` Code nodes executing inside n8n's `node:vm` task runner (where `fetch` and `AbortSignal` are absent), all outbound HTTP calls (`cancel:<order_id>` -> `WF-06` `POST /webhook/cancel-order` and `Log Delivery Error` fallback) SHALL use `this.helpers.httpRequest` instead of `fetch()` / `AbortSignal.timeout()`.

#### Scenario: cancel:<order_id> dispatches to WF-06 without global fetch
```gherkin
Scenario: cancel:<order_id> dispatches to WF-06 without global fetch
  Given session:1001 owns active PENDING_PAYMENT order "ORD-694341793"
  And global fetch and AbortSignal are undefined in the Code node VM
  When the user clicks callback_data "cancel:ORD-694341793"
  Then Route Deterministic Command calls POST /webhook/cancel-order via this.helpers.httpRequest with x-internal-secret
  And returns deterministic_route "cancel_dispatched"
```

### Requirement: [REQ-028-01] Compact Hermes FTS5 UI Templates (`rkb_ux`) & Session Epoch Rotation
Hermes SHALL retrieve compact Telegram HTML and `rkb_ux` templates from the FTS5 wiki index rather than inflating system prompts, and `WF-02` SHALL increment `session_epoch:<chatId>` on `/reset_preferensi` / `reset:profile` alongside bounded `state.db` compaction.

#### Scenario: FTS5 wiki index supplies rkb_ux templates without prompt bloat
```gherkin
Scenario: FTS5 wiki index supplies rkb_ux templates without prompt bloat
  Given the Telegram UI template knowledge document is indexed in Hermes FTS5 wiki
  When rkb_search_wiki queries for "rkb_ux" templates
  Then reusable HTML and rkb_ux patterns are returned without expanding the per-turn system prompt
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
- **Tier Separation**: Tier 1 (`INIT`, `FAQ_CONSULT`, `DRAFT`) lives only in Hermes `SessionDB` and Redis `session:{telegram_chat_id}`; Hermes holds zero privilege to set Tier 2 states.
- **Callback Size Guard**: Every Telegram `callback_data` string MUST satisfy `Buffer.byteLength(data, "utf8") <= 64`.
- **HTML Escaping**: Outbound Telegram messages MUST use `parse_mode: "HTML"` with `&`, `<`, `>` escaped in order.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Pola A webhook Fast-ACK latency (`p99`) | `< 50 ms` | `bun test` ingress timing benchmark |
| `SC-002` | Duplicate `update_id` suppression | `100%` within `900s` window | `bun test` against Redis `16379` |
| `SC-003` | 4-slot + grinding gate + packaging validation | `100%` invalid inputs rejected | `uv run pytest` (`hermes/tests/test_slots.py`) |
| `SC-004` | `$env.*` parity, `ADMIN_CHAT_ID` auth & node budget | `<= 25` nodes/workflow, `0` leaked tokens | `mise run validate:workflows:deep` + `bun test` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-017-intake-preprod-wiring.md` — `WF-01`/`WF-02` `$env.*` parameterization, `wf02-log-err` token redaction, and `ADMIN_CHAT_ID` `/settle` branch (`[One-Way Door]`, `accepted`).
  - `dossiers/TECH-027-live-qa-fixes.md` — Structured `order_draft`, 3-step customer-data gate, and zero-token deterministic routing (`/menu`, `detail:`, `brew:`, `/batal`).
  - `dossiers/TECH-028-live-qa-round2-fixes.md` — Bounded Hermes `state.db` compaction, `session_epoch:<chatId>` rotation, and `rkb_ux` FTS5 templates.
  - `dossiers/TECH-029-live-qa-r3-checkout-cancel.md` — `this.helpers.httpRequest` transport in `WF-02` Code nodes (`UF6-01`) and mandatory 3-button `awaiting_confirm` gate (`UF4-02`).
- **Bounded Surfaces Modified**:
  - `workflows/**` (`wf01-ingress.json`, `wf02-intake.json`, and `workflows/tests/**` Bun contract tests).
- **Cross-Boundary Interactions**:
  - Telegram -> `WF-01`: HTTPS webhook with `X-Telegram-Bot-Api-Secret-Token` (`$env.RKB_TELEGRAM_WEBHOOK_SECRET`).
  - `WF-01` -> `WF-02`: Async `executeWorkflow` (`$env.WF02_INTAKE_WORKFLOW_ID`).
  - `WF-02` -> Hermes / Telegram / `WF-04`: `$env.HERMES_BASE_URL`, `$env.TELEGRAM_API_BASE` + `$env.RKB_TELEGRAM_BOT_TOKEN`, and `ADMIN_CHAT_ID` `/settle` -> `WF-04`.
- **Public-Seam Testing Decisions**:
  - Test HTTP webhook ingress, Redis idempotency/CB state, `ADMIN_CHAT_ID` `/settle` authorization, token redaction, and `tg-mock` (`127.0.0.1:8081`) payloads via `bun test`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Redis 7.2 runs with `maxmemory-policy noeviction` and `appendonly yes` inside `rkb_internal` (`172.28.10.0/24`).
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` and `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` are set in pre-production n8n.

### Open Clarifications (Strictly <= 3 Markers)
None; all domain contracts for `conversational-intake` pre-prod wiring are resolved in `TECH-017`.

### Out of Scope
- Modifying `hermes/src/api/app.py` or `workers/` Wrangler configs.
- Changing Redis Lua CAS scripts (`scripts/lua/**`) or `WF-06` expiry TTL.

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Use `$env.*` with dev defaults and `active: false` in git. | Hardcode `tg-mock:8081` or literal secret strings. |
| Strip `bot<TOKEN>` in `wf02-log-err` and keep `WF-01` at 15 nodes. | Log raw Telegram URLs or run `/settle` synchronously in `WF-01`. |
| Gate `/settle` strictly on `$env.RKB_ADMIN_CHAT_ID`. | Allow arbitrary chat IDs to invoke `WF-04`. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`, and `approved_dossiers: ["TECH-017"]`.
- [x] `Capability Purpose` is `>= 50` characters without raw file paths.
- [x] User scenarios ordered `P1` -> `P2` -> `P3` with Edge Cases.
- [x] Every requirement uses EARS + RFC 2119 (`<= 500` chars) and matches `#### Scenario:` verbatim.
- [x] `[NEEDS CLARIFICATION: ...]` count is `0`.

---

## Pre-Production Integration Addendum (`TECH-012`)

- **Telegram Bot UX:** `@stagingrkbchatbot` registers `/start`, `/menu`, `/order`, `/status`, `/batal`, `/settle` via `setMyCommands` and a bot description.
- **`WF-02` Deterministic Routing:** Handles `/start` (welcome + menu inline keyboard), `/status` (active Redis order lookup), and checkout triggers (`order:<sku>:<gram>` / `/order`) delegating to `WF-07` while keeping `WF-02` `<= 25` nodes.
- **Hermes Health & Egress:** `hermes/src/api/app.py` exposes `GET /health` and `GET /ready`; `docker-compose.preprod.yml` persists `- rkb_preprod_egress` on `hermes` (`9router` built-in tunnel URLs remain an optional alternative egress).


## Staging Remediation Addendum (`TECH-021`, `TECH-022`)

- **Telegram Bot Gateway (`bot/` — `grammY` + Bun):** Owns `/webhook/tg` on `rkb_internal` + `rkb_preprod_egress` (port `3000`), enforces SHA-256 `timingSafeEqual` on `X-Telegram-Bot-Api-Secret-Token`, fast `200 OK` ACK, `idemp:tg:{update_id}`, `allowed_updates: ["message", "callback_query"]`, `BotCommandScopeChat` for `/settle`, `@grammyjs/auto-retry`, and routes `/start`, `/menu` & `menu`, `/order` & `order:*` & `reorder:*` (-> `WF-07`), `/status`, `/batal` & `cancel:*` (-> `WF-06`), `/settle` (-> `WF-04`), and free-text chat (-> `Hermes`, timeout `>= 5500 ms`). `WF-01` & `WF-02` are deactivated in `rkb-n8n-preprod` (`active: false`); repo `workflows/` syncs `__rl` `workflowId` and `authentication: "serviceAccount"`.
- **Hermes & Tunnel Hardening (`TECH-022`):** `redis.ping()` moves to FastAPI `lifespan`; `TerroirGate` and `validate_order_draft()` run in `POST /v1/chat/completions` with Telegram-safe output directive; `cloudflared` restricts public ingress to `/webhook/tg` (`bot:3000`), `/webhook/settlement-matching`, and `/webhook/refresh_catalog` (`n8n:5678`); `GENERIC_TIMEZONE=Asia/Jakarta` is set on `n8n`.
