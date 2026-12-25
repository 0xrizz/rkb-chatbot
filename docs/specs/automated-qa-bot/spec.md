---
title: "Automated Live QA Bot Harness Living Specification"
feature_slug: automated-qa-bot
target: rkb-chatbot
tier: subfeature
bounded_context: qa-automation
prd_ref: docs/qa/qa-prompt-playbook-live.md
approved_dossiers:
  - TECH-044-automated-qa-bot-gramjs-gmail.md
  - TECH-045-qa-live-flow-and-gramjs-hardening.md
  - TECH-056-qa-live-prod-cutover.md
  - TECH-059-qa-live-ui-alignment-and-observability.md
  - TECH-061-qa-live-batal-matcher-and-timeout-alignment.md
  - TECH-069-qa-live-uf2-semantic-assertions.md
status: living
author: architect
created_date: 2026-12-06
version: 1.0.4
verified_commit: b3ed16b3aa22683d0f8181b5b2c46bdcb3fee44a
last_updated: 2026-12-25
---
# Living Spec: Automated Live QA Bot Harness

---

## 1. Purpose & Problem Framing

### Capability Purpose
Automate the end-to-end Round 4 live QA playbook (`UF1`–`UF6`, 13 steps `UF1-01`..`UF6-01`) against production `@rkbjemberchatbot` using a Telegram MTProto user client, aligned with `bot/src/templates.ts` and `bot/src/bot.ts`, verify semantic compliance on Hermes consultation turns (`UF2-02` Argopuro-only rejection and `UF2-03` valid V60 advice), trigger production QRIS settlement via `WF-04` (`https://n8n.rkb-chatbot-hobby.my.id`), verify `%PDF-` invoice delivery in both Telegram and Gmail, persist redacted run artifacts (`report.json`, `report.md`, `events.jsonl`) to gitignored `logs/qa-live/<timestamp>-<runId>/`, and optionally collect non-blocking EC2 container tail logs (`system-logs.txt`) on failure.

### Problem Framing & Resolution Summary
- **UI Alignment & Observability (`TECH-059`..`TECH-061`)**: Earlier live QA runs against `@rkbjemberchatbot` failed on legacy UI copy mismatches (`Konfirmasi & Bayar`, `Ubah Data`, `Grind Size:`, `Ya, Batalkan`) vs `bot/src/templates.ts` / `bot/src/bot.ts`, lacked persistent per-step traces and opt-in EC2 failure logs, and could fail `UF6-01` when trailing `"Pesanan diterima!"` messages arrived before the `/batal` reply. Resolved via aligned matchers, redacted `report.json` / `report.md` / `events.jsonl` persistence, opt-in `collectSystemLogs()`, `/batal` reply filtering, and `timeoutMs >= 60_000`.
- **Semantic Verification (`TECH-069`)**: During live production verification on `2026-12-09` (`6108970482:v14`), `UF2-03` (`"Saya suka seduh V60"`) returned `ORIGIN_REJECTED` boilerplate (`186` chars), yet Live QA previously reported `13/13 PASS` because `UF2-02` and `UF2-03` awaited any reply without semantic assertions. **Implemented State**: `"QA_ASSERTION_FAILED"` is implemented in `scripts/qa-live/src/wf04-client.ts:11` and enforced in `scripts/qa-live/src/runner.ts:263,275,282,285` for both `UF2-02` and `UF2-03`.

### Implemented Architecture
An isolated QA CLI harness (`scripts/qa-live/run-qa.ts`) gated behind `QA_LIVE_RUN=1` that:
- Defaults `TELEGRAM_BOT_USERNAME` to `"rkbjemberchatbot"` and targets `https://n8n.rkb-chatbot-hobby.my.id`.
- Aligns `runner.ts` with `bot/src/templates.ts` and `bot/src/bot.ts` (`🛒 Konfirmasi Checkout`, `• Gilingan:`, sequential `awaiting_name -> awaiting_email -> awaiting_address`, direct `/batal`).
- Enforces semantic assertions on `UF2-02` (`/hanya menyediakan.*argopuro/i`) and `UF2-03` (non-empty, non-`ORIGIN_REJECTED`, non-fallback error), throwing `QaError("QA_ASSERTION_FAILED", ...)` on violation.
- Records structured redacted `QaTraceEvent` entries and `errors[]`, persists `report.json`, `report.md`, and `events.jsonl` to gitignored `logs/qa-live/<timestamp>-<runId>/`, and runs a non-blocking opt-in SSH tail collector (`system-logs.txt`) on `FAIL` when `QA_SYSTEM_LOG_SSH_HOST` is configured.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Automated `UF1`–`UF5` Production Checkout, Settlement & Dual-Channel PDF Verification
- **Actor**: `QA Operator`
- **Why this priority**: Covers the critical production revenue and delivery path against `@rkbjemberchatbot` from `/start` and `/menu` through `bot/` `awaiting_grind` + 3-step intake (`RKB-ARG-TESTER`), dynamic QRIS checkout, `WF-04` settlement, and dual-channel (`Telegram` + `Gmail`) PDF invoice delivery.
- **Independent Test**: Run `scripts/qa-live/tests/runner.test.ts` against injected mock MTProto and mock `fetch` seams representing `bot/src/templates.ts` and `bot/src/bot.ts` responses and assert `overallStatus === "PASS"`, `awaiting_grind` / `Gilingan:` enforcement, and valid `%PDF-` byte counts on both channels.
- **Acceptance Scenarios**:
  1. **Given** valid production credentials (`rkbjemberchatbot` default, `https://n8n.rkb-chatbot-hobby.my.id`) and `QA_LIVE_RUN=1`, **When** the runner executes `UF1`–`UF4`, **Then** it completes onboarding, `/menu`, Hermes consultation, `/reset_preferensi`, `awaiting_grind` selection + `• Gilingan:` summary verification (`UF2-05`, `UF2-06` with `RKB-ARG-TESTER`), 3-step intake form, clicks `🛒 Konfirmasi Checkout`, and parses a valid unique QRIS total (`1010..1099`).
  2. **Given** a parsed QRIS amount, **When** the runner invokes `WF-04` with `x-settlement-secret`, **Then** it downloads the invoice PDF from Telegram and fetches the matching `application/pdf` attachment from Gmail, both starting with `%PDF-`.
  3. **Given** `QA_LIVE_RUN` is unset or not `"1"`, **When** `runCli()` is invoked, **Then** it exits safely (`QA_LIVE_GATE_DISABLED`, exit code `0`) without making any live network calls or writing run artifacts.

### Story 2 (P1): Semantic Verification of `UF2-02` (Gayo Rejection) & `UF2-03` (Valid V60 Consultation) (`TECH-069`)
- **Actor**: `QA Operator`
- **Why this priority**: Eliminates false-passes on Hermes terroir enforcement and consultative V60 replies before production sign-off.
- **Independent Test**: Run `scripts/qa-live/tests/runner.test.ts` offline against injected mock MTProto replies covering valid responses, `ORIGIN_REJECTED` false-passes on `UF2-03`, Hermes fallback errors on `UF2-03`, and non-rejecting replies on `UF2-02`.
- **Acceptance Scenarios**:
  1. **Given** `UF2-02` sends `"Apakah tersedia kopi Gayo?"`, **When** the bot replies with Argopuro-only rejection matching `/hanya menyediakan.*argopuro/i`, **Then** `UF2-02` records `PASS`; otherwise it throws `QaError("QA_ASSERTION_FAILED", ...)` and records `FAIL`.
  2. **Given** `UF2-03` sends `"Saya suka seduh V60"`, **When** the bot replies with non-empty consultative advice containing neither `ORIGIN_REJECTED` boilerplate nor Hermes fallback errors, **Then** `UF2-03` records `PASS`.
  3. **Given** `UF2-03` receives `ORIGIN_REJECTED` boilerplate, empty text, or a Hermes fallback error (`sedang sibuk`, `gagal menghubungi`, `terjadi kendala`), **When** `runQaSuite` evaluates `UF2-03`, **Then** it throws `QaError("QA_ASSERTION_FAILED", ...)` and records `report.errors` with `code: "QA_ASSERTION_FAILED"`.

### Story 3 (P2): `UF6` Cancellation Rollback, Persistent Artifacts & Per-Step Traceability
- **Actor**: `QA Operator`
- **Why this priority**: Verifies atomic stock/paycode rollback on unpaid orders (`Order B` with `RKB-ARG-TESTER`) matching `bot/src/bot.ts` `/batal` behavior and persists auditable redacted artifacts (`report.json`, `report.md`, `events.jsonl`, and opt-in `system-logs.txt` on `FAIL`) for release sign-off.
- **Independent Test**: Run `UF6`, trace/error collection, artifact persistence, and opt-in SSH collector against injected mocks and temp directories, verifying secret redaction and non-blocking SSH error handling.
- **Acceptance Scenarios**:
  1. **Given** an unpaid `Order B` created in `UF6`, **When** `/batal` is sent, **Then** the bot confirms cancellation directly (or via `Ya, Batalkan` if prompted), any trailing `"Pesanan diterima!"` ack is drained, and `UF6-01` records `PASS`.
  2. **Given** completed `UF1`–`UF6` step results and trace events, **When** `runCli()` finishes, **Then** it writes redacted `report.json` (with `errors[]`), `report.md`, and `events.jsonl` to `logs/qa-live/<timestamp>-<runId>/`.
  3. **Given** `overallStatus === "FAIL"` and `QA_SYSTEM_LOG_SSH_HOST` is set, **When** `collectSystemLogs()` runs, **Then** it tails `rkb-bot-prod`, `rkb-hermes-prod`, and `rkb-n8n-prod` into redacted `system-logs.txt` without crashing `runCli()` if SSH fails.

### Story 4 (P3): One-Time Interactive Credential Setup (`auth-setup`)
- **Actor**: `QA Operator`
- **Why this priority**: Enables reproducible onboarding of new QA tester accounts without committing secrets to git.
- **Independent Test**: Verify `loadQaEnv()` in `scripts/qa-live/src/env.ts` defaults `telegramBotUsername` to `"rkbjemberchatbot"`, keeps `QA_SYSTEM_LOG_SSH_*` optional, and rejects missing required environment keys with explicit field names.
- **Acceptance Scenarios**:
  1. **Given** an unconfigured local environment, **When** the operator runs `scripts/qa-live/auth-setup.ts`, **Then** it generates `TELEGRAM_SESSION_STRING` and `GMAIL_REFRESH_TOKEN` (`gmail.readonly` scope) for `.env.qa.local`.

### Edge Cases & Unwanted Behavior
- **Telegram `FloodWaitError`**: Wait automatically up to `60 s`; if `seconds > 60`, fail the active step cleanly and emit partial report + `errors[]`.
- **Gmail Token Expiry or Missing Attachment**: Reject `401`/`400` `invalid_grant` from OAuth2 token refresh with an actionable setup hint; fail `UF5-02` if `%PDF-` magic header is absent.
- **QRIS Amount Parse Failure**: Abort `UF5` (`UF5-01`, `UF5-02` marked `SKIP`) if no `1010..1099` integer can be extracted from the QRIS message.
- **SSH Collector Failure**: Record non-blocking warning in `system-logs.txt` without altering `runCli()` exit code.
- **Whitespace-Only Reply on `UF2-03`**: Treated as empty (`reply.text.trim().length === 0`) and rejected with `QA_ASSERTION_FAILED`.
- **Case-Insensitive Boilerplate Variations**: Regex assertions use `/i` flag so capitalization changes do not bypass detection.
- **Backward Compatibility with Existing Mocks**: `/hanya menyediakan.*argopuro/i` matches both production boilerplate (`"Maaf, Rumah Kopi Banjarsengon hanya menyediakan kopi single-origin Gunung Argopuro (Java Rengganis)."`) and existing offline mock (`"Maaf, kami hanya menyediakan kopi Argopuro."`).

---

## 3. Requirements (OpenSpec + EARS + Gherkin)

### Requirement: [REQ-001] Live Execution Gate and Offline Determinism
When `QA_LIVE_RUN` is not `"1"`, the QA harness SHALL refuse live network execution and exit cleanly, while unit tests SHALL execute 100% offline using injected mocks.

#### Scenario: Live execution skipped when gate is unset
```gherkin
Scenario: Live execution skipped when gate is unset
  Given QA_LIVE_RUN is unset
  When the QA runner entrypoint is invoked
  Then zero network requests are made to Telegram, Google, or n8n
  And the runner reports status "QA_LIVE_GATE_DISABLED"
```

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
The QA harness SHALL redact all API hashes, session strings, OAuth secrets, and settlement secrets from JSON, Markdown, JSONL trace events, and system log artifacts.

#### Scenario: Secrets are redacted from emitted reports
```gherkin
Scenario: Secrets are redacted from emitted reports
  Given a QA run with configured secrets and a failing step error
  When the JSON, Markdown, and JSONL artifacts are generated
  Then none of the artifacts contain raw secret values
```

### Requirement: [REQ-005] GramJS Protocol Hardening, Run-Isolated Gmail & State-Aware WF-02 Driver (`TECH-045`)
The QA harness SHALL invoke `btn.click({})`, handle `EditedMessage` (`UpdateEditMessage`) and `earliest > minId` sorting with pre-click `minId` capture and `3s` event-driven media fallback, isolate Gmail polling with `after:<runStartEpoch>` and `invoice-*.pdf` / `orderId` matching, assert `code === "RKB_SETTLEMENT_PAID"` on `WF-04`, and drive `WF-02` state-aware with `60_000 ms` AI turn timeouts and `/reset_preferensi`.

#### Scenario: State-aware WF-02 checkout and strict WF-04/Gmail verification
```gherkin
Scenario: State-aware WF-02 checkout and strict WF-04/Gmail verification
  Given a live QA suite run starting at runStartEpoch with /reset_preferensi
  When UF2-05..UF3-01 drive /order RKB-ARG-TESTER 100g through awaiting_grind, Nama, Email, Alamat, and Konfirmasi Checkout
  And WF-04 returns HTTP 200 with code "RKB_SETTLEMENT_SILENT_DROP" or Gmail only has stale emails
  Then the harness fails fast with QA_WF04_REJECTED on silent-drop and filters Gmail by after:<runStartEpoch>
```

### Requirement: [REQ-006] `bot/` UI Alignment for `awaiting_grind`, `Gilingan:`, `Konfirmasi Checkout`, and `/batal` (`TECH-059`)
`scripts/qa-live/src/runner.ts` SHALL align with `bot/src/templates.ts` and `bot/src/bot.ts` by matching `"🛒 Konfirmasi Checkout"` (with `"Konfirmasi & Bayar"` fallback), asserting `/Gilingan:/i` (with `/Grind Size:/i` fallback) in `UF2-05` and `UF2-06`, exercising inline grind/summary interaction in `UF2-06`, and accepting direct `/batal` cancellation replies in `UF6-01`.

#### Scenario: UF2-05, UF2-06, UF3-01, and UF6-01 pass against bot/ templates
```gherkin
Scenario: UF2-05, UF2-06, UF3-01, and UF6-01 pass against bot/ templates
  Given @rkbjemberchatbot responds with bot/src/templates.ts renderOrderSummary ("• Gilingan:", "🛒 Konfirmasi Checkout") and direct /batal confirmation
  When runQaSuite executes UF2-05 through UF6-01
  Then UF2-05, UF2-06, UF3-01, and UF6-01 all record PASS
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

### Requirement: [REQ-008] Structured Per-Step Trace Events and Error Summary (`TECH-059`)
The QA harness SHALL record structured `QaTraceEvent` entries for each step action/reply/error (including `stepId`, `action`, redacted `reply`, `latencyMs`, `errorCode`, `stack`, and `cause`) and populate `report.errors[]` in `QaLiveReport`.

#### Scenario: Failing step emits trace event and structured error summary
```gherkin
Scenario: Failing step emits trace event and structured error summary
  Given a QA run where UF4-01 throws QaError("QA_QRIS_PARSE_FAILED")
  When runQaSuite completes
  Then report.errors contains an entry with stepId "UF4-01" and code "QA_QRIS_PARSE_FAILED"
  And events contains a redacted QaTraceEvent for "UF4-01" with errorCode "QA_QRIS_PARSE_FAILED"
```

### Requirement: [REQ-009] Persistent Redacted Run Artifacts (`TECH-059`)
When `runCli()` executes a live run, it SHALL persist redacted `report.json`, `report.md`, and `events.jsonl` under gitignored `logs/qa-live/<timestamp>-<runId>/`.

#### Scenario: Run artifacts are written to gitignored logs directory
```gherkin
Scenario: Run artifacts are written to gitignored logs directory
  Given a live QA run completes with QA_LIVE_RUN=1
  When runCli() finishes
  Then logs/qa-live/<timestamp>-<runId>/ contains report.json, report.md, and events.jsonl
  And .gitignore ignores logs/
```

### Requirement: [REQ-010] Opt-In Non-Blocking EC2 System Log Collector (`TECH-059`)
When `overallStatus === "FAIL"` and `QA_SYSTEM_LOG_SSH_HOST` is configured, `runCli()` SHALL invoke `collectSystemLogs()` to tail `rkb-bot-prod`, `rkb-hermes-prod`, and `rkb-n8n-prod` into redacted `system-logs.txt` without blocking or masking the run exit code on SSH errors.

#### Scenario: SSH collector runs only on FAIL when configured and never blocks exit
```gherkin
Scenario: SSH collector runs only on FAIL when configured and never blocks exit
  Given overallStatus is "FAIL" and QA_SYSTEM_LOG_SSH_HOST is set
  When SSH tail fails with a connection timeout
  Then system-logs.txt records a non-blocking warning
  And runCli() still returns exitCode 1 and status "FAIL"
```

### Requirement: [REQ-011] Resilient `/batal` Reply Filtering in `UF6-01` (`TECH-061`)
When `UF6-01` sends `/batal`, the QA harness SHALL filter/drain any unrelated trailing checkout acknowledgment (`/^Pesanan diterima!/i`) arriving within the timeout window and resolve on the subsequent cancellation reply (`Ya, Batalkan` button or cancellation confirmation/error text).

#### Scenario: Trailing checkout ack before /batal reply does not fail UF6-01
```gherkin
Scenario: Trailing checkout ack before /batal reply does not fail UF6-01
  Given UF6-01 has sent /batal after receiving QRIS media
  When an unrelated "Pesanan diterima!" message arrives before the /batal cancellation reply
  Then the QA harness skips the trailing checkout acknowledgment
  And resolves UF6-01 on the subsequent cancellation reply with PASS
```

### Requirement: [REQ-012] `UF2-04` & `UF6-01` Step Timeout Alignment (`TECH-061`)
`scripts/qa-live/src/runner.ts` SHALL specify `timeoutMs: 60_000` (`>= 60_000 ms`) for `UF2-04` (`/reset_preferensi`) and `UF6-01` (`/order RKB-ARG-TESTER 100g` and `/batal`), aligning with `bot/`'s Hermes timeout budget (`60_000 ms` default per `bot/src/config.ts:30`).

#### Scenario: UF2-04 and UF6-01 use 60_000 ms timeouts
```gherkin
Scenario: UF2-04 and UF6-01 use 60_000 ms timeouts
  Given runQaSuite executes UF2-04 and UF6-01
  When sendAndWaitReply is invoked for /reset_preferensi, /order, and /batal
  Then each call receives timeoutMs >= 60_000
```

### Requirement: [REQ-013] Semantic Assertions on `UF2-02` & `UF2-03` with `QA_ASSERTION_FAILED` (`TECH-069`)
`QaErrorCode` SHALL include `"QA_ASSERTION_FAILED"`; `UF2-02` (`"Apakah tersedia kopi Gayo?"`) SHALL assert `/hanya menyediakan.*argopuro/i`; and `UF2-03` (`"Saya suka seduh V60"`) SHALL assert non-empty text, absence of `ORIGIN_REJECTED` boilerplate (`/(hanya menyediakan kopi single-origin|maaf, rumah kopi banjarsengon hanya menyediakan)/i`), and absence of Hermes fallback errors (`/(sedang sibuk|gagal menghubungi|terjadi kendala)/i`), throwing `QaError("QA_ASSERTION_FAILED", ...)` on violation.

#### Scenario: UF2-02 and UF2-03 reject false-pass replies with QA_ASSERTION_FAILED
```gherkin
Scenario: UF2-02 and UF2-03 reject false-pass replies with QA_ASSERTION_FAILED
  Given runQaSuite executes UF2-02 and UF2-03 against injected mock replies
  When UF2-03 receives ORIGIN_REJECTED boilerplate or Hermes fallback error text
  Then UF2-03 fails with QaError code "QA_ASSERTION_FAILED"
  And when UF2-02 receives a reply not matching /hanya menyediakan.*argopuro/i, UF2-02 fails with "QA_ASSERTION_FAILED"
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `QaRun` | `runId` | `preflight -> running -> reported -> artifacts_saved` | Never executes live calls when `QA_LIVE_RUN !== "1"`; defaults to `@rkbjemberchatbot` |
| `QaErrorCode` | string literal union | includes `"QA_ASSERTION_FAILED"` (`wf04-client.ts:11`) | Every semantic assertion failure throws `QaError("QA_ASSERTION_FAILED", ...)` |
| `QaStepResult` | `stepId` (`UF1-01`..`UF6-01`, 13 steps) | `PASS \| FAIL \| SKIP` | Every step records non-negative `latencyMs` and zero raw secrets; `UF2-02`/`UF2-03` cannot pass on semantically invalid replies |
| `QaTraceEvent` | `(runId, stepId, timestampIso)` | immutable redacted log record | Every action/reply/error (including `errorCode: "QA_ASSERTION_FAILED"`) is redacted before JSONL serialization |

### State Transition Guardrails
- **Fail-Fast Settlement Guard**: `UF5` SHALL NOT call `WF-04` unless `UF4-01` extracted a valid integer `1010..1099`.
- **Read-Only Email Scope**: Gmail OAuth2 requests MUST use `https://www.googleapis.com/auth/gmail.readonly` exclusively.
- **UI Alignment Guard**: `UF2-05` MUST observe `awaiting_grind` (`requireGrindGate: true`) after `/reset_preferensi`, and `UF2-05`/`UF2-06` MUST verify `/Gilingan:|Grind Size:/i` in the order summary.
- **Semantic Failure Gate**: `UF2-02` and `UF2-03` MUST NOT swallow semantic mismatches; violations MUST throw `QaError("QA_ASSERTION_FAILED", ...)` so `report.overallStatus` becomes `"FAIL"` and `report.errors[]` captures the step.
- **Non-Blocking Log Collector Guard**: `collectSystemLogs()` MUST NOT run on `PASS` or when `QA_SYSTEM_LOG_SSH_HOST` is unset, and MUST NOT throw on SSH errors.
- **Offline Determinism**: All unit tests MUST run 100% offline with zero live Telegram, Gmail, n8n, or SSH calls.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Offline unit test pass rate | `100%` offline pass (`0` network/SSH calls) | `(cd scripts/qa-live && bun test)` |
| `SC-002` | `UF1`–`UF6` scenario coverage | All `6` user flows (`13` steps `UF1-01`..`UF6-01`) aligned with `bot/` | `scripts/qa-live/tests/runner.test.ts` |
| `SC-003` | Dual-channel PDF verification | `%PDF-` verified on TG + Gmail | `scripts/qa-live/tests/adapters.test.ts` & `runner.test.ts` |
| `SC-004` | Secret hygiene & artifact persistence | `0` secrets in git, `report.*`, `events.jsonl`, `system-logs.txt` | `.gitignore`, `artifacts.test.ts`, & `lint:security` |
| `SC-005` | `UF6-01` late-ack resilience & `60_000 ms` timeout alignment | `UF6-01` passes when trailing `"Pesanan diterima!"` precedes `/batal`; `timeoutMs >= 60_000` | `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)` |
| `SC-006` | `UF2-02` & `UF2-03` semantic assertion accuracy | `UF2-02` fails on non-rejection; `UF2-03` fails on empty, `ORIGIN_REJECTED`, or fallback errors with `QA_ASSERTION_FAILED` | `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-044-automated-qa-bot-gramjs-gmail.md` — Initial GramJS MTProto + Gmail OAuth2 QA harness contract.
  - `dossiers/TECH-045-qa-live-flow-and-gramjs-hardening.md` — GramJS protocol hardening, run-isolated Gmail polling, and state-aware `WF-02` driver.
  - `dossiers/TECH-056-qa-live-prod-cutover.md` — Production `@rkbjemberchatbot` default and `.env.qa.example` cutover.
  - `dossiers/TECH-059-qa-live-ui-alignment-and-observability.md` — `bot/` UI alignment, structured trace events, persistent redacted artifacts, and opt-in EC2 log collector.
  - `dossiers/TECH-061-qa-live-batal-matcher-and-timeout-alignment.md` — `UF6-01` `/batal` trailing-ack filtering and `60_000 ms` timeout alignment.
  - `dossiers/TECH-069-qa-live-uf2-semantic-assertions.md` — `QA_ASSERTION_FAILED` error code and semantic assertions for `UF2-02` and `UF2-03`.
- **Bounded Surfaces**:
  - `scripts/qa-live/`: `run-qa.ts`, `auth-setup.ts`, `src/{env,gmail-client,report,runner,telegram-client,wf04-client,artifacts,system-logs}.ts`, and `tests/{adapters,env,runner,artifacts}.test.ts`.
  - `.env.qa.example`, `.gitignore`.
- **Public-Seam Testing Decisions**:
  - Test external behavior at adapter, runner, artifact, and SSH collector seams using injected mocks and temp directories.
  - **Prior Art**: `scripts/qa-live/tests/runner.test.ts`, `scripts/qa-live/tests/adapters.test.ts`, `scripts/qa-live/tests/artifacts.test.ts`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `@rkbjemberchatbot` responds to DM commands within `30 s` (`60 s` for AI turns) under normal production conditions.
- `RKB-ARG-TESTER` (`100g`) remains active in production Google Sheets catalog and `WF-03` for live QA checkout + settlement.
- Production Argopuro-only rejection continues containing `"hanya menyediakan ... Argopuro"` (case-insensitive).
- Hermes fallback error messages continue matching `sedang sibuk`, `gagal menghubungi`, or `terjadi kendala`.
- `.env.*` and `logs/` remain gitignored in `.gitignore`.

### Open Clarifications
None. All clarifications are resolved and locked in accepted dossiers `TECH-044`..`TECH-069`.

### Out of Scope
- Modifying `hermes/**`, `bot/**`, `workers/**`, `scripts/lua/**`, or `workflows/**`.
- Running live production QA against `@rkbjemberchatbot` during offline unit test runs.
