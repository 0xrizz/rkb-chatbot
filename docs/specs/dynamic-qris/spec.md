---
title: Dynamic QRIS Generation Draft Specification
feature_slug: dynamic-qris
target: rkb-chatbot
tier: subfeature
bounded_context: settlement-reconciliation
prd_ref: "PRD.md#us-02-settlement-reconciliation"
approved_dossiers: []
status: living
author: Architect Subagent
created_date: 2026-11-30
updated_date: 2026-11-30
version: 1.0.0
verified_commit: 7de098303a41a107a909536cc8cef85851c06f50
last_updated: 2026-12-01
---
# Living Spec: Dynamic QRIS Generation

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/dynamic-qris/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/dynamic-qris/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature dynamic-qris --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Transform a static merchant EMVCo QRIS string into an amount-locked dynamic QRIS payload for each B2B checkout order, enforcing exact integer IDR pricing, CRC-16/CCITT-FALSE integrity, and an `1800s` expiry window at the Cloudflare Edge.

### Problem Statement
- **Trigger**: A buyer completes checkout and needs a scannable QRIS code locked to `total_tagihan_idr` (`subtotal_idr + unique_code`).
- **Current Behavior**: Static QRIS (`Tag 01 = "11"`) lets buyers type arbitrary amounts, breaking exact-nominal settlement matching (`TECH-009`), while naive string/regex replacement risks corrupting nested sub-TLVs (`26..51`, `62`) or producing invalid Tag `63` checksums.
- **Impact**: Payment apps reject corrupted QRIS codes, or buyers transfer wrong amounts that fail automated reconciliation.

### Proposed Solution
Expose `POST /qris/generate` on a pure V8 Cloudflare Worker authenticated via SHA-256 `crypto.subtle.timingSafeEqual`. The Worker verifies the incoming static Tag `63` CRC, parses top-level `TTLLVV` records without regexes, sets Tag `01` to `"12"` (`010212`), validates Tag `53 === "360"`, injects integer IDR Tag `54`, sorts root tags ascending, recomputes Tag `63` CRC-16/CCITT-FALSE (`0x1021`/`0xFFFF`), and returns `{ payload, ttlSeconds: 1800, issuedAt, expiresAt }`.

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

### Story 3 (P3): Pure V8 CPU & Latency Compliance
- **Actor**: `Operator / Edge Runtime`
- **Why this priority**: Ensures QRIS generation stays within Cloudflare Workers Free/Paid CPU budgets (`< 10 ms` CPU, P95 `< 100 ms`).
- **Independent Test**: Run `bun .agents/scripts/edge/cli.ts check --json` and measure Miniflare `dispatchFetch` latency across golden vectors.
- **Acceptance Scenarios**:
  1. **Given** the Worker bundle under `workers/`, **When** `edge/cli.ts check` runs, **Then** zero banned Node/DOM/native imports are detected.
  2. **Given** a valid request, **When** `/qris/generate` executes, **Then** CPU time is `< 10 ms` and P95 latency is `< 100 ms`.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: `/qris/generate` is stateless and deterministic for a given `(staticQris, totalTagihanIdr, issuedAt)`.
- **Malformed or Oversized Payload**: Reject duplicate top-level tags, truncated `TTLLVV` lengths (`offset + 4 + len > payload.length`), or non-integer/negative/zero `totalTagihanIdr` (`^[1-9][0-9]*$`) with HTTP `400`.
- **Dependency Unavailability**: Zero external network or database calls inside `/qris/generate`; runs 100% in V8 memory.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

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
| `DynamicQRISPayload` | `(order_id, total_tagihan_idr)` | `issued (issuedAt) -> expired (issuedAt + 1800)` | Tag `01="12"`, Tag `53="360"`, Tag `54` integer IDR, valid Tag `63` CRC-16/CCITT-FALSE |

### State Transition Guardrails
- **Immutability**: Tags `26..51`, `52`, and `58..62` MUST be preserved verbatim without regex mutation.
- **TTL Alignment**: `ttlSeconds` MUST equal `1800` to match the Redis `active_codes:{subtotal_idr}` lease (`TECH-007`).

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Golden CRC-16/CCITT-FALSE vector accuracy | `100%` match (`"123456789" -> "29B1"`, EMVCo sample -> `"5E33"`) | `bun test` Miniflare `dispatchFetch` |
| `SC-002` | Worker CPU & P95 latency | `< 10 ms` CPU; `< 100 ms` P95 (`< 1,500 ms` deadline) | `bun test` Miniflare benchmark |
| `SC-003` | Edge bundle purity | `0` banned imports | `bun .agents/scripts/edge/cli.ts check --json` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-008-dynamic-qris.md` — Pure V8 Cloudflare Worker `/qris/generate` EMVCo TLV mutator (`[One-Way Door]`, `proposed` pending human sign-off).
- **Bounded Surfaces Modified**:
  - `workers/`: Pure V8 Worker entrypoint, EMVCo TLV parser/mutator, CRC-16/CCITT-FALSE calculator, and `wrangler.jsonc`.
- **Cross-Boundary Interactions**:
  - n8n Checkout -> Worker `/qris/generate`: HTTPS `POST` with `X-Settlement-Secret`.
- **Public-Seam Testing Decisions**:
  - Test `POST /qris/generate` via `Miniflare.dispatchFetch` in `bun test` (`vitest` banned).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Merchant static QRIS string is stored in Worker secret/env or passed by authenticated n8n workflow.
- `wrangler.jsonc` enables `observability.enabled: true` and `observability.traces.enabled: true`.

### Open Clarifications (Strictly <= 3 Markers)
1. `[NEEDS CLARIFICATION: Should POST /qris/generate return string-only EMVCo payload (with QR matrix rendering handled downstream if needed), or must it also return qr_image_data_uri using a pure-JS SVG/PNG encoder without canvas/sharp?]`
2. `[NEEDS CLARIFICATION: Should /qris/generate share X-Settlement-Secret with the Email Ingest Worker (TECH-009) or use a dedicated QRIS_API_SECRET?]`

### Out of Scope
- Unique code allocation (`TECH-007`).
- Email settlement ingestion and `PAID` reconciliation (`TECH-009`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Parse top-level `TTLLVV` sequentially with bounds checks. | Use regexes on raw QRIS strings (corrupts nested `26..51` / `62`). |
| Use SHA-256 + `crypto.subtle.timingSafeEqual` for auth. | Compare secret strings with `===` or length short-circuit. |
| Test via `bun test` + `Miniflare.dispatchFetch`. | Use `vitest`, `canvas`, `sharp`, or `node:fs`. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, valid `tier`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters without raw file paths.
- [x] User scenarios ordered `P1` -> `P2` -> `P3` with Edge Cases.
- [x] Every requirement uses EARS + RFC 2119 (`<= 500` chars) and matches `#### Scenario:` verbatim.
- [x] `[NEEDS CLARIFICATION: ...]` count is `<= 3`.
- [ ] `approved_dossiers` populated and `status: resolved` on Phase 1/2 tickets before graduation.
