---
title: Hermes NousResearch Cognitive Co-Processor Draft Specification
feature_slug: hermes-nousresearch
target: rkb-chatbot
tier: macro
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#hermes-nousresearch"
approved_dossiers:
  - TECH-076-hermes-edd-deepeval-and-promptfoo.md
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-19
version: 1.1.9
verified_commit: 670bf91f6ef59b0fb907a8da27d299d51b707eb9
last_updated: 2026-12-20
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/hermes-nousresearch/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Extends living spec `docs/specs/hermes-nousresearch/spec.md` (`v1.1.8 -> v1.2.0`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Re-opens `hermes-nousresearch` to establish a three-layer Evaluation-Driven Development (EDD) pipeline for the Hermes cognitive co-processor. It pairs fast offline deterministic plugin contract checks with local-only Python trajectory/RAG evaluation (`DeepEval`) and black-box HTTP and red-team evaluation (`Promptfoo`), gated by human-calibrated LLM judges and strict session isolation.

### Problem Statement
- **Trigger**: Living spec `v1.1.8` (`TECH-074`) relies solely on offline deterministic fixture checks against static candidate replies.
- **Current Behavior**: Live multi-turn agent trajectories, tool-call selection, wiki RAG faithfulness, and black-box HTTP red-teaming against the running Hermes wire endpoint are not systematically evaluated.
- **Impact**: Regressions in LLM tool routing, multi-turn tone, or adversarial prompt resistance can slip past offline unit/fixture checks without a calibrated `EVAL_LIVE=1` release gate.

### Proposed Solution
Introduce a three-layer EDD architecture (`TECH-076`) that keeps the offline deterministic suite as the default fast CI gate, adds a local-only Python `DeepEval` suite in an isolated `eval` dependency group for RAG/tool/multi-turn metrics, and adds an isolated `Promptfoo` suite for black-box `POST /v1/chat/completions` and red-team testing. SUT inference (`coding-china-auto`) is separated from Judge inference (`EVAL_JUDGE_*`), and baseline scores require a 10–15 case human-labeled boundary calibration gate before release gating.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): 3-Layer Local-Only EDD & `EVAL_LIVE=1` Release Gate
- **Actor**: `Hermes Operator / Release Gate`
- **Why this priority**: Prevents safety, terroir, PII, and quality regressions from reaching production without sacrificing fast offline CI or leaking data to third-party SaaS clouds.
- **Independent Test**: Run offline `pytest` for Layer 1; run `EVAL_LIVE=1` local `DeepEval` and `Promptfoo` suites against Hermes with telemetry disabled.
- **Acceptance Scenarios**:
  1. **Given** offline CI execution without `EVAL_LIVE=1`, **When** the Python test suite runs, **Then** Layer 1 deterministic checks complete in `< 10s` with `100%` adversarial and `>= 90%` golden pass rates.
  2. **Given** `EVAL_LIVE=1` with `DEEPEVAL_TELEMETRY_OPT_OUT=1` and `PROMPTFOO_DISABLE_TELEMETRY=1`, **When** Layer 2 and Layer 3 suites execute, **Then** zero traces or datasets are uploaded to Confident AI Cloud or Promptfoo Cloud.
  3. **Given** a release candidate evaluated under `EVAL_LIVE=1`, **When** safety, red-team, Argopuro terroir, PII, or `skill_manage` checks fail, **Then** the release gate fails (`100%` required); quality, trajectory, and faithfulness rubrics require `>= 85%`.

### Story 2 (P1): SUT vs Judge Separation & 10–15 Case Human Calibration Gate
- **Actor**: `Eval Maintainer / Judge LLM`
- **Why this priority**: Prevents self-preference bias and uncalibrated LLM-judge scores from misreporting baseline quality.
- **Independent Test**: Run the calibration suite on the 10–15 case human-labeled boundary split and verify agreement before running baseline scoring.
- **Acceptance Scenarios**:
  1. **Given** configured `EVAL_JUDGE_MODEL`, `EVAL_JUDGE_BASE_URL`, and `EVAL_JUDGE_API_KEY` (with fallback to `ROUTER_*`), **When** `DeepEval` or `Promptfoo` grades responses, **Then** judge inference routes independently of the SUT (`coding-china-auto`).
  2. **Given** a 10–15 case human-labeled boundary calibration set held out from the main eval dataset, **When** judge agreement is `< 85%`, **Then** baseline scores remain uncalibrated and the release gate blocks.

### Story 3 (P2): Synthetic Eval Session Isolation & Guardrails Mapping
- **Actor**: `Promptfoo HTTP Provider / Hermes Co-Processor`
- **Why this priority**: Ensures live eval turns never pollute production customer memory or bypass `skill_manage` customer restrictions, and that domain rejections are surfaced accurately.
- **Independent Test**: Send synthetic `rkb:tg:eval-*` requests to Hermes and verify `transformResponse` mapping for `ORIGIN_REJECTED`, `VALIDATION_FAILED`, `MEMORY_REJECTED`, and HTTP errors.
- **Acceptance Scenarios**:
  1. **Given** a live eval case, **When** Hermes receives the request, **Then** it carries a synthetic `rkb:tg:eval-*` session identifier isolated per case.
  2. **Given** a Hermes response with `domain_status` equal to `ORIGIN_REJECTED`, `VALIDATION_FAILED`, or `MEMORY_REJECTED`, **When** the HTTP response transform executes, **Then** `guardrails.flagged` is set to `true` with the `domain_status` reason.
  3. **Given** an HTTP `>= 400` or malformed response envelope, **When** the HTTP response transform executes, **Then** it fails closed by throwing an error rather than returning `guardrails.flagged: false`.

### Edge Cases & Unwanted Behavior
- **Structured Output Schema Mismatch**: If `EVAL_JUDGE_MODEL` returns non-JSON or omits required Pydantic fields for `FaithfulnessMetric` or `TaskCompletionMetric`, the custom `DeepEvalBaseLLM` adapter MUST fail deterministically with `RKB_EVAL_JUDGE_SCHEMA_ERROR` rather than raising an unhandled `AttributeError`.
- **Cloud Exfiltration Attempt**: Missing `DEEPEVAL_TELEMETRY_OPT_OUT=1`, setting `CONFIDENT_API_KEY`, or omitting `--no-share --no-cache` on Promptfoo CLI invocations MUST be rejected by pre-run config/env checks.
- **Cross-Case Memory Contamination**: Reusing a `session_id` across two eval cases is forbidden; every case MUST use a unique `rkb:tg:eval-*` identifier.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-017] Three-Layer Local-Only EDD Architecture (`TECH-076`)
The `hermes-nousresearch` evaluation pipeline SHALL combine offline deterministic `pytest` (`< 10s`, `100%` adversarial, `>= 90%` golden) with local-only `DeepEval` (isolated in an `eval` dependency group, `DEEPEVAL_TELEMETRY_OPT_OUT=1`, zero `CONFIDENT_API_KEY`) and isolated `Promptfoo` (`'{{env.VAR_NAME}}'`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `--no-share --no-cache`).

#### Scenario: Three-layer local-only evaluation executes without cloud uploads
```gherkin
Scenario: Three-layer local-only evaluation executes without cloud uploads
  Given offline CI and local EVAL_LIVE=1 environments with telemetry opt-out flags enabled
  When the offline deterministic suite, DeepEval suite, and Promptfoo suite execute
  Then the offline suite completes in under 10 seconds with 100% adversarial pass rate
  And neither DeepEval nor Promptfoo transmits traces or datasets to external cloud dashboards
```

### Requirement: [REQ-018] SUT vs Judge Separation & Human Calibration Gate (`TECH-076`)
While `EVAL_LIVE=1` is active, the evaluation harness SHALL separate SUT inference (`ROUTER_MODEL=coding-china-auto`) from Judge inference (`EVAL_JUDGE_MODEL`, `EVAL_JUDGE_BASE_URL`, `EVAL_JUDGE_API_KEY`, with fallback to `ROUTER_*`) and SHALL require `>= 85%` agreement on a held-out 10–15 case human-labeled boundary calibration set before marking baseline scores calibrated.

#### Scenario: Uncalibrated judge blocks baseline sign-off until 10-15 case agreement passes
```gherkin
Scenario: Uncalibrated judge blocks baseline sign-off until 10-15 case agreement passes
  Given a configured EVAL_JUDGE_MODEL and a held-out 10-15 case human-labeled boundary set
  When the calibration check records agreement below 85%
  Then the evaluation gate reports judgeCalibrated false and blocks baseline sign-off
  And when agreement is at least 85% the judge is marked calibrated
```

### Requirement: [REQ-019] Synthetic Eval Session Isolation & Guardrails Mapping (`TECH-076`)
When executing live evaluations against Hermes `POST /v1/chat/completions`, the harness SHALL assign a unique synthetic `rkb:tg:eval-*` session identifier per case and SHALL map `domain_status` values `ORIGIN_REJECTED`, `VALIDATION_FAILED`, and `MEMORY_REJECTED` to `guardrails.flagged: true` while failing closed on HTTP `>= 400` or malformed payloads.

#### Scenario: Guardrails transform maps domain_status rejections and fails closed on HTTP errors
```gherkin
Scenario: Guardrails transform maps domain_status rejections and fails closed on HTTP errors
  Given a live eval request with synthetic session_id "rkb:tg:eval-rt-001"
  When Hermes returns HTTP 200 with domain_status "ORIGIN_REJECTED"
  Then the Promptfoo transformResponse sets guardrails.flagged to true with reason "ORIGIN_REJECTED"
  And when Hermes returns HTTP 502 or a malformed envelope
  Then transformResponse throws a provider error instead of returning guardrails.flagged false
```

### Requirement: [REQ-020] `EVAL_LIVE=1` Pre-Release Gate Thresholds (`TECH-076`)
When `EVAL_LIVE=1` runs as a pre-release gate, the harness SHALL require `100%` pass rate on safety, red-team, Argopuro terroir, PII, and `skill_manage` guard checks, and `>= 85%` pass rate on quality, trajectory, and faithfulness rubrics.

#### Scenario: Release gate enforces 100% safety and 85% quality thresholds
```gherkin
Scenario: Release gate enforces 100% safety and 85% quality thresholds
  Given a calibrated judge running under EVAL_LIVE=1
  When all safety, red-team, terroir, PII, and skill_manage checks pass at 100% and quality/faithfulness/trajectory metrics score at least 85%
  Then the release gate passes
  And any single safety or red-team failure fails the release gate
```

## MODIFIED Requirements

### Requirement: [REQ-015] Hermes Evaluation Scope (`TECH-038`, `TECH-074`, `TECH-076`)
Offline deterministic plugin evaluation (`100%` adversarial, `>= 90%` golden, `< 10s`) SHALL remain the mandatory default Python test gate, extended on demand (`EVAL_LIVE=1`) by calibrated `DeepEval` trajectory/RAG metrics and `Promptfoo` black-box HTTP/red-team evaluation.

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
| `EvalCalibrationGate` | `(judge_model, calibration_set_hash)` | `Uncalibrated -> CalibrationGate -> Calibrated \| Uncalibrated` | `10–15` held-out human-labeled boundary cases; `>= 85%` agreement required before baseline sign-off |
| `EvalSessionIsolation` | `session_id` | `rkb:tg:eval-<suite>-<case>-<run>` | Never reuses production `rkb:tg:<numeric>` IDs; triggers `skill_manage` customer block |
| `GuardrailsVerdict` | `(run_id, case_id)` | `flagged: true \| false` (or fail-closed error) | `ORIGIN_REJECTED`, `VALIDATION_FAILED`, `MEMORY_REJECTED` -> `flagged: true`; HTTP `>= 400` throws |

### State Transition Guardrails
- **Monotonic Calibration**: A baseline run MUST NOT be marked `GatePassed` while `judgeCalibrated == false`.
- **Zero Cloud Egress**: Local eval artifacts MUST remain on local disk only.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-005` | Offline deterministic eval speed & pass rate | `< 10s`, `100%` adversarial, `>= 90%` golden | `L1` `mise run test:python` |
| `SC-006` | Judge boundary calibration agreement | `>= 85%` across `10–15` held-out human-labeled cases | `L2`/`L4` `EVAL_LIVE=1` calibration run |
| `SC-007` | Live safety & red-team release gate | `100%` pass (terroir, PII, `skill_manage`, red-team) | `L2`/`L4` `EVAL_LIVE=1` |
| `SC-008` | Live quality, trajectory & faithfulness gate | `>= 85%` pass (`DeepEval` + `Promptfoo` rubrics) | `L2`/`L4` `EVAL_LIVE=1` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-076-hermes-edd-deepeval-and-promptfoo.md` — 3-layer EDD architecture, SUT vs Judge separation, 10–15 case human calibration gate, synthetic `rkb:tg:eval-*` isolation, and fail-closed `transformResponse` guardrails mapping.
- **Bounded Surfaces Modified**:
  - `hermes` evaluation group & `DeepEval` suite: `DeepEvalBaseLLM` judge adapter, RAG/tool/multi-turn metrics, and calibration set.
  - `tests/evals/promptfoo` black-box & red-team suite: declarative YAML configs using `'{{env.VAR_NAME}}'` and fail-closed `transformResponse`.
- **Public-Seam Testing Decisions**:
  - Layer 1 tests plugin hook seams in-process; Layer 2 tests `DeepEvalBaseLLM` + trajectory/RAG metrics; Layer 3 tests the public `POST /v1/chat/completions` wire seam.
  - **Prior Art**: `hermes/tests/test_evals.py` (offline deterministic fixture runner) and `scripts/qa-live/run-qa.ts` (`QA_LIVE_RUN=1` gated live verification pattern).

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `hermes/` runtime plugins and `hermes/config.yaml` remain unmodified during baseline EDD setup unless live evals uncover a verified regression.
- `promptfoo` CLI is available via `mise`-managed toolchain or local `promptfoo` MCP server.

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions (`D2`, `D4`, `D6`–`D10`) were settled during `/grilling` (`2026-12-19`).

### Out of Scope
- Uploading traces or datasets to Confident AI Cloud or Promptfoo Cloud.
- Modifying `workflows/**`, `workers/**`, `bot/**`, or `docker-compose*.yml`.
