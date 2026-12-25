---
id: TECH-026
title: "Wire dispatchSettlementWebhook in email-ingest Worker and Add env.preprod"
category: technical-spec
status: accepted
domain: "settlement-matching"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-114"]
supersedes: []
---

# TECH-026: Wire `dispatchSettlementWebhook` in `email-ingest` Worker and Add `env.preprod`

## 1. Decision

Invoke `dispatchSettlementWebhook(env, payload, traceId)` inside `handleSettlementEmail` in `workers/src/email-ingest/handler.ts`, cover dispatch + error paths with unit tests, and add `env.preprod` to `workers/src/email-ingest/wrangler.jsonc`.

## 2. Architecture & Contracts

- In `handleSettlementEmail` (`workers/src/email-ingest/handler.ts`), after `parseSettlementEmail` succeeds, call `await dispatchSettlementWebhook(env, payload, traceId)` and include the dispatch outcome in the structured audit log (never logging `SETTLEMENT_SECRET` or raw email PII).
- Add `env.preprod` (`workers_dev: true`) to `workers/src/email-ingest/wrangler.jsonc` matching `qris/wrangler.jsonc` and `pdf/wrangler.jsonc`.
- Live Cloudflare Email Routing deployment in preprod remains optional/out-of-scope.
