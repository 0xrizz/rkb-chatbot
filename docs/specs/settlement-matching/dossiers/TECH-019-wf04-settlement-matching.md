---
id: TECH-019
title: "WF-04 Settlement Matching, MacroDroid POS, Pesanan_B2B Dual-Column & Fast-ACK"
status: accepted
feature_slug: settlement-matching
last_updated: 2026-12-25
supersedes: [TECH-009, TECH-016, TECH-017, TECH-041, TECH-055]
---

# TECH-019: `WF-04` Settlement Matching, MacroDroid POS, `Pesanan_B2B` Dual-Column & Fast-ACK

> **[One-Way Door]:** Governs `workflows/wf04-settlement.json`, `scripts/lua/**`, and `docker-compose.{prod,preprod}.yml` runner contract (`ONE_WAY_DOOR_GLOBS`).

## 1. Context, Scope & Non-Goals

- **Context:** Consolidates `WF-04` atomic Redis Lua CAS & silent-drop (`TECH-009`), MacroDroid real-time POS ingress & `ADMIN_CHAT_ID` `/settle` fallback (`TECH-016`), `Pesanan_B2B` dual-column `PAID` update & `WF-05` handoff (`TECH-017`), Fast-ACK `< 2,000 ms` & `30000 ms` E2E SLA (`TECH-041`), and production cutover (`TECH-055`).
- **Live Code Drift Resolved:**
  - Webhook path is **`POST /webhook/settlement-matching`** (resolving `/webhook/settlement` typo in former `TECH-017`).
  - Secret env var is **`$env.SETTLEMENT_SECRET`** (resolving `$env.RKB_SETTLEMENT_SECRET` in former `TECH-016`).
  - Task runner mode is **`N8N_RUNNERS_MODE=external`** with `n8n-runners:3.6.8` per `prod-runtime` `TECH-017` (resolving stale `N8N_RUNNERS_ENABLED=true` in former `TECH-041`/`TECH-055`).
- **Explicit Non-Goals:**
  - **Auto-Refunds:** Unmatched, duplicate, or `EXPIRED` settlements emit an audit log with `auto_refund: false` and return `HTTP 200`.
  - **Google Sheets Reads During Matching:** Matching runs strictly in O(1) via Redis `pending_nominal:{amount_paid}`.
  - **Modifying `docs/guide/`:** Deferred outside this contract.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Merchant POS (Untrusted)"]
        MACRO["Android POS (MacroDroid: sp-{trx_id})"]
        TG_ADMIN["Telegram Admin (ADMIN_CHAT_ID: /settle)"]
        EMAIL_W["rkb-email-ingest-worker (TECH-020)"]
        CF["Cloudflare Tunnel (n8n.rkb-chatbot-hobby.my.id)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n :5678, WF-04)"]
        VERIFY["Verify Secret ($env.SETTLEMENT_SECRET, SHA-256 timingSafeEqual)"]
        ACK["Respond 200 Settlement (< 2000 ms Fast-ACK)"]
        SHEETS["Update Pesanan_B2B (status & status_pesanan = PAID)"]
        WF05["Execute WF-05 Delivery (POST /webhook/delivery)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 (Lua CAS + idemp:settle)")]
    end

    MACRO --> CF
    TG_ADMIN --> CF
    EMAIL_W --> CF
    CF -->|"POST /webhook/settlement-matching"| VERIFY
    VERIFY -->|"Atomic Lua CAS"| REDIS
    VERIFY -->|"Is Paid Outcome? (true)"| ACK
    VERIFY -->|"Parallel async branch"| SHEETS --> WF05
```

## 2. Boundary Interfaces & Workflow Contract

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` | Inbound | HTTPS + `x-settlement-secret` (`$env.SETTLEMENT_SECRET`, SHA-256 `timingSafeEqual`) | `< 2,000 ms` Fast-ACK (`executionTimeout: 45`) | `idemp:settle:{settlement_ref_id}` (`EX 86400`) |
| `Execute Settlement Lua CAS` | Internal (`WF-04 -> Redis`) | RESP (`$env.REDIS_HOST \|\| 'rkb-redis':6379`) | `< 250 ms` | `pending_nominal:{amount_paid}` + `order:{id}:status` |
| `Update Pesanan_B2B PAID` | Async (`WF-04 -> Sheets`) | Google SA (`googleApi`, `$env.PESANAN_B2B_DOC_ID`, `maxTries: 3`) | Non-blocking post-ACK | `order_id` |
| `Execute WF-05 Delivery` | Async (`WF-04 -> WF-05`) | `POST ($env.N8N_BASE_URL \|\| 'http://127.0.0.1:5678') + '/webhook/delivery'` with `X-Internal-Secret: $env.INTERNAL_WEBHOOK_SECRET \|\| $env.SETTLEMENT_SECRET` | `<= 40 s` post-ACK | `order_id` (`outcome === "paid"` only) |

- **Workflow Governance:** `workflows/wf04-settlement.json` stays `<= 25` nodes (`15` nodes) and `active: false` in git.
- **No `sender_domain` Allowlist Block on `WF-04`:** Defaults to `'unknown'` so `macrodroid.shopeepartner`, `admin.manual`, and email-ingest payloads all pass.

## 3. Ingress Sources & Normalization

1. **MacroDroid Android POS (`docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro`):**
   - Matches Shopee Partner notification `Pembayaran sebesar Rp([\d.,]+) telah diterima pada transaksi (\d+)\.`.
   - Strips trailing `,00` fractional cents (if present) and all `.`/`,` separators to yield positive safe integer `amount_paid` (e.g., `Rp15.250,00` -> `15250`).
   - Sets `settlement_ref_id: "sp-{trx_id}"` and `sender_domain: "macrodroid.shopeepartner"`.
   - Targets production URL **`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`** (zero `staging.rkb-chatbot-hobby.my.id` or `.env.preprod` leakage).
2. **`ADMIN_CHAT_ID` Manual Fallback (`/settle <order_id>`):**
   - Gated strictly to `$env.RKB_ADMIN_CHAT_ID` in `WF-01` -> `WF-02`.
   - Invokes `WF-04` with `settlement_ref_id: "admin-{order_id}"`, `sender_domain: "admin.manual"`, integer `amount_paid`, and `x-settlement-secret: $env.SETTLEMENT_SECRET`.
   - Concurrent delayed `sp-{trx_id}` retry sees missing `pending_nominal:{amount_paid}` and silently drops (`HTTP 200`, `auto_refund: false`).
3. **Email Ingest Worker:** See `TECH-020`.

## 4. Atomic Redis Lua CAS, Fast-ACK & `Pesanan_B2B` Dual-Column

- **Redis Keyspace:**
  - `idemp:settle:{settlement_ref_id}` -> `SET ... NX EX 86400` (24-hour deduplication).
  - `pending_nominal:{amount_paid}` -> `{ order_id, subtotal_idr, unique_code, expires_at }`, deleted atomically on match.
  - `order:{order_id}:status` -> `PENDING_PAYMENT -> PAID` (`PAID`, `CANCELLED`, `EXPIRED` are terminal; `EXPIRED` never transitions to `PAID`).
  - `active_codes:{subtotal_idr}` -> Score-guarded `ZREM` releases unique payment code on `PAID`.
- **Fast-ACK Fan-Out:** Immediately after `Is Paid Outcome?` (`true`), `WF-04` fans out in parallel to:
  1. `Respond 200 Settlement` (`< 2,000 ms` ACK to caller).
  2. `Update Pesanan_B2B PAID` (`onError: "continueErrorOutput"`, `retryOnFail: true`, `maxTries: 3`) -> `Execute WF-05 Delivery`.
- **Dual-Column `Pesanan_B2B` Update:** Verified headers are `["order_id", "status", "status_pesanan", "settlement_ref_id", "amount_paid", "chat_id", "items_summary", "created_at"]`. `WF-04` writes **both** `status: "PAID"` and `status_pesanan: "PAID"` matched by `order_id` to prevent split-brain with `WF-06`.
- **Silent Drop:** Duplicate ref, missing `pending_nominal`, `EXPIRED`, or `CANCELLED` routes to `Record Silent Drop Audit` (`auto_refund: false`) and returns `HTTP 200`.
- **Runner Stability & E2E SLA:** Cross-references `prod-runtime` `TECH-017` (`N8N_RUNNERS_MODE=external` + `n8n-runners:3.6.8`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, `N8N_RUNNERS_MAX_CONCURRENCY=5`). `tests/e2e/rkb-preprod-e2e.test.ts` sets explicit `30000 ms` per-test timeouts on live preprod groups.

## 5. Deterministic Error Codes & Security Controls

| Code | HTTP | Retryable? | Behavior |
| :--- | :--- | :--- | :--- |
| `RKB_SETTLEMENT_UNAUTHORIZED` | `401` | No | Missing/invalid `x-settlement-secret`; zero Redis mutation; secret never echoed |
| `RKB_SETTLEMENT_INVALID_BODY` | `400` | No | Non-integer `amount_paid` or missing `settlement_ref_id` |
| `RKB_SETTLEMENT_SILENT_DROP` | `200` | No | Duplicate, unmatched, `EXPIRED`, or `CANCELLED`; audit logged; `auto_refund: false` |
| `RKB_REDIS_UNAVAILABLE` | `503` | Yes | Safe to retry with same `settlement_ref_id` |

## 6. Normative Invariants & Verification Matrix

| ID | Normative Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **STL-INV-01** | `WF-04` (`POST /webhook/settlement-matching`) MUST authenticate `x-settlement-secret` via SHA-256 `crypto.timingSafeEqual` against `$env.SETTLEMENT_SECRET`, stay `<= 25` nodes, and keep `active: false` in git. | `L0` (`validate:workflows:deep`) + `L2` (`workflows/tests/settlement.test.ts`) |
| **STL-INV-02** | `WF-04` MUST deduplicate `idemp:settle:{ref}` (`EX 86400`), match `pending_nominal:{amount_paid}` in O(1), transition `PENDING_PAYMENT -> PAID` atomically via Lua CAS, and `ZREM active_codes:{subtotal}`. | `L3` Redis Lua (`16379`) |
| **STL-INV-03** | Unmatched, duplicate, `EXPIRED`, or `CANCELLED` settlements MUST log an audit entry (`auto_refund: false`) and return `HTTP 200`. | `L2`/`L3` (`workflows/tests/settlement.test.ts`) |
| **STL-INV-04** | `WF-04` MUST invoke `Respond 200 Settlement` in parallel immediately after `Is Paid Outcome?` (`true`) for `< 2,000 ms` Fast-ACK before async `Update Pesanan_B2B PAID` and `Execute WF-05 Delivery`. | `L2` (`workflows/tests/settlement.test.ts`) + `L4` (`30000 ms` E2E SLA) |
| **STL-INV-05** | `Update Pesanan_B2B PAID` MUST write both `status: "PAID"` and `status_pesanan: "PAID"` matched by `order_id`, and `WF-05` handoff MUST run only on `outcome === "paid"`. | `L1`/`L2` (`workflows/tests/settlement.test.ts`) |
| **STL-INV-06** | MacroDroid payloads MUST normalize Indonesian currency to positive integer `amount_paid`, use `sp-{trx_id}` / `macrodroid.shopeepartner`, and `rkb-qris-settlement.macro` MUST target `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` with zero staging URLs. | `L1` (`workers/tests/email-ingest.test.ts`) |
| **STL-INV-07** | Manual `/settle` MUST be restricted to `ADMIN_CHAT_ID` (`admin-{order_id}`, `admin.manual`) and MUST NOT double-invoice against delayed `sp-{trx_id}` retries. | `L2` + `L3` Redis Lua (`16379`) |
