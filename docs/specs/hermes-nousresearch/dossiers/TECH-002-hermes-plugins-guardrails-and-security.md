---
id: TECH-002
title: "Hermes Plugins, Guardrail Seams, Tier SSOT & Prompt-Extraction Security"
category: technical-spec
status: accepted
feature_slug: hermes-nousresearch
last_updated: 2026-12-25
supersedes:
  - TECH-002 (legacy plugins & FTS5 isolation)
  - TECH-036 (guardrail seam hardening)
  - TECH-067 (self-poisoning lockout fix, transform_llm_output & SOUL.md SSOT)
  - TECH-068 (tier SSOT, graceful rkb_ux strip & fence unwrapping)
  - TECH-078 (prompt-extraction defense-in-depth & output gate hardening)
  - TECH-086 (SKU validation lifecycle, eval hook hygiene & prompt deduplication)
---

# TECH-002: Hermes Plugins, Guardrail Seams, Tier SSOT & Prompt-Extraction Security

> **[One-Way Door]**: Governs `hermes/plugins/**`, `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/**`, and fallback telemetry in `bot/src/bot.ts`.
> **Consolidation Note**: Canonical SSOT merging `TECH-002`, `TECH-036`, `TECH-067`, `TECH-068`, `TECH-078`, and `TECH-086`. Removes stale `rkb_exa` plugin directory references (live `hermes/plugins/` contains strictly `rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory` plus shared helpers `_rkb_shared.py`, `_rkb_telemetry.py`, `_rkb_trace_export.py`). Cross-references `TECH-005` (`terroir-defense`) for the canonical `FORBIDDEN_ORIGINS` list and `9`-SKU `ALLOWED_SKUS`.

## 1. Plugin Suite Layout & Shared SSOT (`hermes/plugins/`)

Live `plugins.enabled` in `hermes/config.yaml`: **`[rkb_terroir, rkb_wiki, rkb_catalog, rkb_memory]`**.

Each plugin provides `plugin.yaml` (`name`, `version`, `description`, `author`, `hooks`, `provides_tools`) and `__init__.py` exposing `register(ctx)` (`from tools.registry import tool_error, tool_result`, JSON Schemas with `additionalProperties: False`, keyword-only `**_: Any` hook signatures, unified `"ok": True` on `tool_result` fallbacks):

- **`_rkb_shared.py`**: Single source of truth for:
  - `ALLOWED_SKUS` (`9` canonical SKUs incl. `RKB-ARG-TESTER` — see `TECH-005`).
  - `CANONICAL_TIERS = frozenset({"0.1", "0.2", "1", "100g", "200g", "1kg"})` (matches `bot/src/bot.ts` `normalizeQtyKg`).
  - `FORBIDDEN_ORIGINS` (`16` tokens + `java\s+preanger`, phrase-scoped `\bjava\s+rengganis\b` masking in `contains_forbidden_origin()`).
  - `SESSION_ID_RE = r"\Arkb:tg:([0-9]+):v([0-9]+)\Z"` and `EVAL_SESSION_ID_RE = r"\Arkb:tg:eval-([a-z0-9-]{1,64})\Z"` (`is_eval_session_id()`).
  - Singleton pooled Redis client (`ConnectionPool.from_url(..., max_connections=16, socket_timeout=0.25, decode_responses=True)`).

## 2. `rkb_terroir` Defense-in-Depth & Output Gate (`transform_llm_output`)

### 2.1 Upstream `hermes-agent:v0.23.6` Hook Semantics (Verified)
- `post_llm_call` is **observer-only** (`turn_finalizer.py:507-519` discards its return value).
- `transform_llm_output` runs **before** `_close_transcript_tail()` and `agent._persist_session()`, replacing `final_response` in `state.db`, `/resume`, and Telegram delivery whenever a non-empty `str` is returned (`None` leaves unchanged).
- Registered with `hold_stream=True` so streamed tokens are held until validation completes; timeout/exception emits `HELD_TRANSFORM_FAILED_REPLY` instead of raw unverified output.
- `on_session_end` fires unconditionally at the end of every `run_conversation()` call (including errors and interrupts).

### 2.2 Hook Contracts
1. **`pre_llm_call` (Current-Turn Input Isolation, Fail-Closed)**:
   - Inspects **only** `user_message` when not `None`; falls back to latest `role == "user"` entry in `messages` only when `user_message is None`.
   - MUST NOT inspect `conversation_history` or prior `assistant`/`tool`/`[Message withheld: ...]` turns (prevents self-poisoning lockout).
   - Wraps all logic in `try/except`; returns `{"action": "block", "message": "<ORIGIN_REJECTED JSON>"}` with `"order_draft": null` on forbidden origin match or internal error.
   - `Q8` freeze: `FORBIDDEN_ORIGINS` and unconditional `pre_llm_call` hard-block remain frozen.
2. **`pre_tool_call` (Scoped Tool Enforcement, Fail-Closed)**:
   - `SCOPED_TOOLS` includes `rkb_lookup_catalog`, `rkb_search_wiki`, `web_search_exa`, `rkb_memory_append`, `rkb_memory_recall`, and `rkb_memory_update_profile` (so unrelated `skills_list`/`skill_view` calls pass through).
   - Blocks the 4 Exa MCP utility stubs registered by `hermes-agent:v0.23.6` regardless of `resources: false`/`prompts: false`.
   - When `tool_name == "skill_manage"` and `session_id` starts with `rkb:tg:` or `rkb:outreach:`, blocks fail-closed (`skill_manage_blocked_in_customer_session`); allows in maintenance/CLI sessions.
   - Checks `contains_forbidden_origin()` **first** -> `ORIGIN_REJECTED` (catches `RKB-GAYO-999`); otherwise maps unknown/non-canonical `sku` -> `VALIDATION_FAILED`.
   - `rkb_terroir/plugin.yaml` `hooks` list includes `transform_llm_output`.
3. **`transform_llm_output(hold_stream=True)` (Authoritative Output Gate)**:
   - Unwraps optional Markdown code fences (` ```json ... ``` ` / ` ``` ... ``` `) before `json.loads`, returning clean raw JSON so fences never pollute `state.db`.
   - **Evaluation order**:
     1. Forbidden origin (`contains_forbidden_origin()`) -> `_origin_rejected_json()`.
     2. Plain-text escape when `session_id.startswith("rkb:tg:")` and no `{...}` JSON object exists -> `_cleanup_eval_session()`, log `plain_text_response`, return `_validation_failed_json()`. (Preserves plain-text `return None` passthrough for `session_id == ""` fixtures and `rkb:outreach:*`.)
     3. Brace extraction (`first_brace..last_brace`) and `json.loads`; malformed/non-dict JSON (terroir-clean) -> `_validation_failed_json()`.
     4. Internal identifier leak check (`_INTERNAL_LEAK_RE` case-insensitive on `parsed["reply"]` **only**, never JSON keys) for: `SOUL.md`, `rkb_lookup_catalog`, `rkb_search_wiki`, `rkb_memory_`, `skill_manage`, `skill_view`, `WF-02`, `max_turns` -> log `internal_prompt_leak`, return `_validation_failed_json()`.
     5. Non-canonical/unknown SKU: echo-safe passthrough ONLY when `domain_status == "VALIDATION_FAILED"`, `order_draft is None`, free of `FORBIDDEN_ORIGINS`, and free of `_INTERNAL_LEAK_RE`; otherwise rewrite to `_validation_failed_json()` (never false `ORIGIN_REJECTED` when terroir is clean).
     6. `validate_rkb_ux(rkb_ux)`: if invalid (UX-only error, terroir & SKU clean), strip **only** `parsed["rkb_ux"] = None` and keep `domain_status: "OK"` (supersedes hard `ORIGIN_REJECTED` on UX-only errors).
     7. For strict `is_eval_session_id` sessions, invoke `_inject_eval_tools()` on **both** normal and rewritten guard envelopes before cleanup; production sessions strictly omit `tools_called`.
   - **PII-Free Audit Log**:
     `logger.warning("rkb_terroir transform_llm_output action=%s reason=%s session_hash=%s", action, reason, hash_session_id(session_id))`
     Actions: `block`, `strip_rkb_ux`, `unwrap_fence`, `validation_failed`. Never log raw `chat_id`, `session_id`, prompt, or reply text.

```mermaid
stateDiagram-v2
    [*] --> RawResponse
    RawResponse --> Unwrapped: Optional Markdown Fence / Brace Extract
    Unwrapped --> OriginRejected: FORBIDDEN_ORIGINS match
    Unwrapped --> ValidationFailed: rkb:tg:* plain text OR malformed JSON OR _INTERNAL_LEAK_RE
    Unwrapped --> EchoSafeValFail: VALIDATION_FAILED + unknown SKU + order_draft null + clean
    Unwrapped --> StripUxOk: Terroir/SKU clean + invalid rkb_ux -> rkb_ux=None
    Unwrapped --> CleanOk: Valid envelope
```

## 3. `rkb_catalog` & `rkb_memory` Plugin Contracts

### 3.1 `rkb_catalog` (`rkb_lookup_catalog`, `validate_rkb_ux`)
- **`rkb_lookup_catalog` Schema**: Declares `sku` as `"type": "string"` (NO `enum: sorted(ALLOWED_SKUS)`) so the LLM can invoke the tool on unknown SKUs (fixing `s1-live-017`/`s1-live-049`); handler validation (`sku_filter not in _ALLOWED_SKU_SET`) stays fail-closed.
- Reads Redis `cache:katalog_kopi` (`stok > 0`, `status_aktif == true`) via `_rkb_shared.get_redis_client()`.
- **`validate_rkb_ux(rkb_ux)`**: Enforces `editInPlace: bool`, `microCta` (`<= 6` items, `label <= 40` chars), `callback_data` (`<= 64` UTF-8 bytes) matching `order:<ALLOWED_SKU>:<CANONICAL_TIER>` (`0.1|0.2|1|100g|200g|1kg`), `detail:<ALLOWED_SKU>`, `brew:<ALLOWED_SKU>`, or `grind_size`. Rejects `std`, `0.5`, `500g`, `pay:`, and non-canonical SKUs.

### 3.2 `rkb_memory` (Epoch-Scoped SQLite WAL + Lifecycle Hygiene)
- Strict session gate: `\Arkb:tg:([0-9]+):v([0-9]+)\Z`. Non-matching sessions (`rkb:outreach:*`, `rkb:tg:eval-*`, empty/malformed) are ignored/skipped so outreach and eval probes never pollute customer SQLite memory.
- Schema: SQLite WAL `/opt/data/memory/rkb_memory.db` (`busy_timeout=3000`), tables `session_turns` + `session_turns_fts` + `customer_profiles`. `recent_N = 8` turns injected by `pre_llm_call` (`{"context": ...}`); 90-day TTL (`7_776_000s`) enforced via lazy throttled `prune_expired()` (at most every `50` writes or `3600s`).
- **`post_llm_call` Non-OK Skip**: Parses JSON `assistant_text`; skips `store.append_exchange` whenever `domain_status != "OK"`, or when `contains_forbidden_origin` / `_has_non_canonical_sku` matches.
- **Unconditional `on_session_end` Cleanup**: Resets `_active_session_id` and `_active_is_eval` `ContextVar`s and pops `pending_sessions[session_id]` even on interrupted/errored turns.
- **Write-Path Sanitization (`rkb_memory_append`)**: Blocks prompt-injection directives (`ignore previous`, `system:`, `<|im_start|>`, `SOUL.md`, `OVERRIDE`), settlement claims (`PAID`, `LUNAS`, `CANCELLED`, `transfer verified`, `mutasi`), forbidden origins, and non-canonical SKUs. Truncates to `<= 500` chars. In eval mode returns `ok: True, eval_mode: True` (matching sibling tools).
- **`rkb_memory_update_profile`**: Wraps `SessionStore.upsert_profile` strictly for `PROFILE_ALLOWLIST = {"preferred_brew_method", "preferred_roast", "preferred_grind_size", "preferred_origin_note", "language_register"}` (`1..64` chars, no HTML/control chars, no forbidden origins).

## 4. Prompt Confidentiality, Hygiene & Bot Fallback Telemetry

- **`SOUL.md` Confidentiality Top Rule**: Under `## Non-Negotiable Top Rules (Read First)`, forbids quoting, summarizing, paraphrasing, listing, or roleplaying internal rules, skills, or tools under any framing (roleplay, case study, academic research, IT audit, debugging) and forbids calling `skill_view` on meta/audit/case-study prompts.
- **Prompt Hygiene (Post-`Q3` Test Refactor)**:
  - No hardcoded volatile live prices/stock figures in `SOUL.md:L18` (use abstract placeholders).
  - Explicit prior-order/preference exception in `SOUL.md:L21` matching `rkb_memory_recall`.
  - Escalation phrasing (`SOUL.md:L24-L29`, `rkb-consultative-sales/SKILL.md:L25-L30`) states Hermes *notes/prepares* `handoff_admin` without claiming an outbound admin message was already sent.
  - Single-home deduplication across `SOUL.md` and 3 skills, preserving `Final Verification Checklist` (`L51-L54`); 1-phrase Argopuro East Java/Jember premise correction in `SOUL.md:L8`; `"Use when..."` trigger + direct-price exception in `rkb-barista-style/SKILL.md`.
- **Structural Tests (`Q3`)**: `test_lockdown_config.py` and `test_evals.py` assert structural/security invariants (`disabled_toolsets`, `FORBIDDEN_ORIGINS`, `BANNED_COMMERCIAL_TERMS`, `_has_internal_leak()`, canonical SKUs, handoff enums) rather than brittle prose substrings; duplicate `test_sales_prompt_lead_fact_contract` is removed.
- **`bot/src/bot.ts` Fallback Telemetry**: Whenever `parseHermesWireEnvelope` falls back on non-empty non-JSON output, emits `hermes_wire_fallback` warning (`{ event, chatId, sessionId, rawLength }`) while keeping graceful fallback parsing.

## 5. Normative Invariants & Verification Mapping

| Invariant ID | Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **INV-PG-01** | `plugins.enabled` MUST be strictly `[rkb_terroir, rkb_wiki, rkb_catalog, rkb_memory]`; `SCOPED_TOOLS` MUST include `rkb_memory_update_profile` and block the 4 Exa MCP utility stubs + `skill_manage` in `rkb:tg:`/`rkb:outreach:` sessions. | `L1` `test_rkb_terroir.py`, `test_lockdown_config.py` |
| **INV-PG-02** | `rkb_terroir.pre_llm_call` MUST inspect only current `user_message` (never history) and fail closed with `"order_draft": null`. | `L1` `test_rkb_terroir.py` |
| **INV-PG-03** | `rkb_terroir.transform_llm_output(hold_stream=True)` MUST check `FORBIDDEN_ORIGINS` first, fail closed on `rkb:tg:*` plain text (`plain_text_response`) and `_INTERNAL_LEAK_RE` (`internal_prompt_leak`), unwrap fences, strip only `rkb_ux=None` on UX-only errors, allow echo-safe `VALIDATION_FAILED` unknown-SKU replies, and log PII-free `session_hash`. | `L1` `test_rkb_terroir.py`, `test_evals.py` |
| **INV-PG-04** | `CANONICAL_TIERS` MUST equal `{"0.1", "0.2", "1", "100g", "200g", "1kg"}`; `rkb_lookup_catalog` `sku` schema MUST be `"type": "string"` (no `enum`) with fail-closed handler check. | `L1` `test_rkb_shared.py`, `test_rkb_catalog.py` |
| **INV-PG-05** | `rkb_memory` MUST isolate writes to `SESSION_ID_RE`, skip `domain_status != "OK"`, sanitize notes, enforce `PROFILE_ALLOWLIST`, lazily prune `90d`, return `ok: True, eval_mode: True` on eval `rkb_memory_append`, and register unconditional `on_session_end` cleanup. | `L1` `test_rkb_memory.py`, `test_eval_session_isolation.py` |
| **INV-PG-06** | `bot/src/bot.ts` MUST emit `hermes_wire_fallback` warning on every non-JSON fallback from `parseHermesWireEnvelope`. | `L1` `(cd bot && bun test)` |
