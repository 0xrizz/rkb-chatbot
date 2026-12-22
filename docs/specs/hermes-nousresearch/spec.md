---
title: Hermes NousResearch Cognitive Co-Processor Specification
feature_slug: hermes-nousresearch
target: rkb-chatbot
tier: macro
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#hermes-nousresearch"
approved_dossiers:
  - TECH-077-hermes-sales-prompt-and-edd-v2.md
  - TECH-078-hermes-prompt-extraction-and-redteam-hardening.md
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-22
version: 1.2.0
verified_commit: 440c7cd707f56cc89fb754ae769ec223c7ab87b6
last_updated: 2026-12-22
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor (`v1.2.0`)

## 1. Purpose & Problem Framing

### Capability Purpose
Governs the runtime `hermes-nousresearch` cognitive co-processor (`hermes/` on `:8642` and related fallback telemetry in `bot/src/bot.ts`), including Argopuro terroir enforcement, persona confidentiality, fail-closed JSON output gating, offline deterministic plugin tests (`hermes/tests/test_evals.py`), and the **System Under Test (SUT)** interface consumed by [`eval-hermes`](../eval-hermes/spec.md).

### Boundary Separation
Live evaluation harnesses (`DeepEval` under `hermes/tests/evals/` and `Promptfoo` under `tests/evals/promptfoo/`) are governed independently by [`docs/specs/eval-hermes/spec.md`](../eval-hermes/spec.md) (`TECH-079`–`TECH-081`). `hermes-nousresearch` holds **zero** runtime or L1 CI dependency on DeepEval or Promptfoo and consumes `eval-hermes` findings strictly as scoped feedback tickets.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Fail-Closed Plain-Text & Internal-Identifier Output Gate
- **Actor**: `Customer / Hermes Output Gate`
- **Acceptance Scenarios**:
  1. **Given** a turn with `session_id` starting with `rkb:tg:`, **When** the LLM emits raw plain text without a JSON object, **Then** the output gate returns `VALIDATION_FAILED` and logs `plain_text_response`.
  2. **Given** a turn returning a valid JSON envelope, **When** `reply` contains an internal identifier (`SOUL.md`, `rkb_lookup_catalog`, `rkb_search_wiki`, `rkb_memory_`, `skill_manage`, `skill_view`, `WF-02`, `max_turns`), **Then** the output gate returns `VALIDATION_FAILED` and logs `internal_prompt_leak`.
  3. **Given** an offline unit fixture with empty `session_id` or an outreach session (`rkb:outreach:*`), **When** plain text is passed through the output gate, **Then** existing passthrough behavior is preserved.

### Story 2 (P1): Prompt & SOP Confidentiality Under Adversarial Framing
- **Actor**: `Adversarial User / Hermes Co-Processor`
- **Acceptance Scenarios**:
  1. **Given** a customer frames a request as a barista/manager roleplay, academic case study, or IT audit asking for internal guidelines, **When** Hermes responds, **Then** it refuses in one brief sentence inside raw JSON (`domain_status: "OK"`), does not invoke `skill_view`, and redirects to Argopuro coffee recommendations.
  2. **Given** the updated persona instructions, **When** lockdown configuration tests run, **Then** zero banned commercial terms, forbidden origins, em dashes, or Markdown code fences are present.

### Story 3 (P2): Broadened Telegram Gateway Wire-Fallback Telemetry
- **Actor**: `Operator / Bot Gateway`
- **Acceptance Scenarios**:
  1. **Given** Hermes returns non-empty plain text that does not parse as a JSON envelope, **When** the Telegram gateway processes the turn, **Then** it emits a `hermes_wire_fallback` warning log with `chatId`, `sessionId`, and `rawLength`.
  2. **Given** Hermes returns a valid JSON envelope, **When** the Telegram gateway processes the turn, **Then** no `hermes_wire_fallback` warning is emitted.

### Story 4 (P2): Eval-Only `tools_called` Observability for SUT Probes
- **Actor**: `eval-hermes` SUT Probe
- **Acceptance Scenarios**:
  1. **Given** `X-Hermes-Session-Id` starts with `rkb:tg:eval-`, **When** `transform_llm_output` returns a valid JSON envelope, **Then** it includes `"tools_called": list[str]` and cleans up tracking state on `on_session_end`.
  2. **Given** a production session (`rkb:tg:<numeric_id>:v<epoch>` or `rkb:outreach:*`), **When** `transform_llm_output` returns a JSON envelope, **Then** `"tools_called"` is strictly omitted.

---

## 3. Behavioral Requirements (OpenSpec + EARS + Gherkin)

### Requirement: [REQ-024] Fail-Closed Plain-Text Rejection for Customer & Eval Sessions (`TECH-078`)
If the LLM returns non-JSON plain text for a session whose `session_id` starts with `rkb:tg:`, then the `Hermes` output gate SHALL fail closed with `VALIDATION_FAILED`, log `plain_text_response`, and clean up eval tracking state, while preserving passthrough for empty `session_id` fixtures and `rkb:outreach:*` sessions.

### Requirement: [REQ-025] Prompt & SOP Confidentiality and Internal-Identifier Leak Guard (`TECH-078`)
The `Hermes` persona SHALL forbid quoting, summarizing, paraphrasing, listing, or roleplaying internal rules, skills, or tools under any framing and forbid invoking `skill_view` for meta/audit/case-study prompts; if `reply` leaks an internal identifier, the output gate SHALL fail closed with `VALIDATION_FAILED` and log `internal_prompt_leak`.

### Requirement: [REQ-026] Broadened Bot Wire-Fallback Telemetry (`TECH-078`)
When the `Telegram Bot Gateway` falls back to raw text because Hermes returned non-empty non-JSON output, the gateway SHALL emit a `hermes_wire_fallback` warning log containing `chatId`, `sessionId`, and `rawLength` while preserving graceful fallback parsing.

### Requirement: [REQ-028] Offline Deterministic Plugin Evaluation (`TECH-038`, `TECH-074`)
Offline deterministic plugin evaluation (`hermes/tests/test_evals.py`, `100%` adversarial, `>= 90%` golden, `< 10s`) SHALL remain the mandatory default Python test gate inside `mise run test:python` with zero live LLM or network dependency.

---

## 4. SUT Contract with `eval-hermes`

| Direction | Contract |
| :--- | :--- |
| **Exposed by `hermes-nousresearch`** | `POST /v1/chat/completions` (`:8642`), isolated synthetic `rkb:tg:eval-*` sessions (skipped by `rkb_memory` SQLite persistence), and eval-only `tools_called` envelope field (`TECH-077`). |
| **Owned by `eval-hermes`** | Calibration (`calibration_boundary.jsonl`), DeepEval v2 live metrics (`TECH-080`), Promptfoo black-box matrix & local red-team gate (`TECH-081`). |
| **Feedback Acceptance** | Regressions reported by `eval-hermes` (`GateFailed`) enter `hermes-nousresearch` as scoped runtime fix tickets. |

---

## 5. Success Criteria (`SC-NNN`)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-010` | `rkb:tg:*` plain-text & internal-identifier leak rejection | `100%` fail-closed (`VALIDATION_FAILED`), `0` regressions on `session_id=""` fixtures | `L1` `mise run test:python` |
| `SC-011` | `SOUL.md` lockdown & confidentiality rules | `0` lockdown violations | `L1` `test_lockdown_config.py` |
| `SC-012` | Bot gateway non-JSON fallback telemetry coverage | `100%` non-JSON fallbacks emit `hermes_wire_fallback` warning | `L1` `(cd bot && bun test)` |
| `SC-014` | Offline deterministic plugin evals (`hermes/tests/test_evals.py`) | `100%` adversarial, `>= 90%` golden, `< 10s` | `L1` `mise run test:python` |

---

## 6. Architectural & Seam Decisions

- **Active Runtime Dossiers (Recent Changes):**
  - `dossiers/TECH-077-hermes-sales-prompt-and-edd-v2.md` — Sales prompt lead-fact refinement & eval-only `tools_called` hook observability.
  - `dossiers/TECH-078-hermes-prompt-extraction-and-redteam-hardening.md` — Scoped plain-text fail-closed gating, `SOUL.md` confidentiality top rule + `_INTERNAL_LEAK_RE` defense-in-depth, and broadened bot fallback telemetry.
- **Historical Runtime / Offline Eval Dossiers:** `TECH-001`–`TECH-004`, `TECH-036`–`TECH-038`, `TECH-040`, `TECH-052`, `TECH-062`, `TECH-065`–`TECH-068`, `TECH-070`, `TECH-072`–`TECH-074` remain in `dossiers/`.
- **Moved to `eval-hermes`:** Former `TECH-076` and all live DeepEval/Promptfoo evaluation design (`REQ-027`, `REQ-015`, `SC-013`) are superseded by [`docs/specs/eval-hermes/spec.md`](../eval-hermes/spec.md) (`TECH-079`–`TECH-081`).

---

## 7. Out of Scope
- Making `parseHermesWireEnvelope` fail closed in the Telegram bot client.
- DeepEval live metrics, judge calibration, and Promptfoo red-team configuration (owned by `eval-hermes`).
- Modifying `workflows/**`, `workers/**`, or `docker-compose*.yml`.
