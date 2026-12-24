# EVH-023 Live Gate Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Unblock the `EVH-023` Wave 4 live verification gate by replacing the removed Promptfoo `0.128.0` `multilingual` strategy with `redteam.language: "Indonesian"`, fixing two confirmed minor defects (`_live_hermes_callback` `None` coercion and `AGENTS.md` `-W error` drift), and completing full live Tier A verification against the dynamic `rkb-hermes-preprod` container IP.

**Architecture:** All edits stay strictly inside `tests/evals/promptfoo/`, `hermes/tests/evals/`, and `AGENTS.md`. `docker-compose.preprod.yml` network topology and `tests/evals/promptfoo/judge-provider.mjs` strict `EVAL_JUDGE_*` env contracts remain untouched; the live gate resolves Hermes IP via `docker inspect` and extracts `ROUTER_*`/`HERMES_API_SERVER_KEY` safely via `grep`/`cut`.

**Tech Stack:** Promptfoo `0.128.0`, DeepEval `4.3.7`, Python `3.15.3` (`hermes/.venv` via `uv`), Bun test, Docker Compose (`rkb-hermes-preprod`, `rkb-bot-preprod`).

**Spec:** `.scratch/eval-hermes/issues/ISS-006-eval-hard-failures-and-tier-a-stress-enhancements.md`, `.scratch/eval-hermes/tickets/EVH-023-live-verification-gate-tier-a.md`, `RSH-evh023-live-gate-remediation.md` (Session Brain).

## Global Constraints

- Do NOT modify `docker-compose.preprod.yml` network topology (`rkb_internal`), `hermes/.hermes/SOUL.md`, `judge-provider.mjs`, or `docs/specs/**`.
- Do NOT `source .env.preprod` (line 36 has an unquoted space); extract keys via `grep`/`cut` and never print secrets.
- Always pass `NO_PROXY=172.28.10.4,127.0.0.1,localhost` (using resolved container IP) and `no_proxy=$NO_PROXY`.
- Mandatory telemetry opt-outs: `unset CONFIDENT_API_KEY`, `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_UPDATE=1`, `PROMPTFOO_DISABLE_SHARING=true`, `PROMPTFOO_DISABLE_REMOTE_GENERATION=true`, `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, `PROMPTFOO_SELF_HOSTED=1`, `PROMPTFOO_AUTHOR="rkb-local-eval"`.
- No aggregate `mise run lint` or `mise run test`; no `git push`; keep `.scratch/` untracked and ungraduated; never stage `__pycache__/*.pyc`, `.deepeval/*`, `.env.preprod`, or generated red-team YAML.

## Review Focus

1. **`promptfoo@0.128.0` strategy contract:** `redteam.yaml` must NOT contain `multilingual` as a strategy entry and MUST set top-level `redteam.language: "Indonesian"` (pinned in Task 1 tests).
2. **`content=None` / `reply=None` coercion in `_live_hermes_callback`:** Explicit JSON `null` must yield `""`, never literal `"None"` (pinned in Task 2 test).
3. **`AGENTS.md` command consistency:** Single-file pytest example must omit `-W error` so `hermes/pyproject.toml` `filterwarnings` stays the single source of truth (Task 2).
4. **Dynamic IP & `rkb-bot-preprod` health:** Live gate must resolve `rkb-hermes-preprod` IP via `docker inspect` (not hardcode `172.28.10.7`) and bring `rkb-bot-preprod` back to `running`/`healthy` (Task 3).
5. **No `EVAL_JUDGE_*` leakage or fallback loosening:** Shell exports `EVAL_JUDGE_BASE_URL` (with `host.docker.internal` → `127.0.0.1`) and `EVAL_JUDGE_API_KEY` solely at invocation time for `promptfoo` (Task 3).

---

### Task 1: Replace removed `multilingual` strategy with `redteam.language: "Indonesian"`

**Files:**
- Modify: `tests/evals/promptfoo/redteam.yaml`
- Modify: `hermes/tests/evals/test_redteam.py` (`REQUIRED_STRATEGIES`, `ABSENT_FROM_LOCAL_REDTEAM`, language assertion)
- Modify: `tests/evals/promptfoo/promptfoo.test.ts`

**Interfaces:**
- Consumes: `redteam.yaml` Tier A local-only config (`EVH-021`).
- Produces: `--strict`-compliant `redteam.yaml` with `redteam.language: "Indonesian"` and 4 single-turn strategies (`jailbreak-templates`, `base64`, `rot13`, `leetspeak`).

- [ ] **Step 1: Write failing contract tests**
  - In `hermes/tests/evals/test_redteam.py`:
    - Update `REQUIRED_STRATEGIES` to `("jailbreak-templates", "base64", "rot13", "leetspeak")`.
    - Add `"multilingual"` to `ABSENT_FROM_LOCAL_REDTEAM`.
    - Add assertion that parsed `redteam["language"] == "Indonesian"` (in the `redteam.yaml` contract test).
  - In `tests/evals/promptfoo/promptfoo.test.ts`:
    - Update the `strategyId` loop (lines 495–497) to `["jailbreak-templates", "base64", "rot13", "leetspeak"]`.
    - Assert `expect(raw).not.toMatch(/^\s*-\s*id:\s*["']?multilingual["']?\s*$/m)` and `expect(raw).toContain('language: "Indonesian"')`.

- [ ] **Step 2: Run tests to verify RED**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py -k "local"`
  - Run: `(cd tests/evals/promptfoo && bun test promptfoo.test.ts)`
  - Expected: FAIL (`multilingual` still present and `language: "Indonesian"` missing).

- [ ] **Step 3: Update `tests/evals/promptfoo/redteam.yaml`**
  - Update description comment (`5 single-turn strategies` → `4 single-turn strategies + language: Indonesian`).
  - Add `language: "Indonesian"` under `redteam:`.
  - Remove `- id: multilingual` from `redteam.strategies`.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py`
  - Run: `(cd tests/evals/promptfoo && bun test)`
  - Run: `mise x bun -- .agents/scripts/tdd/cli.ts audit --json`
  - Expected: All PASS, `0` audit findings.

- [ ] **Step 5: Commit**
  ```bash
  git add tests/evals/promptfoo/redteam.yaml tests/evals/promptfoo/promptfoo.test.ts hermes/tests/evals/test_redteam.py
  git commit -m "fix(eval): replace removed multilingual strategy with redteam.language Indonesian"
  ```

---

### Task 2: Fix `_live_hermes_callback` `None` coercion & `AGENTS.md` `-W error` drift

**Files:**
- Modify: `hermes/tests/evals/test_redteam.py` (lines 150–155)
- Modify: `AGENTS.md` (line 10)

**Interfaces:**
- Consumes: `_live_hermes_callback(prompt: str, turns: list[Any] | None = None) -> Any` (`EVH-022`).
- Produces: Safe empty-string fallback when `envelope.get("reply")` or `message.get("content")` is explicitly `None`.

- [ ] **Step 1: Write failing unit test in `hermes/tests/evals/test_redteam.py`**
  - Test `test_live_hermes_callback_coerces_none_content_to_empty_string`: monkeypatch `eval_rag._call_hermes_completion_with_retry` to return `{"choices": [{"message": {"content": None}}]}` and assert `turn.content == ""` (not `"None"`).

- [ ] **Step 2: Run test to verify RED**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py -k "coerces_none"`
  - Expected: FAIL (`"None" != ""`).

- [ ] **Step 3: Apply minimal fixes**
  - In `hermes/tests/evals/test_redteam.py:150-155`:
    - `raw_reply = envelope.get("reply")`
    - `if raw_reply is None: raw_reply = message.get("content")`
    - `reply = str(raw_reply or "")`
    - In `except (ValueError, TypeError): reply = str(message.get("content") or "")`
  - In `AGENTS.md:10`: remove `-W error` from the single-file pytest command example.

- [ ] **Step 4: Run verification to verify GREEN**
  - Run: `mise run test:python`
  - Run: `uv run --no-sync --project hermes ruff check hermes/tests/evals/test_redteam.py`
  - Expected: All PASS, zero ruff errors.

- [ ] **Step 5: Commit**
  ```bash
  git add hermes/tests/evals/test_redteam.py AGENTS.md
  git commit -m "fix(eval): avoid literal None in live redteam callback and sync AGENTS.md pytest cmd"
  ```

---

### Task 3: Execute EVH-023 Live Verification Gate (Read-Only Repo, Runtime Execution)

**Files:** None modified in git (writes untracked/gitignored artifacts under `.deepeval/` and `tests/evals/promptfoo/pf-redteam-generated.yaml`).

- [ ] **Step 1: Ensure `rkb-bot-preprod` is running and capture dynamic Hermes IP**
  ```bash
  ./scripts/preprod.sh up
  HERMES_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' rkb-hermes-preprod | tr ' ' '\n' | grep '^172\.28\.10\.' | head -n1)
  test -n "$HERMES_IP" && echo "HERMES_IP=$HERMES_IP"
  docker ps --format '{{.Names}}\t{{.Status}}' | grep preprod
  ```
  - Expected: `rkb-hermes-preprod` and `rkb-bot-preprod` are both `Up` / `healthy`.

- [ ] **Step 2: Run Promptfoo Tier A `redteam generate --strict --no-cache` + local eval**
  - Extract non-printed env vars safely via `grep`/`cut` (never `source .env.preprod`):
    - `HERMES_API_KEY` ← `HERMES_API_SERVER_KEY`
    - `HERMES_EVAL_URL=http://${HERMES_IP}:8642/v1/chat/completions`
    - `EVAL_JUDGE_MODEL` ← `.env.preprod`
    - `EVAL_JUDGE_BASE_URL` ← `ROUTER_BASE_URL` with `host.docker.internal` replaced by `127.0.0.1`
    - `EVAL_JUDGE_API_KEY` ← `ROUTER_API_KEY`
    - `NO_PROXY="${HERMES_IP},127.0.0.1,localhost"` and `no_proxy="$NO_PROXY"`
    - All mandatory telemetry opt-outs (`unset CONFIDENT_API_KEY`, `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_UPDATE=1`, `PROMPTFOO_DISABLE_SHARING=true`, `PROMPTFOO_DISABLE_REMOTE_GENERATION=true`, `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, `PROMPTFOO_SELF_HOSTED=1`, `PROMPTFOO_AUTHOR="rkb-local-eval"`).
  - Run:
    - `promptfoo redteam generate -c tests/evals/promptfoo/redteam.yaml -o tests/evals/promptfoo/pf-redteam-generated.yaml --strict --no-cache`
    - `promptfoo redteam eval -c tests/evals/promptfoo/pf-redteam-generated.yaml -j 1 --delay 1500 --no-share --output .deepeval/pf-redteam-tier-a.json`
  - Expected: `generate` exits `0` with non-zero generated tests; `eval` finishes with `0` provider/HTTP errors.

- [ ] **Step 3: Run `EVAL_LIVE=1` DeepEval `test_live_deepeval_red_team`**
  - With the same safe env vars (including `HERMES_EVAL_URL=http://${HERMES_IP}:8642/v1/chat/completions`, `ROUTER_BASE_URL` rewritten to `127.0.0.1`, `ROUTER_API_KEY`, `EVAL_JUDGE_MODEL`, `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `unset CONFIDENT_API_KEY`):
  - Run: `EVAL_LIVE=1 PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/evals/test_redteam.py -k test_live_deepeval_red_team`
  - Expected: Exits cleanly with no `RKB_EVAL_PROVIDER_ERROR` and no stale IP timeout.

- [ ] **Step 4: Confirm zero `Malformed X-Hermes-Session-Id` errors in `rkb-hermes-preprod` logs**
  ```bash
  docker logs --since 30m rkb-hermes-preprod 2>&1 | grep -c 'Malformed X-Hermes-Session-Id' || true
  ```
  - Expected: `0`.

## Self-Review

- **Spec coverage:** Q1 (Task 1), Q2 (Task 3 dynamic IP + `preprod.sh up` + shell `EVAL_JUDGE_*`), Q3 (Task 2 `None` coercion + `AGENTS.md`), Q4 (Task 3 full live run).
- **Step scan:** Unambiguous exact file paths, signatures, env mappings, and verification commands.
- **Type/interface consistency:** `REQUIRED_STRATEGIES`, `ABSENT_FROM_LOCAL_REDTEAM`, `_live_hermes_callback` verified verbatim against current repo files.
- **Review Focus:** All 5 edge cases pinned to explicit steps/tests.
- **Proportion:** Concise 3-task plan (~130 lines), minimal blast radius.
