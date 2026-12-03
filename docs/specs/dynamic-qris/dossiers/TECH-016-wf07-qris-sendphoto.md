---
id: TECH-016
title: "WF-07 Dynamic QRIS Worker Integration & Telegram sendPhoto Invoice"
category: technical-spec
status: draft
domain: "dynamic-qris"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-105"]
supersedes: []
---

# TECH-016: WF-07 Dynamic QRIS Worker Integration & Telegram sendPhoto Invoice

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded Context 5 (`DynamicQRIS`), governing issue `RKB-105` extending `TECH-008` (`workers/src/qris/handler.ts`) and `TECH-014`/`TECH-015` (`WF-07`).
  - `[One-Way Door]` classification: Modifies `workflows/wf07-checkout.json` to call `QRIS_WORKER_URL/qris/generate` with `X-Settlement-Secret`, render the returned EMVCo QRIS `payload` string into a PNG binary attachment, and send it via Telegram `sendPhoto`.
- **Explicit Non-Goals (with Rationale):**
  - **Adding PNG Rendering Inside `workers/src/qris/`:** Excluded — *Rationale:* `workers/src/qris/handler.ts` already returns `{ payload, ttlSeconds, issuedAt, expiresAt }` within its `< 10 ms` CPU budget; rendering the QR PNG inside `WF-07` avoids Worker bundle bloat.
  - **Modifying Static QRIS Merchant TLV Template:** Excluded — *Rationale:* `STATIC_QRIS_PAYLOAD` is supplied via n8n environment/config and mutated solely by `mutateStaticQrisToDynamic`.

```mermaid
flowchart LR
    WF07["WF-07 Checkout (<= 25 nodes)"] -->|"POST /qris/generate (X-Settlement-Secret)"| QRIS["QRIS Worker (workers/src/qris)"]
    QRIS -->|"200 { payload, ttlSeconds, issuedAt, expiresAt }"| RENDER["WF-07 Code: QR PNG Binary + HTML Caption"]
    RENDER -->|"POST /bot.../sendPhoto (multipart/form-data)"| TG["Telegram Bot API / tg-mock"]
    QRIS -->|"4xx/5xx or Timeout"| COMP["TECH-015 rollback_order.lua"]
    TG -->|"4xx/5xx or Timeout"| COMP
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Call `QRIS_WORKER_URL/qris/generate` using `X-Settlement-Secret` (`$env.SETTLEMENT_SECRET`) with `{ staticQris, totalTagihanIdr, orderId }`.
  2. Deliver an actual scannable QR Code image via Telegram `sendPhoto` (not raw EMVCo text) with an HTML caption containing `order_id`, unique nominal `total_tagihan_idr` (`Rp ...`), and the 30-minute deadline (`WIB` / `HH:mm`).
  3. Trigger `TECH-015` compensating `rollback_order.lua` if QRIS generation or `sendPhoto` fails.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Text-Only QRIS Message** | Send raw EMVCo string via `sendMessage` | No PNG encoding needed | Unscannable by customers | **Rejected** — fails `RKB-105` UX requirement |
| **Option 1: `WF-07` Calls `/qris/generate` + Encodes QR PNG + Telegram `sendPhoto`** | Keep QRIS Worker pure EMVCo; generate QR PNG in `WF-07` Code node and POST `multipart/form-data` to `sendPhoto` | Zero Worker changes; offline/air-gapped safe (no external QR image API); `< 25` nodes | Requires self-contained QR matrix + PNG encoder in `WF-07` | **Accepted** — zero external third-party dependency |
| **Option 2: External QR Image API (`api.qrserver.com`)** | Pass `payload` to public URL | Simple HTTP call | Leaks payment payload to third party; breaks offline `tg-mock` tests | **Rejected** — violates security & offline determinism |

- **Decision Outcome & Consequences:**
  - *Positive:* Customer receives a scannable QRIS PNG image in Telegram with exact nominal, order ID, and 30-minute expiry deadline; failures roll back stock cleanly.
  - *Negative / Debt:* `WF-07` Code node contains a compact QR-to-PNG generator (~100 lines) or uses an installed n8n-accessible module.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `workflows/wf07-checkout.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Wire `QRIS_WORKER_URL/qris/generate`, QR PNG binary builder, and Telegram `sendPhoto` in `workflows/wf07-checkout.json`; ensure `QRIS_WORKER_URL`, `SETTLEMENT_SECRET`, and `STATIC_QRIS_PAYLOAD` are set in `.env.preprod`.
- **Rollback Path:** `git restore workflows/wf07-checkout.json`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /qris/generate` | Outbound (`WF-07 -> QRIS Worker`) | HTTPS/HTTP + `X-Settlement-Secret: $env.SETTLEMENT_SECRET` | `< 3,000 ms` | `order_id` |
| `POST /bot{token}/sendPhoto` | Outbound (`WF-07 -> Telegram`) | HTTPS/HTTP `multipart/form-data` (`chat_id`, `photo`, `caption`, `parse_mode=HTML`) | `< 10,000 ms` | `idemp:tg:{update_id}` |

### 3.2 Persistence, Cache & Lock Contracts

- **`POST /qris/generate` Request Body (Strict `ALLOWED_REQUEST_KEYS`):**
  - `staticQris`: `string` (`$env.STATIC_QRIS_PAYLOAD`)
  - `totalTagihanIdr`: `number` (integer `total_tagihan_idr` from `alloc_paycode.lua`)
  - `orderId`: `string` (`order_id`)
- **`POST /qris/generate` Response (`200 OK`):**
  - `{ payload: string, ttlSeconds: 1800, issuedAt: number, expiresAt: number }`
- **Telegram `sendPhoto` Caption (`<= 1024` chars):**
  - Must include `order_id`, formatted `Rp` unique nominal (`total_tagihan_idr`), and 30-minute payment deadline (`expiresAt` formatted in `Asia/Jakarta` WIB).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> QrisRequested: POST /qris/generate
    QrisRequested --> QrisRendered: 200 { payload, expiresAt }
    QrisRequested --> Rollback: 4xx/5xx/Timeout
    QrisRendered --> PhotoSent: Telegram sendPhoto 200
    QrisRendered --> Rollback: sendPhoto Error
    PhotoSent --> [*]: Await /settle or WF-06
    Rollback --> [*]: TECH-015 rollback_order.lua
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> QrisRequested` | `SHEETS_APPENDED` | `total_tagihan_idr > 0` | `QrisRequested` | POST `QRIS_WORKER_URL/qris/generate` |
| `QrisRequested -> QrisRendered` | `QRIS_200` | Valid `payload` string | `QrisRendered` | Encode `payload` to `image/png` binary (`photo`) |
| `QrisRendered -> PhotoSent` | `TG_SEND_PHOTO` | Telegram `ok: true` | `PhotoSent` | Customer receives QRIS image + 30m deadline |
| `* -> Rollback` | `QRIS_OR_TG_ERR` | HTTP `>= 400` or timeout | `Rollback` | Invoke `TECH-015` `rollback_order.lua` (`CANCELLED`) |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-016-qris-sendphoto.json",
  "title": "QrisGenerateResponse",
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
```

```typescript
export interface QrisGenerateRequest {
  readonly staticQris: string;
  readonly totalTagihanIdr: number;
  readonly orderId: string;
}

export interface QrisGenerateResponse {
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
| `QRIS_WORKER_URL` | `401 Unauthorized` (`SETTLEMENT_SECRET` mismatch) | QRIS rejected | HTTP `401` | Rollback via `TECH-015`; alert ops |
| `QRIS_WORKER_URL` | `5xx` or timeout `> 3,000 ms` | No dynamic QRIS | HTTP error / timeout | Rollback stock + paycode via `rollback_order.lua` |
| Telegram `sendPhoto` | `400`/`5xx` or timeout | User never sees QR | Telegram HTTP error | Rollback stock + paycode via `rollback_order.lua` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Rollback order; fix `SETTLEMENT_SECRET` | Align Worker & n8n secret |
| `RKB_INVALID_QRIS_CRC` | `400` | No (`4xx`) | Rollback order; fix `STATIC_QRIS_PAYLOAD` | Fix static QRIS env var |
| `RKB_TG_SENDPHOTO_FAILED` | `502` | Yes (`5xx`) | Rollback order atomically | Prompt user to retry `/order` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `WF-07 -> QRIS Worker` | n8n `WF-07` | `POST /qris/generate` with `X-Settlement-Secret` | Sending unvalidated user text as `staticQris` |
| `WF-07 -> Telegram` | Bot Token | `sendPhoto` to verified `chat_id` | Logging `TELEGRAM_BOT_TOKEN` or `SETTLEMENT_SECRET` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthenticated call to `/qris/generate` | Worker `verifySettlementSecret` SHA-256 `timingSafeEqual` | `L1` (`workers/` tests) |
| **Tampering** | User alters `totalTagihanIdr` in QRIS | `totalTagihanIdr` sourced solely from `alloc_paycode.lua` | `L1` (`workflows/tests/`) |
| **Repudiation** | Disputed QRIS amount or expiry | `payload` Tag 54 + Tag 63 CRC-16 + caption match `order:{id}:meta` | `L2` |
| **Info Disclosure** | `X-Settlement-Secret` logged on error | Redact headers in n8n error handler | `L1` (`workflows/tests/`) |
| **Denial of Service** | Oversized QRIS request body | Worker enforces `MAX_QRIS_BODY_BYTES = 16 KB` | `L1` (`workers/` tests) |
| **Elevation of Privilege** | Sending QRIS to arbitrary `chat_id` | `chat_id` comes from `WF-02` verified Telegram update | `L1` (`workflows/tests/`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Log `traceId`, `orderId`, `totalTagihanIdr`, `expiresAt`, and `telegramMessageId`; redact `SETTLEMENT_SECRET` and `TELEGRAM_BOT_TOKEN`.
- **Rollback Triggers:**
  - Revert if `WF-07` exceeds 25 nodes or `sendPhoto` fails `tg-mock` parity.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-07` MUST call `QRIS_WORKER_URL/qris/generate` with `X-Settlement-Secret` (`$env.SETTLEMENT_SECRET`) and strictly `{ staticQris, totalTagihanIdr, orderId }`. | `L1`/`L2` (`bun test`, QRIS Worker) | `RKB-105` |
| **INV-02** | `WF-07` MUST deliver a PNG QR code image via Telegram `sendPhoto` with `order_id`, unique `total_tagihan_idr`, and 30-minute deadline in `caption`. | `L1`/`L2` (`tg-mock` parity) | `RKB-105` |
| **INV-03** | On QRIS or `sendPhoto` failure, `WF-07` MUST trigger `TECH-015` `rollback_order.lua`. | `L1`/`L3` (`bun test`, `test:redis:lua`) | `RKB-105` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `WF-07` node count `<= 25` & schema | `mise run validate:workflows:deep` | `tdd/cli.ts verify --layer L0` |
| `L1` | QRIS request/response, PNG binary, caption & error branch | `bun test workflows/tests/` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-07 -> QRIS Worker -> tg-mock sendPhoto` | Docker `rkb_internal` + `tg-mock` | `tdd/cli.ts verify --layer L2` |
| `L3` | Compensating `rollback_order.lua` | Isolated Redis (`16379`) | `mise run test:redis:lua` |
| `L4` | End-to-end Telegram `/order` QRIS photo delivery | `tests/e2e/**` (`architect`/`planner`) | `evaluateTestsE2eLock` |
