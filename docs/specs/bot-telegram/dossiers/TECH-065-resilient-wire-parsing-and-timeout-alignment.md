---
id: TECH-065
title: "Resilient Hermes Wire Envelope Parsing, Fallback Logging & Timeout Budget Alignment"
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

# TECH-065: Resilient Hermes Wire Envelope Parsing, Fallback Logging & Timeout Budget Alignment

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield reliability remediation inside `bot-telegram` (`bot/src/clients.ts`, `bot/src/bot.ts`, `bot/src/config.ts`, `bot/tests/`), resolving `ISS-001` from live-test forensic investigation (`6108970482` and `7227123826`, post-deploy `371950d`).
  - In `7227123826`, all 3 Hermes turns returned unclosed Markdown-fenced JSON (```` ```json\n{...} ````). `parseHermesWireEnvelope` called `JSON.parse(rawContent)` without stripping fences, fell back to `{ reply: rawContent, rkb_ux: null }`, leaked raw JSON + ```` ```json ```` to Telegram (`"Respond bot kotor"`), and dropped `rkb_ux.microCta` inline buttons.
  - In `6108970482`, `bot/` aborted `/v1/chat/completions` at `45,000 ms` (`HERMES_TIMEOUT_MS=45000`) while `hermes` was still executing within its `run_budget_seconds: 38` + `request_timeout_seconds: 20` envelope (`51.9 s` total on Turn 12).
  - Zero One-Way Door paths (`scripts/lua/**`, `workflows/**`, `hermes/**`, `workers/**`, `docker-compose*.yml`) are touched by this dossier; `hermes/SOUL.md` and `hermes/config.yaml` changes are governed separately by `hermes-nousresearch`.
- **Explicit Non-Goals (with Rationale):**
  - **Hermes `response_format` Enforcement:** Upstream `nousresearch/hermes-agent` `/v1/chat/completions` (`gateway/platforms/api_server_openai_routes.py`) does not forward `response_format` to the LLM; structured output must be handled via `hermes/SOUL.md` prompt hygiene + defensive parsing in `bot/`.
  - **Hermes Prompt & Compaction Tuning:** Owned by `hermes-nousresearch` (`hermes/SOUL.md`, `hermes/config.yaml`).
  - **Router Model Changes:** `ROUTER_MODEL` remains `coding-china-auto`.

```mermaid
flowchart TD
    HERMES["Hermes :8642 (/v1/chat/completions)"] -->|"rawContent (possibly ```json fenced or {..} wrapped)"| PARSE["parseHermesWireEnvelope (bot/src/clients.ts)"]
    PARSE -->|"1. Strip leading ```[lang] and optional trailing ```"| TRY1["JSON.parse(stripped)"]
    TRY1 -->|"ok + reply: string"| ENV["HermesWireEnvelope (clean HTML + rkb_ux)"]
    TRY1 -->|"SyntaxError"| TRY2["Extract outermost {...} (first { to last }) & JSON.parse"]
    TRY2 -->|"ok + reply: string"| ENV
    TRY2 -->|"fail"| FB["Fallback { reply: rawContent, domain_status: 'OK', rkb_ux: null }"]
    FB -->|"startsWith('```') or startsWith('{')"| WARN["console.warn({ event: 'hermes_wire_fallback', chatId, sessionId, rawLength })"]
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `parseHermesWireEnvelope(rawContent)` MUST tolerate leading Markdown code fences (```` ```json ````, ```` ``` ````) with or without a closing ```` ``` ```` fence, and surrounding prose around a single `{...}` JSON object, while preserving safe fallback for plain text and genuinely malformed JSON.
  2. `bot.on("message:text")` MUST emit a structured `console.warn` (`event: "hermes_wire_fallback"`, `chatId`, `sessionId`, `rawLength`, zero PII/raw user text) whenever `parseHermesWireEnvelope` falls back on JSON-like or fenced output.
  3. Default `HERMES_TIMEOUT_MS` in `loadBotConfig` (`bot/src/config.ts`) MUST be `60000` ms (`60 s`) to align with Hermes `run_budget_seconds: 38` + `request_timeout_seconds: 20` (`58 s` worst-case + `2 s` overhead).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep raw `JSON.parse(rawContent)`, silent fallback, and `45000 ms` timeout | Zero edits | Raw ```` ```json ```` leaks to Telegram, `rkb_ux.microCta` is dropped, and `51.9 s` Hermes turns fail at `45 s` | **Rejected** |
| **Option 1: Resilient Fence/Braces Parsing + Fallback Warning + 60s Timeout** | Strip fences & extract `{...}` in `parseHermesWireEnvelope`, log `hermes_wire_fallback` on JSON-like fallback, raise default `HERMES_TIMEOUT_MS` to `60000` | Eliminates `"Respond bot kotor"`, surfaces regressions in logs, aligns timeout with Hermes budget, zero new dependencies | Requires updating `loadBotConfig` default unit test (`45000 -> 60000`) | **Accepted** |

- **Decision Outcome & Consequences:**
  - *Positive:* Markdown-fenced or prose-wrapped Hermes envelopes render clean Telegram HTML and preserve `rkb_ux.microCta` buttons; genuine wire-format regressions emit `hermes_wire_fallback`; `45s–60s` upstream latency spikes complete instead of timing out prematurely.
  - *Negative / Debt:* None; fully reversible within `bot/`.
  - *Reversibility / One-Way Door Classification:* Fully reversible within `bot/`; zero One-Way Door paths touched.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Symbol | Direction | Protocol & Auth | Timeout / Budget | Idempotency / TTL Key |
| :--- | :--- | :--- | :--- | :--- |
| `parseHermesWireEnvelope(rawContent)` | Internal (`bot/src/clients.ts`) | Pure function | `< 1 ms` | N/A |
| `hermes_wire_fallback` log | Outbound stdout (`bot/src/bot.ts`) | Structured JSON `console.warn` | `< 1 ms` | N/A (no PII) |
| `loadBotConfig().hermesTimeoutMs` | Config (`bot/src/config.ts`) | Env `HERMES_TIMEOUT_MS` | Default `60000 ms` (min floor `5500 ms`) | N/A |

### 3.2 Resilient `parseHermesWireEnvelope` Algorithm

1. Construct `fallback = { reply: rawContent, domain_status: "OK", rkb_ux: null, order_draft: null, handoff_admin: null }`.
2. Normalize `trimmed = rawContent.trim()`.
3. **Fence stripping**: If `trimmed` starts with ```` ``` ````, strip the opening fence line (e.g. ```` /^```[a-zA-Z0-9_-]*\s*/ ````) and optional trailing ```` /\s*```$/ ````, yielding `unwrapped`.
4. **Parse attempt 1**: Try `JSON.parse(unwrapped)`.
5. **Parse attempt 2 (outermost `{...}` extraction)**: If attempt 1 throws `SyntaxError`, find `firstBrace = unwrapped.indexOf("{")` and `lastBrace = unwrapped.lastIndexOf("}")`. If `firstBrace !== -1 && lastBrace > firstBrace`, try `JSON.parse(unwrapped.slice(firstBrace, lastBrace + 1))`.
6. If both attempts fail, or parsed value is not a plain object with `typeof parsed.reply === "string"`, return `fallback`.
7. Otherwise validate `domain_status`, `rkb_ux`, `order_draft`, and `handoff_admin` identically to existing contract.

### 3.3 Structured Fallback Warning Contract (`bot/src/bot.ts`)

- After `const envelope = parseHermesWireEnvelope(rawReply)`:
  - Let `trimmedReply = rawReply.trimStart()`.
  - If `(trimmedReply.startsWith("```") || trimmedReply.startsWith("{"))` AND `envelope.reply === rawReply` AND `envelope.rkb_ux === null` AND `envelope.order_draft === null` AND `envelope.handoff_admin === null`:
    - Emit `console.warn({ event: "hermes_wire_fallback", chatId, sessionId, rawLength: rawReply.length })`.
  - MUST NOT log `rawReply`, user message text, `BOT_TOKEN`, or `API_SERVER_KEY`.

### 3.4 Timeout Budget Alignment (`bot/src/config.ts`)

- `loadBotConfig` MUST default `hermesTimeoutMs` to `60000` when `HERMES_TIMEOUT_MS` is unset, empty, non-finite, or `<= 0`.
- Existing minimum floor `Math.max(5500, ...)` remains unchanged.

### 3.5 Normative Invariants & Verification Mapping

| Invariant | RFC 2119 Rule | Verification Seam | Layer |
| :--- | :--- | :--- | :--- |
| `INV-WIRE-01` | `parseHermesWireEnvelope` SHALL strip Markdown fences (closed or unclosed) and extract outermost `{...}` before falling back | `parseHermesWireEnvelope` in `bot/tests/clients.test.ts` | L1 |
| `INV-WIRE-02` | `parseHermesWireEnvelope` SHALL preserve plain-text and malformed-JSON fallback with `rkb_ux: null` | `parseHermesWireEnvelope` in `bot/tests/clients.test.ts` | L1 |
| `INV-WIRE-03` | `bot.on("message:text")` SHALL emit `console.warn` (`event: "hermes_wire_fallback"`, no PII) when fallback triggers on fenced or `{`-prefixed input | `createRkbBot` in `bot/tests/bot.test.ts` | L1 |
| `INV-TIMEOUT-01` | `loadBotConfig` SHALL default `hermesTimeoutMs` to `60000` | `loadBotConfig` in `bot/tests/clients.test.ts` | L1 |
