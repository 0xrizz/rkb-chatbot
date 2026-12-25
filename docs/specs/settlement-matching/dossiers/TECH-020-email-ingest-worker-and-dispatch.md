---
id: TECH-020
title: "Email Ingest Worker (postal-mime), EOD Audit Logging & Webhook Dispatch"
status: accepted
feature_slug: settlement-matching
last_updated: 2026-12-25
supersedes: [TECH-009, TECH-016, TECH-026, TECH-055]
---

# TECH-020: Email Ingest Worker (`postal-mime`), EOD Audit Logging & Webhook Dispatch

> **[One-Way Door]:** Governs `workers/src/email-ingest/handler.ts` and `workers/src/email-ingest/wrangler.jsonc` (`ONE_WAY_DOOR_GLOBS`).

## 1. Context, Scope & `ADR-0002` Reconciliation

- **Context:** Consolidates the Cloudflare Email Routing Worker (`postal-mime`, `<= 512 KB`, SMTP envelope allowlist, silent drop) from `TECH-009`, EOD audit note from `TECH-016`, `dispatchSettlementWebhook` wiring & `env.preprod` from `TECH-026`, and production `rkb-email-ingest-worker` Wrangler config from `TECH-055`.
- **Contradiction Reconciled Against Live Code (`workers/src/email-ingest/handler.ts:298-302`):**
  - Former `TECH-016` (2026-12-02) stated `workers/src/email-ingest` MUST NOT dispatch to `WF-04`, citing Airpay's 1x/day EOD email cadence (`ADR-0002`).
  - Former `TECH-026` (2026-12-03) subsequently re-wired `dispatchSettlementWebhook`.
  - **Actual Live Behavior:** `handleSettlementEmail` calls `await dispatchSettlementWebhook(env, payload, traceId, options)` **AND** emits a structured audit log with `event: "email_ingest_eod_audit"` (`mode: "eod_audit"`).
  - **Operator Decision Callout (`ADR-0002`):** Because `WF-04` Lua CAS deduplicates `idemp:settle:{ref}` (`EX 86400`) and silently drops unmatched/expired nominals (`HTTP 200`, `auto_refund: false`), live active dispatch is safe against double-invoicing. Switching to pure audit-only mode (no `WF-04` POST) remains an explicit operator policy choice if desired under `ADR-0002`.

```mermaid
flowchart LR
    ACQ["ShopeePay / Airpay SMTP -> settlement@rkb-chatbot-hobby.my.id"] --> EW["rkb-email-ingest-worker (postal-mime <= 512 KB)"]
    EW -->|"Invalid sender / oversize / MIME limit"| DROP["Silent Drop (no message.setReject)"]
    EW -->|"Valid parsed settlement"| DISPATCH["dispatchSettlementWebhook (POST + x-settlement-secret)"]
    EW -->|"Structured log"| AUDIT["event: email_ingest_eod_audit (mode: eod_audit)"]
    DISPATCH -->|"HTTPS"| WF04["WF-04 POST /webhook/settlement-matching (TECH-019)"]
```

## 2. Guardrails & Parsing Contracts (`workers/src/email-ingest/handler.ts`)

- **SMTP Envelope Allowlist:** Validate `message.from` domain against `env.ALLOWED_SENDER_DOMAINS` (`"shopee.co.id,shopeepay.co.id,airpay.co.id"`). On mismatch: emit structured JSON log and `return` (Silent Drop — **NEVER** call `message.setReject(...)`, avoiding backscatter bounces).
- **Size Bound:** Enforce `message.rawSize > 0 && message.rawSize <= 524288` (`512 KB`). Buffer `message.raw` once via `await new Response(message.raw).arrayBuffer()`.
- **`postal-mime` Limits:**
  - `maxNestingDepth: 16`
  - `maxHeadersSize: 64 * 1024` (`64 KB`)
  - `maxPartCount: 32`
  - `maxForwardedAddresses: 8`
  - Catch `EMAXNESTINGDEPTH`, `EMAXHEADERSIZE`, `EMAXPARTCOUNT`, `EMAXFORWARDEDADDRESSES`, log structured JSON error, and Silent Drop.
- **Dispatch & Audit Logging:**
  - Call `await dispatchSettlementWebhook(env, payload, traceId, options)` targeting `env.SETTLEMENT_WEBHOOK_URL` (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`) with `x-settlement-secret: env.SETTLEMENT_SECRET`.
  - Log structured JSON with `event: "email_ingest_eod_audit"`, `mode: "eod_audit"`, `traceId`, `settlement_ref_id`, `amount_paid`, `sender_domain`, and dispatch outcome.
  - **Never** log `SETTLEMENT_SECRET` or raw email body/PII.
  - Never destructure `ctx` when invoking `ctx.waitUntil(...)`.

## 3. Production & Preprod Wrangler Contract (`workers/src/email-ingest/wrangler.jsonc`)

- Top-level production:
  - `name: "rkb-email-ingest-worker"`
  - `workers_dev: false`
  - `observability.enabled: true`
  - `vars.ALLOWED_SENDER_DOMAINS: "shopee.co.id,shopeepay.co.id,airpay.co.id"`
  - Zero literal secrets (`SETTLEMENT_SECRET` and `SETTLEMENT_WEBHOOK_URL` bound exclusively via `wrangler secret put`).
  - Bound to Cloudflare Email Routing address `settlement@rkb-chatbot-hobby.my.id`.
- `env.preprod`:
  - `name: "rkb-email-ingest-worker-preprod"`
  - `workers_dev: true`

## 4. Security & STRIDE Controls

- **Spoofing:** Checks SMTP envelope `message.from` (not spoofable MIME `From:`) against `ALLOWED_SENDER_DOMAINS`; sends `x-settlement-secret` to `WF-04`.
- **Denial of Service:** Hard `512 KB` rawSize limit + `postal-mime` depth/header/part/forward limits prevent V8 isolate OOM; Silent Drop prevents backscatter storms.
- **Info Disclosure:** Logs metadata only (no raw email body, no secret values); top-level `workers_dev: false` disables unrouted `*.workers.dev` exposure.
- **Elevation of Privilege:** Zero direct Redis or Google Sheets access from the Worker.

## 5. Normative Invariants & Verification Matrix

| ID | Normative Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **STL-INV-08** | `handleSettlementEmail` MUST validate SMTP envelope `message.from` against `ALLOWED_SENDER_DOMAINS`, enforce `0 < rawSize <= 524288` and `postal-mime` bounds (`16`, `64 KB`, `32`, `8`), and Silent Drop without `message.setReject`. | `L1` (`workers/tests/email-ingest.test.ts`) |
| **STL-INV-09** | After `parseSettlementEmail`, `handleSettlementEmail` MUST invoke `dispatchSettlementWebhook(env, payload, traceId, options)` and emit structured `event: "email_ingest_eod_audit"` (`mode: "eod_audit"`) without logging `SETTLEMENT_SECRET` or raw email PII. | `L1` (`workers/tests/email-ingest.test.ts`) |
| **STL-INV-10** | `workers/src/email-ingest/wrangler.jsonc` MUST set top-level `name: "rkb-email-ingest-worker"`, `workers_dev: false`, preserve `env.preprod` (`workers_dev: true`), and contain zero literal secrets. | `L0` (`edge/cli.ts check`) + `L1` (`workers/tests/prod-wrangler-config.test.ts`) |
