---
id: TECH-063
title: "Bot Observability, Circuit-Breaker TTL, Typing Indicator, Concurrent Callbacks & Async WF-07 Ack"
category: technical-spec
status: accepted
domain: "bot-telegram"
date: "2026-12-09"
decision_makers:
  - architect
governing_tickets:
  - ISS-001
supersedes: []
---

# TECH-063: Bot Observability, Circuit-Breaker TTL, Typing Indicator, Concurrent Callbacks & Async WF-07 Ack

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield reliability and latency remediation inside `bot-telegram` (`bot/src/bot.ts`, `bot/src/redis.ts`, `bot/tests/`), resolving `ISS-001` from forensic investigation `RSH-bot-no-reply-and-latency-forensic.md` (live chat `7227123826` silent timeout, `UF2-03`, `UF2-06`, and `UF3-01`).
  - Zero One-Way Door paths (`scripts/lua/**`, `workflows/**`, `hermes/**`, `workers/**`, `docker-compose*.yml`) are touched by this dossier; `hermes/**` and `workflows/wf07-checkout.json` are governed by separate feature specs (`hermes-nousresearch` and `inventory-reservation`).
- **Explicit Non-Goals (with Rationale):**
  - **Hermes Config / Model Routing:** Owned by `hermes-nousresearch` (`hermes/config.yaml`); `bot/` does not alter `HERMES_TIMEOUT_MS` or model parameters.
  - **`WF-07` Workflow Decoupling:** Owned by `inventory-reservation` (`workflows/wf07-checkout.json`); `bot/` only updates its `submitCheckout` response handling to stay compatible with immediate `HTTP 200` from `WF-07`.
  - **Webhook Queueing / Durable Outbox:** `POST /webhook/tg` Fast-ACK (`< 50 ms`) remains unchanged (`TECH-042`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
        CF["Cloudflare Tunnel (cloudflared)"]
    end

    subgraph TZ_EDGE["Trust Zone: Bot Gateway (bot:3000)"]
        BOT["grammY bot.ts (observability, typing, concurrent ack)"]
        REDIS_HELPER["bot/src/redis.ts (cb TTL 300s, 24h epoch rotation)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642)"]
        WF07["n8n WF-07 Checkout (:5678)"]
    end

    TG --> CF --> BOT
    BOT -->|"INCR cb:failures:hermes + EXPIRE 300s"| REDIS_HELPER --> REDIS
    BOT -->|"sendChatAction('typing') + POST /v1/chat/completions"| HERMES
    BOT -->|"checkout:confirm -> HTTP 200 immediate ack -> safeEditOrReply"| WF07
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero silent failures in `bot.on("message:text")`: every Hermes or Telegram delivery error MUST emit structured `console.error` telemetry (`chatId`, `sessionId`, `errorName`, `errorMessage`, `latencyMs`) without leaking `BOT_TOKEN` or `API_SERVER_KEY`.
  2. Telegram `400 Bad Request` HTML formatting errors in `replyHtml` MUST NOT increment `cb:failures:hermes`, and `cb:failures:hermes` MUST expire after `300 s` (`EXPIRE cb:failures:hermes 300`) so isolated timeouts do not accumulate indefinitely.
  3. Users waiting on Hermes MUST see immediate `"typing"` feedback (`ctx.replyWithChatAction("typing")`, best-effort non-blocking), inline button clicks MUST fire `safeAnswerCallbackQuery(ctx)` concurrently (`void safeAnswerCallbackQuery(ctx)...`), and sessions idle `> 24 h` (`86400 s`) MUST auto-rotate `rkb:epoch:{chatId}` to bound Hermes token growth.
  4. `submitCheckout` MUST handle immediate `HTTP 200` from async `WF-07` cleanly by updating the checkout summary message in-place (`safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")`) and clearing `draft:{chatId}`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep silent `catch {}`, unbounded `cb:failures:hermes`, serial `safeAnswerCallbackQuery`, no idle epoch rotation, and silent `submitCheckout` | Zero edits | Leaves silent drops, false circuit-breaker trips, `~500 ms` wasted per click, unbounded Hermes context, and blank post-checkout UX | **Rejected** |
| **Option 1: Bounded Observability, Failure Isolation & Async UX** | Structured `console.error` + isolated `replyHtml` try/catch + `EXPIRE 300` + `rotateIdleSessionEpoch(86400s)` + non-blocking `typing` + concurrent `safeAnswerCallbackQuery` + `safeEditOrReply` instant ack | Satisfies all 4 drivers with minimal LOC, zero new dependencies, and strict `bot/` scope isolation | Requires `RedisStore.expire` method and updating `bot/tests/` for `submitCheckout` ack | **Accepted** |

- **Decision Outcome & Consequences:**
  - *Positive:* Eliminates silent drops, prevents Telegram HTML bugs from tripping the global Hermes breaker, saves `~400–500 ms` per inline click, caps idle session accumulation at 24 h, and gives instant checkout feedback.
  - *Negative / Debt:* `RedisStore` fake implementations in `bot/tests/` must implement `expire(key, ttlSeconds)`.
  - *Reversibility / One-Way Door Classification:* Fully reversible within `bot/`; zero One-Way Door paths touched.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Symbol | Direction | Protocol & Auth | Timeout / Budget | Idempotency / TTL Key |
| :--- | :--- | :--- | :--- | :--- |
| `RedisStore.expire(key, ttlSeconds)` | Internal | Redis `EXPIRE` | `< 5 ms` | `cb:failures:hermes` (`300 s`) |
| `rotateIdleSessionEpoch(redis, chatId, nowMs?)` | Internal | Redis `GET`/`INCR`/`SETEX` | `< 5 ms` | `rkb:last_active:{chatId}` (`604800 s` TTL, `86400 s` idle threshold) |
| `ctx.replyWithChatAction("typing")` | Outbound | Telegram Bot API | Best-effort (non-blocking) | N/A |
| `safeAnswerCallbackQuery(ctx, opts)` | Outbound | Telegram Bot API | Concurrent (`void ...`) | `callback_query_id` |
| `submitCheckout` (`WF-07` `200 OK`) | Inbound/Outbound | HTTP `200` + `safeEditOrReply` | `< 200 ms` ack | `draft:{chatId}` cleared |

### 3.2 Persistence, Cache & Lock Contracts

- **`cb:failures:hermes` TTL Policy:**
  - In `recordHermesOutcome(redis, "TRANSIENT_FAILURE", false)`, after `const failures = await redis.incr("cb:failures:hermes")`, MUST call `await redis.expire("cb:failures:hermes", 300)`.
  - On `SUCCESS` or `DOMAIN_REJECTED`, existing reset (`set("cb:failures:hermes", "0")`, `del("cb:state:hermes")`, `del("cb:probe:hermes")`) remains intact.
- **24h Idle Session Epoch Auto-Rotation:**
  - Key `rkb:last_active:{chatId}` stores Unix epoch milliseconds as a string with a 7-day (`604800 s`) Redis TTL.
  - Before calling `callHermesChat`, `rotateIdleSessionEpoch(redis, chatId, nowMs)` reads `rkb:last_active:{chatId}`.
  - If `rawLastActive !== null`, `Number.isFinite(lastActiveMs)`, and `nowMs - lastActiveMs > 86_400_000`, it atomically calls `await redis.incr(\`rkb:epoch:${chatId}\`)`.
  - It then updates `await redis.setEx(\`rkb:last_active:${chatId}\`, 604800, String(nowMs))` and returns the active `sessionVersion` (`Number(await redis.get(\`rkb:epoch:${chatId}\`)) || 0`).

### 3.3 Failure Isolation & Observability Contract

```mermaid
stateDiagram-v2
    [*] --> TypingSent: Best-effort replyWithChatAction("typing")
    TypingSent --> HermesCall: callHermesChat(chatId, sessionVersion)
    HermesCall --> HermesTimeoutOr5xx: AbortError / 5xx / network error
    HermesTimeoutOr5xx --> RecordTransient: Log structured console.error + INCR/EXPIRE cb:failures:hermes
    HermesCall --> HermesOk: HTTP 200 Envelope
    HermesOk --> RecordSuccess: recordHermesOutcome(SUCCESS)
    RecordSuccess --> TelegramReply: replyHtml(ctx, envelope.reply, microKeyboard)
    TelegramReply --> TelegramHtml400: Telegram 400 / API error
    TelegramHtml400 --> LogOnly: Log structured console.error (DO NOT increment cb:failures:hermes)
    TelegramReply --> [*]: Delivered
```

| Current | Event | Guard | Next | Side Effect |
| :--- | :--- | :--- | :--- | :--- |
| `HermesCall` | Network / `TimeoutError` / `5xx` | Before `replyHtml` | `RecordTransient` | `console.error({ event: "hermes_call_failed", chatId, sessionId, errorName, errorMessage, latencyMs })`; `recordHermesOutcome("TRANSIENT_FAILURE")`; send fallback menu |
| `HermesOk` | `HTTP 200` | `result.ok === true` | `RecordSuccess` | `recordHermesOutcome("SUCCESS")` |
| `TelegramReply` | `replyHtml` throws | Telegram `400` or delivery error | `LogOnly` | `console.error({ event: "telegram_reply_failed", chatId, sessionId, errorName, errorMessage, latencyMs })`; NO `recordHermesOutcome("TRANSIENT_FAILURE")`; fallback plain-text/menu if needed |

- **Structured Log Schema (Zero Secrets):**
  - `console.error` payload MUST include `{ event, chatId, sessionId, errorName, errorMessage, latencyMs }` and MUST NEVER include `BOT_TOKEN`, `API_SERVER_KEY`, `INTERNAL_WEBHOOK_SECRET`, or full prompt bodies.

### 3.4 Normative Invariants & Verification Mapping

| Invariant | RFC 2119 Rule | Verification Seam | Layer |
| :--- | :--- | :--- | :--- |
| `INV-BOT-OBS-01` | Hermes failures in `bot.on("message:text")` MUST emit structured `console.error` (`chatId`, `sessionId`, `errorName`, `errorMessage`, `latencyMs`) and never swallow errors silently. | `createRkbBot` `message:text` with failing Hermes fetch | `L1` |
| `INV-BOT-CB-01` | Telegram `replyHtml` errors MUST NOT increment `cb:failures:hermes`. | `createRkbBot` `message:text` with `200` Hermes + `400` Telegram `sendMessage` | `L1` |
| `INV-BOT-CB-02` | `cb:failures:hermes` MUST receive `EXPIRE 300` on every non-probe `TRANSIENT_FAILURE` increment. | `recordHermesOutcome` with `RedisStore` fake | `L1` |
| `INV-BOT-UX-01` | `bot.on("message:text")` MUST fire `sendChatAction("typing")` non-blockingly before `callHermesChat`, and inline `callback_query` handlers MUST fire `safeAnswerCallbackQuery` concurrently without blocking `safeEditOrReply`. | `createRkbBot` `tgFetch` call ordering & concurrency test | `L1` |
| `INV-BOT-EPOCH-01` | Sessions idle `> 86400 s` MUST increment `rkb:epoch:{chatId}` before `callHermesChat`. | `rotateIdleSessionEpoch` & `createRkbBot` `message:text` | `L1` |
| `INV-BOT-WF07-01` | `submitCheckout` on `WF-07` `HTTP 200` MUST clear `draft:{chatId}` and edit/reply `"⏳ Reservasi stok berhasil, menyiapkan QRIS..."` via `safeEditOrReply`. | `createRkbBot` `checkout:confirm` test | `L1` |

## 4. Security & STRIDE Threat Model

| Threat | Zone / Boundary | Mitigation |
| :--- | :--- | :--- |
| **Spoofing** | `TZ_PUBLIC -> TZ_EDGE` | `X-Telegram-Bot-Api-Secret-Token` validated on `/webhook/tg` (`TECH-042`). |
| **Tampering** | `TZ_EDGE -> TZ_INTERNAL` | `rkb:epoch:{chatId}` and `rkb:last_active:{chatId}` keyed by numeric `ctx.chat.id` only. |
| **Repudiation** | `TZ_EDGE` | Structured `console.error` with `chatId`, `sessionId`, `errorName`, `latencyMs` provides auditable failure trail. |
| **Information Disclosure** | `TZ_EDGE` logs | Logs omit `BOT_TOKEN`, `API_SERVER_KEY`, and customer PII (`customer_email`, `shipping_address`). |
| **Denial of Service** | `TZ_EDGE -> Hermes` | `cb:failures:hermes` `300 s` TTL prevents permanent false-open circuit; HTML 400 isolation prevents self-inflicted AI outage; 24h epoch rotation prevents unbounded preflight compression. |
| **Elevation of Privilege** | `TZ_EDGE` | Zero admin/settlement privilege changes; `bot/` holds zero Lua/Sheets write authority. |
