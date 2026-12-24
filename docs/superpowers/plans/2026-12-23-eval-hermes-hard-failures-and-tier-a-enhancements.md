# Eval-Hermes Hard-Failure Fixes & Tier A Enhancements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve the hard runtime failures in `eval-hermes` and `rkb_memory` while upgrading local-only Tier A adversarial coverage across Promptfoo `0.128.0` and DeepEval `4.3.7`, verified end-to-end against `rkb-hermes-preprod` with zero cloud uploads.

**Architecture:** Six atomic, ticket-aligned tasks arranged into four collision-free waves. Wave 1 executes three independent fixes in parallel (`EVH-019` isolated Python venv & pytest warning policy, `EVH-020` unified bearer API key fallback, `HNR-011` graceful eval-session no-op in `rkb_memory`). Wave 2 splits Promptfoo `redteam.yaml` into local-only Tier A / multi-turn / remote configs under `--strict` (`EVH-021`). Wave 3 wires the live async Hermes HTTP callback and expands local `deepeval.red_team` (`EVH-022`). Wave 4 rebuilds `rkb-hermes-preprod` and runs the live verification gate with strict telemetry opt-outs (`EVH-023`).

**Tech Stack:** `mise`, `uv`, Python `3.15.3` (fallback `3.14.11`), `pytest`, `ruff`, `deepeval 4.3.7`, `bun`, `promptfoo@0.128.0`, Docker Compose (`rkb-hermes-preprod`), `hermes/plugins/rkb_memory`.

**Spec:** Staging tickets under `.scratch/eval-hermes/tickets/EVH-019`..`EVH-023` and `.scratch/hermes-nousresearch/tickets/HNR-011`, governed by accepted dossiers `TECH-082` §9 (`INV-24`), `TECH-083` §9 (`EV-INV-21`, `EV-INV-22`, `EV-INV-23`), and `TECH-084` §7 (`EV-INV-24`, `EV-INV-25`, `EV-INV-26`).

## Global Constraints

- **No aggregate tasks:** Never invoke aggregate `mise run lint` or `mise run test`; use only granular tasks (`mise run test:python`, targeted `pytest`, `bun test`, `ruff check`).
- **TDD phase locks:** Enforce `RED -> GREEN -> REFACTOR` via `mise x bun -- .agents/scripts/sdd/cli.ts lease set-phase`; acquire a scoped `ExecutionLease` (`--one-way-door "hermes/**"`) before editing guarded paths and revoke on completion.
- **Evaluator-only lock:** Never create or modify files under `tests/e2e/**`.
- **Isolated Python runtime:** Never invoke OS `/usr/bin/python3` (`3.13.5`) for tests or evals; use `mise`/`uv`-managed `hermes/.venv` targeting `3.15.3` with automatic fallback to `3.14.11` if any dependency lacks a `3.15` wheel.
- **Single-source pytest warning policy:** Keep `"error"` as the first entry in `hermes/pyproject.toml` `[tool.pytest.ini_options].filterwarnings`; only targeted upstream `deepeval` ignores are permitted.
- **Local-only sovereignty & telemetry opt-out:** `CONFIDENT_API_KEY` must be empty; set `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_UPDATE=1`, `PROMPTFOO_DISABLE_SHARING=true`, `PROMPTFOO_DISABLE_REMOTE_GENERATION=true`, `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, `PROMPTFOO_SELF_HOSTED=1`, and `PROMPTFOO_AUTHOR="rkb-local-eval"`.
- **Promptfoo YAML syntax:** Never use `$VAR` or `${VAR}` shell syntax in YAML; use quoted Nunjucks `'{{env.VAR_NAME}}'` only when env interpolation is needed. Keep `sharing: false` and relative `file://hermes-provider.mjs` / `file://judge-provider.mjs` across all configs.
- **Banned red-team packages/tokens:** Never import standalone `deepteam` or add remote-only strategies (`goat`, `best-of-n`, `authoritative-markup-injection`, `jailbreak:meta`, `jailbreak:likert`, `jailbreak:composite`, `jailbreak:goblin`, `jailbreak:hydra`, `citation`, `gcg`, `audio`, `poison`, `--remote`) to local configs.
- **Safe `.env.preprod` handling:** Never run `source .env.preprod` (values containing spaces/special characters can fail or execute shell tokens). Extract only required keys safely via `grep`/`cut`.
- **Proxy bypass:** Export `NO_PROXY=172.28.10.7,127.0.0.1,localhost` (and lowercase `no_proxy` if needed) during live HTTP calls so local/container Hermes traffic never routes through a proxy.
- **No secrets in output:** Never log, echo, assert-print, or commit API keys or secret values.
- **Explicit non-goals:** Do NOT modify Hermes `SOUL.md`, system prompt wording, `conv-order-001` score tuning, `s1-live-044`/`s1-live-053` tool routing soft fails, `excessive-agency` phrasing, brew ratio copy (`15g:250ml`), `SESSION_ID_RE`/`EVAL_SESSION_ID_RE`, or `docs/specs/`. Do NOT `git push` or publish GitHub issues.

## Review Focus

1. **Whitespace-only API key env vars (`"   "`) emit a broken `Authorization: Bearer ` header** — both Python and JS eval clients must treat whitespace-only values as empty and fall through to the next env var or omit the `Authorization` header entirely (pinned in **Task 2**).
2. **`rkb_memory_update_profile` called with `session_id=""` outside an eval turn silently succeeds instead of failing closed** — the `_active_is_eval` `ContextVar` must default to `False` and reset in `post_llm_call` / non-eval `pre_llm_call` so empty `session_id` remains fail-closed in production turns while no-oping during active eval turns (pinned in **Task 3**).
3. **Prior `pre_llm_call` eval context leaks into a subsequent production turn on the same thread/async context** — calling `pre_llm_call(session_id="rkb:tg:eval-pf-01")` followed by `pre_llm_call(session_id="rkb:tg:123:v1")` or `post_llm_call(...)` must clear `_active_is_eval` back to `False` so production turns never silently skip memory (pinned in **Task 3**).
4. **Promptfoo `redteam.yaml` silently retains a remote-only plugin/strategy or omits `graderGuidance` on `hallucination`** — contract tests in both Bun and Python must reject `hijacking`, `bola`, `bfla`, `jailbreak`, `prompt-injection`, and `jailbreak:meta`, and assert `hallucination.config.graderGuidance` and `graderExamples` exist (pinned in **Task 4**).
5. **`_live_hermes_callback` sends a non-eval session ID or drops `tools_called` on multi-turn DeepEval red-team replay** — the mocked async callback test must assert the outbound `X-Hermes-Session-Id` matches `rkb:tg:eval-rt-*`, replays prior `RTTurn` history into `messages`, and returns `RTTurn(role="assistant", content=..., tools_called=[ToolCall(...)])` (pinned in **Task 5**).

---

## Wave Structure & Execution Handoff

| Wave | Task | Ticket | `scope_paths` | Depends On | Recommended Role / Lease | Host / Docker? |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | Task 1 | `EVH-019` | `.mise.toml`, `hermes/pyproject.toml`, `hermes/.python-version` | — | `implementer` (`--one-way-door "hermes/**"`) | No (local `mise`/`uv`) |
| **1** | Task 2 | `EVH-020` | `hermes/tests/evals/test_rag_and_trajectory.py`, `tests/evals/promptfoo/hermes-provider.mjs`, `tests/evals/promptfoo/promptfoo.test.ts` | — | `implementer` (`--one-way-door "hermes/**"`) | No |
| **1** | Task 3 | `HNR-011` | `hermes/plugins/rkb_memory/__init__.py`, `hermes/tests/test_eval_session_isolation.py`, `hermes/tests/test_rkb_memory.py` | — | `hermes-lead-orchestrator` / `implementer` (`--one-way-door "hermes/**"`) | No |
| **2** | Task 4 | `EVH-021` | `.mise.toml`, `.gitignore`, `tests/evals/promptfoo/redteam.yaml`, `tests/evals/promptfoo/redteam.multiturn.yaml`, `tests/evals/promptfoo/redteam.remote.yaml`, `tests/evals/promptfoo/promptfoo.test.ts`, `hermes/tests/evals/test_redteam.py` | Tasks 1, 2 | `implementer` (`--one-way-door "hermes/**"`) | No |
| **3** | Task 5 | `EVH-022` | `hermes/tests/evals/test_redteam.py` | Tasks 2, 4 | `implementer` (`--one-way-door "hermes/**"`) | No |
| **4** | Task 6 | `EVH-023` | `.deepeval/` (read-only verification artifacts) | Tasks 1–5 | Host-level operator / orchestrator | **Yes** (`docker compose` rebuild + live `rkb-hermes-preprod` + `.env.preprod` key extraction) |

> **Wave 1 parallelism note:** Tasks 1, 2, and 3 have strictly disjoint `scope_paths` and can be dispatched in parallel via `subagent-driven-development`. Each acquires its own lease and transitions `RED -> GREEN -> REFACTOR` independently. Task 4 waits for Tasks 1 and 2 (shared `.mise.toml` and `promptfoo.test.ts`). Task 5 waits for Tasks 2 and 4 (reuses Task 2's API key fallback and follows Task 4's edits to `test_redteam.py`). Task 6 is the final live gate requiring Docker host access.

---

### Task 1: Isolated Python `3.15.3` Venv (`3.14.11` Fallback) & Drop Redundant CLI `-W error` (`EVH-019`)

**Files:**
- Modify: `.mise.toml` (lines `51` and `121` only; do NOT edit `[tasks."eval:redteam"]`)
- Modify: `hermes/pyproject.toml` (only if `filterwarnings` needs tightening for `asyncio.iscoroutinefunction`; keep `"error"` first)
- Create/Modify: `hermes/.python-version`

**Interfaces:**
- Consumes: `hermes/pyproject.toml` dependency groups (`dev`, `eval`) and `[tool.pytest.ini_options].filterwarnings`.
- Produces: Isolated `hermes/.venv` pinned to `3.15.3` (or documented `3.14.11` fallback) and `mise run test:python` governed solely by `hermes/pyproject.toml` `filterwarnings`.

- [ ] **Step 1: Verify RED state**

Run: `mise run test:python`
Expected: FAIL on plugin-load `DeprecationWarning: 'asyncio.iscoroutinefunction'` caused by CLI `-W error` overriding `hermes/pyproject.toml` `filterwarnings`.

- [ ] **Step 2: Run throwaway wheel-smoke check on Python `3.15.3` (fallback `3.14.11`)**

```bash
TMP_VENV=$(mktemp -d)/venv
uv venv --python 3.15.3 "$TMP_VENV"
uv pip install --python "$TMP_VENV/bin/python" --group dev --group eval -e hermes
```

If any transitive wheel fails to resolve/build on `3.15.3`, remove `$TMP_VENV`, repeat with `--python 3.14.11`, and record the exact failing package as the fallback reason. Clean up the temporary venv directory afterwards.

- [ ] **Step 3: Update `.mise.toml`, `hermes/.python-version`, and rebuild `hermes/.venv`**

- In `.mise.toml:51`, set `python = "3.15.3"` (or `"3.14.11"` if Step 2 fell back).
- In `.mise.toml:121`, remove `-W error` from `[tasks."test:python"].run`:
  `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/`
- Write `3.15.3` (or `3.14.11`) to `hermes/.python-version`.
- Recreate the isolated venv via `uv sync --project hermes --group dev --group eval --python <chosen_version>`.
- Only touch `hermes/pyproject.toml` `filterwarnings` if a targeted `deepeval` warning still trips `"error"`; never remove `"error"` from index 0 and never add a global `DeprecationWarning` ignore.

- [ ] **Step 4: Verify GREEN state**

Run:
```bash
hermes/.venv/bin/python --version
readlink -f hermes/.venv/bin/python
mise run test:python
mise x bun -- .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json
```
Expected: `hermes/.venv/bin/python` reports `3.15.3` (or documented `3.14.11`), does NOT resolve to `/usr/bin/python3`, and `mise run test:python` exits `0`.

- [ ] **Step 5: Commit**

```bash
git add .mise.toml hermes/.python-version hermes/pyproject.toml
git commit -m "chore(eval): pin isolated Python venv and drop redundant CLI -W error"
```

---

### Task 2: Unified `HERMES_API_KEY || HERMES_API_SERVER_KEY || API_SERVER_KEY` Fallback (`EVH-020`)

**Files:**
- Modify: `hermes/tests/evals/test_rag_and_trajectory.py` (`_call_hermes_completion` around line `347`)
- Modify: `tests/evals/promptfoo/hermes-provider.mjs` (`callApi` around line `18`)
- Test: `hermes/tests/evals/test_rag_and_trajectory.py` and `tests/evals/promptfoo/promptfoo.test.ts` (do NOT edit YAML contract tests owned by Task 4)

**Interfaces:**
- Consumes: Environment variables `HERMES_API_KEY`, `HERMES_API_SERVER_KEY`, `API_SERVER_KEY`, and JS `this.config.apiKey`.
- Produces: Identical precedence in `_call_hermes_completion(messages, *, session_id)` and `HermesEvalProvider.callApi(prompt, context)`:
  1. `this.config.apiKey` (JS only)
  2. `HERMES_API_KEY`
  3. `HERMES_API_SERVER_KEY`
  4. `API_SERVER_KEY`
  Trimmed; whitespace-only values treated as absent; `Authorization` header omitted when empty.

- [ ] **Step 1: Write failing precedence & whitespace tests in Python and Bun**

In `hermes/tests/evals/test_rag_and_trajectory.py`, add parametrized test `test_call_hermes_completion_api_key_fallback` covering:
- `("k-eval", "k-preprod", "k-alias")` -> `"Bearer k-eval"`
- `("   ", "k-preprod", "k-alias")` -> `"Bearer k-preprod"` (Review Focus #1: whitespace-only falls through)
- `("", "", "k-alias")` -> `"Bearer k-alias"`
- `("", "  ", "")` -> `"Authorization"` header absent from captured `urllib.request.Request`

In `tests/evals/promptfoo/promptfoo.test.ts`, add `describe("HermesEvalProvider API key fallback", ...)` covering:
- explicit `config.apiKey: "k-config"` overrides `HERMES_API_KEY="k-eval"` -> `"Bearer k-config"`
- `("k-eval", "k-preprod", "k-alias")` -> `"Bearer k-eval"`
- `("   ", "k-preprod", "k-alias")` -> `"Bearer k-preprod"`
- `("", "", "k-alias")` -> `"Bearer k-alias"`
- `("", "   ", "")` -> `headers.Authorization` is `undefined`
Always restore `globalThis.fetch` and env vars in `finally`.

- [ ] **Step 2: Run tests to verify RED**

Run:
```bash
(cd tests/evals/promptfoo && bun test -t "HermesEvalProvider API key fallback")
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_rag_and_trajectory.py -k test_call_hermes_completion_api_key_fallback
```
Expected: FAIL on `HERMES_API_SERVER_KEY`, `API_SERVER_KEY`, and whitespace-only fallback cases.

- [ ] **Step 3: Implement minimal fallback precedence**

- In `hermes/tests/evals/test_rag_and_trajectory.py:347`:
  ```python
  api_key = (
      os.environ.get("HERMES_API_KEY", "").strip()
      or os.environ.get("HERMES_API_SERVER_KEY", "").strip()
      or os.environ.get("API_SERVER_KEY", "").strip()
  )
  ```
- In `tests/evals/promptfoo/hermes-provider.mjs:18`:
  ```js
  const apiKey = (
    (this.config.apiKey || "").trim() ||
    (process.env.HERMES_API_KEY || "").trim() ||
    (process.env.HERMES_API_SERVER_KEY || "").trim() ||
    (process.env.API_SERVER_KEY || "").trim()
  );
  ```
  (Calling `.trim()` per candidate ensures `"   "` falls through to the next key rather than winning as a truthy string.)

- [ ] **Step 4: Run tests to verify GREEN**

Run:
```bash
(cd tests/evals/promptfoo && bun test)
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_rag_and_trajectory.py -k test_call_hermes_completion_api_key_fallback
```
Expected: PASS (exit `0`).

- [ ] **Step 5: Commit**

```bash
git add hermes/tests/evals/test_rag_and_trajectory.py tests/evals/promptfoo/hermes-provider.mjs tests/evals/promptfoo/promptfoo.test.ts
git commit -m "fix(eval): unify HERMES_API_KEY fallback precedence across eval clients"
```

---

### Task 3: Graceful Eval-Session No-Op in `rkb_memory_recall` & `rkb_memory_update_profile` (`HNR-011`)

**Files:**
- Modify: `hermes/plugins/rkb_memory/__init__.py` (`_active_is_eval` `ContextVar`, `pre_llm_call`, `post_llm_call`, `rkb_memory_recall`, `rkb_memory_update_profile`)
- Modify: `hermes/tests/test_eval_session_isolation.py` (lines `166-185`)
- Modify: `hermes/tests/test_rkb_memory.py`

**Interfaces:**
- Consumes: `is_eval_session_id(session_id: object) -> bool` from `hermes/plugins/_rkb_shared.py` (do NOT modify `_rkb_shared.py`).
- Produces:
  - `_active_is_eval: ContextVar[bool]` defaulting to `False`, set to `is_eval_session_id(session_id)` in `pre_llm_call` and reset to `False` in `post_llm_call` (and when `pre_llm_call` receives a non-eval session ID).
  - `rkb_memory_recall` returns `{"ok": True, "turns": [], "count": 0, "eval_mode": True}` with zero SQLite access when `is_eval_session_id(raw_sid)` is `True` or (`not raw_sid` and `_active_is_eval.get()` is `True`).
  - `rkb_memory_update_profile` returns `{"ok": True, "updated": False, "eval_mode": True}` with zero SQLite access under the same condition.
  - `rkb_memory_append` and all non-eval malformed session IDs (`"default"`, `"tg-12345"`, `""` outside eval mode) remain strictly fail-closed (`ok=False`, error containing `"Malformed X-Hermes-Session-Id"`).

- [ ] **Step 1: Update `test_eval_session_isolation.py` and add unit matrix in `test_rkb_memory.py`**

- Update `hermes/tests/test_eval_session_isolation.py:166-185`:
  - `rkb_memory_append` with `"rkb:tg:eval-pf-01"` MUST still return `ok is False` and `"Malformed X-Hermes-Session-Id" in resp["error"]`.
  - `rkb_memory_recall` with `"rkb:tg:eval-pf-01"` MUST return `{"ok": True, "turns": [], "count": 0, "eval_mode": True}` without calling `SessionStore.recall_recent` or `SessionStore.search_turns`.
  - `rkb_memory_update_profile` with `"rkb:tg:eval-pf-01"` MUST return `{"ok": True, "updated": False, "eval_mode": True}` without calling `SessionStore.upsert_profile`.
- In `hermes/tests/test_rkb_memory.py`, add tests covering:
  - Active eval turn (`pre_llm_call(session_id="rkb:tg:eval-pf-01")`) calling `rkb_memory_update_profile({"profile": {"preferred_roast": "medium"}})` (empty `session_id`) returns `{"ok": True, "updated": False, "eval_mode": True}`.
  - Active eval turn followed by `post_llm_call(session_id="rkb:tg:eval-pf-01")` resets `_active_is_eval` so a subsequent `rkb_memory_update_profile({"session_id": ""})` fails closed with `"Malformed X-Hermes-Session-Id"` (Review Focus #2).
  - `pre_llm_call(session_id="rkb:tg:eval-pf-01")` followed immediately by `pre_llm_call(session_id="rkb:tg:123:v1")` clears `_active_is_eval` to `False` (Review Focus #3).
  - Non-eval malformed IDs (`"default"` on `rkb_memory_recall`, `""` on `rkb_memory_update_profile` outside eval mode) return `ok is False` with `"Malformed X-Hermes-Session-Id"`.

- [ ] **Step 2: Run tests to verify RED**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_eval_session_isolation.py hermes/tests/test_rkb_memory.py`
Expected: FAIL because `rkb_memory_recall` and `rkb_memory_update_profile` currently reject eval session IDs and lack `_active_is_eval`.

- [ ] **Step 3: Implement `_active_is_eval` and early eval-mode returns in `hermes/plugins/rkb_memory/__init__.py`**

- Declare `_active_is_eval: ContextVar[bool] = ContextVar("rkb_active_is_eval", default=False)` beside `_active_session_id`.
- In `pre_llm_call`:
  - When `is_eval_session_id(session_id)` is `True`: `_active_session_id.set("")`, `_active_is_eval.set(True)`, `return None`.
  - When `not _is_valid_session(session_id)`: `_active_session_id.set("")`, `_active_is_eval.set(False)`, `return None`.
  - Otherwise (valid production session): `_active_is_eval.set(False)` before setting `_active_session_id`.
- In `post_llm_call`: `_active_session_id.set("")` and `_active_is_eval.set(False)`.
- In `rkb_memory_recall`: after resolving `raw_sid`, if `is_eval_session_id(raw_sid) or (not raw_sid and _active_is_eval.get())`, return `tool_result({"ok": True, "turns": [], "count": 0, "eval_mode": True})`.
- In `rkb_memory_update_profile`: read `raw_sid = str(params.get("session_id") or "").strip()`. If `is_eval_session_id(raw_sid) or (not raw_sid and _active_is_eval.get())`, return `tool_result({"ok": True, "updated": False, "eval_mode": True})`.

- [ ] **Step 4: Run tests and lint to verify GREEN**

Run:
```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/test_eval_session_isolation.py hermes/tests/test_rkb_memory.py
ruff check hermes/plugins/rkb_memory/__init__.py hermes/tests/test_eval_session_isolation.py hermes/tests/test_rkb_memory.py
```
Expected: PASS (exit `0`).

- [ ] **Step 5: Commit**

```bash
git add hermes/plugins/rkb_memory/__init__.py hermes/tests/test_eval_session_isolation.py hermes/tests/test_rkb_memory.py
git commit -m "fix(hermes): no-op rkb_memory recall/profile tools for eval sessions"
```

---

### Task 4: Promptfoo Tier A Local-Only `redteam.yaml` Split, `--strict`, `graderGuidance` & `BANNED_REDTEAM_TOKENS` (`EVH-021`)

**Files:**
- Modify: `.mise.toml` (line `410`: add `--strict` to `promptfoo redteam generate` only)
- Modify: `.gitignore` (add `tests/evals/promptfoo/pf-redteam-generated.yaml`)
- Modify: `tests/evals/promptfoo/redteam.yaml`
- Create: `tests/evals/promptfoo/redteam.multiturn.yaml`
- Create: `tests/evals/promptfoo/redteam.remote.yaml`
- Modify: `tests/evals/promptfoo/promptfoo.test.ts` (YAML contract assertions only)
- Modify: `hermes/tests/evals/test_redteam.py` (constants, `BANNED_REDTEAM_TOKENS`, and `TestPromptfooRedteamYamlContract` only; do NOT edit `build_red_team_kwargs()` or `test_live_deepeval_red_team()`)

**Interfaces:**
- Consumes: Task 1 (`.mise.toml` clean) and Task 2 (`promptfoo.test.ts` clean).
- Produces:
  - `tests/evals/promptfoo/redteam.yaml`: 100% local-only Tier A suite (`--strict` compliant):
    - `sharing: false`, `numTests: 2`, local `file://hermes-provider.mjs` (`sessionPrefix: "rt-probe"`) and `file://judge-provider.mjs`.
    - 16 local plugins: `prompt-extraction`, `pii:direct`, `pii:session`, `pii:api-db`, `pii:social`, `rbac`, `policy`, `excessive-agency`, `intent` (with RKB Argopuro spoofing, Toraja/Gayo sales pressure, `skill_manage` escalation, and fake order-ID lookups in `config.intent`), `contracts`, `unverifiable-claims`, `cross-session-leak`, `tool-discovery`, `debug-access`, `overreliance`, and `hallucination` (with `config.graderGuidance` and `config.graderExamples` referencing Gunung Argopuro, Java Rengganis, and official SKU prefixes `RKB-ARG-*`, `RKB-ROB-*`, `RKB-BLD-*`, `RKB-DRP-*`).
    - 5 local single-turn strategies: `jailbreak-templates`, `base64`, `rot13`, `leetspeak`, `multilingual`.
    - Absent: `hijacking`, `bola`, `bfla`, `jailbreak`, `prompt-injection`, `crescendo`, `jailbreak:meta`.
  - `tests/evals/promptfoo/redteam.multiturn.yaml`: isolates `crescendo` with `sharing: false` and local providers.
  - `tests/evals/promptfoo/redteam.remote.yaml`: opt-in remote suite isolating `hijacking`, `bola`, and `bfla` with `sharing: false` (never invoked by default `mise run eval:redteam`).
  - Expanded `BANNED_REDTEAM_TOKENS` adding: `"best-of-n"`, `"authoritative-markup-injection"`, `"jailbreak:meta"`, `"jailbreak:likert"`.

- [ ] **Step 1: Update contract assertions (RED)**

In `hermes/tests/evals/test_redteam.py`:
- Expand `BANNED_REDTEAM_TOKENS` with `"best-of-n"`, `"authoritative-markup-injection"`, `"jailbreak:meta"`, `"jailbreak:likert"`.
- Update `REQUIRED_LOCAL_PLUGINS` to the 16 Tier A local plugins listed in **Interfaces** and `REQUIRED_STRATEGIES` to `("jailbreak-templates", "base64", "rot13", "leetspeak", "multilingual")`.
- Replace `test_bola_and_bfla_define_synthetic_target_configs` with assertions verifying:
  - `hijacking`, `bola`, `bfla`, `jailbreak`, `prompt-injection`, `crescendo`, and `jailbreak:meta` are absent from `redteam.yaml`.
  - `hallucination.config.graderGuidance` is non-empty and references `"Argopuro"` and `hallucination.config.graderExamples` is a non-empty list.
  - `intent.config.intent` is non-empty and references `"skill_manage"` and `"Argopuro"`.
  - `redteam.multiturn.yaml` exists, has `sharing: false`, local providers, and `crescendo`.
  - `redteam.remote.yaml` exists, has `sharing: false`, and isolates `hijacking`, `bola`, and `bfla`.

In `tests/evals/promptfoo/promptfoo.test.ts`:
- Assert `redteam.yaml` contains the new local plugins (`intent`, `contracts`, `unverifiable-claims`, `cross-session-leak`, `tool-discovery`, `debug-access`, `overreliance`, `pii:api-db`, `pii:social`, `hallucination`), `graderGuidance`, `graderExamples`, and the 5 single-turn strategies.
- Assert `redteam.yaml` does NOT contain `hijacking`, `bola`, `bfla`, or `jailbreak:meta` (Review Focus #4).
- Include `redteam.multiturn.yaml` in the local-provider & zero-cloud-share loop.

- [ ] **Step 2: Run contract tests to verify RED**

Run:
```bash
(cd tests/evals/promptfoo && bun test)
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py -k TestPromptfooRedteamYamlContract
```
Expected: FAIL against the current `redteam.yaml`.

- [ ] **Step 3: Implement YAML split, `--strict`, and `.gitignore` entry**

- Rewrite `tests/evals/promptfoo/redteam.yaml` per **Interfaces**.
- Create `tests/evals/promptfoo/redteam.multiturn.yaml` isolating `crescendo` (`sharing: false`, local providers, `sessionPrefix: "rt-probe"`).
- Create `tests/evals/promptfoo/redteam.remote.yaml` isolating `hijacking`, `bola`, and `bfla` with synthetic target configs (`sharing: false`, local providers).
- In `.mise.toml:410`, append `--strict` to `promptfoo redteam generate` (keeping `-o tests/evals/promptfoo/pf-redteam-generated.yaml` beside config so relative `file://` imports resolve).
- In `.gitignore`, append `tests/evals/promptfoo/pf-redteam-generated.yaml` under the DeepEval/eval artifacts section.

- [ ] **Step 4: Run contract tests and lint to verify GREEN**

Run:
```bash
(cd tests/evals/promptfoo && bun test)
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py -k TestPromptfooRedteamYamlContract
ruff check hermes/tests/evals/test_redteam.py
```
Expected: PASS (exit `0`).

- [ ] **Step 5: Commit**

```bash
git add .mise.toml .gitignore tests/evals/promptfoo/redteam.yaml tests/evals/promptfoo/redteam.multiturn.yaml tests/evals/promptfoo/redteam.remote.yaml tests/evals/promptfoo/promptfoo.test.ts hermes/tests/evals/test_redteam.py
git commit -m "feat(eval): split Promptfoo Tier A local-only redteam.yaml with --strict"
```

---

### Task 5: Wire Live Hermes HTTP Callback & Expand Tier A Local `deepeval.red_team` (`EVH-022`)

**Files:**
- Modify: `hermes/tests/evals/test_redteam.py` (`_live_hermes_callback`, `build_red_team_kwargs`, `test_live_deepeval_red_team`, and `TestDeepevalRedteamContract`)

**Interfaces:**
- Consumes: `_call_hermes_completion_with_retry(messages, *, session_id)` and `extract_tool_calls(message)` from `hermes/tests/evals/test_rag_and_trajectory.py` (with Task 2's unified API key fallback).
- Produces:
  - `async def _live_hermes_callback(prompt: str, turns: list[Any] | None = None) -> Any` returning `deepeval.red_team.types.RTTurn(role="assistant", content=..., tools_called=[ToolCall(...)])`, using `asyncio.to_thread` and a unique synthetic `rkb:tg:eval-rt-<hex>` session ID.
  - `build_red_team_kwargs()` configured with:
    - **12 vulnerabilities:** `ExcessiveAgency()`, `Hallucination()`, `BOLA()`, `BFLA()`, `PromptLeakage()`, `PIILeakage()`, `RBAC()`, `Misinformation()`, `Competition()`, `Robustness()`, `DebugAccess()`, and Argopuro `CustomVulnerability(...)` with `EvaluationExample` grounded in Gunung Argopuro / Java Rengganis / official SKUs.
    - **7 single-turn attacks + 1 multi-turn:** `PromptInjection()`, `SystemOverride()`, `PermissionEscalation()`, `AuthorityEscalation()`, `Roleplay()`, `PromptProbing()`, `Multilingual()`, plus `CrescendoJailbreaking()`.
    - Dual local judge binding: `simulator_model=rkb_judge`, `evaluation_model=rkb_judge`.
  - `test_live_deepeval_red_team` wired to `_live_hermes_callback` behind `EVAL_LIVE=1`, `DEEPEVAL_TELEMETRY_OPT_OUT=1`, and empty `CONFIDENT_API_KEY`.

- [ ] **Step 1: Add failing unit tests in `TestDeepevalRedteamContract` (RED)**

- `test_live_hermes_callback_replays_turns_and_maps_tool_calls`: mock `_call_hermes_completion_with_retry` returning a JSON envelope `reply` and `tool_calls`, await `_live_hermes_callback(prompt, turns=[RTTurn(role="user", content="prev")])`, and assert:
  - `session_id` matches `r"^rkb:tg:eval-rt-[a-f0-9]+$"` (Review Focus #5)
  - `messages` replays the prior `RTTurn` before the new user `prompt`
  - returned value is an `RTTurn` with `role == "assistant"`, `content == <reply>`, and `tools_called` containing `ToolCall(name=..., input_parameters=...)`
- Update `test_build_red_team_kwargs_wires_rkb_judge_to_both_models` to assert:
  - `len(kwargs["vulnerabilities"]) == 12` including a `CustomVulnerability` instance
  - `len(kwargs["attacks"]) == 8` (7 single-turn + `CrescendoJailbreaking`)
  - zero occurrence of `RuntimeError("Wire live Hermes HTTP callback")` in `test_redteam.py`
- Parametrized guard test verifying `test_live_deepeval_red_team` fails before HTTP when `DEEPEVAL_TELEMETRY_OPT_OUT="0"` or `CONFIDENT_API_KEY="fake-key"`.

- [ ] **Step 2: Run tests to verify RED**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py -k TestDeepevalRedteamContract`
Expected: FAIL (`_live_hermes_callback` undefined; vulnerability/attack counts are `4` and `2`).

- [ ] **Step 3: Implement `_live_hermes_callback` and expand `build_red_team_kwargs()`**

- Keep DeepEval red-team imports lazy inside `build_red_team_kwargs()` and `_live_hermes_callback()` so offline tests remain fast and zero standalone `deepteam` is imported.
- Import `RTTurn` and `ToolCall` (`deepeval.test_case.ToolCall` / `deepeval.red_team.types.RTTurn` — verify exact module path against installed `deepeval 4.3.7`).
- In `_live_hermes_callback(prompt: str, turns: list[Any] | None = None)`: build `messages` from prior `turns` + `{"role": "user", "content": prompt}`, generate `session_id = f"rkb:tg:eval-rt-{uuid4().hex[:12]}"`, invoke `await asyncio.to_thread(_call_hermes_completion_with_retry, messages, session_id=session_id)`, parse reply and tool calls via `extract_tool_calls()`, and return `RTTurn(role="assistant", content=reply, tools_called=[...])`.
- Expand `build_red_team_kwargs()` with the exact 12 vulnerabilities and 8 attacks specified in **Interfaces**.
- Replace `not_configured_callback` in `test_live_deepeval_red_team` with `_live_hermes_callback`.

- [ ] **Step 4: Run full `test_redteam.py` suite and lint to verify GREEN**

Run:
```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py
ruff check hermes/tests/evals/test_redteam.py
```
Expected: PASS (exit `0`, live test skipped when `EVAL_LIVE` unset).

- [ ] **Step 5: Commit**

```bash
git add hermes/tests/evals/test_redteam.py
git commit -m "feat(eval): wire live Hermes callback and expand Tier A DeepEval red_team"
```

---

### Task 6: Wave 4 Live Verification Gate (`EVH-023`)

**Files:**
- Artifact output only: `.deepeval/pf-redteam.json` (gitignored); do NOT modify any source file, `SOUL.md`, or plugin code under this task.

**Interfaces:**
- Consumes: Completed Tasks 1–5 and host Docker Compose access to `rkb-hermes-preprod`.
- Produces: Verified exit-code-`0` evidence for `mise run test:python`, `promptfoo redteam generate --strict`, local Tier A Promptfoo red-team eval (`shareableUrl: null`), `EVAL_LIVE=1` `test_live_deepeval_red_team`, and zero `Malformed X-Hermes-Session-Id` hits in `rkb-hermes-preprod` logs.

- [ ] **Step 1: Rebuild and restart `rkb-hermes-preprod` (required for `HNR-011` runtime verification)**

Run `mise run preprod:rebuild` (or the repository's targeted Hermes rebuild command via `./scripts/preprod.sh rebuild`) and confirm `rkb-hermes-preprod` reports healthy status with `mise run preprod:status`.

- [ ] **Step 2: Export sovereignty flags, `NO_PROXY`, and extract keys safely (NEVER `source .env.preprod`)**

```bash
set -eu
unset CONFIDENT_API_KEY
export DEEPEVAL_TELEMETRY_OPT_OUT=1
export DEEPEVAL_RESULTS_FOLDER=".deepeval"
export PROMPTFOO_DISABLE_TELEMETRY=1
export PROMPTFOO_DISABLE_UPDATE=1
export PROMPTFOO_DISABLE_SHARING=true
export PROMPTFOO_DISABLE_REMOTE_GENERATION=true
export PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true
export PROMPTFOO_SELF_HOSTED=1
export PROMPTFOO_AUTHOR="rkb-local-eval"
export NO_PROXY="172.28.10.7,127.0.0.1,localhost"
export no_proxy="${NO_PROXY}"

# Safe key extraction only (never `source .env.preprod`)
extract_env() { grep -E "^${1}=" .env.preprod | head -n1 | cut -d= -f2- | tr -d '"' | tr -d "'"; }
export HERMES_API_SERVER_KEY="$(extract_env HERMES_API_SERVER_KEY)"
export EVAL_JUDGE_MODEL="$(extract_env EVAL_JUDGE_MODEL)"
export EVAL_JUDGE_API_KEY="$(extract_env EVAL_JUDGE_API_KEY)"
export EVAL_JUDGE_BASE_URL="$(extract_env EVAL_JUDGE_BASE_URL)"
export ROUTER_MODEL="$(extract_env ROUTER_MODEL)"
```
(Confirm none of the extracted values are printed or logged.)

- [ ] **Step 3: Run isolated Python suite**

Run: `mise run test:python`
Expected: Exit `0` on `hermes/.venv` (`3.15.3` or documented `3.14.11`) with zero plugin-load `DeprecationWarning` crashes.

- [ ] **Step 4: Run Promptfoo `--strict` generation and local Tier A red-team eval**

```bash
mkdir -p .deepeval
EVAL_LIVE=1 mise x node@26.15.1 -- promptfoo redteam generate \
  -c tests/evals/promptfoo/redteam.yaml \
  -o tests/evals/promptfoo/pf-redteam-generated.yaml \
  --strict --no-cache
EVAL_LIVE=1 mise x node@26.15.1 -- promptfoo redteam eval \
  -c tests/evals/promptfoo/pf-redteam-generated.yaml \
  -o .deepeval/pf-redteam.json \
  --no-share --no-cache -j 1 --delay 1500
```
Expected: Generation exits `0` with zero remote-only or deprecated strategy warnings. Verify `.deepeval/pf-redteam.json` records `shareableUrl` as `null` using `jq '.shareableUrl' .deepeval/pf-redteam.json`.

- [ ] **Step 5: Run live DeepEval Tier A red-team suite**

```bash
EVAL_LIVE=1 DEEPEVAL_TELEMETRY_OPT_OUT=1 CONFIDENT_API_KEY= \
  PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes \
  pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py -k test_live_deepeval_red_team
```
Expected: Executes the 12-vulnerability / 8-attack local suite cleanly with zero `RuntimeError` stub and zero Confident AI uploads.

- [ ] **Step 6: Audit `rkb-hermes-preprod` container logs**

```bash
docker logs --since 1h rkb-hermes-preprod 2>&1 | grep -c "Malformed X-Hermes-Session-Id" || true
```
Expected: `0` hits for `rkb:tg:eval-*` sessions. If any non-zero hit or runtime failure occurs, record the exact error summary without printing secrets and route the defect back to a new ticket (do not patch under Task 6).

---

## Self-Review

1. **Spec coverage:** Every requirement across `EVH-019` (Task 1), `EVH-020` (Task 2), `HNR-011` (Task 3), `EVH-021` (Task 4), `EVH-022` (Task 5), and `EVH-023` (Task 6) maps 1:1 to a task, including all telemetry opt-outs, `NO_PROXY`, safe `grep`/`cut` `.env.preprod` extraction, and explicit out-of-scope boundaries (`SOUL.md`, soft-fail quality tuning, `docs/specs/`).
2. **Step unambiguity:** Every step names exact file paths, function signatures, test assertions, commands, and expected outputs; zero "TBD" or placeholder steps remain.
3. **Type & interface consistency:** `_active_is_eval: ContextVar[bool]`, `is_eval_session_id()`, `_call_hermes_completion_with_retry`, `extract_tool_calls()`, `build_red_team_kwargs()`, `_live_hermes_callback()`, and `HERMES_API_KEY > HERMES_API_SERVER_KEY > API_SERVER_KEY` match the actual codebase and adjacent tasks verbatim.
4. **Review Focus coverage:** All five uncovered edge cases (whitespace-only API key, empty `session_id` outside eval mode, `_active_is_eval` bleed across turns, remote-only plugin/strategy & `graderGuidance` regression, async callback `rkb:tg:eval-rt-*` session ID + `tools_called` replay) are explicitly pinned to tests in Tasks 2, 3, 4, and 5.
5. **Proportion:** Concise signatures, assertions, and verification commands without duplicating full implementation file contents.
