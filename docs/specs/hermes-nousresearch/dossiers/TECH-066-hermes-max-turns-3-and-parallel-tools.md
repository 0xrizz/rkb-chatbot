---
id: TECH-066
title: "Hermes Agent max_turns: 3 & Parallel Multi-Query Tool Rule"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-09"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-066: Hermes Agent `max_turns: 3` & Parallel Multi-Query Tool Rule

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield reliability and prompt-budget hardening for `hermes-nousresearch` (`NousResearch/hermes-agent:v0.23.6`), governed by `ISS-001` and extending `TECH-062` and `TECH-065`.
  - Forensic analysis of live production session `rkb:tg:7227123826:v1` (post-`699dc6b` deploy at `2026-12-09T08:14Z`) identified a `max_turns: 2` exhaustion failure (Failure #1, `08:52:34.268Z`–`08:53:24.671Z`):
    1. The model issued two sequential `rkb_search_wiki` calls across Turn 1 (`+13.89 s`) and Turn 2 (`+30.13 s`), exhausting `agent.max_turns: 2`.
    2. `hermes-agent` then injected `Iteration budget exhausted (2/2) — asking model to summarise` and initiated a 3rd LLM summary call, which timed out at `request_timeout_seconds: 20` (`08:53:24.671Z`), after `bot/` had already aborted at `45001 ms`.
  - **One-Way Door Impact:** `hermes/**` is in `ONE_WAY_DOOR_GLOBS`; Stage 4 execution requires `approved_one_way_doors: ["hermes/**"]` on the active `ExecutionLease`.
- **Explicit Non-Goals (with Rationale):**
  - **Changing `run_budget_seconds` (`38`) or `reasoning_effort` (`"low"`):** *Rationale:* `run_budget_seconds: 38` bounds total agent wall-clock time within the paired `HERMES_TIMEOUT_MS=60000` (`bot/` / Compose `prod-runtime` slice), and `reasoning_effort: "low"` is already the lowest configured reasoning tier.
  - **Modifying `docker-compose*.yml` (`HERMES_TIMEOUT_MS=60000`):** *Rationale:* Compose timeout alignment belongs to the disjoint `prod-runtime` SDD slice.
  - **Modifying `hermes/plugins/**` or `hermes-agent` upstream code:** *Rationale:* Configuration (`max_turns: 3`) and `SOUL.md` prompt rules solve the exhaustion without upstream patches.

```mermaid
flowchart TD
    subgraph TZ_EDGE["Trust Zone: Edge & Bot Gateway"]
        BOT["services.bot (:3000) — HERMES_TIMEOUT_MS=60000"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes (:8642) — max_turns: 3, run_budget_seconds: 38"]
        SOUL["SOUL.md — Batch parallel tool calls in Turn 1"]
        ROUTER["ClassAI Router (coding-china-auto)"]
    end

    BOT -->|"POST /v1/chat/completions"| HERMES
    HERMES --> SOUL
    HERMES -->|"Turn 1: Parallel rkb_search_wiki / rkb_lookup_catalog"| ROUTER
    ROUTER -->|"Turn 2/3: Final Raw JSON Reply"| HERMES
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Prevent 2-step tool workflows (e.g., `rkb_search_wiki` + `rkb_lookup_catalog`, or a follow-up lookup) from exhausting `max_turns` before the final JSON reply turn.
  2. Encourage Turn-1 parallel tool batching in `hermes/SOUL.md` so multi-query turns complete in 2 LLM round-trips instead of 3+, while keeping `SOUL.md <= 80` lines.
  3. Maintain byte-identical parity between `hermes/config.yaml` and `hermes/.hermes/config.yaml`, and `max_turns: 3` parity across `SOUL.md` and `hermes/tests/test_lockdown_config.py`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `agent.max_turns: 2` and no parallel tool rule in `SOUL.md` | Zero diff | Sequential 2-call turns exhaust `max_turns: 2` and trigger summary timeout | **Rejected** — fails reliability driver |
| **Option A: `max_turns: 3` + Parallel Tool Rule in `SOUL.md`** | Raise `agent.max_turns: 3` in `hermes/config.yaml` & `hermes/.hermes/config.yaml` (keeping `run_budget_seconds: 38`, `reasoning_effort: "low"`); add parallel Turn-1 batching rule in `hermes/SOUL.md` (`<= 80` lines); update `hermes/.hermes/SOUL.md` & `test_lockdown_config.py` | Gives headroom for 2 tool turns + 1 reply turn while incentivizing 1-turn parallel batching | Slightly higher worst-case turn count if model ignores batching (bounded by `run_budget_seconds: 38`) | **Accepted** — minimal blast radius, deterministic headroom |
| **Option B: Prompt-Only (`max_turns: 2` unchanged)** | Only add parallel tool rule to `SOUL.md` while keeping `max_turns: 2` | Caps LLM steps at 2 | Any legitimate follow-up tool call after Turn 1 still triggers summary exhaustion | **Rejected** — brittle against non-deterministic LLM tool planning |

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/SOUL.md`, `hermes/.hermes/SOUL.md`, and `hermes/tests/test_lockdown_config.py` in lockstep, then rebuild/restart `rkb-hermes-prod`.
- **Rollback Path:** `git revert` the `hermes/` commit and redeploy `rkb-hermes-prod`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / File | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Parity |
| :--- | :--- | :--- | :--- | :--- |
| `hermes/config.yaml` | Runtime Config | YAML (`nousresearch/hermes-agent:v0.23.6`) | `max_turns: 3`, `run_budget_seconds: 38`, `reasoning_effort: "low"` | Byte-identical to `hermes/.hermes/config.yaml` |
| `hermes/SOUL.md` | Prompt Contract | Mounted/tested prompt | `<= 80` lines | `max_turns: 3` + parallel Turn-1 `rkb_search_wiki` / `rkb_lookup_catalog` rule |
| `hermes/.hermes/SOUL.md` | Container Prompt | Copied to `/opt/rkb-hermes/SOUL.md` | `<= 80` lines | `max_turns: 3` parity |

### 3.2 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Turn1: POST /v1/chat/completions
    Turn1 --> FinalReply: Direct answer (0 tools)
    Turn1 --> ToolExec1: Parallel tool_calls batched
    ToolExec1 --> Turn2: Tool results returned
    Turn2 --> FinalReply: Answer synthesized (within budget)
    Turn2 --> ToolExec2: Follow-up tool_call (max_turns: 3)
    ToolExec2 --> Turn3: Tool result returned
    Turn3 --> FinalReply: Final JSON reply (turn 3/3)
    FinalReply --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `Turn1 -> ToolExec1` | Model requests tools | `SOUL.md` instructs parallel batching | `Turn2` | Executes batched `rkb_search_wiki` / `rkb_lookup_catalog` |
| `Turn2 -> ToolExec2` | Model needs 1 follow-up tool | `turn < 3` and `elapsed < run_budget_seconds (38s)` | `Turn3` | Avoids `max_turns: 2` summary exhaustion |
| `Turn3 -> FinalReply` | Final completion | Valid raw JSON `{...}` | `[*]` | Emits OTel `agent:end` |

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| `hermes/config.yaml` | `config.yaml` and `.hermes/config.yaml` drift | Prod container uses stale `max_turns: 2` | `test_lockdown_config.py` parity test | CI/L1 `pytest` fails on any byte mismatch |
| `hermes/SOUL.md` | Parallel tool instruction exceeds 80 lines | `test_lockdown_config.py` fails | `len(content.splitlines()) <= 80` | Keep instruction concise (1–2 lines) under `Anggaran Tool` |
| `run_budget_seconds` | 3 turns exceed 38s under slow upstream | `rkb.budget_breached: true` | OTel `agent:end` log | `run_budget_seconds: 38` caps wall-clock before `bot/` 60s timeout |

## 5. Security, Threat Model & Invariants

### 5.1 Normative Invariants & Verification Mapping

| Invariant ID | RFC 2119 Requirement | Verification Seam | Layer |
| :--- | :--- | :--- | :--- |
| `INV-066-01` | `hermes/config.yaml` and `hermes/.hermes/config.yaml` SHALL be byte-identical and set `agent.max_turns: 3`, `agent.run_budget_seconds: 38`, and `agent.reasoning_effort: "low"`. | `hermes/tests/test_lockdown_config.py` | `L1` |
| `INV-066-02` | `hermes/SOUL.md` SHALL instruct the model to batch multiple `rkb_search_wiki` / `rkb_lookup_catalog` queries as parallel tool calls in Turn 1, SHALL reference `max_turns: 3` (aligned with `hermes/.hermes/SOUL.md`), and SHALL remain `<= 80` lines with zero Markdown code fences. | `hermes/tests/test_lockdown_config.py` | `L1` |
