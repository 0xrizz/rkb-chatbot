---
id: TECH-067
title: "Hermes Self-Poisoning Lockout Fix, transform_llm_output & SOUL.md SSOT"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-09"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-001"
  - "TKT-001"
  - "TKT-002"
  - "TKT-003"
supersedes:
  - "TECH-036 (output hook seam)"
  - "TECH-065 (hermes/SOUL.md dual-copy path)"
---

# TECH-067: Hermes Self-Poisoning Lockout Fix, transform_llm_output & SOUL.md SSOT

> **[One-Way Door Approval Required]**: Modifies `hermes/**` (`hermes/Dockerfile`, `hermes/plugins/rkb_terroir/__init__.py`, `hermes/plugins/rkb_memory/__init__.py`, `hermes/.hermes/SOUL.md`, `hermes/SOUL.md` removal). Human approval obtained via `/grilling` (`Q1–Q4` locked `2026-12-09`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield remediation for `hermes-nousresearch` (`v1.1.5`), governed by `ISS-001`.
  - Upstream runtime is pinned to `nousresearch/hermes-agent:v0.23.6` (`HERMES_HOME=/opt/rkb-hermes`).
- **Explicit Non-Goals (with Rationale):**
  - **Modifying upstream `nousresearch/hermes-agent` source:** Excluded; all fixes use documented `v0.23.6` plugin hooks (`pre_llm_call`, `transform_llm_output`, `post_llm_call`) and `HERMES_HOME` config.
  - **Changing `bot/` wire logging:** Excluded from this dossier; owned by `bot-telegram`.
  - **Granting Tier 2 settlement or Google Sheets write authority:** Excluded per `AGENTS.md`.

```mermaid
flowchart TD
    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        BOT["services.bot (:3000)"]
        PRE["rkb_terroir.pre_llm_call\n(current user_message ONLY)"]
        LLM["Hermes Agent Loop + ClassAI"]
        XFORM["rkb_terroir.transform_llm_output\n(hold_stream=True)"]
        STATE[("state.db")]
        MEM["rkb_memory.post_llm_call\n(skip if domain_status != OK)"]
        MEMDB[("rkb_memory.db")]
    end

    BOT -->|"POST /v1/chat/completions"| PRE
    PRE -->|"Clean"| LLM
    PRE -->|"Forbidden Origin"| XFORM
    LLM -->|"Raw response"| XFORM
    XFORM -->|"Sanitized / ORIGIN_REJECTED JSON"| STATE
    XFORM -->|"Rewritten final_response"| BOT
    STATE --> MEM
    MEM -->|"domain_status == OK"| MEMDB
```

## 2. Upstream `hermes-agent v0.23.6` Hook Contract (Verified)

Verified against `Context7 /nousresearch/hermes-agent` and `nousresearch/hermes-agent:v0.23.6` (`/opt/hermes/agent/turn_finalizer.py:507-575, 760-764`, `/opt/hermes/hermes_cli/plugins_dispatch.py:70-86`):

1. **`post_llm_call` is observer-only**: `turn_finalizer.py:507-519` calls `_invoke_hook_safely("post_llm_call", ...)` and discards its return value. Returning `{"action": "block", ...}` from `post_llm_call` is a silent no-op.
2. **`transform_llm_output` rewrites before persistence & delivery**:
   - `turn_finalizer.py:523-561` (`apply_llm_output_transform`) invokes `transform_llm_output` **before** `_close_transcript_tail()` and `agent._persist_session()` (`turn_finalizer.py:760-767`), so any non-empty `str` return replaces `final_response` in `state.db`, `/resume`, next-turn replay, and Telegram delivery.
   - Exact invocation kwargs (`turn_finalizer.py:549-550`):
     `response_text=final_response, session_id=agent.session_id or "", model=agent.model, platform=platform, turn_id=turn_id`
   - Return contract: non-empty `str` replaces `final_response` (first non-empty string wins); `None` or `""` leaves `final_response` unchanged.
3. **`hold_stream=True` fail-closed contract**:
   - `ctx.register_hook("transform_llm_output", transform_llm_output, hold_stream=True)` (`plugins_dispatch.py:70-86`) holds streamed output until `transform_llm_output` completes.
   - If a held transform raises or times out without rewriting, `turn_finalizer.py:564-575` returns `HELD_TRANSFORM_FAILED_REPLY` rather than leaking raw unverified model output.

## 3. Component Contracts & Data Schemas

### 3.1 `rkb_terroir.pre_llm_call` (`hermes/plugins/rkb_terroir/__init__.py`)
- **INV-T67-01 (Current-Turn Input Isolation):** `pre_llm_call` SHALL inspect **only** `user_message` when `user_message is not None`. Only when `user_message is None` and `messages` is provided SHALL it inspect the **latest** item in `messages` where `item.get("role") == "user"`.
- **INV-T67-02 (History Non-Poisoning):** `pre_llm_call` SHALL NOT inspect `conversation_history` or prior `assistant`, `tool`, or `[Message withheld: ...]` turns.
- **INV-T67-03 (Fail-Closed Error Handling):** Any unexpected payload type or exception in `pre_llm_call` SHALL return `_block_response()` (`{"action": "block", "message": "<ORIGIN_REJECTED JSON>"}`).

### 3.2 `rkb_terroir.transform_llm_output` (`hermes/plugins/rkb_terroir/__init__.py`)
- **Signature:**
  ```python
  def transform_llm_output(
      response_text: Any = None,
      *,
      session_id: str = "",
      model: str = "",
      platform: str = "",
      assistant_response: Any = None,
      **kwargs: Any,
  ) -> str | None:
  ```
- **Registration:** `ctx.register_hook("transform_llm_output", transform_llm_output, hold_stream=True)` (replacing `post_llm_call` registration in `rkb_terroir.register(ctx)`).
- **INV-T67-04 (Output Guardrail Enforcement):** `transform_llm_output` SHALL validate `response_text` (or `assistant_response` / `response` / `message` / `content` fallback) for:
  1. Forbidden coffee origins (`contains_forbidden_origin`).
  2. Non-canonical `RKB-*` SKUs (`_has_non_canonical_sku`).
  3. Valid JSON object structure when stripped text starts with `{` or `[`.
  4. `validate_rkb_ux(rkb_ux)` when `rkb_ux is not None`.
  On any violation or parse/validation exception, it SHALL return `_origin_rejected_json()` (`str` with `"domain_status": "ORIGIN_REJECTED"`, `"order_draft": None`, `"rkb_ux": None`). On pass, it SHALL return `None`.

### 3.3 `rkb_memory.post_llm_call` (`hermes/plugins/rkb_memory/__init__.py`)
- **INV-T67-05 (Non-OK Domain Status Skip):** Before calling `store.append_exchange(resolved_session, user_text, assistant_text)`, `rkb_memory.post_llm_call` SHALL parse `assistant_text` when it is JSON (`stripped.startswith("{")`). If `parsed` is a `dict` and `parsed.get("domain_status", "OK") != "OK"` (e.g., `"ORIGIN_REJECTED"`, `"VALIDATION_FAILED"`), `post_llm_call` SHALL return `None` without mutating `rkb_memory.db`.
- Existing `contains_forbidden_origin` and `_has_non_canonical_sku` checks remain active as defense-in-depth.

### 3.4 Single `SOUL.md` SSOT (`hermes/.hermes/SOUL.md` & `hermes/Dockerfile`)
- **INV-T67-06 (Single Source of Truth):** `hermes/.hermes/SOUL.md` SHALL be the sole `SOUL.md` in `hermes/`, copied to `/opt/rkb-hermes/SOUL.md` via `COPY --chown=10000:10000 .hermes/ /opt/rkb-hermes/`. `hermes/SOUL.md` SHALL be deleted, and `COPY --chown=10000:10000 SOUL.md /opt/rkb-hermes/SOUL.md` SHALL be removed from `hermes/Dockerfile`.
- **INV-T67-07 (Positive Prompt Hygiene):** `hermes/.hermes/SOUL.md` SHALL:
  1. Stay `<= 80` lines and contain zero Markdown code fences (` ``` `).
  2. Use positive framing ("RKB Roastery hanya menyajikan kopi single-origin Pegunungan Argopuro Lereng Selatan / Java Rengganis") and **MUST NOT** list forbidden origin names (`Gayo`, `Toraja`, `Kintamani`, `Mandailing`, `Wamena`, `Flores`).
  3. Include `max_turns: 3` + Turn-1 parallel tool batching, `handoff_admin` (4 deterministic triggers), canonical `tier` (`100g | 200g | 1kg`, forbidding `std`/`500g`), and `grind_size` (`Whole Bean | Giling Kasar | Giling Sedang | Giling Halus` + `brewing_method_confirmed` reset rule).

## 4. State Transition Table & Error Handling

```mermaid
stateDiagram-v2
    [*] --> PreLlmCheck: User turn arrives
    PreLlmCheck --> OriginRejected: Current user_message has forbidden origin
    PreLlmCheck --> AgentLoop: Current user_message clean (ignore history)
    AgentLoop --> OutputTransform: Model produces final_response
    OutputTransform --> OriginRejected: Forbidden origin / bad SKU / invalid rkb_ux
    OutputTransform --> PersistedOk: Valid response (domain_status == OK)
    OriginRejected --> StateDbOnly: Persist ORIGIN_REJECTED to state.db; skip rkb_memory.db
    PersistedOk --> DualPersist: Persist to state.db & rkb_memory.db
```

| Current | Event | Guard | Next | Side Effect |
| :--- | :--- | :--- | :--- | :--- |
| `PreLlmCheck` | `pre_llm_call` | Forbidden origin in `user_message` | `OriginRejected` | `api_calls=0`, user msg withheld |
| `PreLlmCheck` | `pre_llm_call` | `user_message` clean (even if history has `"Gayo"`) | `AgentLoop` | Proceed to ClassAI Router |
| `OutputTransform` | `transform_llm_output` | Violation in `response_text` | `OriginRejected` | Return `ORIGIN_REJECTED` JSON `str` before `state.db` write |
| `OutputTransform` | `transform_llm_output` | Valid `response_text` | `PersistedOk` | Return `None` (unchanged) |
| `StateDbOnly` | `rkb_memory.post_llm_call` | `domain_status != "OK"` | `Done` | Skip `store.append_exchange` |

## 5. STRIDE Threat Model & Verification Mapping

- **Tampering / Spoofing (History Poisoning):** Neutralized by `INV-T67-01` & `INV-T67-02` (past `assistant`/`tool` messages cannot trigger `pre_llm_call`).
- **Information Disclosure / Policy Bypass (Observer Hook No-Op):** Neutralized by `INV-T67-04` (`transform_llm_output` with `hold_stream=True` rewrites before `state.db` & Telegram delivery).
- **Denial of Service / Memory Pollution:** Neutralized by `INV-T67-05` (`rkb_memory.db` skips `ORIGIN_REJECTED`/`VALIDATION_FAILED`) and `INV-T67-07` (no forbidden-origin priming in `SOUL.md`).

| Invariant | Verification Seam | Layer |
| :--- | :--- | :--- |
| `INV-T67-01`, `INV-T67-02`, `INV-T67-03` | `hermes/tests/test_rkb_terroir.py` (`pre_llm_call`) | `L1` |
| `INV-T67-04` | `hermes/tests/test_rkb_terroir.py`, `hermes/tests/test_evals.py` (`transform_llm_output`) | `L1`/`L2` |
| `INV-T67-05` | `hermes/tests/test_rkb_memory.py` (`post_llm_call` non-OK skip) | `L1` |
| `INV-T67-06`, `INV-T67-07` | `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_wire_integration.py` | `L1`/`L2` |
