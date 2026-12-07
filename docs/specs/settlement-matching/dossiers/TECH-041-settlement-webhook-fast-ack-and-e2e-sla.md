---
id: TECH-041
title: "WF-04 Settlement Fast-ACK, n8n Task Runner Stability & Preprod E2E Timeout SLA"
category: technical-spec
status: accepted
domain: "settlement-matching"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-006"]
supersedes: []
---

# TECH-041: WF-04 Settlement Fast-ACK, n8n Task Runner Stability & Preprod E2E Timeout SLA

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield latency & reliability remediation for `settlement-matching` (`RKB-006`) across `workflows/wf04-settlement.json`, `docker-compose.preprod.yml`, and `tests/e2e/rkb-preprod-e2e.test.ts`.
  - Touches `workflows/**` and `docker-compose*.yml` (`ONE_WAY_DOOR_GLOBS`) for `TKT-013`, and `tests/e2e/**` (`evaluateTestsE2eLock`: `planner`/`architect` only) for `TKT-014`.
- **Explicit Non-Goals (with Rationale):**
  - **Mutating `settleLua` Semantics or `WF-05` Delivery Logic:** Redis atomic Lua CAS (`idemp:settle:{refId}`, `pending_nominal:{amountPaid}`, `order:{id}:status`) and `WF-05` PDF/email/Telegram delivery remain unchanged. — *Rationale:* Redis CAS already transitioned `ORD-694341861` to `PAID` accurately; the failure was HTTP response blocking and n8n Task Runner offer expiration.
  - **Auto-Refunds on Silent Drop:** Unmatched/expired settlements remain `auto_refund: false`. — *Rationale:* Preserves `REQ-002`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress"]
        MD["MacroDroid / Email Worker / Admin"]
        CF["cloudflared (rkb-cloudflared-preprod)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n :5678)"]
        WF04["WF-04 Verify + Execute Settlement Lua CAS"]
        ACK["Respond 200 Settlement (< 2000 ms)"]
        SHEETS["Update Pesanan_B2B PAID"]
        WF05["Execute WF-05 Delivery (async post-ACK)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
    end

    MD --> CF -->|"POST /webhook/settlement-matching"| WF04
    WF04 -->|"Atomic Lua CAS"| REDIS
    WF04 -->|"Paid Outcome"| ACK
    ACK -->|"HTTP 200 immediately"| CF
    WF04 -->|"Async branch"| SHEETS --> WF05
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `/webhook/settlement-matching` (`WF-04`) MUST return HTTP `200` within `< 2,000 ms` after atomic Redis settlement match so callers and `cloudflared` never hit `context canceled` waiting on Google Sheets or `WF-05` PDF/SMTP/Telegram delivery.
  2. `rkb-n8n-preprod` internal JS Task Runner MUST NOT drop Code-node tasks with `Offer expired - not accepted within validity window` or `Last session crashed` under preprod concurrency.
  3. `tests/e2e/rkb-preprod-e2e.test.ts` MUST specify explicit `30000 ms` per-test timeouts on live `n8n`+`hermes`+`workers` tests instead of Bun's `5000 ms` default.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Block HTTP 200 until `WF-05` completes; default runner; `5000 ms` E2E timeout | Zero diff | `cloudflared` `context canceled`; `Offer expired`; 4/6 E2E fail | **Rejected** — fails all 3 drivers |
| **Option 1: Fast-ACK `WF-04` + Tune `N8N_RUNNERS_*` + `30000 ms` E2E Timeouts** | Branch `Respond 200 Settlement` right after `Is Paid Outcome?` (parallel to `Update Pesanan_B2B PAID` -> `WF-05`); configure `N8N_RUNNERS_*` stability in `docker-compose.preprod.yml`; set `30000` timeout on E2E tests | Eliminates `context canceled`; stabilizes Code-node runner; decouples E2E SLA | Downstream Sheets/WF-05 errors logged asynchronously rather than returned to webhook caller | **Accepted** — minimal blast radius; `idemp:settle` guarantees idempotency |
| **Option 2: Move `WF-04` off n8n to Workers** | Rewrite `WF-04` in TypeScript | Sub-10ms edge | Massive scope; breaks `WF-05` / Google Sheets SA wiring | **Rejected** — violates minimal-change driver |

- **Decision Outcome & Consequences:**
  - *Positive:* MacroDroid, Email Worker, and E2E callers receive deterministic HTTP `200` immediately after atomic Redis Lua CAS; `Pesanan_B2B` and `WF-05` execute asynchronously on the parallel branch.
  - *Negative / Debt:* `WF-04` caller HTTP `200` reflects Redis `PAID` state, not `WF-05` email/PDF completion (already idempotent via `idemp:fulfill:*`).
  - *Reversibility / One-Way Door Classification:* `workflows/**` and `docker-compose*.yml` are One-Way Door globs (`TKT-013`); `tests/e2e/**` is evaluator-locked (`TKT-014`).

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/settlement-matching` | Inbound (`TZ_PUBLIC -> TZ_EDGE`) | HTTPS + `x-settlement-secret` | `< 2,000 ms` Fast-ACK (`executionTimeout: 45` total) | `idemp:settle:{settlement_ref_id}` |
| `POST /webhook/delivery` (`WF-05`) | Internal (`WF-04 -> WF-05`) | HTTP + `X-Internal-Secret` | `<= 40 s` async post-ACK | `idemp:fulfill:tg:{id}` / `smtp:{id}` |
| `rkb-preprod-e2e.test.ts` | Evaluator (`L4`) | `bun test` (`PREPROD_E2E=1`) | `30000 ms` per-test timeout | Unique `ORD-E2E-*` per run |

### 3.2 Workflow, Runner & E2E Configuration Contract

- **`workflows/wf04-settlement.json`:**
  - Keep `<= 25` nodes (`14` nodes) and `active: false` in Git.
  - Wire `Is Paid Outcome?` (`true` branch) to fan out in parallel to:
    1. `Respond 200 Settlement` (`n8n-nodes-base.respondToWebhook`) — immediate Fast-ACK after Redis Lua CAS `PAID` transition.
    2. `Update Pesanan_B2B PAID` -> `Execute WF-05 Delivery` — asynchronous downstream persistence & delivery.
- **`docker-compose.preprod.yml` (`services.n8n.environment`):**
  - Pin `n8n` Task Runner stability variables to prevent `Offer expired - not accepted within validity window` and `Last session crashed`:
    - `N8N_RUNNERS_ENABLED=true`
    - `N8N_RUNNERS_TASK_TIMEOUT=60`
    - `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`
    - `N8N_RUNNERS_MAX_CONCURRENCY=5`
- **`tests/e2e/rkb-preprod-e2e.test.ts`:**
  - Pass explicit `30000` (`30000 ms`) timeout argument to `test("Group ...", async () => { ... }, 30000)` for live preprod groups (`Group 1`..`Group 6`), replacing Bun's `5000 ms` default.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Verified: x-settlement-secret valid
    Verified --> RedisPaid: Lua CAS PENDING_PAYMENT -> PAID
    Verified --> SilentDrop: Unmatched / Duplicate / EXPIRED
    SilentDrop --> Ack200: Respond 200 (auto_refund=false)
    state PaidFanOut {
        AckFast200: Respond 200 Settlement (< 2000ms)
        AsyncDelivery: Update Pesanan_B2B -> WF-05
    }
    RedisPaid --> PaidFanOut: Is Paid Outcome? = true
    Ack200 --> [*]
    PaidFanOut --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Verified -> RedisPaid` | `LUA_CAS_PAID` | `PENDING_PAYMENT` & `now <= expires_at` | `PaidFanOut` | `order:{id}:status = PAID`, code released |
| `RedisPaid -> AckFast200` | `RESPOND_FAST_ACK` | `Is Paid Outcome? == true` | `AckFast200` | HTTP `200` returned `< 2,000 ms` |
| `RedisPaid -> AsyncDelivery` | `POST_ACK_DELIVERY` | Parallel branch after `Is Paid Outcome?` | `AsyncDelivery` | `Pesanan_B2B` updated + `WF-05` invoked |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-041-settlement-fast-ack.json",
  "title": "SettlementFastAckResponse",
  "type": "object",
  "properties": {
    "ok": { "type": "boolean", "const": true },
    "outcome": { "type": "string", "enum": ["PAID", "SILENT_DROP"] },
    "order_id": { "type": "string", "minLength": 1 },
    "settlement_ref_id": { "type": "string", "minLength": 1 }
  },
  "required": ["ok", "outcome", "settlement_ref_id"],
  "unevaluatedProperties": false
}
```

```typescript
export interface SettlementFastAckResponse {
  readonly ok: true;
  readonly outcome: "PAID" | "SILENT_DROP";
  readonly order_id?: string;
  readonly settlement_ref_id: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `WF-04` HTTP Response | Slow `WF-05` blocks HTTP `200` | `cloudflared` `context canceled` | `cloudflared` error logs | Parallel `Respond 200 Settlement` immediately after Lua CAS |
| `n8n` JS Task Runner | `Offer expired` / `Last session crashed` | Code node stalls or drops | `rkb-n8n-preprod` logs | Explicit `N8N_RUNNERS_TASK_TIMEOUT=60`, `HEARTBEAT_INTERVAL=5`, `MAX_CONCURRENCY=5` |
| `rkb-preprod-e2e.test.ts` | Bun `5000 ms` default timeout | False-negative E2E failures | `bun test` timeout error | Explicit `30000` ms per-test timeout |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_SETTLEMENT_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Fix `x-settlement-secret` |
| `RKB_SETTLEMENT_BAD_REQUEST` | `400` | No (`4xx`) | Safe; no state mutated | Fix `amount_paid` / `settlement_ref_id` |
| `RKB_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; `idemp:settle` guards retries | Retry with exponential backoff |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | MacroDroid / Email Worker | Signed `POST /webhook/settlement-matching` | Direct `WF-05` `/webhook/delivery` calls |
| `TZ_EDGE -> TZ_INTERNAL` | `n8n` | Atomic `settleLua` against `rkb-redis:6379` | Bypassing `idemp:settle:{refId}` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged `/webhook/settlement-matching` call | SHA-256 `timingSafeEqual` on `x-settlement-secret` | `L2` `settlement.test.ts` |
| **Tampering** | Double settlement during retry | `idemp:settle:{refId}` atomic Lua CAS | `L3` Redis Lua (`16379`) |
| **Repudiation** | Missing audit on silent drop | `Record Silent Drop Audit` structured log | `L2` `settlement.test.ts` |
| **Info Disclosure** | Secret leaked in error response | Redacted error payloads, no secret echo | `validate:workflows:deep` |
| **Denial of Service** | Slow `WF-05` stalls webhook callers | Fast-ACK `< 2,000 ms` before `WF-05` | `L2` + `L4` E2E |
| **Elevation of Privilege** | Direct unauthenticated `/webhook/delivery` | `X-Internal-Secret` check on `WF-05` | `validate:workflows:deep` |

## 6. Observability, Invariants & Traceability

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L2` | `WF-04` Fast-ACK wiring & `docker-compose.preprod.yml` runner env | `bun test workflows/tests/settlement.test.ts` | `tdd/cli.ts verify --layer L2` |
| `L4` | Live preprod E2E 6-group suite (`30000 ms` timeouts) | `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` | `planner` / `architect` only |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `WF-04` MUST invoke `Respond 200 Settlement` immediately after `Is Paid Outcome?` (`true`) without waiting for `Update Pesanan_B2B PAID` or `Execute WF-05 Delivery`. | `L2` `settlement.test.ts` + `validate:workflows:deep` | `RKB-006` |
| **INV-02** | `docker-compose.preprod.yml` MUST configure `N8N_RUNNERS_*` timeout and heartbeat settings to prevent Task Runner `Offer expired` drops. | `L2` compose validation | `RKB-006` |
| **INV-03** | `tests/e2e/rkb-preprod-e2e.test.ts` MUST declare explicit `30000 ms` timeouts on live preprod test cases. | `L4` `rkb-preprod-e2e.test.ts` | `RKB-006` |
