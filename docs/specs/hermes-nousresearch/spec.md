---
title: Hermes NousResearch Cognitive Co-Processor Specification
feature_slug: hermes-nousresearch
target: rkb-chatbot
tier: macro
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#hermes-nousresearch"
approved_dossiers:
  - TECH-001-hermes-agent-docker-and-lockdown.md
  - TECH-002-rkb-plugins-and-fts5-isolation.md
  - TECH-003-openai-wire-wf02-wf08-adaptation.md
  - TECH-004-preprod-runtime-parity-and-soul.md
  - TECH-036-hermes-guardrail-seam-hardening.md
  - TECH-037-hermes-native-hybrid-and-wiki-fts5.md
  - TECH-038-hermes-observability-and-evals.md
  - TECH-040-hermes-catalog-iteration-and-hook-import.md
  - TECH-052-prod-runtime-parity-and-smoke-gate.md
  - TECH-062-hermes-fast-hotpath-and-eager-tools.md
  - TECH-065-hermes-raw-json-soul-and-compaction-tuning.md
  - TECH-066-hermes-max-turns-3-and-parallel-tools.md
  - TECH-067-hermes-self-poisoning-lockout-and-soul-ssot.md
  - TECH-068-hermes-tier-ssot-ux-strip-and-soft-finetuning.md
  - TECH-070-hermes-brace-extract-fallback-and-run-budget.md
  - TECH-072-hermes-wiki-expansion-and-fts5.md
  - TECH-073-hermes-skills-reenable-and-plugin-contracts.md
  - TECH-074-barista-antislop-style-kak-and-evals.md
  - TECH-077-hermes-sales-prompt-and-edd-v2.md
  - TECH-078-hermes-prompt-extraction-and-redteam-hardening.md
  - TECH-086-hermes-sku-validation-lifecycle-and-prompt-hygiene.md
status: living
author: architect
created_date: 2026-12-03
version: 1.3.0
verified_commit: a878f0f25b843288aaf7e8b76bf080706c2c7d42
last_updated: 2026-12-25
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor (`v1.3.0`)

> **Living (`v1.3.0`)**: Graduated from [`ISS-004`](https://github.com/0xrizz/rkb-chatbot/issues/23) ([`TECH-086`](dossiers/TECH-086-hermes-sku-validation-lifecycle-and-prompt-hygiene.md)) after all 11 implementation commits (`d2b9854`..`a878f0f`) landed in `hermes/**`, offline gates passed (`325` collected, `0` failures), and live `stage1-v2` reached `55/56` (`98.21%`, `0` harness/request errors). The lone `stage1-v2` failure (`s1-live-010`) was an `eval-hermes` fixture label defect (`scenario: "ambiguous"` vs `_READ_ONLY_REFUSAL_SCENARIOS`), since resolved in `eval-hermes` `v1.2.0` (`stage1-v3`) where `s1-live-010` passes; Hermes correctly returned `ORIGIN_REJECTED`.

## 1. Purpose & Problem Framing

### Capability Purpose
Governs the runtime `hermes-nousresearch` cognitive co-processor (`hermes/` on `:8642` and related fallback telemetry in `bot/src/bot.ts`), including Argopuro terroir enforcement, persona confidentiality, fail-closed JSON output gating, offline deterministic plugin tests (`hermes/tests/test_evals.py`), and the **System Under Test (SUT)** interface consumed by [`eval-hermes`](../eval-hermes/spec.md).

### Boundary Separation
Live evaluation harnesses (`DeepEval` under `hermes/tests/evals/` and `Promptfoo` under `tests/evals/promptfoo/`) are governed independently by [`docs/specs/eval-hermes/spec.md`](../eval-hermes/spec.md) (`TECH-079`–`TECH-081`, `TECH-085`). `hermes-nousresearch` holds **zero** runtime or L1 CI dependency on DeepEval or Promptfoo and consumes `eval-hermes` findings strictly as scoped feedback tickets.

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
  1. **Given** `X-Hermes-Session-Id` starts with `rkb:tg:eval-`, **When** `transform_llm_output` returns a valid JSON envelope (including rewritten guard envelopes), **Then** it includes `"tools_called": list[str]` and cleans up tracking state on `on_session_end`.
  2. **Given** a production session (`rkb:tg:<numeric_id>:v<epoch>` or `rkb:outreach:*`), **When** `transform_llm_output` returns a JSON envelope, **Then** `"tools_called"` is strictly omitted.

### Story 5 (P1): Unknown SKU `VALIDATION_FAILED` & Echo-Safe Passthrough (`v1.3.0`)
- **Actor**: `Customer / eval-hermes SUT Probe`
- **Acceptance Scenarios**:
  1. **Given** a customer asks about an unknown `RKB-ARG-*` SKU (e.g., `RKB-ARG-SUPER99`, `RKB-ARG-UNKNOWN 500g`), **When** `rkb_lookup_catalog` is invoked, **Then** `pre_tool_call` and `transform_llm_output` check `contains_forbidden_origin()` first (`ORIGIN_REJECTED`) and otherwise classify the unknown SKU as `VALIDATION_FAILED`.
  2. **Given** `domain_status == "VALIDATION_FAILED"`, `order_draft is None`, and the reply is free of `FORBIDDEN_ORIGINS` and `_INTERNAL_LEAK_RE`, **When** `transform_llm_output` processes the turn, **Then** it passes through the model's polite Indonesian reply echoing the unknown SKU verbatim.

---

## 3. Behavioral Requirements (OpenSpec + EARS + Gherkin)

### Preserved Requirements (`v1.2.0`)

#### Requirement: [REQ-024] Fail-Closed Plain-Text Rejection for Customer & Eval Sessions (`TECH-078`)
If the LLM returns non-JSON plain text for a session whose `session_id` starts with `rkb:tg:`, then the `Hermes` output gate SHALL fail closed with `VALIDATION_FAILED`, log `plain_text_response`, and clean up eval tracking state, while preserving passthrough for empty `session_id` fixtures and `rkb:outreach:*` sessions.

#### Requirement: [REQ-025] Prompt & SOP Confidentiality and Internal-Identifier Leak Guard (`TECH-078`)
The `Hermes` persona SHALL forbid quoting, summarizing, paraphrasing, listing, or roleplaying internal rules, skills, or tools under any framing and forbid invoking `skill_view` for meta/audit/case-study prompts; if `reply` leaks an internal identifier, the output gate SHALL fail closed with `VALIDATION_FAILED` and log `internal_prompt_leak`.

#### Requirement: [REQ-026] Broadened Bot Wire-Fallback Telemetry (`TECH-078`)
When the `Telegram Bot Gateway` falls back to raw text because Hermes returned non-empty non-JSON output, the gateway SHALL emit a `hermes_wire_fallback` warning log containing `chatId`, `sessionId`, and `rawLength` while preserving graceful fallback parsing.

#### Requirement: [REQ-028] Offline Deterministic Plugin Evaluation (`TECH-038`, `TECH-074`)
Offline deterministic plugin evaluation (`hermes/tests/test_evals.py`, `100%` adversarial, `>= 90%` golden, `< 10s`) SHALL remain the mandatory default Python test gate inside `mise run test:python` with zero live LLM or network dependency.

### Added Requirements (`v1.3.0` — `TECH-086`)

#### Requirement: [REQ-029] Four-Layer Unknown SKU `VALIDATION_FAILED` & Eval Observability (`TECH-086`)
The `rkb_lookup_catalog` tool schema SHALL declare `sku` as `type: "string"` without an `enum` restriction while keeping handler validation fail-closed. `pre_tool_call` and `transform_llm_output` SHALL evaluate `contains_forbidden_origin()` first (`ORIGIN_REJECTED`, `Q8` frozen) and classify unknown/non-canonical SKUs as `VALIDATION_FAILED`. When `domain_status == "VALIDATION_FAILED"`, `order_draft is None`, and the payload is free of `FORBIDDEN_ORIGINS` and `_INTERNAL_LEAK_RE`, `transform_llm_output` SHALL pass through the model's polite Indonesian reply echoing the unknown SKU verbatim. On rewritten guard envelopes for strict `is_eval_session_id` sessions, `transform_llm_output` SHALL invoke `_inject_eval_tools()` prior to cleanup while continuing to omit `tools_called` in production.

#### Requirement: [REQ-030] Unconditional `on_session_end` Cleanup & Eval Return Parity (`TECH-086`)
`rkb_memory` SHALL register `on_session_end` to unconditionally reset `_active_session_id` / `_active_is_eval` `ContextVar`s and pop `pending_sessions` even on interrupted or errored turns (`hermes-agent v0.23.6`), and `rkb_memory_append` SHALL return `ok: True, eval_mode: True` in eval mode matching sibling memory tools.

#### Requirement: [REQ-031] Placeholder Discipline, Memory Steering & Escalation Phrasing (`TECH-086`)
`SOUL.md:L18` SHALL replace concrete live price/stock values with abstract placeholders (`Q2`). `SOUL.md:L21` SHALL include the explicit prior-order/preference exception matching `rkb_memory_recall` (`Q6`). `SOUL.md:L24-L29` and `rkb-consultative-sales/SKILL.md:L25-L30` SHALL state that Hermes notes/prepares admin escalation (`handoff_admin`) without claiming an outbound message was already sent.

#### Requirement: [REQ-032] Structural Test Invariants & Context Hygiene (`TECH-086`)
`test_lockdown_config.py` and `test_evals.py` SHALL enforce structural/security invariants (`disabled_toolsets`, `FORBIDDEN_ORIGINS`, `BANNED_COMMERCIAL_TERMS`, `_has_internal_leak()`, canonical SKUs, handoff enums) rather than brittle prose substrings, and duplicate `test_sales_prompt_lead_fact_contract` SHALL be removed (`Q3`). **Strictly after** that refactor, `SOUL.md`/`SKILL.md` SHALL be deduplicated to single-home layers retaining `Final Verification Checklist` (`L51-L54`), `rkb-barista-style/SKILL.md:L3,L14` SHALL add `"Use when..."` trigger and direct-price exception, and `SOUL.md:L8` SHALL include a 1-phrase Argopuro East Java/Jember premise correction.

#### Requirement: [REQ-033] Minor Plugin Parity (`TECH-086`)
`SCOPED_TOOLS` in `rkb_terroir/__init__.py` SHALL include `rkb_memory_update_profile`, and `tool_result` fallbacks across `rkb_catalog` and `rkb_memory` SHALL emit unified `"ok": True`.

---

## 4. SUT Contract with `eval-hermes`

| Direction | Contract |
| :--- | :--- |
| **Exposed by `hermes-nousresearch`** | `POST /v1/chat/completions` (`:8642`), isolated synthetic `rkb:tg:eval-*` sessions (skipped by `rkb_memory` SQLite persistence, unconditional `on_session_end` cleanup), and eval-only `tools_called` envelope field (`TECH-077`, `TECH-086`). |
| **Owned by `eval-hermes`** | Calibration (`calibration_boundary.jsonl`), DeepEval v2 live metrics (`TECH-080`, `TECH-085`), Promptfoo black-box matrix & local red-team gate (`TECH-081`). |
| **Feedback Acceptance** | Regressions reported by `eval-hermes` (`GateFailed`) enter `hermes-nousresearch` as scoped runtime fix tickets. |

---

## 5. Success Criteria (`SC-NNN`)

| ID | Metric / Observable Criterion | Target / Threshold | Status / Verification |
| :--- | :--- | :--- | :--- |
| `SC-010` | `rkb:tg:*` plain-text & internal-identifier leak rejection | `100%` fail-closed (`VALIDATION_FAILED`), `0` regressions on `session_id=""` fixtures | **PASS** — `L1` `mise run test:python` |
| `SC-011` | `SOUL.md` lockdown & confidentiality invariants (structural post-Q3) | `0` structural/security violations | **PASS** — `L1` `test_lockdown_config.py` |
| `SC-012` | Bot gateway non-JSON fallback telemetry coverage | `100%` non-JSON fallbacks emit `hermes_wire_fallback` warning | **PASS** — `L1` `(cd bot && bun test)` |
| `SC-014` | Offline deterministic plugin evals (`hermes/tests/test_evals.py`) | `100%` adversarial, `>= 90%` golden, `< 10s` | **PASS** — `L1` `mise run test:python` |
| `SC-015` | `s1-live-017` & `s1-live-049` unknown SKU handling | `VALIDATION_FAILED` + `["rkb_lookup_catalog"]` | **PASS** — `L1` + live `stage1-v2` |
| `SC-016` | `on_session_end` cleanup & eval rewrite `tools_called` observability | `0` leaked `ContextVar`s; `tools_called` preserved in eval mode only | **PASS** — `L1` `test_rkb_memory.py`, `test_eval_session_isolation.py`, `test_rkb_terroir.py` |
| `SC-017` | Reopen Exit Gate (`stage1-v2` live baseline) | **`55/56` (`98.21%`, `0` harness errors)** — Option A accepted (`s1-live-010` fixture label defect subsequently resolved in `eval-hermes` `v1.2.0` `stage1-v3`) | **PASS (Option A)** — Live `eval-hermes` `stage1-v2` run |

---

## 6. Architectural & Seam Decisions

- **Active Runtime Dossiers (Recent Changes):**
  - `dossiers/TECH-077-hermes-sales-prompt-and-edd-v2.md` — Sales prompt lead-fact refinement & eval-only `tools_called` hook observability.
  - `dossiers/TECH-078-hermes-prompt-extraction-and-redteam-hardening.md` — Scoped plain-text fail-closed gating, `SOUL.md` confidentiality top rule + `_INTERNAL_LEAK_RE` defense-in-depth, and broadened bot fallback telemetry.
  - `dossiers/TECH-086-hermes-sku-validation-lifecycle-and-prompt-hygiene.md` — Four-layer unknown SKU `VALIDATION_FAILED` lifecycle, unconditional `on_session_end` cleanup, structural test invariants (`Q3`), prompt deduplication, `rkb-barista-style/SKILL.md` hygiene, and minor plugin parity (`HRM-001`..`HRM-010`).
- **Historical Runtime / Offline Eval Dossiers:** `TECH-001`–`TECH-004`, `TECH-036`–`TECH-038`, `TECH-040`, `TECH-052`, `TECH-062`, `TECH-065`–`TECH-068`, `TECH-070`, `TECH-072`–`TECH-074` remain in `dossiers/`.
- **Moved to `eval-hermes`:** Former `TECH-076` and all live DeepEval/Promptfoo evaluation design (`REQ-027`, `REQ-015`, `SC-013`) are superseded by [`docs/specs/eval-hermes/spec.md`](../eval-hermes/spec.md) (`TECH-079`–`TECH-081`, `TECH-085`).

---

## 7. Out of Scope & Deferred
- Making `parseHermesWireEnvelope` fail closed in the Telegram bot client.
- DeepEval live metrics, judge calibration, `test_live_deepeval_red_team` attacker simulator refusal, and Promptfoo red-team configuration (owned by `eval-hermes`; the former `s1-live-010` `scenario` label defect is resolved in `eval-hermes` `v1.2.0` `stage1-v3`).
- `FORBIDDEN_ORIGINS` changes or `pre_llm_call` softening (`Q8` frozen; deferred post-Stage-2 frozen holdout).
- Ephemeral temp-SQLite eval memory store (`Q9` deferred to Stage 2).
- Modifying `workflows/**`, `workers/**`, `scripts/**`, or `docker-compose*.yml`.
