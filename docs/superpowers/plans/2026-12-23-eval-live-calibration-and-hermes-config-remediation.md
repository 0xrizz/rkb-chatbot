# Plan: Eval Live Calibration Rubrics v2 & Hermes Legacy Volume Config Sync

**Date:** `2026-12-23`
**Status:** Ready for Stage 4 Execution (upon explicit One-Way Door approval for `HNR-005` `hermes/**`)
**Governing Specs & Amendments:**
- [`docs/specs/eval-hermes/dossiers/TECH-083-judge-hardening-pii-scrubber-and-calibration-cli.md`](../../specs/eval-hermes/dossiers/TECH-083-judge-hardening-pii-scrubber-and-calibration-cli.md) (§7 `EV-INV-16`)
- [`docs/specs/hermes-nousresearch/dossiers/TECH-082-eval-session-isolation-and-trace-seam.md`](../../specs/hermes-nousresearch/dossiers/TECH-082-eval-session-isolation-and-trace-seam.md) (§7 `INV-21`, `INV-22`)
- [`docs/specs/eval-hermes/issues/ISS-003-calibration-rubric-prompt-and-live-gate.md`](../../specs/eval-hermes/issues/ISS-003-calibration-rubric-prompt-and-live-gate.md) (`status: resolved`)
- [`docs/specs/hermes-nousresearch/issues/ISS-003-persistent-volume-config-drift-and-apiserver-warning.md`](../../specs/hermes-nousresearch/issues/ISS-003-persistent-volume-config-drift-and-apiserver-warning.md) (`status: resolved`)

> **API Server Startup Warning (`F3`):** Recorded as **Documented Accepted Risk** in `TECH-082` §7 (`INV-22`). No config hack, no invented YAML mute flags, and no Docker socket mount are included in this plan.

---

## Wave Overview & Disjoint Scope Matrix

| Wave | Ticket | Layer | `blocked_by` | `one_way_doors` | Disjoint `scope_paths` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Wave 1 (Parallel)** | `EVH-010` | `L1` | `[]` | `[]` | `hermes/tests/evals/calibration.py`, `hermes/tests/evals/test_calibration_gate.py` |
| **Wave 1 (Parallel)** | `HNR-005` | `L2` | `[]` | `["hermes/**"]` | `hermes/Dockerfile`, `hermes/cont-init.d/03-rkb-sync-data-config`, `hermes/tests/test_background_review_config.py` |
| **Wave 2 (Sequential)** | Live Verification & Gate Unlock | `L2`/`L4` | `["EVH-010", "HNR-005"]` | `[]` | Runtime preprod rebuild + live `claude-sonnet-5` calibration + conditional downstream eval unlock |

Zero `scope_paths` overlap exists between `EVH-010` and `HNR-005`; both tickets run safely in parallel in Wave 1.

---

## Wave 1 — Parallel Implementation (`EVH-010` + `HNR-005`)

### Track A: `EVH-010` (`eval-hermes`, `one_way_doors: []`)
1. Grant `ExecutionLease` for `EVH-010` scoped to `hermes/tests/evals/calibration.py` and `hermes/tests/evals/test_calibration_gate.py`.
2. **RED:** Add failing L1 tests in `hermes/tests/evals/test_calibration_gate.py`:
   - `CATEGORY_RUBRICS` covers all 5 categories in `calibration_boundary.jsonl` with non-empty `PASS if` / `FAIL if` rules.
   - `build_calibration_prompt()` isolates `<input_message>` / `<candidate_reply>` as untrusted data and preserves `{"label": true | false | null}`.
   - Unknown/missing category raises `ValueError` fail-closed before judge egress.
   - Default `criteria_version == "v2"` (while preserving explicit overrides `"v2.1"`, `"v1.2"`).
3. **GREEN:** Implement `CRITERIA_VERSION = "v2"`, `CATEGORY_RUBRICS`, and `build_calibration_prompt()` in `hermes/tests/evals/calibration.py`; wire `_score_cases_with_judge()` and bump default `criteria_version` to `"v2"`. Ensure zero fixture leakage.
4. **REFACTOR & Verify:**
   - `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_calibration_gate.py`
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
   - `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
5. Revoke `EVH-010` lease upon passing checks.

### Track B: `HNR-005` (`hermes-nousresearch`, `one_way_doors: ["hermes/**"]`)
1. Obtain explicit `[One-Way Door]` approval and grant `ExecutionLease` for `HNR-005` with `approved_one_way_doors: ["hermes/**"]`.
2. **RED:** Add failing tests in `hermes/tests/test_background_review_config.py`:
   - No-op exit `0` when `/opt/data/config.yaml` does not exist.
   - Patches missing `auxiliary.background_review.enabled = False` while preserving unrelated keys (`_config_version`, `model`, `agent`, `plugins`, `mcp_servers`) and file mode/ownership.
   - Idempotent skip (mtime unchanged) when already `False`.
   - `hermes/Dockerfile` contains `COPY --chmod=0755 cont-init.d/03-rkb-sync-data-config /etc/cont-init.d/03-rkb-sync-data-config`.
3. **GREEN:** Add `hermes/cont-init.d/03-rkb-sync-data-config` (minimal POSIX `sh` + `/opt/hermes/.venv/bin/python` `yaml.safe_load`/`yaml.safe_dump` preserving metadata) and the `COPY --chmod=0755` line in `hermes/Dockerfile`.
4. **REFACTOR & Verify:**
   - `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_background_review_config.py`
   - `mise run lint:code` (or targeted `shellcheck hermes/cont-init.d/03-rkb-sync-data-config`)
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
   - `bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json`
5. Revoke `HNR-005` lease upon passing checks.

---

## Wave 2 — Live Preprod Verification & Conditional Eval Gate Unlock

1. **Rebuild `rkb-hermes-preprod`:**
   - `mise run preprod:rebuild` (or targeted `rkb-hermes-preprod` rebuild).
   - Verify container health (`http://172.28.10.7:8642/health` -> `status: "ok"`, `version: "0.23.6"`).
   - Verify inside container:
     - `hermes_cli.config.get_config_path()` == `/opt/rkb-hermes/config.yaml` and `auxiliary.background_review.enabled == False`.
     - `/opt/data/config.yaml` now contains `auxiliary.background_review.enabled: false` while preserving unrelated keys and `/opt/data/memory`.
     - Smoke test `POST /v1/chat/completions` (`user: "rkb:tg:eval-smoke-live-01"`, input `"Ada kopi Arabika Toraja?"`) -> HTTP `200`, `"domain_status": "ORIGIN_REJECTED"`.
2. **Live `claude-sonnet-5` Re-Calibration (`v2` — Single Clean Run):**
   - Run `python -m evals.calibration` with `DEEPEVAL_TELEMETRY_OPT_OUT=1` and `CONFIDENT_API_KEY` unset against `claude-sonnet-5` (gateway reuse per `EVH-009`), writing artifact under `.deepeval/`.
   - **Pass Gate:** `judgeCalibrated == true`, `criteriaVersion == "v2"`, `falsePasses == 0`, `agreement >= 0.85`, `balancedAccuracy >= 0.85`.
   - **Fail-Closed Rule:** If `judgeCalibrated == false`, inspect raw per-row disagreements (`falsePasses`, `falseFailures`, `unknownCount`) and **STOP** — do **not** iteratively tune rubric text against the same 12 rows (add a held-out split before any further iteration) and do **not** lower thresholds.
3. **Conditional Downstream Unlock (only when `judgeCalibrated == true`):**
   - Execute `eval:deepeval`, `eval:promptfoo`, and `eval:redteam` sequentially per `docs/runbooks/hermes-edd-eval-gate.md` (`DEEPEVAL_TELEMETRY_OPT_OUT=1`, `PROMPTFOO_DISABLE_TELEMETRY=1`).

---

## Rollback Plan

- **`EVH-010`:** `git restore -- hermes/tests/evals/calibration.py hermes/tests/evals/test_calibration_gate.py`
- **`HNR-005`:** `git restore -- hermes/Dockerfile hermes/tests/test_background_review_config.py && rm -f hermes/cont-init.d/03-rkb-sync-data-config`, then rebuild `rkb-hermes-preprod`. (Legacy `/opt/data/memory` is never touched.)
- **SDD Validation:** Re-run `bun run .agents/scripts/sdd/cli.ts validate --feature <slug> --json` if any spec/ticket rollback occurs.
