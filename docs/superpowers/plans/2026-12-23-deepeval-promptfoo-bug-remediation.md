# DeepEval, Promptfoo & Hermes Persona Bug Remediation Plan

> **For agentic workers:** Execute Wave 1 tickets in parallel (mutually disjoint `scope_paths`, zero One-Way Doors), then run Wave 2 live verification, and execute conditional Wave 3 **only** if `conv-order-001` remains `< 0.85` after `EVH-011`.

**Date:** `2026-12-23`
**Goal:** Remediate live evaluation harness defects **B1, B2, B3, W1** (`eval-hermes` `ISS-004`, `TECH-083` §8) and perform measure-first triage of **B4** (`hermes-nousresearch` `ISS-004`, `TECH-082` §8) without speculative `SOUL.md` edits.
**Tech Stack:** Python (`pytest`, `deepeval==4.3.7`), Bun (`bun test`), Promptfoo `0.128.0`, local-only telemetry opt-out (`DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`).

---

## Wave 1 — Parallel L1 Harness Fixes (`one_way_doors: []`, Disjoint `scope_paths`)

All three tickets have `blocked_by: []` and zero overlapping file paths.

| Ticket | Invariant | Scope Paths | Summary |
| :--- | :--- | :--- | :--- |
| **`EVH-011`** | `EV-INV-17` (B1) | `hermes/tests/evals/judge.py`, `hermes/tests/evals/test_judge_adapter.py` | Narrow `_ORDER_ID_RE` with `(?!(?:ARG\|ROB\|BLD\|DRP)-)` so public catalog SKUs survive `scrub_indonesian_pii()` while real order/invoice IDs remain `[OrderId]`. |
| **`EVH-012`** | `EV-INV-18` (B2), `EV-INV-20` (W1) | `hermes/tests/evals/test_rag_and_trajectory.py` | Add `extract_tool_calls(message)` preserving `input_parameters` for `ArgumentCorrectnessMetric` (keeping `extract_tools_called()` backward-compatible) and migrate `TurnParams` → `MultiTurnParams` (including fake unit-test module at lines `189-199`). |
| **`EVH-013`** | `EV-INV-19` (B3) | `tests/evals/promptfoo/promptfooconfig.yaml`, `tests/evals/promptfoo/redteam.yaml`, `tests/evals/promptfoo/promptfoo.test.ts` | Set `url: "{{env.HERMES_EVAL_URL \| default('http://127.0.0.1:8642/v1/chat/completions')}}"` in both YAMLs and add L1 assertions (forbidding `$VAR`/`${VAR}`, keeping `sharing: false`). |

### Wave 1 Exit Criteria
- `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_judge_adapter.py hermes/tests/evals/test_rag_and_trajectory.py` exits `0` with zero `TurnParams` `DeprecationWarning`.
- `bun test tests/evals/promptfoo/promptfoo.test.ts` exits `0`.
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json` exits `0`.

---

## Wave 2 — Live Verification (`eval:deepeval`, `eval:promptfoo`, Conditional `eval:redteam`)

Run **only after** all Wave 1 tickets pass L1 gates and confirm local-only opt-out env vars (`DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `CONFIDENT_API_KEY` unset):

1. **DeepEval live re-run (`eval:deepeval`):**
   - Confirm `HERMES_EVAL_URL`, `HERMES_API_KEY`, `EVAL_JUDGE_MODEL`, `EVAL_JUDGE_BASE_URL`, `EVAL_JUDGE_API_KEY` are set.
   - Verify `tool-catalog-001` no longer sees `[OrderId]` for `RKB-ARG-*` SKUs.
   - Verify `test_live_stage1_argument_correctness` passes with populated `ToolCall.input_parameters` (no longer guaranteed `0.0`). Note whether live Hermes `/v1/chat/completions` includes `message["tool_calls"]` on the wire.
   - Record the unredacted `conv-order-001` `ConversationalGEval` score and full turn-1 + turn-2 transcript.
2. **Promptfoo live re-run (`eval:promptfoo`):**
   - Verify `HERMES_EVAL_URL` is exported in the runner shell (or passed via `--env-file`) and `PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS` / `PROMPTFOO_DISABLE_TEMPLATING` are **unset**.
   - Run `PROMPTFOO_DISABLE_TELEMETRY=1 promptfoo validate -c tests/evals/promptfoo/promptfooconfig.yaml` and execute `eval:promptfoo`; confirm zero `Invalid URL` errors.
3. **Conditional `eval:redteam`:**
   - Run `eval:redteam` only after `eval:promptfoo` passes cleanly with zero config/URL errors.

---

## Wave 3 — Conditional `hermes/.hermes/SOUL.md:48` Slot-Retention Edit (`[One-Way Door]`)

- **Gate:** Execute Wave 3 **ONLY IF** `conv-order-001` still scores **`< 0.85`** in Wave 2 *after* `EVH-011` (B1) removes `[OrderId]` SKU redaction.
- **If `conv-order-001 >= 0.85`:** Do **not** edit `hermes/.hermes/SOUL.md`. Close `B4` with zero runtime change.
- **If `conv-order-001 < 0.85`:** Request explicit `[One-Way Door]` sign-off for `hermes/**`, add the single approved slot-retention clarification sentence from `TECH-082` §8 (`INV-23`) at `hermes/.hermes/SOUL.md:48`, then re-run the full Stage 1 suite to verify zero Argopuro terroir or persona regression.

---

## Rollback & Stop Conditions

- Wave 1 rollback is per-ticket via `git restore` on its disjoint `scope_paths` and `lease revoke`.
- Stop immediately if `eval:promptfoo` still reports `Invalid URL` (check `PROMPTFOO_DISABLE_TEMPLATING`, `HERMES_EVAL_URL` export, or switch to a tiny `file://` `.mjs` provider wrapper per `TECH-083` §8 discussion).
- Never lower DeepEval thresholds (`0.85`), disable `_ORDER_ID_RE` for real order/invoice IDs, or use `$VAR`/`${VAR}` in Promptfoo YAMLs.
