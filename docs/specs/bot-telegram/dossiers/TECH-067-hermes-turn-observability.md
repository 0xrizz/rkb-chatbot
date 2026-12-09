---
id: TECH-067
title: "Structured PII-Free hermes_turn Observability"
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

# TECH-067: Structured PII-Free hermes_turn Observability

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield observability remediation inside `bot-telegram` (`bot/src/bot.ts`, `bot/tests/bot.test.ts`), resolving `ISS-001` from forensic investigation of live chat `7227123826` (`2026-12-09`).
  - During the incident, `rkb-hermes-prod` returned `HTTP 200` with `domain_status: "ORIGIN_REJECTED"` across 15 consecutive turns (`09:41:15Z`–`11:33:52Z`). Because `bot/src/bot.ts` (`L874-L921`) only logged `hermes_call_failed` (`!result.ok`), `hermes_wire_fallback` (malformed fenced/`{` fallback), and `telegram_reply_failed` (`replyHtml` catch), `rkb-bot-prod` emitted **zero** log lines for `HTTP 200` domain rejections or normal `OK` turns.
  - Zero One-Way Door paths (`scripts/lua/**`, `workflows/**`, `hermes/**`, `workers/**`, `docker-compose*.yml`) are touched by this dossier.
- **Explicit Non-Goals (with Rationale):**
  - **Hermes Terroir / Memory Fixes:** Owned by `hermes-nousresearch` (`hermes/plugins/rkb_terroir/`, `hermes/plugins/rkb_memory/`).
  - **Circuit-Breaker Semantics (`TECH-063`):** `ORIGIN_REJECTED` and `VALIDATION_FAILED` are valid domain responses, NOT transient failures; `recordHermesOutcome(redis, "SUCCESS", breaker.isProbe)` remains unchanged.
  - **Wire Parsing (`TECH-065`):** `parseHermesWireEnvelope` and `hermes_wire_fallback` remain unchanged.

```mermaid
flowchart TD
    HERMES["Hermes :8642 (HTTP 200)"] -->|"rawReply"| PARSE["parseHermesWireEnvelope(rawReply) (bot/src/bot.ts)"]
    PARSE -->|"domain_status === 'OK'"| INFO["console.info({ event: 'hermes_turn', chatId, sessionId, domain_status: 'OK', latencyMs })"]
    PARSE -->|"domain_status !== 'OK' (ORIGIN_REJECTED | VALIDATION_FAILED)"| WARN["console.warn({ event: 'hermes_turn', chatId, sessionId, domain_status, latencyMs })"]
    INFO --> REPLY["replyHtml(ctx, envelope.reply, microKeyboard)"]
    WARN --> REPLY
```

## 2. Documentation Research Findings (Context7 MCP)

- **Bun Runtime `node:console` & Stream Routing (`/oven-sh/bun`, `docs/runtime/nodejs-compat.mdx`):**
  - Bun writes `console.info` directly to the `stdout` file descriptor and `console.warn` / `console.error` directly to the `stderr` file descriptor, formatting plain JS objects with its built-in inspector (`Bun.inspect`).
  - Passing a flat plain object `{ event, chatId, sessionId, domain_status, latencyMs }` to `console.info` / `console.warn` matches existing `hermes_call_failed` (`console.error`) and `hermes_wire_fallback` (`console.warn`) in `bot/src/bot.ts`, preserving `stdout`/`stderr` separation for Docker log collectors without adding any external logging library.
- **grammY Error & Middleware Observability (`/websites/grammy_dev`, `grammy.dev/guide/errors`, `grammy.dev/ref/core/bot`):**
  - `bot.catch()` only catches unhandled errors during long polling (`bot.start()` / `@grammyjs/runner`) and has no effect in webhook mode (`BOT_MODE=webhook`).
  - Therefore, per-turn observability for `rkb-bot-prod` MUST be emitted inside the `bot.on("message:text")` handler directly (consistent with `TECH-063` and `TECH-065`), ensuring identical telemetry in both `webhook` and `polling` modes.

## 3. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Every `HTTP 200` Hermes turn in `bot.on("message:text")` MUST emit a structured `hermes_turn` log containing `event`, `chatId`, `sessionId`, `domain_status`, and `latencyMs`.
  2. `domain_status === "OK"` MUST route to `console.info` (normal operational telemetry on `stdout`), while `domain_status !== "OK"` (`"ORIGIN_REJECTED"`, `"VALIDATION_FAILED"`) MUST route to `console.warn` (`stderr`) so operators immediately see domain rejections without false `ERROR` alerts.
  3. Zero PII or secrets: `hermes_turn` logs MUST NEVER include user message text, `rawReply`, `customer_name`, `customer_email`, `shipping_address`, `BOT_TOKEN`, or `API_SERVER_KEY`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Log only `hermes_call_failed`, `hermes_wire_fallback`, and `telegram_reply_failed` | Zero edits | `HTTP 200` `ORIGIN_REJECTED` / `VALIDATION_FAILED` loops remain completely invisible in `rkb-bot-prod` logs | **Rejected** |
| **Option 1: Structured `hermes_turn` Log in `bot.on("message:text")`** | Emit `console.info` (`OK`) or `console.warn` (`!== "OK"`) with `{ event: "hermes_turn", chatId, sessionId, domain_status, latencyMs }` right after `parseHermesWireEnvelope` | Satisfies all 3 drivers with ~10 LOC, zero new deps, and webhook/polling parity | Slightly higher `stdout` volume (~1 line per Hermes turn) | **Accepted** |

- **Decision Outcome & Consequences:**
  - *Positive:* Operators gain immediate visibility into `ORIGIN_REJECTED` / `VALIDATION_FAILED` spikes and Hermes turn latency (`latencyMs`) in `docker logs rkb-bot-prod` without leaking PII.
  - *Negative / Debt:* None; fully reversible within `bot/src/bot.ts`.
  - *Reversibility / One-Way Door Classification:* Fully reversible within `bot/`; zero One-Way Door paths touched.

## 4. Interface, State & Schema Contracts

### 4.1 Boundary Interface Matrix

| Interface / Symbol | Direction | Protocol & Auth | Timeout / Budget | Idempotency / PII Rule |
| :--- | :--- | :--- | :--- | :--- |
| `hermes_turn` (`OK`) | Outbound `stdout` (`bot/src/bot.ts`) | `console.info` plain object | `< 1 ms` | Zero PII / secrets |
| `hermes_turn` (`ORIGIN_REJECTED` \| `VALIDATION_FAILED`) | Outbound `stderr` (`bot/src/bot.ts`) | `console.warn` plain object | `< 1 ms` | Zero PII / secrets |

### 4.2 Structured Log Payload Contract (`bot/src/bot.ts`)

Immediately after `const envelope = parseHermesWireEnvelope(rawReply);` in `bot.on("message:text")`:

```typescript
const turnLog = {
  event: "hermes_turn" as const,
  chatId,
  sessionId,
  domain_status: envelope.domain_status,
  latencyMs: Date.now() - startedAt,
};
if (envelope.domain_status === "OK") {
  console.info(turnLog);
} else {
  console.warn(turnLog);
}
```

- `chatId`: Telegram numeric chat ID (`number`).
- `sessionId`: `rkb:tg:${chatId}:v${sessionVersion}` (`string`).
- `domain_status`: `DomainStatus` (`"OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED"`).
- `latencyMs`: `Date.now() - startedAt` (`number >= 0`).
- **Forbidden Fields**: `text`, `rawReply`, `reply`, `customer_name`, `customer_email`, `shipping_address`, `BOT_TOKEN`, `API_SERVER_KEY`.

### 4.3 Normative Invariants & Verification Mapping

| Invariant | RFC 2119 Rule | Verification Seam | Layer |
| :--- | :--- | :--- | :--- |
| `INV-OBS-01` | `bot.on("message:text")` SHALL emit `console.info` with `{ event: "hermes_turn", chatId, sessionId, domain_status: "OK", latencyMs }` when `envelope.domain_status === "OK"` | `createRkbBot` in `bot/tests/bot.test.ts` | L1 |
| `INV-OBS-02` | `bot.on("message:text")` SHALL emit `console.warn` with `{ event: "hermes_turn", chatId, sessionId, domain_status, latencyMs }` when `envelope.domain_status !== "OK"` | `createRkbBot` in `bot/tests/bot.test.ts` | L1 |
| `INV-OBS-03` | `hermes_turn` log payloads SHALL NOT contain user message text, `rawReply`, buyer PII, or secrets | `createRkbBot` in `bot/tests/bot.test.ts` | L1 |
