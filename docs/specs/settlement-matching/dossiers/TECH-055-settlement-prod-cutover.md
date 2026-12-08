---
id: TECH-055
title: "Settlement Matching Production Cutover & MacroDroid Parity"
category: technical-spec
status: accepted
domain: "settlement-matching"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-055: Settlement Matching Production Cutover & MacroDroid Parity

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: `settlement-reconciliation` (`settlement-matching`), governed by `ISS-001`.
  - Brownfield production cutover building on accepted preprod dossiers (`TECH-009`, `TECH-016`, `TECH-017`, `TECH-026`, `TECH-041`).
  - `workflows/wf04-settlement.json`, `workers/src/email-ingest/handler.ts`, `workers/src/email-ingest/wrangler.jsonc`, and `docker-compose.prod.yml` are already production-parameterized (`$env.*`, `workers_dev: false`, `N8N_RUNNERS_*`). This contract closes the remaining gap: migrating `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro` from `staging.rkb-chatbot-hobby.my.id` to `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`, codifying `rkb-email-ingest-worker` (`settlement@rkb-chatbot-hobby.my.id`) + `docker-compose.prod.yml` parity, and adding L1 parity assertions in `workers/tests/email-ingest.test.ts` (`workers/**` One-Way Door).
- **Explicit Non-Goals (with Rationale):**
  - **Editing `docs/guide/`:** Deferred to a separate documentation pass per Q1.
  - **Modifying `workflows/wf04-settlement.json` or `workers/src/email-ingest/handler.ts`:** Both already use `$env.SETTLEMENT_SECRET`, `$env.SETTLEMENT_WEBHOOK_URL`, and `ALLOWED_SENDER_DOMAINS` without hardcoded staging hosts.
  - **Provisioning Cloudflare Tunnel or Email Routing DNS:** Covered by `prod-runtime` (`TECH-049`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        MACRO["Android POS (MacroDroid)"]
        SMTP["ShopeePay SMTP -> settlement@rkb-chatbot-hobby.my.id"]
        CF_TUNNEL["Cloudflare Tunnel (n8n.rkb-chatbot-hobby.my.id)"]
        CF_WORKER["rkb-email-ingest-worker (workers_dev: false)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Fast-ACK < 2000 ms)"]
        N8N["n8n WF-04 (:5678 /webhook/settlement-matching)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (rkb-redis, noeviction + AOF)")]
        WF05["WF-05 Delivery (/webhook/delivery)"]
        SHEETS["Pesanan_B2B (googleApi SA)"]
    end

    MACRO -->|"POST + x-settlement-secret"| CF_TUNNEL --> N8N
    SMTP --> CF_WORKER -->|"POST + x-settlement-secret"| CF_TUNNEL
    N8N -->|"Lua CAS (idemp:settle + order:status)"| REDIS
    N8N -->|"Async Update PAID"| SHEETS
    N8N -->|"Async POST + X-Internal-Secret"| WF05
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero staging URL leakage in production MacroDroid artifacts (`https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` only).
  2. Preserve historical preprod MADR records (`TECH-009`, `TECH-016`, `TECH-017`, `TECH-026`, `TECH-041`) untouched.
  3. Maintain `rkb-email-ingest-worker` (`workers_dev: false`) and `docker-compose.prod.yml` (`N8N_RUNNERS_*`) parity with zero runtime code bloat.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `rkb-qris-settlement.macro` on `staging.rkb-chatbot-hobby.my.id` | Zero file edits | Production MacroDroid hits staging; spec omits prod topology | **Rejected** — fails production cutover |
| **Option 1: Additive `TECH-055` + In-Place MacroDroid Prod Update** | Keep `TECH-009..041` immutable; update `rkb-qris-settlement.macro` to prod URL & add L1 worker parity test | Minimal diff, preserves preprod history, enforces prod config via `bun test` | Requires staging operators to override URL if testing staging | **Accepted** — minimal blast radius |
| **Option 2: Separate `rkb-qris-settlement-prod.macro` + Re-open `TECH-016`** | Duplicate 656-line macro JSON and mutate accepted `TECH-016` | Keeps separate staging macro file | Duplicates 656 lines and blurs `TECH-016` historical record | **Rejected** — unnecessary duplication |

- **Decision Outcome & Consequences:**
  - *Positive:* Clean separation between preprod MADR history and production cutover; deterministic L1 verification of `wrangler.jsonc` top-level `rkb-email-ingest-worker` (`workers_dev: false`).
  - *Negative / Debt:* `workers/tests/email-ingest.test.ts` touches `workers/**` (`ONE_WAY_DOOR_GLOBS`), requiring explicit `one_way_doors: ["workers/**"]` approval on the Phase 2 ticket.
  - *Reversibility / One-Way Door Classification:* One-Way Door (`workers/**` test surface); reversible via `git restore` and MacroDroid URL revert.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro` URLs and `.env.prod` secret description -> run `workers/tests/email-ingest.test.ts` + `prod-wrangler-config.test.ts` -> deploy `rkb-email-ingest-worker` (`wrangler deploy`) with `SETTLEMENT_WEBHOOK_URL=https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` and `SETTLEMENT_SECRET` -> bind Email Routing `settlement@rkb-chatbot-hobby.my.id` -> start `docker-compose.prod.yml`.
- **Rollback Path:** `git restore -- docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro workers/tests/email-ingest.test.ts`, re-point MacroDroid URL if needed, and keep `env.preprod` intact.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` | Inbound | HTTPS + `x-settlement-secret` (`timingSafeEqual`) | `< 2,000 ms` (Fast-ACK) | `idemp:settle:{settlement_ref_id}` |
| `SMTP -> settlement@rkb-chatbot-hobby.my.id` | Inbound | Cloudflare Email Routing -> `rkb-email-ingest-worker` | `< 10 ms` CPU | `idemp:settle:{settlement_ref_id}` |
| `POST http://127.0.0.1:5678/webhook/delivery` | Internal | HTTP (`rkb_internal`) + `X-Internal-Secret` | `45 s` (`WF-04` executionTimeout) | `order:{order_id}:status` |

- **Contract Stability:** Preserves `TECH-009` and `TECH-041` wire envelopes without breaking changes.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `idemp:settle:{settlement_ref_id}` -> `SET ... NX EX 86400` (24-hour settlement deduplication).
  - `pending_nominal:{amount_paid}` -> Maps exact nominal to `order_id` while `PENDING_PAYMENT`.
  - `order:{order_id}:status` -> Mutated atomically via `settleLua` (`PENDING_PAYMENT -> PAID`).
  - `active_codes:{subtotal}` -> ZSET payment-code pool; unique code released on `PAID`.
- **Production Runtime Config (`docker-compose.prod.yml` & `wrangler.jsonc`):**
  - `docker-compose.prod.yml` sets `N8N_WEBHOOK_URL=https://n8n.rkb-chatbot-hobby.my.id`, `N8N_RUNNERS_ENABLED=true`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, `N8N_RUNNERS_MAX_CONCURRENCY=5`, `SETTLEMENT_SECRET`, `INTERNAL_WEBHOOK_SECRET`.
  - `workers/src/email-ingest/wrangler.jsonc` sets top-level `name: "rkb-email-ingest-worker"`, `workers_dev: false`, `observability.enabled: true`, `vars.ALLOWED_SENDER_DOMAINS: "shopee.co.id,shopeepay.co.id,airpay.co.id"`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> PendingPayment: QRIS Order Created
    state Reconciliation {
        [*] --> Authenticating: Verify x-settlement-secret
        Authenticating --> LuaCAS: Secret Valid
        LuaCAS --> Paid: Nominal Match & Active
        LuaCAS --> SilentDrop: Duplicate / Unmatched / Expired
    }
    PendingPayment --> Reconciliation: MacroDroid / Email Ingest / Admin
    Paid --> Fulfilled: Async Pesanan_B2B + WF-05
    SilentDrop --> [*]: HTTP 200 (auto_refund=false)
    Fulfilled --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Authenticating` | `SETTLEMENT_WEBHOOK` | `x-settlement-secret` matches `$env.SETTLEMENT_SECRET` | `LuaCAS` | Parse `amount_paid > 0`, `settlement_ref_id` |
| `PendingPayment -> Paid` | `LUA_CAS_MATCH` | `pending_nominal` active & `now <= expires_at` | `Paid` | Fast-ACK `200`, release code, async `Pesanan_B2B` + `WF-05` |
| `PendingPayment -> SilentDrop` | `LUA_CAS_NO_MATCH` | Duplicate `refId`, missing nominal, or `EXPIRED` | `SilentDrop` | Log audit (`auto_refund: false`), return `200` |
| `Authenticating -> Failed` | `AUTH_FAILED` | Missing/invalid `x-settlement-secret` | `Failed` | Return `401 RKB_SETTLEMENT_UNAUTHORIZED` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-055-settlement-prod.json",
  "title": "SettlementProdCutoverContract",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^RKB_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "webhookUrl": {
      "type": "string",
      "const": "https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching"
    },
    "workerName": {
      "type": "string",
      "const": "rkb-email-ingest-worker"
    },
    "emailRoute": {
      "type": "string",
      "const": "settlement@rkb-chatbot-hobby.my.id"
    },
    "workersDev": {
      "type": "boolean",
      "const": false
    },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["webhookUrl", "workerName", "emailRoute", "workersDev"],
  "unevaluatedProperties": false
}
```

```typescript
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_${string}`;
  readonly traceId: string;
}

export interface SettlementProdCutoverContract {
  readonly webhookUrl: "https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching";
  readonly workerName: "rkb-email-ingest-worker";
  readonly emailRoute: "settlement@rkb-chatbot-hobby.my.id";
  readonly workersDev: false;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| MacroDroid HTTP Action | Targets `staging.rkb-chatbot-hobby.my.id` | Prod orders never settle | L1 artifact URL check | Update `rkb-qris-settlement.macro` + assert in `email-ingest.test.ts` |
| `rkb-email-ingest-worker` | Missing `SETTLEMENT_SECRET` or `SETTLEMENT_WEBHOOK_URL` | Dispatch fails closed | Worker log `email_ingest_eod_audit` | Bind secrets via `wrangler secret put`; never store in `vars` |
| `WF-04` Task Runner | `Offer expired` under load | Dropped `WF-05` handoff | n8n runner logs | `N8N_RUNNERS_TASK_TIMEOUT=60`, `HEARTBEAT_INTERVAL=5` in `docker-compose.prod.yml` |
| `Pesanan_B2B` Sheets | Transient 429/5xx | Sheet lags Redis `PAID` | `onError: continueErrorOutput` | `retryOnFail: true`, `maxTries: 3`; Fast-ACK `200` unaffected |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_SETTLEMENT_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no Redis state mutated | Rotate/verify `SETTLEMENT_SECRET`; do not retry |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; no state mutated | Fix `amount_paid` / `settlement_ref_id` |
| `RKB_RATE_LIMITED` | `429` | Yes (`429`) | Safe via `idemp:settle:{refId}` | Retry after backoff |
| `RKB_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Safe via `idemp:settle:{refId}` | Re-send with same `settlement_ref_id` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | MacroDroid / `rkb-email-ingest-worker` | `POST /webhook/settlement-matching` with `x-settlement-secret` | Direct Redis, `WF-05`, or `Pesanan_B2B` access |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-04` (`n8n`) | `rkb-redis` Lua CAS, `WF-05` internal webhook | Public `workers.dev` exposure (`workers_dev: false`) |
| `TZ_INTERNAL -> External` | `WF-04` Sheets Node | `Pesanan_B2B` `PAID` status update via SA | Auto-refunds (`auto_refund: false`) |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged settlement POST or spoofed SMTP sender | `timingSafeEqual` on `x-settlement-secret`; `ALLOWED_SENDER_DOMAINS` | `workflows/tests/settlement.test.ts`, `workers/tests/email-ingest.test.ts` |
| **Tampering** | Duplicate settlement or race condition | `idemp:settle:{refId}` + `settleLua` atomic CAS | `workflows/tests/settlement.test.ts` |
| **Repudiation** | Silent drop without trace | Immutable structured audit log (`auto_refund: false`) | `workflows/tests/settlement.test.ts` |
| **Info Disclosure** | Secret leaked in `wrangler.jsonc` or MacroDroid template | `SETTLEMENT_SECRET` via Wrangler secrets; placeholder in macro | `workers/tests/prod-wrangler-config.test.ts`, `email-ingest.test.ts` |
| **Denial of Service** | Oversized MIME email or slow `WF-05` stalls webhook | `rawSize <= 524288`; `WF-04` Fast-ACK `< 2,000 ms` | `workers/tests/email-ingest.test.ts` |
| **Elevation of Privilege** | Production worker exposed on `*.workers.dev` | Top-level `workers_dev: false` in `wrangler.jsonc` | `workers/tests/prod-wrangler-config.test.ts` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Every settlement attempt emits `traceId`, `settlementRefId`, `outcome`, and `latencyMs` with zero raw secrets.
- **Rollback Triggers:**
  - Halt cutover if `workers/tests/email-ingest.test.ts`, `workers/tests/prod-wrangler-config.test.ts`, or `workflows/tests/settlement.test.ts` fails, or if `rkb-qris-settlement.macro` contains `staging.rkb-chatbot-hobby.my.id`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow & Wrangler schema hygiene | In-memory | `mise run validate:workflows:deep` |
| `L1` | MacroDroid prod URL & `rkb-email-ingest-worker` parity | `bun test` (`workers/tests/`) | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-04` Fast-ACK & silent drop contracts | `workflows/tests/settlement.test.ts` | `tdd/cli.ts verify --layer L2` |
| `L3` | Redis Lua CAS settlement isolation | Isolated Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `rkb-qris-settlement.macro` MUST target `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` and contain zero staging URLs. | `L1` `workers/tests/email-ingest.test.ts` | `TKT-001` |
| **INV-02** | `workers/src/email-ingest/wrangler.jsonc` MUST set top-level `name: "rkb-email-ingest-worker"`, `workers_dev: false`, and zero literal secrets. | `L1` `workers/tests/prod-wrangler-config.test.ts` | `TKT-001` |
| **INV-03** | `WF-04` and `docker-compose.prod.yml` MUST preserve Fast-ACK `< 2,000 ms` and `N8N_RUNNERS_*` stability without `docs/guide/` changes. | `L0`/`L2` `validate:workflows:deep` | `ISS-001` |
