---
id: TECH-066
title: "Compose HERMES_TIMEOUT_MS 60000ms Alignment Across Runtime Profiles"
category: technical-spec
status: accepted
domain: "prod-runtime"
date: "2026-12-09"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-066: Compose HERMES_TIMEOUT_MS 60000ms Alignment Across Runtime Profiles

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: `prod-runtime` container environment injection for `bot` (`rkb-bot-prod`, `rkb-bot-preprod`, `rkb-bot-dev`), originating from `ISS-001` after production forensic evidence on `2026-12-09` (`TimeoutError`, `latencyMs: 45001` for Telegram user `7227123826`).
  - Commit `aebaff8` raised the fallback default in `bot/src/config.ts` (`loadBotConfig`) to `60000` ms, matching Hermes's configured worst-case budget (`run_budget_seconds: 38` + `request_timeout_seconds: 20` = `58 s`). However, `docker-compose.prod.yml`, `docker-compose.preprod.yml`, and `docker-compose.dev.yml` still explicitly inject `HERMES_TIMEOUT_MS=45000`, overriding the `60000` ms code default and causing `bot` to abort valid Hermes turns at `45001 ms`.
  - **One-Way Door Classification:** Touches `docker-compose*.yml` (`ONE_WAY_DOOR_GLOBS`). Requires explicit `[One-Way Door]` approval on the Stage 4 `ExecutionLease` before implementation.
- **Explicit Non-Goals (with Rationale):**
  - **Hermes `max_turns` / `SOUL.md` changes:** Excluded from `prod-runtime` — owned by `hermes-nousresearch` living spec (`hermes/config.yaml`, `hermes/SOUL.md`).
  - **Changing `bot/src/config.ts` or `bot/src/clients.ts`:** Excluded — `loadBotConfig` already defaults `HERMES_TIMEOUT_MS` to `60000` ms when unset/non-positive, and `AbortSignal.timeout(config.hermesTimeoutMs)` already honors the injected value.
  - **Changing `cb:state:hermes` circuit breaker thresholds:** Excluded — `>= 3` consecutive failures within `300 s` remains unchanged.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Webhook"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge / Bot Gateway"]
        BOT["rkb-bot (grammY :3000, HERMES_TIMEOUT_MS=60000)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642, 38s budget + 20s req)"]
    end

    TG --> CF --> BOT
    BOT -->|"SET idemp:tg:{id} NX EX 900 + cb:failures:hermes"| REDIS
    BOT -->|"HTTP POST /v1/chat/completions (AbortSignal 60000ms)"| HERMES
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `bot` HTTP client timeout MUST strictly exceed Hermes's worst-case single-turn budget (`38 s + 20 s = 58 s`) so valid completions (e.g., `55.34 s` observed in production) are not falsely aborted.
  2. All three Compose profiles (`prod`, `preprod`, `dev`) MUST remain parity-aligned to prevent staging/dev from masking production timeout regressions.
  3. Zero runtime code changes in `bot/` or `hermes/` and minimal diff footprint.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `HERMES_TIMEOUT_MS=45000` in Compose | Zero diff | Aborts valid `45s–58s` Hermes turns; trips `cb:failures:hermes` | **Rejected** — fails hard driver #1 |
| **Option 1: Explicit `HERMES_TIMEOUT_MS=60000` in Compose** | Set `HERMES_TIMEOUT_MS=60000` in `prod`, `preprod`, `dev` Compose files | Explicit self-documenting contract; parity across all 3 environments; zero `bot/` code change | Touches `docker-compose*.yml` (One-Way Door) | **Accepted** — satisfies all hard drivers with minimal blast radius |
| **Option 2: Remove `HERMES_TIMEOUT_MS` from Compose** | Rely implicitly on `bot/src/config.ts` `60000` fallback | Minimal YAML | Implicit default can drift silently if container env is inspected | **Rejected** — explicit env contract preferred for `prod-runtime` |

- **Decision Outcome & Consequences:**
  - *Positive:* Eliminates false-positive `TimeoutError` (`45001 ms`) aborts on `45s–58s` Hermes turns while preserving `58 s < 60 s` fail-safe ceiling.
  - *Negative / Debt:* None; `HERMES_TIMEOUT_MS` remains configurable via Compose environment override.
  - *Reversibility / One-Way Door Classification:* One-Way Door (`docker-compose*.yml`) requiring `approved_one_way_doors: ["docker-compose*.yml"]` on `ExecutionLease`; reversible via `git restore` + container recreate.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `HERMES_TIMEOUT_MS=60000` in `docker-compose.prod.yml`, `docker-compose.preprod.yml`, and `docker-compose.dev.yml`, verify via `docker compose config --format json` contract test (`L0`), then recreate `bot` container during cutover.
- **Rollback Path:** `git restore docker-compose.prod.yml docker-compose.preprod.yml docker-compose.dev.yml` and recreate `bot` container (`docker compose up -d bot`).

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` (`bot -> hermes`) | Internal | HTTP (`rkb_internal`) + `X-API-Key` | `60000 ms` (`AbortSignal.timeout`) | `idemp:tg:{update_id}` |
| `docker compose config --format json` | Verification | Local CLI (`L0` contract) | `< 2 s` | Stateless |

- **Contract Stability:** Additive alignment of Compose environment contract; does not break `bot/src/config.ts` (`loadBotConfig`) or `hermes` wire schema.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `idemp:tg:{update_id}` -> `SET ... NX EX 900` (unchanged).
  - `cb:failures:hermes` -> Integer counter (`TTL 300 s`), trips `cb:state:hermes=OPEN` at `>= 3` consecutive failures. Raising `HERMES_TIMEOUT_MS` to `60000` prevents false-positive increments on `45s–58s` turns.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> InFlight: POST /v1/chat/completions (60000ms timer)
    state HermesTurn {
        [*] --> Executing: Under 58s Hermes Budget
        Executing --> Completed: HTTP 200 JSON Reply (<= 60000ms)
        Executing --> Aborted: AbortSignal.timeout(60000)
    }
    InFlight --> HermesTurn: Acquire CB Check
    Completed --> [*]: Reset cb:failures:hermes = 0
    Aborted --> [*]: Increment cb:failures:hermes + Fallback Menu
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> InFlight` | `HERMES_CALL_START` | `cb:state:hermes != OPEN` | `InFlight` | Arm `AbortSignal.timeout(60000)` |
| `Executing -> Completed` | `HERMES_HTTP_200` | `latencyMs <= 60000` | `Completed` | Reset `cb:failures:hermes` to `0`, send reply |
| `Executing -> Aborted` | `TIMEOUT_EXCEEDED` | `latencyMs >= 60000` | `Aborted` | Log `hermes_call_failed`, increment `cb:failures:hermes` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-066-compose-hermes-timeout.json",
  "title": "ComposeHermesTimeoutContract",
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
    "environment": { "type": "string", "enum": ["prod", "preprod", "dev"] },
    "hermesTimeoutMs": { "type": "integer", "minimum": 60000 },
    "hermesWorstCaseBudgetMs": { "type": "integer", "maximum": 58000 },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["environment", "hermesTimeoutMs", "hermesWorstCaseBudgetMs"],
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

export interface ComposeHermesTimeoutContract {
  readonly environment: "prod" | "preprod" | "dev";
  readonly hermesTimeoutMs: number;
  readonly hermesWorstCaseBudgetMs: number;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| Compose `bot.environment` | `HERMES_TIMEOUT_MS` < `60000` | Premature `TimeoutError` at `45s` | `tests/prod/compose-env.test.ts` (`L0`) | Fail-closed CI/contract test asserting `HERMES_TIMEOUT_MS=60000` |
| Hermes Co-Processor | Turn exceeds `60000 ms` | `AbortSignal.timeout` fires | `hermes_call_failed` (`TimeoutError`) | Fallback menu reply + `cb:failures:hermes` trips at `>= 3` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_COMPOSE_DRIFT` | `400` | No (`4xx`) | Static config contract failure | Align Compose `HERMES_TIMEOUT_MS=60000` |
| `RKB_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Telegram `idemp:tg:{update_id}` absorbs retry | Emit fallback menu; user may retry |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Webhook | Authenticated `POST` to `bot:3000` | Direct `hermes:8642` access |
| `TZ_EDGE -> TZ_INTERNAL` | `rkb-bot` | `POST /v1/chat/completions` over `rkb_internal` (`60000 ms` cap) | Unbounded HTTP waits (`> 60000 ms`) |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged Telegram webhook update | `X-Telegram-Bot-Api-Secret-Token` validation | `bot/tests/` |
| **Tampering** | Compose env drift lowers timeout | `L0` Compose contract assertion | `tests/prod/compose-env.test.ts` |
| **Repudiation** | Unlogged timeout abort | Structured `hermes_call_failed` log with `latencyMs` | `bot/src/clients.ts` |
| **Info Disclosure** | Secret leaked in Compose test output | `.env.prod.example` placeholders only | `edge/cli.ts check` |
| **Denial of Service** | Unbounded Hermes hang starves bot | Bounded `60000 ms` `AbortSignal.timeout` + CB | `bot/tests/clients.test.ts` |
| **Elevation of Privilege** | Network isolation bypass | `rkb_internal` bridge preserved | `tests/prod/compose-env.test.ts` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `hermes_call_failed` emits `chatId`, `sessionId`, `errorName`, `errorMessage`, and `latencyMs` without API keys or bot tokens.
- **Rollback Triggers:**
  - Revert `docker-compose*.yml` if `docker compose config` fails or `cb:state:hermes` trips spuriously after deploy.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `docker-compose.prod.yml`, `docker-compose.preprod.yml`, and `docker-compose.dev.yml` MUST set `HERMES_TIMEOUT_MS=60000` for `bot`. | `L0` (`tests/prod/compose-env.test.ts`) | `TKT-001` |
| **INV-02** | `HERMES_TIMEOUT_MS` MUST strictly exceed Hermes worst-case turn budget (`58000 ms`). | `L0` (`tests/prod/compose-env.test.ts`) | `TKT-001` |

```bash
bun test tests/prod/compose-env.test.ts
bun run .agents/scripts/sdd/cli.ts validate --feature prod-runtime --json
```

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Compose YAML & env contract validation | `bun test` + `docker compose config` | `bun test tests/prod/compose-env.test.ts` |
| `L1` | `loadBotConfig` & `AbortSignal` unit tests | `bot/tests/clients.test.ts` | `tdd/cli.ts verify --layer L1` |
