---
id: TECH-077
title: "Hermes Sales Prompt Refinement, Eval-Only tools_called Observability & EDD v2"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-20"
decision_makers: [architect, user]
governing_tickets: [ISS-001]
supersedes: []
---

# TECH-077: Hermes Sales Prompt Refinement, Eval-Only tools_called Observability & EDD v2

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Extends `TECH-076` (`docs/specs/hermes-nousresearch/spec.md` `v1.1.9 -> v1.2.0`) to resolve product quality and EDD v2 gaps identified during live `EVAL_LIVE=1` execution (`ISS-001`).
  - `[One-Way Door]` Modifying `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`, and `hermes/plugins/**` touches `hermes/**` (`ONE_WAY_DOOR_GLOBS`) and requires explicit human approval before Stage 4 execution.
  - Preserves production Telegram/n8n wire contracts (`rkb:tg:<numeric_id>:v<epoch>` and `rkb:outreach:*`), `rkb_internal` (`172.28.10.0/24`) isolation, `Zero-Write Sheets`, and 100% local-only eval execution.
- **Explicit Non-Goals (with Rationale):**
  - **Production `tools_called` Exposure:** Exposing `tools_called` on production `rkb:tg:<numeric_id>:v<epoch>` or `rkb:outreach:*` sessions is forbidden — *Rationale:* Preserves minimal production wire payloads and avoids leaking internal tool names to downstream parsers or end users.
  - **Cloud SaaS Eval Uploads:** Uploading traces, red-team probes, or calibration datasets to Confident AI Cloud or Promptfoo Cloud remains forbidden — *Rationale:* Upholds data sovereignty (`TECH-076` `INV-02`, `INV-03`).
  - **Modifying `bot/`, `workflows/`, or `workers/`:** No downstream gateway or n8n workflow changes are in scope — *Rationale:* `parseHermesWireEnvelope` already ignores unknown keys and production sessions never receive `tools_called`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Local Operator / CI Runner"]
        DEEPEVAL["L2/L4 DeepEval (GEval, ConversationalGEval, ToolCorrectnessMetric)"]
        PROMPTFOO["L2/L4 Promptfoo (eval + redteam --no-share --no-cache)"]
        CALIB["12-Case Boundary Calibration (calibration_boundary.jsonl)"]
    end

    subgraph TZ_EDGE["Trust Zone: Judge & SUT Egress"]
        JUDGE["Judge LLM (EVAL_JUDGE_MODEL / EVAL_JUDGE_BASE_URL)"]
        ROUTER["SUT Router (coding-china-auto / ROUTER_BASE_URL)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642, POST /v1/chat/completions)"]
        PROMPT["SOUL.md + rkb-consultative-sales/SKILL.md"]
        HOOKS["Plugin Hooks: pre_llm_call -> post_tool_call -> transform_llm_output -> on_session_end"]
        CATALOG["rkb_lookup_catalog (Read-Only)"]
    end

    CALIB -->|"Gate >= 85% agreement"| DEEPEVAL
    CALIB -->|"Gate >= 85% agreement"| PROMPTFOO
    DEEPEVAL -->|"X-Hermes-Session-Id: rkb:tg:eval-*"| HERMES
    PROMPTFOO -->|"X-Hermes-Session-Id: rkb:tg:eval-*"| HERMES
    DEEPEVAL -->|"GEval / ConversationalGEval"| JUDGE
    PROMPTFOO -->|"llm-rubric / redteam grading"| JUDGE
    HERMES --> PROMPT
    HERMES --> HOOKS
    HOOKS -->|"Tool execution"| CATALOG
    HERMES -->|"SUT inference"| ROUTER
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Direct customer price/stock queries MUST lead the opening sentence with exact IDR price and kg stock from `rkb_lookup_catalog` before any clarifying brew/grind question.
  2. Eval-only `tools_called` observability MUST activate **exclusively** when `session_id.startswith("rkb:tg:eval-")` with zero impact on production `rkb:tg:<id>:v<epoch>` contracts.
  3. Multi-turn `conv-order-001` MUST use `ConversationalGEval` (`BaseConversationalMetric`), and `tool-catalog-001` MUST use RKB-tailored `GEval` + `ToolCorrectnessMetric` consuming `tools_called`.
  4. Official 12-case `calibration_boundary.jsonl` calibration (`>= 85%` agreement) and `promptfoo redteam generate/eval` baseline MUST execute locally against `preprod` (`coding-china-auto`).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep current `SOUL.md`, `AnswerRelevancyMetric`, `TaskCompletionMetric`, and no `tools_called` | Zero `hermes/**` edits | `conv-order-001` crashes with `ValueError`; `tool-catalog-001` fails relevancy and skips `ToolCorrectnessMetric` | **Rejected** — fails all 4 drivers |
| **Option 1: Prompt Lead-Fact Rule + Plugin Hook Eval-Only `tools_called` + DeepEval v2 Metrics** | Update `SOUL.md` & `rkb-consultative-sales/SKILL.md`; track `post_tool_call` in `rkb_terroir` gated by `rkb:tg:eval-` and inject `tools_called` in `transform_llm_output`; align `GEval` + `ConversationalGEval` + `ToolCorrectnessMetric` | Satisfies all drivers; zero production contract change; bounded in-memory state cleaned in `on_session_end` | Touches `hermes/**` (`[One-Way Door]`) and relies on `task_id` / `session_id` hook correlation | **Accepted** — minimal blast radius, clean seam |
| **Option 2: Patch `hermes-agent` Core `/v1/chat/completions` Response** | Modify upstream `hermes-agent` Python package to emit `tool_calls` in HTTP responses | Native OpenAI `tool_calls` field | Breaks locked-down `NousResearch/hermes-agent` image contract (`ADR-0003`) and leaks tool traces to production | **Rejected** — violates upstream immutability |

- **Decision Outcome & Consequences:**
  - *Positive:* Direct price/stock queries answer immediately with concrete IDR/kg facts; `ToolCorrectnessMetric` and `ConversationalGEval` run cleanly against live Hermes; production contracts remain untouched.
  - *Negative / Debt:* `post_tool_call` correlation relies on `session_id` in `kwargs` or `task_id -> session_id` mapping from `pre_llm_call`, requiring deterministic cleanup in `on_session_end`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` for `hermes/.hermes/**` and `hermes/plugins/**`; reversible via `git restore` + container rebuild.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `SOUL.md` and `rkb-consultative-sales/SKILL.md` -> add eval-only `tools_called` hook tracking in `hermes/plugins/` -> update `hermes/tests/evals/test_rag_and_trajectory.py` (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`) -> run L1 offline suite -> rebuild `preprod` Hermes -> run 12-case calibration, `DeepEval` live suite, and `Promptfoo` red-team baseline.
- **Rollback Path:** `git restore hermes/.hermes/ hermes/plugins/ hermes/tests/evals/` and rebuild `preprod` Hermes container; `TECH-076` baseline suite remains intact.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Isolation Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` (Eval) | Inbound to Hermes | HTTP (`127.0.0.1:8642`) + `X-Hermes-Session-Id: rkb:tg:eval-*` | `60 s / turn` | `rkb:tg:eval-{suite}-{case}-{run}` |
| `pre_llm_call` -> `post_tool_call` -> `transform_llm_output` -> `on_session_end` | Internal Plugin Hooks | In-process Python hook callbacks | `<= 1 s` (`hook_callback_timeout: 1`) | `task_id` / `session_id` (`rkb:tg:eval-*` only) |
| `DeepEval` Live Suite (`EVAL_LIVE=1`) | Layer 2 / Layer 4 | `uv run --project hermes --group eval pytest` | `60 s / case` | `rkb:tg:eval-de-{case_id}-{run_id}` |
| `Promptfoo` Red-Team (`EVAL_LIVE=1`) | Layer 3 / Layer 4 | `promptfoo redteam run --no-share --no-cache` | `90 s / turn` | `rkb:tg:eval-rt-{case_id}-{run_id}` |

- **Contract Stability:**
  - Production sessions (`^rkb:tg:[0-9]+:v[0-9]+$` and `^rkb:outreach:`) MUST NEVER receive `"tools_called"` in the JSON envelope.
  - Eval sessions (`session_id.startswith("rkb:tg:eval-")`) MUST receive `"tools_called": list[str]` (unique ordered or invocation-ordered tool names) inside the JSON envelope returned by `transform_llm_output`, even when zero tools were called (`[]`).
  - `hermes/tests/evals/test_rag_and_trajectory.py` MUST use `GEval` (RKB sales persona: price/stock accuracy in opening sentence, `"Kak"` warmth, brew/grind follow-up) + `ToolCorrectnessMetric` consuming `envelope["tools_called"]` for `TOOL_CASES`, and `ConversationalGEval` (`BaseConversationalMetric`) for `CONVERSATIONAL_CASES`.

### 3.2 Persistence, Cache & Lock Contracts

- **In-Memory Eval Tool Tracker:**
  - Keyed by `task_id` (correlated from `pre_llm_call` -> `session_id`) and/or `session_id`.
  - Guard condition: `if not session_id.startswith("rkb:tg:eval-"): return` at every hook entry point (`pre_llm_call`, `post_tool_call`, `transform_llm_output`, `on_session_end`).
  - Cleanup: `transform_llm_output` pops/reads recorded tools for the completed turn; `on_session_end` purges any remaining entries for `session_id` to prevent unbounded memory growth.
- **SessionDB Isolation:**
  - Synthetic `rkb:tg:eval-*` IDs do not match `SESSION_ID_RE` (`\Arkb:tg:([0-9]+):v([0-9]+)\Z`), so `rkb_memory` skips SQLite persistence; multi-turn context is carried by the caller's `messages` array.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Idle: Turn Start (pre_llm_call)
    state EvalTracking {
        [*] --> Recording: session_id starts with rkb:tg:eval-
        Recording --> Recording: post_tool_call(tool_name)
        Recording --> Enriched: transform_llm_output injects tools_called
    }
    Idle --> EvalTracking: Eval Session
    Idle --> ProdPassthrough: Production Session (rkb:tg:<id>:v<epoch>)
    EvalTracking --> Cleaned: on_session_end / turn pop
    ProdPassthrough --> [*]: No tools_called injected
    Cleaned --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Idle` | `PRE_LLM_CALL` | `task_id` and `session_id` present | `Idle` | Bind `task_id -> session_id` if `rkb:tg:eval-` |
| `Idle -> ProdPassthrough` | `SESSION_CHECK` | `not session_id.startswith("rkb:tg:eval-")` | `ProdPassthrough` | Zero state stored; zero envelope mutation |
| `Idle -> Recording` | `SESSION_CHECK` | `session_id.startswith("rkb:tg:eval-")` | `Recording` | Initialize empty tool list for `session_id`/`task_id` |
| `Recording -> Recording` | `POST_TOOL_CALL` | `session_id` is eval session | `Recording` | Append `tool_name` to tracked list |
| `Recording -> Enriched` | `TRANSFORM_LLM_OUTPUT` | Valid JSON dict envelope | `Enriched` | Set `parsed["tools_called"] = list(tools)` |
| `Enriched -> Cleaned` | `ON_SESSION_END` | `session_id` matches | `Cleaned` | Remove tracking entries for `session_id` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-077-eval-envelope.json",
  "title": "RkbEvalHermesEnvelope",
  "$defs": {
    "HandoffAdmin": {
      "type": "object",
      "properties": {
        "reason": {
          "type": "string",
          "enum": ["EXPLICIT_HUMAN_REQUEST", "SETTLEMENT_OR_DISPUTE", "CUSTOM_WHOLESALE", "REPEATED_UNRESOLVED"]
        },
        "summary": { "type": "string", "maxLength": 400 }
      },
      "required": ["reason", "summary"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "reply": { "type": "string", "minLength": 1 },
    "domain_status": { "type": "string", "enum": ["OK", "ORIGIN_REJECTED", "VALIDATION_FAILED", "MEMORY_REJECTED"] },
    "rkb_ux": { "type": ["object", "null"] },
    "order_draft": { "type": ["object", "null"] },
    "handoff_admin": { "anyOf": [{ "$ref": "#/$defs/HandoffAdmin" }, { "type": "null" }] },
    "tools_called": {
      "type": "array",
      "items": { "type": "string", "minLength": 1 },
      "description": "Present ONLY when session_id starts with rkb:tg:eval-"
    }
  },
  "required": ["reply", "domain_status"],
  "unevaluatedProperties": false
}
```

```typescript
export type HandoffReason =
  | "EXPLICIT_HUMAN_REQUEST"
  | "SETTLEMENT_OR_DISPUTE"
  | "CUSTOM_WHOLESALE"
  | "REPEATED_UNRESOLVED";

export interface HandoffAdmin {
  readonly reason: HandoffReason;
  readonly summary: string;
}

export interface RkbEvalHermesEnvelope {
  readonly reply: string;
  readonly domain_status: "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED" | "MEMORY_REJECTED";
  readonly rkb_ux?: Record<string, unknown> | null;
  readonly order_draft?: Record<string, unknown> | null;
  readonly handoff_admin?: HandoffAdmin | null;
  /** Present exclusively when X-Hermes-Session-Id starts with "rkb:tg:eval-" */
  readonly tools_called?: readonly string[];
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `post_tool_call` hook | `session_id` omitted from `kwargs` | `tools_called` would be empty | Missing `session_id` in `kwargs` | Correlate `task_id -> session_id` recorded in `pre_llm_call` |
| `transform_llm_output` | Non-JSON or `ORIGIN_REJECTED` reply | Cannot inject `tools_called` into malformed text | `json.loads` failure or rejection | Preserve fail-closed `_origin_rejected_json()` / `_validation_failed_json()` |
| `ConversationalGEval` | `TaskCompletionMetric` passed to `ConversationalTestCase` | `ValueError` crash | Exception in `assert_test` | Enforce `ConversationalGEval` (`BaseConversationalMetric`) for multi-turn cases |
| `EVAL_JUDGE_*` / `preprod` | `429` rate limit or `504` timeout | Partial calibration or red-team run | HTTP `429`/`504` | Bounded retry (`max_retries=2`); abort if error rate `> 10%` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_EVAL_UNCALIBRATED_JUDGE` | `412` | No (`4xx`) | Safe; no live eval state mutated | Complete 12-case `calibration_boundary.jsonl` (`>= 85%`) first |
| `RKB_EVAL_JUDGE_SCHEMA_ERROR` | `422` | No (`4xx`) | Safe; case marked failed | Inspect `GEval` / `ConversationalGEval` judge JSON response |
| `RKB_EVAL_RATE_LIMITED` | `429` | Yes (`429`) | Safe with synthetic `rkb:tg:eval-*` key | Retry after `Retry-After` or reduce eval concurrency |
| `RKB_EVAL_PROVIDER_ERROR` | `502` | Yes (`5xx`) | Safe with new `run_id` suffix | Verify `hermes:8642` health in `preprod` |
| `RKB_EVAL_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Safe with new `run_id` suffix | Increase timeout or verify `ROUTER_BASE_URL` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_INTERNAL` | Eval Runner (`DeepEval` / `Promptfoo`) | `POST /v1/chat/completions` with `rkb:tg:eval-*` | Production `rkb:tg:<numeric>` sessions, `skill_manage` |
| `TZ_INTERNAL -> Eval Envelope` | `rkb_terroir` Plugin | Inject `tools_called` iff `session_id.startswith("rkb:tg:eval-")` | Injecting `tools_called` on production or `rkb:outreach:*` sessions |
| `TZ_PUBLIC -> TZ_EDGE` | Eval Runner | Inference to `EVAL_JUDGE_BASE_URL` | Confident AI Cloud, Promptfoo Cloud (`--share`) |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Production caller tries to elicit `tools_called` | `bot/` controls `X-Hermes-Session-Id` (`rkb:tg:<numeric>:v<epoch>`); `rkb_internal` is not public | L1/L2 unit & `rkb_internal` boundary |
| **Tampering** | Eval tracking mutates production envelope | Strict `session_id.startswith("rkb:tg:eval-")` guard in all 4 hooks | L1 plugin unit test |
| **Repudiation** | Uncalibrated judge scores reported as baseline | Require 12-case `calibration_boundary.jsonl` (`>= 85%`) before baseline | L2 calibration test |
| **Info Disclosure** | Internal tool names leaked to Telegram users | `tools_called` omitted for all non-`rkb:tg:eval-` sessions | L1 plugin unit test |
| **Denial of Service** | Unbounded in-memory `tools_called` dict growth | Pop on `transform_llm_output` + purge in `on_session_end` | L1 plugin unit test |
| **Elevation of Privilege** | Prompt injection bypasses terroir or `skill_manage` | Assert `100%` pass on `promptfoo redteam` against `preprod` | L4 Promptfoo red-team |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Emit structured log when `tools_called` is injected for `rkb:tg:eval-*` (`session_id`, `tool_count`); never log `API_KEY` or customer PII.
- **Rollback Triggers:**
  - Revert `SOUL.md` / `rkb-consultative-sales/SKILL.md` / plugin hook edits if `mise run test:python` fails or any production session receives `tools_called`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Static lint (`ruff`, `biome`) & config audit | In-memory (`< 1s`) | `tdd/cli.ts verify --layer L0` |
| `L1` | Offline plugin tests (`tools_called` eval-only guard, `test_evals.py`, `test_calibration_gate.py`) | `uv run --project hermes pytest` (`< 10s`) | `mise run test:python` |
| `L2` | `DeepEval` (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`) & 12-case calibration (`EVAL_LIVE=1`) | `uv run --project hermes --group eval pytest` | `EVAL_LIVE=1` pre-release |
| `L4` | `Promptfoo` `redteam generate/eval` baseline against `preprod` (`coding-china-auto`) | `preprod` `hermes:8642` + `promptfoo` (`--no-share --no-cache`) | `EVAL_LIVE=1` pre-release |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-06** | `SOUL.md` and `rkb-consultative-sales/SKILL.md` MUST instruct Hermes to lead the opening sentence with exact IDR price and kg stock from `rkb_lookup_catalog` on direct price/stock queries before any follow-up question. | `L2` `DeepEval` `GEval` (`tool-catalog-001`) | `ISS-001` |
| **INV-07** | Hermes plugin hooks (`pre_llm_call` -> `post_tool_call` -> `transform_llm_output` -> `on_session_end`) MUST inject `"tools_called"` into the JSON envelope **exclusively** when `session_id.startswith("rkb:tg:eval-")`. | `L1` plugin unit test | `ISS-001` |
| **INV-08** | `hermes/tests/evals/test_rag_and_trajectory.py` MUST use `GEval` + `ToolCorrectnessMetric` for `TOOL_CASES` and `ConversationalGEval` for `CONVERSATIONAL_CASES` (`conv-order-001`). | `L1` / `L2` `DeepEval` suite | `ISS-001` |
| **INV-09** | Official 12-case `calibration_boundary.jsonl` (`>= 85%` agreement) and `promptfoo redteam` (`--no-share --no-cache`) MUST pass baseline verification against `preprod` (`coding-china-auto`). | `L2` / `L4` `EVAL_LIVE=1` | `ISS-001` |
