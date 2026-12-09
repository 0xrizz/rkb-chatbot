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
  - TECH-059
  - TECH-061
  - TECH-069
status: living
author: architect
created_date: 2026-12-06
updated_date: 2026-12-09
version: 1.0.4
verified_commit: b3ed16b3aa22683d0f8181b5b2c46bdcb3fee44a
last_updated: 2026-12-09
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
Automate the end-to-end Round 4 live QA playbook (`UF1`–`UF6`, 13 steps `UF1-01`..`UF6-01`) against production `@rkbjemberchatbot` using a Telegram MTProto user client, verify semantic compliance on Hermes consultation turns (`UF2-02` Argopuro-only rejection and `UF2-03` valid V60 advice), trigger production QRIS settlement via `WF-04`, verify `%PDF-` invoice delivery in Telegram and Gmail, persist redacted run artifacts (`report.json`, `report.md`, `events.jsonl`) to gitignored `logs/qa-live/<timestamp>-<runId>/`, and optionally collect non-blocking EC2 container logs on failure.

### Problem Statement
- **Trigger**: During live production verification on `2026-12-09` (`6108970482:v14`), `UF2-03` (`"Saya suka seduh V60"`) returned the `ORIGIN_REJECTED` boilerplate (`186` chars), yet Live QA reported `13/13 PASS`.
- **Current Behavior**: `UF2-02` (`"Apakah tersedia kopi Gayo?"`) and `UF2-03` (`"Saya suka seduh V60"`) only await *any* reply within 60 s and perform zero semantic content assertions, and `QaErrorCode` lacks a dedicated `QA_ASSERTION_FAILED` code.
- **Impact**: Live QA produces false-passes when Hermes mis-rejects valid Argopuro consultations or fails to reject forbidden origins, allowing regressions to ship undetected.

### Proposed Solution
Extend `automated-qa-bot` (`v1.0.3 -> v1.0.4`) via `TECH-069` to add `"QA_ASSERTION_FAILED"` to `QaErrorCode` and enforce semantic assertions on both `UF2-02` (reply MUST match `/hanya menyediakan.*argopuro/i`) and `UF2-03` (reply MUST be non-empty, MUST NOT match `ORIGIN_REJECTED` boilerplate, and MUST NOT match Hermes fallback/error strings), backed by offline negative unit tests.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Semantic Verification of `UF2-02` (Gayo Rejection) & `UF2-03` (Valid V60 Consultation)
- **Actor**: `QA Operator`
- **Why this priority**: Eliminates false-passes on Hermes terroir enforcement and consultative V60 replies before production sign-off.
- **Independent Test**: Run `scripts/qa-live/tests/runner.test.ts` offline against injected mock MTProto replies covering valid responses, `ORIGIN_REJECTED` false-passes on `UF2-03`, Hermes fallback errors on `UF2-03`, and non-rejecting replies on `UF2-02`.
- **Acceptance Scenarios**:
  1. **Given** `UF2-02` sends `"Apakah tersedia kopi Gayo?"`, **When** the bot replies with Argopuro-only rejection matching `/hanya menyediakan.*argopuro/i`, **Then** `UF2-02` records `PASS`; otherwise it throws `QaError("QA_ASSERTION_FAILED", ...)` and records `FAIL`.
  2. **Given** `UF2-03` sends `"Saya suka seduh V60"`, **When** the bot replies with non-empty consultative advice containing neither `ORIGIN_REJECTED` boilerplate nor Hermes fallback errors, **Then** `UF2-03` records `PASS`.
  3. **Given** `UF2-03` receives `ORIGIN_REJECTED` boilerplate, empty text, or a Hermes fallback error (`sedang sibuk`, `gagal menghubungi`, `terjadi kendala`), **When** `runQaSuite` evaluates `UF2-03`, **Then** it throws `QaError("QA_ASSERTION_FAILED", ...)` and records `report.errors` with `code: "QA_ASSERTION_FAILED"`.

### Story 2 (P2): Automated `UF1`–`UF6` Production Checkout, Settlement, PDF & Rollback Parity
- **Actor**: `QA Operator`
- **Why this priority**: Preserves full 13-step checkout, `WF-04` settlement, dual-channel `%PDF-` verification, and `/batal` rollback coverage alongside `UF2` semantic checks.
- **Independent Test**: Run `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)` offline.
- **Acceptance Scenarios**:
  1. **Given** `QA_LIVE_RUN` is unset, **When** `runCli()` is invoked, **Then** zero network requests occur and it exits safely with `QA_LIVE_GATE_DISABLED`.
  2. **Given** valid mocked `UF1`–`UF6` replies, **When** `runQaSuite` runs, **Then** all 13 steps record `PASS` with structured redacted trace events.

### Story 3 (P3): Structured Error Reporting & Persistent Redacted Artifacts
- **Actor**: `QA Operator`
- **Why this priority**: Ensures `QA_ASSERTION_FAILED` failures populate `report.errors[]` and `events.jsonl` cleanly for triage.
- **Independent Test**: Assert `report.errors` contains `stepId` and `code: "QA_ASSERTION_FAILED"` in `runner.test.ts`.
- **Acceptance Scenarios**:
  1. **Given** `UF2-02` or `UF2-03` fails a semantic assertion, **When** `runQaSuite` finishes, **Then** `report.errors[]` and `events[]` record `QA_ASSERTION_FAILED` with zero raw secrets.

### Edge Cases & Unwanted Behavior
- **Whitespace-Only Reply on `UF2-03`**: Treated as empty (`reply.text.trim().length === 0`) and rejected with `QA_ASSERTION_FAILED`.
- **Case-Insensitive Boilerplate Variations**: Regex assertions use `/i` flag so capitalization changes do not bypass detection.
- **Backward Compatibility with Existing Mocks**: `/hanya menyediakan.*argopuro/i` matches both production boilerplate (`"Maaf, Rumah Kopi Banjarsengon hanya menyediakan kopi single-origin Gunung Argopuro (Java Rengganis)."`) and existing offline mock (`"Maaf, kami hanya menyediakan kopi Argopuro."`).

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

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

## MODIFIED Requirements
None.

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `QaErrorCode` | string literal union | includes `"QA_ASSERTION_FAILED"` | Every semantic assertion failure throws `QaError("QA_ASSERTION_FAILED", ...)` |
| `QaStepResult` | `stepId` (`UF1-01`..`UF6-01`) | `PASS \| FAIL \| SKIP` | `UF2-02` and `UF2-03` cannot record `PASS` on semantically invalid bot replies |
| `QaTraceEvent` | `(runId, stepId, timestampIso)` | immutable redacted log record | Records `errorCode: "QA_ASSERTION_FAILED"` with zero raw secrets |

### State Transition Guardrails
- **Semantic Failure Gate**: `UF2-02` and `UF2-03` MUST NOT swallow semantic mismatches; violations MUST throw `QaError("QA_ASSERTION_FAILED", ...)` so `report.overallStatus` becomes `"FAIL"` and `report.errors[]` captures the step.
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
  - `docs/specs/automated-qa-bot/dossiers/TECH-044`..`TECH-061` — prior Live QA harness contracts.
  - `dossiers/TECH-069-qa-live-uf2-semantic-assertions.md` — `QA_ASSERTION_FAILED` error code and semantic assertions for `UF2-02` and `UF2-03`.
- **Bounded Surfaces Modified**:
  - `scripts/qa-live/` error code union, `UF2` runner assertions, and offline `runner.test.ts` negative coverage (`TKT-001`).
- **Public-Seam Testing Decisions**:
  - Test external runner behavior via injected mock `TelegramQaClient` seam in `scripts/qa-live/tests/runner.test.ts`.
  - **Prior Art**: `scripts/qa-live/tests/runner.test.ts`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- Production Argopuro-only rejection continues containing `"hanya menyediakan ... Argopuro"` (case-insensitive).
- Hermes fallback error messages continue matching `sedang sibuk`, `gagal menghubungi`, or `terjadi kendala`.

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions (`Q4`) were settled during `/grilling` and locked in `ISS-001` and `TECH-069`.

### Out of Scope
- Modifying `hermes/**`, `bot/**`, `workers/**`, `scripts/lua/**`, or `workflows/**`.
- Running live production QA against `@rkbjemberchatbot` during offline unit test runs.
