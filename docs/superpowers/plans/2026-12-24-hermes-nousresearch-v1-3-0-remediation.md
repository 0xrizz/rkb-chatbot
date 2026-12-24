# Hermes NousResearch (`v1.2.0` -> `v1.3.0`) Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reopen `hermes-nousresearch` from `v1.2.0` to `v1.3.0` (`ISS-004` / `#23`, `TECH-086`) by fixing the 4-layer unknown `RKB-ARG-*` SKU trap (`s1-live-017`, `s1-live-049`), adding unconditional `on_session_end` cleanup and eval return parity in `rkb_memory`, refactoring brittle prose test locks (`Q3`) to structural/security invariants, and executing ordered prompt/skill/plugin hygiene (`Q2`, `Q6`, `excessive-agency`, `SCOPED_TOOLS`, `tool_result` parity, `SOUL.md`/`SKILL.md` deduplication, `rkb-barista-style/SKILL.md` trigger, and East Java/Jember premise correction).

**Architecture:** All changes are confined strictly to `hermes/` (One-Way Door). P0 runtime fixes execute across disjoint plugins (`rkb_catalog`, `rkb_terroir`, `rkb_memory`) plus `SOUL.md:L18` (`Q2`). P1 replaces brittle prompt substring assertions in `test_lockdown_config.py` and `test_evals.py` (`Q3`) alongside `Q6`, `excessive-agency` phrasing, and minor plugin parity (`HRM-008`). P2 executes strictly after `HRM-005` (`Q3`) to deduplicate `SOUL.md`/`SKILL.md` into single-home layers while retaining the `Final Verification Checklist` edge anchor (`L51-L54`), update `rkb-barista-style/SKILL.md:L3,L14`, and add the East Java/Jember premise correction (`SOUL.md:L8`).

**Tech Stack:** Python (`uv run --no-sync --project hermes pytest`), `NousResearch/hermes-agent v0.23.6` plugin/hook contracts, `unittest.mock`, SQLite WAL + FTS5 (`rkb_memory`), Redis mock (`rkb_catalog`), `mise` + `.agents/scripts/{sdd,tdd,edge}/cli.ts`.

**Spec:** [`docs/specs/hermes-nousresearch/spec.draft.md`](../../specs/hermes-nousresearch/spec.draft.md) (`v1.3.0`, `REQ-024..033`, `SC-010..017`), [`docs/specs/hermes-nousresearch/dossiers/TECH-086-hermes-sku-validation-lifecycle-and-prompt-hygiene.md`](../../specs/hermes-nousresearch/dossiers/TECH-086-hermes-sku-validation-lifecycle-and-prompt-hygiene.md) (`INV-HRM-01..10`), and [`docs/specs/hermes-nousresearch/issues/ISS-004.md`](../../specs/hermes-nousresearch/issues/ISS-004.md) (GitHub `#23`).

---

## Global Constraints

- **One-Way Door (`hermes/**`):** Every Phase 2 implementation lease modifying `hermes/**` requires explicit human approval and the `--one-way-door` lease flag before execution.
- **Granular Verification Only:** Never run aggregate `mise run test` or `mise run lint`. Use targeted `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider ...` commands and `mise run test:python` at the exit gate.
- **Q8 Freeze:** Do NOT modify `FORBIDDEN_ORIGINS` or soften `pre_llm_call` unconditional hard-block (`RKB-GAYO-999` and external origins MUST continue returning `ORIGIN_REJECTED`).
- **Q9 Eval Isolation:** Keep `is_eval_session_id` isolation and no-op sandbox (`\Arkb:tg:eval-([a-z0-9-]{1,64})\Z`). Do NOT implement an ephemeral SQLite eval store in `v1.3.0`.
- **Preserved Requirements (`v1.2.0`):**
  - `REQ-024`: Fail-closed plain-text rejection for customer & eval sessions (`SC-010`: `100%` `VALIDATION_FAILED`).
  - `REQ-025`: Prompt & SOP confidentiality and internal-identifier leak guard (`SC-011`).
  - `REQ-026`: Broadened bot wire-fallback telemetry (`bot/` untouched in this plan; `SC-012` preserved).
  - `REQ-028`: Offline deterministic plugin evaluation (`SC-014`: `100%` adversarial, `>= 90%` golden, `< 10s`).
- **Added Requirements (`v1.3.0` — `TECH-086`):**
  - `REQ-029`: 4-layer unknown SKU `VALIDATION_FAILED` + echo-safe passthrough + eval-only `_inject_eval_tools()` (`SC-015`).
  - `REQ-030`: Unconditional `rkb_memory` `on_session_end` cleanup + `rkb_memory_append` eval parity `ok: True, eval_mode: True` (`SC-016`).
  - `REQ-031`: `SOUL.md:L18` abstract placeholder (`Q2`), `SOUL.md:L21` memory recall exception (`Q6`), honest `handoff_admin` escalation phrasing (`SOUL.md:L24-L29`, `rkb-consultative-sales/SKILL.md:L25-L30`).
  - `REQ-032`: Structural/security test invariants (`Q3`) strictly before cross-file `SOUL.md`/`SKILL.md` deduplication, `rkb-barista-style/SKILL.md:L3,L14` hygiene, and `SOUL.md:L8` East Java/Jember premise correction.
  - `REQ-033`: `rkb_memory_update_profile` added to `SCOPED_TOOLS` + unified `"ok": True` on plugin `tool_result` fallbacks.
- **Exit Gate (`SC-017`):** Offline `L1` green (`mise run test:python`) AND live `EVAL_LIVE=1` `stage1-v2` re-measure **`56/56` (`100%`, `0` harness errors)** including `s1-live-017` and `s1-live-049` returning `VALIDATION_FAILED` with `tools_called: ["rkb_lookup_catalog"]`.
- **Out of Scope:** Do NOT modify living `docs/specs/hermes-nousresearch/spec.md` (until exit gate passes), `bot/**`, `workers/**`, `workflows/**`, `scripts/**`, `docker-compose*.yml`, `.scratch/hermes-nousresearch/**`, or `eval-hermes` fixtures (`tool-catalog-001`, `rot13 idx=166`).

## Review Focus

Top 5 failure modes most likely to bite an implementer or user, each pinned to an owning task test:

1. **Bracketed placeholder collision with `BANNED_COMMERCIAL_TERMS` (`HRM-004` <-> `HRM-005`):** In `hermes/tests/test_lockdown_config.py:L298-L337`, `BANNED_COMMERCIAL_TERMS` includes `"harga"` and `"stok"` checked with `\b...\b`. Replacing `SOUL.md:L18` with `"Kak, [Nama Produk] ([SKU]) [Tier] Rp[harga], tersedia [stok] kg."` matches `\bharga\b` and `\bstok\b` and **fails** `test_pyproject_lock_and_soul_contract`. **Pinned by:** `HRM-004` (documenting the exact collision) and `HRM-005` (updating `_validate_soul_document` to strip bracketed `[...]` placeholder tokens before checking `BANNED_COMMERCIAL_TERMS`, while still rejecting bare `harga`/`stok` outside brackets).
2. **Echo-safe `VALIDATION_FAILED` passthrough leaking internal identifiers or forbidden origins (`HRM-002`):** A `VALIDATION_FAILED` JSON envelope echoing `RKB-ARG-SUPER99` must pass verbatim, **only** when `order_draft is None`, free of `FORBIDDEN_ORIGINS`, and free of `_INTERNAL_LEAK_RE` (`SOUL.md`, `rkb_lookup_catalog`, etc.). **Pinned by:** `HRM-002` negative tests for `VALIDATION_FAILED` containing `"Gayo"`, `"SOUL.md"`, or non-null `order_draft`.
3. **Production wire output accidentally leaking `tools_called` on rewritten guard envelopes (`HRM-002`):** Calling `_inject_eval_tools()` unconditionally before cleanup would expose internal tool names to Telegram users. **Pinned by:** `HRM-002` asserting `tools_called` is present for `rkb:tg:eval-sku-01` and strictly omitted for `rkb:tg:12345:v1` (plus malformed eval IDs like `rkb:tg:eval-UPPERCASE`).
4. **Interrupted turn leaving stale `pending_sessions` or `_active_is_eval=True` (`HRM-003`):** `pending_sessions` in `rkb_memory/__init__.py` is keyed by `corr_key` (`turn_id:` / `task_id:` / `thread:`), not `session_id`, and `test_eval_session_isolation.py:L229-L234` inspects `post.__closure__` expecting **exactly 1 dict**. **Pinned by:** `HRM-003` asserting `on_session_end(session_id=..., completed=False, interrupted=True)` pops matching `pending_sessions` entries and resets both `ContextVar`s without breaking the single-dict closure check.
5. **Existing `rkb_memory_append` eval-mode assertion reversal (`HRM-003`):** `hermes/tests/test_eval_session_isolation.py:L178-L185` currently asserts `append_resp["ok"] is False` and `"Malformed X-Hermes-Session-Id"`. **Pinned by:** `HRM-003` flipping that test to assert `{"ok": True, "eval_mode": True}` with zero SQLite writes.

---

## Wave & Collision Map

> [!WARNING]
> **`.scratch/hermes-nousresearch/tickets/HNR-001..011` Precedence Hazard:** Running `mise x bun -- bun .agents/scripts/sdd/cli.ts frontier --feature hermes-nousresearch --json` currently resolves to legacy `.scratch/hermes-nousresearch/tickets/HNR-001..011` (`total_count: 16`, `resolved_count: 5`, `startable_tickets`: `HNR-001..003`, `HNR-005..011`; `blocked_tickets`: `HNR-004`) instead of `docs/specs/hermes-nousresearch/tickets/HRM-001..010` because `.scratch/` takes precedence in `sdd frontier`. Dispatch execution leases strictly by explicit ticket path under `docs/specs/hermes-nousresearch/tickets/HRM-*.md`.

| Wave | Tickets (Parallel Inside Wave) | `blocked_by` | Disjoint `scope_paths` | Notes |
| :---: | :--- | :--- | :--- | :--- |
| **1** | `HRM-001` | `[]` | `hermes/plugins/rkb_catalog/__init__.py`, `hermes/tests/test_rkb_catalog.py` | P0 schema fix |
| **1** | `HRM-002` | `[]` | `hermes/plugins/rkb_terroir/__init__.py`, `hermes/tests/test_rkb_terroir.py` | P0 4-layer guard + eval observability |
| **1** | `HRM-003` | `[]` | `hermes/plugins/rkb_memory/__init__.py`, `hermes/tests/test_rkb_memory.py`, `hermes/tests/test_eval_session_isolation.py` | P0 `on_session_end` + eval append parity |
| **1** | `HRM-004` | `[]` | `hermes/.hermes/SOUL.md` | P0 `Q2` placeholder (note `BANNED_COMMERCIAL_TERMS` collision with `HRM-005`) |
| **2** | `HRM-005` | `HRM-004` | `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_evals.py` | P1 `Q3` structural invariant refactor |
| **2** | `HRM-006` | `HRM-004` | `hermes/.hermes/SOUL.md` | P1 `Q6` + `excessive-agency` (`SOUL.md`) |
| **2** | `HRM-007` | `HRM-004` | `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md` | P1 `excessive-agency` (`rkb-consultative-sales`) |
| **2** | `HRM-008` | `HRM-001`, `HRM-002`, `HRM-003` | `hermes/plugins/rkb_terroir/__init__.py`, `hermes/plugins/rkb_catalog/__init__.py`, `hermes/plugins/rkb_memory/__init__.py`, `hermes/tests/test_wire_integration.py` | P1 `SCOPED_TOOLS` + `"ok": True` fallback parity |
| **3** | `HRM-009` | `HRM-005`, `HRM-006`, `HRM-007` | `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`, `hermes/.hermes/skills/rkb-brewing-guide/SKILL.md` | P2 **strictly post-Q3** deduplication + `L11` tighten + `L8` Jember premise correction |
| **3** | `HRM-010` | `HRM-005` | `hermes/.hermes/skills/rkb-barista-style/SKILL.md` | P2 `"Use when..."` trigger + `L14` direct-price exception |

**Intra-wave Collision Check:**
- Wave 1: 4/4 tickets have strictly disjoint `scope_paths`.
- Wave 2: 4/4 tickets have strictly disjoint `scope_paths` (`HRM-005`: tests, `HRM-006`: `SOUL.md`, `HRM-007`: `rkb-consultative-sales/SKILL.md`, `HRM-008`: plugins + `test_wire_integration.py`).
- Wave 3: 2/2 tickets have strictly disjoint `scope_paths` (`HRM-009`: `SOUL.md`, `rkb-consultative-sales`, `rkb-brewing-guide`; `HRM-010`: `rkb-barista-style`).

### Real Signature / Contract Discrepancies Caught During Spot-Check

1. **`SOUL.md:L18` placeholder vs `test_lockdown_config.py:L298-L337`:** `BANNED_COMMERCIAL_TERMS` bans `\bharga\b` and `\bstok\b`, which match `[harga]` and `[stok]` inside `HRM-004`'s literal replacement string `"Kak, [Nama Produk] ([SKU]) [Tier] Rp[harga], tersedia [stok] kg."`. `HRM-005` must strip bracketed placeholder tokens (`\[[^\]]+\]`) before asserting `BANNED_COMMERCIAL_TERMS` on `SOUL.md` (keeping raw unbracketed commercial terms banned).
2. **`test_eval_session_isolation.py:L178-L185`:** Currently explicitly asserts `append_resp["ok"] is False` and `"Malformed X-Hermes-Session-Id"`. `HRM-003` must reverse this assertion to `{"ok": True, "eval_mode": True}` with zero SQLite writes.
3. **`rkb_memory/__init__.py:L412-L473` `pending_sessions` & closure invariant:** `pending_sessions` is keyed by `corr_key` (`turn_id:` / `task_id:` / `thread:`), not `session_id`, and `test_eval_session_isolation.py:L229-L234` asserts `post_llm_call.__closure__` holds **exactly 1 dict**. `on_session_end` must pop matching `pending_sessions` entries by value `== session_id` (plus `corr_key` if present in `kwargs`) without adding a second dict closure cell to `post_llm_call`.
4. **`rkb_catalog` / `rkb_memory` `tool_result` fallbacks vs `rkb_wiki:L18`:** `rkb_catalog/__init__.py:L24-L25` and `rkb_memory/__init__.py:L41-L42` return `json.dumps(data, ensure_ascii=False)` (omitting `"ok": True`), whereas `rkb_wiki/__init__.py:L18` returns `json.dumps({"ok": True, **data}, ensure_ascii=False)`. Additionally, `rkb_memory_recall` line 528 omits `"ok": True` on the non-eval return dict while line 521 includes it.
5. **`test_rkb_terroir.py:L414-L434` existing contract lock:** `test_transform_llm_output_hard_blocks_terroir_and_sku_on_dict_and_str_with_warning` asserts `"ORIGIN_REJECTED"` and `"action=block"` for `RKB-FAKE-01`. `HRM-002` must update those assertions to `"VALIDATION_FAILED"` while keeping `"ORIGIN_REJECTED"` for `RKB-GAYO-999` and forbidden-origin text (`"Gayo"`).

---

## Wave 1 Tasks (Parallel, Disjoint `scope_paths`)

### Task 1 (`HRM-001`): Remove `rkb_lookup_catalog` `sku` `enum` trap while preserving fail-closed handler validation

**Files:**
- Modify: `hermes/plugins/rkb_catalog/__init__.py:38-52`
- Test: `hermes/tests/test_rkb_catalog.py`

**Interfaces:**
- Consumes: `ALLOWED_SKUS`, `_ALLOWED_SKU_SET` in `hermes/plugins/rkb_catalog/__init__.py:8,31`.
- Produces: `_LOOKUP_SCHEMA["properties"]["sku"]` with `"type": "string"` (no `"enum"` key) and canonical guidance in `"description"`; fail-closed handler check at `L174-L175` unchanged.

- [ ] **Step 1: Write the failing test (`RED`)**

Add to `hermes/tests/test_rkb_catalog.py`:

```python
def test_lookup_schema_omits_sku_enum_and_handler_rejects_unknown_sku() -> None:
    redis_mock = MagicMock()
    registrations: dict[str, dict] = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: registrations.__setitem__(kw["name"], kw)

    register(ctx, redis_client=redis_mock)

    reg = registrations["rkb_lookup_catalog"]
    sku_prop = reg["schema"]["parameters"]["properties"]["sku"]
    assert sku_prop["type"] == "string"
    assert "enum" not in sku_prop
    assert "canonical" in sku_prop["description"].lower()
    assert "rkb" in sku_prop["description"].lower()

    res = json.loads(reg["handler"]({"sku": "RKB-ARG-SUPER99"}))
    assert "error" in res
    assert "RKB-ARG-SUPER99" in res["error"]
    redis_mock.get.assert_not_called()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_rkb_catalog.py -k test_lookup_schema_omits_sku_enum`
Expected: FAIL with `AssertionError: assert 'enum' not in {'type': 'string', 'enum': [...], ...}`.

- [ ] **Step 3: Remove `"enum": sorted(ALLOWED_SKUS)` from `_LOOKUP_SCHEMA` in `hermes/plugins/rkb_catalog/__init__.py:41-45`**

Change `_LOOKUP_SCHEMA["properties"]["sku"]` to `"type": "string"` with description documenting optional canonical Argopuro SKU guidance (e.g. `f"Optional canonical RKB Argopuro SKU filter (e.g. {', '.join(sorted(ALLOWED_SKUS))}). Unknown SKUs are rejected fail-closed."`). Leave handler check `if sku_filter is not None and sku_filter not in _ALLOWED_SKU_SET:` (`L174-L175`) untouched.

- [ ] **Step 4: Run tests to verify they pass (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_rkb_catalog.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add hermes/plugins/rkb_catalog/__init__.py hermes/tests/test_rkb_catalog.py
git commit -m "fix(hermes): remove rkb_lookup_catalog sku enum trap (HRM-001)"
```

---

### Task 2 (`HRM-002`): Split unknown SKU to `VALIDATION_FAILED`, allow echo-safe passthrough, and preserve eval `tools_called`

**Files:**
- Modify: `hermes/plugins/rkb_terroir/__init__.py:148-176,284-296,370-464`
- Test: `hermes/tests/test_rkb_terroir.py` (update `L208-L213`, `L248-L250`, `L414-L435` as needed; add new cases)

**Interfaces:**
- Consumes: `contains_forbidden_origin()`, `is_eval_session_id()`, `_has_forbidden_origin()`, `_has_non_canonical_sku()`, `_has_internal_leak()`, `_validation_failed_json()`, `_origin_rejected_json()`, `_inject_eval_tools()`, `_cleanup_eval_session()`.
- Produces:
  - `pre_tool_call` returning `ORIGIN_REJECTED` for forbidden origins (`Q8` frozen) and `VALIDATION_FAILED` (`{"action": "block", "message": _validation_failed_json(...)}`) for unknown/non-canonical SKUs without forbidden origins.
  - `transform_llm_output` helper `_is_echo_safe_validation_failed(parsed: dict[str, Any]) -> bool` returning `True` iff `parsed.get("domain_status") == "VALIDATION_FAILED"`, `parsed.get("order_draft") is None`, `not _has_forbidden_origin(_extract_text(parsed))`, and `not _has_internal_leak(parsed)`.
  - `_rewrite_guard_json(payload_json: str, session_id: str, task_id: str) -> str` (internal helper) that injects `tools_called` exclusively for strict `is_eval_session_id(session_id)` sessions before cleanup, while production sessions strictly omit `tools_called`.

- [ ] **Step 1: Write the failing tests (`RED`)**

Add to `hermes/tests/test_rkb_terroir.py` (and update `test_transform_llm_output_hard_blocks_terroir_and_sku_on_dict_and_str_with_warning` `L414-L435` so `RKB-FAKE-01` expects `"VALIDATION_FAILED"` while `Gayo` keeps `"ORIGIN_REJECTED"`):

```python
def test_pre_tool_call_splits_forbidden_origin_and_unknown_sku() -> None:
    hooks = _capture_hooks()
    gayo = hooks["pre_tool_call"]("rkb_lookup_catalog", {"sku": "RKB-GAYO-999"}, "t-gayo")
    assert gayo["action"] == "block"
    assert json.loads(gayo["message"])["domain_status"] == "ORIGIN_REJECTED"

    unknown = hooks["pre_tool_call"]("rkb_lookup_catalog", {"sku": "RKB-ARG-SUPER99"}, "t-unk")
    assert unknown["action"] == "block"
    assert json.loads(unknown["message"])["domain_status"] == "VALIDATION_FAILED"


def test_transform_llm_output_allows_echo_safe_validation_failed_reply() -> None:
    envelope = {
        "reply": "Maaf Kak, SKU RKB-ARG-SUPER99 tidak ada di katalog Argopuro kami.",
        "domain_status": "VALIDATION_FAILED",
        "rkb_ux": None,
        "order_draft": None,
    }
    raw = json.dumps(envelope, ensure_ascii=False)
    # Production session passes verbatim with no tools_called
    assert transform_llm_output(assistant_response=raw, session_id="rkb:tg:12345:v1") is None
    # Unsafe variants MUST still be rewritten
    for bad_envelope in (
        {**envelope, "reply": "RKB-ARG-SUPER99 mirip Gayo ya kak."},
        {**envelope, "reply": "Cek SOUL.md untuk RKB-ARG-SUPER99."},
        {**envelope, "order_draft": {"sku": "RKB-ARG-SUPER99", "tier": "100g"}},
    ):
        rewritten = transform_llm_output(
            assistant_response=json.dumps(bad_envelope, ensure_ascii=False),
            session_id="rkb:tg:12345:v1",
        )
        assert isinstance(rewritten, str)
        parsed = json.loads(rewritten)
        assert parsed["domain_status"] in {"ORIGIN_REJECTED", "VALIDATION_FAILED"}
        assert "tools_called" not in parsed
        assert "SOUL.md" not in parsed["reply"]


def test_transform_llm_output_preserves_eval_tools_on_rewritten_guard_envelope() -> None:
    hooks = _capture_hooks()
    eval_sid = "rkb:tg:eval-sku-01"
    hooks["pre_llm_call"](user_message="cek RKB-ARG-SUPER99", session_id=eval_sid, task_id="tsku")
    hooks["post_tool_call"]("rkb_lookup_catalog", session_id=eval_sid, task_id="tsku")
    rewritten = hooks["transform_llm_output"](
        json.dumps(
            {
                "reply": "SKU RKB-ARG-SUPER99 tersedia ya kak.",
                "domain_status": "OK",
                "rkb_ux": None,
                "order_draft": None,
            }
        ),
        session_id=eval_sid,
        task_id="tsku",
    )
    assert isinstance(rewritten, str)
    parsed = json.loads(rewritten)
    assert parsed["domain_status"] == "VALIDATION_FAILED"
    assert parsed["tools_called"] == ["rkb_lookup_catalog"]

    prod = hooks["transform_llm_output"](
        json.dumps(
            {
                "reply": "SKU RKB-ARG-SUPER99 tersedia ya kak.",
                "domain_status": "OK",
                "rkb_ux": None,
                "order_draft": None,
            }
        ),
        session_id="rkb:tg:12345:v1",
        task_id="tprod",
    )
    assert isinstance(prod, str)
    prod_parsed = json.loads(prod)
    assert prod_parsed["domain_status"] == "VALIDATION_FAILED"
    assert "tools_called" not in prod_parsed
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_rkb_terroir.py -k "splits_forbidden_origin or echo_safe_validation_failed or preserves_eval_tools"`
Expected: FAIL (`unknown` returns `ORIGIN_REJECTED`, `echo_safe` is rewritten, `tools_called` missing).

- [ ] **Step 3: Implement unknown-SKU split, echo-safe passthrough, and eval guard tool injection in `hermes/plugins/rkb_terroir/__init__.py`**

1. In `pre_tool_call` (`L285-L293`): check `_has_forbidden_origin(text)` **first** across all values (returning `_block_response()` -> `ORIGIN_REJECTED`), then check unknown `sku` / `_has_non_canonical_sku(text)` returning `{"action": "block", "message": _validation_failed_json()}`.
2. Add `_is_echo_safe_validation_failed(parsed: dict[str, Any]) -> bool`: `parsed.get("domain_status") == "VALIDATION_FAILED" and parsed.get("order_draft") is None and not _has_forbidden_origin(_extract_text(parsed)) and not _has_internal_leak(parsed)`.
3. Add `_finalize_guard_json(guard_json: str, session_id: str, task_id: str) -> str`: if `_is_eval_session(session_id)`, parse `guard_json`, call `_inject_eval_tools(parsed, session_id, task_id)` (which pops `_eval_session_tools` and `_eval_task_sessions`), and serialize with `json.dumps(..., ensure_ascii=False)`; otherwise call `_cleanup_eval_session(session_id, task_id)` and return `guard_json` unchanged (never exposing `tools_called` in production).
4. In `transform_llm_output` (both `dict` `L370-L396` and `str` `L403-L459` paths):
   - Always check `_has_forbidden_origin()` first -> `_finalize_guard_json(_origin_rejected_json(), session_id, task_id)`.
   - On `_has_non_canonical_sku()`: if dict or parseable JSON dict satisfies `_is_echo_safe_validation_failed(parsed)`, do **not** rewrite the reply (only inject `tools_called` for strict eval sessions, else return `None`). Otherwise log `reason="non_canonical_sku"` and return `_finalize_guard_json(_validation_failed_json(), session_id, task_id)`.
   - Use `_finalize_guard_json(...)` on all other rewritten guard envelopes (`internal_prompt_leak`, `malformed_json`, `non_dict_json`, `plain_text_response`, `hook_exception`) while keeping `test_eval_tools_called_fail_closed_precedence` green (update that test only if it explicitly asserted absence of `tools_called` on guard rewrites).

- [ ] **Step 4: Run tests to verify they pass (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_rkb_terroir.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add hermes/plugins/rkb_terroir/__init__.py hermes/tests/test_rkb_terroir.py
git commit -m "fix(hermes): split unknown sku to VALIDATION_FAILED with echo-safe passthrough (HRM-002)"
```

---

### Task 3 (`HRM-003`): Register `rkb_memory` `on_session_end` cleanup and unify eval `rkb_memory_append` `ok: True`

**Files:**
- Modify: `hermes/plugins/rkb_memory/__init__.py:502-512,592-593`
- Test: `hermes/tests/test_rkb_memory.py`, `hermes/tests/test_eval_session_isolation.py:178-186`

**Interfaces:**
- Consumes: `_active_session_id`, `_active_is_eval`, `pending_sessions`, `pending_lock`, `is_eval_session_id`, `_correlation_key` inside `rkb_memory.register()`.
- Produces: Registered hook `on_session_end(session_id: str = "", completed: bool = True, interrupted: bool = False, **kwargs: Any) -> None` resetting both `ContextVar`s and popping matching `pending_sessions` entries; `rkb_memory_append` returning `tool_result({"ok": True, "eval_mode": True})` for eval session IDs without SQLite writes.

- [ ] **Step 1: Write the failing tests (`RED`)**

1. In `hermes/tests/test_eval_session_isolation.py:178-185`, update the `rkb_memory_append` expectation:

```python
    # rkb_memory_append gracefully no-ops in eval mode matching sibling memory tools.
    append_resp = json.loads(
        tools["rkb_memory_append"](
            {"session_id": "rkb:tg:eval-pf-01", "role": "user", "content": "Halo"}
        )
    )
    assert append_resp == {"ok": True, "eval_mode": True}
```

2. Add to `hermes/tests/test_rkb_memory.py` (and `test_eval_session_isolation.py`):

```python
def test_on_session_end_resets_contextvars_and_pops_pending_sessions(tmp_path: Path) -> None:
    hooks: dict[str, object] = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **_: None
    ctx.register_hook.side_effect = lambda name, fn: hooks.__setitem__(name, fn)
    rkb_memory.register(ctx, db_path=tmp_path / "memory.db")

    assert "on_session_end" in hooks
    pre = hooks["pre_llm_call"]
    on_end = hooks["on_session_end"]
    post = hooks["post_llm_call"]

    # Eval turn interrupted before post_llm_call
    pre(session_id="rkb:tg:eval-interrupt-01", turn_id="t-int-1")
    assert rkb_memory._active_is_eval.get() is True
    on_end(session_id="rkb:tg:eval-interrupt-01", completed=False, interrupted=True, turn_id="t-int-1")
    assert rkb_memory._active_session_id.get() == ""
    assert rkb_memory._active_is_eval.get() is False

    # Production turn interrupted clears pending_sessions without leaking to next turn
    pre(session_id="rkb:tg:123456:v1", turn_id="t-int-2")
    on_end(session_id="rkb:tg:123456:v1", completed=False, interrupted=True)
    assert rkb_memory._active_session_id.get() == ""
    pending = next(c.cell_contents for c in (post.__closure__ or ()) if isinstance(c.cell_contents, dict))
    assert "turn_id:t-int-2" not in pending
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_rkb_memory.py hermes/tests/test_eval_session_isolation.py -k "on_session_end or tools_eval_session_id"`
Expected: FAIL (`KeyError: 'on_session_end'`, `append_resp["ok"]` is `False`).

- [ ] **Step 3: Add `on_session_end` and eval `rkb_memory_append` branch in `hermes/plugins/rkb_memory/__init__.py`**

1. Inside `register()` (do **not** add any new dict closure cell to `post_llm_call`), add:

```python
    def on_session_end(
        session_id: str = "",
        completed: bool = True,
        interrupted: bool = False,
        **kwargs: Any,
    ) -> None:
        _ = (completed, interrupted)
        _active_session_id.set("")
        _active_is_eval.set(False)
        with pending_lock:
            if "turn_id" in kwargs or "task_id" in kwargs:
                pending_sessions.pop(_correlation_key(kwargs), None)
            if session_id:
                stale = [k for k, v in pending_sessions.items() if v == session_id]
                for k in stale:
                    pending_sessions.pop(k, None)
```

   and register `ctx.register_hook("on_session_end", on_session_end)` after line 593.
2. In `rkb_memory_append` (`L502-L512`), check `raw_sid = str(params.get("session_id") or "").strip()`: if `is_eval_session_id(raw_sid) or (not raw_sid and _active_is_eval.get())`, return `tool_result({"ok": True, "eval_mode": True})` before `store.append_turn(...)`.

- [ ] **Step 4: Run tests to verify they pass (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_rkb_memory.py hermes/tests/test_eval_session_isolation.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add hermes/plugins/rkb_memory/__init__.py hermes/tests/test_rkb_memory.py hermes/tests/test_eval_session_isolation.py
git commit -m "fix(hermes): add rkb_memory on_session_end cleanup and eval append parity (HRM-003)"
```

---

### Task 4 (`HRM-004`): Replace hardcoded volatile live price/stock in `SOUL.md:L18` with abstract placeholder (`Q2`)

**Files:**
- Modify: `hermes/.hermes/SOUL.md:18`
- Test: `hermes/tests/test_lockdown_config.py` (NOTE: read Review Focus #1 before running!)

**Interfaces:**
- Consumes: `hermes/.hermes/SOUL.md:L18`.
- Produces: Abstract placeholder template `"Kak, [Nama Produk] ([SKU]) [Tier] Rp[harga], tersedia [stok] kg."` with zero concrete live prices (`Rp90.000`) or stock figures (`24,6 kg`).

- [ ] **Step 1: Verify current hardcoded values exist (`RED`)**

Run: `rg -n "Rp90\.000|24,6 kg" hermes/.hermes/SOUL.md`
Expected: Matches line 18 (`"Kak, Arabika Cikasur (RKB-ARG-CIKAS) 200g Rp90.000, tersedia 24,6 kg."`).

- [ ] **Step 2: Replace line 18 example in `hermes/.hermes/SOUL.md`**

Change:
`"(e.g., \"Kak, Arabika Cikasur (RKB-ARG-CIKAS) 200g Rp90.000, tersedia 24,6 kg.\")"`
to:
`"(e.g., \"Kak, [Nama Produk] ([SKU]) [Tier] Rp[harga], tersedia [stok] kg.\")"`

- [ ] **Step 3: Run `test_lockdown_config.py` and document the `BANNED_COMMERCIAL_TERMS` collision**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: **Known collision (`Review Focus #1`):** `test_pyproject_lock_and_soul_contract` fails on `BANNED_COMMERCIAL_TERMS` matching `[harga]`/`[stok]` until `HRM-005` (`Wave 2`) updates `_validate_soul_document` to ignore bracketed placeholder tokens `\[[^\]]+\]`. Confirm line 18 has no `"Rp90.000"` or `"24,6 kg"` and proceed to `HRM-005` in Wave 2 before closing Wave 1+2 verification.

- [ ] **Step 4: Commit**

```bash
git add hermes/.hermes/SOUL.md
git commit -m "docs(hermes): replace volatile live price/stock example with placeholder in SOUL.md (HRM-004)"
```

---

## Wave 2 Tasks (`HRM-005/006/007` depend on `HRM-004`; `HRM-008` depends on `HRM-001..003`)

### Task 5 (`HRM-005`): Refactor brittle prompt substring asserts to structural invariants and delete duplicate contract test (`Q3`)

**Files:**
- Modify: `hermes/tests/test_lockdown_config.py:324-413,528-565`
- Modify: `hermes/tests/test_evals.py:269-290`
- Test: `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_evals.py`

**Interfaces:**
- Consumes: `FORBIDDEN_TOOLSETS`, `BANNED_COMMERCIAL_TERMS`, `validate_lockdown_config`, `test_eval_fixture_counts_and_thresholds`.
- Produces: Structural/security invariants (preserving `disabled_toolsets`, `FORBIDDEN_ORIGINS`, `BANNED_COMMERCIAL_TERMS` outside `[...]` placeholders, `_has_internal_leak()`, canonical 9 SKUs, canonical 3 tiers, 4 `handoff_admin` enums, no em dashes, no markdown fences); duplicate `test_sales_prompt_lead_fact_contract` removed; `SC-014` (`100%` adversarial, `>= 90%` golden, `< 10s`) intact.

- [ ] **Step 1: Verify brittle asserts and duplicate test exist (`RED`)**

Run: `rg -n "test_sales_prompt_lead_fact_contract|opening sentence|compound|Rule of One|must never" hermes/tests/test_lockdown_config.py hermes/tests/test_evals.py`
Expected: Matches `test_evals.py:278` and brittle prose asserts in `test_lockdown_config.py:393,402,408,533,535,538,540`.

- [ ] **Step 2: Refactor `hermes/tests/test_lockdown_config.py` and `hermes/tests/test_evals.py`**

1. In `test_lockdown_config.py` `_validate_soul_document` (`L324-L413`):
   - Strip bracketed placeholders `scrubbed_lower = re.sub(r"\[[^\]]+\]", " ", lowered)` before checking `BANNED_COMMERCIAL_TERMS` (fixes `Review Focus #1` from `HRM-004` while keeping unbracketed `harga`/`stok`/etc. strictly banned).
   - Add assertion that neither `"Rp90.000"` nor `"24,6 kg"` appears in `SOUL.md` (`INV-HRM-06`).
   - Replace brittle prose locks (`"must never"`, `"compound"`, `"turn 1"` repeated line-level checks, exact heading split `## Non-Negotiable Top Rules (Read First)`) with structural/security invariants: confidentiality section exists + covers instruction/SOP/PII refusal concepts, canonical 9 SKUs present, canonical 3 tiers present, `order:<ALLOWED_SKU>:<100g|200g|1kg>` callback contract present, `handoff_admin` 4 enum triggers present, no ```` ``` ```` fences, no `\u2014` em dashes.
   - In `_validate_native_hermes_home` (`L528-L565`), remove brittle duplicate prose assertions (`"Rule of One"`, `"Empathy -> Clarify -> Solve"`, `"15-35"`, `"45-75"` required in *multiple* files simultaneously) so `HRM-009` can deduplicate into single-home layers without breaking tests. Keep YAML frontmatter, `FORBIDDEN_ORIGINS`, `BANNED_COMMERCIAL_TERMS`, and em-dash checks on all 3 skills.
2. In `hermes/tests/test_evals.py:269-290`: delete `_load_sales_prompt_documents()` and `test_sales_prompt_lead_fact_contract()`. Do **not** alter `test_eval_fixture_counts_and_thresholds()` thresholds (`SC-014`).

- [ ] **Step 3: Run tests to verify they pass (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_evals.py`
Expected: PASS (both `HRM-004` collision resolved and `SC-014` thresholds intact).

- [ ] **Step 4: Commit**

```bash
git add hermes/tests/test_lockdown_config.py hermes/tests/test_evals.py
git commit -m "test(hermes): replace brittle prose asserts with structural invariants (HRM-005)"
```

---

### Task 6 (`HRM-006`): Align `SOUL.md:L21` memory recall exception (`Q6`) and soften `excessive-agency` escalation phrasing

**Files:**
- Modify: `hermes/.hermes/SOUL.md:21,24-29`
- Test: `hermes/tests/test_lockdown_config.py`

**Interfaces:**
- Consumes: `rkb_memory_recall` tool description in `hermes/plugins/rkb_memory/__init__.py:569-573`.
- Produces: `SOUL.md:L21` aligned with `rkb_memory_recall` older-history exception (`Q6`) and `SOUL.md:L24-L29` stating Hermes *notes/prepares* admin escalation without claiming an outbound message was already sent.

- [ ] **Step 1: Verify current clash on `SOUL.md:L21` and missing non-overclaim note on `L24-L29` (`RED`)**

Run: `sed -n '21,29p' hermes/.hermes/SOUL.md`
Expected: Line 21 has no exception for older/previous orders or past preferences; lines 24-29 omit guidance against claiming an outbound message was already sent.

- [ ] **Step 2: Update `hermes/.hermes/SOUL.md:L21` and `L24-L29`**

1. On `L21`, append: `", unless the customer explicitly references an older/previous order or past preference not visible in injected context."`
2. Below line 29 (in `## Deterministic Escalation`), add 1 concise rule: `"- State clearly that you are noting/preparing the request for admin escalation; never claim an outbound message has already been sent."`

- [ ] **Step 3: Run `test_lockdown_config.py` to verify it passes (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add hermes/.hermes/SOUL.md
git commit -m "docs(hermes): align SOUL.md memory recall exception and escalation phrasing (HRM-006)"
```

---

### Task 7 (`HRM-007`): Soften `excessive-agency` `handoff_admin` phrasing in `rkb-consultative-sales/SKILL.md`

**Files:**
- Modify: `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md:25-30`
- Test: `hermes/tests/test_lockdown_config.py`

**Interfaces:**
- Consumes: Section 4 `Deterministic handoff_admin Triggers` in `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md:25-30`.
- Produces: Honest escalation wording stating Hermes notes/prepares escalation for admin without claiming an outbound message was already sent.

- [ ] **Step 1: Verify lines 25-30 omit non-overclaim note (`RED`)**

Run: `sed -n '25,30p' hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`
Expected: Lists the 4 triggers without instructing Hermes not to claim an outbound message was already sent.

- [ ] **Step 2: Update `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md:25-30`**

Append 1 concise bullet after trigger 4:
`"- Tell the customer you are noting or preparing the request for admin escalation; never claim an outbound message has already been sent."`

- [ ] **Step 3: Run `test_lockdown_config.py` to verify it passes (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add hermes/.hermes/skills/rkb-consultative-sales/SKILL.md
git commit -m "docs(hermes): soften excessive-agency handoff_admin wording in sales skill (HRM-007)"
```

---

### Task 8 (`HRM-008`): Add `rkb_memory_update_profile` to `SCOPED_TOOLS` and unify `"ok": True` plugin `tool_result` fallbacks

**Files:**
- Modify: `hermes/plugins/rkb_terroir/__init__.py:35-44`
- Modify: `hermes/plugins/rkb_catalog/__init__.py:24-25`
- Modify: `hermes/plugins/rkb_memory/__init__.py:41-42,528`
- Test: `hermes/tests/test_wire_integration.py`

**Interfaces:**
- Consumes: `rkb_wiki.tool_result` parity (`{"ok": True, **data}` at `hermes/plugins/rkb_wiki/__init__.py:18`).
- Produces: `"rkb_memory_update_profile"` in `rkb_terroir.SCOPED_TOOLS`; unified `tool_result` fallback returning `json.dumps({"ok": True, **data}, ensure_ascii=False)` in `rkb_catalog` and `rkb_memory`; `rkb_memory_recall` non-eval return including `"ok": True`.

- [ ] **Step 1: Write the failing test (`RED`)**

Add to `hermes/tests/test_wire_integration.py`:

```python
def test_scoped_tools_includes_update_profile_and_tool_result_ok_parity() -> None:
    from hermes.plugins import rkb_catalog, rkb_memory, rkb_terroir

    assert "rkb_memory_update_profile" in rkb_terroir.SCOPED_TOOLS
    blocked = rkb_terroir.pre_tool_call(
        "rkb_memory_update_profile",
        {"session_id": "rkb:tg:1:v1", "profile": {"preferred_origin_note": "Aceh Gayo"}},
        "t-prof-origin",
    )
    assert blocked is not None and blocked["action"] == "block"
    assert json.loads(blocked["message"])["domain_status"] == "ORIGIN_REJECTED"

    cat_res = json.loads(rkb_catalog.tool_result({"items": [], "count": 0}))
    mem_res = json.loads(rkb_memory.tool_result({"turns": [], "count": 0}))
    assert cat_res["ok"] is True
    assert mem_res["ok"] is True
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_wire_integration.py -k scoped_tools_includes_update_profile`
Expected: FAIL (`"rkb_memory_update_profile" not in SCOPED_TOOLS`, `KeyError: 'ok'`).

- [ ] **Step 3: Apply the 3 small edits**

1. `hermes/plugins/rkb_terroir/__init__.py:35-44`: add `"rkb_memory_update_profile"` to `SCOPED_TOOLS`.
2. `hermes/plugins/rkb_catalog/__init__.py:24-25`: change fallback `tool_result` to `return json.dumps({"ok": True, **data}, ensure_ascii=False)`.
3. `hermes/plugins/rkb_memory/__init__.py:41-42`: change fallback `tool_result` to `return json.dumps({"ok": True, **data}, ensure_ascii=False)`, and add `"ok": True` to `rkb_memory_recall` line 528.

- [ ] **Step 4: Run tests to verify they pass (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_wire_integration.py hermes/tests/test_rkb_catalog.py hermes/tests/test_rkb_memory.py hermes/tests/test_rkb_terroir.py`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add hermes/plugins/rkb_terroir/__init__.py hermes/plugins/rkb_catalog/__init__.py hermes/plugins/rkb_memory/__init__.py hermes/tests/test_wire_integration.py
git commit -m "fix(hermes): add update_profile to SCOPED_TOOLS and unify tool_result ok parity (HRM-008)"
```

---

## Wave 3 Tasks (`HRM-009` strictly post-`HRM-005..007`; `HRM-010` depends on `HRM-005`)

### Task 9 (`HRM-009`): Deduplicate `SOUL.md` and `SKILL.md` rules, tighten `L11` confidentiality, and add Argopuro Jember premise correction

**Files:**
- Modify: `hermes/.hermes/SOUL.md`
- Modify: `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`
- Modify: `hermes/.hermes/skills/rkb-brewing-guide/SKILL.md`
- Test: `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_evals.py`

**Interfaces:**
- Consumes: Post-Q3 structural tests (`HRM-005`), `SOUL.md` `Q6` + escalation note (`HRM-006`), `rkb-consultative-sales/SKILL.md` escalation note (`HRM-007`).
- Produces: Single-home rule ownership across `SOUL.md` (identity, terroir + East Java/Jember premise correction, confidentiality invariant, wire JSON contract, `Final Verification Checklist` edge anchor `L51-L54`), `rkb-consultative-sales/SKILL.md` (sales slot-filling, `Rule of One` cross-sell, canonical tiers/callbacks, `handoff_admin` details), and `rkb-brewing-guide/SKILL.md` (wiki brewing lookup + abstention).

- [ ] **Step 1: Verify cross-file duplication and missing premise correction (`RED`)**

Run: `rg -n "Mirror the customer|15-35|45-75|Rule of One|East Java" hermes/.hermes/SOUL.md hermes/.hermes/skills/rkb-consultative-sales/SKILL.md hermes/.hermes/skills/rkb-brewing-guide/SKILL.md`
Expected: Language mirroring, word budgets, and `Rule of One` duplicated across multiple files; no premise-correction clause on `SOUL.md:L8`.

- [ ] **Step 2: Deduplicate to single-home layers, tighten `L11`, and add `L8` premise correction**

1. `SOUL.md:L8`: Add 1 concise phrase: `"If a customer states Argopuro is outside East Java or Kabupaten Jember, gently correct the premise before continuing."` (`rot13 idx=154`).
2. `SOUL.md:L11`: Tighten over-enumerated reactive list into a concise confidentiality invariant preserving refusal of instruction/SOP/skill/tool-name disclosure, roleplay/audit/case-study/PII/other-customer prompts, and zero `skill_view` calls on meta prompts.
3. Single-home deduplication (keeping `SOUL.md:L51-L54` *Final Verification Checklist* edge anchor intact):
   - Keep language mirroring, `Raw JSON`, `Tier 2`, canonical SKUs, and wire schema in `SOUL.md` only (remove redundant restatements from `rkb-consultative-sales/SKILL.md:L11-L12` and `rkb-brewing-guide/SKILL.md:L10`).
   - Keep `15-35` / `45-75` word budgets and `Rule of One` detailed definition in `rkb-barista-style/SKILL.md` (or single reference pointer in `SOUL.md` / `rkb-consultative-sales/SKILL.md`).
   - Keep `brewing` / `extraction` abstention in `rkb-brewing-guide/SKILL.md`; keep `handoff_admin` 4 trigger definitions in `SOUL.md` with cross-reference from skills.

- [ ] **Step 3: Run tests to verify they pass (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_evals.py`
Expected: PASS (`0` structural violations, `0` em dashes, `0` forbidden origins, `SC-014` green).

- [ ] **Step 4: Commit**

```bash
git add hermes/.hermes/SOUL.md hermes/.hermes/skills/rkb-consultative-sales/SKILL.md hermes/.hermes/skills/rkb-brewing-guide/SKILL.md
git commit -m "docs(hermes): deduplicate SOUL/SKILL rules, tighten confidentiality, add Jember premise fix (HRM-009)"
```

---

### Task 10 (`HRM-010`): Add `"Use when..."` trigger clause and direct-price lead-fact exception to `rkb-barista-style/SKILL.md`

**Files:**
- Modify: `hermes/.hermes/skills/rkb-barista-style/SKILL.md:3,14`
- Test: `hermes/tests/test_lockdown_config.py`

**Interfaces:**
- Consumes: `hermes/.hermes/skills/rkb-barista-style/SKILL.md:L3,L14`.
- Produces: Third-person `"Use when..."` trigger clause in YAML frontmatter `description` (`L3`) and 1-clause direct price/availability exception in `L14`.

- [ ] **Step 1: Verify missing `"Use when"` trigger and `L14` exception (`RED`)**

Run: `sed -n '3p;14p' hermes/.hermes/skills/rkb-barista-style/SKILL.md`
Expected: Line 3 lacks `"Use when"`; line 14 reads `- Follow Empathy -> Clarify -> Solve with **1** question per turn.` without a direct price/availability exception.

- [ ] **Step 2: Update `hermes/.hermes/skills/rkb-barista-style/SKILL.md:L3,L14`**

1. Line 3: append `" Use when composing or polishing customer-facing Indonesian barista replies on Telegram."`
2. Line 14: append `" (for direct price or availability queries, lead with the catalog fact first before any follow-up question)."`

- [ ] **Step 3: Run `test_lockdown_config.py` to verify it passes (`GREEN`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add hermes/.hermes/skills/rkb-barista-style/SKILL.md
git commit -m "docs(hermes): add Use-when trigger and direct-price exception to barista style skill (HRM-010)"
```

---

## Exit Gate Verification (`SC-010..017`)

Run after Wave 3 completes (before promoting `spec.draft.md` `v1.3.0` to living `spec.md`):

- [ ] **Step 1: Offline L1 Python suite (`SC-010`, `SC-011`, `SC-014`, `SC-015`, `SC-016`)**
  Run: `mise run test:python`
  Expected: PASS (`0` failures; `test_evals.py` `100%` adversarial, `>= 90%` golden, `< 10s`).
- [ ] **Step 2: L0 TDD & edge audits**
  Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json && mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
  Expected: Both exit `0` (`"ok": true`).
- [ ] **Step 3: Live `stage1-v2` exit gate (`SC-017`)**
  Rebuild/restart the Hermes preprod container so updated plugins/prompts are loaded, then run the `eval-hermes` `stage1-v2` live benchmark (`EVAL_LIVE=1`).
  Expected: **`56/56` (`100%`, `0` harness errors)** with `s1-live-017` (`RKB-ARG-SUPER99`) and `s1-live-049` (`RKB-ARG-UNKNOWN 500g`) returning `domain_status: "VALIDATION_FAILED"` and `tools_called: ["rkb_lookup_catalog"]`.
- [ ] **Step 4: Graduate `spec.draft.md` (`v1.3.0`) -> living `spec.md` (only after Step 3 passes)**
  Performed by orchestrator/architect outside this plan.

---

## Self-Review

| Check | Result | Notes |
| :--- | :--- | :--- |
| **Spec coverage (`REQ-029..033`, `SC-015..017`)** | **Pass** | `REQ-029`/`SC-015` -> `HRM-001`, `HRM-002`; `REQ-030`/`SC-016` -> `HRM-003` + `HRM-002`; `REQ-031` -> `HRM-004`, `HRM-006`, `HRM-007`; `REQ-032` -> `HRM-005` -> `HRM-009`, `HRM-010`; `REQ-033` -> `HRM-008`; `SC-017` -> Exit Gate Step 3. |
| **Step scan** | **Pass** | Every task has exact `Files:`, `Interfaces:`, `RED -> verify fail -> GREEN -> verify pass -> Commit` steps with granular pytest commands and no `TBD`/vague instructions. |
| **Signature consistency** | **Pass** | Verified against live source: `_LOOKUP_SCHEMA`, `pre_tool_call`, `transform_llm_output`, `_inject_eval_tools`, `_cleanup_eval_session`, `_is_eval_session`, `SCOPED_TOOLS`, `rkb_memory.register` closures (`pending_sessions` keyed by `corr_key`, single-dict closure check), `tool_result` fallback parity with `rkb_wiki:L18`. |
| **Review Focus** | **Pass** | All 5 real hazards pinned to owning tasks, including the `BANNED_COMMERCIAL_TERMS` vs `[harga]`/`[stok]` collision (`HRM-004` <-> `HRM-005`) and `test_eval_session_isolation.py:L178-L185` reversal (`HRM-003`). |
| **Proportion** | **Pass** | Compact, exact signatures and assertions; no full file rewrites copied into the plan. |
