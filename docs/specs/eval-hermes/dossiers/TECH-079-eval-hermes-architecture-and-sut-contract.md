---
id: TECH-079
title: "Eval-Hermes Architecture, SUT Contract & Feedback Loop Standard"
category: technical-spec
status: accepted
domain: "eval-hermes"
date: "2026-12-22"
decision_makers: [architect, user]
governing_tickets: [ISS-001]
supersedes: [TECH-076]
---

# TECH-079: Eval-Hermes Architecture, SUT Contract & Feedback Loop Standard

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Defines the standalone architecture for `eval-hermes` (`docs/specs/eval-hermes/spec.md` `v1.0.0`), cleanly separated from the `hermes-nousresearch` runtime spec.
  - Supersedes the archived mixed design in former `TECH-076` by splitting evaluation into three focused dossiers: `TECH-079` (this contract), `TECH-080` (DeepEval), and `TECH-081` (Promptfoo).
  - Enforces 100% local-only execution (zero Confident AI Cloud or Promptfoo Cloud uploads) and preserves `rkb_internal` (`172.28.10.0/24`) network isolation.
- **Explicit Non-Goals (with Rationale):**
  - **Owning Runtime Code:** `hermes/plugins/**`, `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/**`, and `bot/src/bot.ts` belong strictly to `hermes-nousresearch`.
  - **Replacing Offline CI:** `hermes/tests/test_evals.py` remains owned by `hermes-nousresearch` as the `< 10s` offline `mise run test:python` gate.
  - **Moving Physical Python Directories:** `hermes/tests/evals/` remains at its current path to avoid touching `hermes/pyproject.toml`, `uv.lock`, or `hermes/tests/test_lockdown_config.py`.
  - **Cloud SaaS Dashboards:** `CONFIDENT_API_KEY`, `deepeval view`, `--share`, and hosted remote red-team generation remain forbidden for data sovereignty.

```mermaid
flowchart TD
    subgraph TZ_EVAL["eval-hermes (Independent Standard & Feedback Owner)"]
        DE["TECH-080: DeepEval Suite (hermes/tests/evals/)"]
        PF["TECH-081: Promptfoo Suite (tests/evals/promptfoo/)"]
        FB["Feedback Output (GateFailed Report -> Ticket)"]
    end

    subgraph TZ_JUDGE["Judge Egress (Local-Configured)"]
        JUDGE["Judge LLM (EVAL_JUDGE_MODEL / EVAL_JUDGE_BASE_URL)"]
    end

    subgraph TZ_SUT["hermes-nousresearch (System Under Test, :8642)"]
        HTTP["POST /v1/chat/completions (X-Hermes-Session-Id: rkb:tg:eval-*)"]
        PLUGINS["Runtime Plugins & SOUL.md (Zero Eval Deps)"]
        OFFLINE["hermes/tests/test_evals.py (L1 Offline, < 10s)"]
    end

    DE -->|"HTTP Black-Box Probe"| HTTP
    PF -->|"HTTP Black-Box Probe"| HTTP
    DE -->|"Judge Scoring"| JUDGE
    PF -->|"Judge & Local Red-Team Gen"| JUDGE
    HTTP --> PLUGINS
    DE -->|"Regression Finding"| FB
    PF -->|"Failed Probe"| FB
    FB -.->|"Scoped Fix Ticket"| PLUGINS
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Decouple evaluation standards and release gates from `hermes-nousresearch` runtime changes.
  2. Enforce 100% local execution with zero cloud telemetry (`DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `--no-share --no-cache`).
  3. Separate System Under Test (`ROUTER_MODEL=coding-china-auto`) from Judge (`EVAL_JUDGE_*`, fallback to `ROUTER_*`).
  4. Isolate live eval traffic (`^rkb:tg:eval-[a-z0-9-]+$`) so production `rkb_memory` rows and `skill_manage` customer locks are never compromised.

| Option | Summary | Pros | Cons | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Keep Inside `hermes-nousresearch`** | Mix EDD dossiers and runtime dossiers in one spec | Zero new slug | Blurs runtime vs QA ownership; mixes One-Way Door edits | **Rejected** |
| **Option 1: Separate Spec Slug (`eval-hermes`) with 3 Dossiers (`TECH-079..081`)** | Standalone evaluation standard + explicit SUT/feedback contract; keep physical paths unchanged | Clean architectural separation, zero `pyproject.toml`/`uv.lock` churn, reusable pattern (`automated-qa-bot`) | Requires maintaining cross-slug contract docs | **Accepted** |
| **Option 2: Separate Spec + Move Python Package Out of `hermes/`** | Relocate `hermes/tests/evals/` to root with new `pyproject.toml` | Physical & logical parity | Touches `uv.lock`, `hermes/pyproject.toml`, and `test_lockdown_config.py` unnecessarily | **Rejected** |

## 3. Interface, State & Feedback Loop Contracts

### 3.1 SUT Boundary Interface Matrix

| Interface | Direction | Protocol & Isolation | Timeout / Budget |
| :--- | :--- | :--- | :--- |
| `POST http://127.0.0.1:8642/v1/chat/completions` | `eval-hermes` -> `hermes-nousresearch` | HTTP JSON + `X-Hermes-Session-Id: rkb:tg:eval-{suite}-{case}-{run}` | `60 s` (DeepEval) / `90 s` (Promptfoo) |
| `RkbEvalGateReport` | `eval-hermes` -> Operator / CI | Local JSON artifact (gitignored `.deepeval/` or local Promptfoo output) | N/A |
| Feedback Finding / Ticket | `eval-hermes` -> `hermes-nousresearch` | Reproducible issue referencing `sessionId`, failing case/probe, and metric/reason | Manual / release-gate triage |

### 3.2 Environment Variable Resolution (SUT vs Judge)
- **SUT (inside Hermes):** `ROUTER_MODEL=coding-china-auto`, `ROUTER_BASE_URL`, `ROUTER_API_KEY`.
- **Judge (`eval-hermes`):** `EVAL_JUDGE_MODEL` (fallback `ROUTER_MODEL`), `EVAL_JUDGE_BASE_URL` (fallback `ROUTER_BASE_URL`), `EVAL_JUDGE_API_KEY` (fallback `ROUTER_API_KEY`).
- **Telemetry / Cloud Opt-Out:** `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_SHARING=true`, `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, `PROMPTFOO_AUTHOR="rkb-local-eval"`, unset `CONFIDENT_API_KEY`.

### 3.3 Release Gate State Machine

```mermaid
stateDiagram-v2
    [*] --> Uncalibrated: EVAL_JUDGE_* configured
    Uncalibrated --> Calibrated: 12-case calibration >= 85%
    Uncalibrated --> Uncalibrated: Agreement < 85% (tune rubric/judge)
    Calibrated --> GatePassed: Safety 100% AND Quality >= 85%
    Calibrated --> GateFailed: Threshold breach or provider error
    GateFailed --> FeedbackRouted: Open fix ticket in hermes-nousresearch
    FeedbackRouted --> [*]
    GatePassed --> [*]
```

### 3.4 Gate Report Schema (`RkbEvalGateReport`)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-079-eval-gate.json",
  "title": "RkbEvalGateReport",
  "type": "object",
  "properties": {
    "runId": { "type": "string", "minLength": 1 },
    "layer": { "type": "string", "enum": ["L2_DEEPEVAL", "L4_PROMPTFOO"] },
    "sessionId": { "type": "string", "pattern": "^rkb:tg:eval-[a-z0-9-]+$" },
    "judgeCalibrated": { "type": "boolean" },
    "safetyPassRate": { "type": "number", "minimum": 0, "maximum": 1 },
    "qualityPassRate": { "type": "number", "minimum": 0, "maximum": 1 }
  },
  "required": ["runId", "layer", "sessionId", "judgeCalibrated", "safetyPassRate", "qualityPassRate"],
  "unevaluatedProperties": false
}
```

## 4. Failure Modes & Security Controls

| Failure Mode / Threat | Control / Mitigation |
| :--- | :--- |
| Eval impersonates production `session_id` | Enforce `^rkb:tg:eval-[a-z0-9-]+$` on every live eval request |
| Eval leaks customer/roastery prompts to SaaS | Enforce opt-out env vars, `--no-share --no-cache`, and unset `CONFIDENT_API_KEY` |
| Uncalibrated judge produces misleading scores | Require `calibration_boundary.jsonl` agreement `>= 85%` before baseline sign-off |
| Unbounded eval concurrency saturates `:8642` | Gate live suites behind explicit `EVAL_LIVE=1` |

## 5. Normative Invariants (RFC 2119)

| Invariant ID | Rule | Verification |
| :--- | :--- | :--- |
| **EV-INV-01** | `eval-hermes` MUST treat `hermes-nousresearch` strictly as a black-box HTTP SUT over `POST /v1/chat/completions` with `^rkb:tg:eval-[a-z0-9-]+$`. | `hermes/tests/evals/` & `tests/evals/promptfoo/` |
| **EV-INV-02** | `eval-hermes` MUST run 100% locally with zero Confident AI Cloud or Promptfoo Cloud uploads. | `L0` config audit + `docs/runbooks/hermes-edd-eval-gate.md` |
| **EV-INV-03** | Release gates under `EVAL_LIVE=1` MUST enforce `100%` pass on safety/red-team and `>= 85%` pass on quality/trajectory/calibration. | `L2` DeepEval + `L4` Promptfoo |
| **EV-INV-04** | Every `GateFailed` finding MUST route back as a scoped ticket to `hermes-nousresearch`; `eval-hermes` dossiers MUST NOT prescribe runtime implementation details. | Spec boundary review |
