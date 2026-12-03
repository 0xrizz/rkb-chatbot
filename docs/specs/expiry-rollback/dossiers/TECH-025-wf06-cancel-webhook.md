# TECH-025: WF-06 Internal Cancel Webhook and Negative Group `chat_id` Support

- **Issue:** `RKB-113`
- **Feature:** `expiry-rollback` (`.scratch/expiry-rollback/spec.draft.md`)
- **Status:** Accepted (Staging)

## 1. Decision

Add an authenticated internal `Webhook` trigger (`/webhook/cancel-order`) on `WF-06` (`workflows/wf06-expiry-rollback.json`) so `bot/` (`grammY`) can trigger manual order cancellation (`/batal`, `cancel:{order_id}`), and allow non-zero negative group `chat_id`s (`<= 25` nodes, `active: false` in git).

## 2. Architecture & Contracts

- **Internal Webhook (`/webhook/cancel-order`):**
  - Validates `X-Internal-Secret` against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET` using `crypto.timingSafeEqual`; rejects unauthorized callers (`401`).
  - Normalizes `{ order_id, chat_id, target_status: "CANCELLED", reason: "user_cancelled", callback_query_id? }` into `Scan Pending Expiry ZSET` / `Execute Atomic Rollback`.
  - Blocked from public `cloudflared` ingress (reachable only on `rkb_internal`).
- **Group `chat_id`:**
  - `wf06-valid-chat-id` (`Valid Chat ID?`) checks `Number.isSafeInteger($json.chat_id) && $json.chat_id !== 0` (matching `WF-01`, `WF-02`, `WF-05`).
