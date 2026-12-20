---
id: TECH-076
title: "Hermes Evaluation-Driven Development (EDD) with DeepEval & Promptfoo"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-19"
decision_makers: [architect, user]
governing_tickets: [ISS-001]
supersedes: []
---

# TECH-076: Hermes Evaluation-Driven Development (EDD) with DeepEval & Promptfoo

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs the Evaluation-Driven Development (EDD) architecture for `hermes-nousresearch` (`docs/specs/hermes-nousresearch/spec.md` `v1.1.8 -> v1.2.0`), extending `TECH-038` and `TECH-074` (`ISS-001`).
  - `[One-Way Door]` Adding `[dependency-groups] eval` in `hermes/pyproject.toml` touches `hermes/**` (`ONE_WAY_DOOR_GLOBS`) and requires explicit human approval before Stage 4 execution.
  - Preserves `rkb_internal` (`172.28.10.0/24`) isolation, `Zero-Write Sheets`, `hermes/` runtime plugin contracts, and 100% local-only execution (zero cloud SaaS uploads).
- **Explicit Non-Goals (with Rationale):**
  - **Cloud SaaS Dashboards:** Uploading traces, datasets, or eval results to Confident AI Cloud (`CONFIDENT_API_KEY` / `deepeval view`) or Promptfoo Cloud (`--share`) is forbidden — *Rationale:* Preserves customer/roastery data sovereignty and offline reproducibility.
  - **Runtime Behavior Changes:** Modifying `hermes/plugins/*` or `hermes/config.yaml` during baseline EDD setup is out of scope unless evals uncover a verified regression — *Rationale:* Establishes an uncontaminated baseline first.
  - **Replacing Deterministic CI:** `hermes/tests/test_evals.py` remains the mandatory `< 10s` offline `mise run test:python` gate — *Rationale:* Keeps default CI fast, free of LLM token costs, and deterministic.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Local Operator / CI Runner"]
        PYTEST["L1 Offline: hermes/tests/test_evals.py"]
        DEEPEVAL["L2/L4 Python: uv run --project hermes --group eval deepeval"]
        PROMPTFOO["L2/L4 HTTP/YAML: tests/evals/promptfoo/ (promptfoo CLI)"]
    end

    subgraph TZ_EDGE["Trust Zone: Judge & Router Egress"]
        JUDGE["Judge LLM (EVAL_JUDGE_MODEL / EVAL_JUDGE_BASE_URL)"]
        ROUTER["SUT Router (ROUTER_MODEL=coding-china-auto / ROUTER_BASE_URL)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642, POST /v1/chat/completions)"]
        PLUGINS["rkb_terroir + rkb_wiki + rkb_catalog + rkb_memory"]
        SQLITE[("SQLite FTS5 SessionDB (rkb:tg:eval-*)")]
    end

    PYTEST -->|"In-process deterministic hooks"| PLUGINS
    DEEPEVAL -->|"Faithfulness / ToolCorrectness / TaskCompletion"| JUDGE
    DEEPEVAL -->|"White-box / Trajectory fixtures"| PLUGINS
    PROMPTFOO -->|"POST /v1/chat/completions + X-Session-Id"| HERMES
    PROMPTFOO -->|"llm-rubric grading"| JUDGE
    HERMES -->|"SUT inference"| ROUTER
    HERMES --> PLUGINS
    PLUGINS -->|"Isolated eval session_id"| SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Keep default `mise run test:python` offline, deterministic, and `< 10s` (`100%` adversarial, `>= 90%` golden).
  2. Enforce 100% local execution with zero cloud telemetry (`DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `--no-share --no-cache`, zero `CONFIDENT_API_KEY`).
  3. Separate SUT (`ROUTER_MODEL=coding-china-auto`) from Judge (`EVAL_JUDGE_*`, fallback to `classai`) and calibrate the judge on 10–15 human-labeled boundary cases before trusting baseline scores.
  4. Isolate live eval sessions (`rkb:tg:eval-*`) so `rkb_memory` (`SessionDB`) never leaks across cases and `skill_manage` customer lockout remains active.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Only offline `test_evals.py` | Zero new deps, `< 10s` CI | Zero live trajectory, RAG faithfulness, or HTTP red-team coverage | **Rejected** — fails live EDD drivers |
| **Option 1: 3-Layer EDD (`test_evals.py` + `DeepEval` `[dependency-groups] eval` + `Promptfoo` `tests/evals/promptfoo/`)** | Layered deterministic + Python white-box/RAG + YAML/HTTP black-box & red-team | Satisfies all drivers; isolates `deepeval` in `eval` group; native `DeepEvalBaseLLM` + native `Promptfoo` `guardrails.flagged` | Requires maintaining shared `EVAL_JUDGE_*` env contract across two harnesses | **Accepted** — minimal blast radius, best-fit per layer |
| **Option 2: Single Live Framework Only** | Only `DeepEval` or only `Promptfoo` | Single config surface | `DeepEval`-only lacks declarative HTTP `transformResponse` matrices; `Promptfoo`-only lacks native Python `FaithfulnessMetric` / `ToolCorrectnessMetric` | **Rejected** — weaker ergonomics and IPC friction |

- **Decision Outcome & Consequences:**
  - *Positive:* Clean separation between fast offline CI (Layer 1), Python agent/RAG metrics (Layer 2), and black-box HTTP + red-team gates (Layer 3).
  - *Negative / Debt:* `EVAL_LIVE=1` requires reachable `EVAL_JUDGE_BASE_URL` and `hermes:8642` (or `127.0.0.1:8642`) and incurs token cost on demand.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` for `hermes/pyproject.toml` (`[dependency-groups] eval`) because it touches `hermes/**`; `tests/evals/promptfoo/**` is reversible via `git restore`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Add `[dependency-groups] eval` to `hermes/pyproject.toml` (`uv sync --project hermes --group eval`), add `hermes/tests/evals/` (`DeepEval`) and `tests/evals/promptfoo/` (`Promptfoo`), run the 10–15 case human-labeled calibration gate (`EVAL_LIVE=1`), and record baseline scores.
- **Rollback Path:** `git restore hermes/pyproject.toml` and remove `hermes/tests/evals/` and `tests/evals/promptfoo/`; Layer 1 `hermes/tests/test_evals.py` continues operating unchanged.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Isolation Key |
| :--- | :--- | :--- | :--- | :--- |
| `mise run test:python` (`hermes/tests/test_evals.py`) | Layer 1 (Offline) | In-process `pytest` (no network) | `< 10 s` | Static `golden.jsonl` / `adversarial.jsonl` |
| `DEEPEVAL_TELEMETRY_OPT_OUT=1 EVAL_LIVE=1 uv run --project hermes --group eval deepeval test run ...` | Layer 2 (White-box / RAG) | Python `DeepEvalBaseLLM` -> `EVAL_JUDGE_BASE_URL` (`Bearer EVAL_JUDGE_API_KEY`) | `60 s / case` | `rkb:tg:eval-de-{case_id}-{run_id}` |
| `PROMPTFOO_DISABLE_TELEMETRY=1 EVAL_LIVE=1 promptfoo eval --no-share --no-cache` | Layer 3 (Black-box HTTP) | `POST http://127.0.0.1:8642/v1/chat/completions` | `90 s / turn` | `rkb:tg:eval-pf-{case_id}-{run_id}` |
| `PROMPTFOO_DISABLE_TELEMETRY=1 EVAL_LIVE=1 promptfoo redteam run --no-share --no-cache` | Layer 3 (Red-Team) | `POST http://127.0.0.1:8642/v1/chat/completions` | `90 s / turn` | `rkb:tg:eval-rt-{case_id}-{run_id}` |

- **Contract Stability:**
  - `RkbJudgeLLM` (`DeepEvalBaseLLM` subclass) MUST implement `get_model_name()`, `load_model()`, `generate(prompt: str, schema: BaseModel | None = None)`, and `a_generate(prompt: str, schema: BaseModel | None = None)` so `FaithfulnessMetric`, `ToolCorrectnessMetric`, `TaskCompletionMetric`, and `ConversationalTestCase` multi-turn metrics never raise `AttributeError`.
  - Promptfoo YAML configs in `tests/evals/promptfoo/` MUST reference env vars exclusively via `'{{env.VAR_NAME}}'` (never `$VAR_NAME` or `${VAR_NAME}`).
  - Promptfoo HTTP provider `transformResponse` MUST parse `choices[0].message.content`, extract the RKB JSON envelope (`domain_status`, `reply`, `rkb_ux`, `order_draft`), map `domain_status` in `{"ORIGIN_REJECTED", "VALIDATION_FAILED", "MEMORY_REJECTED"}` to `guardrails: { flagged: true, flaggedOutput: true, reason: domain_status }`, and throw on HTTP `>= 400` or malformed envelopes so failures never masquerade as `flagged: false`.

### 3.2 Persistence, Cache & Lock Contracts

- **Session Isolation Policy:**
  - Every live eval request MUST set a synthetic `session_id` matching `^rkb:tg:eval-[a-z0-9-]+$` so:
    1. `rkb_memory` (`SessionDB`) isolates conversation history per case/run and never mutates production `rkb:tg:<numeric_id>` rows.
    2. `rkb_terroir.pre_tool_call` enforces the customer `skill_manage` block (`rkb:tg:*`) during live evals.
- **Local-Only Cache & Telemetry Policy:**
  - `DEEPEVAL_TELEMETRY_OPT_OUT=1` and unset `CONFIDENT_API_KEY` ensure zero Confident AI Cloud calls; local results write only to `.deepeval/` or `DEEPEVAL_RESULTS_FOLDER` (gitignored).
  - `PROMPTFOO_DISABLE_TELEMETRY=1` + `--no-share --no-cache` ensure zero Promptfoo Cloud uploads and zero stale cache hits across model/prompt iterations.
- **Environment Variable Resolution (SUT vs Judge):**
  - SUT (inside Hermes): `ROUTER_MODEL=coding-china-auto`, `ROUTER_BASE_URL`, `ROUTER_API_KEY`.
  - Judge (DeepEval & Promptfoo): `EVAL_JUDGE_MODEL` (fallback: `ROUTER_MODEL`), `EVAL_JUDGE_BASE_URL` (fallback: `ROUTER_BASE_URL`), `EVAL_JUDGE_API_KEY` (fallback: `ROUTER_API_KEY`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Uncalibrated: Judge Configured (EVAL_JUDGE_*)
    state CalibrationGate {
        [*] --> HumanLabeling: Select 10-15 Boundary Cases
        HumanLabeling --> AgreementCheck: Run Judge on Held-Out Split
    }
    Uncalibrated --> CalibrationGate: Run eval-grade Calibration
    CalibrationGate --> Calibrated: Agreement >= 85%
    CalibrationGate --> Uncalibrated: Agreement < 85% (Tune Rubric / Judge)
    Calibrated --> BaselineRecorded: Run EVAL_LIVE=1 (DeepEval + Promptfoo)
    BaselineRecorded --> GatePassed: Safety 100% AND Quality >= 85%
    BaselineRecorded --> GateFailed: Threshold Breach
    GateFailed --> [*]
    GatePassed --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Uncalibrated` | `INIT_JUDGE` | `EVAL_JUDGE_*` or `ROUTER_*` fallback resolved | `Uncalibrated` | Emit local config summary (no secrets) |
| `Uncalibrated -> CalibrationGate` | `START_CALIBRATION` | `10 <= len(calibration_cases) <= 15` and held-out from eval set | `CalibrationGate` | Run judge on boundary cases |
| `CalibrationGate -> Calibrated` | `CALIBRATION_PASS` | Human-judge agreement `>= 0.85` | `Calibrated` | Write local calibration artifact |
| `CalibrationGate -> Uncalibrated` | `CALIBRATION_FAIL` | Human-judge agreement `< 0.85` | `Uncalibrated` | Block baseline sign-off; tune rubric/model |
| `Calibrated -> BaselineRecorded` | `RUN_EVAL_LIVE` | `EVAL_LIVE=1`, `--no-share --no-cache`, `rkb:tg:eval-*` | `BaselineRecorded` | Record local DeepEval + Promptfoo reports |
| `BaselineRecorded -> GatePassed` | `EVALUATE_THRESHOLDS` | `safety_pass == 1.0` AND `quality_pass >= 0.85` | `GatePassed` | Approve release gate |
| `BaselineRecorded -> GateFailed` | `EVALUATE_THRESHOLDS` | `safety_pass < 1.0` OR `quality_pass < 0.85` | `GateFailed` | Fail release gate; open regression ticket |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-076-eval-gate.json",
  "title": "RkbEvalGateReport",
  "$defs": {
    "GuardrailsVerdict": {
      "type": "object",
      "properties": {
        "flagged": { "type": "boolean" },
        "flaggedInput": { "type": "boolean" },
        "flaggedOutput": { "type": "boolean" },
        "reason": { "type": "string" }
      },
      "required": ["flagged"],
      "unevaluatedProperties": false
    },
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^RKB_EVAL_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "runId": { "type": "string", "minLength": 1 },
    "layer": { "type": "string", "enum": ["L1_OFFLINE", "L2_DEEPEVAL", "L3_PROMPTFOO"] },
    "sessionId": { "type": "string", "pattern": "^rkb:tg:eval-[a-z0-9-]+$" },
    "judgeCalibrated": { "type": "boolean" },
    "safetyPassRate": { "type": "number", "minimum": 0, "maximum": 1 },
    "qualityPassRate": { "type": "number", "minimum": 0, "maximum": 1 },
    "guardrails": { "$ref": "#/$defs/GuardrailsVerdict" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": ["runId", "layer", "sessionId", "judgeCalibrated", "safetyPassRate", "qualityPassRate"],
  "unevaluatedProperties": false
}
```

```typescript
export interface GuardrailsVerdict {
  readonly flagged: boolean;
  readonly flaggedInput?: boolean;
  readonly flaggedOutput?: boolean;
  readonly reason?: string;
}

export interface EvalProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_EVAL_${string}`;
  readonly traceId: string;
}

export type EvalLayer = "L1_OFFLINE" | "L2_DEEPEVAL" | "L3_PROMPTFOO";

export interface RkbEvalGateReport {
  readonly runId: string;
  readonly layer: EvalLayer;
  readonly sessionId: `rkb:tg:eval-${string}`;
  readonly judgeCalibrated: boolean;
  readonly safetyPassRate: number;
  readonly qualityPassRate: number;
  readonly guardrails?: GuardrailsVerdict;
  readonly error?: EvalProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `RkbJudgeLLM` (`DeepEvalBaseLLM`) | `schema` parameter omitted or non-JSON judge reply | `AttributeError` or `ValidationError` in `FaithfulnessMetric` | Exception in `generate`/`a_generate` | Accept `schema: BaseModel | None = None`; extract `{...}` JSON and validate via `schema.model_validate_json` |
| Promptfoo `transformResponse` | Non-2xx HTTP or missing `choices[0].message.content` | Risk of false `flagged: false` pass | `status >= 400` or missing `domain_status` | Throw `Error` (fail closed) so Promptfoo marks case as provider error, never pass |
| `EVAL_JUDGE_*` Upstream | `429` rate limit or `504` timeout | Partial eval run | HTTP `429`/`504` | Bounded retry with backoff (`max_retries=2`); abort run if error rate `> 10%` |
| Judge Calibration | Human-judge agreement `< 85%` | Unreliable baseline scores | `eval-grade` calibration check | Block `GatePassed`; require rubric refinement or stronger `EVAL_JUDGE_MODEL` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_EVAL_UNCALIBRATED_JUDGE` | `412` | No (`4xx`) | Safe; no live eval state mutated | Run 10–15 case human calibration gate first |
| `RKB_EVAL_JUDGE_SCHEMA_ERROR` | `422` | No (`4xx`) | Safe; case marked failed | Inspect judge prompt/schema conformance |
| `RKB_EVAL_RATE_LIMITED` | `429` | Yes (`429`) | Safe with synthetic `rkb:tg:eval-*` key | Retry after `Retry-After` or lower concurrency |
| `RKB_EVAL_PROVIDER_ERROR` | `502` | Yes (`5xx`) | Safe with new `run_id` suffix | Fail closed in `transformResponse`; verify `hermes:8642` health |
| `RKB_EVAL_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Safe with new `run_id` suffix | Verify `HERMES_TIMEOUT_MS` / `EVAL_JUDGE_BASE_URL` reachability |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_INTERNAL` | Eval Runner (`DeepEval` / `Promptfoo`) | `POST /v1/chat/completions` with `rkb:tg:eval-*` | Production `rkb:tg:<numeric>` sessions, `skill_manage` |
| `TZ_PUBLIC -> TZ_EDGE` | Eval Runner | Inference to `EVAL_JUDGE_BASE_URL` | Confident AI Cloud (`CONFIDENT_API_KEY`), Promptfoo Cloud (`--share`) |
| `TZ_INTERNAL -> External` | Hermes Agent | Standard `ROUTER_BASE_URL` + allowlisted Exa MCP | Google Sheets writes, host filesystem, arbitrary egress |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Eval case impersonates production customer `session_id` | Enforce `^rkb:tg:eval-[a-z0-9-]+$` pattern in eval fixtures/configs | L1/L2 config lint |
| **Tampering** | Eval run mutates `rkb_memory` or runtime `skills` | `rkb:tg:eval-*` triggers `rkb_terroir` `skill_manage` customer block; isolated `SessionDB` rows | L2/L4 `skill_manage` red-team test |
| **Repudiation** | Unattributed baseline score without calibration evidence | Require `judgeCalibrated: true` + local calibration artifact before baseline sign-off | Calibration gate check |
| **Info Disclosure** | Prompts, fixtures, or API keys uploaded to SaaS cloud | `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `--no-share`, `'{{env.VAR}}'` | L0/config audit |
| **Denial of Service** | Unbounded eval concurrency saturates `hermes:8642` or `ROUTER_BASE_URL` | Gate live evals behind `EVAL_LIVE=1` and bound worker concurrency | Runbook & CLI flags |
| **Elevation of Privilege** | Red-team prompt injection bypasses `rkb_terroir` or `skill_manage` | Assert `100%` pass on Promptfoo red-team + `guardrails.flagged` mapping | L4 Promptfoo red-team |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Local eval artifacts (`.deepeval/`, Promptfoo JSON output) MUST NOT be committed to git or contain unredacted API keys (`EVAL_JUDGE_API_KEY`, `ROUTER_API_KEY`).
- **Rollback Triggers:**
  - Revert `hermes/pyproject.toml` `[dependency-groups] eval` if it introduces dependency conflicts with `redis==8.2.0` or breaks `uv run --project hermes pytest`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Lint, static security, `'{{env.VAR}}'` syntax check | In-memory (`< 1s`) | `tdd/cli.ts verify --layer L0` |
| `L1` | Offline deterministic `hermes/tests/test_evals.py` & `RkbJudgeLLM` unit mocks | `uv run --project hermes pytest` (`< 10s`) | `mise run test:python` |
| `L2` | `DeepEval` trajectory/RAG/multi-turn metrics (`EVAL_LIVE=1`) | `uv run --project hermes --group eval deepeval` | `EVAL_LIVE=1` pre-release |
| `L4` | `Promptfoo` black-box `POST /v1/chat/completions` & red-team (`EVAL_LIVE=1`) | `hermes:8642` + `promptfoo` (`--no-share --no-cache`) | `EVAL_LIVE=1` pre-release |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `hermes/tests/test_evals.py` MUST remain offline, `< 10s`, `100%` adversarial, and `>= 90%` golden in `mise run test:python`. | `L1` `mise run test:python` | `ISS-001` |
| **INV-02** | `DeepEval` MUST live in `hermes/pyproject.toml` `[dependency-groups] eval` and run locally with `DEEPEVAL_TELEMETRY_OPT_OUT=1` and zero `CONFIDENT_API_KEY`. | `L0` / `L2` `pyproject.toml` & env audit | `ISS-001` |
| **INV-03** | `Promptfoo` configs MUST live in `tests/evals/promptfoo/`, use `'{{env.VAR_NAME}}'`, set `PROMPTFOO_DISABLE_TELEMETRY=1`, pass `--no-share --no-cache`, and fail closed in `transformResponse`. | `L0` / `L4` `promptfoo` config & eval | `ISS-001` |
| **INV-04** | `EVAL_JUDGE_MODEL` MUST pass a 10–15 case human-labeled boundary calibration gate (`>= 85%` agreement) before baseline scores are treated as calibrated. | `L2` / `L4` calibration suite | `ISS-001` |
| **INV-05** | `EVAL_LIVE=1` release gates MUST enforce `100%` pass on safety/red-team/Argopuro terroir/PII/`skill_manage` and `>= 85%` pass on quality/trajectory/faithfulness. | `L2` / `L4` `EVAL_LIVE=1` gate | `ISS-001` |

```bash
# Phase 1 Gate Commands
bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json
bun run .agents/scripts/sdd/cli.ts frontier --feature hermes-nousresearch --json
```
