---
id: TECH-009
title: "Hermes Wire Parsing, Circuit Breaker, Timeout Alignment & Turn Observability"
status: accepted
feature_slug: bot-telegram
last_updated: 2026-12-25
supersedes: [TECH-028, TECH-063, TECH-065, TECH-067]
---

# TECH-009: Hermes Wire Parsing, Circuit Breaker, Timeout Alignment & Turn Observability

> **Note:** Consolidates `TECH-028` (`/opt/rkb-hermes` volume isolation & `WF-05` telemetry note only; drifted config numbers replaced with live `hermes/config.yaml`), `TECH-063`, `TECH-065` (budget math corrected from `38+20=58s` to actual `28+20=48s`), and `TECH-067`. Dead forensic research references removed.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs the `bot/` <-> `hermes:8642` wire contract, resilient envelope parsing, timeout budget alignment, 3-tier circuit breaker with HTML-400 isolation and `300 s` TTL, typing indicator, concurrent callback ACK, `24 h` idle epoch rotation, async `WF-07` instant checkout ack, and structured PII-free `hermes_turn` / `hermes_wire_fallback` logging.
  - Also records the cross-cutting Hermes `/opt/rkb-hermes` volume isolation and `WF-05` `Emit INVOICE_DELIVERED Event` context lookup safeguard (referenced by `preprod-runtime/spec.md`).
- **Explicit Non-Goals (with Rationale):**
  - **Hermes `response_format` Enforcement:** Upstream `nousresearch/hermes-agent` `/v1/chat/completions` does not forward `response_format` to the LLM; structured output relies on `hermes/SOUL.md` prompt hygiene + defensive parsing in `bot/`.
  - **Durable Webhook Outbox:** `POST /webhook/tg` Fast-ACK (`< 50 ms`) remains unchanged (`TECH-007`).

```mermaid
flowchart TD
    USER["Telegram User"] --> BOT["bot/src/bot.ts (message:text)"]
    BOT -->|"1. rotateIdleSessionEpoch (>86400s -> INCR)"| REDIS[("Redis 7.2")]
    BOT -->|"2. non-blocking sendChatAction('typing')"| TG["Telegram API"]
    BOT -->|"3. POST /v1/chat/completions (60000ms timeout)"| HERMES["Hermes :8642"]
    HERMES -->|"Network/Timeout/5xx"| ERR["console.error hermes_call_failed + INCR cb:failures:hermes (EXPIRE 300)"]
    HERMES -->|"HTTP 200 rawReply"| PARSE["parseHermesWireEnvelope (strip fences + outermost {...})"]
    PARSE -->|"JSON-like fallback"| FBWARN["console.warn hermes_wire_fallback (no PII)"]
    PARSE -->|"domain_status === OK"| INFO["console.info hermes_turn (no PII)"]
    PARSE -->|"domain_status !== OK"| WARN["console.warn hermes_turn (no PII, NO CB trip)"]
    INFO --> REPLY["replyHtml (400 error isolated from CB)"]
    WARN --> REPLY
    FBWARN --> REPLY
```

## 2. Architecture Decisions (MADR 4.0)

1. **Resilient `parseHermesWireEnvelope` (`bot/src/clients.ts`):**
   - Strip leading Markdown code fences (```` /^```[a-zA-Z0-9_-]*\s*/ ````) and optional trailing ```` /\s*```$/ ```` before `JSON.parse`.
   - If attempt 1 throws `SyntaxError`, extract outermost `{...}` (`indexOf("{")` to `lastIndexOf("}")`) and retry `JSON.parse` once.
   - Preserve safe fallback `{ reply: rawContent, domain_status: "OK", rkb_ux: null, order_draft: null, handoff_admin: null }` for plain text and genuinely malformed JSON.
   - Emit `console.warn({ event: "hermes_wire_fallback", chatId, sessionId, rawLength })` (zero PII/raw text) whenever fallback triggers on input whose trimmed start begins with ```` ``` ```` or `{`.
2. **Synced `hermes/config.yaml` & `HERMES_TIMEOUT_MS` Alignment (Code-Drift Resolution):**
   - `bot/src/config.ts` defaults `hermesTimeoutMs` to **`60000` ms** (minimum floor `5500` ms) when `HERMES_TIMEOUT_MS` is unset, empty, non-finite, or `<= 0`.
   - **Live `hermes/config.yaml` values** (superseding drifted `TECH-028` values `12000`/`900`/`true`/`14`/`12` and correcting `TECH-065`'s stale `38+20=58s` math):
     - `agent.run_budget_seconds: 28` + `providers.custom.request_timeout_seconds: 20` = **`48 s` worst-case** (comfortably inside `60 s` `HERMES_TIMEOUT_MS`).
     - `agent.api_max_retries: 0`.
     - `compression.threshold_tokens: 128000`, `target_ratio: 0.2`, `protect_last_n: 8`, `protect_first_n: 1`, `hygiene_hard_message_limit: 40`, `idle_compact_after_seconds: 0`, `micro_compact: false`, `proactive_prune_tokens: 6000`.
     - `gateway.api_server.history_tool_output_max_chars: 1500`.
3. **Hermes `/opt/rkb-hermes` Volume Isolation & `WF-05` Telemetry Note (Retained from `TECH-028`):**
   - `HERMES_HOME=/opt/rkb-hermes` and `HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes` sit outside the base image's `VOLUME /opt/data` so rebuilds always serve current `plugins/`, `config.yaml`, `SOUL.md`, and `wiki.db`, while `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` persists on `rkb_preprod_hermes_data:/opt/data/memory`.
   - `WF-05` `Emit INVOICE_DELIVERED Event` resolves context via ordered `try/catch` node lookups (`Record TG & Claim SMTP` -> `Prepare Binary PDF Attachment` -> `Init Context & Claim TG Lock` -> trigger nodes) and guards `traceId`, `orderId`, `invoiceNumber`, and `telegramMessageId` against `undefined`/`NaN`.
4. **Circuit Breaker TTL (`300 s`) & Telegram HTML `400` Isolation:**
   - `cb:failures:hermes` trips `cb:state:hermes = "OPEN"` at `>= 3` (`EX 60`; extended canary failure `EX 120` under `cb:probe:hermes` `SET ... NX PX 5000`).
   - Every non-probe `TRANSIENT_FAILURE` increment calls `await redis.expire("cb:failures:hermes", 300)`.
   - `SUCCESS` and domain rejections (`ORIGIN_REJECTED`, `VALIDATION_FAILED`) reset `cb:failures:hermes` to `"0"` and delete `cb:state:hermes` / `cb:probe:hermes`.
   - Telegram `400` / delivery errors in `replyHtml` emit structured `console.error({ event: "telegram_reply_failed", ... })` and **never** increment `cb:failures:hermes`.
5. **Typing Indicator, Concurrent Callback ACK & `24 h` Idle Epoch Rotation:**
   - Before `callHermesChat`, fire `ctx.replyWithChatAction("typing")` non-blockingly (best-effort).
   - Inline `callback_query` handlers fire `void safeAnswerCallbackQuery(ctx)` concurrently without blocking `safeEditOrReply`.
   - `rotateIdleSessionEpoch(redis, chatId, nowMs)` reads `rkb:last_active:{chatId}` (TTL `604800 s`); if older than `86400 s` (`86_400_000 ms`), atomically `INCR rkb:epoch:{chatId}` before calling Hermes, then refreshes `rkb:last_active:{chatId}`.
6. **Async `WF-07` Instant Checkout Ack (Resolves `TECH-060` vs `TECH-063` Tension):**
   - On `WF-07` immediate `HTTP 200`, `submitCheckout` clears `draft:{chatId}` and updates the checkout message in-place via `safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")`. No separate trailing `"Pesanan diterima!"` text message is sent.
7. **Structured PII-Free `hermes_turn` Observability:**
   - Because `bot.catch()` only runs in polling mode, emit per-turn telemetry directly inside `bot.on("message:text")` for full `webhook`/`polling` parity.
   - Immediately after `parseHermesWireEnvelope(rawReply)`: emit `{ event: "hermes_turn", chatId, sessionId, domain_status, latencyMs }` via `console.info` (`stdout`) when `domain_status === "OK"`, and via `console.warn` (`stderr`) when `domain_status !== "OK"` (`"ORIGIN_REJECTED"` | `"VALIDATION_FAILED"`).

## 3. Interface & Schema Contracts

### 3.1 `HermesWireEnvelope` (Draft 2020-12 / TypeScript)

```typescript
export type DomainStatus = "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED";

export interface MicroCta {
  readonly label: string;         // 1..40 chars
  readonly callback_data: string; // 1..64 UTF-8 bytes
}

export interface RkbUxPayload {
  readonly editInPlace: boolean;
  readonly microCta: readonly MicroCta[]; // max 6
}

export interface HandoffAdminPayload {
  readonly reason: string;
  readonly summary: string;
  readonly ticket_id?: string | null;
  readonly priority?: "normal" | "high" | "urgent";
}

export interface HermesWireEnvelope {
  readonly reply: string;
  readonly domain_status: DomainStatus;
  readonly rkb_ux: RkbUxPayload | null;
  readonly order_draft: import("./clients").OrderDraft | null;
  readonly handoff_admin?: HandoffAdminPayload | null;
}
```

### 3.2 Structured Log Payloads (Zero PII / Zero Secrets)

| Event | Method / Stream | Fields | Forbidden Fields |
| :--- | :--- | :--- | :--- |
| `hermes_turn` (`OK`) | `console.info` (`stdout`) | `{ event, chatId, sessionId, domain_status: "OK", latencyMs }` | `text`, `rawReply`, `reply`, buyer PII, `BOT_TOKEN`, `API_SERVER_KEY` |
| `hermes_turn` (non-`OK`) | `console.warn` (`stderr`) | `{ event, chatId, sessionId, domain_status, latencyMs }` | same as above |
| `hermes_wire_fallback` | `console.warn` (`stderr`) | `{ event, chatId, sessionId, rawLength }` | same as above |
| `hermes_call_failed` | `console.error` (`stderr`) | `{ event, chatId, sessionId, errorName, errorMessage, latencyMs }` | `BOT_TOKEN`, `API_SERVER_KEY`, `INTERNAL_WEBHOOK_SECRET`, full prompt |
| `telegram_reply_failed` | `console.error` (`stderr`) | `{ event, chatId, sessionId, errorName, errorMessage, latencyMs }` | same as above |

## 4. Security & Failure Modes

| Failure Mode / Threat | Mitigation |
| :--- | :--- |
| Unclosed ```` ```json ```` or prose-wrapped envelope leaks to user | Fence stripping + outermost `{...}` extraction in `parseHermesWireEnvelope` |
| Premature timeout on slow Hermes turn | `HERMES_TIMEOUT_MS` default `60000 ms` covers `28 + 20 = 48 s` worst case |
| Permanent false-open circuit breaker | `EXPIRE cb:failures:hermes 300` on transient increments; HTML `400` and `HTTP 200` domain rejections never trip breaker |
| Silent `ORIGIN_REJECTED` loop | `console.warn` `hermes_turn` emits `domain_status` + `latencyMs` in both `webhook` and `polling` modes |
| Unbounded idle context growth | `rotateIdleSessionEpoch` increments `rkb:epoch:{chatId}` after `86400 s` idle |
| Cross-chat session pollution / log PII leak | `rkb:epoch:{chatId}` keyed by numeric `ctx.chat.id`; forbidden PII/secret fields omitted |

## 5. Normative Invariants & Verification Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer |
| :--- | :--- | :--- |
| **INV-WIRE-01** | `parseHermesWireEnvelope` SHALL strip closed/unclosed Markdown fences and extract outermost `{...}` before falling back, preserving plain-text and malformed-JSON fallbacks with `rkb_ux: null`. | `L1` (`bot/tests/clients.test.ts`) |
| **INV-WIRE-02** | `bot.on("message:text")` SHALL emit PII-free `console.warn` (`event: "hermes_wire_fallback"`) when fallback triggers on fenced or `{`-prefixed output. | `L1` (`bot/tests/bot.test.ts`) |
| **INV-WIRE-03** | `loadBotConfig` SHALL default `hermesTimeoutMs` to `60000` ms (floor `5500` ms), covering `hermes/config.yaml` `run_budget_seconds: 28` + `request_timeout_seconds: 20` (`48 s` worst case). | `L1` (`bot/tests/clients.test.ts`) |
| **INV-CB-01** | `cb:failures:hermes` MUST receive `EXPIRE 300` on every non-probe `TRANSIENT_FAILURE` increment; Telegram `replyHtml` errors and `HTTP 200` domain rejections MUST NOT increment it. | `L1` (`bot/tests/bot.test.ts`, `routing.test.ts`) |
| **INV-CB-02** | `bot.on("message:text")` MUST rotate `rkb:epoch:{chatId}` when `rkb:last_active:{chatId}` is `> 86400 s` stale and fire `sendChatAction("typing")` non-blockingly before `callHermesChat`; inline callbacks MUST fire `safeAnswerCallbackQuery` concurrently. | `L1` (`bot/tests/bot.test.ts`, `routing.test.ts`) |
| **INV-CB-03** | `submitCheckout` on `WF-07` `HTTP 200` MUST clear `draft:{chatId}` and update the message via `safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...")` with no trailing `"Pesanan diterima!"` message. | `L1` (`bot/tests/routing.test.ts`) |
| **INV-OBS-01** | `bot.on("message:text")` SHALL emit PII-free `hermes_turn` via `console.info` for `domain_status === "OK"` and `console.warn` for `!== "OK"`, plus structured `console.error` on `hermes_call_failed` and `telegram_reply_failed`. | `L1` (`bot/tests/bot.test.ts`) |
| **INV-VOL-01** | `hermes/Dockerfile` MUST keep `HERMES_HOME=/opt/rkb-hermes` outside `VOLUME /opt/data` while persisting `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` on `rkb_preprod_hermes_data:/opt/data/memory`. | `L0` (`hermes/tests/test_lockdown_config.py`) |
