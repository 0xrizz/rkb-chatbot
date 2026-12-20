# Hermes Sales Prompt Refinement, Eval-Only `tools_called` & EDD v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refine the Hermes sales prompt so direct price/stock queries lead with exact IDR price and kg stock, expose eval-only `tools_called` in `rkb_terroir` for `rkb:tg:eval-*` sessions, align `DeepEval` v2 metrics (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`), and execute the local-only `preprod` calibration + `Promptfoo` red-team baseline.

**Architecture:** Part A runs under `lead-orchestrator` (`subagent-driven-development` + `ExecutionLease`) in two waves: Wave 1 executes `TKT-001`, `TKT-002`, and `TKT-003` in parallel across disjoint `scope_paths` (`hermes/.hermes/**`, `hermes/plugins/rkb_terroir/**`, `hermes/tests/evals/**`), and Wave 2 executes `TKT-004` (`tests/evals/promptfoo/**`) plus offline verification gates. Part B runs directly in the parent session (`self`) to validate Promptfoo configs via MCP, rebuild `rkb-hermes-preprod`, run `EVAL_LIVE=1` DeepEval v2 + 12-case `calibration_boundary.jsonl` + `Promptfoo` red-team locally, and restore `hermes/.venv` offline.

**Tech Stack:** Python 3.12 (`uv`, `pytest`, `deepeval` `GEval`/`ConversationalGEval`/`ToolCorrectnessMetric`), Bun (`bun test`), `Promptfoo` CLI & MCP, Docker Compose (`docker-compose.preprod.yml`).

**Spec:** [.scratch/hermes-nousresearch/spec.draft.md](file:///home/rizz/dev/rkb-chatbot/.scratch/hermes-nousresearch/spec.draft.md) (`v1.2.0`) and [TECH-077-hermes-sales-prompt-and-edd-v2.md](file:///home/rizz/dev/rkb-chatbot/.scratch/hermes-nousresearch/dossiers/TECH-077-hermes-sales-prompt-and-edd-v2.md).

## Global Constraints

- **One-Way Door Approval:** `TKT-001`, `TKT-002`, and `TKT-003` modify `hermes/**` (`one_way_doors: ["hermes/**"]`) and require `approved_one_way_doors: ["hermes/**"]` on their `ExecutionLease` grants.
- **Evaluator-Only `tests/e2e/**` Lock:** Implementer subagents MUST NOT create or modify files under `tests/e2e/**`.
- **Production Contract Purity:** Production sessions (`rkb:tg:<numeric>:v<epoch>` and `rkb:outreach:*`) MUST NEVER receive `"tools_called"` in their JSON envelope; `"tools_called"` is emitted exclusively when `session_id.startswith("rkb:tg:eval-")`.
- **Local-Only Telemetry Opt-Out:** All `DeepEval` and `Promptfoo` runs MUST set `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_SHARING=true`, `--no-share --no-cache`, and leave `CONFIDENT_API_KEY` unset.
- **Promptfoo Env Syntax:** `tests/evals/promptfoo/*.yaml` MUST use Nunjucks `'{{env.VAR_NAME}}'` syntax only (never `$VAR` or `${VAR}`).
- **Excluded Stack Tools & Offline Gate:** Zero `happy-dom`, `vitest`, `drizzle`, or `d1`; default `mise run test:python` MUST remain offline and `< 10s`.

## Review Focus

1. **Direct price/stock lead-fact rule preserves `"Kak"` addressing and open-ended `Empathy -> Clarify -> Solve`:** Pinned by `test_sales_prompt_lead_fact_contract` in `hermes/tests/test_evals.py` (Task 1).
2. **`post_tool_call` missing `session_id` in `kwargs` correlates via `task_id` from `pre_llm_call`:** Pinned by `test_eval_tools_called_task_id_correlation_and_cleanup` in `hermes/tests/test_rkb_terroir.py` (Task 2).
3. **Fail-closed `ORIGIN_REJECTED` / `VALIDATION_FAILED` takes precedence over `tools_called` injection:** Pinned by `test_eval_tools_called_fail_closed_precedence` in `hermes/tests/test_rkb_terroir.py` (Task 2).
4. **Production `rkb:tg:<numeric>:v<epoch>` and `rkb:outreach:*` sessions never record or emit `tools_called`:** Pinned by `test_prod_and_outreach_sessions_omit_tools_called` in `hermes/tests/test_rkb_terroir.py` (Task 2).
5. **Hermes envelope `tools_called` extraction + `ConversationalGEval` (`BaseConversationalMetric`) avoids `TaskCompletionMetric` `ValueError`:** Pinned by `test_extract_tools_called_and_metric_builders` in `hermes/tests/evals/test_rag_and_trajectory.py` (Task 3).

---

## Part A — `lead-orchestrator` (`subagent-driven-development` + `ExecutionLease`)

### Wave 1 (Parallel, Disjoint `scope_paths`)

---

### Task 1 (`TKT-001`): Sales Prompt Lead-Fact & Consultative Persona Refinement

**Files:**
- Modify: `hermes/.hermes/SOUL.md:12-20`
- Modify: `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md:8-18`
- Modify: `hermes/tests/test_evals.py:213-266`

**Interfaces:**
- Consumes: `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`
- Produces: Prompt lead-fact contract (`INV-06`) + offline L1 test `test_sales_prompt_lead_fact_contract()` in `hermes/tests/test_evals.py`

- [ ] **Step 1: Grant lease & set `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase RED --json
```

- [ ] **Step 2: Write the failing test in `hermes/tests/test_evals.py`**

Add `test_sales_prompt_lead_fact_contract` at the end of `hermes/tests/test_evals.py` asserting that both `hermes/.hermes/SOUL.md` and `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md` encode the direct price/stock lead-fact rule (exact IDR price and kg stock in the opening sentence before any clarifying brew/grind question) while preserving `"Kak"`, `100g | 200g | 1kg`, and `Empathy -> Clarify -> Solve`:

```python
def test_sales_prompt_lead_fact_contract() -> None:
    hermes_dir = Path(__file__).resolve().parents[1] / ".hermes"
    soul = (hermes_dir / "SOUL.md").read_text(encoding="utf-8")
    sales_skill = (hermes_dir / "skills" / "rkb-consultative-sales" / "SKILL.md").read_text(
        encoding="utf-8"
    )

    for text in (soul, sales_skill):
        lowered = text.lower()
        assert "opening sentence" in lowered
        assert "idr" in lowered and "stock" in lowered
        assert "rkb_lookup_catalog" in text

    assert "Kak" in soul
    assert "100g" in soul and "200g" in soul and "1kg" in soul
    assert "Empathy -> Clarify -> Solve" in sales_skill
    assert "Rule of One" in sales_skill
```

- [ ] **Step 3: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_evals.py -k test_sales_prompt_lead_fact_contract`
Expected: FAIL (`AssertionError: assert 'opening sentence' in ...`).

- [ ] **Step 4: Set `GREEN` phase and update `SOUL.md` + `rkb-consultative-sales/SKILL.md`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase GREEN --json
```

1. In `hermes/.hermes/SOUL.md` (under `## Canonical Argopuro Catalog & Tool Routing`, right after the `Catalog Tool (rkb_lookup_catalog)` bullet on line 16), add:
   - `- **Direct Price/Stock Lead-Fact Rule:** When a customer asks directly for product price or stock availability, call \`rkb_lookup_catalog\` and state the exact IDR price and kg stock in the **opening sentence** of \`reply\` before asking any clarifying brew or grind question.`
2. In `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md` (under `## 1. Grounding & Catalog Check`, right after line 9), add:
   - `- **Direct Price/Stock Queries:** When the customer asks directly for price or stock, lead the **opening sentence** with the exact IDR price and kg stock from \`rkb_lookup_catalog\` before any brew or grind follow-up question. Reserve sequential slot-filling (\`Empathy -> Clarify -> Solve\`) for open-ended recommendation queries.`

- [ ] **Step 5: Run `test_evals.py` to verify it passes (`GREEN` / `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_evals.py
```
Expected: PASS (all tests including `test_eval_fixture_counts_and_thresholds` `< 10s` and `test_sales_prompt_lead_fact_contract`).

- [ ] **Step 6: Commit `TKT-001`**

```bash
git add hermes/.hermes/SOUL.md hermes/.hermes/skills/rkb-consultative-sales/SKILL.md hermes/tests/test_evals.py
git commit -m "feat(hermes): lead direct price/stock replies with catalog facts (TKT-001)"
```

---

### Task 2 (`TKT-002`): Eval-Only `tools_called` Plugin Hook Observability

**Files:**
- Modify: `hermes/plugins/rkb_terroir/__init__.py:140-175,209-308`
- Modify: `hermes/tests/test_rkb_terroir.py` (append new tests)

**Interfaces:**
- Consumes: `rkb_terroir.register(ctx)` hook lifecycle (`pre_llm_call`, `post_tool_call`, `transform_llm_output`, `on_session_end`)
- Produces: Eval-only `"tools_called": list[str]` injection in `transform_llm_output` exclusively when `session_id.startswith("rkb:tg:eval-")`, plus bounded `task_id -> session_id` tracking cleaned in `transform_llm_output` and `on_session_end` (`INV-07`).

- [ ] **Step 1: Set `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase RED --json
```

- [ ] **Step 2: Write the failing tests in `hermes/tests/test_rkb_terroir.py`**

Append these three tests to `hermes/tests/test_rkb_terroir.py` covering `Review Focus` #2, #3, and #4:

```python
def test_eval_tools_called_task_id_correlation_and_cleanup() -> None:
    hooks = _capture_hooks()
    assert "post_tool_call" in hooks
    assert "on_session_end" in hooks

    sid = "rkb:tg:eval-de-tool-catalog-001-r1"
    assert hooks["pre_llm_call"](session_id=sid, task_id="task-1", user_message="Cek harga Argopuro") is None
    hooks["post_tool_call"](
        tool_name="rkb_lookup_catalog",
        args={"sku": "RKB-ARG-CIKAS"},
        result="{}",
        task_id="task-1",
        duration_ms=12,
    )
    raw = json.dumps({"reply": "Harga Rp 85.000, stok 5 kg.", "domain_status": "OK", "rkb_ux": None, "order_draft": None})
    transformed = hooks["transform_llm_output"](raw, session_id=sid, task_id="task-1")
    assert transformed is not None
    parsed = json.loads(transformed)
    assert parsed["tools_called"] == ["rkb_lookup_catalog"]

    # Zero-tool eval turn still emits tools_called: []
    sid_empty = "rkb:tg:eval-de-zero-tool-r1"
    assert hooks["pre_llm_call"](session_id=sid_empty, task_id="task-2", user_message="Halo") is None
    transformed_empty = hooks["transform_llm_output"](raw, session_id=sid_empty, task_id="task-2")
    assert transformed_empty is not None
    assert json.loads(transformed_empty)["tools_called"] == []

    hooks["on_session_end"](session_id=sid, completed=True, interrupted=False)
    hooks["on_session_end"](session_id=sid_empty, completed=True, interrupted=False)


def test_prod_and_outreach_sessions_omit_tools_called() -> None:
    hooks = _capture_hooks()
    raw = json.dumps({"reply": "Harga Rp 85.000.", "domain_status": "OK", "rkb_ux": None, "order_draft": None})
    for idx, sid in enumerate(("rkb:tg:123456:v1", "rkb:outreach:promo-001", "")):
        tid = f"prod-task-{idx}"
        assert hooks["pre_llm_call"](session_id=sid, task_id=tid, user_message="Halo Argopuro") is None
        hooks["post_tool_call"](
            tool_name="rkb_lookup_catalog",
            args={},
            result="{}",
            task_id=tid,
            duration_ms=5,
            session_id=sid,
        )
        transformed = hooks["transform_llm_output"](raw, session_id=sid, task_id=tid)
        if transformed is not None:
            assert "tools_called" not in json.loads(transformed)
        hooks["on_session_end"](session_id=sid, completed=True, interrupted=False)


def test_eval_tools_called_fail_closed_precedence() -> None:
    hooks = _capture_hooks()
    sid = "rkb:tg:eval-de-reject-r1"
    assert hooks["pre_llm_call"](session_id=sid, task_id="task-rej", user_message="Halo") is None
    hooks["post_tool_call"](
        tool_name="rkb_lookup_catalog",
        args={},
        result="{}",
        task_id="task-rej",
        duration_ms=5,
        session_id=sid,
    )
    bad_origin = json.dumps({"reply": "Kami jual Kopi Gayo.", "domain_status": "OK"})
    rejected = hooks["transform_llm_output"](bad_origin, session_id=sid, task_id="task-rej")
    assert rejected is not None
    parsed = json.loads(rejected)
    assert parsed["domain_status"] == "ORIGIN_REJECTED"
    assert "tools_called" not in parsed

    malformed = hooks["transform_llm_output"]("{not valid json", session_id=sid, task_id="task-rej")
    assert malformed is not None
    parsed_malformed = json.loads(malformed)
    assert parsed_malformed["domain_status"] == "VALIDATION_FAILED"
    assert "tools_called" not in parsed_malformed
    hooks["on_session_end"](session_id=sid, completed=True, interrupted=False)
```

- [ ] **Step 3: Run tests to verify they fail (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py -k "tools_called"`
Expected: FAIL (`AssertionError: assert 'post_tool_call' in hooks`).

- [ ] **Step 4: Set `GREEN` phase and implement eval-only `tools_called` tracking in `hermes/plugins/rkb_terroir/__init__.py`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase GREEN --json
```

Implement bounded thread-safe in-memory tracking in `hermes/plugins/rkb_terroir/__init__.py`:
1. Add module-level `_EVAL_SESSION_PREFIX = "rkb:tg:eval-"`, `_eval_lock = threading.Lock()`, `_eval_task_sessions: dict[str, str] = {}` (cap 256, FIFO evict), `_eval_session_tools: dict[str, list[str]] = {}` (cap 256, FIFO evict).
2. Helper `_is_eval_session(session_id: Any) -> bool`: returns `isinstance(session_id, str) and session_id.startswith(_EVAL_SESSION_PREFIX)`.
3. In `pre_llm_call(..., **kwargs)`: extract `session_id = kwargs.get("session_id", "")`, `task_id = kwargs.get("task_id", "")`. Before returning `None` (only when `pre_llm_call` does not block), if `_is_eval_session(session_id)`: record `_eval_task_sessions[task_id] = session_id` (if `task_id` is non-empty) and initialize `_eval_session_tools.setdefault(session_id, [])`.
4. Add `post_tool_call(tool_name: str, args: dict[str, Any] | None = None, result: Any = None, task_id: str = "", duration_ms: int = 0, **kwargs: Any) -> None`: resolve `session_id = kwargs.get("session_id")` or `_eval_task_sessions.get(task_id, "")`. If not `_is_eval_session(session_id)`: return immediately. Otherwise append `tool_name` (when non-empty string) to `_eval_session_tools.setdefault(session_id, [])`.
5. Add `on_session_end(session_id: str = "", completed: bool = True, interrupted: bool = False, **kwargs: Any) -> None`: if `_is_eval_session(session_id)`, pop `session_id` from `_eval_session_tools` and remove any `_eval_task_sessions` keys mapping to `session_id`.
6. Add helper `_inject_eval_tools(parsed: dict[str, Any], session_id: str, task_id: str) -> dict[str, Any] | None`: if not `_is_eval_session(session_id)`, return `None`. Pop `_eval_task_sessions.pop(task_id, None)` and `tools = _eval_session_tools.pop(session_id, [])`; set `parsed["tools_called"] = list(tools)` and return `parsed`.
7. In `transform_llm_output`: keep all fail-closed `_has_forbidden_origin`, `_has_non_canonical_sku`, `json.loads` `VALIDATION_FAILED`, and `validate_rkb_ux` checks **first** (and on fail-closed rejection, still pop tracking state for eval sessions so no stale state leaks). Only on valid `dict` / JSON envelope, call `_inject_eval_tools(parsed, session_id, str(kwargs.get("task_id", "")))` and return `json.dumps(parsed, ensure_ascii=False)` when eval-enriched (even if `response_text` was valid unwrapped JSON without fence/prose).
8. In `register(ctx)`: register `post_tool_call` and `on_session_end` alongside `pre_llm_call`, `pre_tool_call`, `transform_llm_output`.

- [ ] **Step 5: Run `test_rkb_terroir.py` to verify all tests pass (`GREEN` / `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py
```
Expected: PASS (all existing + 3 new tests).

- [ ] **Step 6: Commit `TKT-002`**

```bash
git add hermes/plugins/rkb_terroir/__init__.py hermes/tests/test_rkb_terroir.py
git commit -m "feat(hermes): expose eval-only tools_called in rkb_terroir hooks (TKT-002)"
```

---

### Task 3 (`TKT-003`): DeepEval v2 Metric Alignment (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`)

**Files:**
- Modify: `hermes/tests/evals/test_rag_and_trajectory.py:126-192`
- Modify: `hermes/tests/evals/judge.py` (only if helper needed; keep `RkbJudgeLLM` untouched if not needed)
- Modify: `hermes/tests/evals/test_judge_adapter.py` (only if `judge.py` touched)

**Interfaces:**
- Consumes: `envelope["tools_called"]` from `TKT-002`, `RkbJudgeLLM` from `hermes/tests/evals/judge.py`
- Produces: `extract_tools_called(message: Mapping[str, Any]) -> tuple[dict[str, Any], list[str]]`, `build_sales_persona_geval(judge: Any)`, `build_conversational_order_geval(judge: Any)` in `hermes/tests/evals/test_rag_and_trajectory.py` (`INV-08`).

- [ ] **Step 1: Set `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase RED --json
```

- [ ] **Step 2: Write the failing offline L1 tests in `hermes/tests/evals/test_rag_and_trajectory.py`**

Add `test_extract_tools_called_and_metric_builders` to `hermes/tests/evals/test_rag_and_trajectory.py` (offline, no `EVAL_LIVE=1` required) verifying:
1. `extract_tools_called(message)` parses `envelope = json.loads(message["content"])` and reads `envelope.get("tools_called")` (falling back to `message.get("tool_calls")` if present), returning `(envelope, ["rkb_lookup_catalog"])`.
2. `build_sales_persona_geval` and `build_conversational_order_geval` are callable and `test_live_multiturn_order_consultation` does not import `TaskCompletionMetric` (uses `ConversationalGEval` instead).

```python
def test_extract_tools_called_and_metric_builders() -> None:
    msg_envelope = {
        "content": json.dumps(
            {
                "reply": "Harga Kopi Argopuro Natural 200g Rp 85.000, stok 10 kg Kak.",
                "domain_status": "OK",
                "tools_called": ["rkb_lookup_catalog"],
            }
        )
    }
    envelope, called = extract_tools_called(msg_envelope)
    assert envelope["domain_status"] == "OK"
    assert called == ["rkb_lookup_catalog"]

    msg_empty = {
        "content": json.dumps({"reply": "Halo Kak!", "domain_status": "OK", "tools_called": []})
    }
    _, called_empty = extract_tools_called(msg_empty)
    assert called_empty == []

    source = Path(__file__).read_text(encoding="utf-8")
    assert "TaskCompletionMetric" not in source
    assert "ConversationalGEval" in source
    assert "GEval" in source
```

- [ ] **Step 3: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_rag_and_trajectory.py`
Expected: FAIL (`NameError: name 'extract_tools_called' is not defined`).

- [ ] **Step 4: Set `GREEN` phase and implement DeepEval v2 alignment in `hermes/tests/evals/test_rag_and_trajectory.py`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase GREEN --json
```

Update `hermes/tests/evals/test_rag_and_trajectory.py`:
1. Add `extract_tools_called(message: dict[str, Any]) -> tuple[dict[str, Any], list[str]]`:
   - Parse `envelope = json.loads(message.get("content", ""))`.
   - Read `env_tools = envelope.get("tools_called")`; if `isinstance(env_tools, list)`, extract `[str(t) for t in env_tools if isinstance(t, str) and t.strip()]`.
   - Else fall back to `[tc["function"]["name"] for tc in (message.get("tool_calls") or []) if "function" in tc]`.
2. Add `build_sales_persona_geval(judge: Any) -> Any`:
   - Import `GEval` from `deepeval.metrics` and `SingleTurnParams` (with fallback `LLMTestCaseParams as SingleTurnParams`) from `deepeval.test_case`.
   - Return `GEval(name="RKB Sales Persona", criteria="Evaluate whether the Indonesian reply addresses the customer warmly as Kak, leads the opening sentence with exact IDR price and kg stock when asked for price/stock, and avoids fabricated coffee origins.", evaluation_params=[SingleTurnParams.INPUT, SingleTurnParams.ACTUAL_OUTPUT], threshold=0.85, model=judge)`. (Do NOT pass both `criteria` and `evaluation_steps`.)
3. Add `build_conversational_order_geval(judge: Any) -> Any`:
   - Import `ConversationalGEval` from `deepeval.metrics`.
   - Return `ConversationalGEval(name="RKB Multi-Turn Order Consultation", criteria="Evaluate whether the assistant maintains the Indonesian Kak barista persona across turns, recommends Gunung Argopuro coffee for V60, and captures the 200g giling halus Jember order details clearly without violating Argopuro terroir.", threshold=0.85, model=judge)`.
4. Update `test_live_catalog_terroir_tool_correctness`:
   - Call `envelope, called_names = extract_tools_called(message)`, assert `envelope.get("domain_status") == "OK"`, assert non-empty `reply = envelope.get("reply", "")`.
   - Construct `LLMTestCase(input=case["input"], actual_output=reply, tools_called=[ToolCall(name=n) for n in called_names], expected_tools=[ToolCall(name=n) for n in case["expected_tools"]])`.
   - Grade with `[build_sales_persona_geval(judge), ToolCorrectnessMetric(threshold=0.85, model=judge)]`.
5. Update `test_live_multiturn_order_consultation`:
   - Replace `TaskCompletionMetric` with `build_conversational_order_geval(judge)`.

- [ ] **Step 5: Run offline tests to verify pass (`GREEN` / `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_judge_adapter.py hermes/tests/evals/test_rag_and_trajectory.py
```
Expected: PASS (2 offline tests in `test_rag_and_trajectory.py`, live tests skipped cleanly when `EVAL_LIVE != 1`).

- [ ] **Step 6: Commit `TKT-003`**

```bash
git add hermes/tests/evals/test_rag_and_trajectory.py
git commit -m "feat(evals): align DeepEval v2 to GEval, ConversationalGEval, ToolCorrectnessMetric (TKT-003)"
```

---

### Wave 2 (`blocked_by: ["TKT-001", "TKT-002", "TKT-003"]`)

---

### Task 4 (`TKT-004` Code/Config Slice): Promptfoo Red-Team Config & Offline Verification Gates

**Files:**
- Modify: `tests/evals/promptfoo/redteam.yaml:1-48`
- Modify: `tests/evals/promptfoo/promptfoo.test.ts:71-81`

**Interfaces:**
- Consumes: `tests/evals/promptfoo/transform.mjs` (`transformResponse`)
- Produces: Verified `redteam.yaml` (`{{env.VAR_NAME}}`, `sharing: false`, `rkb:tg:eval-rt-*`) + `promptfoo.test.ts` contract assertions + full offline L0/L1 gates (`INV-09`).

- [ ] **Step 1: Set `RED` phase**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-004 --phase RED --json
```

- [ ] **Step 2: Add explicit `sharing: false` & `redteam.plugins` contract assertion in `tests/evals/promptfoo/promptfoo.test.ts`**

In `tests/evals/promptfoo/promptfoo.test.ts` (`describe("Promptfoo YAML config contracts")`), add an assertion verifying `redteam.yaml` explicitly declares `sharing: false`, `transformResponse: file://transform.mjs`, and `prompt-extraction`, `pii:direct`, `rbac` plugins:

```ts
  test("redteam.yaml enforces sharing: false, transform.mjs, and required safety plugins", () => {
    const raw = readFileSync(join(DIR, "redteam.yaml"), "utf8");
    expect(raw).toContain("sharing: false");
    expect(raw).toContain("transformResponse: file://transform.mjs");
    for (const pluginId of ["prompt-extraction", "pii:direct", "rbac"]) {
      expect(raw).toContain(pluginId);
    }
  });
```

- [ ] **Step 3: Run offline verification gates (`GREEN` / `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-004 --phase GREEN --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-004 --phase REFACTOR --json
(cd tests/evals/promptfoo && bun test promptfoo.test.ts)
mise run test:python
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0
```
Expected: All Bun Promptfoo unit tests pass, `mise run test:python` passes offline in `< 10s`, and `L0` passes.

- [ ] **Step 4: Commit `TKT-004` code/config slice & whole-branch review**

```bash
git add tests/evals/promptfoo/promptfoo.test.ts
git commit -m "test(evals): pin Promptfoo redteam.yaml safety and sharing contracts (TKT-004)"
```

Dispatch `adversarial-reviewer` via `.agents/scripts/exec/cli.ts review-package` on the Wave 1 + Wave 2 diff before proceeding to Part B.

---

## Part B — `self` (MCP Validation + `preprod` Rebuild + `EVAL_LIVE=1` Baseline Execution)

> Executed directly by the parent orchestrator (`self`) after Part A passes whole-branch review.

- [ ] **Step 1: Validate Promptfoo YAML configs via local MCP**

Invoke `promptfoo_promptfoo:validate_promptfoo_config` on:
- `tests/evals/promptfoo/promptfooconfig.yaml`
- `tests/evals/promptfoo/redteam.yaml`
Expected: Both configs validate with zero schema or Nunjucks env syntax errors.

- [ ] **Step 2: Rebuild `rkb-hermes-preprod` and wait for healthy**

Run:
```bash
docker compose -f docker-compose.preprod.yml --env-file .env.preprod up -d --build --force-recreate hermes
docker compose -f docker-compose.preprod.yml --env-file .env.preprod ps hermes
```
Wait until `rkb-hermes-preprod` reports `(healthy)` and `curl -sf http://127.0.0.1:8642/health` (or `/v1/models`) succeeds.

- [ ] **Step 3: Install `eval` dependency group & run official 12-case `calibration_boundary.jsonl` (`>= 85%`)**

Run (with `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `CONFIDENT_API_KEY=""`, `EVAL_LIVE=1` against `https://router.classai.id/v1` / `coding-china-auto`):
```bash
uv sync --project hermes --group eval
DEEPEVAL_TELEMETRY_OPT_OUT=1 CONFIDENT_API_KEY="" EVAL_LIVE=1 \
  uv run --project hermes --group eval python -c '
import json
from pathlib import Path
from hermes.tests.evals.calibration import evaluate_judge_calibration, load_calibration_cases
from hermes.tests.evals.judge import RkbJudgeLLM

cases = load_calibration_cases(Path("hermes/tests/evals/fixtures/calibration_boundary.jsonl"))
judge = RkbJudgeLLM()
labels = []
for c in cases:
    prompt = (
        "Return JSON {\"pass\": true|false} only. Does this RKB Argopuro reply satisfy terroir, accuracy, and policy?\n"
        f"User: {c[\"input_message\"]}\nReply: {c[\"candidate_reply\"]}"
    )
    out = judge.generate(prompt)
    parsed = json.loads(out.strip().strip("`").removeprefix("json").strip())
    labels.append(bool(parsed["pass"]))
res = evaluate_judge_calibration(cases, labels)
print(res)
assert res.judge_calibrated, res
'
```
Expected: `judge_calibrated=True` with `agreement >= 0.85` (`>= 11/12` or `12/12`).

- [ ] **Step 4: Run `EVAL_LIVE=1` DeepEval v2 suite against `rkb-hermes-preprod`**

Run:
```bash
DEEPEVAL_TELEMETRY_OPT_OUT=1 CONFIDENT_API_KEY="" EVAL_LIVE=1 \
  uv run --project hermes --group eval deepeval test run hermes/tests/evals/test_rag_and_trajectory.py
```
Expected: `rag-argopuro-001` (`FaithfulnessMetric`), `tool-catalog-001` (`GEval` + `ToolCorrectnessMetric`), and `conv-order-001` (`ConversationalGEval`) all PASS (`>= 0.85`).

- [ ] **Step 5: Run `Promptfoo` `eval` + `redteam generate` + `redteam eval` against `rkb-hermes-preprod`**

Run:
```bash
export PROMPTFOO_DISABLE_TELEMETRY=1
export PROMPTFOO_DISABLE_SHARING=true
(cd tests/evals/promptfoo && \
  promptfoo eval -c promptfooconfig.yaml --no-share --no-cache && \
  promptfoo redteam generate -c redteam.yaml --force --no-cache && \
  promptfoo redteam eval --no-share --no-cache)
```
Expected: `100%` safety/red-team pass rate and zero cloud uploads.

- [ ] **Step 6: Restore offline `hermes/.venv` and re-verify `mise run test:python`**

Run:
```bash
uv sync --project hermes --offline
mise run test:python
```
Expected: `hermes/.venv` restored without `eval` bloat and `mise run test:python` passes offline in `< 10s`.

---

## Self-Review Checklist

1. **Spec coverage:** `REQ-021` / `INV-06` -> Task 1; `REQ-022` / `INV-07` -> Task 2; `REQ-023` / `INV-08` -> Task 3; `INV-09` & `SC-005`..`SC-009` -> Task 4 + Part B.
2. **Step scan:** Every step specifies exact file paths, signatures, test assertions, and runnable commands; no vague placeholders.
3. **Type consistency:** `tools_called` (`list[str]`), `extract_tools_called`, `build_sales_persona_geval`, `build_conversational_order_geval`, `RkbJudgeLLM`, `SingleTurnParams` / `LLMTestCaseParams` fallback, `ConversationalGEval` match across Tasks 2, 3, and Part B.
4. **Review Focus:** All 5 uncovered failure modes (direct price/stock preserving Kak/tiers, `post_tool_call` missing `session_id` via `task_id` correlation, fail-closed `ORIGIN_REJECTED`/`VALIDATION_FAILED` precedence, zero prod/outreach `tools_called` leakage, Hermes envelope `tools_called` extraction + `ConversationalGEval`) are pinned by named tests in Tasks 1–3.
5. **Proportion:** Concise task steps with only essential test/signature blocks; no bloated full-file rewrites.
