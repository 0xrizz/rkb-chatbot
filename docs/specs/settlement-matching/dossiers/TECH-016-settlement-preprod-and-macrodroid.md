---
id: TECH-016
title: "Real-Time MacroDroid Settlement, Email-Ingest EOD Decoupling, and WF-04 Pre-Prod Parameterization"
category: technical-spec
status: accepted
domain: "settlement-matching"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-16", "BOT-21"]
supersedes: []
---

# TECH-016: Real-Time MacroDroid Settlement, Email-Ingest EOD Decoupling, and WF-04 Pre-Prod Parameterization

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Real-time QRIS payment settlement matching (`WF-04`), Android POS MacroDroid push-notification ingress, `ADMIN_CHAT_ID` manual settlement fallback, `workers/src/email-ingest` EOD audit decoupling, and pre-production `$env.*` parameterization, governed by `BOT-16`, `BOT-21`, and `ADR-0002`.
  - Brownfield constraint: Live merchant testing on 2026-12-02 falsified real-time Airpay Shopee Partner emails (Airpay sends a single End-of-Day summary email once per day), which would cause active orders to hit the 30-minute (`1800 s`) `WF-06` expiry before settlement. Shopee Partner Android push notifications arrive immediately (`Pembayaran sebesar Rp101 telah diterima pada transaksi 159380436468094081.`).
  - `workflows/wf04-settlement.json` currently has 13 nodes (`<= 25` budget, `active: false`), validates `x-settlement-secret` via SHA-256 + `crypto.timingSafeEqual`, executes Redis Lua CAS, and updates `Pesanan_B2B`, but hardcodes `'RKB_SETTLEMENT_SECRET'`, `'rkb-redis'`, and `"PESANAN_B2B_DOC_ID"` without Google Sheets credentials or a `WF-05` `executeWorkflow` handoff.
  - Touches `workflows/**` and `workers/**`, which are **One-Way Door** paths requiring explicit `[One-Way Door]` human approval before Stage 4 execution.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying Redis Lua CAS scripts (`scripts/lua/**`) or `WF-06` 30-minute TTL:** Excluded because existing atomic Lua CAS (`pending_nominal:{amountPaid}`, `order:{order_id}:status`, `active_codes:{subtotal}`) already prevents double-invoicing.
  - **Deploying `workers/src/email-ingest` to `env.preprod` now:** Deferred per `ADR-0002` to future EOD audit/reconciliation work so pre-production focuses on MacroDroid -> `WF-04` real-time settlement.
  - **Building an Android APK:** Excluded; MacroDroid macro configuration is an operational POS contract consuming the `WF-04` webhook.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Merchant POS (Untrusted)"]
        POS["Android POS (Shopee Partner + MacroDroid)"]
        TG_ADMIN["Telegram Admin (ADMIN_CHAT_ID)"]
        CF["Cloudflare Tunnel (cloudflared)"]
        EMAIL_EOD["workers/src/email-ingest (Deferred EOD Audit)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (:5678)"]
        WF01["WF-01 Pola A Ingress (< 50 ms)"]
        WF02["WF-02 Intake (Admin /settle Route)"]
        WF04["WF-04 Settlement Matching (POST /webhook/settlement-matching)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        SHEETS["Google Sheets (Pesanan_B2B SA Credential)"]
        WF05["WF-05 Multi-Channel Invoice Delivery"]
    end

    POS -->|"HTTPS POST + x-settlement-secret (sp-{trx_id})"| CF --> WF04
    TG_ADMIN -->|"Telegram /settle <order_id>"| CF --> WF01 --> WF02
    WF02 -->|"Execute Workflow / Internal POST (admin-{order_id})"| WF04
    EMAIL_EOD -.->|"Decoupled: EOD Audit Only (No Real-Time WF-04)"| TZ_PUBLIC
    WF04 -->|"Lua CAS (pending_nominal -> PAID)"| REDIS
    WF04 -->|"Update PAID Row"| SHEETS
    WF04 -->|"Execute WF-05 on PAID"| WF05
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **`US-02` `< 3 s` Real-Time Settlement SLA:** Payment notification to `PAID` transition and `WF-05` invoice trigger MUST complete within 3 seconds under normal POS connectivity.
  2. **Zero Double-Invoicing & Replay Safety:** Concurrent or retried MacroDroid (`sp-{trx_id}`), Admin manual (`admin-{order_id}`), and late EOD email payloads MUST NOT double-settle or double-invoice an order.
  3. **Secret Hygiene & Pre-Prod Parity:** `workflows/wf04-settlement.json` MUST parameterize secrets, Redis host, and Google Sheets document/credential bindings via `$env.*` while preserving `active: false` and `<= 25` nodes.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `email-ingest` as primary trigger and hardcoded `'RKB_SETTLEMENT_SECRET'` in `WF-04` | Zero edits | Fails `< 3 s` SLA (1x/day EOD email causes `WF-06` expiry) and blocks preprod | **Rejected** — fails Drivers 1 & 3 |
| **Option 1: MacroDroid -> `WF-04` + `email-ingest` EOD Decoupling + `ADMIN_CHAT_ID` Fallback + `$env.*` `WF-04`** | Route Shopee Partner regex (`sp-{trx_id}`) and `ADMIN_CHAT_ID` (`admin-{order_id}`) to parameterized `WF-04`; decouple `email-ingest` from real-time invoicing; wire `WF-05` handoff on `PAID` | Meets `< 3 s` SLA, zero double-invoicing via Lua CAS, single workflow JSON across dev/preprod | Depends on Android POS uptime (mitigated by `ADMIN_CHAT_ID` fallback) | **Accepted** — implements `ADR-0002` and resolves `BOT-16` & `BOT-21` |
| **Option 2: Extend `WF-06` Expiry TTL to 24+ Hours** | Wait for 1x/day Airpay EOD email | No Android POS MacroDroid needed | Violates `< 3 s` SLA and starves inventory for 24+ hours | **Rejected** — fails Driver 1 |

- **Decision Outcome & Consequences:**
  - *Resolved `BOT-21` `Q-01` (Blocking — MacroDroid Regex & Integer Normalization):* MacroDroid MUST match `Pembayaran sebesar Rp([\d.,]+) telah diterima pada transaksi (\d+)\.`, strip all `.` and `,` characters (or strip trailing `,00` fractional cents first if decimal comma appears, then remove `.` thousand separators) to yield a positive safe integer `amount_paid` (e.g., `Rp101` -> `101`, `Rp15.250` -> `15250`, `Rp15.250,00` -> `15250`), format `settlement_ref_id` as `"sp-{trx_id}"`, and set `sender_domain: "macrodroid.shopeepartner"`.
  - *Resolved `BOT-21` `Q-02` & `BOT-16` `Q-01` (Blocking — `email-ingest` Decoupling & Env Name):* `workers/src/email-ingest/handler.ts` currently reads `env.SETTLEMENT_WEBHOOK_URL` (not `N8N_SETTLEMENT_WEBHOOK_URL`). Per `ADR-0002`, `workers/src/email-ingest` MUST be decoupled from real-time `WF-04` invoicing by gating/removing real-time `WF-04` dispatch (recording parsed EOD summary/audit entries with `mode: "eod_audit"` without invoking `POST /webhook/settlement-matching` for live invoicing), and its `env.preprod` deployment is deferred to future EOD reconciliation (`BOT-16`). `ALLOWED_SENDER_DOMAINS` parity (`shopee.co.id,shopeepay.co.id,airpay.co.id`) is retained in `workers/src/email-ingest/wrangler.jsonc` for that future EOD audit path.
  - *Resolved `BOT-21` `Q-03` (Blocking — `ADMIN_CHAT_ID` Manual Fallback Surface & Idempotency):* Manual settlement uses the `WF-01` -> `WF-02` `/settle <order_id>` command branch (specified in `TECH-017`) gated strictly to `$env.RKB_ADMIN_CHAT_ID`. `WF-02` resolves the active `order:{order_id}:status` / nominal in Redis and invokes `WF-04` with `settlement_ref_id: "admin-{order_id}"`, `sender_domain: "admin.manual"`, integer `amount_paid`, and `x-settlement-secret: $env.RKB_SETTLEMENT_SECRET`.
  - *Resolved `BOT-21` `Q-04` (Non-Blocking — Concurrent `ADMIN_CHAT_ID` vs. MacroDroid Retry):* `WF-04` Lua CAS atomically deletes `pending_nominal:${amountPaid}` and sets `order:${order_id}:status = "PAID"` on the first winning transition. If `admin-{order_id}` settles first, a delayed MacroDroid retry (`sp-{trx_id}`) sees missing `pending_nominal:${amountPaid}` and returns `{ outcome: "unmatched_nominal", auto_refund: false }`, preventing double-invoicing.
  - *Resolved `BOT-16` `Q-02` & `Q-03` (Blocking — `WF-04` `$env.*` & `WF-05` Handoff):* `WF-04` replaces `'RKB_SETTLEMENT_SECRET'` with `$env.RKB_SETTLEMENT_SECRET` (never logged on `401`), replaces `'rkb-redis'` with `={{ $env.REDIS_HOST || 'rkb-redis' }}`, replaces `"PESANAN_B2B_DOC_ID"` with `={{ $env.PESANAN_B2B_DOC_ID }}`, binds a named Google Sheets Service Account credential (`googleApi`), and adds an `executeWorkflow` node (`WF05_DELIVERY_WORKFLOW_ID` via `$env.WF05_DELIVERY_WORKFLOW_ID`) after `Is Paid Outcome?` (`PAID`) to trigger `WF-05` invoice delivery (14 nodes total, well within `<= 25`).
  - *Reversibility / One-Way Door Classification:* **One-Way Door** (`workflows/**`, `workers/**`).

### 2.1 `[One-Way Door]` Approval & Reversibility Summary

> **[One-Way Door] Explicit Human Approval Required:** Modifying `workflows/wf04-settlement.json` and `workers/src/email-ingest/**` touches `workflows/**` and `workers/**` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT proceed until `approved_one_way_doors` on the active `ExecutionLease` includes both globs.

- **Migration Path:**
  1. Decouple `workers/src/email-ingest/handler.ts` from real-time `WF-04` invoicing (retain `parseSettlementEmail` for EOD audit; defer `env.preprod` deploy).
  2. Parameterize `workflows/wf04-settlement.json` (`$env.RKB_SETTLEMENT_SECRET`, `$env.REDIS_HOST || 'rkb-redis'`, `$env.PESANAN_B2B_DOC_ID`, Google Sheets SA credential, `WF-05` `executeWorkflow` handoff) with `active: false`.
  3. Provision `RKB_SETTLEMENT_SECRET`, `PESANAN_B2B_DOC_ID`, `WF05_DELIVERY_WORKFLOW_ID`, and `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` in pre-prod n8n `.env.preprod`.
  4. Configure MacroDroid on the dedicated Android POS with `x-settlement-secret` and `POST https://<preprod-tunnel>/webhook/settlement-matching`.
- **Rollback Path:**
  1. Disable MacroDroid HTTP action on Android POS; use `/settle <order_id>` from `ADMIN_CHAT_ID` while reverting.
  2. Run `git restore workflows/wf04-settlement.json workers/src/email-ingest/`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/settlement-matching` | Inbound (`POS / WF-02 -> WF-04`) | HTTPS + `x-settlement-secret` (`timingSafeEqual`) | `< 3 s` E2E (`US-02`) | `idemp:settle:{settlement_ref_id}` (`EX 86400`) |
| `Execute Settlement Lua CAS` | Internal (`WF-04 -> Redis`) | RESP3 (`$env.REDIS_HOST \|\| 'rkb-redis':6379`) | `< 250 ms` | `pending_nominal:{amount_paid}` + `order:{id}:status` |
| `Update Pesanan_B2B PAID` | Internal (`WF-04 -> Sheets`) | HTTPS OAuth2 SA (`googleApi`) | `< 5 s` | `order_id` row update |
| `Execute WF-05 Delivery` | Internal (`WF-04 -> WF-05`) | n8n `executeWorkflow` (`$env.WF05_DELIVERY_WORKFLOW_ID`) | Async handoff | `order_id` (`PAID` outcome only) |

- **Contract Stability:** `WF-04` preserves `POST /webhook/settlement-matching` payload compatibility (`settlement_ref_id`, `amount_paid`, `sender_domain`, `received_at_epoch`).

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `idemp:settle:{settlement_ref_id}` -> `SET ... EX 86400` inside Lua CAS (`sp-{trx_id}` for MacroDroid, `admin-{order_id}` for Admin fallback).
  - `pending_nominal:{amount_paid}` -> Deleted atomically inside Lua CAS when matched to `PENDING_PAYMENT` order within `expires_at`.
  - `order:{order_id}:status` -> Mutated atomically to `"PAID"` inside Lua CAS; `ZREM active_codes:{subtotal_idr} {unique_code}` executed in the same atomic script.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> PendingPayment: Order Reserved (1800 s TTL)
    state SettlementIngress {
        [*] --> MacroDroidMatched: Shopee Partner Regex OK
        [*] --> AdminManualMatched: ADMIN_CHAT_ID /settle
    }
    PendingPayment --> SettlementIngress: POST /webhook/settlement-matching
    SettlementIngress --> Paid: Lua CAS Match & x-settlement-secret OK
    Paid --> SheetsAndInvoice: Update Pesanan_B2B + Execute WF-05
    SettlementIngress --> UnmatchedOrDup: Missing pending_nominal or Duplicate Ref
    SettlementIngress --> Unauthorized: Invalid x-settlement-secret (401)
    SheetsAndInvoice --> [*]
    UnmatchedOrDup --> [*]
    Unauthorized --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `PendingPayment -> SettlementIngress` | `MACRODROID_PUSH` / `ADMIN_SETTLE` | `x-settlement-secret` valid (`timingSafeEqual`) & body valid | `SettlementIngress` | Enter `wf04-redis-cas` |
| `SettlementIngress -> Paid` | `LUA_CAS_MATCH` | `status === "PENDING_PAYMENT"` and `now <= expires_at` | `Paid` | `SET PAID`, `DEL pending_nominal`, `ZREM active_codes`, `SET idemp:settle EX 86400` |
| `Paid -> SheetsAndInvoice` | `OUTCOME_PAID` | `outcome === "paid"` | `SheetsAndInvoice` | Update `Pesanan_B2B` + invoke `WF-05` |
| `SettlementIngress -> UnmatchedOrDup` | `CAS_NO_MATCH` | `idemp` exists or `pending_nominal` absent (e.g., after Admin settle) | `UnmatchedOrDup` | Silent drop audit log (`auto_refund: false`); return `200` |
| `Any -> Unauthorized` | `BAD_SECRET` | `timingSafeEqual` fails | `Unauthorized` | Return `401` (`RKB_SETTLEMENT_UNAUTHORIZED`) without logging secret |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-016-settlement-webhook.json",
  "title": "SettlementWebhookPayload",
  "$defs": {
    "SenderDomain": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128,
      "examples": ["macrodroid.shopeepartner", "admin.manual", "airpay.co.id"]
    },
    "SettlementRefId": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128,
      "pattern": "^(sp-\\d+|admin-[A-Za-z0-9_-]+|[A-Za-z0-9._:-]+)$"
    }
  },
  "type": "object",
  "properties": {
    "settlement_ref_id": { "$ref": "#/$defs/SettlementRefId" },
    "amount_paid": { "type": "integer", "minimum": 1, "maximum": 9007199254740991 },
    "sender_domain": { "$ref": "#/$defs/SenderDomain" },
    "received_at_epoch": { "type": "integer", "minimum": 1 }
  },
  "required": ["settlement_ref_id", "amount_paid"],
  "unevaluatedProperties": false
}
```

```typescript
export type SettlementSenderDomain =
  | "macrodroid.shopeepartner"
  | "admin.manual"
  | (string & {});

export interface SettlementWebhookPayload {
  readonly settlement_ref_id: `sp-${string}` | `admin-${string}` | string;
  readonly amount_paid: number; // positive safe integer (Rp separators stripped)
  readonly sender_domain?: SettlementSenderDomain;
  readonly received_at_epoch?: number;
}

export interface EmailIngestEodAuditRecord {
  readonly mode: "eod_audit";
  readonly settlement_ref_id: string;
  readonly amount_paid: number;
  readonly sender_domain: string;
  readonly received_at_epoch: number;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Android POS / MacroDroid | Device offline / battery-killed | Real-time push missed | Order still `PENDING_PAYMENT` | Operator triggers `ADMIN_CHAT_ID` `/settle <order_id>` before `1800 s` `WF-06` expiry |
| MacroDroid Regex | Thousand separator (`Rp15.250`) parsed as float | `WF-04` rejects non-integer `400` | `400` response in MacroDroid log | Strip `,00` fractional suffix + all `.` / `,` separators before casting integer |
| Google Sheets `Pesanan_B2B` | OAuth2 / `429` / `5xx` error | Sheet row not updated | `wf04-sheets-error-audit` | Redis `PAID` state preserved; `WF-05` still delivers invoice; error recorded |
| `email-ingest` EOD Email | Late EOD email arrives | Would double-trigger `WF-04` if coupled | Unit/contract test | `email-ingest` decoupled from real-time `WF-04` invoicing; `eod_audit` only |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_SETTLEMENT_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Fix `x-settlement-secret` header; do not retry |
| `RKB_SETTLEMENT_INVALID_BODY` | `400` | No (`4xx`) | Safe; no state mutated | Fix integer `amount_paid` or `settlement_ref_id` |
| `RKB_SETTLEMENT_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe to retry with same `settlement_ref_id` | MacroDroid retries with backoff; `idemp:settle:{ref}` deduplicates |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | MacroDroid POS | `POST /webhook/settlement-matching` with `x-settlement-secret` | Direct Redis, Hermes, or `WF-05` access |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram `ADMIN_CHAT_ID` | `/settle <order_id>` via `WF-01`/`WF-02` | Non-admin chat IDs (`403`/ignored) |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-04` | Lua CAS on `rkb_internal`, `Pesanan_B2B` `PAID` write, `WF-05` trigger | Arbitrary Redis `FLUSH*` or non-settlement Sheets writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged settlement webhook from public internet | `x-settlement-secret` (32-byte hex) verified via SHA-256 + `crypto.timingSafeEqual` | L2 `WF-04` `401` test |
| **Tampering** | Duplicate or replayed MacroDroid / Admin settlement | Atomic Redis Lua CAS (`idemp:settle:{ref}` `EX 86400` + `DEL pending_nominal`) | L3 Redis Lua (`16379`) test |
| **Repudiation** | Unattributed manual or POS settlement | `sender_domain` (`macrodroid.shopeepartner` / `admin.manual`) + `settlement_ref_id` logged | L2 `WF-04` audit output |
| **Info Disclosure** | `RKB_SETTLEMENT_SECRET` leaked on `401` or in git | `$env.RKB_SETTLEMENT_SECRET` in `WF-04`; `401` omits secret values | `L0` `lint:security` + L2 test |
| **Denial of Service** | Flood of unmatched nominals or EOD emails | `email-ingest` decoupled; unmatched nominals exit fast (`200` `unmatched_nominal`) | L1/L2 `email-ingest` & `WF-04` tests |
| **Elevation of Privilege** | Non-admin Telegram user invokes `/settle` | `WF-02` enforces strict `$env.RKB_ADMIN_CHAT_ID` check before `WF-04` handoff | L2 `WF-02` auth test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `WF-04` logs `settlement_ref_id`, `sender_domain`, `outcome`, and `trace_id`; never logs `x-settlement-secret`.
- **Rollback Triggers:**
  - Halt rollout if `WF-04` node count exceeds `25`, `validate:workflows:deep` fails, or L3 Lua CAS permits double-settlement between `admin-{order_id}` and `sp-{trx_id}`.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-STL-01** | MacroDroid payloads MUST normalize Indonesian currency separators into a positive safe integer `amount_paid` and use `settlement_ref_id: "sp-{trx_id}"` and `sender_domain: "macrodroid.shopeepartner"`. | `L0` / `L2` `WF-04` schema validation | `BOT-21` |
| **INV-STL-02** | `workers/src/email-ingest` MUST NOT trigger real-time `WF-04` invoicing and its `env.preprod` deployment MUST remain deferred to EOD audit. | `L1` `(cd workers && bun test)` | `BOT-16`, `BOT-21` |
| **INV-STL-03** | `WF-04` MUST authenticate via `$env.RKB_SETTLEMENT_SECRET` (`crypto.timingSafeEqual`), parameterize `$env.REDIS_HOST \|\| 'rkb-redis'` and `$env.PESANAN_B2B_DOC_ID`, and invoke `WF-05` only on `outcome === "paid"`. | `L0` `validate:workflows:deep` + `L2`/`L3` | `BOT-16`, `BOT-21` |
| **INV-STL-04** | Manual settlement fallback MUST be restricted to `ADMIN_CHAT_ID` (`sender_domain: "admin.manual"`, `settlement_ref_id: "admin-{order_id}"`) and MUST NOT double-invoice if a delayed `sp-{trx_id}` retry arrives. | `L2` + `L3` Redis Lua (`16379`) | `BOT-21` |

### 6.2 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON & security lint | `validate:workflows:deep`, `lint:security` | `tdd/cli.ts verify --layer L0` |
| `L1` | `email-ingest` decoupling & parser unit tests | `(cd workers && bun test)` | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-04` HTTP `401`/`400`/`200` + `ADMIN_CHAT_ID` auth | Docker `rkb_internal` (`n8n`) | `tdd/cli.ts verify --layer L2` |
| `L3` | Concurrent `admin-{order_id}` vs `sp-{trx_id}` Lua CAS | Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end MacroDroid -> `WF-04` -> `WF-05` | `tests/e2e/**` (`architect` / `planner` only) | `evaluateTestsE2eLock` |
