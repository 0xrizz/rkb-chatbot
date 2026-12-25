---
id: TECH-023
title: "WF-07 Dynamic QRIS Worker Integration, QR PNG sendPhoto & Internal Webhook"
category: technical-spec
status: accepted
feature_slug: dynamic-qris
domain: "dynamic-qris"
date: "2026-12-25"
last_updated: "2026-12-25"
decision_makers: ["architect"]
governing_tickets: ["RKB-105", "RKB-112"]
supersedes: ["TECH-016", "TECH-024"]
---

# TECH-023: `WF-07` Dynamic QRIS Worker Integration, QR PNG `sendPhoto` & Internal Webhook

> **[One-Way Door]** Governs `workflows/wf07-checkout.json` (`workflows/**` in `ONE_WAY_DOOR_GLOBS`). Requires `approved_one_way_doors: ["workflows/**"]` on Stage 4 `ExecutionLease`.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Extends `TECH-022` (`workers/src/qris/handler.ts`) inside `workflows/wf07-checkout.json` (`23 <= 25` nodes, `active: false` in git).
  - Resolves prior drift:
    - Promoted from `status: draft` (`TECH-016`) to **`status: accepted`**.
    - Fixes misreferenced `TECH-015 rollback_order.lua` -> actual Lua reservation/rollback contract is **`inventory-reservation/TECH-026`**.
    - Aligns execution order with **`inventory-reservation/TECH-027`**: `Respond 200 Checkout` fires *before* the post-200 async continuation (`Append Pesanan_B2B` -> `POST /qris/generate` -> `Render QR PNG & Caption` -> `Send QRIS Photo`), superseding the old synchronous flow diagram in `TECH-016`.
- **Explicit Non-Goals (with Rationale):**
  - **Adding PNG Rendering Inside `workers/src/qris/`:** Excluded — keeps the QRIS Worker under `< 10 ms` CPU; QR PNG rendering happens offline inside `WF-07` with zero third-party QR image APIs.
  - **Modifying Static QRIS Merchant TLV Template:** Excluded — supplied via `$env.STATIC_QRIS_PAYLOAD` and mutated solely by `TECH-022`.

```mermaid
flowchart LR
    BOT["bot/ (rkb_internal)"] -->|"POST /webhook/checkout (X-Internal-Secret)"| WF07["WF-07 Checkout (23 nodes, active: false)"]
    WF07 -->|"Post-200 async (see TECH-027): POST /qris/generate (X-Settlement-Secret)"| QRIS["QRIS Worker (TECH-022)"]
    QRIS -->|"200 { payload, ttlSeconds: 1800, issuedAt, expiresAt }"| RENDER["WF-07 Code: Offline QR PNG + WIB Caption + cancel:{order_id}"]
    RENDER -->|"POST /bot.../sendPhoto (multipart/form-data)"| TG["Telegram Bot API / tg-mock"]
    QRIS -->|"4xx/5xx or Timeout"| COMP["rollback_order.lua (TECH-026 / TECH-027)"]
    TG -->|"4xx/5xx or Timeout"| COMP
```

## 2. Architecture Decisions (MADR 4.0)

| Option | Summary | Pros | Cons | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Text-Only QRIS** | Send raw EMVCo string via `sendMessage` | No PNG encoding | Unscannable by customers | **Rejected** |
| **Option 1: Offline QR PNG + `sendPhoto` + Internal `/webhook/checkout`** | Call `QRIS_WORKER_URL/qris/generate` with `X-Settlement-Secret`, build PNG locally in `WF-07`, POST `multipart/form-data` with `cancel:{order_id}` button | Zero Worker bloat, zero external QR API leak, offline `tg-mock` safe, `23 <= 25` nodes | Compact pure-JS QR matrix + PNG encoder inside `WF-07` | **Accepted** |
| **Option 2: External QR API (`api.qrserver.com`)** | Pass EMVCo string to public URL | Simple HTTP call | Leaks payment payload & breaks offline tests | **Rejected** |

- **Rollback Path:** `git restore workflows/wf07-checkout.json`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/checkout` | Inbound (`bot/ -> WF-07`, `rkb_internal` only) | HTTP + `X-Internal-Secret` (`crypto.timingSafeEqual` vs `$env.INTERNAL_WEBHOOK_SECRET \|\| $env.SETTLEMENT_SECRET`; blocked from public `cloudflared`) | `< 500 ms` hard (`< 200 ms` target) | `order_id` |
| `POST /qris/generate` | Outbound (`WF-07 -> QRIS Worker`) | HTTPS/HTTP + `X-Settlement-Secret: $env.SETTLEMENT_SECRET` | `< 3,000 ms` | `order_id` |
| `POST /bot{token}/sendPhoto` | Outbound (`WF-07 -> Telegram`) | `multipart/form-data` (`chat_id`, `photo`, `caption`, `parse_mode=HTML`, `reply_markup`) | `< 10,000 ms` | `idemp:tg:{update_id}` |

### 3.2 Request, Caption, Tier Pricing, Group `chat_id` & Cancel Button Contracts

- **`POST /qris/generate` Request Body (Strict `ALLOWED_REQUEST_KEYS`):**
  - `staticQris`: `string` (`$env.STATIC_QRIS_PAYLOAD`)
  - `totalTagihanIdr`: `number` (integer `total_tagihan_idr` from `alloc_paycode.lua`)
  - `orderId`: `string` (`order_id`)
- **`POST /qris/generate` Response (`200 OK`):**
  - `{ payload: string, ttlSeconds: 1800, issuedAt: number, expiresAt: number }`
- **Telegram `sendPhoto` Caption (`<= 1024` chars):**
  - Includes `order_id`, formatted `Rp` unique nominal (`total_tagihan_idr`), and 30-minute deadline (`expiresAt` formatted in `Asia/Jakarta` WIB / `HH:mm`).
- **Cancel Inline Button (`<= 64` bytes `callback_data`):**
  - `reply_markup: JSON.stringify({ inline_keyboard: [[{ text: "❌ Batalkan Pesanan", callback_data: "cancel:" + orderId }]] })`
- **Canonical Tier Pricing (`Validate & Reserve Stock`):**
  - Resolves price from `harga_100g_idr` when `qty_kg === "0.1"`, `harga_200g_idr` when `qty_kg === "0.2"`, and `harga_1kg_idr` (pro-rated by `qtyGrams / 1000`) otherwise.
  - Rejects non-canonical tiers outside `{100g, 200g, 1kg}` instead of silently defaulting to `0.25` kg.
  - Handles nullable `harga_200g_idr` / `harga_1kg_idr` on `RKB-DRP-ASSORT`.
- **Negative Group `chat_id` Support:**
  - Accepts any non-zero safe integer (`Number.isSafeInteger(chatId) && chatId !== 0`) in `Validate & Reserve Stock`, `Can Notify Stock Error?`, `Can Notify Rollback?`, and `Compensate Rollback Order` (never `minimum: 1`).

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

## 4. Failure Modes & RFC 9457 Error Matrix

| Code | HTTP | Retryable? | Action |
| :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED` | `401` | No (`4xx`) | Mismatched `X-Internal-Secret` (webhook) or `X-Settlement-Secret` (QRIS Worker); rollback order |
| `RKB_INVALID_QRIS_CRC` | `400` | No (`4xx`) | Fix `STATIC_QRIS_PAYLOAD`; rollback order via `rollback_order.lua` (`TECH-026`) |
| `RKB_TG_SENDPHOTO_FAILED` | `502` | Yes (`5xx`) | Rollback order atomically; notify buyer to retry `/order` |

## 5. Security Threat Model

- **Spoofing:** Inbound `/webhook/checkout` enforces `X-Internal-Secret` (`timingSafeEqual`, blocked from public `cloudflared`); outbound `/qris/generate` sends `X-Settlement-Secret`.
- **Tampering:** `totalTagihanIdr` is sourced exclusively from `alloc_paycode.lua` (`TECH-026`), never raw user text.
- **Info Disclosure:** Redact `SETTLEMENT_SECRET`, `INTERNAL_WEBHOOK_SECRET`, and `TELEGRAM_BOT_TOKEN` in all error logs.
- **Privilege / Bounds:** Worker enforces `MAX_QRIS_BODY_BYTES = 16 KB`; `callback_data` capped at `<= 64` bytes.

## 6. Normative Invariants & Verification Mapping

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-QRIS-WF-01** | `WF-07` MUST call `QRIS_WORKER_URL/qris/generate` with `X-Settlement-Secret` (`$env.SETTLEMENT_SECRET`) and strictly `{ staticQris, totalTagihanIdr, orderId }` in the post-200 async branch (`TECH-027`). | `bun test workflows/tests/checkout.test.ts` (`L1`/`L2`) | `RKB-105` |
| **INV-QRIS-WF-02** | `WF-07` MUST render an offline QR PNG and deliver it via Telegram `sendPhoto` (`multipart/form-data`) with `order_id`, unique `total_tagihan_idr`, WIB 30m deadline (`<= 1024` chars), and `cancel:{order_id}` inline button (`<= 64` bytes). | `bun test workflows/tests/checkout.test.ts` + `tg-mock` (`L1`/`L2`) | `RKB-105`, `RKB-112` |
| **INV-QRIS-WF-03** | On QRIS or `sendPhoto` failure, `WF-07` MUST execute compensating `rollback_order.lua` (`TECH-026`/`TECH-027`). | `bun test` + `mise run test:redis:lua` (`L1`/`L3`) | `RKB-105` |
| **INV-QRIS-WF-04** | Internal `/webhook/checkout` MUST enforce `X-Internal-Secret` (blocked from `cloudflared`), resolve canonical `{100g, 200g, 1kg}` tier pricing (incl. nullable `RKB-DRP-ASSORT`), and accept non-zero negative group `chat_id`s (`Number.isSafeInteger && !== 0`). | `bun test workflows/tests/checkout.test.ts` (`L1`) | `RKB-112` |
