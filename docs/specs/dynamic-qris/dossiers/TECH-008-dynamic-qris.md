---
id: TECH-008
title: "Cloudflare Worker Dynamic EMVCo QRIS Generator (/qris/generate)"
category: technical-spec
status: accepted
domain: "dynamic-qris"
date: "2026-11-30"
decision_makers: []
governing_tickets: [BOT-08]
supersedes: []
---

# TECH-008: Cloudflare Worker Dynamic EMVCo QRIS Generator (`/qris/generate`)

> **[One-Way Door]** This dossier governs `workers/**` (`ONE_WAY_DOOR_GLOBS`). Human approval is required before setting `status: accepted` or granting a Stage 4 `ExecutionLease`.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-02` dynamic QRIS generation in Bounded Context 3 (`SettlementReconciliation`), originating from `BOT-08`.
  - Runs on Cloudflare Workers pure V8 isolate (`wrangler = "3.111.0"`, `miniflare = "3.20250214.0"`), strictly enforcing `edge/cli.ts check` (zero `canvas`, `sharp`, `node:fs`, `puppeteer`, `vitest`).
- **Explicit Non-Goals (with Rationale):**
  - **Unique Code Allocation:** Excluded — governed by `TECH-007` (`unique-code-allocation`).
  - **Email Settlement Matching:** Excluded — governed by `TECH-009` (`settlement-matching`).
  - **Native Image Libraries (`canvas` / `sharp`):** Excluded — incompatible with Cloudflare Workers V8 isolate.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / External"]
        BUYER["Telegram Buyer (Scans QRIS)"]
    end

    subgraph TZ_EDGE["Trust Zone: Cloudflare Edge (V8 Isolate)"]
        WORKER["QRIS Worker (POST /qris/generate)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        N8N["n8n Checkout Workflow"]
    end

    N8N -->|"HTTPS POST + X-Settlement-Secret"| WORKER
    WORKER -->|"200 { payload, ttlSeconds: 1800, issuedAt, expiresAt }"| N8N
    N8N -->|"Send QRIS to Buyer"| BUYER
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Pure V8 isolate compatibility (`< 10 ms` CPU, P95 `< 100 ms`, deadline `< 1,500 ms`, zero banned Node/native deps).
  2. Strict EMVCo MPM v1.1 compliance: Tag `01="12"`, Tag `53="360"`, Tag `54` integer IDR, Tag `63` CRC-16/CCITT-FALSE (`0x1021`/`0xFFFF`), without corrupting nested sub-TLVs (`26..51`, `62`).
  3. Constant-time authentication using Web Crypto SHA-256 + `crypto.subtle.timingSafeEqual`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Use static QRIS or regex string replacement | Zero Worker code | Breaks on nested `"01"`/`"54"` sub-TLVs; allows arbitrary buyer amounts | **Rejected** — fails EMVCo integrity & exact-nominal matching |
| **Option 1: Pure V8 `TTLLVV` Parser/Mutator on Cloudflare Worker** | Sequential top-level `TTLLVV` parser + CRC-16/CCITT-FALSE + SHA-256 `timingSafeEqual` | `< 10 ms` CPU, zero native deps, exact sub-TLV preservation | Requires `wrangler types` & pure-JS QR matrix if image URI needed | **Accepted** — satisfies all hard drivers |
| **Option 2: Containerized Node/Python QR Service** | Run QRIS mutator inside Docker | Can use native image libs | Adds container hop & fails edge-first latency/isolation | **Rejected** — unnecessary infrastructure overhead |

- **Decision Outcome & Consequences:**
  - *Positive:* Deterministic, stateless `< 10 ms` CPU EMVCo mutation verified in Miniflare `bun test`.
  - *Negative / Debt:* Any future `qr_image_data_uri` requirement must use a pure-JS SVG/QR encoder rather than `canvas`/`sharp`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` touching `workers/**`. Requires `approved_one_way_doors` on `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Scaffold `workers/` with `wrangler.jsonc` (`observability.enabled: true`, `observability.traces.enabled: true`), run `wrangler types`, verify via `bun test` Miniflare `dispatchFetch` and `edge/cli.ts check`.
- **Rollback Path:** `git restore workers/` and revert n8n checkout QRIS endpoint URL.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /qris/generate` | Inbound (`n8n -> Worker`) | HTTPS + `X-Settlement-Secret` (SHA-256 `timingSafeEqual`) | `< 10 ms` CPU / `< 100 ms` P95 | Stateless (`(staticQris, totalTagihanIdr, issuedAt)`) |

- **Contract Stability:** Breaking changes to request/response JSON MUST increment contract version or set `supersedes: [TECH-008]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Stateless Execution:** `/qris/generate` holds zero persistent state, KV writes, or R2 writes.
- **EMVCo MPM v1.1 Mutation Algorithm:**
  1. **Auth:** Hash both `request.headers.get("X-Settlement-Secret") ?? ""` and `env.SETTLEMENT_SECRET` with `crypto.subtle.digest("SHA-256", ...)` and compare via `crypto.subtle.timingSafeEqual`. Return `401` if header missing or digests differ.
  2. **Pre-Validation:** Walk top-level `TTLLVV` records (`tag = slice(i, i+2)`, `len = parseInt(slice(i+2, i+4), 10)`, `val = slice(i+4, i+4+len)`). Reject non-numeric tags/lengths, `offset + 4 + len > payload.length`, duplicate root tags, missing Tag `00` (`"01"`), or missing/invalid Tag `63` CRC-16/CCITT-FALSE.
  3. **Tag Checks & Mutation:**
     - Require Tag `01` in `{"11", "12"}`, force Tag `01` to `"12"` (`010212`).
     - Require Tag `53 === "360"`.
     - Validate `totalTagihanIdr` as positive integer string matching `^[1-9][0-9]*$` (`length <= 13`) and set Tag `54` (`"54" + len.padStart(2, "0") + amountStr`).
     - Preserve Tags `26..51`, `52`, `58..62` byte-for-byte.
     - Remove old Tag `63`, sort remaining root tags ascending (`Number(a.tag) - Number(b.tag)`), concatenate, append `"6304"`, compute CRC-16/CCITT-FALSE (`poly = 0x1021`, `init = 0xFFFF`, no reflection, `xorOut = 0x0000`), and append 4 uppercase hex digits.
  4. **Response:** Return `200` JSON `{ payload, ttlSeconds: 1800, issuedAt, expiresAt }` (`expiresAt = issuedAt + 1800`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> ValidatingAuth: POST /qris/generate
    ValidatingAuth --> Rejected401: Secret Mismatch
    ValidatingAuth --> ParsingTLV: Secret Valid
    ParsingTLV --> Rejected400: Malformed TLV / Bad CRC / Invalid Amount
    ParsingTLV --> Generated200: Mutate 01=12, 54=IDR, Recompute 63 CRC
    Generated200 --> [*]
    Rejected401 --> [*]
    Rejected400 --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> ValidatingAuth` | `HTTP_POST` | Route `/qris/generate` | `ValidatingAuth` | Start CPU/latency timer |
| `ValidatingAuth -> Rejected401` | `AUTH_CHECK` | `timingSafeEqual` false | `Rejected401` | Emit `401` RFC 9457 JSON |
| `ValidatingAuth -> ParsingTLV` | `AUTH_CHECK` | `timingSafeEqual` true | `ParsingTLV` | Parse top-level `TTLLVV` |
| `ParsingTLV -> Rejected400` | `TLV_VALIDATE` | Bad CRC / duplicate / non-`360` / bad amount | `Rejected400` | Emit `400` RFC 9457 JSON |
| `ParsingTLV -> Generated200` | `QRIS_MUTATE` | All EMVCo invariants hold | `Generated200` | Return `200` `{ payload, ttlSeconds: 1800, issuedAt, expiresAt }` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-008-dynamic-qris.json",
  "title": "DynamicQrisContract",
  "$defs": {
    "GenerateQrisRequest": {
      "type": "object",
      "properties": {
        "staticQris": { "type": "string", "minLength": 20 },
        "totalTagihanIdr": { "type": "integer", "minimum": 1, "maximum": 9999999999999 },
        "orderId": { "type": "string", "minLength": 1 }
      },
      "required": ["staticQris", "totalTagihanIdr"],
      "unevaluatedProperties": false
    },
    "GenerateQrisResponse": {
      "type": "object",
      "properties": {
        "payload": { "type": "string", "minLength": 20 },
        "ttlSeconds": { "type": "integer", "const": 1800 },
        "issuedAt": { "type": "integer", "minimum": 1 },
        "expiresAt": { "type": "integer", "minimum": 1 }
      },
      "required": ["payload", "ttlSeconds", "issuedAt", "expiresAt"],
      "unevaluatedProperties": false
    }
  },
  "oneOf": [
    { "$ref": "#/$defs/GenerateQrisRequest" },
    { "$ref": "#/$defs/GenerateQrisResponse" }
  ]
}
```

```typescript
export interface GenerateQrisRequest {
  readonly staticQris: string;
  readonly totalTagihanIdr: number;
  readonly orderId?: string;
}

export interface GenerateQrisResponse {
  readonly payload: string;
  readonly ttlSeconds: 1800;
  readonly issuedAt: number;
  readonly expiresAt: number;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Auth Verification | Missing/wrong `X-Settlement-Secret` | Unauthorized access attempt | `timingSafeEqual` false | Return `401`; log redacted failure |
| TLV Parser | Truncated or non-EMVCo input | Unscannable QRIS risk | Bounds / CRC check fails | Fail closed with `400`; never emit partial QRIS |
| Amount Validator | Float, `0`, negative, or `> 13` digits | EMVCo Tag `54` violation | Regex `^[1-9][0-9]*$` fails | Fail closed with `400` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Stateless; zero mutations | Fix `X-Settlement-Secret` header |
| `RKB_INVALID_QRIS_CRC` | `400` | No (`4xx`) | Stateless; zero mutations | Verify static QRIS merchant template |
| `RKB_INVALID_CURRENCY` | `400` | No (`4xx`) | Stateless; zero mutations | Ensure Tag `53 === "360"` |
| `RKB_INVALID_AMOUNT` | `400` | No (`4xx`) | Stateless; zero mutations | Pass positive integer IDR |
| `RKB_MALFORMED_TLV` | `400` | No (`4xx`) | Stateless; zero mutations | Fix truncated/duplicate TLV tags |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_INTERNAL -> TZ_EDGE` | n8n Checkout | `POST /qris/generate` with `X-Settlement-Secret` | Unauthenticated generation |
| `TZ_EDGE -> TZ_PUBLIC` | QRIS Worker | Return signed/CRC-verified QRIS string | Storing buyer PII or secrets in payload |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `/qris/generate` call | SHA-256 + `crypto.subtle.timingSafeEqual` on `X-Settlement-Secret` | `L1` Miniflare `401` test |
| **Tampering** | Regex corrupts nested `26..51` merchant sub-TLV | Sequential `TTLLVV` parser + CRC-16 verification before/after | `L1` Miniflare golden test |
| **Repudiation** | Unattributed QRIS generation | Structured Worker trace log (`traceId`, `orderId`, `issuedAt`) | `wrangler.jsonc` observability |
| **Info Disclosure** | Secret leaked in `401`/`400` error | RFC 9457 omits secrets and stack traces | `L1` Miniflare test |
| **Denial of Service** | Oversized static QRIS payload | Reject payloads exceeding EMVCo bounds (`> 1024` chars) | `L1` Miniflare `400` test |
| **Elevation of Privilege** | Node/FS API usage in Worker | `bun .agents/scripts/edge/cli.ts check --json` | `L0`/`L1` edge lint |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Enable `observability.enabled: true` and `observability.traces.enabled: true` in `wrangler.jsonc`.
  - Log `traceId`, `orderId`, `status`, `latencyMs` without logging `X-Settlement-Secret`.
- **Rollback Triggers:**
  - Halt rollout if `edge/cli.ts check` fails, golden CRC vectors (`"123456789" -> "29B1"`, EMVCo sample `-> "5E33"`) fail, or P95 exceeds `100 ms`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `POST /qris/generate` MUST authenticate `X-Settlement-Secret` via SHA-256 `crypto.subtle.timingSafeEqual` without length short-circuits. | `L1` Miniflare `dispatchFetch` | `BOT-08` |
| **INV-02** | The Worker MUST parse top-level `TTLLVV` without regexes, verify incoming Tag `63`, enforce `010212` and `5303360`, inject integer `54`, and recompute CRC-16/CCITT-FALSE (`0x1021`/`0xFFFF`). | `L1` Miniflare `dispatchFetch` | `BOT-08` |
| **INV-03** | The Worker bundle MUST pass `edge/cli.ts check` with zero banned imports and run within `< 10 ms` CPU. | `L0` `edge/cli.ts check` | `BOT-08` |

```bash
# Phase 1 & Phase 2 Gate Commands
bun run .agents/scripts/sdd/cli.ts validate --feature dynamic-qris --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Edge lint (`edge/cli.ts check`) & schema validation | In-memory | `tdd/cli.ts verify --layer L0` |
| `L1` | `POST /qris/generate` via `Miniflare.dispatchFetch` + golden CRC vectors | `bun test` + Miniflare `3.20250214.0` | `tdd/cli.ts verify --layer L1` |
| `L2` | n8n Checkout -> Worker `/qris/generate` | Docker + local Worker | `tdd/cli.ts verify --layer L2` |
| `L4` | End-to-end checkout -> QRIS -> settlement (`tests/e2e/**`) | `architect` / `planner` only | `evaluateTestsE2eLock` |
