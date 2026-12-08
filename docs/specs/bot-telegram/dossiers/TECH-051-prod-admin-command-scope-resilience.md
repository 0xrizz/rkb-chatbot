---
id: TECH-051
title: "Production Admin Command Scope Registration Resilience"
category: technical-spec
status: accepted
domain: "bot-telegram"
date: "2026-12-08"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-051: Production Admin Command Scope Registration Resilience

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context `telegram-gateway` (`bot/`), origin issue `ISS-001`.
  - Brownfield production-phase fix: in `docker-compose.prod.yml`, `services.bot` (`rkb-bot-prod`) runs `BOT_MODE=webhook` and calls `registerBotCommands(bot, config.adminChatIds)` during `main()` startup before `Bun.serve(...)` and `registerWebhook(bot, config)`.
  - When `ADMIN_CHAT_ID` in `.env.prod` has not yet initiated a `/start` chat with the production bot, Telegram Bot API `setMyCommands` with `{ scope: { type: "chat", chat_id } }` returns `400 Bad Request: chat not found`. Without per-`chatId` fault isolation, this rejects `main()` and triggers `process.exit(1)`, causing a container restart loop (`restart: unless-stopped`) that also blocks `rkb-cloudflared-prod`.
  - Zero `ONE_WAY_DOOR_GLOBS` touched (`bot/src/bot.ts` and `bot/tests/routing.test.ts` only; no edits to `workflows/**`, `workers/**`, `hermes/**`, `scripts/lua/**`, or `docker-compose*.yml`).
- **Explicit Non-Goals (with Rationale):**
  - **Swallowing `PUBLIC_COMMANDS` registration failures:** Excluded — *Rationale:* Failing to register default public commands indicates invalid `BOT_TOKEN` or network outage at startup and MUST still fail fast.
  - **Automatic retry/backoff loop for unreachable `adminChatIds`:** Excluded — *Rationale:* `400 Bad Request: chat not found` is a non-retryable client precondition until the admin sends `/start`; retrying at startup delays `/health` readiness unnecessarily.
  - **Runtime dynamic command re-registration on `/start`:** Excluded — *Rationale:* Admin `/settle` command handler already enforces `adminChatIds` authorization; menu scope registration is a convenience UX and can be refreshed on next deploy.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Telegram Bot API (External)"]
        TG["Telegram Bot API (api.telegram.org)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge & Gateway (rkb_prod_egress)"]
        CF["Cloudflare Tunnel (rkb-cloudflared-prod)"]
        BOT["rkb-bot-prod (bot/src/index.ts + bot.ts)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
    end

    BOT -->|"1. setMyCommands(PUBLIC_COMMANDS) [fail-fast]"| TG
    BOT -->|"2. setMyCommands(adminCommands, scope:chat) [try/catch + warn]"| TG
    BOT -->|"3. Bun.serve(:3000) + setWebhook"| CF
    CF --> TG
    BOT -->|"idemp:tg:{update_id}"| REDIS
    BOT -->|"rkb_internal"| HERMES
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Startup Liveness:** `rkb-bot-prod` MUST reach `Bun.serve` (`/health` HTTP 200) and `registerWebhook` even when an `ADMIN_CHAT_ID` has not started the bot yet.
  2. **Fail-Fast Auth/Token Integrity:** `setMyCommands(PUBLIC_COMMANDS)` MUST still reject and abort startup on invalid `BOT_TOKEN` (`401`) or unreachable Telegram API.
  3. **Minimal Footprint:** Zero new dependencies, zero `ONE_WAY_DOOR_GLOBS` changes, deterministic structured warning log on skipped `chatId`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Unguarded `for (const chatId of adminChatIds)` `setMyCommands` | Zero code change | Causes `process.exit(1)` restart loop on `400 chat not found` | **Rejected** — fails Startup Liveness |
| **Option 1: Per-Chat Try/Catch + Warn** | Fail-fast on `PUBLIC_COMMANDS`; wrap each `adminChatIds` `setMyCommands` in `try/catch` with `console.warn` | Satisfies all 3 drivers; minimal diff; preserves multi-admin partial success | Admin `/` menu lacks `/settle` hint until next restart after `/start` | **Accepted** — minimal blast radius |
| **Option 2: Catch All `setMyCommands` Errors** | Wrap both `PUBLIC_COMMANDS` and `adminChatIds` in `try/catch` | Never crashes on `setMyCommands` | Masks `401 Unauthorized` / invalid `BOT_TOKEN` until webhook fails | **Rejected** — violates Fail-Fast Auth/Token Integrity |

- **Decision Outcome & Consequences:**
  - *Positive:* Eliminates production restart loops when provisioning a fresh `BOT_TOKEN` before admins initiate `/start`; partial `adminChatIds` lists still register valid chat IDs.
  - *Negative / Debt:* An admin who has not initiated `/start` before container boot will not see `/settle` in Telegram's `/` autocomplete menu until the next bot restart (though `/settle` command authorization in `bot/src/bot.ts` still works).
  - *Reversibility / One-Way Door Classification:* Fully reversible (`git restore bot/src/bot.ts bot/tests/routing.test.ts`); zero `ONE_WAY_DOOR_GLOBS` impacted.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy updated `bot/src/bot.ts` with `try/catch` around per-`chatId` admin `setMyCommands` and regression unit test in `bot/tests/routing.test.ts`. No Redis or env migration required.
- **Rollback Path:** `git restore -- bot/src/bot.ts bot/tests/routing.test.ts` and redeploy `rkb-bot-prod`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `registerBotCommands(bot, adminChatIds)` | Outbound (Startup) | HTTPS + `BOT_TOKEN` (`setMyCommands`) | Startup (`< 5 s` per call) | Stateless overwrite (Telegram `setMyCommands`) |
| `POST /webhook/tg` | Inbound | HTTPS + `X-Telegram-Bot-Api-Secret-Token` | `< 50 ms` (Pola A) | `idemp:tg:{update_id}` |
| `GET /health` | Inbound (Docker healthcheck) | HTTP `:3000` | `< 50 ms` | Read-only |

- **Contract Stability:** `registerBotCommands(bot: Bot, adminChatIds: readonly number[]): Promise<void>` signature remains unchanged.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `registerBotCommands` performs zero Redis writes and acquires zero locks.
  - Existing `idemp:tg:{update_id}` (`SET ... NX EX 900`) and `cb:state:hermes` contracts remain unchanged.
- **Logging Contract:**
  - On per-`chatId` failure, emit `console.warn("registerBotCommands skipped admin chat scope", { chatId, error })` where `error` is `error instanceof Error ? error.message : String(error)` (never logging `BOT_TOKEN` or full request URL).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> RegisterPublic: main() calls registerBotCommands
    RegisterPublic --> RegisterAdmins: PUBLIC_COMMANDS 200 OK
    RegisterPublic --> StartupFailed: PUBLIC_COMMANDS Error (fail-fast)
    state RegisterAdmins {
        [*] --> NextAdminChat
        NextAdminChat --> AdminScopeSet: setMyCommands 200 OK
        NextAdminChat --> AdminScopeSkipped: 400 chat not found / Error (console.warn)
        AdminScopeSet --> NextAdminChat: more adminChatIds
        AdminScopeSkipped --> NextAdminChat: more adminChatIds
        AdminScopeSet --> Done: all adminChatIds processed
        AdminScopeSkipped --> Done: all adminChatIds processed
    }
    RegisterAdmins --> Ready: Bun.serve + registerWebhook
    StartupFailed --> [*]
    Ready --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> RegisterPublic` | `STARTUP_COMMANDS` | `bot` initialized with `BOT_TOKEN` | `RegisterPublic` | `POST setMyCommands(PUBLIC_COMMANDS)` |
| `RegisterPublic -> RegisterAdmins` | `PUBLIC_OK` | Telegram returns `200 { ok: true }` | `RegisterAdmins` | Iterate `adminChatIds` |
| `RegisterPublic -> StartupFailed` | `PUBLIC_ERROR` | Telegram rejects `PUBLIC_COMMANDS` | `StartupFailed` | Throw error; `main()` exits `1` |
| `NextAdminChat -> AdminScopeSet` | `ADMIN_OK` | Telegram returns `200 { ok: true }` | `AdminScopeSet` | `/settle` added to chat scope |
| `NextAdminChat -> AdminScopeSkipped` | `ADMIN_ERROR` | `setMyCommands` throws for `chatId` | `AdminScopeSkipped` | `console.warn` with `chatId` + `error` |
| `RegisterAdmins -> Ready` | `ALL_ADMINS_DONE` | Loop completes (0 or more skipped) | `Ready` | Proceed to `Bun.serve` + `registerWebhook` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-051-admin-command-scope-skip.json",
  "title": "AdminCommandScopeSkipEvent",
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
    "event": { "const": "registerBotCommands skipped admin chat scope" },
    "chatId": { "type": "integer" },
    "error": { "type": "string", "minLength": 1 },
    "problem": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["event", "chatId", "error"],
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

export interface AdminCommandScopeSkipEvent {
  readonly event: "registerBotCommands skipped admin chat scope";
  readonly chatId: number;
  readonly error: string;
  readonly problem?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `setMyCommands(PUBLIC_COMMANDS)` | `401 Unauthorized` / network error | Bot cannot function | Rejection in `registerBotCommands` | Fail-fast throw -> `process.exit(1)` |
| `setMyCommands(adminCommands, chat)` | `400 Bad Request: chat not found` | Single admin chat lacks `/settle` hint | `catch (error)` per `chatId` | `console.warn` + continue loop |
| `setMyCommands(adminCommands, chat)` | `429 Too Many Requests` / `5xx` | Single admin chat lacks `/settle` hint | `catch (error)` per `chatId` | `console.warn` + continue loop; webhook startup unaffected |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_TG_PUBLIC_CMD_FAILED` | `502` | Yes (`5xx` / transient) | `setMyCommands` is idempotent overwrite | Fail startup; container supervisor restarts |
| `RKB_TG_ADMIN_SCOPE_SKIPPED` | `400` | No (`4xx` chat not found) | Safe; per-chat scope skipped without side effects | Admin initiates `/start`; warning logged |
| `RKB_TG_RATE_LIMITED` | `429` | Yes (`429`) | Safe; `setMyCommands` is idempotent overwrite | Log warning on admin scope; do not block webhook |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_PUBLIC` | `rkb-bot-prod` | HTTPS `setMyCommands` / `setWebhook` using `BOT_TOKEN` | Logging `BOT_TOKEN` in `console.warn` |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Bot API | Signed `POST /webhook/tg` (`X-Telegram-Bot-Api-Secret-Token`) | Unauthenticated webhook injection |
| `TZ_EDGE -> TZ_INTERNAL` | `rkb-bot-prod` | `rkb_internal` Redis + Hermes `:8642` | Direct SQLite or host filesystem access |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unverified admin invoking `/settle` | `/settle` handler checks `config.adminChatIds` independently of `setMyCommands` | `L1` (`routing.test.ts`) |
| **Tampering** | Partial command list corrupting public scope | `PUBLIC_COMMANDS` registered before admin loop and fails fast | `L1` (`routing.test.ts`) |
| **Repudiation** | Silent swallow of failed admin scope | `console.warn("registerBotCommands skipped admin chat scope", { chatId, error })` | `L1` (`routing.test.ts`) |
| **Info Disclosure** | `BOT_TOKEN` leaked in error log | Log `error instanceof Error ? error.message : String(error)` and `chatId` only | `L1` + `edge/cli.ts check` |
| **Denial of Service** | Unstarted `ADMIN_CHAT_ID` causes prod restart loop | Per-`chatId` `try/catch` isolates `400 chat not found` from `main()` | `L1` (`routing.test.ts`) |
| **Elevation of Privilege** | Failed admin scope grants public `/settle` | `setMyCommands` is UI hint only; handler authorization remains enforced | `L1` (`routing.test.ts`) |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `console.warn("registerBotCommands skipped admin chat scope", { chatId, error })` MUST NOT include `BOT_TOKEN` or request URLs containing the bot token.
- **Rollback Triggers:**
  - Revert if `PUBLIC_COMMANDS` failure is silently swallowed or if `routing.test.ts` fails.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | TypeScript typecheck (`tsc --noEmit -p bot/tsconfig.json`) | In-memory | `tdd/cli.ts verify --layer L0` |
| `L1` | Unit & boundary logic (`bot/tests/routing.test.ts` with `tgFetch` fake) | Bun test runner | `tdd/cli.ts verify --layer L1` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `registerBotCommands` MUST fail fast when `setMyCommands(PUBLIC_COMMANDS)` rejects. | `L1` (`bot/tests/routing.test.ts`) | `TKT-001` |
| **INV-02** | `registerBotCommands` MUST catch per-`chatId` `setMyCommands` errors for `adminChatIds`, emit `console.warn` with `chatId` and sanitized `error`, and continue remaining registrations and startup. | `L1` (`bot/tests/routing.test.ts`) | `TKT-001` |
| **INV-03** | Admin command authorization in `/settle` MUST remain independent of `setMyCommands` registration outcome. | `L1` (`bot/tests/routing.test.ts`) | `TKT-001` |

```bash
# Phase 1 & Phase 2 Gate Commands
bun run .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json
(cd bot && bun test tests/routing.test.ts && bunx tsc --noEmit -p tsconfig.json)
```
