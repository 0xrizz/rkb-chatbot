---
id: TECH-XXX
title: "<Concise Technical Contract Title>"
category: technical-spec
status: proposed # proposed | accepted | deprecated | superseded
domain: "<feature-or-component-slug>"
date: "<YYYY-MM-DD>"
decision_makers: []
governing_tickets: []
supersedes: []
---

# TECH-XXX: <Concise Technical Contract Title>

<!-- AUTHORING GUARDRAILS (DO / DON'T)
DO:
1. Keep schemas strict: JSON Schema Draft 2020-12 with `$defs`, `$ref`, `unevaluatedProperties: false`, and paired `readonly` TypeScript interfaces.
2. Distinguish retryable (`429`/`5xx`) from non-retryable (`4xx`) errors and specify read-timeout idempotency rules.
3. Include a composite `stateDiagram-v2` paired with a 5-column Transition Table (`Current | Event | Guard | Next | Side Effect`).
4. Map every RFC 2119 invariant (`INV-*`) to a concrete verification seam and `L0`–`L4` test layer.
5. Model all 6 STRIDE threat categories across explicit trust zones (`TZ_PUBLIC`, `TZ_EDGE`, `TZ_INTERNAL`).

DON'T:
1. Do NOT mix Phase 2 implementation tasks, file-level checklists, or Gherkin scenarios into `TECH-XXX` dossiers.
2. Do NOT weaken `rkb_internal` (`172.28.10.0/24`) isolation, Pola A `< 50 ms` ingress budgets, or Zero-Write Sheets rules.
3. Do NOT overload payment-code ZSET scores (`10..99` / `100..999`) with order lifecycle state (`order:{order_id}:status`).
4. Do NOT reference meta-harness CLI commands or external kit paths; use `.agents/scripts/...` and `.agents/templates/sdd/`.
-->

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - [Summarize the bounded context, origin issue (`RKB-XXX`), and whether constraints are greenfield, brownfield, or strict One-Way Door (`scripts/lua/**`, `workflows/**`, `hermes/**`, `workers/**`).]
- **Explicit Non-Goals (with Rationale):**
  - **[Non-Goal 1]:** [Excluded capability] — *Rationale:* [Why excluded from this contract, e.g., violates Zero-Write Sheets or belongs to a separate slice.]
  - **[Non-Goal 2]:** [Excluded capability] — *Rationale:* [Deferred until telemetry proves need.]

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["n8n Ingress (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
        SQLITE[("SQLite FTS5 SessionDB")]
    end

    TG --> CF --> N8N
    N8N -->|"SET idemp:tg:{id} NX EX 900 + XADD"| REDIS
    REDIS -->|"Worker Consume + Lua CAS"| HERMES
    HERMES -->|"Local Read/Write"| SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. [Hard constraint 1: Pola A Fast-ACK `< 50 ms` p99 at n8n webhook ingress.]
  2. [Hard constraint 2: Atomic stock & order state via Redis Lua CAS (`false` vs `nil` safe).]
  3. [Hard constraint 3: `rkb_internal` (`172.28.10.0/24`) network isolation with zero public egress from Hermes.]

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep existing unguarded flow | Zero migration effort | Breaches `< 50 ms` budget / race conditions | **Rejected** — fails hard constraints |
| **Option 1: <Chosen Design>** | [Mechanism & boundary] | [Satisfies all hard drivers] | [Bounded complexity] | **Accepted** — minimal blast radius |
| **Option 2: <Alternative>** | [Distinct alternative] | [Partial fit] | [Higher latency / coupling] | **Rejected** — [Concrete reason] |

- **Decision Outcome & Consequences:**
  - *Positive:* [Deterministic state transitions, bounded latency, clean rollback.]
  - *Negative / Debt:* [Accepted trade-off, e.g., `EVALSHA` `NoScriptError` reload handling required.]
  - *Reversibility / One-Way Door Classification:* [State whether reversible via config/feature-flag or One-Way Door requiring `approved_one_way_doors` on `ExecutionLease`.]

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** [Step-by-step zero-downtime rollout or cutover sequence.]
- **Rollback Path:** [Exact `git restore` / Redis key cleanup / workflow revert steps.]

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `<POST /webhook/tg>` | Inbound | HTTPS + Secret Header | `< 50 ms` (Pola A) | `idemp:tg:{update_id}` |
| `<Lua CAS / Hermes /v1/chat>` | Internal | Redis RESP3 / HTTP (`rkb_internal`) | `250 ms` / `15 s` | `order:{order_id}:status` |
| `<CLI Envelope Command>` | Internal | Bun CLI (`CliEnvelope<T>`) | `< 2 s` | `--ticket` / `--lease` |

- **Contract Stability:** Breaking changes to any inbound/internal interface MUST increment contract version or set `supersedes: [TECH-XXX]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `idemp:tg:{update_id}` -> `SET ... NX EX 900` (15-min Telegram Pola A deduplication).
  - `order:{order_id}:status` -> Hash/String mutated exclusively via atomic Lua CAS (`intake -> reserved -> paid -> settled`). Never overload ZSET payment-code scores (`10..99` / `100..999`) with order lifecycle state.
  - `stock:{sku}` -> Integer counter under `noeviction` + AOF; decremented only inside Lua CAS.
- **Locking & Lua Pitfalls:**
  - Redlock mutexes (`lock:order:{id}`) MUST use non-blocking `SET ... NX PX 10000` on Pola A paths and token-checked Lua release.
  - Lua scripts MUST cast `tonumber(ARGV[i])`, handle `false` vs `nil` explicitly, and use `register_script` with `NoScriptError` fallback.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Intake: Webhook Validated
    state ActiveOrder {
        [*] --> Reserved: Lua CAS Stock OK
        Reserved --> Paid: Payment Verified
        Paid --> Settled: Fulfillment Complete
    }
    Intake --> ActiveOrder: Acquire Lock
    ActiveOrder --> Failed: CAS Conflict / Timeout
    Reserved --> Expired: TTL Elapsed (Release Stock)
    Failed --> [*]
    Expired --> [*]
    Settled --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Intake` | `INGRESS_ACCEPTED` | Schema valid & `idemp` acquired | `Intake` | Enqueue `rkb:ingress` |
| `Intake -> Reserved` | `RESERVE_STOCK` | `stock >= qty` in Lua CAS | `Reserved` | Decrement stock, allocate ZSET code |
| `Reserved -> Paid` | `PAYMENT_CONFIRMED` | Amount matches `order + code` | `Paid` | Emit `order.paid` structured log |
| `Paid -> Settled` | `FULFILL_COMPLETE` | Zero-Write Sheets invariant upheld | `Settled` | Archive order summary |
| `Reserved -> Expired` | `LEASE_EXPIRED` | `ttl <= 0` and status `reserved` | `Expired` | Restore stock, release ZSET code |
| `Any -> Failed` | `CONTRACT_VIOLATION` | Unrecoverable `4xx` or CAS abort | `Failed` | Emit RFC 9457 error envelope |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-xxx-contract.json",
  "title": "RkbContractEnvelope",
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
    "id": { "type": "string", "minLength": 1 },
    "status": {
      "type": "string",
      "enum": ["intake", "reserved", "paid", "settled", "expired", "failed"]
    },
    "idempotencyKey": { "type": "string", "minLength": 1 },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["id", "status", "idempotencyKey"],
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

export type OrderLifecycleStatus =
  | "intake"
  | "reserved"
  | "paid"
  | "settled"
  | "expired"
  | "failed";

export interface RkbContractEnvelope {
  readonly id: string;
  readonly status: OrderLifecycleStatus;
  readonly idempotencyKey: string;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Redis Lua CAS | `NoScriptError` on flush | Command fails | Redis `-NOSCRIPT` | `register_script` auto-reload (`EVAL`) once, then fail closed |
| Redis Connection | Timeout (`> 250 ms`) | Pola A SLA risk | Socket timeout | Trip breaker after 5 failures / 10 s; return `503` without mutating state |
| Hermes Co-Processor | `504` / `429` upstream | Delayed reply | HTTP status / timeout | Exponential backoff with jitter; enqueue dead-letter after 3 attempts |
| SQLite `SessionDB` | `SQLITE_BUSY` contention | Turn write fails | Error code `5` | Bounded `busy_timeout = 3000` + single-writer queue |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; no state mutated | Fix request schema; do not retry |
| `RKB_INSUFFICIENT_STOCK` | `409` | No (`4xx`) | Deterministic CAS reject | Notify user of stock limit |
| `RKB_RATE_LIMITED` | `429` | Yes (`429`) | Safe if `idemp` key reused | Retry after `Retry-After` header |
| `RKB_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | MUST query `order:{id}:status` before retry | Reconcile state before re-issuing |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram / Webhook | Signed/token-verified `POST` only | Direct Redis, SQLite, or Hermes access |
| `TZ_EDGE -> TZ_INTERNAL` | n8n Worker | `rkb_internal` (`172.28.10.0/24`) scoped commands | Arbitrary Lua `EVAL`, host filesystem |
| `TZ_INTERNAL -> External` | Hermes Agent | Approved LLM API via allowlisted egress | Arbitrary internet fetch, Google Sheets writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged Telegram webhook update | Verify `X-Telegram-Bot-Api-Secret-Token` at edge | `edge/cli.ts check` |
| **Tampering** | Race condition corrupting stock count | Atomic Redis Lua CAS + `noeviction` AOF | L3 Lua test (`16379`) |
| **Repudiation** | Unattributed order state mutation | Structured JSON log with `traceId` + `orderId` | L1 unit test |
| **Info Disclosure** | PII / secret leaked in logs or errors | Redact tokens/phones; RFC 9457 omits stack traces | `edge/cli.ts check` |
| **Denial of Service** | Slow Hermes call stalls n8n ingress | Pola A `< 50 ms` Fast-ACK + non-blocking locks | L2 integration test |
| **Elevation of Privilege** | Prompt injection triggers external egress | `rkb_internal` bridge isolation + Three-Layer Defense | L2/L4 evaluator |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Every boundary transition MUST emit single-line JSON containing:
    - `traceId`
    - `ticketOrOrderId`
    - `state`
    - `latencyMs`
  - Never log raw `Authorization`, bot tokens, or unredacted customer PII.
- **Rollback Triggers:**
  - Automatically halt rollout and revert if p99 ingress exceeds `50 ms`, Redis `NoScriptError` recovery fails, or `5xx` rate exceeds `1%` over 5 minutes.
  - Trigger `git restore` + `lease revoke` if any `ONE_WAY_DOOR_GLOBS` invariant fails during L2/L3 verification.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | Implementations MUST validate all inbound payloads against Section 3.4 schemas at trust boundaries. | `L1` unit + `edge/cli.ts check` | `RKB-XXX` |
| **INV-02** | Pola A ingress endpoints MUST return Fast-ACK in `< 50 ms` using `idemp:tg:{update_id}` (`NX EX 900`). | `L2` integration test | `RKB-XXX` |
| **INV-03** | Order state transitions MUST execute atomically via Lua CAS and fail closed with RFC 9457 codes. | `L3` Redis Lua (`16379`) | `RKB-XXX` |

```bash
# Phase 1 & Phase 2 Gate Commands
bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Pure schema & type validation | In-memory (`< 100 ms`) | `tdd/cli.ts verify --layer L0` |
| `L1` | Unit logic with injected fakes | Bun test runner | `tdd/cli.ts verify --layer L1` |
| `L2` | Container & `rkb_internal` HTTP | Docker bridge (`172.28.10.0/24`) | `tdd/cli.ts verify --layer L2` |
| `L3` | Real Redis 7.2 Lua CAS & ZSET | Isolated Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |

<!-- WORKED rkb-chatbot MINI-EXAMPLES (Strip or adapt when authoring a real TECH-XXX dossier)
Mini-Example 1 — Pola A Fast-ACK Ingress:
- `POST /webhook/tg` validates `X-Telegram-Bot-Api-Secret-Token` -> `SET idemp:tg:{update_id} 1 NX EX 900` -> `XADD rkb:ingress * payload <json>` -> returns `200 OK` (`< 50 ms` p99).
- If `SET NX` returns `nil` (duplicate webhook retry), immediately return `200 OK` without re-enqueuing.
- Never call Hermes synchronously on the webhook HTTP thread.

Mini-Example 2 — Redis Lua CAS Stock & Order Status:
- `KEYS[1] = stock:{sku}`, `KEYS[2] = order:{order_id}:status`, `ARGV[1] = tonumber(qty)`.
- Check `tonumber(redis.call("GET", KEYS[1]) or 0) >= qty`; if false, return `{"err","RKB_INSUFFICIENT_STOCK"}` (never rely on bare `false` vs `nil`).
- Atomically `DECRBY` `KEYS[1]` and `HSET` `KEYS[2] status "reserved"`.
- Keep payment-code ZSET scores (`10..99` / `100..999`) strictly separate from `order:{order_id}:status`.

Mini-Example 3 — Hermes `rkb_internal` Boundary:
- n8n worker calls `http://hermes:8642/v1/chat/completions` strictly inside Docker bridge `rkb_internal` (`172.28.10.0/24`) with `X-Trace-Id` header and `15 s` timeout.
- Hermes enforces Three-Layer Argopuro Terroir Defense and writes only to local SQLite FTS5 `SessionDB` (`busy_timeout=3000`).

SELF-CHECK CHECKLIST (Verify before setting status: accepted):
- [ ] Frontmatter (`<= 12` lines) includes `id`, `title`, `category: technical-spec`, `status`, `domain`, `date`, `decision_makers`, `governing_tickets`, `supersedes`.
- [ ] All 6 sections complete (`Context/Topology`, `MADR 4.0`, `Interface/State/JSON Schema 2020-12`, `FMEA + RFC 9457`, `STRIDE`, `Observability & Traceability`).
- [ ] Mermaid `flowchart TD` models explicit trust-zone `subgraph`s (`TZ_PUBLIC`, `TZ_EDGE`, `TZ_INTERNAL`).
- [ ] Composite `stateDiagram-v2` pairs with 5-column Transition Table.
- [ ] JSON Schema uses `$defs`/`$ref` + `unevaluatedProperties: false` and pairs with `readonly` TypeScript interface.
- [ ] Error Matrix separates retryable (`429`/`5xx`) vs non-retryable (`4xx`) and specifies read-timeout idempotency.
- [ ] STRIDE matrix covers all 6 categories (`S`, `T`, `R`, `I`, `D`, `E`) with concrete verification seams.
- [ ] `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json` passes.
- [ ] Zero meta-harness CLI or external kit path references.
-->
