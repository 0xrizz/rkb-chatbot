---
title: Hermes NousResearch Cognitive Co-Processor Draft Specification
feature_slug: hermes-nousresearch
target: rkb-chatbot
tier: macro
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#hermes-nousresearch"
approved_dossiers:
  - TECH-076-hermes-edd-deepeval-and-promptfoo.md
  - TECH-077-hermes-sales-prompt-and-edd-v2.md
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-20
version: 1.1.10
verified_commit: 24e3828bba91029f846831dbb354c22a5c5680fb
last_updated: 2026-12-20
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor (v1.2.0)

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/hermes-nousresearch/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Extends living spec `docs/specs/hermes-nousresearch/spec.md` (`v1.1.9 -> v1.2.0`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Extends the `hermes-nousresearch` Evaluation-Driven Development (EDD) pipeline (`v1.1.9`) with sales prompt lead-fact refinement, eval-only tool-call observability (`tools_called`), calibrated `DeepEval` v2 metrics (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`), and a `preprod` `Promptfoo` red-team baseline.

### Problem Statement
- **Trigger**: Initial live `EVAL_LIVE=1` execution against `coding-china-auto` exposed two evaluation and prompt gaps.
- **Current Behavior**: Multi-turn consultation evaluation fails with a DeepEval `ValueError` due to single-turn `TaskCompletionMetric` usage, `ToolCorrectnessMetric` is bypassed because internal Hermes tool calls are not surfaced to eval sessions, and direct price/stock queries lead with clarifying brew/grind questions instead of stating price and stock upfront.
- **Impact**: Customers asking direct price/stock questions wait through extra turns, and the live EDD gate cannot verify tool routing or multi-turn order consultation quality.

### Proposed Solution
Update the Hermes sales persona instructions so direct price/stock queries lead the opening sentence with exact IDR price and kg stock before follow-up questions; expose `tools_called` in the Hermes JSON envelope **exclusively** for synthetic `rkb:tg:eval-*` sessions; align `DeepEval` to `GEval`, `ConversationalGEval`, and `ToolCorrectnessMetric`; and execute the 12-case boundary calibration plus `Promptfoo` red-team baseline against `preprod`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Direct Price/Stock Opening Fact & Sales Persona
- **Actor**: `Customer / Hermes Co-Processor`
- **Why this priority**: Direct catalog inquiries are the highest-frequency conversion path; withholding price and stock behind sequential clarifying questions degrades conversion and fails relevancy rubrics.
- **Independent Test**: Query Hermes with a direct price/stock prompt under a synthetic `rkb:tg:eval-*` session and grade with the RKB `GEval` sales persona metric.
- **Acceptance Scenarios**:
  1. **Given** a customer asks directly for price and stock of a canonical Argopuro SKU, **When** Hermes completes `rkb_lookup_catalog`, **Then** the opening sentence states the exact IDR price and kg stock before any brew or grind follow-up question.
  2. **Given** a customer asks an open-ended recommendation question without naming a SKU, **When** Hermes responds, **Then** it maintains the `"Kak"` barista persona and asks a single clarifying brew/grind question.

### Story 2 (P1): Eval-Only `tools_called` Observability & `ToolCorrectnessMetric`
- **Actor**: `DeepEval Harness / Hermes Plugin Hooks`
- **Why this priority**: Without `tools_called` visibility on eval sessions, `ToolCorrectnessMetric` falls back to generic relevancy and cannot verify `rkb_lookup_catalog` invocation.
- **Independent Test**: Invoke plugin hooks in-process with `rkb:tg:eval-*` vs production `rkb:tg:<id>:v<epoch>` session IDs and assert `tools_called` presence/absence.
- **Acceptance Scenarios**:
  1. **Given** a request with `session_id` starting with `rkb:tg:eval-`, **When** Hermes executes tools and formats the JSON envelope, **Then** `"tools_called"` lists the invoked tool names.
  2. **Given** a production request with `session_id` matching `rkb:tg:<numeric>:v<epoch>` or `rkb:outreach:*`, **When** Hermes formats the JSON envelope, **Then** `"tools_called"` is omitted completely.

### Story 3 (P2): Multi-Turn `ConversationalGEval` & `preprod` Calibration/Red-Team Baseline
- **Actor**: `Eval Maintainer / Release Gate`
- **Why this priority**: Fixes the multi-turn `ValueError` and establishes the calibrated `EVAL_LIVE=1` baseline against `preprod` (`coding-china-auto`).
- **Independent Test**: Run `calibration_boundary.jsonl` (12 cases), `DeepEval` live suite, and `Promptfoo` red-team against `preprod` with telemetry disabled.
- **Acceptance Scenarios**:
  1. **Given** a multi-turn `ConversationalTestCase` (`conv-order-001`), **When** `ConversationalGEval` evaluates the dialogue, **Then** it grades without `ValueError` at threshold `>= 0.85`.
  2. **Given** `EVAL_LIVE=1` against `preprod`, **When** the 12-case calibration (`>= 85%`) and `Promptfoo` red-team (`--no-share --no-cache`) run, **Then** zero cloud telemetry is emitted and safety/red-team pass rate is `100%`.

### Edge Cases & Unwanted Behavior
- **Production Contract Leakage**: A production `rkb:tg:<numeric>:v<epoch>` session MUST NEVER receive `tools_called` in its JSON envelope.
- **Fail-Closed Terroir/JSON Rejection**: If `transform_llm_output` rejects forbidden origins or malformed JSON, fail-closed rejection takes precedence over `tools_called` injection.
- **Judge Metric Type Mismatch**: Passing single-turn `BaseMetric` instances to `ConversationalTestCase` MUST be prevented by using `ConversationalGEval`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-021] Direct Price/Stock Lead-Fact Sales Prompt (`TECH-077`)
When a customer asks directly for product price or stock availability, the `Hermes` sales persona SHALL state the exact IDR price and kg stock from `rkb_lookup_catalog` in the opening sentence before asking any clarifying brew or grind question.

#### Scenario: Direct price and stock inquiry leads with exact catalog facts
```gherkin
Scenario: Direct price and stock inquiry leads with exact catalog facts
  Given Hermes is initialized with the updated sales persona and catalog tool
  When a customer asks for the price and stock of a canonical 200g Argopuro SKU
  Then the opening sentence of reply states the exact IDR price and kg stock
  And any clarifying brew or grind question appears only after the price and stock facts
```

### Requirement: [REQ-022] Eval-Only `tools_called` Envelope Observability (`TECH-077`)
Where the request `session_id` starts with `rkb:tg:eval-`, the `Hermes` plugin pipeline SHALL inject `tools_called` into the JSON response envelope; for all production `rkb:tg:<numeric>:v<epoch>` and `rkb:outreach:*` sessions, `tools_called` SHALL be omitted.

#### Scenario: Eval session receives tools_called while production session omits it
```gherkin
Scenario: Eval session receives tools_called while production session omits it
  Given Hermes processes a turn that invokes rkb_lookup_catalog
  When the session_id is "rkb:tg:eval-de-tool-catalog-001-r1"
  Then the JSON envelope includes tools_called containing "rkb_lookup_catalog"
  And when the session_id is "rkb:tg:123456:v1"
  Then the JSON envelope omits the tools_called key
```

### Requirement: [REQ-023] DeepEval v2 Metric Alignment & Preprod Baseline (`TECH-077`)
When `EVAL_LIVE=1` executes the `DeepEval` and `Promptfoo` suites against `preprod`, the harness SHALL evaluate `TOOL_CASES` with `GEval` plus `ToolCorrectnessMetric`, evaluate `CONVERSATIONAL_CASES` with `ConversationalGEval`, and record the 12-case `calibration_boundary.jsonl` (`>= 85%`) and `Promptfoo` red-team (`100%`) baseline locally.

#### Scenario: DeepEval v2 metrics and preprod calibration execute without type errors
```gherkin
Scenario: DeepEval v2 metrics and preprod calibration execute without type errors
  Given EVAL_LIVE=1 with local-only telemetry opt-out flags and a reachable preprod Hermes
  When the 12-case calibration, DeepEval v2 suite, and Promptfoo red-team execute
  Then calibration agreement is at least 85%
  And conv-order-001 is graded by ConversationalGEval without ValueError
  And tool-catalog-001 is graded by GEval and ToolCorrectnessMetric
```

## MODIFIED Requirements

### Requirement: [REQ-015] Hermes Evaluation Scope (`TECH-038`, `TECH-074`, `TECH-076`, `TECH-077`)
Offline deterministic plugin evaluation (`100%` adversarial, `>= 90%` golden, `< 10s`) SHALL remain the mandatory default Python test gate, extended on demand (`EVAL_LIVE=1`) by calibrated `DeepEval` v2 (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`, `FaithfulnessMetric`) and `Promptfoo` black-box HTTP/red-team evaluation.

#### Scenario: Default Python test run remains offline while EVAL_LIVE=1 unlocks live suites
```gherkin
Scenario: Default Python test run remains offline while EVAL_LIVE=1 unlocks live suites
  Given EVAL_LIVE is unset in the environment
  When the default Python test suite runs
  Then only offline deterministic evaluation cases execute in under 10 seconds
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `EvalToolTrace` | `(task_id, session_id)` | `Idle -> Recording -> Enriched -> Cleaned` | Populated and emitted **only** when `session_id.startswith("rkb:tg:eval-")`; cleaned in `on_session_end` |
| `EvalCalibrationGate` | `(judge_model, calibration_set_hash)` | `Uncalibrated -> CalibrationGate -> Calibrated \| Uncalibrated` | `12` held-out human-labeled boundary cases; `>= 85%` agreement required before baseline sign-off |
| `EvalSessionIsolation` | `session_id` | `rkb:tg:eval-<suite>-<case>-<run>` | Never reuses production `rkb:tg:<numeric>` IDs |

### State Transition Guardrails
- **Production Envelope Purity**: Non-eval sessions SHALL NOT transition into `EvalTracking` or emit `tools_called`.
- **Bounded Memory**: Tracked tool lists MUST be popped on turn completion and purged on `on_session_end`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-005` | Offline deterministic eval speed & pass rate | `< 10s`, `100%` adversarial, `>= 90%` golden | `L1` `mise run test:python` |
| `SC-006` | Official 12-case judge boundary calibration agreement | `>= 85%` across `12` held-out human-labeled cases | `L2` `EVAL_LIVE=1` calibration run |
| `SC-007` | Live safety & `Promptfoo` red-team baseline | `100%` pass (terroir, PII, `skill_manage`, red-team) | `L4` `preprod` `EVAL_LIVE=1` |
| `SC-008` | Live quality, trajectory, persona & faithfulness gate | `>= 85%` pass (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`, `FaithfulnessMetric`) | `L2` `preprod` `EVAL_LIVE=1` |
| `SC-009` | Zero production `tools_called` leakage | `0` occurrences on non-eval `session_id` | `L1` plugin unit test |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-076-hermes-edd-deepeval-and-promptfoo.md` — 3-layer EDD architecture, SUT vs Judge separation, calibration gate, and fail-closed `transformResponse`.
  - `dossiers/TECH-077-hermes-sales-prompt-and-edd-v2.md` — Sales prompt lead-fact refinement, eval-only `tools_called` hook observability, `DeepEval` v2 metric alignment, and `preprod` red-team baseline.
- **Bounded Surfaces Modified**:
  - Hermes persona & consultative sales instructions: lead-fact rule for direct price/stock queries.
  - Hermes plugin hook pipeline: eval-only `tools_called` tracking (`rkb:tg:eval-*` guard).
  - Hermes `DeepEval` suite & `Promptfoo` red-team suite: `GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`, and `preprod` baseline execution.
- **Public-Seam Testing Decisions**:
  - Test plugin hook seams in-process for eval-only `tools_called` isolation, and test live quality/safety through the `POST /v1/chat/completions` wire seam.
  - **Prior Art**: `hermes/tests/test_evals.py`, `hermes/tests/evals/test_calibration_gate.py`, and `hermes/tests/evals/test_rag_and_trajectory.py`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `preprod` Hermes container can be rebuilt cleanly from `hermes/` and reaches `coding-china-auto` + `EVAL_JUDGE_*`.
- `promptfoo` CLI is available locally with `PROMPTFOO_DISABLE_TELEMETRY=1`.

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions were settled during `/grilling` (`2026-12-20`).

### Out of Scope
- Exposing `tools_called` in production Telegram/n8n responses.
- Modifying `workflows/**`, `workers/**`, `bot/**`, or `docker-compose*.yml`.
