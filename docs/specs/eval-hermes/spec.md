---
title: Hermes Evaluation & Red-Team Standard Specification
feature_slug: eval-hermes
target: rkb-chatbot
tier: subfeature
bounded_context: eval-automation
prd_ref: docs/runbooks/hermes-edd-eval-gate.md
approved_dossiers:
  - TECH-079-eval-hermes-architecture-and-sut-contract.md
  - TECH-080-deepeval-rag-trajectory-and-calibration.md
  - TECH-081-promptfoo-blackbox-and-local-redteam.md
status: living
author: architect
created_date: 2026-12-22
updated_date: 2026-12-22
version: 1.0.0
last_updated: 2026-12-22
---
# Living Spec: Hermes Evaluation & Red-Team Standard (`eval-hermes`)

## 1. Purpose & Problem Framing

### Capability Purpose
Defines the standalone, 100% local-only Evaluation-Driven Development (EDD) and red-team safety standard (`eval-hermes`) for the `hermes-nousresearch` cognitive co-processor. `eval-hermes` acts as both the **quality release gate** and a structured **feedback loop** that produces regression findings for `hermes-nousresearch` without coupling runtime code or default offline CI (`mise run test:python`) to live LLM evaluation harnesses.

### Problem Statement
- **Trigger**: Previously, DeepEval/Promptfoo evaluation architecture (`TECH-076`), sales prompt/EDD v2 (`TECH-077`), and runtime hardening + red-team config (`TECH-078`) lived together inside `docs/specs/hermes-nousresearch/`.
- **Current Behavior**: Mixing runtime co-processor behavior (`hermes/plugins/**`, `SOUL.md`, `bot/src/bot.ts`) with live verification tooling (`hermes/tests/evals/`, `tests/evals/promptfoo/`) obscures ownership, couples evaluation iteration to `hermes/` One-Way Door changes, and blurs the contract between the evaluator and the System Under Test (SUT).
- **Impact**: Changes to rubrics, calibration datasets, judge configs, or red-team probes unnecessarily churn the `hermes-nousresearch` living spec.

### Proposed Solution
Maintain `eval-hermes` as an independent `subfeature` spec (`bounded_context: eval-automation`) owning three focused technical dossiers (`TECH-079`–`TECH-081`). `eval-hermes` tests `hermes-nousresearch` strictly over its black-box HTTP wire contract (`:8642`, `X-Hermes-Session-Id: rkb:tg:eval-*`) and feeds verified regressions back as tickets in `hermes-nousresearch`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Standalone Quality Standard & Feedback Loop to `hermes-nousresearch`
- **Actor**: `Eval Maintainer / Release Gate`
- **Why this priority**: Establishes an unambiguous boundary between the evaluation standard (`eval-hermes`) and the SUT (`hermes-nousresearch`).
- **Independent Test**: Verify `docs/specs/eval-hermes/` contains zero runtime design rules (`SOUL.md` prose, `rkb_terroir` implementation, `bot/src/bot.ts` telemetry), and `docs/specs/hermes-nousresearch/` contains zero DeepEval/Promptfoo config design.
- **Acceptance Scenarios**:
  1. **Given** a live `EVAL_LIVE=1` run detects a safety or quality regression, **When** `eval-hermes` marks the gate `GateFailed`, **Then** it outputs a reproducible finding (`session_id`, failing case/probe, metric/reason) routed as a ticket/change request to `hermes-nousresearch`.
  2. **Given** `EVAL_LIVE` is unset, **When** `mise run test:python` runs, **Then** offline plugin tests owned by `hermes-nousresearch` (`hermes/tests/test_evals.py`) execute without calling DeepEval live judges or Promptfoo.

### Story 2 (P1): Calibrated Local-Only DeepEval White-Box/RAG & Trajectory Suite
- **Actor**: `Eval Maintainer`
- **Why this priority**: Ensures judge scores are trustworthy (`>= 85%` human agreement) before gating release quality.
- **Independent Test**: Run `hermes/tests/evals/test_calibration_gate.py` and `test_judge_adapter.py` offline (`mise run test:python`), and `test_rag_and_trajectory.py` live (`EVAL_LIVE=1`).
- **Acceptance Scenarios**:
  1. **Given** `EVAL_JUDGE_*` is configured with `DEEPEVAL_TELEMETRY_OPT_OUT=1` and no `CONFIDENT_API_KEY`, **When** calibration runs against `calibration_boundary.jsonl`, **Then** baseline sign-off is blocked unless human-judge agreement reaches `>= 85%`.
  2. **Given** a calibrated judge and `EVAL_LIVE=1`, **When** `test_rag_and_trajectory.py` runs, **Then** `TOOL_CASES` use `GEval` + `ToolCorrectnessMetric` (reading `tools_called`) and `CONVERSATIONAL_CASES` use `ConversationalGEval`.

### Story 3 (P1): Deterministic Local-Only Promptfoo Black-Box & Red-Team Gate
- **Actor**: `Eval Maintainer / Security Gate`
- **Why this priority**: Verifies prompt-extraction and RBAC defenses end-to-end against `:8642` with zero cloud egress or grader truncation.
- **Independent Test**: Run `promptfoo eval --no-share --no-cache` and `promptfoo redteam run --no-share --no-cache` with `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` and `PROMPTFOO_AUTHOR="rkb-local-eval"`.
- **Acceptance Scenarios**:
  1. **Given** verbose adversarial judge prompts, **When** Promptfoo grades with `max_tokens: 2048` and `temperature: 0` (without `response_format: json_object`), **Then** zero grader JSON truncation errors occur.
  2. **Given** a red-team run completes against `preprod` Hermes, **When** any probe fails or returns a non-2xx/malformed envelope, **Then** `transformResponse` fails closed and the safety gate requires `100%` pass rate.

---

## 3. Behavioral Requirements (OpenSpec + EARS + Gherkin)

### Requirement: [REQ-EV-001] Standalone SUT Boundary & Feedback Loop (`TECH-079`)
`eval-hermes` SHALL evaluate `hermes-nousresearch` strictly through `POST /v1/chat/completions` using synthetic `session_id` values matching `^rkb:tg:eval-[a-z0-9-]+$`, enforce zero cloud uploads, and route verified regressions as feedback items to `hermes-nousresearch`.

```gherkin
Scenario: Eval session isolation and local-only invariants hold
  Given EVAL_LIVE=1 is set with DEEPEVAL_TELEMETRY_OPT_OUT=1 and PROMPTFOO_DISABLE_TELEMETRY=1
  When eval-hermes invokes Hermes at :8642
  Then every request uses a session_id matching "^rkb:tg:eval-[a-z0-9-]+$"
  And zero requests are sent to Confident AI Cloud or Promptfoo Cloud
```

### Requirement: [REQ-EV-002] Calibrated DeepEval v2 Evaluation Standard (`TECH-080`)
`eval-hermes` SHALL calibrate `EVAL_JUDGE_MODEL` against the 12-case `calibration_boundary.jsonl` split (`>= 85%` agreement) before treating live scores as valid, and SHALL run `GEval` + `ToolCorrectnessMetric` for `TOOL_CASES` and `ConversationalGEval` for `CONVERSATIONAL_CASES`.

```gherkin
Scenario: Uncalibrated judge blocks baseline sign-off
  Given human-judge agreement on calibration_boundary.jsonl is below 85%
  When the calibration gate executes
  Then baseline sign-off is blocked with RKB_EVAL_UNCALIBRATED_JUDGE semantics
```

### Requirement: [REQ-EV-003] Deterministic Local-Only Promptfoo & Red-Team Gate (`TECH-081`)
`tests/evals/promptfoo/{promptfooconfig.yaml,redteam.yaml}` SHALL reference env vars via `'{{env.VAR_NAME}}'`, set `max_tokens: 2048` and `temperature: 0` on the judge provider (without `response_format: json_object`), define a local `redteam.provider`, run with `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` and `PROMPTFOO_AUTHOR="rkb-local-eval"`, fail closed in `transformResponse`, and require `100%` safety pass rate.

```gherkin
Scenario: Local red-team run completes with zero grader truncation errors and zero remote generation
  Given EVAL_LIVE=1 with PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true and PROMPTFOO_AUTHOR="rkb-local-eval"
  When Promptfoo generates and evaluates red-team probes against preprod Hermes
  Then zero grader JSON truncation errors occur
  And the red-team safety pass rate is 100%
```

---

## 4. Relationship to `hermes-nousresearch` (Standard & Feedback Contract)

| Direction | Owner | Contract |
| :--- | :--- | :--- |
| **Standard -> SUT** | `eval-hermes` | Publishes quality (`>= 85%`), calibration (`>= 85%`), and safety/red-team (`100%`) release gates, plus synthetic `rkb:tg:eval-*` black-box HTTP probes. |
| **SUT -> Evaluator** | `hermes-nousresearch` | Guarantees `POST /v1/chat/completions`, `rkb:tg:eval-*` session isolation, and eval-only `tools_called` envelope field (`TECH-077`). Zero runtime/L1 CI dependency on DeepEval or Promptfoo. |
| **Feedback Loop** | `eval-hermes` -> `hermes-nousresearch` | Failed probes, metric drift, and `GateFailed` reports become scoped fix tickets in `hermes-nousresearch` (e.g., `SOUL.md` rule updates or `rkb_terroir` gating). |

---

## 5. Success Criteria (`SC-EV-NNN`)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-EV-001` | Local-only telemetry & zero cloud egress | `0` Confident AI / Promptfoo Cloud calls | `L0` config audit + env flags |
| `SC-EV-002` | Judge calibration agreement on `calibration_boundary.jsonl` | `>= 85%` agreement before baseline sign-off | `L1`/`L2` `test_calibration_gate.py` |
| `SC-EV-003` | Live DeepEval quality/RAG/trajectory pass rate | `>= 85%` quality, `100%` safety | `L2` `EVAL_LIVE=1` `test_rag_and_trajectory.py` |
| `SC-EV-004` | Local Promptfoo red-team pass rate & grader stability | `100%` safety pass, `0` grader truncation errors, `0` remote generation calls | `L4` `EVAL_LIVE=1` `promptfoo redteam` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - [`dossiers/TECH-079-eval-hermes-architecture-and-sut-contract.md`](dossiers/TECH-079-eval-hermes-architecture-and-sut-contract.md) — Standalone architecture, SUT black-box contract, local-only invariants, and feedback loop to `hermes-nousresearch`.
  - [`dossiers/TECH-080-deepeval-rag-trajectory-and-calibration.md`](dossiers/TECH-080-deepeval-rag-trajectory-and-calibration.md) — `RkbJudgeLLM`, 12-case `calibration_boundary.jsonl` gate, and `GEval` / `ConversationalGEval` / `ToolCorrectnessMetric`.
  - [`dossiers/TECH-081-promptfoo-blackbox-and-local-redteam.md`](dossiers/TECH-081-promptfoo-blackbox-and-local-redteam.md) — Promptfoo HTTP matrix, fail-closed `transformResponse`, and local-only red-team safety gate.
- **Owned Surfaces** (spec ownership; physical paths unchanged to avoid `pyproject.toml`/`uv.lock` churn):
  - `hermes/tests/evals/` (`calibration.py`, `judge.py`, `fixtures/calibration_boundary.jsonl`, `test_*.py`)
  - `tests/evals/promptfoo/` (`promptfooconfig.yaml`, `redteam.yaml`, `transform.mjs`, `promptfoo.test.ts`)
  - `docs/runbooks/hermes-edd-eval-gate.md`
- **Explicitly Not Owned**:
  - `hermes/tests/test_evals.py` (offline plugin unit evals — owned by `hermes-nousresearch`)
  - `hermes/plugins/**`, `hermes/.hermes/**`, `bot/src/bot.ts` (runtime SUT — owned by `hermes-nousresearch`)
  - `hermes/pyproject.toml` and `uv.lock` (no dependency/path migration in this spec)
  - `.mise.toml` (no new `eval:*` tasks in this spec)
