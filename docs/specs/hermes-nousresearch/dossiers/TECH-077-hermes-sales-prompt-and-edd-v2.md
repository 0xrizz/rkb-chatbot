---
id: TECH-077
title: "Hermes Sales Prompt Refinement & Eval-Only tools_called Observability"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-20"
decision_makers: [architect, user]
governing_tickets: [ISS-001]
supersedes: []
---

# TECH-077: Hermes Sales Prompt Refinement & Eval-Only `tools_called` Observability

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs runtime sales-prompt refinement and eval-only `tools_called` observability inside `hermes/` (`docs/specs/hermes-nousresearch/spec.md` `v1.2.0`, `ISS-001`), driven by feedback from [`eval-hermes`](../../eval-hermes/spec.md).
  - `[One-Way Door]` Modifying `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`, and `hermes/plugins/**` touches `hermes/**`.
  - Preserves production Telegram/n8n wire contracts (`rkb:tg:<numeric_id>:v<epoch>` and `rkb:outreach:*`), `rkb_internal` (`172.28.10.0/24`) isolation, and `Zero-Write Sheets`.
- **Explicit Non-Goals (with Rationale):**
  - **Production `tools_called` Exposure:** Exposing `tools_called` on production `rkb:tg:<numeric_id>:v<epoch>` or `rkb:outreach:*` sessions is forbidden.
  - **Evaluation Harness Design:** DeepEval metrics, judge calibration, and Promptfoo configs belong strictly to [`eval-hermes`](../../eval-hermes/spec.md) (`TECH-079`–`TECH-081`).
  - **Modifying `bot/`, `workflows/`, or `workers/`:** Downstream parsers already ignore unknown keys and production sessions never receive `tools_called`.

```mermaid
flowchart TD
    subgraph TZ_CALLER["Caller (Bot Gateway or eval-hermes SUT Probe)"]
        REQ["POST /v1/chat/completions (X-Hermes-Session-Id)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642)"]
        PROMPT["SOUL.md + rkb-consultative-sales/SKILL.md"]
        HOOKS["pre_llm_call -> post_tool_call -> transform_llm_output -> on_session_end"]
        CATALOG["rkb_lookup_catalog (Read-Only)"]
    end

    REQ --> HERMES
    HERMES --> PROMPT
    HERMES --> HOOKS
    HOOKS -->|"Tool execution"| CATALOG
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Direct customer price/stock queries MUST lead the opening sentence with exact IDR price and kg stock from `rkb_lookup_catalog` before any clarifying brew/grind question.
  2. Eval-only `tools_called` observability MUST activate **exclusively** when `session_id.startswith("rkb:tg:eval-")` with zero impact on production `rkb:tg:<id>:v<epoch>` contracts.
  3. Tracking state MUST be bounded in memory and deterministically cleaned in `transform_llm_output` / `on_session_end`.

| Option | Summary | Status |
| :--- | :--- | :--- |
| **Option 0: Do Nothing** | No lead-fact rule, no `tools_called` hook | **Rejected** |
| **Option 1: Prompt Lead-Fact Rule + Plugin Hook Eval-Only `tools_called`** | Update `SOUL.md` & `rkb-consultative-sales/SKILL.md`; track `post_tool_call` gated by `rkb:tg:eval-` and inject `tools_called` in `transform_llm_output` | **Accepted** |
| **Option 2: Patch Upstream `hermes-agent` HTTP Response** | Breaks locked-down upstream contract (`ADR-0003`) and leaks tool names to production | **Rejected** |

## 3. Interface & State Contracts

### 3.1 Boundary Interface Matrix

| Interface | Direction | Protocol | Timeout / Budget | Isolation Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` | Inbound to Hermes | HTTP (`127.0.0.1:8642`) + `X-Hermes-Session-Id` | `60 s / turn` | `rkb:tg:eval-*` for eval probes |
| `pre_llm_call` -> `post_tool_call` -> `transform_llm_output` -> `on_session_end` | Internal Plugin Hooks | In-process Python callbacks | `<= 1 s` | `task_id` / `session_id` (`rkb:tg:eval-*` only) |

### 3.2 In-Memory Eval Tool Tracker & SessionDB Isolation
- Guard condition at every hook entry point: `if not session_id.startswith("rkb:tg:eval-"): return`.
- Production sessions (`^rkb:tg:[0-9]+:v[0-9]+$` and `^rkb:outreach:`) MUST NEVER receive `"tools_called"` in the JSON envelope.
- Eval sessions (`session_id.startswith("rkb:tg:eval-")`) MUST receive `"tools_called": list[str]` in the valid JSON envelope (including `[]` when zero tools ran).
- Synthetic `rkb:tg:eval-*` IDs do not match `SESSION_ID_RE` (`\Arkb:tg:([0-9]+):v([0-9]+)\Z`), so `rkb_memory` skips SQLite persistence.
- Cleanup: `transform_llm_output` pops recorded tools for the completed turn; `on_session_end` purges any remaining entries for `session_id`.

### 3.3 Envelope TypeScript Contract

```typescript
export interface RkbEvalHermesEnvelope {
  readonly reply: string;
  readonly domain_status: "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED" | "MEMORY_REJECTED";
  readonly rkb_ux?: Record<string, unknown> | null;
  readonly order_draft?: Record<string, unknown> | null;
  readonly handoff_admin?: {
    readonly reason: "EXPLICIT_HUMAN_REQUEST" | "SETTLEMENT_OR_DISPUTE" | "CUSTOM_WHOLESALE" | "REPEATED_UNRESOLVED";
    readonly summary: string;
  } | null;
  /** Present exclusively when X-Hermes-Session-Id starts with "rkb:tg:eval-" */
  readonly tools_called?: readonly string[];
}
```

## 4. Failure Modes & Security Controls

| Failure Mode / Threat | Mitigation |
| :--- | :--- |
| `post_tool_call` omits `session_id` in `kwargs` | Correlate `task_id -> session_id` recorded in `pre_llm_call` |
| Non-JSON or `ORIGIN_REJECTED` reply | Preserve fail-closed rejection; do not inject `tools_called` |
| Production caller tries to elicit `tools_called` | `bot/` owns `X-Hermes-Session-Id` (`rkb:tg:<numeric>:v<epoch>`); `rkb_internal` is private |
| Unbounded in-memory dict growth | Pop in `transform_llm_output` + purge in `on_session_end` |

## 5. Normative Invariants (RFC 2119)

| Invariant ID | Normative Rule | Verification Seam |
| :--- | :--- | :--- |
| **INV-06** | `SOUL.md` and `rkb-consultative-sales/SKILL.md` MUST instruct Hermes to lead the opening sentence with exact IDR price and kg stock from `rkb_lookup_catalog` on direct price/stock queries before any follow-up question. | `L1` offline config check + `eval-hermes` feedback |
| **INV-07** | Hermes plugin hooks MUST inject `"tools_called"` into the JSON envelope **exclusively** when `session_id.startswith("rkb:tg:eval-")`. | `L1` plugin unit test |
