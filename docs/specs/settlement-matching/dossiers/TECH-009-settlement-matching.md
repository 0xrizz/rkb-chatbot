---
id: TECH-009
title: "Email Ingest Worker (postal-mime) and n8n Settlement Matching"
category: technical-spec
status: accepted
domain: "settlement-matching"
date: "2026-11-30"
decision_makers: []
governing_tickets: [BOT-09]
supersedes: []
---

# TECH-009: Email Ingest Worker (`postal-mime`) and n8n Settlement Matching

> **[One-Way Door]** This dossier governs `workers/**`, `scripts/lua/**`, and `workflows/**` (`ONE_WAY_DOOR_GLOBS`). Human approval is required before setting `status: accepted` or granting a Stage 4 `ExecutionLease`.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-02` automated QRIS settlement ingestion and order reconciliation in Bounded Context 3 (`SettlementReconciliation`), originating from `BOT-09`.
  - Spans two trust boundaries: Cloudflare Email Routing Worker (`postal-mime`, `<= 512 KB`, `X-Settlement-Secret`) and n8n `settlement-matching` inside `rkb_internal` (`172.28.10.0/24`) using Redis 7.2 Lua CAS (`PENDING_PAYMENT -> PAID`).
- **Explicit Non-Goals (with Rationale):**
  - **Automated Refunds:** Excluded — unmatched or `EXPIRED` payments are logged for manual operator review only (`REQ-QRIS-08`).
  - **Google Sheets Reads During Matching:** Excluded — matching uses Redis `pending_nominal:{total_tagihan_idr}` in O(1) (`TECH-007`); Sheets `Pesanan_B2B` is only updated on `PAID` transition (`T-06`).
  - **PDF Generation & Delivery:** Excluded — triggered downstream (`TECH-010` / `TECH-011`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Email (Untrusted)"]
        ACQ["QRIS Acquirer Email (ShopeePay / Airpay)"]
    end

    subgraph TZ_EDGE["Trust Zone: Cloudflare Edge (Email Worker)"]
        EW["Email Ingest Worker (postal-mime <= 512KB)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        N8N["n8n settlement-matching (Webhook v2+)"]
        REDIS[("Redis 7.2.4 (Lua CAS + idemp:settle)")]
        SHEETS["Google Sheets Pesanan_B2B (T-06)"]
    end

    ACQ -->|"SMTP Envelope message.from"| EW
    EW -->|"ctx.waitUntil POST + X-Settlement-Secret"| N8N
    N8N -->|"SET NX + O(1) pending_nominal + Lua CAS"| REDIS
    N8N -->|"Update status=PAID"| SHEETS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Prevent backscatter bounces and MIME header spoofing by checking SMTP envelope `message.from` and silent-dropping unauthorized or oversized (`> 512 KB`) emails.
  2. Prevent Cloudflare Email Worker retry storms by returning `HTTP 200` from n8n on unmatched, duplicate, or `EXPIRED` settlements.
  3. Enforce atomic `PENDING_PAYMENT -> PAID` transitions in Redis Lua CAS within `< 3,000 ms` SLA (`< 5,000 ms` deadline) without querying Google Sheets for matching.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Manual admin verification of QRIS transfers | Zero Worker/n8n code | High latency, human error, no automated `T-06` | **Rejected** — fails automated `US-02` SLA |
| **Option 1: CF Email Worker (`postal-mime`) + n8n Lua CAS** | Bounded `postal-mime` (`<= 512 KB`) -> `X-Settlement-Secret` -> n8n `SET idemp:settle` + `pending_nominal` + Lua CAS | Pure V8, O(1) Redis match, `HTTP 200` silent drop, atomic `PAID` | Requires verified `.eml` fixtures & `ALLOWED_SENDER_DOMAINS` | **Accepted** — satisfies all hard drivers |
| **Option 2: n8n IMAP Polling + Google Sheets Scan** | Poll inbox via IMAP and scan `Pesanan_B2B` rows | Fewer Edge components | Violates O(1) lookup, high polling latency, Sheets rate-limit risk | **Rejected** — fails `< 3,000 ms` SLA & Zero-Read Sheets |

- **Decision Outcome & Consequences:**
  - *Positive:* Bounded memory (`<= 512 KB`), zero backscatter (`return` without `message.setReject`), O(1) Redis matching, and atomic `PAID` transition.
  - *Negative / Debt:* Acquirer `.eml` format changes require updating the pure-V8 body extractor regexes.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` touching `workers/**`, `scripts/lua/**`, and `workflows/**`. Requires `approved_one_way_doors` on `ExecutionLease`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy Email Ingest Worker (`wrangler.jsonc` with `observability.enabled: true` and `traces.enabled: true`), deploy Lua CAS `settle_order.lua`, and import n8n `settlement-matching` workflow (`WF-04`).
- **Rollback Path:** `git restore workers/ scripts/lua/ workflows/` and disable Cloudflare Email Routing rule.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `email(message, env, ctx)` | Inbound (`CF Email -> Worker`) | SMTP Envelope `message.from` allowlist | `<= 512 KB` rawSize; `< 50 ms` CPU | `settlement_ref_id` |
| `POST /webhook/settlement-matching` | Edge -> Internal (`Worker -> n8n`) | HTTPS + `X-Settlement-Secret` | `< 3,000 ms` SLA (`< 5,000 ms` max) | `idemp:settle:{settlement_ref_id}` |
| `settle_order.lua` | Internal (`n8n -> Redis`) | Redis RESP2/3 (`rkb_internal`) | `< 10 ms` | `order:{order_id}:status` |

- **Contract Stability:** Breaking changes to webhook JSON MUST increment contract version or set `supersedes: [TECH-009]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Email Worker Guardrails (`workers/`):**
  - Check SMTP envelope `message.from` domain against `env.ALLOWED_SENDER_DOMAINS` (comma-separated). On mismatch: log structured JSON and `return` (Silent Drop — NEVER call `message.setReject(...)`).
  - Check `message.rawSize > 0 && message.rawSize <= 512 * 1024`. Buffer `message.raw` once via `await new Response(message.raw).arrayBuffer()`.
  - Parse via `PostalMime.parse(rawBuffer, { maxNestingDepth: 16, maxHeadersSize: 64 * 1024, maxPartCount: 32, maxForwardedAddresses: 8 })`. Catch `EMAXNESTINGDEPTH`, `EMAXHEADERSIZE`, `EMAXPARTCOUNT`, `EMAXFORWARDEDADDRESSES`, log JSON error, and Silent Drop.
  - Dispatch `ctx.waitUntil(fetch(env.SETTLEMENT_WEBHOOK_URL, ...))` with `X-Settlement-Secret: env.SETTLEMENT_SECRET` (never destructure `ctx`).
- **n8n `settlement-matching` & Redis Keyspace:**
  - Webhook v2+ node with `responseMode: "responseNode"`; validate `$json.headers['x-settlement-secret']` via constant-time comparison, returning `HTTP 401` on mismatch.
  - Deduplicate: `SET idemp:settle:{settlement_ref_id} 1 NX EX 86400`. If nil -> log duplicate skip, return `HTTP 200`.
  - Lookup: `GET pending_nominal:{amount_paid}` -> `{ order_id, subtotal_idr, unique_code, expires_at }`. If absent -> log unmatched silent drop, return `HTTP 200`.
  - Transition (`settle_order.lua`): Verify `order:{order_id}:status == "PENDING_PAYMENT"` and `now <= expires_at`. Atomically `SET order:{order_id}:status "PAID"`, execute score-guarded `ZREM` on `active_codes:{subtotal_idr}`, and `DEL pending_nominal:{amount_paid}`. If status is `EXPIRED` or `CANCELLED` -> log immutable audit entry, return `HTTP 200` (zero auto-refund).
  - Update Google Sheets `Pesanan_B2B` (`T-06`) and trigger invoice fulfillment (`TECH-010`/`TECH-011`). All fallible nodes use `onError: "continueErrorOutput"` wired to `main[1]` with `maxTries <= 5`, `waitBetweenTries <= 5000`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> EmailValidated: Envelope & <= 512KB OK
    EmailValidated --> SilentDropped: Invalid Sender / Parse Error
    EmailValidated --> WebhookDispatched: POST + X-Settlement-Secret
    WebhookDispatched --> AuthRejected401: Bad Secret
    WebhookDispatched --> SilentDrop200: Duplicate / Unmatched / EXPIRED
    WebhookDispatched --> Paid200: PENDING_PAYMENT & now <= expires_at
    Paid200 --> [*]
    SilentDrop200 --> [*]
    SilentDropped --> [*]
    AuthRejected401 --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> EmailValidated` | `CF_EMAIL_ARRIVED` | `message.from` allowed & `rawSize <= 512KB` | `EmailValidated` | Parse via `PostalMime.parse` |
| `EmailValidated -> SilentDropped` | `PARSE_OR_SENDER_FAIL` | Disallowed sender or `postal-mime` error | `SilentDropped` | Log JSON; no `setReject`, no `fetch` |
| `WebhookDispatched -> AuthRejected401` | `N8N_INGRESS` | Invalid `X-Settlement-Secret` | `AuthRejected401` | Return `HTTP 401` |
| `WebhookDispatched -> SilentDrop200` | `MATCH_CHECK` | Duplicate ref, missing `pending_nominal`, or `EXPIRED` | `SilentDrop200` | Emit audit log; zero refund; `HTTP 200` |
| `WebhookDispatched -> Paid200` | `LUA_CAS_SETTLE` | `PENDING_PAYMENT` & `now <= expires_at` | `Paid200` | `PAID` in Redis + `Pesanan_B2B`; release `k`; `HTTP 200` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-009-settlement-matching.json",
  "title": "SettlementWebhookPayload",
  "$defs": {
    "SettlementAuditOutcome": {
      "type": "string",
      "enum": ["paid", "duplicate_ref", "unmatched_nominal", "expired_order", "cancelled_order"]
    }
  },
  "type": "object",
  "properties": {
    "settlement_ref_id": { "type": "string", "minLength": 1 },
    "amount_paid": { "type": "integer", "minimum": 1 },
    "sender_domain": { "type": "string", "minLength": 1 },
    "received_at_epoch": { "type": "integer", "minimum": 1 },
    "outcome": { "$ref": "#/$defs/SettlementAuditOutcome" }
  },
  "required": ["settlement_ref_id", "amount_paid", "sender_domain", "received_at_epoch"],
  "unevaluatedProperties": false
}
```

```typescript
export type SettlementAuditOutcome =
  | "paid"
  | "duplicate_ref"
  | "unmatched_nominal"
  | "expired_order"
  | "cancelled_order";

export interface SettlementWebhookPayload {
  readonly settlement_ref_id: string;
  readonly amount_paid: number;
  readonly sender_domain: string;
  readonly received_at_epoch: number;
  readonly outcome?: SettlementAuditOutcome;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Email Worker | `rawSize > 512 KB` or `EMAXNESTINGDEPTH` | Isolate OOM risk | Size check / `postal-mime` code | Log structured error and Silent Drop |
| n8n Webhook | Redis unreachable (`503`) | Cannot verify `PENDING_PAYMENT` | Redis error output (`main[1]`) | Bounded retry (`maxTries <= 5`, `waitBetweenTries <= 5000`) |
| Google Sheets `T-06` | `429` / `5xx` on `Pesanan_B2B` update | Sheet lags Redis `PAID` | HTTP error output (`main[1]`) | Retry `main[1]`; Redis `PAID` remains authoritative |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_SETTLEMENT_UNAUTHORIZED` | `401` | No (`4xx`) | Zero state mutated | Verify `X-Settlement-Secret` |
| `RKB_SETTLEMENT_INVALID_BODY` | `400` | No (`4xx`) | Zero state mutated | Fix webhook JSON schema |
| `RKB_SETTLEMENT_SILENT_DROP` | `200` | No (`200`) | Idempotent; audit logged | Do not retry; no auto-refund |
| `RKB_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe via `idemp:settle:{ref}` | Retry with bounded backoff |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Email Sender | Deliver email to routed address | Backscatter bounce (`setReject`), spoofing `parsed.from` |
| `TZ_EDGE -> TZ_INTERNAL` | Email Worker | `POST` parsed settlement JSON with `X-Settlement-Secret` | Direct Redis or Google Sheets access |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged MIME `From:` header or rogue webhook POST | Check SMTP envelope `message.from` + `X-Settlement-Secret` | `bun test` Email Worker + n8n `401` |
| **Tampering** | Race condition settling `EXPIRED` or double-paying | Redis Lua CAS checks `PENDING_PAYMENT` & `now <= expires_at` | `L3` Lua test (`16379`) |
| **Repudiation** | Unmatched or `EXPIRED` transfer disappears silently | Immutable structured audit log (`settlement_ref_id`, `amount_paid`, `outcome`) | `L2` / `L3` test |
| **Info Disclosure** | Full raw email body logged with PII | Log only `settlement_ref_id`, `amount_paid`, `sender_domain`, `outcome` | `edge/cli.ts check` |
| **Denial of Service** | Email bomb (`> 512 KB` or deep MIME) | `rawSize <= 512 * 1024` + `postal-mime` depth/part limits | `bun test` Email Worker |
| **Elevation of Privilege** | Unauthenticated caller triggers `PAID` | `X-Settlement-Secret` gate at n8n Webhook v2+ | `L2` integration test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit single-line JSON: `traceId`, `settlement_ref_id`, `amount_paid`, `order_id`, `outcome`, `latencyMs`. Never log `X-Settlement-Secret` or raw email bodies.
- **Rollback Triggers:**
  - Halt rollout if unauthorized senders trigger webhook `fetch`, `EXPIRED` orders transition to `PAID`, or `T-06` exceeds `5,000 ms`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | Email Worker MUST validate SMTP envelope `message.from`, enforce `rawSize <= 512 KB` and `postal-mime` limits, and Silent Drop without `setReject`. | `L1` `bun test` (`handleSettlementEmail`) | `BOT-09` |
| **INV-02** | `settlement-matching` MUST deduplicate `idemp:settle:{ref}` (`EX 86400`), match `pending_nominal:{amount_paid}` in O(1), and transition `PENDING_PAYMENT -> PAID` atomically via Lua CAS. | `L3` Redis Lua (`16379`) | `BOT-09` |
| **INV-03** | Unmatched, duplicate, or `EXPIRED` settlements MUST emit an audit log and return `HTTP 200` with zero auto-refunds. | `L2` / `L3` integration test | `BOT-09` |

```bash
# Phase 1 & Phase 2 Gate Commands
bun run .agents/scripts/sdd/cli.ts validate --feature settlement-matching --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bash scripts/test-redis-lua.sh
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Edge lint (`edge/cli.ts check`) & webhook schema validation | In-memory | `tdd/cli.ts verify --layer L0` |
| `L1` | `handleSettlementEmail` with `.eml` `ReadableStream` & `fetch` spy | `bun test` | `tdd/cli.ts verify --layer L1` |
| `L2` | n8n `settlement-matching` (`WF-04`) + `wrangler dev` local email handler | Docker (`172.28.10.0/24`) | `tdd/cli.ts verify --layer L2` |
| `L3` | Redis 7.2 Lua CAS `PENDING_PAYMENT -> PAID` + `EXPIRED` rejection | Isolated Redis (`16379`) | `scripts/test-redis-lua.sh` |
| `L4` | End-to-end email -> `PAID` -> `Pesanan_B2B` (`tests/e2e/**`) | `architect` / `planner` only | `evaluateTestsE2eLock` |
