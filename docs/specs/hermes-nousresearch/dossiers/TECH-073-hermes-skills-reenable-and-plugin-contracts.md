---
id: TECH-073
title: "Hermes Skills Runtime Re-enablement (TECH-062 Revision) & Plugin Contract Sync"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-10"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-002"
  - "TKT-004"
  - "TKT-005"
supersedes:
  - "TECH-062 (skills in disabled_toolsets and max_turns: 3)"
---

# TECH-073: Hermes `skills` Runtime Re-enablement (`TECH-062` Revision) & Plugin Contract Sync

> **[One-Way Door Approval Required]**: Modifies `hermes/**` (`hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/plugins/rkb_terroir/**`, `hermes/plugins/rkb_memory/**`, `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_rkb_memory.py`, `hermes/README.md`). Approved via `/grilling` (`Q3`, `Q4`, `Q6` locked `2026-12-10`).

## 1. Context, Scope & Non-Goals

- **Context**: `TECH-062` disabled the `skills` toolset and capped `agent.max_turns: 3`, preventing Hermes from loading focused SOPs via `skill_view` / `skills_list`. Meanwhile, `rkb_terroir/plugin.yaml` omits `transform_llm_output`, `hermes/README.md:12` lists 11 instead of 12 disabled toolsets, and `SessionStore.upsert_profile` (`PROFILE_ALLOWLIST`) is not exposed as a tool.
- **Non-Goals**: Do not re-enable `terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, or `session_search`. Do not raise `run_budget_seconds` above `28` (`TECH-070` invariant).

## 2. Architecture Decisions

1. **Re-enable `skills` Toolset & Raise `max_turns` to `5`**:
   - Remove `skills` from `agent.disabled_toolsets` in `hermes/config.yaml` and byte-identical `hermes/.hermes/config.yaml` (leaving 11 disabled toolsets).
   - Raise `agent.max_turns` from `3` to `5` (`run_budget_seconds: 28` unchanged) to give `skill_view` + parallel domain tools sufficient turn headroom.
   - Update `hermes/tests/test_lockdown_config.py` (`FORBIDDEN_TOOLSETS`, `max_turns == 5`, `len(disabled_toolsets) == 11`, and remove the `\bskills\b` ban in `SOUL.md` if `SOUL.md` references skill routing).
   - Sync `hermes/README.md:12` to accurately state the 11 disabled toolsets.
2. **Fail-Closed `skill_manage` Guard in `rkb_terroir.pre_tool_call`**:
   - In `hermes/plugins/rkb_terroir/__init__.py`, inspect `tool_name == "skill_manage"` in `pre_tool_call`.
   - When `session_id` (from context/kwargs) starts with `rkb:tg:` or `rkb:outreach:`, block `skill_manage` fail-closed (`{"action": "block", "message": "skill_manage_blocked_in_customer_session"}`).
   - Outside live customer conversations (e.g., maintenance/CLI/admin session without `rkb:tg:` / `rkb:outreach:` prefix), allow `skill_manage`.
   - Sync `hermes/plugins/rkb_terroir/plugin.yaml` `hooks` list to include `transform_llm_output`.
3. **Expose `rkb_memory_update_profile` Tool**:
   - In `hermes/plugins/rkb_memory/__init__.py` and `plugin.yaml`, register `rkb_memory_update_profile` wrapping `SessionStore.upsert_profile(session_id, profile)` for `PROFILE_ALLOWLIST` (`preferred_brew_method`, `preferred_roast`, `preferred_grind_size`, `preferred_origin_note`, `language_register`).
   - Enforce existing fail-closed validation (string type, no HTML, control-char strip, `1..64` chars, `contains_forbidden_origin` check).

## 3. Verification

- `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_terroir.py hermes/tests/test_rkb_memory.py`
