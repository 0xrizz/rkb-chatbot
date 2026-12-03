---
id: TECH-004
title: "Event-Driven Proactive Outreach, Quiet Hours & Anti-Spam Guardrails"
category: technical-spec
status: accepted
domain: "hermes-sales-telegram-ux"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-UX-04"]
supersedes: []
---

# TECH-004: Event-Driven Proactive Outreach, Quiet Hours & Anti-Spam Guardrails

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `RKB-UX-04`: introducing a dedicated `WF-08` (`workflows/wf08-proactive-outreach.json`, `<= 25` nodes, `active: false` in git) scheduled every 5 minutes to dispatch 3 bounded proactive triggers (Consultation Follow-up, Unpaid QRIS Reminder, Dormant Re-engagement) with strict `08:00–21:00 WIB` quiet hours, Redis atomic cooldowns, batch cap (`20`/cycle), and permanent opt-out.
  - Preserves `hermes/` zero settlement authority and `rkb_internal` isolation (`hermes/` only serves read-only personalized copy; `WF-08` owns scheduling and Telegram dispatch).
- **Explicit Non-Goals (with Rationale):**
  - **Unbounded promotional blasts:** Excluded per Shared Understanding (`Q3`/`Q7`).
  - **In-process Hermes cron/Telegram egress:** Excluded to avoid bypassing `rkb_internal` isolation.

```mermaid
flowchart TD
    subgraph TZ_EDGE["Trust Zone: Edge Gateway (WF-08 <= 25 nodes)"]
        CRON["WF-08 Schedule (5 min)"]
        GATE["WIB 08:00-21:00 Gate"]
        DISP["Batch Dispatch (<= 20/cycle)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Read-Only Copy (:8642)"]
    end

    subgraph TZ_PUBLIC["Trust Zone: Public"]
        TG["Telegram Bot API"]
    end

    CRON --> GATE
    GATE -->|"Outside 08-21 WIB"| STOP["No-Op Exit"]
    GATE -->|"Inside 08-21 WIB"| REDIS
    REDIS -->|"Eligible + Lua Cap + SET NX EX"| DISP
    DISP -->|"Optional personalized copy"| HERMES
    DISP -->|"sendMessage + optout button"| TG
    TG -->|"403 Blocked"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero sends outside `08:00–21:00 WIB` (`Asia/Jakarta`).
  2. Atomic cooldowns & daily cap (no `INCR` + `EXPIRE` crash leak; use Lua script or `SET NX EX`).
  3. Permanent opt-out on `optout:1` callback OR Telegram `403 Forbidden: bot was blocked by the user`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Zero proactive outreach | Zero spam | Lost conversion on idle/unpaid/dormant users | **Rejected** — fails outreach goal |
| **Option 1: `WF-08` Cron + Redis Atomic Guards + Read-Only Hermes Copy** | 5-min cron, WIB gate, Redis Lua daily cap + `SET NX EX` cooldowns, 20-user batch, static template fallback | Preserves `rkb_internal`, atomic anti-spam, instant disable | Requires new `WF-08` + read-only Hermes endpoint | **Accepted** — clean separation |
| **Option 2: `APScheduler` in Hermes** | Background scheduler inside FastAPI | Direct SQLite access | Violates `rkb_internal` egress isolation & risks duplicate sends | **Rejected** — boundary violation |

- **Decision Outcome & Consequences:**
  - *Positive:* Safe, bounded re-engagement with deterministic anti-spam guarantees.
  - *Negative / Debt:* Requires keeping `outreach:optout:{chat_id}` synchronized with `customer_profiles.opt_out_proactive`.
  - *Reversibility / One-Way Door Classification:* Reversible by deactivating `WF-08` (`active: false`).

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy Hermes read-only `/v1/outreach/copy` & candidate query first, then import `WF-08` (`active: false` until verified in preprod).
- **Rollback Path:** Deactivate `WF-08` in n8n and `git restore workflows/wf08-proactive-outreach.json`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/outreach/copy` | `WF-08 -> Hermes` | HTTP (`rkb_internal`) | `3000 ms` | `(chat_id, trigger, window)` |
| `Redis Lua Daily Cap + Cooldown` | `WF-08 -> Redis` | Redis RESP3 | `< 50 ms` | `outreach:cooldown:{chat_id}:{trigger}` |
| `Telegram sendMessage` | `WF-08 -> Telegram` | HTTPS Bot API | `4000 ms` | `(chat_id, trigger, cycle)` |

### 3.2 Persistence, Cache & Lock Contracts

- **Redis Keys & TTLs:**
  - `outreach:optout:{chat_id}` -> `"1"` (no TTL, permanent until user explicitly re-enables).
  - `outreach:cooldown:{chat_id}:consult` -> `SET ... NX EX 259200` (72h cooldown; eligible after 3h idle).
  - `outreach:cooldown:{chat_id}:qris` -> `SET ... NX EX 1800` (one-shot reminder 10–15m before `expires_at` via `ZRANGEBYSCORE orders:pending_expiry`).
  - `outreach:cooldown:{chat_id}:dormant` -> `SET ... NX EX 2592000` (30d cooldown; eligible after `>= 14d` inactive).
  - `outreach:daily:{chat_id}:{YYYYMMDD}` -> Atomic Lua `INCR` + `EXPIRE 86400` enforcing max `1` proactive message/day (bypassed only by active QRIS reminder).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> QuietCheck: 5-Min Cron
    QuietCheck --> NoOp: Outside 08:00-21:00 WIB
    QuietCheck --> CandidateScan: Inside 08:00-21:00 WIB (Max 20)
    CandidateScan --> OptedOut: optout == 1
    CandidateScan --> CooldownBlocked: Redis Lock / Daily Cap Hit
    CandidateScan --> Dispatched: Lock Acquired + Copy Built
    Dispatched --> OptedOut: Telegram 403 Blocked
    Dispatched --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `QuietCheck -> NoOp` | `CRON_TICK` | `hour < 8 \|\| hour >= 21` (`Asia/Jakarta`) | `NoOp` | Exit immediately (0 Redis/Hermes calls) |
| `CandidateScan -> Dispatched` | `ELIGIBLE` | `optout != 1` AND Lua cap OK AND `SET NX EX` OK | `Dispatched` | Call Hermes `/v1/outreach/copy` (fallback static HTML) + send with `🔕 Jangan ingatkan lagi` |
| `Dispatched -> OptedOut` | `TG_403_BLOCKED` | HTTP `403` `bot was blocked by the user` | `OptedOut` | `SET outreach:optout:{chat_id} 1` (never retry) |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-004-outreach-copy.json",
  "title": "OutreachCopyRequest",
  "type": "object",
  "properties": {
    "chatId": { "type": "string", "minLength": 1 },
    "trigger": { "type": "string", "enum": ["consult", "qris", "dormant"] },
    "orderId": { "type": ["string", "null"] },
    "minutesRemaining": { "type": ["integer", "null"], "minimum": 1, "maximum": 30 }
  },
  "required": ["chatId", "trigger"],
  "unevaluatedProperties": false
}
```

```typescript
export type OutreachTrigger = "consult" | "qris" | "dormant";

export interface OutreachCopyRequest {
  readonly chatId: string;
  readonly trigger: OutreachTrigger;
  readonly orderId?: string | null;
  readonly minutesRemaining?: number | null;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Hermes `/v1/outreach/copy` | Timeout (`> 3000 ms`) or `5xx` | Personalized copy unavailable | HTTP error / timeout | Fallback to deterministic static HTML template in `WF-08` |
| Telegram `sendMessage` | `403 Forbidden: bot was blocked` | Delivery fails | HTTP `403` | Auto-set `outreach:optout:{chat_id} = 1`; never retry |
| Redis Daily Cap | Crash between `INCR` and `EXPIRE` | Key without TTL blocks forever | Avoided by design | Single atomic Lua script executes `INCR` + `EXPIRE` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_OUTREACH_OPTED_OUT` | `409` | No (`4xx`) | Safe; no send | Skip user permanently |
| `RKB_OUTREACH_RATE_LIMITED` | `429` | No | Safe; cooldown active | Wait for next eligible window |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-08` | `POST /v1/outreach/copy`, Redis outreach keys | Mutating `order:*:status` or `stock:{sku}` |
| `TZ_INTERNAL -> TZ_EDGE` | Hermes | Return read-only copy text | Direct Telegram push or cron scheduling |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged opt-out for another user | Verify `from.id === chat_id` on `optout:1` callback | L2 `tg-mock` test |
| **Tampering** | Race condition sends duplicate nudges | Atomic Redis `SET NX EX` + Lua daily cap | L3 Redis (`16379`) test |
| **Repudiation** | Unlogged proactive message | Emit JSON log (`traceId`, `chatIdHash`, `trigger`) | L2 test |
| **Info Disclosure** | Outreach leaks order details to wrong user | Query `order:{id}:meta` by exact `chat_id` match | L2/L3 test |
| **Denial of Service** | 1000-user burst stalls n8n/LLM | Batch cap `<= 20` users per 5-min cycle + `3000 ms` timeout | L2 test |
| **Elevation of Privilege** | Hermes triggers payment/settlement | Read-only `/v1/outreach/copy`; zero Redis write access | L1/L2 test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Emit `traceId`, `trigger`, `batchCount`, `sentCount`, `skippedQuietHours`, `autoOptedOut`.
- **Rollback Triggers:** Deactivate `WF-08` immediately if `403` rate spikes `> 5%` or duplicate send is detected.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-UX4-01** | `WF-08` MUST NOT dispatch any proactive message outside `08:00–21:00 WIB` (`Asia/Jakarta`). | `L2` timezone test | `RKB-UX-04` |
| **INV-UX4-02** | `outreach:optout:{chat_id}` MUST block all 3 outreach triggers and MUST be set automatically on Telegram `403` blocked errors. | `L3` Redis + `tg-mock` | `RKB-UX-04` |
| **INV-UX4-03** | Daily outreach cap and per-trigger cooldowns MUST execute atomically via Redis Lua / `SET NX EX` without TTL-less key leaks. | `L3` Redis (`16379`) | `RKB-UX-04` |
