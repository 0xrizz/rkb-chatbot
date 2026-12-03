---
id: ADR-0002
title: MacroDroid Direct Real-Time Settlement and Email-Ingest EOD Deferral
date: "2026-12-02"
status: accepted
supersedes: []
superseded_by: []
prd_ref: RFC-RKB-BOT-2026-V1
bounded_contexts:
  - SettlementReconciliation
---

# 2. MacroDroid Direct Real-Time Settlement and Email-Ingest EOD Deferral

Date: 2026-12-02

## Status

Accepted

## Context

`RFC-RKB-BOT-2026-V1` (`US-02`) requires `rkb-chatbot` to mark dynamic QRIS orders as `PAID` within 3 seconds of payment so customers receive their A4 PDF invoice immediately and before the 30-minute (`1800 s`) `WF-06` order expiry sweep releases inventory and unique payment codes.

The initial architecture (`TECH-009` in [docs/specs/settlement-matching/spec.md](file:///home/rizz/dev/rkb-chatbot/docs/specs/settlement-matching/spec.md)) assumed ShopeePay / Airpay would deliver per-transaction settlement emails in real time through Cloudflare Email Routing (`workers/src/email-ingest`). Live merchant testing on 2026-12-02 falsified this assumption: Airpay Shopee Partner batches transaction notifications into a **single end-of-day (EOD) summary email** sent once per day. Consequently, relying on email as the primary trigger causes every active order to auto-expire in `WF-06` after 30 minutes.

Meanwhile, the Shopee Partner Android application emits immediate push notifications per transaction in a deterministic format:
`Pembayaran sebesar Rp101 telah diterima pada transaksi 159380436468094081.`

## Decision

1. **Direct MacroDroid-to-Server Real-Time Settlement**: Configure MacroDroid on a dedicated Android POS device to capture Shopee Partner push notifications, extract the integer amount (`amount_paid`) and official transaction ID (`sp-{trx_id}` as `settlement_ref_id`), and `HTTP POST` directly to the n8n server (`POST /webhook/settlement-matching` on `WF-04` via Cloudflare Tunnel), bypassing Cloudflare `email-ingest` for real-time settlement.
2. **Authentication & `sender_domain` Logging**: Authenticate direct MacroDroid requests using the existing `x-settlement-secret` header (32-byte random hex verified via `crypto.timingSafeEqual` in `WF-04`) and log `sender_domain` (for example `"macrodroid.shopeepartner"`) as-is in `Pesanan_B2B` / audit logs without enforcing a strict `sender_domain` allowlist that could block staging tests.
3. **Defer `email-ingest` Pre-Production Deployment**: Decouple `workers/src/email-ingest` from real-time `WF-04` invoicing and defer its `env.preprod` deployment (`BOT-16`) so Pre-Production focuses on the direct MacroDroid -> `WF-04` path. `email-ingest` remains in the repository for future EOD audit/reconciliation.
4. **Telegram Admin Manual Fallback**: Add an `ADMIN_CHAT_ID`-restricted manual confirmation fallback in Telegram so an operator can settle an order before the 30-minute `WF-06` expiry if the Android POS phone is offline.

## Consequences

- **Positive**: Preserves the `< 3 s` `US-02` settlement SLA, reuses `WF-04` (`POST /webhook/settlement-matching`) and Redis Lua CAS (`alloc_paycode.lua`, `rollback_order.lua`) without replacing the payment provider, and keeps Pre-Production lean by avoiding unnecessary `email-ingest` Worker deployment.
- **Negative / Operational**: Real-time automated settlement depends on the dedicated Android POS phone staying powered, connected, and exempt from Android battery optimization (mitigated by the `ADMIN_CHAT_ID` manual fallback). Regex extraction depends on Shopee Partner preserving its notification text format.
- **Governance**: Updates [docs/PRD.md](file:///home/rizz/dev/rkb-chatbot/docs/PRD.md) to `v1.1.0` and governs `BOT-16` and `BOT-21` under `.scratch/settlement-matching/issues/`.
