---
id: TECH-017
title: "WF-01 and WF-02 Pre-Production Parameterization and ADMIN_CHAT_ID Command Routing"
category: technical-spec
status: accepted
domain: "conversational-intake"
date: "2026-12-02"
decision_makers: ["architect"]
governing_tickets: ["BOT-17"]
supersedes: []
---

# TECH-017: WF-01 and WF-02 Pre-Production Parameterization and ADMIN_CHAT_ID Command Routing

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: Pre-production `$env.*` parameterization of `workflows/wf01-ingress.json` (currently 15 nodes) and `workflows/wf02-intake.json` (currently 16 nodes), plus an `ADMIN_CHAT_ID` manual settlement command routing branch in `WF-02` supporting `ADR-0002` (`TECH-016`), governed by `BOT-17`.
  - Brownfield constraint: `wf01-ingress.json` hardcodes `'RKB_TELEGRAM_WEBHOOK_SECRET'`, `'rkb-redis'`, and `'WF02_INTAKE_WORKFLOW_ID'`; `wf02-intake.json` hardcodes `'rkb-redis'`, `http://hermes:8642/v1/chat/completions`, and `http://tg-mock:8081/botRKB_TELEGRAM_BOT_TOKEN/{answerCallbackQuery,sendMessage}`. Both workflows must maintain `active: false` in git, `<= 25` nodes per workflow, and Pola A `< 50 ms` Fast-ACK at `WF-01`.
  - Touches `workflows/**`, which is a **One-Way Door** path requiring explicit `[One-Way Door]` human approval before Stage 4 execution.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `hermes/src/api/app.py` or `workers/`:** Excluded because `BOT-17` is scoped to `WF-01` and `WF-02` n8n wiring.
  - **Changing Pola A `idemp:tg:{update_id}` (`NX EX 900`) or 3-Tier Circuit Breaker state machine:** Excluded; existing Redis keyspace and CB semantics remain intact.
  - **Routing `/settle` synchronously inside `WF-01`:** Excluded because synchronous command execution on the webhook thread would breach the `< 50 ms` Pola A SLA.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API (Users & ADMIN_CHAT_ID)"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (:5678, Pola A < 50 ms)"]
        WF01["WF-01 Ingress (15 Nodes, $env.RKB_TELEGRAM_WEBHOOK_SECRET)"]
        WF02["WF-02 Intake (<= 25 Nodes, Admin Branch + CB)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 ($env.REDIS_HOST || rkb-redis:6379)")]
        HERMES["Hermes Co-Processor ($env.HERMES_BASE_URL || hermes:8642)"]
        WF04["WF-04 Settlement Matching"]
    end

    TG --> CF --> WF01
    WF01 -->|"SET idemp:tg:{id} NX EX 900 + 200 ACK (< 50 ms)"| REDIS
    WF01 -->|"Async Execute ($env.WF02_INTAKE_WORKFLOW_ID)"| WF02
    WF02 -->|"If /settle & ADMIN_CHAT_ID -> Lookup + Settle"| WF04
    WF02 -->|"Else -> CB Check + Chat"| HERMES
    WF02 -->|"CB State & Replies ($env.TELEGRAM_API_BASE)"| REDIS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Pola A `< 50 ms` p99 Ingress SLA:** `WF-01` MUST remain at 15 nodes with zero synchronous external HTTP calls or heavy branching on the webhook thread.
  2. **Single Workflow JSON Across Dev & Pre-Prod:** `wf01-ingress.json` and `wf02-intake.json` MUST work identically in `docker-compose.dev.yml` (`tg-mock:8081`) and `docker-compose.preprod.yml` (`https://api.telegram.org`) via `$env.*` expressions with dev defaults.
  3. **Node Budget & Admin Fallback Isolation:** `WF-02` MUST accommodate the `ADMIN_CHAT_ID` `/settle <order_id>` branch within `<= 25` nodes (currently 16, leaving 9 nodes of headroom).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep hardcoded `tg-mock:8081` and literal `'RKB_TELEGRAM_WEBHOOK_SECRET'` | Zero edits | Fails 100% of pre-production Telegram requests | **Rejected** — fails Driver 2 |
| **Option 1: `$env.*` Expressions + `WF-02` Admin Branch** | Parameterize `WF-01`/`WF-02` via `$env.*` (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`) with dev fallbacks; add `ADMIN_CHAT_ID` `/settle` branch in `WF-02` | Preserves `< 50 ms` `WF-01`, stays `<= 25` nodes in `WF-02`, zero manual UI credential seeding | Requires `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` in n8n container | **Accepted** — satisfies all hard drivers |
| **Option 2: n8n Native Credentials + `$vars.*` + `WF-01` Command Branch** | Seed encrypted credentials via CLI and inspect `/settle` in `WF-01` | Keeps `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` | Adds out-of-band credential bootstrap and risks `WF-01` latency/node bloat | **Rejected** — fails Drivers 1 & 2 |

- **Decision Outcome & Consequences:**
  - *Resolved `BOT-17` `Q-01` (Blocking — `$env.*` Policy):* Adopt `$env.*` expressions across `WF-01` and `WF-02` backed by `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` in `docker-compose.preprod.yml` (and `.env.preprod`), matching `WF-04` (`TECH-016`).
  - *Resolved `BOT-17` `Q-02` (Blocking — `WF-01` Latency):* Reading `$env.RKB_TELEGRAM_WEBHOOK_SECRET` in `wf01-verify-input` is an in-memory process env lookup (`< 0.1 ms`), adding zero measurable latency to the `< 50 ms` Pola A budget.
  - *Resolved `BOT-17` `Q-03` (Blocking — `TELEGRAM_BOT_TOKEN` Log Redaction):* `wf02-log-err` MUST sanitize error payloads to strip `bot<TOKEN>` URL segments before logging, and pre-production n8n MUST set `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` so bot tokens in HTTP Request URLs are not persisted in execution history.
  - *Resolved `BOT-17` `Q-04` (Blocking — Redis Alias in Pre-Prod):* `docker-compose.preprod.yml` retains `rkb-redis` as the service/alias on `rkb_internal:6379`, and `WF-01`/`WF-02` Redis nodes use `={{ $env.REDIS_HOST || 'rkb-redis' }}` for explicit override capability.
  - *`ADMIN_CHAT_ID` Routing in `WF-02`:* `WF-02` adds a bounded branch (5 nodes: `Is Admin Settle Cmd?`, `Resolve Order Nominal`, `If Order Found?`, `Invoke WF-04 Admin Settle`, `Format Admin Reply`) after `Has Callback Query?` / `Answer Callback Query`, bringing `WF-02` from 16 to 21 nodes (`<= 25`). Non-admin `/settle` messages are NOT authorized and either fall through with a generic denial or are ignored without touching `WF-04`.
  - *Reversibility / One-Way Door Classification:* **One-Way Door** (`workflows/**`).

### 2.1 `[One-Way Door]` Approval & Reversibility Summary

> **[One-Way Door] Explicit Human Approval Required:** Modifying `workflows/wf01-ingress.json` and `workflows/wf02-intake.json` touches `workflows/**` (`ONE_WAY_DOOR_GLOBS`). Stage 4 execution MUST NOT proceed until `approved_one_way_doors` on the active `ExecutionLease` includes `workflows/**`.

- **Migration Path:**
  1. Parameterize `workflows/wf01-ingress.json` (15 nodes) with `$env.RKB_TELEGRAM_WEBHOOK_SECRET`, `$env.REDIS_HOST || 'rkb-redis'`, and `$env.WF02_INTAKE_WORKFLOW_ID`.
  2. Parameterize `workflows/wf02-intake.json` with `$env.TELEGRAM_API_BASE || 'http://tg-mock:8081'`, `$env.RKB_TELEGRAM_BOT_TOKEN`, `$env.REDIS_HOST || 'rkb-redis'`, `$env.HERMES_BASE_URL || 'http://hermes:8642'`, and add the `ADMIN_CHAT_ID` `/settle` branch (`<= 25` nodes total).
  3. Set `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, and required `TELEGRAM_*` / `WF02_INTAKE_WORKFLOW_ID` / `RKB_ADMIN_CHAT_ID` vars in `.env.preprod`.
- **Rollback Path:**
  1. Run `git restore workflows/wf01-ingress.json workflows/wf02-intake.json`.
  2. Re-import the prior workflow JSONs into n8n (`active: false` in git).

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /webhook/tg` (`WF-01`) | Inbound (`TG -> n8n`) | HTTPS + `X-Telegram-Bot-Api-Secret-Token` (`$env.RKB_TELEGRAM_WEBHOOK_SECRET`) | `< 50 ms` (Pola A) | `idemp:tg:{update_id}` (`NX EX 900`) |
| `Execute WF-02` (`WF-01 -> WF-02`) | Internal | n8n `executeWorkflow` (`$env.WF02_INTAKE_WORKFLOW_ID`, async) | Non-blocking | `update_id` + `trace_id` |
| `POST /v1/chat/completions` (`WF-02 -> Hermes`) | Internal (`rkb_internal`) | HTTP (`$env.HERMES_BASE_URL \|\| 'http://hermes:8642'`) | `15 s` | `chat_id` + `trace_id` |
| `POST {TELEGRAM_API_BASE}/bot{TOKEN}/*` | Outbound (`WF-02 -> TG`) | HTTPS (`$env.TELEGRAM_API_BASE` + `$env.RKB_TELEGRAM_BOT_TOKEN`) | `5 s` | `chat_id` / `callback_query_id` |

- **Contract Stability:** `WF-01` -> `WF-02` handoff payload (`update_id`, `chat_id`, `has_valid_chat_id`, `text`, `callback_query_id`, `callback_data`, `execution_id`, `trace_id`) remains backward-compatible.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `idemp:tg:{update_id}` -> `SET ... NX EX 900` in `wf01-redis-idemp` via `$env.REDIS_HOST || 'rkb-redis'`.
  - Circuit Breaker keys in `wf02-cb-check` / `wf02-apply-cb` -> unchanged, addressed via `$env.REDIS_HOST || 'rkb-redis'`.
  - `order:{order_id}:status` -> Read-only lookup in `WF-02` admin `/settle <order_id>` branch before invoking `WF-04` (`admin-{order_id}`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Wf01Validated: Secret & update_id OK
    Wf01Validated --> AckedAndDispatched: idemp NX OK -> 200 ACK (< 50 ms)
    Wf01Validated --> DuplicateDropped: idemp exists -> 200 Dup
    state Wf02Intake {
        [*] --> RouteCheck: Inspect text & chat_id
        RouteCheck --> AdminSettle: /settle & chat_id == ADMIN_CHAT_ID
        RouteCheck --> HermesOrCB: Standard User Message
        AdminSettle --> SendReply: WF-04 Result
        HermesOrCB --> SendReply: Hermes / Tier 3 Reply
    }
    AckedAndDispatched --> Wf02Intake: Async WF02_INTAKE_WORKFLOW_ID
    SendReply --> [*]
    DuplicateDropped --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Wf01Validated` | `TG_WEBHOOK` | `X-Telegram-Bot-Api-Secret-Token === $env.RKB_TELEGRAM_WEBHOOK_SECRET` | `Wf01Validated` | Extract `chat_id`, `text`, `trace_id` |
| `Wf01Validated -> AckedAndDispatched` | `IDEMP_ACQUIRED` | `SET idemp:tg:{id} NX EX 900` returns `OK` | `AckedAndDispatched` | Return `200` (`< 50 ms`), dispatch `WF-02` |
| `RouteCheck -> AdminSettle` | `ADMIN_SETTLE_CMD` | `text` matches `/settle <order_id>` and `chat_id === $env.RKB_ADMIN_CHAT_ID` | `AdminSettle` | Lookup order nominal -> invoke `WF-04` (`admin.manual`) |
| `RouteCheck -> HermesOrCB` | `USER_MESSAGE` | Non-admin or non-`/settle` message | `HermesOrCB` | Check Redis CB -> call Hermes or Tier 3 fallback |
| `AdminSettle / HermesOrCB -> SendReply` | `REPLY_READY` | `has_valid_chat_id === true` | `SendReply` | `POST $env.TELEGRAM_API_BASE/bot$env.RKB_TELEGRAM_BOT_TOKEN/sendMessage` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-017-intake-env.json",
  "title": "IntakePreprodEnvContract",
  "$defs": {
    "Wf01Env": {
      "type": "object",
      "properties": {
        "RKB_TELEGRAM_WEBHOOK_SECRET": { "type": "string", "minLength": 16 },
        "WF02_INTAKE_WORKFLOW_ID": { "type": "string", "minLength": 1 },
        "REDIS_HOST": { "type": "string", "minLength": 1, "default": "rkb-redis" }
      },
      "required": ["RKB_TELEGRAM_WEBHOOK_SECRET", "WF02_INTAKE_WORKFLOW_ID"],
      "unevaluatedProperties": false
    },
    "Wf02Env": {
      "type": "object",
      "properties": {
        "TELEGRAM_API_BASE": { "type": "string", "format": "uri", "default": "http://tg-mock:8081" },
        "RKB_TELEGRAM_BOT_TOKEN": { "type": "string", "minLength": 10 },
        "HERMES_BASE_URL": { "type": "string", "format": "uri", "default": "http://hermes:8642" },
        "REDIS_HOST": { "type": "string", "minLength": 1, "default": "rkb-redis" },
        "RKB_ADMIN_CHAT_ID": { "type": "string", "pattern": "^-?\\d+$" }
      },
      "required": ["TELEGRAM_API_BASE", "RKB_TELEGRAM_BOT_TOKEN", "RKB_ADMIN_CHAT_ID"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "wf01": { "$ref": "#/$defs/Wf01Env" },
    "wf02": { "$ref": "#/$defs/Wf02Env" }
  },
  "required": ["wf01", "wf02"],
  "unevaluatedProperties": false
}
```

```typescript
export interface Wf01EnvContract {
  readonly RKB_TELEGRAM_WEBHOOK_SECRET: string;
  readonly WF02_INTAKE_WORKFLOW_ID: string;
  readonly REDIS_HOST?: string; // defaults to "rkb-redis"
}

export interface Wf02EnvContract {
  readonly TELEGRAM_API_BASE: string; // e.g. "https://api.telegram.org" or "http://tg-mock:8081"
  readonly RKB_TELEGRAM_BOT_TOKEN: string;
  readonly HERMES_BASE_URL?: string; // defaults to "http://hermes:8642"
  readonly REDIS_HOST?: string; // defaults to "rkb-redis"
  readonly RKB_ADMIN_CHAT_ID: string;
}

export interface IntakePreprodEnvContract {
  readonly wf01: Wf01EnvContract;
  readonly wf02: Wf02EnvContract;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `N8N_BLOCK_ENV_ACCESS_IN_NODE` | Left `true` in preprod | `$env.*` evaluates `undefined`; `401` on all webhooks | Smoke test `POST /webhook/tg` | Set `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` in `docker-compose.preprod.yml` |
| `WF02_INTAKE_WORKFLOW_ID` | Wrong or unset workflow ID | `wf01-dispatch-err` triggered after `200` ACK | `wf01-dispatch-err` audit log | Verify `WF02_INTAKE_WORKFLOW_ID` matches imported `WF-02` ID |
| `WF-02` `sendMessage` | Telegram `429` / `5xx` or invalid token | Reply fails | `wf02-log-err` | Log sanitized error (strip `bot<TOKEN>`); never expose token |
| `WF-02` Admin `/settle` | Non-admin user sends `/settle` | Unauthorized settlement attempt | `chat_id !== $env.RKB_ADMIN_CHAT_ID` | Reject/ignore without invoking `WF-04` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_TG_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no state mutated | Verify `X-Telegram-Bot-Api-Secret-Token` |
| `RKB_TG_BAD_UPDATE` | `400` | No (`4xx`) | Safe; no state mutated | Fix Telegram update payload |
| `RKB_REDIS_UNAVAILABLE` | `503` | Yes (`5xx`) | Safe; `idemp:tg:{id}` not acquired | Telegram retries webhook |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Webhook | `POST /webhook/tg` with secret token header | Direct Redis or Hermes access |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-01` / `WF-02` | `rkb_internal` Redis, Hermes (`8642`), `WF-04` | Arbitrary internet egress or Sheets writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged Telegram webhook update | `X-Telegram-Bot-Api-Secret-Token` checked against `$env.RKB_TELEGRAM_WEBHOOK_SECRET` | L2 `WF-01` `401` test |
| **Tampering** | Plaintext tokens committed in `wf01`/`wf02` JSON | `$env.*` expressions only; `active: false` in git | `L0` `lint:security` |
| **Repudiation** | Unattributed admin `/settle` or dispatch error | `trace_id`, `execution_id`, and `chat_id` logged in `wf01-dispatch-err` / `wf02-log-err` | L2 workflow test |
| **Info Disclosure** | `RKB_TELEGRAM_BOT_TOKEN` leaked in n8n logs | `wf02-log-err` strips `bot<TOKEN>` + `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` | L0/L2 log redaction check |
| **Denial of Service** | Slow Hermes or `/settle` stalls `WF-01` | `WF-01` returns `200` in `< 50 ms`; `WF-02` executes asynchronously | L2 `WF-01` latency benchmark |
| **Elevation of Privilege** | Non-admin triggers `/settle <order_id>` | `WF-02` gates `/settle` strictly on `$env.RKB_ADMIN_CHAT_ID` | L2 `WF-02` auth test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `wf01-dispatch-err` and `wf02-log-err` emit structured errors with `trace_id`, `update_id`, and `chat_id`, redacting `RKB_TELEGRAM_BOT_TOKEN` and `RKB_TELEGRAM_WEBHOOK_SECRET`.
- **Rollback Triggers:**
  - Halt rollout if `WF-01` p99 exceeds `50 ms`, `WF-01` or `WF-02` exceeds `25` nodes, or `validate:workflows:deep` fails.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-INT-PRE-01** | `WF-01` and `WF-02` MUST parameterize `RKB_TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_API_BASE`, `RKB_TELEGRAM_BOT_TOKEN`, `WF02_INTAKE_WORKFLOW_ID`, and `REDIS_HOST \|\| 'rkb-redis'` via `$env.*` with zero literal secrets in git. | `L0` `lint:security` + `validate:workflows:deep` | `BOT-17` |
| **INV-INT-PRE-02** | `WF-01` MUST remain at `<= 25` nodes (15 nodes) and return `200 Fast ACK` in `< 50 ms` p99 without synchronous `WF-02` waiting. | `L2` Pola A latency test | `BOT-17` |
| **INV-INT-PRE-03** | `WF-02` MUST remain at `<= 25` nodes and MUST restrict `/settle <order_id>` command routing strictly to `$env.RKB_ADMIN_CHAT_ID`. | `L0` `validate:workflows:deep` + `L2` auth test | `BOT-17` |

### 6.2 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Workflow JSON, node count `<= 25`, secret scan | `validate:workflows:deep`, `lint:security` | `tdd/cli.ts verify --layer L0` |
| `L1` | Expression & payload unit checks | Bun test runner | `tdd/cli.ts verify --layer L1` |
| `L2` | `WF-01` `< 50 ms` ACK + `WF-02` `tg-mock` + `ADMIN_CHAT_ID` | Docker `rkb_internal` (`n8n`, `tg-mock:8081`) | `tdd/cli.ts verify --layer L2` |
| `L3` | Redis `idemp:tg` + CB state | Redis (`16379`) | `tdd/cli.ts verify --layer L3` |
| `L4` | End-to-end Telegram intake & admin settle | `tests/e2e/**` (`architect` / `planner` only) | `evaluateTestsE2eLock` |
