---
id: TECH-003
title: "Dynamic Native Telegram UX & Parameterized Workflows Pass-Through"
category: technical-spec
status: accepted
domain: "hermes-sales-telegram-ux"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-UX-03"]
supersedes: []
---

# TECH-003: Dynamic Native Telegram UX & Parameterized Workflows Pass-Through

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `RKB-UX-03`: fixing `WF-01` (`workflows/wf01-ingress.json`) metadata pass-through (`message_id`, `from.id`, `customer_name`), fixing `WF-02` (`workflows/wf02-intake.json`) double-HTML-escaping (`escapeHtml`), adding `sendChatAction` (`typing`), consolidating `/sendMessage` + `/editMessageText` to stay `<= 25` nodes, wiring `order:*` to `WF-07`, and enforcing `1..64`-byte `callback_data` + `from.id` binding.
- **Explicit Non-Goals (with Rationale):**
  - **Telegram Mini App (WebApp):** Excluded per Shared Understanding (`Q2`).
  - **Modifying `workers/` QRIS/PDF logic:** Excluded; `WF-07` and `workers/` remain authoritative for settlement.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress"]
        TG["Telegram Bot API"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (<= 25 nodes/workflow)"]
        WF01["WF-01 Ingress (< 50 ms)"]
        WF02["WF-02 Intake (<= 25 nodes)"]
        WF07["WF-07 Checkout"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal"]
        HERMES["Hermes (:8642)"]
    end

    TG -->|"Webhook (message / callback_query)"| WF01
    WF01 -->|"chat_id, message_id, from_id, customer_name"| WF02
    WF02 -->|"sendChatAction(typing)"| TG
    WF02 -->|"POST /v1/chat/completions"| HERMES
    HERMES -->|"HTML + rkb_ux"| WF02
    WF02 -->|"order:* (from_id verified)"| WF07
    WF02 -->|"sendMessage OR editMessageText (Safe Edit)"| TG
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Strict `<= 25` node ceiling per n8n workflow (`active: false` in git, `mise run validate:workflows:deep`).
  2. `WF-01` Pola A Fast-ACK `< 50 ms` preserved.
  3. Zero `&lt;b&gt;` double-escaping; clean fallback if Telegram rejects HTML or `editMessageText`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `WF-01`/`WF-02` as-is | Zero edits | Double-escaped HTML, no typing, no in-place edit, `order:*` dead-end | **Rejected** — broken UX |
| **Option 1: Parameterized `WF-02` Transport (`<= 25` nodes)** | Forward `message_id`/`from_id`/`customer_name` in `WF-01`; consolidate Telegram send/edit into 1 HTTP node + `sendChatAction` + `WF-07` handoff | Zero extra workflow hops, `<= 25` nodes, Safe Edit + HTML allowlist | Tight node budget (`<= 25`) in `WF-02` | **Accepted** — minimal latency & footprint |
| **Option 2: Split Delivery Sub-Workflow (`WF-09`)** | Separate n8n workflow for Telegram delivery | Extra node headroom | Adds sub-workflow hop latency per reply | **Rejected** — unnecessary hop |

- **Decision Outcome & Consequences:**
  - *Positive:* In-place menu/cart navigation without chat spam, instant `typing` feedback, clean HTML cards, real `WF-07` checkout handoff.
  - *Negative / Debt:* `WF-02` operates near 24–25 nodes; future features may require splitting delivery.
  - *Reversibility / One-Way Door Classification:* Reversible via `git restore workflows/wf01-ingress.json workflows/wf02-intake.json`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `WF-01` payload mapper first (additive fields), then update `WF-02` and verify against `tg-mock`.
- **Rollback Path:** Restore `wf01-ingress.json` and `wf02-intake.json` (`active: false`).

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `WF-01 -> WF-02` | Internal n8n | Execute Workflow | `< 50 ms` ingress | `update_id` |
| `WF-02 -> Telegram sendChatAction` | Outbound | HTTPS Bot API | `2000 ms` (non-blocking) | `chat_id` |
| `WF-02 -> Telegram sendMessage/editMessageText` | Outbound | HTTPS Bot API | `4000 ms` | `(chat_id, message_id)` |

### 3.2 Persistence, Cache & Lock Contracts

- **HTML Allowlist Sanitizer:** Preserve only Telegram-documented tags (`<b>`, `<i>`, `<code>`, `<pre>`, `<a href="...">`); escape `<`, `>`, `&` outside tags as `&lt;`, `&gt;`, `&amp;`.
- **Compact `callback_data` (`1..64` UTF-8 bytes):** `<verb>:<target>:<hmac8>` (e.g., `order:AGP-250G:a1b2c3d4`). `WF-02` verifies `from_id == chat_id` (DM) and digest before dispatching `order:*` to `WF-07`, `optout`, or `reset`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> TypingAck: WF-02 Receives Update
    TypingAck --> HermesOrDeterministic: sendChatAction(typing)
    HermesOrDeterministic --> TryEdit: editInPlace == true AND message_id != null
    HermesOrDeterministic --> SendNew: editInPlace == false OR message_id == null
    TryEdit --> Delivered: 200 OK OR 400 message is not modified
    TryEdit --> SendNew: 400 cant edit / >48h (Fallback)
    SendNew --> PlainFallback: 400 cant parse entities
    SendNew --> Delivered: 200 OK
    PlainFallback --> Delivered: Retry without parse_mode
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> TypingAck` | `UPDATE_DISPATCHED` | Text message or non-instant callback | `TypingAck` | Fire `sendChatAction(typing)` (5s TTL) |
| `TryEdit -> Delivered` | `EDIT_NOT_MODIFIED` | HTTP 400 `message is not modified` | `Delivered` | Treat as no-op success; `answerCallbackQuery` already sent |
| `TryEdit -> SendNew` | `EDIT_REJECTED` | HTTP 400 `message can't be edited` / >48h | `SendNew` | Fallback to `/sendMessage` |
| `SendNew -> PlainFallback` | `HTML_PARSE_ERROR` | HTTP 400 `can't parse entities` | `PlainFallback` | Strip tags & retry `/sendMessage` without `parse_mode` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-003-wf01-envelope.json",
  "title": "Wf01ToWf02Envelope",
  "type": "object",
  "properties": {
    "updateId": { "type": "integer", "minimum": 1 },
    "chatId": { "type": "integer" },
    "fromId": { "type": "integer" },
    "messageId": { "type": ["integer", "null"] },
    "customerName": { "type": ["string", "null"], "maxLength": 64 },
    "text": { "type": "string" },
    "callbackQueryId": { "type": ["string", "null"] },
    "callbackData": { "type": ["string", "null"], "maxLength": 64 },
    "traceId": { "type": "string", "minLength": 1 }
  },
  "required": ["updateId", "chatId", "fromId", "text", "traceId"],
  "unevaluatedProperties": false
}
```

```typescript
export interface Wf01ToWf02Envelope {
  readonly updateId: number;
  readonly chatId: number;
  readonly fromId: number;
  readonly messageId?: number | null;
  readonly customerName?: string | null;
  readonly text: string;
  readonly callbackQueryId?: string | null;
  readonly callbackData?: string | null;
  readonly traceId: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `editMessageText` | `400 message is not modified` | False error alert | HTTP `400` body match | Swallow as success (idempotent UI state) |
| `editMessageText` | `400 message can't be edited` | Menu update fails | HTTP `400` body match | Fallback to `/sendMessage` |
| `parse_mode=HTML` | `400 can't parse entities` | Reply dropped | HTTP `400` body match | Retry once without `parse_mode` (plain text) |
| `sendChatAction` | Network hiccup | Missing typing indicator | Non-200 status | Continue flow; never block Hermes call |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_CALLBACK_UNAUTHORIZED` | `403` | No (`4xx`) | Safe; no state mutated | Reject forged `from_id` callback |
| `RKB_TG_HTML_FALLBACK` | `200` | No | Delivered as plain text | Log warning with `traceId` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram Webhook | Secret-verified updates (`WF-01`) | Direct `WF-02` or `WF-07` invocation |
| `TZ_EDGE -> TZ_PUBLIC` | `WF-02` | Sanitized HTML / plain-text Bot API calls | Unescaped raw HTML passthrough |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Spoofed `callback_query` from another user | Verify `fromId === chatId` on DM sensitive callbacks | L2 `tg-mock` test |
| **Tampering** | Tampered `callback_data` SKU/price | Verify `<hmac8>` digest + catalog check | L2 `tg-mock` test |
| **Repudiation** | Checkout triggered without trace | Forward `traceId` into `WF-07` | L2 integration test |
| **Info Disclosure** | HTML injection / broken markup | Allowlist sanitizer (`<b>`, `<i>`, `<code>`, `<pre>`, `<a>`) | L1/L2 test |
| **Denial of Service** | `WF-02` exceeds 25 nodes or hangs | Parameterized HTTP node (`<= 25` nodes), `4000 ms` timeout | `validate:workflows:deep` |
| **Elevation of Privilege** | Arbitrary verb in `callback_data` | Deterministic `Route Deterministic Command` allowlist | L2 `tg-mock` test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Emit `traceId`, `updateId`, `deliveryMode` (`edit|send|plain_fallback`), `wf02NodeCount`.
- **Rollback Triggers:** Revert if `validate:workflows:deep` fails or `tg-mock` parity drops below 100%.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-UX3-01** | `WF-01` and `WF-02` MUST each remain `<= 25` nodes with `active: false` in git. | `L0` `validate:workflows:deep` | `RKB-UX-03` |
| **INV-UX3-02** | `WF-02` MUST NOT double-escape allowlisted Telegram HTML tags and MUST fallback to plain text on `400 can't parse entities`. | `L2` `tg-mock` test | `RKB-UX-03` |
| **INV-UX3-03** | Sensitive `callback_data` (`order:*`, `optout`, `reset`) MUST be `<= 64` bytes and verified against `fromId`. | `L2` `tg-mock` test | `RKB-UX-03` |
