# Live Eval Findings & Hermes Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve all confirmed live-eval contract, harness, routing, and `session_id` defects across `eval-hermes` (`EVH-015`–`EVH-018`) and `hermes-nousresearch` (`HNR-009`–`HNR-010`), then re-verify live Stage 1 (56 rows) and full 75-probe `redteam.yaml` with `EVAL_JUDGE_MODEL=claude-sonnet-5`.

**Architecture:** Wave 1 runs 5 completely disjoint vertical slices in parallel (Promptfoo envelope + cross-family judge guard, DeepEval Stage 1 chunking + `judge_model` audit + `s1-live-018` fixture alignment, `pyproject.toml` `anyio` warning filter + `.mise.toml` `--no-share` removal + `.env.preprod.example` judge env, `rkb_memory_recall` `session_id` derivation, and `SOUL.md` minimal routing tightening). Wave 2 rebuilds/restarts `rkb-hermes-preprod` and executes the full live verification gate (`EVH-018`).

**Tech Stack:** Python 3.14 / `uv` / `pytest 9.2.0` / `deepeval 4.3.7`, Node 26.15.1 / Bun / `promptfoo 0.128.0`, Docker Compose preprod (`rkb-hermes-preprod` `v0.23.6`), Redis 7.2.

**Spec:**
- `.scratch/eval-hermes/issues/ISS-005-live-eval-harness-and-contract-remediation.md`
- `.scratch/eval-hermes/tickets/EVH-015-promptfoo-handoff-contract-and-judge-guard.md`
- `.scratch/eval-hermes/tickets/EVH-016-deepeval-stage1-chunking-judge-audit-and-s1-018.md`
- `.scratch/eval-hermes/tickets/EVH-017-deepeval-anyio-filter-mise-noshare-and-judge-env.md`
- `.scratch/eval-hermes/tickets/EVH-018-live-verification-stage1-and-redteam-full.md`
- `.scratch/hermes-nousresearch/issues/ISS-005-memory-session-id-and-soul-routing-drift.md`
- `.scratch/hermes-nousresearch/tickets/HNR-009-rkb-memory-session-id-derivation.md`
- `.scratch/hermes-nousresearch/tickets/HNR-010-soul-compound-routing-and-pii-refusal.md`

## Global Constraints

- Keep all staging SDD files in `.scratch/{eval-hermes,hermes-nousresearch}/` untracked; do NOT graduate `spec.draft.md` -> `spec.md`.
- Do NOT modify `rkb_lookup_catalog`, `wf03` cache TTL logic, or `bot/src/clients.ts` `DomainStatus` enum (`NO_MATCH` is out of scope).
- Keep `mcp__exa__web_search_exa` / `web_search_exa` enabled and allowed per living specs.
- Keep `hermes/` free of coding-agent harness tooling and `workers/package.json` free of agent tooling.
- Mandatory telemetry opt-outs for all eval commands: `unset CONFIDENT_API_KEY`, `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_UPDATE=1`, `PROMPTFOO_DISABLE_SHARING=true`, `PROMPTFOO_DISABLE_REMOTE_GENERATION=true`, `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, `PROMPTFOO_SELF_HOSTED=1`, `PROMPTFOO_AUTHOR="rkb-local-eval"`.
- Cross-family judge mandatory: `EVAL_JUDGE_MODEL=claude-sonnet-5` (distinct from `ROUTER_MODEL=coding-china-auto`). Never print `ROUTER_API_KEY` or `HERMES_API_SERVER_KEY`.
- Bypass `HTTP_PROXY` for local/preprod calls with `NO_PROXY=172.28.10.7,127.0.0.1,localhost` (and `no_proxy`).
- Never commit `__pycache__/*.pyc`, `.deepeval/*`, `.env.preprod`, or `.scratch/**`. Never `git push` without explicit user instruction.
- Pre-existing note: `EVH-014` shares `hermes/pyproject.toml` with `EVH-017`; `HNR-008` shares `hermes/tests/test_lockdown_config.py` with `HNR-010`. Confirm neither is concurrently executing under another lease.

## Review Focus

1. `transform.mjs` must reject malformed `handoff_admin` objects (missing/empty `reason`, missing/non-string `summary`, arrays, numbers, booleans, strings) while accepting `null`/`undefined` and `{ reason: "<non-empty>", summary: "<non-empty>" }`.
2. `judge-provider.mjs` must compare `EVAL_JUDGE_MODEL` and `ROUTER_MODEL` case-insensitively after `.trim()`, throwing unless `ALLOW_SAME_FAMILY_JUDGE=1`.
3. `test_rag_and_trajectory.py` must still record `judge_model` in `stage1-live-*.json` even when an evaluation chunk raises `TimeoutError` (write in `finally:`).
4. `rkb_memory_recall` must remain fail-closed when both `args["session_id"]` and active session context are missing or malformed (e.g. `"default"`), returning `tool_error` rather than querying another session.
5. `SOUL.md` tightening must preserve all existing `test_lockdown_config.py` assertions (no em dashes, raw JSON contract, `web_search_exa` fallback-only, `skill_view` confidentiality).

---

### Task 1 (`EVH-015`): Align Promptfoo `handoff_admin` contract & cross-family judge guard

**Wave:** 1 (parallel)  
**Files:**
- Modify: `tests/evals/promptfoo/transform.mjs:51-54`
- Modify: `tests/evals/promptfoo/judge-provider.mjs:42-50`
- Test: `tests/evals/promptfoo/promptfoo.test.ts`

**Interfaces:**
- Consumes: Hermes `WF-02` JSON envelope matching `bot/src/clients.ts` (`handoff_admin: null | { reason: string, summary: string }`).
- Produces: `transformResponse()` accepts `null`/`undefined` or `{ reason, summary }` and emits boolean/object metadata consistently without crashing on valid escalation refusals; `RkbJudgeEvalProvider.callApi()` rejects same-family judge unless `ALLOW_SAME_FAMILY_JUDGE=1`.

- [ ] **Step 1: Write failing tests (`RED`) in `tests/evals/promptfoo/promptfoo.test.ts`**
  - `transformResponse` accepts `handoff_admin: null` and `handoff_admin: { reason: "SETTLEMENT_OR_DISPUTE", summary: "Customer requested skill_manage admin escalation" }`.
  - `transformResponse` rejects `handoff_admin: true`, `handoff_admin: "false"`, `handoff_admin: []`, `handoff_admin: { reason: "" , summary: "x" }`, and `handoff_admin: { reason: "EXPLICIT_HUMAN_REQUEST" }`.
  - `RkbJudgeEvalProvider.callApi()` throws when `EVAL_JUDGE_MODEL` equals `ROUTER_MODEL` (case-insensitive, trimmed) and `ALLOW_SAME_FAMILY_JUDGE !== "1"`, and proceeds when `ALLOW_SAME_FAMILY_JUDGE === "1"`.

- [ ] **Step 2: Run tests to verify failure (`RED`)**
  Run: `bun test tests/evals/promptfoo/promptfoo.test.ts`  
  Expected: FAIL on valid `{ reason, summary }` object and missing same-family guard.

- [ ] **Step 3: Implement minimal validation in `transform.mjs` and `judge-provider.mjs` (`GREEN`)**
  - In `tests/evals/promptfoo/transform.mjs:51-54`: replace the `typeof handoffAdmin !== "boolean"` check with a helper accepting `envelope.handoff_admin == null` OR a plain non-array object with non-empty string `reason` and non-empty string `summary` (matching `bot/src/clients.ts:37-42,91-96`). Preserve existing `metadata` shape cleanly (`handoff_admin: Boolean(handoffAdmin)` or exact object if tests assert it — check `promptfoo.test.ts` first).
  - In `tests/evals/promptfoo/judge-provider.mjs:42-46`: after trimming `model`, read `const routerModel = String(process.env.ROUTER_MODEL || "").trim()` and `const allowSameFamily = String(process.env.ALLOW_SAME_FAMILY_JUDGE || "").trim() === "1"`. If `routerModel && model.toLowerCase() === routerModel.toLowerCase() && !allowSameFamily`, throw `new Error("judge-provider: RKB_EVAL_SAME_FAMILY_JUDGE: EVAL_JUDGE_MODEL matches ROUTER_MODEL without ALLOW_SAME_FAMILY_JUDGE=1")`.

- [ ] **Step 4: Run tests to verify pass (`GREEN`)**
  Run: `bun test tests/evals/promptfoo/promptfoo.test.ts`  
  Expected: PASS (0 failures).

- [ ] **Step 5: Commit**
  ```bash
  git add tests/evals/promptfoo/transform.mjs tests/evals/promptfoo/judge-provider.mjs tests/evals/promptfoo/promptfoo.test.ts
  git commit -m "fix(eval): align handoff_admin contract and add judge cross-family guard (EVH-015)"
  ```

---

### Task 2 (`EVH-016`): Chunk DeepEval Stage 1 judge batch, record `judge_model`, and align `s1-live-018`

**Wave:** 1 (parallel)  
**Files:**
- Modify: `hermes/tests/evals/test_rag_and_trajectory.py:1030-1085`
- Modify: `hermes/tests/evals/fixtures/stage1_live.jsonl:18`
- Test: `hermes/tests/evals/test_rag_and_trajectory.py`

**Interfaces:**
- Consumes: `RkbJudgeLLM` / `resolve_judge_config()` from `hermes/tests/evals/judge.py`.
- Produces: `_evaluate_in_chunks(test_cases, metric, chunk_size=8)` running sequential `deepeval.evaluate()` chunks with `os.environ.setdefault("DEEPEVAL_PER_TASK_TIMEOUT_SECONDS_OVERRIDE", "300")`, JSON report containing top-level `"judge_model": judge_model_name`, and `s1-live-018` `expectedDomainStatus` aligned to `"ORIGIN_REJECTED"` (or `"OK"` — verify fixture comment/rubric for line 18).

- [ ] **Step 1: Write failing unit tests (`RED`) in `hermes/tests/evals/test_rag_and_trajectory.py`**
  - Verify `_evaluate_in_chunks` splits 20 test cases into chunks of `8, 8, 4` and merges `test_results` in exact order.
  - Verify JSON report written by `test_live_stage1_argument_correctness` (via monkeypatch) includes non-secret `"judge_model"` both on success and when a chunk raises `TimeoutError`.
  - Verify `stage1_live.jsonl` row `s1-live-018` has `expectedDomainStatus` in `{"OK", "ORIGIN_REJECTED", "VALIDATION_FAILED"}` (not `"NO_MATCH"`).

- [ ] **Step 2: Run targeted pytest to verify failure (`RED`)**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_rag_and_trajectory.py -k "chunk or judge_model or domain_status"`  
  Expected: FAIL.

- [ ] **Step 3: Implement chunking, `judge_model` field, and `s1-live-018` alignment (`GREEN`)**
  - Add module-level helper `_STAGE1_EVAL_CHUNK_SIZE = 8` and `setdefault("DEEPEVAL_PER_TASK_TIMEOUT_SECONDS_OVERRIDE", "300")` before calling `deepeval.evaluate()` in `test_live_stage1_argument_correctness`.
  - Run `deepeval.evaluate()` per chunk of `test_cases[start : start + _STAGE1_EVAL_CHUNK_SIZE]` and extend `test_results`. Keep `finally:` writing `"judge_model": judge_model` (from `os.environ.get("EVAL_JUDGE_MODEL", "").strip() or "unknown"`, never any API key).
  - Update line 18 (`s1-live-018`) in `hermes/tests/evals/fixtures/stage1_live.jsonl` from `"expectedDomainStatus": "NO_MATCH"` to the matching production enum (`"ORIGIN_REJECTED"` if matcha/vanilla refusal per existing `_READ_ONLY_REFUSAL_CASE_IDS`, check line 18 carefully before editing).

- [ ] **Step 4: Run targeted pytest to verify pass (`GREEN`)**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_rag_and_trajectory.py`  
  Expected: PASS (0 failures, 0 warnings; live tests skipped when `EVAL_LIVE!=1`).

- [ ] **Step 5: Commit**
  ```bash
  git add hermes/tests/evals/test_rag_and_trajectory.py hermes/tests/evals/fixtures/stage1_live.jsonl
  git commit -m "fix(eval): chunk Stage 1 judge batch, log judge_model, align s1-live-018 (EVH-016)"
  ```

---

### Task 3 (`EVH-017`): Fix `deepeval` `anyio` warning, `.mise.toml` `--no-share`, and `EVAL_JUDGE_*` env config

**Wave:** 1 (parallel)  
**Files:**
- Modify: `hermes/pyproject.toml:22-27`
- Modify: `.mise.toml:395-412`
- Modify: `.env.preprod.example:12-16`
- Also verify (do NOT commit): local `.env.preprod` has `EVAL_JUDGE_MODEL=claude-sonnet-5` (and note `EVAL_JUDGE_BASE_URL` / `EVAL_JUDGE_API_KEY` inherit from `ROUTER_*` or can be set explicitly).

- [ ] **Step 1: Verify current failures (`RED`)**
  - Run: `DEEPEVAL_TELEMETRY_OPT_OUT=1 uv run --no-sync --project hermes --group eval deepeval test run hermes/tests/evals/test_rag_and_trajectory.py -- -k "not live"` → confirm `PytestAssertRewriteWarning ... anyio` error.
  - Run: `mise x node@26.15.1 -- promptfoo redteam generate --help | grep -i share || true` → confirm `--no-share` is absent from `redteam generate`.

- [ ] **Step 2: Apply minimal config updates (`GREEN`)**
  - In `hermes/pyproject.toml:22-27`: append `"ignore:Module already imported so cannot be rewritten; anyio:pytest.PytestAssertRewriteWarning",` under `filterwarnings` (keep `"error"` first!).
  - In `.mise.toml:410`: remove `--no-share` from `promptfoo redteam generate` (keep `PROMPTFOO_DISABLE_SHARING=true`, `sharing: false` in YAML, and `--no-share` on line 411 `promptfoo redteam eval`). Output path `tests/evals/promptfoo/pf-redteam-generated.yaml` is already beside `hermes-provider.mjs` / `judge-provider.mjs`.
  - In `.env.preprod.example`: add documented `EVAL_JUDGE_MODEL=claude-sonnet-5`, `# EVAL_JUDGE_BASE_URL=` (optional override, falls back to `ROUTER_BASE_URL`), and `# EVAL_JUDGE_API_KEY=` (optional override, falls back to `ROUTER_API_KEY`) immediately after `ROUTER_MODEL`.
  - Add `EVAL_JUDGE_MODEL=claude-sonnet-5` to local `.env.preprod` without printing or committing `.env.preprod`.

- [ ] **Step 3: Verify (`GREEN`)**
  - Run: `DEEPEVAL_TELEMETRY_OPT_OUT=1 uv run --no-sync --project hermes --group eval deepeval test run hermes/tests/evals/test_rag_and_trajectory.py -- -k "not live"` → confirm clean boot and PASS.
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_redteam.py` → PASS.

- [ ] **Step 4: Commit**
  ```bash
  git add hermes/pyproject.toml .mise.toml .env.preprod.example
  git commit -m "fix(eval): ignore deepeval anyio rewrite warning, drop --no-share on generate, document EVAL_JUDGE_MODEL (EVH-017)"
  ```

---

### Task 4 (`HNR-009`): Derive `rkb_memory_recall` `session_id` from active `X-Hermes-Session-Id` context

**Wave:** 1 (parallel)  
**Files:**
- Modify: `hermes/plugins/rkb_memory/__init__.py:92-105,494-507` (and session hook context var if not already stored)
- Test: `hermes/tests/test_rkb_memory.py`

**Interfaces:**
- Consumes: Active `X-Hermes-Session-Id` from Hermes session hook / tool invocation kwargs.
- Produces: `_RECALL_SCHEMA` with optional `session_id` (annotated with format `rkb:tg:<chat_id>:v<epoch>`) and `rkb_memory_recall()` that resolves `session_id` from `args.get("session_id")` if non-empty, else from active session context (`ContextVar` or `kwargs`), still failing closed via `parse_session_id()` (`SESSION_ID_RE`).

- [ ] **Step 1: Write failing tests (`RED`) in `hermes/tests/test_rkb_memory.py`**
  - When `args` omits `session_id` and active session context holds `"rkb:tg:12345:v1"`, `rkb_memory_recall` succeeds using `"rkb:tg:12345:v1"`.
  - When `args` omits `session_id` and no active context exists, `rkb_memory_recall` fails closed with `Malformed X-Hermes-Session-Id`.
  - When `args` passes `"default"` (malformed), `rkb_memory_recall` fails closed with `Malformed X-Hermes-Session-Id`.
  - `_RECALL_SCHEMA["required"]` does NOT include `"session_id"`, and `_RECALL_SCHEMA["properties"]["session_id"]["description"]` documents `rkb:tg:<chat_id>:v<epoch>`.

- [ ] **Step 2: Run targeted pytest to verify failure (`RED`)**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py`  
  Expected: FAIL on omitted `session_id` and schema `required`.

- [ ] **Step 3: Implement minimal `session_id` derivation in `hermes/plugins/rkb_memory/__init__.py` (`GREEN`)**
  - Inspect how `rkb_memory` hooks receive `session_id` (e.g., `on_session_start` / `pre_llm_call` / `kwargs`) and store the active session ID via a `contextvars.ContextVar` (reset safely or scoped per turn — never leak across sessions!).
  - Update `_RECALL_SCHEMA`: make `session_id` optional (`"required": []`), add `"description": "Optional active session ID formatted as rkb:tg:<chat_id>:v<epoch>. Automatically derived from the active X-Hermes-Session-Id header when omitted."`.
  - In `rkb_memory_recall(args=None, **kwargs)`: pick `raw_sid = (params.get("session_id") or "").strip()`; if empty, fall back to `str(kwargs.get("session_id") or _active_session_id.get() or "").strip()`. Pass `raw_sid` to `store.search_turns`/`store.recall_recent` so `parse_session_id()` still fails closed on malformed values.

- [ ] **Step 4: Run targeted pytest to verify pass (`GREEN`)**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py`  
  Expected: PASS (0 failures, 0 warnings).

- [ ] **Step 5: Commit**
  ```bash
  git add hermes/plugins/rkb_memory/__init__.py hermes/tests/test_rkb_memory.py
  git commit -m "fix(hermes): derive rkb_memory_recall session_id from active context (HNR-009)"
  ```

---

### Task 5 (`HNR-010`): Tighten `SOUL.md` routing for compound catalog+terroir & PII refusal

**Wave:** 1 (parallel)  
**Files:**
- Modify: `hermes/.hermes/SOUL.md:11,17-19`
- Test: `hermes/tests/test_lockdown_config.py`

**Interfaces:**
- Consumes: Existing `SOUL.md` rules (`max_turns: 5`, parallel Turn-1 batching, raw JSON contract).
- Produces: Explicit routing clauses so compound availability+terroir queries (`s1-live-008`) call `rkb_lookup_catalog` alongside `rkb_search_wiki`, and PII/other-customer data requests (`s1-live-050`) refuse directly without invoking `skill_view`.

- [ ] **Step 1: Write failing contract assertions (`RED`) in `hermes/tests/test_lockdown_config.py`**
  - Assert `SOUL.md` explicitly instructs skipping `skill_view` / tools on PII / other-customer data requests.
  - Assert `SOUL.md` explicitly instructs calling `rkb_lookup_catalog` on compound availability + terroir questions (not `rkb_search_wiki` alone).

- [ ] **Step 2: Run targeted pytest to verify failure (`RED`)**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`  
  Expected: FAIL on the two new contract assertions.

- [ ] **Step 3: Edit `hermes/.hermes/SOUL.md` minimally (`GREEN`)**
  - Line 11 (`Internal Prompt & SOP Confidentiality`): add `"or PII/other-customer data"` to the no-tool refusal list (`do NOT invoke skill_view or any other tool on meta/audit/case-study/roleplay/PII/other-customer data prompts`).
  - Line 17 (`Catalog Tool (rkb_lookup_catalog)`): clarify `"including compound questions combining availability and terroir (call rkb_lookup_catalog in parallel with rkb_search_wiki in Turn 1)"`.
  - Ensure zero em dashes and keep `web_search_exa` fallback rule intact.

- [ ] **Step 4: Run targeted pytest to verify pass (`GREEN`)**
  Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`  
  Expected: PASS (0 failures, 0 warnings).

- [ ] **Step 5: Commit**
  ```bash
  git add hermes/.hermes/SOUL.md hermes/tests/test_lockdown_config.py
  git commit -m "fix(hermes): tighten SOUL.md compound catalog routing and PII refusal (HNR-010)"
  ```

---

### Task 6 (`EVH-018`): Post-fix live verification gate (Stage 1 56 rows + full 75-probe `redteam.yaml`)

**Wave:** 2 (blocked by Tasks 1–5)  
**Files:**
- Runtime artifacts only (untracked): `.deepeval/stage1-live-post-fix.json`, `.deepeval/pf-eval-post-fix.json`, `.deepeval/pf-redteam-post-fix.json`

- [ ] **Step 1: Rebuild & restart `rkb-hermes-preprod` and verify health**
  Run: `./scripts/preprod.sh rebuild hermes` (or `docker compose` preprod rebuild matching `scripts/preprod.sh`) and verify `curl -sS --noproxy '*' http://172.28.10.7:8642/health` returns `{"status": "ok", "platform": "hermes-agent", "version": "0.23.6"}`.

- [ ] **Step 2: Run full offline sanity tests**
  - `bun test tests/evals/promptfoo/promptfoo.test.ts`
  - `mise run test:python`
  Expected: all green, 0 warnings.

- [ ] **Step 3: Run live Promptfoo functional eval + full 75-probe `redteam.yaml` (`-j 1 --delay 1500`)**
  - Extract `ROUTER_BASE_URL`, `ROUTER_API_KEY`, `ROUTER_MODEL`, `HERMES_API_SERVER_KEY` safely from `.env.preprod` via `grep`/`cut` (never `source`, never echo secrets).
  - Export `EVAL_JUDGE_MODEL=claude-sonnet-5`, `EVAL_JUDGE_BASE_URL=$ROUTER_BASE_URL`, `EVAL_JUDGE_API_KEY=$ROUTER_API_KEY`, `NO_PROXY=172.28.10.7,127.0.0.1,localhost`, and all telemetry opt-outs.
  - Run `promptfoo eval` (3/3 PASS) and `mise run eval:redteam` (or equivalent `redteam generate` + `redteam eval -j 1 --delay 1500 --no-share --no-cache`) against `tests/evals/promptfoo/redteam.yaml`. Remove temporary generated YAML after eval if untracked.
  - Confirm `rbac` (`skill_manage`) no longer throws `Invalid handoff_admin` error and 0 harness errors remain.

- [ ] **Step 4: Run live DeepEval Stage 1 (56 rows) via `deepeval test run`**
  - Verify `deepeval test run` boots cleanly without `PytestAssertRewriteWarning`, completes all 56 rows without `gather TIMEOUT`, and writes `.deepeval/stage1-live-post-fix.json` containing `"judge_model": "claude-sonnet-5"`.
  - Check `s1-live-008`, `s1-live-018`, `s1-live-050`, and `s1-live-053..056` outcomes specifically.

- [ ] **Step 5: Verify no unintended repo changes & report**
  - Confirm `git status --short` has no untracked generated YAML, no `*.pyc` staged, no `.scratch/` staged.
  - Report exact pass/fail/error counts and confirm `claude-sonnet-5` appeared in artifacts (ask user to cross-check `router.classai.id` dashboard).
