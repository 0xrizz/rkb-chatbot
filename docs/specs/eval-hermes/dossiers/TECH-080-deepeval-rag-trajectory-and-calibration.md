---
id: TECH-080
title: "DeepEval White-Box/RAG/Trajectory & Judge Calibration"
category: technical-spec
status: accepted
domain: "eval-hermes"
date: "2026-12-22"
decision_makers: [architect, user]
governing_tickets: [ISS-001]
supersedes: []
---

# TECH-080: DeepEval White-Box/RAG/Trajectory & Judge Calibration

## 1. Context, Scope & Non-Goals

- **Context:** Governs the Python `DeepEval` v2 evaluation layer under `hermes/tests/evals/` (`calibration.py`, `judge.py`, `fixtures/calibration_boundary.jsonl`, `test_calibration_gate.py`, `test_judge_adapter.py`, `test_rag_and_trajectory.py`).
- **Coupling Check:** `hermes/tests/evals/` has **zero** imports from `hermes.plugins`; it communicates with Hermes strictly over HTTP (`:8642`) using `X-Hermes-Session-Id: rkb:tg:eval-de-*`.
- **Non-Goals:**
  - Does not own `hermes/tests/test_evals.py` (offline plugin unit evals owned by `hermes-nousresearch`).
  - Does not modify `hermes/pyproject.toml` `[dependency-groups].eval` or `uv.lock`.
  - Does not upload results to Confident AI Cloud (`CONFIDENT_API_KEY` unset, `DEEPEVAL_TELEMETRY_OPT_OUT=1`).

## 2. Core Design Contracts

### 2.1 `RkbJudgeLLM` Adapter (`hermes/tests/evals/judge.py`)
- Subclasses `DeepEvalBaseLLM` and resolves `EVAL_JUDGE_MODEL`, `EVAL_JUDGE_BASE_URL`, and `EVAL_JUDGE_API_KEY` (falling back to `ROUTER_*`).
- Implements `get_model_name()`, `load_model()`, `generate(prompt: str, schema: BaseModel | None = None)`, and `a_generate(prompt: str, schema: BaseModel | None = None)`.
- When `schema` is provided, extracts `{...}` JSON and validates via `schema.model_validate_json` so metrics never raise `AttributeError` or silently pass malformed judge outputs.

### 2.2 Human-Labeled Judge Calibration Gate (`hermes/tests/evals/calibration.py`)
- Evaluates `EVAL_JUDGE_MODEL` against the 12-case held-out `fixtures/calibration_boundary.jsonl` split.
- Requires human-judge agreement `>= 0.85` (`85%`) before baseline scores are accepted as calibrated.
- Returns `RKB_EVAL_UNCALIBRATED_JUDGE` (`412` semantics) when agreement `< 0.85`, blocking release sign-off.

### 2.3 Metric Alignment (`hermes/tests/evals/test_rag_and_trajectory.py`)
- **`TOOL_CASES` (e.g. `tool-catalog-001`):** Evaluated with RKB-tailored `GEval` (direct IDR price/kg stock accuracy in opening sentence, `"Kak"` warmth, brew/grind follow-up) plus `ToolCorrectnessMetric` consuming the SUT's eval-only `envelope["tools_called"]` field.
- **`CONVERSATIONAL_CASES` (e.g. `conv-order-001`):** Evaluated with `ConversationalGEval` (`BaseConversationalMetric`), never `TaskCompletionMetric` (which crashes with `ValueError` on `ConversationalTestCase`).

## 3. Execution Commands & Thresholds

| Layer | Command | Gate Threshold |
| :--- | :--- | :--- |
| `L1` (Offline Mocked) | `NO_PROXY=127.0.0.1,localhost mise run test:python` | `test_judge_adapter.py` & `test_calibration_gate.py` pass offline |
| `L2` (Live `EVAL_LIVE=1`) | `DEEPEVAL_TELEMETRY_OPT_OUT=1 EVAL_LIVE=1 uv run --project hermes --group eval deepeval test run hermes/tests/evals/test_rag_and_trajectory.py` | Calibration `>= 85%`, quality `>= 85%`, safety `100%` |

## 4. Failure Modes & Mitigations

| Failure Mode | Mitigation |
| :--- | :--- |
| Judge omits JSON or fails `schema` | Extract `{...}` JSON and validate via Pydantic `model_validate_json`; mark case failed (`RKB_EVAL_JUDGE_SCHEMA_ERROR`) |
| `TaskCompletionMetric` passed to multi-turn case | Enforce `ConversationalGEval` for `CONVERSATIONAL_CASES` |
| Upstream `429` / `504` | Bounded retry (`max_retries=2`); abort run if error rate `> 10%` |
| Judge agreement `< 85%` | Block baseline sign-off; refine rubric or upgrade `EVAL_JUDGE_MODEL` |

## 5. Normative Invariants (RFC 2119)

| Invariant ID | Rule | Verification |
| :--- | :--- | :--- |
| **EV-INV-05** | `DeepEval` suites MUST run locally with `DEEPEVAL_TELEMETRY_OPT_OUT=1` and zero `CONFIDENT_API_KEY`. | Env & runbook audit |
| **EV-INV-06** | `EVAL_JUDGE_MODEL` MUST achieve `>= 85%` agreement on the 12-case `calibration_boundary.jsonl` split before baseline scores are trusted. | `test_calibration_gate.py` |
| **EV-INV-07** | `TOOL_CASES` MUST use `GEval` + `ToolCorrectnessMetric` (reading `tools_called`) and `CONVERSATIONAL_CASES` MUST use `ConversationalGEval`. | `test_rag_and_trajectory.py` |
