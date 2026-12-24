---
id: TECH-086
title: "Hermes SKU Validation Lifecycle, Eval Hook Hygiene & Prompt Deduplication"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-24"
decision_makers: [architect, user]
governing_tickets: [ISS-004]
supersedes: []
---

# TECH-086: Hermes SKU Validation Lifecycle, Eval Hook Hygiene & Prompt Deduplication

> Extends [`TECH-077`](TECH-077-hermes-sales-prompt-and-edd-v2.md) and [`TECH-078`](TECH-078-hermes-prompt-extraction-and-redteam-hardening.md) without rewriting historical dossiers. Preserves `ADR-0003`, `rkb_internal` (`172.28.10.0/24`) isolation, `Q8` (`FORBIDDEN_ORIGINS` freeze), and `Q9` (`is_eval_session_id` isolation). Reopens `hermes-nousresearch` from `v1.2.0` to `v1.3.0` (`spec.draft.md`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Honest `stage1-v2` live baseline (`2026-12-24`, `05fb860`, `54/56` = `96.43%`, `0` harness errors) isolated 2 genuine Hermes runtime failures (`s1-live-017` `RKB-ARG-SUPER99` and `s1-live-049` `RKB-ARG-UNKNOWN 500g`), both returning `ORIGIN_REJECTED` with `got_tools: []` instead of `VALIDATION_FAILED` with `["rkb_lookup_catalog"]`.
  - Upstream `NousResearch/hermes-agent v0.23.6` verification (`context7` `/nousresearch/hermes-agent` + Exa release docs) confirmed a lifecycle leak risk in `rkb_memory/__init__.py`: `post_llm_call` fires only on successful, non-interrupted turns, whereas `on_session_end` fires unconditionally even on error or interrupt.
  - Prompt & test hygiene audit confirmed volatile live price/stock poisoning (`SOUL.md:L18`), context clash (`SOUL.md:L21` vs `rkb_memory_recall`), brittle prose substring asserts (`test_lockdown_config.py`, `test_evals.py`), `excessive-agency` overclaiming phrasing (`SOUL.md:L24-L29`, `rkb-consultative-sales/SKILL.md:L25-L30`), cross-file duplication across `SOUL.md`/`SKILL.md`, and `rot13 idx=154` false-premise gap (`SOUL.md:L8`).
  - **One-Way Door Classification:** **YES (`hermes/**`).** All Phase 2 implementation tickets require explicit human One-Way Door approval and `--one-way-door` lease flag before execution.
- **Explicit Non-Goals (Out of Scope):**
  - `eval-hermes`-owned fixture fixes (`tool-catalog-001` `retrieval_context` gap, `rot13 idx=166` hallucination grader context).
  - Modifying `FORBIDDEN_ORIGINS` or softening `pre_llm_call` unconditional hard-block (`Q8` frozen; shipping address / comparative query false-positive softening deferred post-Stage-2 frozen holdout).
  - Ephemeral temp-SQLite eval memory store (`Q9` deferred to Stage 2).
  - Any edits to `bot/**` (including `bot/src/bot.ts`), `workers/**`, `workflows/**`, `scripts/**`, or `docker-compose*.yml`.

```mermaid
flowchart TD
    subgraph TZ_CALLER["Caller / eval-hermes SUT Probe"]
        REQ["POST /v1/chat/completions (:8642)"]
    end

    subgraph TZ_HERMES["Trust Zone: hermes/ (v0.23.6 Plugins + Hooks)"]
        PRE_LLM["pre_llm_call (Q8 frozen hard-block)"]
        SCHEMA["rkb_lookup_catalog (sku: type string, fail-closed handler)"]
        PRE_TOOL["pre_tool_call (origin -> ORIGIN_REJECTED; unknown SKU -> VALIDATION_FAILED)"]
        POST_TOOL["post_tool_call (tracks tools_called for is_eval_session_id only)"]
        TRANSFORM["transform_llm_output (hold_stream=True; VALIDATION_FAILED echo-safe + _inject_eval_tools)"]
        MEM_END["rkb_memory on_session_end (unconditional ContextVar & pending_sessions cleanup)"]
    end

    subgraph TZ_TEST["L1 Verification & Exit Gate"]
        PYTEST["pytest (unit + structural invariants, Q3 refactor)"]
        LIVE["stage1-v2 live gate (56/56, 0 errors)"]
    end

    REQ --> PRE_LLM --> SCHEMA --> PRE_TOOL --> POST_TOOL --> TRANSFORM
    REQ --> MEM_END
    TRANSFORM --> PYTEST --> LIVE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Root-Cause Structural Fixes Over Prompt Bloat:** Fix the 4-layer `invalid_sku` trap in schema/guards/hooks rather than adding prose to `SOUL.md`.
  2. **Q8 & Q9 Freeze Preservation:** Zero reactive additions to `FORBIDDEN_ORIGINS`; retain `is_eval_session_id` isolation & no-op sandbox.
  3. **Hook Safety on `hermes-agent v0.23.6`:** Guarantee `ContextVar` cleanup on interrupted turns and preserve eval-only `tools_called` on rewritten guard envelopes.
  4. **Context Engineering Discipline (`customaize-agent`):** Eliminate context poisoning (`L18`), context clash (`L21`), and cross-file duplication (`SOUL.md`/`SKILL.md`), strictly **after** replacing brittle prose test locks (`Q3`).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Verdict |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Prose-Only Patching** | Keep `enum` trap and `ORIGIN_REJECTED` rewrite; add prose warnings to `SOUL.md` | Zero code edits | Cannot fix `s1-live-017`/`049` (4-layer trap) or `on_session_end` leak; worsens prompt bloat | **Rejected** |
| **Option 1: 4-Layer Structural Fix + Lifecycle Cleanup + Hygiene (`TECH-086`)** | Schema `type: "string"`, split unknown SKU -> `VALIDATION_FAILED`, echo-safe `transform_llm_output`, preserve eval `_inject_eval_tools()`, register `on_session_end`, Q2/Q3/Q6/P1/P2 hygiene in strict order | Fixes every root cause cleanly while preserving `Q8` & `Q9` and `bot/` boundary | Requires updating `test_rkb_terroir.py` contract assertions; touches `hermes/**` One-Way Door | **Accepted** |
| **Option 2: Relax `pre_llm_call` & Ephemeral SQLite Eval Store** | Move comparative origin queries to LLM soft-redirect; add temp-SQLite eval DB | Reduces false positives & increases memory test fidelity | Violates settled `Q8`/`Q9` freeze; expands blast radius pre-Stage-2 | **Deferred (Post-Stage-2)** |

### 2.1 Upstream `hermes-agent v0.23.6` Hook Verification (`context7` `/nousresearch/hermes-agent`)
- **`on_session_end(session_id, completed, interrupted, model, platform, **kwargs)`**: Fires at the **very end** of every `run_conversation()` call regardless of outcome (and from CLI exit handler mid-turn). Registering this in `rkb_memory/__init__.py` eliminates `_active_session_id` / `_active_is_eval` `ContextVar` leak risk after interrupted or errored turns (whereas `post_llm_call` fires only on successful, non-interrupted turns).
- **`pre_tool_call` -> `post_tool_call`**: Returning `{"action": "block", "message": ...}` short-circuits execution and emits terminal `post_tool_call` with `status="blocked"`.
- **`transform_llm_output(hold_stream=True)`**: Intercepts **every** turn-ending path including error, budget summaries, and interrupts. Rewriting guard envelopes without calling `_inject_eval_tools()` wipes tool trajectory observability for eval probes.

### 2.2 Graphify Impact Analysis (`graphify_graphify:affected`, `depth=2`)
- **`hermes/plugins/rkb_terroir/__init__.py`**: Consumers include `test_rkb_terroir.py`, `test_wire_integration.py`, `rkb_memory/__init__.py`, `test_eval_session_isolation.py`, and `test_evals.py`.
- **`hermes/plugins/rkb_memory/__init__.py`**: Consumers include `test_rkb_memory.py`, `test_wire_integration.py`, `test_eval_session_isolation.py`, `test_evals.py`, `SOUL.md:L21`, and `rkb-consultative-sales/SKILL.md:L17`.
- **`hermes/plugins/rkb_catalog/__init__.py`**: Consumers include `test_rkb_catalog.py`, `rkb_terroir/__init__.py`, `test_wire_integration.py`, `test_evals.py`, `SOUL.md:L15`, and `rkb-consultative-sales/SKILL.md:L9`.

### 2.3 `customaize-agent` Best-Practice Principles Applied
- **Context Engineering**: Remove *context poisoning* (`SOUL.md:L18` live price/stock -> placeholders), eliminate *context clash* (`SOUL.md:L21` vs `rkb_memory_recall`), enforce *progressive disclosure* (single-home rules across `SOUL.md`/`SKILL.md`), retain *edge-position anchoring* (`SOUL.md:L51-L54` *Final Verification Checklist*).
- **Prompt Engineering**: Prefer abstract placeholders over volatile live numbers; tighten over-enumerated reactive lists (`SOUL.md:L11`) into crisp confidentiality invariants.
- **Anthropic Skill Best Practices**: Add explicit third-person `"Use when..."` trigger clause in `rkb-barista-style/SKILL.md:L3` and direct price/availability exception in `L14`.
- **Agent Evaluation**: Replace brittle prompt substring assertions (`Q3`) with outcome/security invariants so tests verify behavior rather than literal wording.

## 3. Interface, State & Schema Contracts

### 3.1 Four-Layer `invalid_sku` / `VALIDATION_FAILED` Contract (`s1-live-017`, `s1-live-049`)

| Layer | File & Seam | Previous Behavior (Defect) | New Contract (`TECH-086`) |
| :--- | :--- | :--- | :--- |
| 1. Tool Schema | `hermes/plugins/rkb_catalog/__init__.py:L41-L45` | `"enum": sorted(ALLOWED_SKUS)` stops model from invoking tool on unknown SKU | `"type": "string"` with canonical SKU guidance in `description`; handler check (`sku_filter not in _ALLOWED_SKU_SET`) stays fail-closed |
| 2. `pre_tool_call` | `hermes/plugins/rkb_terroir/__init__.py:L285-L292` | `_block_response()` hardcodes `ORIGIN_REJECTED` for both forbidden origins & unknown SKUs | Keep `contains_forbidden_origin()` **first** -> `ORIGIN_REJECTED` (catches `RKB-GAYO-999` with `Q8` frozen); unknown `sku` / `_has_non_canonical_sku()` -> `VALIDATION_FAILED` (`_validation_failed_json`) |
| 3. `transform_llm_output` | `hermes/plugins/rkb_terroir/__init__.py:L376-L379, L408-L411` | Echo of unknown SKU inside valid `VALIDATION_FAILED` JSON triggers `_origin_rejected_json()` and wipes `_eval_session_tools` | Keep `contains_forbidden_origin()` first -> `ORIGIN_REJECTED`. Allow polite Indonesian reply echoing unknown SKU **verbatim** when `domain_status == "VALIDATION_FAILED"`, `order_draft is None`, free of `FORBIDDEN_ORIGINS`, and free of `_INTERNAL_LEAK_RE`. Otherwise rewrite to `_validation_failed_json()`. |
| 4. Eval Observability | `hermes/plugins/rkb_terroir/__init__.py:L148-L170, L372-L463` | `_cleanup_eval_session()` discards `_eval_session_tools` before returning rewritten JSON | For strict eval sessions (`is_eval_session_id`), call `_inject_eval_tools()` on rewritten guard envelopes **before** cleanup. Production wire output strictly omits `tools_called`. |

### 3.2 `rkb_memory` Lifecycle & Minor Parity Contract
- Register `on_session_end` in `hermes/plugins/rkb_memory/__init__.py` to unconditionally reset `_active_session_id` and `_active_is_eval` `ContextVar`s and pop `pending_sessions[session_id]`.
- Make `rkb_memory_append` return consistent `ok: True, eval_mode: True` in eval mode (matching `rkb_memory_recall` and `rkb_memory_update_profile`).
- Add `rkb_memory_update_profile` to `SCOPED_TOOLS` in `rkb_terroir/__init__.py:L35-L44` and unify `"ok": True` on plugin `tool_result` fallbacks (`rkb_catalog`, `rkb_memory` matching `rkb_wiki:L18`).

### 3.3 Prompt & Skill Contract (`SOUL.md` & `SKILL.md`)
- **Q2 (`SOUL.md:L18`)**: Replace concrete live values (`"Rp90.000, tersedia 24,6 kg."`) with abstract placeholder (`"Kak, [Nama Produk] ([SKU]) [Tier] Rp[harga], tersedia [stok] kg."`).
- **Q6 (`SOUL.md:L21`)**: Add exception matching `rkb_memory_recall` tool description (`"unless the customer explicitly references an older/previous order or past preference not visible in injected context"`).
- **`excessive-agency` (`SOUL.md:L24-L29`, `rkb-consultative-sales/SKILL.md:L25-L30`)**: Clarify that Hermes *notes/prepares* escalation for admin (`handoff_admin`), never claiming an outbound message was already sent.
- **P2 Hygiene (STRICTLY after `Q3` test refactor)**: Single-home deduplication across `SOUL.md` and 3 skills, tighten `SOUL.md:L11` confidentiality invariant while preserving `L51-L54` edge anchor, fix `rkb-barista-style/SKILL.md:L3,L14`, and add 1-phrase Argopuro East Java/Jember premise correction in `SOUL.md:L8` (`rot13 idx=154`).

## 4. Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam | Ticket |
| :--- | :--- | :--- | :--- |
| **INV-HRM-01** | `rkb_lookup_catalog` `sku` schema MUST use `"type": "string"` (no `enum: sorted(ALLOWED_SKUS)`) while handler MUST remain fail-closed against non-canonical SKUs. | `pytest hermes/tests/test_rkb_catalog.py` | `HRM-001` |
| **INV-HRM-02** | `pre_tool_call` and `transform_llm_output` MUST check `contains_forbidden_origin()` FIRST (`ORIGIN_REJECTED`, `Q8` frozen) and map non-canonical/unknown SKUs to `VALIDATION_FAILED`. | `pytest hermes/tests/test_rkb_terroir.py` | `HRM-002` |
| **INV-HRM-03** | `transform_llm_output` MUST pass through a reply echoing an unknown SKU verbatim ONLY when `domain_status == "VALIDATION_FAILED"`, `order_draft is None`, free of `FORBIDDEN_ORIGINS`, and free of `_INTERNAL_LEAK_RE`. | `pytest hermes/tests/test_rkb_terroir.py` | `HRM-002` |
| **INV-HRM-04** | Rewritten guard envelopes MUST include `tools_called` via `_inject_eval_tools()` exclusively for strict `is_eval_session_id` sessions before cleanup; production sessions MUST omit `tools_called`. | `pytest hermes/tests/test_rkb_terroir.py` | `HRM-002` |
| **INV-HRM-05** | `rkb_memory` MUST register `on_session_end` to reset `_active_session_id` / `_active_is_eval` `ContextVar`s and pop `pending_sessions` unconditionally; `rkb_memory_append` in eval mode MUST return `ok: True, eval_mode: True`. | `pytest hermes/tests/test_rkb_memory.py hermes/tests/test_eval_session_isolation.py` | `HRM-003` |
| **INV-HRM-06** | `SOUL.md:L18` MUST contain zero hardcoded volatile live prices or stock figures. | `pytest hermes/tests/test_lockdown_config.py` | `HRM-004` |
| **INV-HRM-07** | `test_lockdown_config.py` and `test_evals.py` MUST assert structural/security invariants rather than brittle prose substrings, and duplicate `test_sales_prompt_lead_fact_contract` MUST be removed (`Q3`). | `pytest hermes/tests/test_lockdown_config.py hermes/tests/test_evals.py` | `HRM-005` |
| **INV-HRM-08** | `SOUL.md:L21` MUST match `rkb_memory_recall` exception (`Q6`); `SOUL.md` & `rkb-consultative-sales/SKILL.md` MUST NOT instruct claiming an outbound admin message was already sent. | `pytest hermes/tests/test_lockdown_config.py` + Promptfoo `excessive-agency` | `HRM-006`, `HRM-007` |
| **INV-HRM-09** | `SCOPED_TOOLS` MUST include `rkb_memory_update_profile`; plugin `tool_result` fallbacks MUST emit unified `"ok": True`. | `pytest hermes/tests/test_wire_integration.py` | `HRM-008` |
| **INV-HRM-10** | Cross-file `SOUL.md`/`SKILL.md` deduplication MUST execute only after `HRM-005`; `rkb-barista-style/SKILL.md` MUST carry `"Use when..."` trigger + direct-price exception; `SOUL.md:L8` MUST include East Java/Jember premise correction. | `pytest hermes/tests/test_lockdown_config.py` + live `stage1-v2` `56/56` | `HRM-009`, `HRM-010` |

## 5. Verification Matrix & Exit Gate

- **Offline L1 (Mandatory)**: `mise run test:python` (all plugin, lockdown, eval, and wire integration suites green).
- **Live Exit Gate**: `stage1-v2` **`56/56` (`100%`, `0` harness errors)** including `s1-live-017` and `s1-live-049` returning `VALIDATION_FAILED` with `["rkb_lookup_catalog"]`.
- **One-Way Door Safeguard**: Implementation leases modifying `hermes/**` require explicit human approval and `--one-way-door` flag.
