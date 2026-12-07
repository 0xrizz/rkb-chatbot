# Runbook: End-of-Day (EOD) Settlement Reconciliation

Operational runbook for reconciling real-time MacroDroid POS webhooks (`ADR-0002`), Telegram Admin `/settle` confirmations, and deferred `rkb-email-ingest-worker` EOD ShopeePay/Airpay summary emails.

---

## 1. Normal Real-Time Settlement Flow

1. Customer scans Dynamic QRIS (`total = subtotal + k`, `TTL = 1800 s`).
2. Merchant Android POS receives the Shopee Partner push notification and forwards `POST /webhook/settlement-matching` with `settlement_ref_id: "sp-{trx_id}"`, `amount_paid`, and `sender_domain: "macrodroid.shopeepartner"`.
3. `WF-04` matches `pending_nominal:{amount_paid}`, transitions `order:{order_id}:status` to `PAID` in Redis, returns a `< 2,000 ms` Fast-ACK `HTTP 200` (`code: "RKB_SETTLEMENT_PAID"`), updates both `status` and `status_pesanan` to `"PAID"` in `Pesanan_B2B`, and triggers `WF-05` to deliver the A4 `LUNAS` PDF invoice.

---

## 2. Manual Settlement Fallback (`ADMIN_CHAT_ID`)

If the Android POS phone is offline or MacroDroid fails before the 30-minute `WF-06` expiry:

1. Check `/Download/rkb-macrodroid-errors.log` on the Android POS phone for failed `HTTP != 200` attempts.
2. Verify the incoming payment in Shopee Partner history (`trx_id` and exact `Rp` nominal).
3. If the order is still `PENDING_PAYMENT`, confirm it using either:
   - **Telegram Admin `/settle` command** (from `ADMIN_CHAT_ID`), which triggers `WF-04` with `settlement_ref_id: "admin-{order_id}"` and `sender_domain: "admin.manual"`.
   - **Direct `curl` replay** from an authorised operator terminal:
     ```bash
     curl -i -X POST "https://<your-tunnel-domain>/webhook/settlement-matching" \
       -H "Content-Type: application/json" \
       -H "X-Settlement-Secret: ${SETTLEMENT_SECRET}" \
       -d '{"settlement_ref_id":"sp-<TRX_ID>","amount_paid":<EXACT_INTEGER_IDR>,"sender_domain":"operator.manual"}'
     ```
4. Confirm `WF-05` delivers the `LUNAS` PDF invoice to the customer's Telegram chat and email.

---

## 3. End-of-Day (EOD) Reconciliation Checklist

At close of business (`Asia/Jakarta`):

1. **Compare `Pesanan_B2B` vs Shopee Partner Settlement Summary:**
   - Filter `Pesanan_B2B` for today's `PAID` orders (`status` / `status_pesanan`) and sum `total_tagihan_idr`.
   - Compare against the daily ShopeePay/Airpay EOD settlement email or merchant portal total.
2. **Audit Unmatched / Expired Orders:**
   - Check `n8n` execution logs for `WF-04` silent drops (`HTTP 200` with `auto_refund: false` on unmatched, duplicate, or `EXPIRED` `amount_paid`).
   - If a customer paid *after* the 30-minute `WF-06` expiry sweep marked the order `EXPIRED`, coordinate a manual refund or fresh order with the barista/admin.
3. **Verify `email-ingest` (if enabled for EOD):**
   - Check Cloudflare Workers logs (`bunx wrangler tail --env preprod --config src/email-ingest/wrangler.jsonc`) for `rkb-email-ingest-worker-preprod` to confirm `ALLOWED_SENDER_DOMAINS` (`shopee.co.id,shopeepay.co.id,airpay.co.id`) parsed cleanly within the `512 KB` (`524288` bytes) limit.
