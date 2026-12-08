---
title: Automated Live QA Bot Harness Draft Specification
feature_slug: automated-qa-bot
target: rkb-chatbot
tier: subfeature
bounded_context: qa-automation
prd_ref: docs/qa/qa-prompt-playbook-live.md
approved_dossiers:
  - TECH-044
  - TECH-045
  - TECH-056
status: living
author: architect
created_date: 2026-12-06
updated_date: 2026-12-08
version: 1.0.1
verified_commit: 534e7f65df4e594291f6842a732088b8f503d694
last_updated: 2026-12-08
---
# Living Spec: Automated Live QA Bot Harness

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/automated-qa-bot/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/automated-qa-bot/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature automated-qa-bot --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Automate the end-to-end Round 4 live QA playbook (`UF1`–`UF6`, 13 steps `UF1-01`..`UF6-01`) against production `@rkbjemberchatbot` using a Telegram MTProto user client, verify `WF-02` `awaiting_grind` and `Grind Size:` summary contracts with `RKB-ARG-TESTER`, trigger production QRIS settlement via `WF-04` (`https://n8n.rkb-chatbot-hobby.my.id`), verify `%PDF-` invoice delivery in both Telegram and Gmail, and output structured JSON and Markdown field-review reports.

### Problem Statement
- **Trigger**: Production releases require running 13 interactive checks (`UF1-01`..`UF6-01`) across Telegram (`@rkbjemberchatbot`), `WF-02` grind-size/intake gates, QRIS checkout, `WF-04` settlement, Gmail invoice receipt, and `/batal` rollback.
- **Current Behavior**: `scripts/qa-live/src/env.ts` and `.env.qa.example` default `TELEGRAM_BOT_USERNAME` to `stagingrkbchatbot` and `N8N_BASE_URL` to `https://staging.rkb-chatbot-hobby.my.id`, requiring manual overrides for production verification.
- **Impact**: Risk of running QA against decommissioned staging endpoints, slow release sign-off, and inconsistent multi-channel PDF verification.

### Proposed Solution
An isolated QA CLI harness (`scripts/qa-live/run-qa.ts`) gated behind `QA_LIVE_RUN=1` that defaults `TELEGRAM_BOT_USERNAME` to `rkbjemberchatbot` and `.env.qa.example` `N8N_BASE_URL` to `https://n8n.rkb-chatbot-hobby.my.id`, drives `@rkbjemberchatbot` via a persisted GramJS MTProto user session, resets preferences (`/reset_preferensi`) and verifies Round 4 `awaiting_grind` / `Grind Size:` summary assertions (`UF2-05`, `UF2-06`) using `RKB-ARG-TESTER`, parses the dynamic QRIS unique amount (`Rp 1.0xx`) to invoke `WF-04`, polls both Telegram media and Gmail (`gmail.readonly`) for `%PDF-` invoices, verifies `Order B` `/batal` cancellation rollback (`UF6-01`), and emits redacted JSON and Markdown reports while running 100% offline under default `bun test`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Automated `UF1`–`UF5` Production Checkout, Settlement & Dual-Channel PDF Verification
- **Actor**: `QA Operator`
- **Why this priority**: Covers the critical production revenue and delivery path against `@rkbjemberchatbot` from `/start` and `/menu` through `WF-02` grind-size gate + 3-step intake form (`RKB-ARG-TESTER`), dynamic QRIS checkout, `WF-04` settlement, and dual-channel (`Telegram` + `Gmail`) PDF invoice delivery.
- **Independent Test**: Run `scripts/qa-live/tests/runner.test.ts` against injected mock MTProto and mock `fetch` seams representing `UF1`–`UF5` responses from `rkbjemberchatbot` and assert `overallStatus === "PASS"`, `awaiting_grind` / `Grind Size:` enforcement, and valid `%PDF-` byte counts on both channels.
- **Acceptance Scenarios**:
  1. **Given** valid production credentials (`rkbjemberchatbot` default, `https://n8n.rkb-chatbot-hobby.my.id`) and `QA_LIVE_RUN=1`, **When** the runner executes `UF1`–`UF4`, **Then** it completes onboarding, `/menu`, Hermes consultation, `/reset_preferensi`, `awaiting_grind` selection + `Grind Size:` summary verification (`UF2-05`, `UF2-06` with `RKB-ARG-TESTER`), 3-step intake form, and parses a valid unique QRIS total (`1010..1099`).
  2. **Given** a parsed QRIS amount, **When** the runner invokes `WF-04` with `x-settlement-secret`, **Then** it downloads the invoice PDF from Telegram and fetches the matching `application/pdf` attachment from Gmail, both starting with `%PDF-`.
  3. **Given** `QA_LIVE_RUN` is unset or not `"1"`, **When** `runCli()` is invoked, **Then** it exits safely (`QA_LIVE_GATE_DISABLED`, exit code `0`) without making any live network calls.

### Story 2 (P2): `UF6` Cancellation Rollback & Structured Reporting
- **Actor**: `QA Operator`
- **Why this priority**: Verifies atomic stock/paycode rollback on unpaid orders (`Order B` with `RKB-ARG-TESTER`) and produces the formatted Markdown/JSON summary for release sign-off.
- **Independent Test**: Run `UF6` and report formatting against fixture `QaLiveReport` data and verify Markdown table alignment and secret redaction.
- **Acceptance Scenarios**:
  1. **Given** an unpaid `Order B` created in `UF6` (following `/reset_preferensi` and `driveWf02Intake` through `Konfirmasi & Bayar`), **When** `/batal` is sent (and `Ya, Batalkan` clicked if prompted), **Then** the bot confirms cancellation and `UF6-01` records `PASS`.
  2. **Given** completed `UF1`–`UF6` step results, **When** the report generator runs, **Then** it outputs valid JSON matching `QaLiveReport` and a Markdown table with zero leaked secrets.

### Story 3 (P3): One-Time Interactive Credential Setup (`auth-setup`)
- **Actor**: `QA Operator`
- **Why this priority**: Enables reproducible onboarding of new QA tester accounts without committing secrets to git.
- **Independent Test**: Verify `loadQaEnv()` in `scripts/qa-live/src/env.ts` defaults `telegramBotUsername` to `"rkbjemberchatbot"` and rejects missing required environment keys with explicit field names and without logging secret values.
- **Acceptance Scenarios**:
  1. **Given** an unconfigured local environment, **When** the operator runs `scripts/qa-live/auth-setup.ts`, **Then** it generates `TELEGRAM_SESSION_STRING` and `GMAIL_REFRESH_TOKEN` (`gmail.readonly` scope) for `.env.qa.local` (templated by `.env.qa.example` with `TELEGRAM_BOT_USERNAME=rkbjemberchatbot` and `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`).

### Edge Cases & Unwanted Behavior
- **Telegram `FloodWaitError`**:
  - Wait automatically up to `60 s`; if `seconds > 60`, fail the active step cleanly and emit partial report.
- **Gmail Token Expiry or Missing Attachment**:
  - Reject `401`/`400` `invalid_grant` from OAuth2 token refresh with an actionable setup hint; fail `UF5-02` if `%PDF-` magic header is absent.
- **QRIS Amount Parse Failure**:
  - Abort `UF5` (`UF5-01`, `UF5-02` marked `SKIP`) if no `1010..1099` integer can be extracted from the QRIS message, preventing orphan `WF-04` calls.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] Live Execution Gate and Offline Determinism
When `QA_LIVE_RUN` is not `"1"`, the QA harness SHALL refuse live network execution and exit cleanly, while unit tests SHALL execute 100% offline using injected mocks.

#### Scenario: Live execution skipped when gate is unset
```gherkin
Background:
  Given the QA harness is initialized with default environment variables

Scenario: Live execution skipped when gate is unset
  Given QA_LIVE_RUN is unset
  When the QA runner entrypoint is invoked
  Then zero network requests are made to Telegram, Google, or n8n
  And the runner reports status "QA_LIVE_GATE_DISABLED"
```

### Requirement: [REQ-003] Dual-Channel PDF Invoice Verification
When `WF-04` returns HTTP `200` with `code === "RKB_SETTLEMENT_PAID"`, the QA harness SHALL retrieve the invoice PDF from both Telegram media and Gmail REST API (`from:invoice@rkb-chatbot-hobby.my.id`) and verify `%PDF-` headers on both.

#### Scenario: Both Telegram and Gmail deliver valid PDF invoices
```gherkin
Scenario: Both Telegram and Gmail deliver valid PDF invoices
  Given WF-04 settlement succeeded for amount 1042
  When the harness polls Telegram media and Gmail attachments
  Then Telegram media bytes start with "%PDF-"
  And Gmail base64url-decoded attachment bytes start with "%PDF-"
```

### Requirement: [REQ-004] Secret Redaction in Reports
The QA harness SHALL redact all API hashes, session strings, OAuth secrets, and settlement secrets from JSON and Markdown reports.

#### Scenario: Secrets are redacted from emitted reports
```gherkin
Scenario: Secrets are redacted from emitted reports
  Given a QA run with configured secrets and a failing step error
  When the JSON and Markdown reports are generated
  Then neither report contains raw secret values
```

### Requirement: [REQ-005] GramJS Protocol Hardening, Run-Isolated Gmail & State-Aware WF-02 Driver (`TECH-045`)
The QA harness SHALL invoke `btn.click({})`, handle `EditedMessage` (`UpdateEditMessage`) and `earliest > minId` sorting with pre-click `minId` capture and `3s` event-driven media fallback, isolate Gmail polling with `after:<runStartEpoch>` and `invoice-*.pdf` / `orderId` matching, assert `code === "RKB_SETTLEMENT_PAID"` on `WF-04`, and drive `WF-02` state-aware with `60_000 ms` AI turn timeouts and `/reset_preferensi`.

#### Scenario: State-aware WF-02 checkout and strict WF-04/Gmail verification
```gherkin
Scenario: State-aware WF-02 checkout and strict WF-04/Gmail verification
  Given a live QA suite run starting at runStartEpoch with /reset_preferensi
  When UF2-05..UF3-01 drive /order RKB-ARG-TESTER 100g through Nama, Email, Alamat, and Konfirmasi & Bayar QRIS
  And WF-04 returns HTTP 200 with code "RKB_SETTLEMENT_SILENT_DROP" or Gmail only has stale emails
  Then the harness fails fast with QA_WF04_REJECTED on silent-drop and filters Gmail by after:<runStartEpoch>
```

### Requirement: [REQ-006] Round 4 `grind_size` / `awaiting_grind` / `Grind Size:` Enforcement (`TKT-028`, `TKT-030`)
After `/reset_preferensi` in `UF2-04`, `UF2-05` SHALL assert that `driveWf02Intake(..., { requireGrindGate: true })` observes the `awaiting_grind` gate before `Konfirmasi & Bayar`, and both `UF2-05` and `UF2-06` (`Ubah Data`) SHALL assert that the returned `Konfirmasi Pesanan` summary contains `"Grind Size:"`.

#### Scenario: UF2-05 enforces awaiting_grind gate and Grind Size summary
```gherkin
Scenario: UF2-05 enforces awaiting_grind gate and Grind Size summary
  Given UF2-04 executed /reset_preferensi before UF2-05
  When UF2-05 sends "/order RKB-ARG-TESTER 100g" and completes driveWf02Intake
  Then awaiting_grind is observed before Konfirmasi & Bayar (else QA_TG_TIMEOUT)
  And Konfirmasi Pesanan in UF2-05 and UF2-06 contains "Grind Size:"
```

### Requirement: [REQ-007] Production Bot Default and Template Cutover (`TECH-056`)
When `TELEGRAM_BOT_USERNAME` is unset, `loadQaEnv()` SHALL default `telegramBotUsername` to `"rkbjemberchatbot"`, and `.env.qa.example` SHALL configure `TELEGRAM_BOT_USERNAME=rkbjemberchatbot` and `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`.

#### Scenario: Production bot default is used when TELEGRAM_BOT_USERNAME is unset
```gherkin
Scenario: Production bot default is used when TELEGRAM_BOT_USERNAME is unset
  Given valid QA environment variables without TELEGRAM_BOT_USERNAME
  When loadQaEnv() parses the configuration
  Then telegramBotUsername equals "rkbjemberchatbot"
  And an explicit TELEGRAM_BOT_USERNAME override still takes precedence
```

## MODIFIED Requirements

### Requirement: [REQ-002] Automated QRIS Parsing and WF-04 Settlement Trigger
When `UF4-01` receives a dynamic QRIS reply from `@rkbjemberchatbot`, the QA harness SHALL parse the unique IDR total (`1010..1099`) and invoke `WF-04` at `N8N_BASE_URL` (`https://n8n.rkb-chatbot-hobby.my.id`) with `x-settlement-secret` within `15 s`.

#### Scenario: Parsed QRIS nominal triggers WF-04 settlement
```gherkin
Scenario: Parsed QRIS nominal triggers WF-04 settlement
  Given a QRIS reply from @rkbjemberchatbot containing "Total Tagihan: Rp 1.042"
  When the QRIS parser and settlement client execute
  Then the parsed amount is 1042
  And POST /webhook/settlement-matching is sent with x-settlement-secret and amount_paid 1042
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `QaRun` | `runId` | `preflight -> running -> reported \| aborted` | Never executes live calls when `QA_LIVE_RUN !== "1"`; defaults to `@rkbjemberchatbot` |
| `QaStepResult` | `stepId` (`UF1-01`..`UF6-01`, 13 steps) | `PASS \| FAIL \| SKIP` | Every step records non-negative `latencyMs` and zero raw secrets |

### State Transition Guardrails
- **Fail-Fast Settlement Guard**: `UF5` SHALL NOT call `WF-04` unless `UF4-01` extracted a valid integer `1010..1099`.
- **Read-Only Email Scope**: Gmail OAuth2 requests MUST use `https://www.googleapis.com/auth/gmail.readonly` exclusively.
- **Round 4 Grind-Size Guard**: `UF2-05` MUST observe `awaiting_grind` (`requireGrindGate: true`) after `/reset_preferensi`, and `UF2-05`/`UF2-06` MUST verify `/Grind Size:/i` in the order summary for `RKB-ARG-TESTER`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Offline unit test pass rate | `100%` offline pass (`0` network calls) | `(cd scripts/qa-live && bun test)` |
| `SC-002` | `UF1`–`UF6` scenario coverage | All `6` user flows (`13` steps `UF1-01`..`UF6-01`) automated | `scripts/qa-live/tests/runner.test.ts` + `TECH-044` / `TECH-045` / `TECH-056` |
| `SC-003` | Dual-channel PDF verification | `%PDF-` verified on TG + Gmail | `scripts/qa-live/tests/adapters.test.ts` & `runner.test.ts` |
| `SC-004` | Secret hygiene | `0` secrets in git or reports | `.gitignore`, `.env.qa.example`, & `lint:security` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `docs/specs/automated-qa-bot/dossiers/TECH-044-automated-qa-bot-gramjs-gmail.md` — Isolated `scripts/qa-live/` architecture with GramJS MTProto adapter, native `fetch()` Gmail REST API v1 client, `WF-04` settlement trigger, `QA_LIVE_RUN=1` gate, and offline mock seams.
  - `docs/specs/automated-qa-bot/dossiers/TECH-045-qa-live-flow-and-gramjs-hardening.md` — Hardening contract for `btn.click({})`, `EditedMessage`, `earliest > minId`, `after:<runStartEpoch>` Gmail isolation, strict `RKB_SETTLEMENT_PAID`, `60_000 ms` AI turns, and state-aware `WF-02` / `Order B` `/batal` driver.
  - `dossiers/TECH-056-qa-live-prod-cutover.md` — Production cutover contract migrating `DEFAULT_BOT_USERNAME` to `"rkbjemberchatbot"`, `.env.qa.example` `N8N_BASE_URL` to `https://n8n.rkb-chatbot-hobby.my.id`, and preserving `RKB-ARG-TESTER` full E2E checkout + settlement.
- **Bounded Surfaces**:
  - `scripts/qa-live/`: `run-qa.ts`, `auth-setup.ts`, `src/{env,gmail-client,report,runner,telegram-client,wf04-client}.ts`, and `tests/{adapters,env,runner}.test.ts`.
  - `.env.qa.example`: production default template.
- **Cross-Boundary Interactions**:
  - QA Runner -> Telegram MTProto (`@rkbjemberchatbot`): `StringSession` user client with `NewMessage` + `EditedMessage` + `getMessages` fallback.
  - QA Runner -> `WF-04` (`https://n8n.rkb-chatbot-hobby.my.id`): HTTPS `POST` with `x-settlement-secret` and `amount_paid`.
  - QA Runner -> Gmail API: OAuth2 `refresh_token` exchange + `users.messages.list/get/attachments.get`.
- **Public-Seam Testing Decisions**:
  - Test external behavior at adapter and runner seams using injected mock GramJS client and mock `fetch`.
  - **Prior Art**: `tests/e2e/rkb-preprod-e2e.test.ts` (`PREPROD_E2E=1` gate pattern and `WF-04` settlement assertion) and `tests/e2e/rkb-local-flow.test.ts`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `@rkbjemberchatbot` responds to DM commands within `30 s` (`60 s` for AI turns) under normal production conditions.
- `RKB-ARG-TESTER` (`100g`) remains active in production Google Sheets catalog and `WF-03` for live QA checkout + settlement.
- `.env.*` remains gitignored in `.gitignore`.

### Open Clarifications (Strictly <= 3 Markers)
None — all clarifications resolved in `ISS-001` and `TECH-056`.

### Out of Scope
- Automated `UF7` Docker container log and Redis CLI inspection.
- Any modification to `hermes/**`, `bot/**`, `workers/**`, or `workflows/**`.
