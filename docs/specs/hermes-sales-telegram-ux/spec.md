---
title: "Hermes Consultative Sales, Persistent Memory & Dynamic Telegram UX Draft Specification"
feature_slug: hermes-sales-telegram-ux
target: rkb-chatbot
tier: macro
bounded_context: hermes-telegram-ux
prd_ref: "PRD.md#hermes-sales-telegram-ux"
approved_dossiers:
  - TECH-001
  - TECH-002
  - TECH-003
  - TECH-004
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-03
version: 1.0.0
verified_commit: 5f0329d26500a11c70332112f95fed9ffd65a794
last_updated: 2026-12-03
---
# Living Spec: Hermes Consultative Sales, Persistent Memory & Dynamic Telegram UX

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/hermes-sales-telegram-ux/spec.draft.md`.
> Graduates to `docs/specs/hermes-sales-telegram-ux/spec.md` (`status: living`) after all Phase 1 `issues/` and Phase 2 `tickets/` reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Upgrade `rkb-chatbot`'s customer-facing experience across `hermes/` and `workflows/` (`WF-01`, `WF-02`, `WF-08`) so the bot acts as a consultative coffee sommelier with persistent customer preference memory, a read-only roastery knowledge wiki, rich in-place native Telegram UX, and rate-limited proactive outreach.

### Problem Statement
- **Trigger**: Customers chatting with the Telegram bot experience passive Q&A, broken HTML formatting (`&lt;b&gt;`), silent wait times, amnesia across sessions, and zero proactive follow-up.
- **Current Behavior**: Hermes lacks a sales funnel prompt and structured CTA output; `SessionDB` uses keyword-only FTS5 without recent-N turns or preference profiles and drops streamed assistant turns; `WF-02` double-escapes HTML, omits `sendChatAction`, lacks `editMessageText`, and routes `order:*` to a placeholder.
- **Impact**: Lower conversion, stiff UX, and lost repeat-customer engagement.

### Proposed Solution
Deliver four coordinated contracts (`TECH-001`..`TECH-004`): (1) Consultative Sommelier prompt + Read-Only FTS5 Roastery Wiki + validated `rkb_ux` micro-CTA envelope; (2) Tiered SQLite `SessionDB` memory with async post-turn preference extraction, 90-day turn TTL, and customer reset; (3) `WF-01`/`WF-02` metadata pass-through, HTML allowlist sanitizer + plain-text fallback, `sendChatAction`, Safe Edit, and `WF-07` checkout wiring within `<= 25` nodes; (4) `WF-08` 5-minute cron with `08:00–21:00 WIB` quiet hours, Redis atomic cooldowns, and permanent opt-out.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Consultative Sommelier Discovery & Dynamic Micro-CTA
- **Actor**: `Telegram End User`
- **Why this priority**: Directly fixes passive sales responses and broken Telegram HTML/buttons.
- **Independent Test**: Send a brewing preference message via `WF-02`/`tg-mock` and verify `typing` indicator, clean HTML reply, and catalog-validated `micro_cta` buttons.
- **Acceptance Scenarios**:
  1. **Given** a customer asks for coffee recommendations, **When** preferences are clear within 0–2 turns, **Then** Hermes returns 1–2 curated in-stock SKUs with `rkb_ux.microCta` buttons.
  2. **Given** the LLM emits an invalid SKU or malformed `rkb_ux`, **When** Hermes validates `microCta` against `cache:katalog_kopi`, **Then** invalid buttons are stripped and deterministic fallback CTAs are returned without retrying the LLM.

### Story 2 (P1): Tiered Persistent Client Memory & Profile Reset
- **Actor**: `Returning Telegram Customer`
- **Why this priority**: Eliminates cross-session amnesia without adding foreground latency.
- **Independent Test**: Complete a turn with `brew:method:V60`, start a new greeting turn, and verify personalized recall; trigger `/reset_preferensi` and verify profile deletion.
- **Acceptance Scenarios**:
  1. **Given** a returning customer with `brew_method = "V60"` in `customer_profiles`, **When** they send `"Halo, mau pesan lagi"`, **Then** Hermes injects their profile and `recent_N = 8` turns.
  2. **Given** a customer clicks `reset:profile` or sends `/reset_preferensi`, **When** `from.id` matches `chat_id`, **Then** `customer_profiles` for that `chat_id` is deleted.

### Story 3 (P2): Event-Driven Proactive Outreach with Quiet Hours & Opt-Out
- **Actor**: `Idle / Unpaid / Dormant Customer`
- **Why this priority**: Recovers stalled consultations, unpaid QRIS orders, and dormant customers safely.
- **Independent Test**: Run `WF-08` against L3 Redis (`16379`) and `tg-mock` inside and outside `08:00–21:00 WIB`.
- **Acceptance Scenarios**:
  1. **Given** current time is `22:00 WIB`, **When** `WF-08` cron triggers, **Then** zero messages are dispatched and zero Hermes calls occur.
  2. **Given** Telegram returns `403 Forbidden: bot was blocked by the user`, **When** `WF-08` handles the error, **Then** `outreach:optout:{chat_id}` is set to `"1"` permanently.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Catalog-Validated Micro-CTA & Clean HTML Delivery
When Hermes generates `rkb_ux.microCta`, Hermes SHALL validate every `sku` against `cache:katalog_kopi` (`stok > 0`) and `RkbCtaVerb`, and `WF-02` SHALL sanitize allowlisted HTML without double-escaping.

#### Scenario: Catalog-validated micro-CTA with clean HTML
```gherkin
Scenario: Catalog-validated micro-CTA with clean HTML
  Given SKU "AGP-NAT-250" is active with stock 5 in Redis cache:katalog_kopi
  When Hermes returns an HTML reply with rkb_ux.microCta for "AGP-NAT-250"
  Then WF-02 emits sendChatAction "typing" before the reply
  And Telegram receives uncorrupted "<b>" tags and inline_keyboard callbackData <= 64 bytes
```

### Requirement: [REQ-002] Tiered Memory & Streaming Assistant Capture
When a chat turn completes (including SSE streaming), `SessionDB` SHALL persist both `user` and `assistant` turns, load `recent_N = 8` turns, and update `customer_profiles` asynchronously post-turn.

#### Scenario: Streaming turn persists assistant response and updates profile
```gherkin
Scenario: Streaming turn persists assistant response and updates profile
  Given customer chat_id "1001" sends a streaming chat request mentioning "V60"
  When the SSE stream finishes
  Then session_turns contains both the user turn and complete assistant response
  And customer_profiles updates brew_method asynchronously after the response
```

### Requirement: [REQ-003] Quiet Hours & Opt-Out Enforcement on Proactive Outreach
While local time in `Asia/Jakarta` is outside `08:00–21:00 WIB` or `outreach:optout:{chat_id}` is `"1"`, `WF-08` SHALL NOT dispatch proactive messages.

#### Scenario: Quiet hours block proactive dispatch
```gherkin
Scenario: Quiet hours block proactive dispatch
  Given local Asia/Jakarta time is 21:30 WIB
  And an eligible dormant customer exists
  When WF-08 cron executes
  Then zero Telegram sendMessage calls are made
```
