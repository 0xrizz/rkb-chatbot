# TECH-026: Wire `dispatchSettlementWebhook` in `email-ingest` Worker and Add `env.preprod`

- **Issue:** `RKB-114`
- **Feature:** `settlement-matching` (`.scratch/settlement-matching/spec.draft.md`)
- **Status:** Accepted (Staging)

## 1. Decision

Invoke `dispatchSettlementWebhook(env, payload, traceId)` inside `handleSettlementEmail` in `workers/src/email-ingest/handler.ts`, cover dispatch + error paths with unit tests, and add `env.preprod` to `workers/src/email-ingest/wrangler.jsonc`.

## 2. Architecture & Contracts

- In `handleSettlementEmail` (`workers/src/email-ingest/handler.ts`), after `parseSettlementEmail` succeeds, call `await dispatchSettlementWebhook(env, payload, traceId)` and include the dispatch outcome in the structured audit log (never logging `SETTLEMENT_SECRET` or raw email PII).
- Add `env.preprod` (`workers_dev: true`) to `workers/src/email-ingest/wrangler.jsonc` matching `qris/wrangler.jsonc` and `pdf/wrangler.jsonc`.
- Live Cloudflare Email Routing deployment in preprod remains optional/out-of-scope.
