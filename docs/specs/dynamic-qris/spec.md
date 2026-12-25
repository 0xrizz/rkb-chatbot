---
title: Dynamic QRIS Generation Specification
feature_slug: dynamic-qris
target: rkb-chatbot
tier: subfeature
bounded_context: settlement-reconciliation
prd_ref: "PRD.md#us-02-settlement-reconciliation"
approved_dossiers:
  - TECH-008-dynamic-qris.md
  - TECH-014-qris-env-preprod.md
  - TECH-016-wf07-qris-sendphoto.md
  - TECH-024-wf07-webhook-tier-pricing.md
  - TECH-034-remove-dangling-root-wrangler.md
status: living
author: architect
created_date: 2026-11-30
version: 1.0.4
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-25
---
# Living Spec: Dynamic QRIS Generation

---

## 1. Purpose & Problem Framing

### Capability Purpose
Transform a static merchant EMVCo QRIS string into an amount-locked dynamic QRIS payload for each B2B checkout order, enforcing exact integer IDR pricing, CRC-16/CCITT-FALSE integrity, an `1800s` expiry window, isolated `env.preprod` Cloudflare Worker deployment with `SETTLEMENT_SECRET` binding, and clean per-worker Wrangler configuration without a dangling root `workers/wrangler.jsonc`.

### Problem Statement
- **Trigger**: A buyer completes checkout requiring a scannable dynamic QRIS locked to `total_tagihan_idr`, and operators need isolated `env.preprod` deployment for `rkb-qris-worker` with unambiguous per-worker Wrangler entrypoints.
- **Current Behavior (Resolved)**: Static QRIS (`Tag 01 = "11"`) allowed arbitrary amounts; `workers/src/qris/wrangler.jsonc` lacked an `env.preprod` block; and root `workers/wrangler.jsonc` referenced a non-existent `src/index.ts` entrypoint.
- **Impact**: Eliminates arbitrary-amount payment ambiguity, isolates `rkb-qris-worker-preprod` with its dedicated `SETTLEMENT_SECRET`, and ensures `wrangler` and edge checks operate solely on `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc`.

### Implemented Solution
Provide the pure V8 `POST /qris/generate` EMVCo TLV mutator (`Tag 01 = "12"`, `Tag 53 === "360"`, integer IDR `Tag 54`, CRC-16/CCITT-FALSE `Tag 63`, `1800s` TTL, SHA-256 `timingSafeEqual` auth) with an isolated `env.preprod` configuration (`rkb-qris-worker-preprod`, `workers_dev: true`, inherited `observability`, out-of-band `SETTLEMENT_SECRET`), and delete the dangling root `workers/wrangler.jsonc` (`TECH-034`).

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Authenticated Dynamic QRIS Mutation & CRC-16 Recomputation
- **Actor**: `n8n Checkout Workflow`
- **Why this priority**: Buyers cannot pay via dynamic QRIS until the Worker emits a valid EMVCo MPM v1.1 payload locked to `total_tagihan_idr`.
- **Independent Test**: Dispatch `POST /qris/generate` to the Worker via Miniflare `mf.dispatchFetch` with a valid static QRIS string, integer `totalTagihanIdr`, and valid secret header, then verify `010212`, `5303360`, `54...`, and Tag `63` CRC-16/CCITT-FALSE.
- **Acceptance Scenarios**:
  1. **Given** a valid static QRIS (`010211`, `5303360`, valid Tag `63`) and `totalTagihanIdr = 150010`, **When** `POST /qris/generate` is called with valid auth, **Then** HTTP `200` returns a dynamic QRIS with `010212`, `5406150010`, valid `6304XXXX`, and `expiresAt = issuedAt + 1800`.
  2. **Given** nested sub-TLVs in tags `26..51` or `62` containing `"01"` or `"54"` substrings, **When** `POST /qris/generate` mutates root tags, **Then** merchant/additional data sub-TLVs are preserved byte-for-byte.

### Story 2 (P2): Fail-Closed Auth & Input Validation
- **Actor**: `Unauthorized Caller / Malformed Request`
- **Why this priority**: Prevents unauthenticated QRIS generation and rejects corrupted static QRIS templates before buyers see an unscannable code.
- **Independent Test**: Call `POST /qris/generate` via Miniflare `mf.dispatchFetch` with wrong secret, bad incoming CRC, non-`360` currency, or non-integer/zero amount and verify `401`/`400` JSON responses.
- **Acceptance Scenarios**:
  1. **Given** a missing or mismatched `X-Settlement-Secret` header, **When** `POST /qris/generate` is called, **Then** HTTP `401` JSON is returned after constant-time SHA-256 `timingSafeEqual` verification.
  2. **Given** a static QRIS with a corrupted Tag `63` CRC or non-`360` Tag `53`, **When** `POST /qris/generate` is called, **Then** HTTP `400` JSON is returned without generating a payload.

### Story 3 (P3): Isolated Pre-Production Deployment, Clean Per-Worker Config & Pure V8 Compliance
- **Actor**: `Operator / Edge Deployer / CI`
- **Why this priority**: Enables isolated `env.preprod` deployment (`rkb-qris-worker-preprod`) with zero plaintext secrets in git, eliminates dangling root Wrangler entrypoint configuration, and enforces `< 10 ms` CPU compliance.
- **Independent Test**: Run `test ! -f workers/wrangler.jsonc`, `wrangler deploy --dry-run --env preprod`, `edge/cli.ts check --json`, and `bun test` Miniflare latency benchmarks.
- **Acceptance Scenarios**:
  1. **Given** `env.preprod` is configured in `workers/src/qris/wrangler.jsonc` and the dangling root `workers/wrangler.jsonc` is removed, **When** `wrangler deploy --dry-run --env preprod` and edge checks execute, **Then** all 3 per-worker configs (`qris`, `pdf`, `email-ingest`) remain valid with zero dangling root config, targeting `rkb-qris-worker-preprod` with `workers_dev: true`, inherited `observability`, and zero plaintext secrets in `vars`.
  2. **Given** a valid request, **When** `/qris/generate` executes, **Then** CPU time is `< 10 ms` and P95 latency is `< 100 ms`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: `/qris/generate` is stateless and deterministic for a given `(staticQris, totalTagihanIdr, issuedAt)`.
- **Malformed or Oversized Payload**: Reject duplicate top-level tags, truncated `TTLLVV` lengths (`offset + 4 + len > payload.length`), or non-integer/negative/zero `totalTagihanIdr` (`^[1-9][0-9]*$`) with HTTP `400`.
- **Secret Leakage in Wrangler Config**: `SETTLEMENT_SECRET` MUST NOT appear in `vars` inside `wrangler.jsonc`; it MUST be bound per environment via `wrangler secret put`.

---

## 3. Requirements & Gherkin Verification

### Requirement: [REQ-001] Constant-Time Secret Authentication
When `POST /qris/generate` receives a request, the QRIS Worker SHALL authenticate `X-Settlement-Secret` using SHA-256 digests and `crypto.subtle.timingSafeEqual` without length short-circuits, returning HTTP `401` on mismatch.

#### Scenario: Missing or invalid secret returns HTTP 401
```gherkin
Background:
  Given the QRIS Worker is running in Miniflare with a configured SETTLEMENT_SECRET

Scenario: Missing or invalid secret returns HTTP 401
  Given an inbound POST /qris/generate request with an invalid X-Settlement-Secret header
  When the Worker handles the request
  Then the response status is 401
  And the response body contains an error code "RKB_UNAUTHORIZED"
```

### Requirement: [REQ-002] EMVCo TLV Parse, Mutation, and CRC-16/CCITT-FALSE
When authenticated `POST /qris/generate` receives a valid static QRIS and positive integer `totalTagihanIdr`, the Worker SHALL verify the incoming Tag `63` CRC, enforce Tag `53 === "360"`, set Tag `01` to `"12"`, set Tag `54` to the integer IDR string, sort root tags ascending, recompute Tag `63` CRC-16/CCITT-FALSE (`0x1021`/`0xFFFF`), and return `ttlSeconds: 1800`.

#### Scenario: Static QRIS mutated to dynamic QRIS with valid CRC-16
```gherkin
Scenario: Static QRIS mutated to dynamic QRIS with valid CRC-16
  Given a valid static EMVCo QRIS payload with Tag 01 "11" and Tag 53 "360"
  When POST /qris/generate is called with totalTagihanIdr 50000 and valid auth
  Then the response status is 200
  And the returned payload starts with "000201010212"
  And the returned payload contains Tag 54 "540550000"
  And Tag 63 matches CRC-16/CCITT-FALSE over the payload plus "6304"
  And ttlSeconds equals 1800 and expiresAt equals issuedAt + 1800
```

### Requirement: [REQ-003] Malformed TLV and Amount Rejection
If the static QRIS has a bad CRC, duplicate root tags, truncated TLV lengths, non-`360` currency, or `totalTagihanIdr` does not match `^[1-9][0-9]*$` (`<= 13` digits), then the Worker SHALL return HTTP `400` JSON.

#### Scenario: Invalid QRIS input returns HTTP 400
```gherkin
Scenario Outline: Invalid QRIS input returns HTTP 400
  Given an authenticated POST /qris/generate request with "<condition>"
  When the Worker handles the request
  Then the response status is 400
  And the response body contains error code "<error_code>"

  Examples:
    | condition            | error_code           |
    | bad_incoming_crc     | RKB_INVALID_QRIS_CRC |
    | non_idr_currency     | RKB_INVALID_CURRENCY |
    | non_integer_amount   | RKB_INVALID_AMOUNT   |
    | truncated_tlv_record | RKB_MALFORMED_TLV    |
```

### Requirement: [REQ-014-01] Pre-Production QRIS Worker Isolation and Secret Binding
The QRIS Worker configuration SHALL define `env.preprod` with `name: "rkb-qris-worker-preprod"`, `workers_dev: true`, inherited top-level `observability`, and zero plaintext secrets in `vars`, requiring `SETTLEMENT_SECRET` via `wrangler secret put --env preprod`.

#### Scenario: QRIS Worker env.preprod dry-run succeeds without plaintext secrets
```gherkin
Scenario: QRIS Worker env.preprod dry-run succeeds without plaintext secrets
  Given the QRIS Wrangler config defines env.preprod for rkb-qris-worker-preprod
  When wrangler deploy --dry-run --env preprod is executed
  Then the dry-run succeeds with workers_dev true and inherited observability
  And SETTLEMENT_SECRET is absent from vars
```

### Requirement: [REQ-014-02] Valid Worker Entrypoint Hygiene & Dangling Root Removal (`TECH-034`)
`workers/wrangler.jsonc` SHALL NOT exist on disk; per-worker Wrangler configurations SHALL reside exclusively in `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc` and reference existing TypeScript entrypoints.

#### Scenario: Dangling root workers/wrangler.jsonc is removed
```gherkin
Scenario: Dangling root workers/wrangler.jsonc is removed
  Given per-worker configs exist in workers/src/qris, workers/src/pdf, and workers/src/email-ingest
  When workers/wrangler.jsonc is deleted
  Then workers/wrangler.jsonc does not exist on disk
  And edge/cli.ts check passes
```

### Requirement: [REQ-027-05] `WF-07` Strict Canonical Packaging Tiers
If a checkout callback or `order_draft` specifies a tier outside `{100g, 200g, 1kg}`, then `WF-07` / intake SHALL reject it with a canonical tier prompt instead of silently defaulting to `0.25` kg.

#### Scenario: Non-canonical tier std is rejected instead of 0.25 kg fallback
```gherkin
Scenario: Non-canonical tier std is rejected instead of 0.25 kg fallback
  Given a checkout request or callback carries packaging tier "std"
  When tier validation executes before QRIS generation
  Then the request is rejected with a canonical tier prompt ("100g", "200g", "1kg")
  And no stock reservation or QRIS generation occurs
```

### Requirement: [REQ-027-06] `WF-07` Order Metadata Persistence for `customer_email` & `shipping_address`
When `WF-07` initializes an order, it SHALL persist `customer_email` and `shipping_address` into `order:${orderId}:meta` (`EX 86400`), applying safe E2E fallback defaults only for direct internal `POST /webhook/checkout` callers.

#### Scenario: Checkout persists customer_email and shipping_address to order meta
```gherkin
Scenario: Checkout persists customer_email and shipping_address to order meta
  Given a checkout request for "RKB-ARG-CIKAS" with customer_email "budi@example.com" and shipping_address "Jl. Argopuro 12, Jember"
  When WF-07 allocates paycode and initializes order metadata
  Then order:<order_id>:meta contains customer_email "budi@example.com" and shipping_address "Jl. Argopuro 12, Jember"
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `DynamicQRISPayload` | `(order_id, total_tagihan_idr)` | `issued (issuedAt) -> expired (issuedAt + 1800)` | Tag `01="12"`, Tag `53="360"`, Tag `54` integer IDR, valid Tag `63` CRC-16/CCITT-FALSE |
| `QrisPreprodEnv` | `rkb-qris-worker-preprod` | `configured -> secret_bound -> deployed` | `SETTLEMENT_SECRET` bound out-of-band; zero plaintext secrets in git |

### State Transition Guardrails
- **Immutability**: Tags `26..51`, `52`, and `58..62` MUST be preserved verbatim without regex mutation.
- **TTL Alignment**: `ttlSeconds` MUST equal `1800` to match the Redis `active_codes:{subtotal_idr}` lease (`TECH-007`).

---

## 5. Success Criteria (`SC-NNN`)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Golden CRC-16/CCITT-FALSE vector accuracy | `100%` match (`"123456789" -> "29B1"`, EMVCo sample -> `"5E33"`) | `bun test` Miniflare `dispatchFetch` |
| `SC-002` | Worker CPU & P95 latency | `< 10 ms` CPU; `< 100 ms` P95 (`< 1,500 ms` deadline) | `bun test` Miniflare benchmark |
| `SC-003` | Edge bundle purity, `env.preprod` dry-run & dangling config absence | `0` banned imports; `dry-run` exit `0`; `! -f workers/wrangler.jsonc` | `edge/cli.ts check` & `wrangler deploy --dry-run --env preprod` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers (`[One-Way Door]`):**
  - [`dossiers/TECH-008-dynamic-qris.md`](dossiers/TECH-008-dynamic-qris.md) — EMVCo TLV mutator, CRC-16/CCITT-FALSE recomputation, `1800s` TTL, and constant-time SHA-256 `timingSafeEqual` auth.
  - [`dossiers/TECH-014-qris-env-preprod.md`](dossiers/TECH-014-qris-env-preprod.md) — `env.preprod` (`rkb-qris-worker-preprod`, `workers_dev: true`, `SETTLEMENT_SECRET` binding).
  - [`dossiers/TECH-016-wf07-qris-sendphoto.md`](dossiers/TECH-016-wf07-qris-sendphoto.md) — `WF-07` QRIS Worker call and Telegram `sendPhoto` QR PNG delivery.
  - [`dossiers/TECH-024-wf07-webhook-tier-pricing.md`](dossiers/TECH-024-wf07-webhook-tier-pricing.md) — `WF-07` internal `/webhook/checkout`, canonical tier pricing, negative group `chat_id`s, and `cancel:{order_id}` button.
  - [`dossiers/TECH-034-remove-dangling-root-wrangler.md`](dossiers/TECH-034-remove-dangling-root-wrangler.md) — Removal of dangling root `workers/wrangler.jsonc` (confirmed absent on disk).
- **Bounded Surfaces Modified:**
  - `workers/src/qris/wrangler.jsonc`, `workers/src/qris/handler.ts`, `workers/src/qris/crc16.ts`, `workers/wrangler.jsonc` (deleted), and `workers/tests/qris.test.ts`.
- **Public-Seam Testing Decisions:**
  - Test `POST /qris/generate` via `Miniflare.dispatchFetch` in `bun test` and validate `env.preprod` config invariants in `workers/tests/qris.test.ts` + `wrangler deploy --dry-run --env preprod`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `wrangler@3.111.0` inherits top-level `observability` when `env.preprod` omits `observability`.
- `SETTLEMENT_SECRET` is provisioned via `wrangler secret put SETTLEMENT_SECRET --env preprod`.

### Open Clarifications
None; resolved in `TECH-008`, `TECH-014`, and `TECH-034` (`SETTLEMENT_SECRET` standardized; root `workers/wrangler.jsonc` removed).

### Out of Scope
- Changing EMVCo TLV mutation logic in `workers/src/qris/handler.ts`.
- Custom DNS routes (`workers_dev: true` used for pre-production).

---

## Pre-Production Integration Addendum (`TECH-016`)

- **`WF-07` QRIS Worker & Telegram `sendPhoto`:** `WF-07` calls `POST $env.QRIS_WORKER_URL/qris/generate` (`X-Settlement-Secret`), renders the returned EMVCo `payload` to a QR PNG binary, and delivers it via Telegram `sendPhoto` with Order ID, unique nominal, and 30-minute deadline caption.

## Staging Remediation Addendum (`TECH-024`)

- **`WF-07` Internal Webhook, Tier Pricing, Group `chat_id`, & Cancel Button (`TECH-024`):** Adds internal `/webhook/checkout` (`X-Internal-Secret` / `X-Settlement-Secret`, blocked from public `cloudflared`), resolves `harga_100g_idr` / `harga_200g_idr` / `harga_1kg_idr` tiers, accepts non-zero negative group `chat_id`s, and attaches `cancel:{order_id}` inline button on `Send QRIS Photo` (`<= 25` nodes, `active: false` in git).
