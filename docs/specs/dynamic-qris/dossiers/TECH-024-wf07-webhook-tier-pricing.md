# TECH-024: WF-07 Internal Webhook, Tier Pricing, Group `chat_id`, and Cancel Button

- **Issue:** `RKB-112`
- **Feature:** `dynamic-qris` (`.scratch/dynamic-qris/spec.draft.md`)
- **Status:** Accepted (Staging)

## 1. Decision

Expose an authenticated internal `Webhook` trigger (`/webhook/checkout`) on `WF-07` (`workflows/wf07-checkout.json`) alongside `Execute Workflow Trigger`, add tier-price lookup (`100g`/`200g`/`1kg`), allow negative group `chat_id`s, and attach an inline `cancel:{order_id}` button on `Send QRIS Photo` (`<= 25` nodes, `active: false` in git).

## 2. Architecture & Contracts

- **Internal Webhook (`/webhook/checkout`):**
  - Protected by `X-Internal-Secret` (validated via `crypto.timingSafeEqual` against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET`; returns `401` on mismatch, `200`/`4xx` JSON ack).
  - Blocked from public `cloudflared` ingress (reachable only on `rkb_internal` from `bot/`).
- **Tier Pricing (`Validate & Reserve Stock`):**
  - Resolves price from `harga_100g_idr` when `qty_kg === "0.1"`, `harga_200g_idr` when `qty_kg === "0.2"`, and `harga_1kg_idr` (pro-rated by `qtyGrams / 1000`) otherwise, falling back cleanly across `cache:katalog_kopi` envelope items (e.g., `RKB-DRP-ASSORT` with `harga_1kg_idr: null`).
- **Group `chat_id` & Cancel Button:**
  - Accept any non-zero safe integer `chat_id` (`Number.isSafeInteger(chatId) && chatId !== 0`) in `Validate & Reserve Stock`, `Can Notify Stock Error?`, `Can Notify Rollback?`, and `Compensate Rollback Order`.
  - Include `reply_markup: JSON.stringify({ inline_keyboard: [[{ text: "❌ Batalkan Pesanan", callback_data: "cancel:" + orderId }]] })` in `Send QRIS Photo` (`multipart/form-data`, `<= 64` bytes `callback_data`).
