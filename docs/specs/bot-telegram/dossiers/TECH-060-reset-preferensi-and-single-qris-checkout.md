---
id: TECH-060
title: "Deterministic /reset_preferensi Epoch Rotation & Single-Message QRIS Checkout"
category: technical-spec
status: accepted
domain: "bot-telegram"
date: "2026-12-09"
decision_makers:
  - architect
governing_tickets: []
supersedes: []
---

# TECH-060: Deterministic `/reset_preferensi` Epoch Rotation & Single-Message QRIS Checkout

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield change inside `bot-telegram` (`bot/src/bot.ts`, `bot/tests/`), resolving `ISS-001` from live QA run `qa-1796783247145` (`UF2-04` and `UF6-01`).
  - Zero One-Way Door paths (`scripts/lua/**`, `workflows/**`, `hermes/**`, `workers/**`, `docker-compose*.yml`) are touched.
  - Verified against `grammyjs/grammY` (`src/composer.ts:385-390`, `src/core/api.ts:2645-2651`) and `redis/ioredis` (`lib/utils/RedisCommander.ts:1468-1472, 2376`) via `context7`.
- **Explicit Non-Goals (with Rationale):**
  - **Hermes Compaction Tuning:** Deferred (`Q2`); rotating `rkb:epoch:{chatId}` deterministically in `bot/` isolates sessions without modifying `hermes/config.yaml`.
  - **`WF-07` Workflow Changes:** `workflows/wf07-checkout.json` already delivers the authoritative QRIS photo message; no n8n node edits are needed.
  - **New RedisStore Methods:** `bot/src/redis.ts` already provides `incr(key)` and `del(key)`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Bot Gateway (bot:3000)"]
        BOT["grammY bot.ts (/reset_preferensi & checkout:confirm)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
        WF07["n8n WF-07 Checkout (:5678)"]
    end

    TG --> CF --> BOT
    BOT -->|"/reset_preferensi: INCR rkb:epoch:{chatId}, DEL draft/pref"| REDIS
    BOT -->|"Free-text only: X-Hermes-Session-Id rkb:tg:{chatId}:v{epoch}"| HERMES
    BOT -->|"checkout:confirm -> 1 QRIS photo from WF-07"| WF07
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `/reset_preferensi` MUST execute deterministically in `< 50 ms` without calling Hermes `:8642`, atomically incrementing `rkb:epoch:{chatId}` and clearing `draft:{chatId}` + `rkb:pref:{chatId}`.
  2. `bot.command("reset_preferensi", ...)` MUST be registered before `bot.on("message:text", ...)` in `grammY` middleware order and included in `PUBLIC_COMMANDS` (`setMyCommands`).
  3. `submitCheckout` MUST NOT send a trailing `"Pesanan diterima!"` text message after `WF-07` returns `200` (since `WF-07` already sent the QRIS photo), while preserving `clearOrderDraft(redis, chatId)`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `/reset_preferensi` unimplemented and keep trailing `"Pesanan diterima!"` | Zero edits | Fails `UF2-04` (`> 30s` Hermes stall) and `UF6-01` (late ack race); violates `spec.md:103` | **Rejected** |
| **Option 1: Deterministic Command + Single-Message Checkout** | Register `bot.command("reset_preferensi")` + `PUBLIC_COMMANDS`; `INCR rkb:epoch:{chatId}`, `clearOrderDraft`, `DEL rkb:pref:{chatId}`; remove post-`WF-07` `"Pesanan diterima!"` | Satisfies `< 50 ms` reset, clean epoch rotation, and 1-message QRIS UX | Requires updating any `bot/tests/` expectations for post-`WF-07` message count | **Accepted** |
| **Option 2: Pre-`WF-07` Ack + Client Filter Only** | Send `"Pesanan diterima!"` before `WF-07` | Keeps ack text | Still sends redundant message for QRIS orders; leaves `/reset_preferensi` broken | **Rejected** |

- **Decision Outcome & Consequences:**
  - *Positive:* Eliminates Hermes compaction coupling on `/reset_preferensi` and eliminates out-of-order post-QRIS messages on Telegram.
  - *Negative / Debt:* Users no longer receive a separate `"Pesanan diterima!"` text after the QRIS photo; the QRIS photo caption from `WF-07` is the single confirmation.
  - *Reversibility / One-Way Door Classification:* Fully reversible TypeScript change in `bot/src/bot.ts` (no One-Way Door).

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy updated `bot/` container; existing `rkb:epoch:{chatId}` keys continue monotonically from their current integer values (`0 -> 1 -> 2 ...`).
- **Rollback Path:** `git revert` commit on `bot/src/bot.ts` and `bot/tests/`; no Redis schema migration required.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency / State Key |
| :--- | :--- | :--- | :--- | :--- |
| `/reset_preferensi` | Inbound (Telegram) | `grammY` `bot.command` (`Context.has.command`) | `< 50 ms` (no Hermes call) | `rkb:epoch:{chatId}` (`INCR`), `draft:{chatId}` (`DEL`), `rkb:pref:{chatId}` (`DEL`) |
| `PUBLIC_COMMANDS` (`setMyCommands`) | Outbound (Telegram) | HTTPS `BOT_TOKEN` | Startup | `reset_preferensi` registered in command list |
| `submitCheckout` (`checkout:confirm`) | Internal (`WF-07`) | HTTP `POST /webhook/checkout` (`rkb_internal`) | `15_000 ms` | `clearOrderDraft(redis, chatId)` on `res.ok`; `0` extra `replyHtml` calls on `res.ok` |

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & Mutation Policy:**
  - `rkb:epoch:{chatId}`: Monotonic integer counter mutated via `await redis.incr(\`rkb:epoch:${chatId}\`)`. Subsequent free-text turns read `rkb:epoch:{chatId}` to form `X-Hermes-Session-Id: rkb:tg:${chatId}:v${epoch}`.
  - `draft:{chatId}`: Cleared via `await clearOrderDraft(redis, chatId)` (`redis.del(\`draft:${chatId}\`)`).
  - `rkb:pref:{chatId}`: Cleared via `await redis.del(\`rkb:pref:${chatId}\`)` (safe no-op returning `0` when absent).
- **Strict JSON Schema Draft 2020-12 & TypeScript Contract:**

```typescript
export interface ResetPreferensiResult {
  readonly chatId: number;
  readonly nextEpoch: number;
  readonly clearedDraft: boolean;
  readonly clearedPref: boolean;
}
```

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$defs": {
    "ResetPreferensiResult": {
      "type": "object",
      "required": ["chatId", "nextEpoch", "clearedDraft", "clearedPref"],
      "properties": {
        "chatId": { "type": "integer" },
        "nextEpoch": { "type": "integer", "minimum": 1 },
        "clearedDraft": { "type": "boolean" },
        "clearedPref": { "type": "boolean" }
      },
      "unevaluatedProperties": false
    }
  }
}
```

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Idle: Session Epoch vN
    Idle --> Resetting: /reset_preferensi
    Resetting --> Idle: INCR rkb:epoch:{chatId} + DEL draft & pref (vN+1)
    Idle --> AwaitingConfirm: OrderDraft complete
    AwaitingConfirm --> DelegatedWF07: checkout:confirm -> WF-07 200
    DelegatedWF07 --> Idle: clearOrderDraft (0 extra text msgs)
```

| Current State | Event | Guard | Next State | Side Effect |
| :--- | :--- | :--- | :--- | :--- |
| `Idle (vN)` | `/reset_preferensi` | `ctx.chat?.id` defined | `Idle (vN+1)` | `INCR rkb:epoch:{chatId}`, `clearOrderDraft`, `DEL rkb:pref:{chatId}`, deterministic HTML reply (`< 50 ms`), `0` Hermes calls |
| `AwaitingConfirm` | `checkout:confirm` | `isCheckoutAllowed(draft) === true` & `WF-07` returns `200` | `Idle` | `clearOrderDraft(redis, chatId)`; **no** trailing `"Pesanan diterima!"` `replyHtml` |
| `AwaitingConfirm` | `checkout:confirm` | `WF-07` returns non-`200` (`!== 422`) | `AwaitingConfirm` | `replyHtml` busy fallback; draft preserved |

## 4. Security, Failure Modes & Verification Matrix

### 4.1 STRIDE Threat Model

| Category | Trust Zone | Threat | Mitigation |
| :--- | :--- | :--- | :--- |
| **Spoofing** | `TZ_PUBLIC` | Forged `/reset_preferensi` webhook update | `X-Telegram-Bot-Api-Secret-Token` validated at `bot/src/server.ts` before `bot.handleUpdate` |
| **Tampering** | `TZ_EDGE` | Cross-chat epoch mutation | `chatId` derived strictly from authenticated `ctx.chat.id` |
| **Repudiation** | `TZ_EDGE` | Unaudited state reset | Deterministic reply confirms reset; Redis `rkb:epoch:{chatId}` increments monotonically |
| **Information Disclosure** | `TZ_PUBLIC` | Error stack / Redis URL leaked in reply | Catch/guard Redis errors without echoing internal URIs or secrets |
| **Denial of Service** | `TZ_INTERNAL` | `/reset_preferensi` stalling Hermes `:8642` during compaction | Handled deterministically in `bot/` before `bot.on("message:text")`; zero Hermes calls |
| **Elevation of Privilege** | `TZ_EDGE` | `/reset_preferensi` bypassing `checkout:confirm` gate | Clears `draft:{chatId}` cleanly; cannot invoke `WF-07` |

### 4.2 Normative Invariants (`INV-*`) & Verification Matrix

| ID | Normative Requirement (RFC 2119) | Seam & Layer | Verification Command |
| :--- | :--- | :--- | :--- |
| `INV-BOT-01` | `bot.command("reset_preferensi", ...)` SHALL be registered before `bot.on("message:text", ...)` and listed in `PUBLIC_COMMANDS`. | `L1` / `L2` (`bot/tests/bot.test.ts`, `bot/tests/routing.test.ts`) | `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)` |
| `INV-BOT-02` | `/reset_preferensi` SHALL atomically `INCR rkb:epoch:{chatId}`, clear `draft:{chatId}` and `rkb:pref:{chatId}`, reply deterministically in `< 50 ms`, and make `0` calls to Hermes `:8642`. | `L1` / `L2` (`bot/tests/bot.test.ts`) | `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)` |
| `INV-BOT-03` | `submitCheckout` SHALL call `clearOrderDraft(redis, chatId)` when `invokeWf07Checkout` succeeds (`res.ok`) and SHALL NOT send a trailing `"Pesanan diterima!"` `replyHtml` message. | `L1` / `L2` (`bot/tests/routing.test.ts`) | `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)` |
