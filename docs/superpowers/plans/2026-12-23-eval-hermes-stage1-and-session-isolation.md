# Hermes Eval Stage 1 & Session Isolation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the `hermes-nousresearch` eval-session isolation & sanitized offline trace seam (`TECH-082`: `HNR-001`–`HNR-004`) together with the `eval-hermes` Stage 1 judge hardening, Indonesian PII scrubbing, lifted-cap calibration CLI, stratified dataset, ergonomics, and local-only OWASP Agentic red-team suite (`TECH-083`–`TECH-084`: `EVH-001`–`EVH-006`).

**Architecture:** Two parallel, disjointly scoped tracks execute across three waves. Track A (`hermes-nousresearch`, `one_way_doors: ["hermes/**"]`) keeps production `SESSION_ID_RE` strictly numeric while adding `EVAL_SESSION_ID_RE`/`is_eval_session_id()`, an `eval:` telemetry hash namespace, explicit `rkb_memory` eval bypasses, a `v0.23.6` `background_review` runtime audit, `9` canonical `ALLOWED_SKUS` rule parity, and the allowlist-first `SanitizedOfflineTraceV1` serializer. Track B (`eval-hermes`) exposes `handoff_admin`/`tools_called` in `transform.mjs`, aligns `.mise.toml` `[tasks.eval*]` and the runbook to `node = "22.14.0"`, hardens `RkbJudgeLLM` with fail-closed cross-family separation, allowlist-first Indonesian PII scrubbing, and stdlib `claude-sonnet-5` transport, lifts the calibration cap with tri-state `"Unknown"` collapse guards, curates `50–60` stratified live cases + `30` open-coded traces, and enables local-only OWASP Agentic Promptfoo + `deepeval.red_team` coverage.

**Tech Stack:** Python `3.12.8` (stdlib `urllib.request`, `re`, `hashlib`, `json`, `sqlite3`; `pytest`; locked `deepeval==4.3.7` via `uv`), Node `22.14.0` / Bun `1.4.4` (`promptfoo` CLI, ESM `.mjs`, `bun test`), `mise` task runner, Docker (`nousresearch/hermes-agent` `v0.23.6` on `rkb_internal` `172.28.10.0/24`).

**Spec:**
- `docs/specs/hermes-nousresearch/spec.draft.md` (`TECH-082`)
- `docs/specs/hermes-nousresearch/dossiers/TECH-082-eval-session-isolation-and-trace-seam.md`
- `docs/specs/eval-hermes/spec.draft.md` (`TECH-083`, `TECH-084`)
- `docs/specs/eval-hermes/dossiers/TECH-083-judge-hardening-pii-scrubber-and-calibration-cli.md`
- `docs/specs/eval-hermes/dossiers/TECH-084-stage1-eval-expansion-ergonomics-and-redteam.md`

## Global Constraints

- **One-Way Door Gate:** `HNR-001`, `HNR-002`, and `HNR-004` declare `one_way_doors: ["hermes/**"]` and MUST receive `approved_one_way_doors: ["hermes/**"]` on their active `ExecutionLease` before editing any file under `hermes/**` (plugins or config).
- **Production Session Regex Immutability:** `SESSION_ID_RE` MUST remain strictly `\Arkb:tg:([0-9]+):v([0-9]+)\Z`; never widen it for `eval-*` IDs.
- **Zero New Runtime Dependencies:** `hermes/pyproject.toml` runtime `dependencies` remain `redis==8.2.1`; no `anthropic`, `openai`, `httpx`, `deepeval`, `jsonschema`, or standalone `deepteam` may be added.
- **Excluded Stack Tools & Harness Hygiene:** Zero `happy-dom`, `vitest`, `drizzle`, `d1`, or coding-agent harness tooling inside `hermes/`.
- **Local-Only Telemetry Sovereignty:** All eval runs MUST export `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `DEEPEVAL_RESULTS_FOLDER=".deepeval"`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_UPDATE=1`, `PROMPTFOO_DISABLE_SHARING=true`, `PROMPTFOO_DISABLE_REMOTE_GENERATION=true`, `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, `PROMPTFOO_SELF_HOSTED=1`, `PROMPTFOO_AUTHOR="rkb-local-eval"`, pass `--no-share --no-cache`, keep `CONFIDENT_API_KEY` empty/unset, inspect locally via `deepeval inspect` (never `deepeval view`), and NEVER pass `--remote`.
- **Banned Hosted Promptfoo Strategies:** `poison`, `audio`, `citation`, `gcg`, `goat`, `jailbreak:composite`, `jailbreak:goblin`, `jailbreak:hydra` are prohibited; all Promptfoo YAML env vars MUST use quoted Nunjucks `'{{env.VAR_NAME}}'` syntax.
- **Zero Stdout PII & Allowlist-First Egress:** `_rkb_telemetry.py` MUST NOT emit raw text, phone numbers, emails, or tool arguments to stdout, and MUST NOT populate `gen_ai.conversation.id` with a hash fallback (keep redacted digest in `rkb.session_hash`).
- **Closed Domain Specs Read-Only:** `terroir-defense`, `catalog-discovery`, and `brewing-consultation` are read-only taxonomy sources; never edit them.
- **Evaluator Lock & Granular CLIs:** `tests/e2e/**` is evaluator-only (`planner`/`architect` / `self`). Never invoke aggregate `mise run test` or `mise run lint`; use granular `pytest`, `bun test`, and `.agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2|L3|L4> --json`.
- **Secret Safety:** Never print, log, or commit API keys or gateway secrets during live compatibility checks (`EVH-003`) or live eval runs (`EVH-005`/`EVH-006`).

## Review Focus

1. **Malformed `eval:` session IDs with trailing newline or uppercase characters (`"rkb:tg:eval-abc\n"`, `"rkb:tg:eval-UPPER"`):** Must return `False` from `is_eval_session_id()`, be ignored by `rkb_terroir` eval tracking, and collapse to `"anonymous0000000"` in `hash_session_id()` (pinned in Task 1).
2. **`rkb_memory` `post_llm_call` `pending_sessions` leak on eval bypass:** Even when short-circuiting on `is_eval_session_id(session_id)` or `is_eval_session_id(correlated_session)`, `corr_key` MUST still be popped from `pending_sessions` (pinned in Task 1).
3. **Malformed `EVAL_JUDGE_BASE_URL` (e.g., `"not-a-valid-url"`, `hostname is None`):** Must fail closed as **non-local** and invoke `scrub_indonesian_pii()` before any HTTP request attempt (pinned in Task 6).
4. **All-`"Unknown"` abstention collapse (`scorableCount == 0`) & `"Unknown"` denominator gaming:** `agreement` MUST keep `"Unknown"` (`None`) in the `totalCases` denominator and emit `RKB_EVAL_JUDGE_COLLAPSE` when `scorableCount == 0` or all decisive predictions match while human labels are mixed (pinned in Task 8).
5. **Default OpenAI model leak in `deepeval.red_team()`:** Leaving `simulator_model` or `evaluation_model` unset triggers OpenAI defaults (`gpt-3.5-turbo-0125` / `gpt-4o`); offline contract audit MUST fail closed unless hardened `RkbJudgeLLM` is passed to **both** parameters (pinned in Task 9).

---

## Execution Topology & Role Routing Matrix

| Ticket | Slug | Wave | `blocked_by` | Layer | `one_way_doors` | Execution Owner | Routing Rationale |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **HNR-001** | `hermes-nousresearch` | Wave 1 | `[]` | `L1` | `["hermes/**"]` | `lead-orchestrator` | Standard `RED -> GREEN -> REFACTOR` slice with `approved_one_way_doors: ["hermes/**"]` on lease. |
| **HNR-002** | `hermes-nousresearch` | Wave 1 | `[]` | `L2` | `["hermes/**"]` | **`self`** (runtime audit) + `lead-orchestrator` (parity test/config if split) | Requires live Docker container inspection of `nousresearch/hermes-agent` `v0.23.6` (image digest, pre/post SHA-256 of `SOUL.md`/`skills`/`knowledge`, async activity, stdout PII probe). |
| **HNR-003** | `hermes-nousresearch` | Wave 1 | `[]` | `L0` | `[]` | **`self`** (if `ExecutionLease` blocks `.agents/rules/**`), else `lead-orchestrator` | Single-line governance parity edit in `.agents/rules/rkb-hermes.md` (`8` -> `9 ALLOWED_SKUS`). |
| **EVH-001** | `eval-hermes` | Wave 1 | `[]` | `L1` | `[]` | `lead-orchestrator` | Standard Bun `RED -> GREEN -> REFACTOR` slice on `transform.mjs` and `promptfoo.test.ts`. |
| **EVH-002** | `eval-hermes` | Wave 1 | `[]` | `L0` | `[]` | `lead-orchestrator` | Standard config/docs slice on `.mise.toml` and `docs/runbooks/hermes-edd-eval-gate.md`. |
| **EVH-003** | `eval-hermes` | Wave 1 | `[]` | `L1` | `[]` | `lead-orchestrator` (offline TDD) + **`self`** (live gateway smoke check) | Unit tests run offline with mocked `urllib.request`; **`self`** runs the live `claude-sonnet-5` `/chat/completions` vs `/v1/messages` compatibility check without printing secrets. |
| **HNR-004** | `hermes-nousresearch` | Wave 2 | `["HNR-001"]` | `L1` | `["hermes/**"]` | `lead-orchestrator` | Standard Python `RED -> GREEN -> REFACTOR` slice with `approved_one_way_doors: ["hermes/**"]`. |
| **EVH-004** | `eval-hermes` | Wave 2 | `["EVH-003"]` | `L1` | `[]` | `lead-orchestrator` | Standard Python `RED -> GREEN -> REFACTOR` slice on `calibration.py`. |
| **EVH-006** | `eval-hermes` | Wave 2 | `["EVH-001","EVH-002","EVH-003"]` | `L4` | `[]` | `lead-orchestrator` (authoring + offline audit) + **`self`** (live red-team & `L4` gate) | Promptfoo/DeepEval configs authored under TDD; live `EVAL_LIVE=1` red-team execution and any `tests/e2e/**` evaluator-only checks belong strictly to **`self`**. |
| **EVH-005** | `eval-hermes` | Wave 3 | `["EVH-004"]` | `L2` | `[]` | `lead-orchestrator` (fixtures + offline wiring) + **`self`** (live `EVAL_LIVE=1` baseline) | Offline JSONL fixture curation and `ArgumentCorrectnessMetric` wiring via `lead-orchestrator`; live baseline execution via **`self`**. |
| **Final Gate** | Both slugs | Gate | All 10 | `L0`–`L4` | — | **`self`** + `adversarial-reviewer` | Whole-branch `.agents/scripts/exec/cli.ts review-package` + `sdd validate` + `tdd verify` + live `EVAL_LIVE=1` smoke verification. |

### Wave Schedule (Disjoint `scope_paths`)

```mermaid
flowchart LR
    subgraph W1["Wave 1 (Parallel, Disjoint scope_paths)"]
        HNR001["HNR-001 (lead-orchestrator, OWD)"]
        HNR002["HNR-002 (self audit, OWD)"]
        HNR003["HNR-003 (self if lease-blocked)"]
        EVH001["EVH-001 (lead-orchestrator)"]
        EVH002["EVH-002 (lead-orchestrator)"]
        EVH003["EVH-003 (lead-orchestrator + self smoke)"]
    end
    subgraph W2["Wave 2 (Parallel after deps)"]
        HNR004["HNR-004 (lead-orchestrator, OWD)"]
        EVH004["EVH-004 (lead-orchestrator)"]
        EVH006["EVH-006 (lead-orchestrator + self L4)"]
    end
    subgraph W3["Wave 3"]
        EVH005["EVH-005 (lead-orchestrator + self live)"]
    end
    GATE["Final Gate (adversarial-reviewer + self EVAL_LIVE=1)"]

    HNR001 --> HNR004
    EVH003 --> EVH004
    EVH001 --> EVH006
    EVH002 --> EVH006
    EVH003 --> EVH006
    EVH004 --> EVH005
    HNR002 --> GATE
    HNR003 --> GATE
    HNR004 --> GATE
    EVH005 --> GATE
    EVH006 --> GATE
```

> **Path Disjointness Check:** Across Wave 1, zero `scope_paths` overlap (`hermes/plugins/{_rkb_shared,_rkb_telemetry,rkb_memory/__init__,rkb_terroir/__init__}.py`, `hermes/config.yaml` + `hermes/.hermes/config.yaml`, `.agents/rules/rkb-hermes.md`, `tests/evals/promptfoo/{transform.mjs,promptfoo.test.ts}`, `.mise.toml` + `docs/runbooks/hermes-edd-eval-gate.md`, `hermes/tests/evals/{judge.py,test_judge_adapter.py}`). Across Wave 2, zero overlap (`hermes/plugins/_rkb_trace_export.py`, `hermes/tests/evals/calibration.py`, `tests/evals/promptfoo/redteam.yaml` + `hermes/tests/evals/test_redteam.py`).

---

## File Structure

| File | Action | Owning Ticket | Responsibility |
| :--- | :--- | :--- | :--- |
| `hermes/plugins/_rkb_shared.py` | Modify | `HNR-001` | Add `EVAL_SESSION_ID_RE` and `is_eval_session_id(session_id: object) -> bool`; keep `SESSION_ID_RE` unchanged. |
| `hermes/plugins/_rkb_telemetry.py` | Modify | `HNR-001` | Hash valid eval sessions under `f"{salt}:eval:{slug}"` -> `digest[:16]`; keep `rkb.session_hash`. |
| `hermes/plugins/rkb_memory/__init__.py` | Modify | `HNR-001` | Dual-branch import of `is_eval_session_id`; explicit bypass in `pre_llm_call`/`post_llm_call` with `pending_sessions.pop`. |
| `hermes/plugins/rkb_terroir/__init__.py` | Modify | `HNR-001` | Replace `_EVAL_SESSION_PREFIX` / `_is_eval_session` prefix check with shared `is_eval_session_id`. |
| `hermes/tests/test_eval_session_isolation.py` | Create | `HNR-001` | Offline L1 tests covering `EVAL_SESSION_ID_RE`, namespace hashing, `rkb_memory` bypass/tool rejection, `rkb_terroir` gate. |
| `hermes/config.yaml` | Modify (if trigger fires) | `HNR-002` | Audited `auxiliary.background_review.enabled` synced identically with `.hermes/config.yaml`. |
| `hermes/.hermes/config.yaml` | Modify (if trigger fires) | `HNR-002` | Audited `auxiliary.background_review.enabled` synced identically with `hermes/config.yaml`. |
| `hermes/tests/test_background_review_config.py` | Create | `HNR-002` | Config parity and fail-closed verdict matrix assertions for `auxiliary.background_review.enabled`. |
| `.agents/rules/rkb-hermes.md` | Modify | `HNR-003` | Align line 17 from `8 ALLOWED_SKUS` to `9 ALLOWED_SKUS` including `RKB-ARG-TESTER`. |
| `hermes/plugins/_rkb_trace_export.py` | Create | `HNR-004` | Stdlib-only `SanitizedOfflineTraceV1` allowlist validator/serializer + DeepEval single/multi-turn dict mappers. |
| `hermes/tests/test_trace_export.py` | Create | `HNR-004` | Offline L1 tests verifying allowlist validation, forbidden PII key rejection, and DeepEval dict mapping. |
| `tests/evals/promptfoo/transform.mjs` | Modify | `EVH-001` | Expose `handoff_admin` (default `false`) and `tools_called` (default `[]`) in `metadata`; keep fail-closed throws. |
| `tests/evals/promptfoo/promptfoo.test.ts` | Modify | `EVH-001` | Contract tests for `handoff_admin`/`tools_called` extraction, defaults, malformed types, and HTTP/envelope errors. |
| `docs/runbooks/hermes-edd-eval-gate.md` | Modify | `EVH-002` | Align every `node` pin to `22.14.0`, document working red-team `transform.mjs` path, reference `[tasks.eval*]`. |
| `.mise.toml` | Modify | `EVH-002` | Add `[tasks.eval:offline]`, `[tasks.eval:calibrate]`, `[tasks.eval:deepeval]`, `[tasks.eval:promptfoo]`, `[tasks.eval:redteam]`. |
| `hermes/tests/evals/judge.py` | Modify | `EVH-003` | Cross-family guard (`RKB_EVAL_SAME_FAMILY_JUDGE`), `scrub_indonesian_pii()`, `schema: BaseModel \| None = None`, dual stdlib transport. |
| `hermes/tests/evals/test_judge_adapter.py` | Modify | `EVH-003` | Mocked `urllib.request` L1 tests for cross-family guard, non-local PII scrubbing, malformed URLs, and protocol routing. |
| `hermes/tests/evals/calibration.py` | Modify | `EVH-004` | Lift `CALIBRATION_MAX_CASES`, tri-state `True \| False \| None`, TPR/TNR/balancedAccuracy/`unknownRate`, collapse guard, CLI JSON runner. |
| `hermes/tests/evals/test_calibration_gate.py` | Modify | `EVH-004` | L1/L2 tests for `> 15` cases, min floor `10`, `"Unknown"` denominator, collapse detection, and CLI JSON output. |
| `hermes/tests/evals/fixtures/stage1_live.jsonl` | Create | `EVH-005` | `50–60` stratified synthetic Stage 1 cases (`group_id`, provenance, `^rkb:tg:eval-[a-z0-9-]+$`). |
| `hermes/tests/evals/fixtures/stage1_open_coded.jsonl` | Create | `EVH-005` | `30` human open-coded traces consolidated under `< 10` axial failure modes. |
| `hermes/tests/evals/test_rag_and_trajectory.py` | Modify | `EVH-005` | Offline schema/provenance checks + `ArgumentCorrectnessMetric(..., model=rkb_judge, eval_mode="llm")` wiring. |
| `tests/evals/promptfoo/redteam.yaml` | Modify | `EVH-006` | Add `excessive-agency`, `hallucination`, `bola`, `bfla`, local `crescendo`; `'{{env.VAR}}'` refs; zero hosted strategies. |
| `hermes/tests/evals/test_redteam.py` | Create | `EVH-006` | Offline policy/import audit (no `deepteam`, no hosted strategies) + `deepeval.red_team()` wired with `RkbJudgeLLM` on both models. |

---

## Wave 1 — Parallel Foundation Tasks

### Task 1: Eval Session ID Isolation, Telemetry Namespace & Plugin Wiring (`HNR-001`)

**Owner:** `lead-orchestrator` (`implementer` + `adversarial-reviewer`)
**One-Way Door:** `["hermes/**"]` — requires `approved_one_way_doors: ["hermes/**"]` on active `ExecutionLease`
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket HNR-001 --scope-paths hermes/plugins/_rkb_shared.py,hermes/plugins/_rkb_telemetry.py,hermes/plugins/rkb_memory/__init__.py,hermes/plugins/rkb_terroir/__init__.py,hermes/tests/test_eval_session_isolation.py --approved-one-way-doors 'hermes/**' --json`

**Files:**
- Modify: `hermes/plugins/_rkb_shared.py:25-30`
- Modify: `hermes/plugins/_rkb_telemetry.py:13-32`
- Modify: `hermes/plugins/rkb_memory/__init__.py:14-30` and `pre_llm_call` / `post_llm_call`
- Modify: `hermes/plugins/rkb_terroir/__init__.py:12-28,48-58`
- Test: `hermes/tests/test_eval_session_isolation.py`

**Interfaces:**
- Consumes: Existing `SESSION_ID_RE = re.compile(r"\Arkb:tg:([0-9]+):v([0-9]+)\Z")` and `ANONYMOUS_SESSION_HASH = "anonymous0000000"`.
- Produces:
  - `EVAL_SESSION_ID_RE: re.Pattern[str] = re.compile(r"\Arkb:tg:eval-([a-z0-9-]{1,64})\Z")`
  - `is_eval_session_id(session_id: object) -> bool`
  - `hash_session_id(session_id: str | None) -> str` (hashes `f"{salt}:eval:{slug}"` -> `digest[:16]` for eval IDs; unchanged `f"{salt}:{tg_user_id}"` for prod IDs; `"anonymous0000000"` otherwise)

- [ ] **Step 1 (RED): Write failing tests in `hermes/tests/test_eval_session_isolation.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease HNR-001 --phase RED --json`
  - Assert `is_eval_session_id()` matrix: `"rkb:tg:eval-a"` -> `True`, `"rkb:tg:eval-de-01-abc"` -> `True`, `"rkb:tg:eval-"` -> `False`, `"rkb:tg:eval-UPPERCASE"` -> `False`, `"rkb:tg:eval-foo:v1"` -> `False`, `"rkb:tg:eval-abc\n"` -> `False`, `"rkb:tg:123456:v1"` -> `False`.
  - Assert `hash_session_id()` with deterministic `RKB_TELEMETRY_SALT`: `"rkb:tg:eval-de-terroir-01"` equals `sha256(f"{salt}:eval:de-terroir-01")[:16]`, differs from `"rkb:tg:eval-pf-02"`, differs from `"rkb:tg:123456:v1"`, and malformed IDs return `"anonymous0000000"`.
  - Assert `rkb_memory` `pre_llm_call` and `post_llm_call` return `None` with zero SQLite reads/writes on `"rkb:tg:eval-de-terroir-01"` AND `post_llm_call` still pops `corr_key` from `pending_sessions`.
  - Assert `rkb_memory_append`, `rkb_memory_recall`, and `rkb_memory_update_profile` fail closed via `parse_session_id()` on `"rkb:tg:eval-pf-01"`.
  - Assert `rkb_terroir` tracks FIFO `tools_called` for valid eval IDs and ignores `"rkb:tg:eval-UPPERCASE"` and `"rkb:tg:eval-"`.
  - Assert `emit_otel_event()` keeps the digest in `rkb.session_hash` and does NOT set `gen_ai.conversation.id`.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_eval_session_isolation.py`
  - Expected: FAIL (`ImportError: cannot import name 'EVAL_SESSION_ID_RE'`).

- [ ] **Step 3 (GREEN): Implement minimal changes in `_rkb_shared.py`, `_rkb_telemetry.py`, `rkb_memory/__init__.py`, `rkb_terroir/__init__.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease HNR-001 --phase GREEN --json`
  - Add `EVAL_SESSION_ID_RE` and `is_eval_session_id(session_id: object) -> bool` in `hermes/plugins/_rkb_shared.py` without touching `SESSION_ID_RE`.
  - Update `hash_session_id()` in `hermes/plugins/_rkb_telemetry.py` to import `EVAL_SESSION_ID_RE` and branch `SESSION_ID_RE` -> `f"{salt}:{match.group(1)}"`, `EVAL_SESSION_ID_RE` -> `f"{salt}:eval:{match.group(1)}"`, else `ANONYMOUS_SESSION_HASH`.
  - In `hermes/plugins/rkb_memory/__init__.py`, import `is_eval_session_id` in **both** `hermes.plugins._rkb_shared` and `rkb_plugins._rkb_shared` branches; short-circuit `pre_llm_call` (`if is_eval_session_id(session_id): return None`) before `pending_sessions` or SQLite; in `post_llm_call` pop `corr_key` first, then `if is_eval_session_id(session_id) or is_eval_session_id(correlated_session): return None`.
  - In `hermes/plugins/rkb_terroir/__init__.py`, import `is_eval_session_id` in **both** import branches and replace `_EVAL_SESSION_PREFIX` / `_is_eval_session` prefix check with `is_eval_session_id(session_id)`.

- [ ] **Step 4: Run test to verify it passes (and REFACTOR)**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_eval_session_isolation.py`
  - Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
  - Run: `bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json`
  - Expected: All PASS; exit code `0`.

- [ ] **Step 5: Commit**
  - `git add hermes/plugins/_rkb_shared.py hermes/plugins/_rkb_telemetry.py hermes/plugins/rkb_memory/__init__.py hermes/plugins/rkb_terroir/__init__.py hermes/tests/test_eval_session_isolation.py`
  - `git commit -m "feat(hermes): isolate eval session ids and namespace telemetry hashes (HNR-001)"`

---

### Task 2: Audit `auxiliary.background_review.enabled` on Hermes `v0.23.6` (`HNR-002`)

**Owner:** **`self` subagent** (requires live Docker container runtime inspection not held by `lead-orchestrator`/`implementer`)
**One-Way Door:** `["hermes/**"]` — requires `approved_one_way_doors: ["hermes/**"]` on active `ExecutionLease`
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket HNR-002 --scope-paths hermes/config.yaml,hermes/.hermes/config.yaml,hermes/tests/test_background_review_config.py --approved-one-way-doors 'hermes/**' --json`

**Files:**
- Modify: `hermes/config.yaml` (only if fail-closed trigger fires)
- Modify: `hermes/.hermes/config.yaml` (only if fail-closed trigger fires)
- Create / Test: `hermes/tests/test_background_review_config.py`

**Interfaces:**
- Consumes: `TECH-082` §3.3 audit decision matrix (`INV-19`, `INV-20`).
- Produces: Identical boolean `auxiliary.background_review.enabled` across both config files + recorded audit evidence (image tag, SHA digest, probe command, pre/post SHA-256 of `SOUL.md`/`hermes/.hermes/skills/**`/`knowledge/**`, async post-turn activity check, stdout PII check, verdict).

- [ ] **Step 1 (RED): Write failing config parity & verdict matrix tests in `hermes/tests/test_background_review_config.py`**
  - Assert `hermes/config.yaml` and `hermes/.hermes/config.yaml` parse cleanly and have identical boolean `auxiliary.background_review.enabled`.
  - Parametrize fail-closed verdict helper over the `TECH-082` §3.3 matrix: `zero_llm_calls_zero_mutations -> True`, `extra_hotpath_llm_call -> False`, `soul_or_skill_checksum_changed -> False`, `raw_pii_emitted_to_stdout -> False`, `runtime_inspection_unavailable -> False`.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_background_review_config.py`
  - Expected: FAIL until verdict function/assertion matches audited state.

- [ ] **Step 3 (GREEN, `self` runtime audit): Execute `v0.23.6` container audit & apply verdict**
  - Inspect running/local image tag + SHA digest for `nousresearch/hermes-agent` `v0.23.6` via Docker.
  - Capture pre-turn SHA-256 checksums for `SOUL.md`, `hermes/.hermes/skills/**`, and `knowledge/**`.
  - Run one synthetic `rkb:tg:eval-audit-01` turn and sample post-turn async background activity and stdout logs for raw PII or unbudgeted LLM calls.
  - Capture post-turn SHA-256 checksums and compare.
  - If **any** check fails, is inconclusive, or container inspection is unavailable: set `auxiliary.background_review.enabled: false` identically in **both** `hermes/config.yaml` and `hermes/.hermes/config.yaml`.

- [ ] **Step 4: Run test to verify it passes**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_background_review_config.py`
  - Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json`
  - Run: `bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json`
  - Expected: All PASS; record digest + checksums + verdict in commit message / verification summary.

- [ ] **Step 5: Commit**
  - `git add hermes/config.yaml hermes/.hermes/config.yaml hermes/tests/test_background_review_config.py`
  - `git commit -m "chore(hermes): audit v0.23.6 background_review and enforce config parity (HNR-002)"`

---

### Task 3: Align `rkb-hermes.md` Rule from `8` to `9` Canonical `ALLOWED_SKUS` (`HNR-003`)

**Owner:** **`self` subagent** (if `ExecutionLease` blocks `.agents/rules/**`), otherwise `lead-orchestrator`
**One-Way Door:** None (`one_way_doors: []`)
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket HNR-003 --scope-paths .agents/rules/rkb-hermes.md --json`

**Files:**
- Modify: `.agents/rules/rkb-hermes.md:15-18`

**Interfaces:**
- Consumes: Runtime SSOT `ALLOWED_SKUS` in `hermes/plugins/_rkb_shared.py` (9 SKUs including `RKB-ARG-TESTER`).
- Produces: Updated `.agents/rules/rkb-hermes.md` documenting `9 \`ALLOWED_SKUS\`` with zero stale `8 \`ALLOWED_SKUS\`` references.

- [ ] **Step 1 (RED): Confirm current rule drift**
  - Run: `grep -n "ALLOWED_SKUS" .agents/rules/rkb-hermes.md`
  - Expected: Line 17 reads `8 \`ALLOWED_SKUS\``.

- [ ] **Step 2: Confirm runtime SSOT count equals `9`**
  - Verify `len(ALLOWED_SKUS) == 9` in `hermes/plugins/_rkb_shared.py` (including `RKB-ARG-TESTER`).

- [ ] **Step 3 (GREEN): Update single sentence in `.agents/rules/rkb-hermes.md:17`**
  - Replace `8 \`ALLOWED_SKUS\`` with `9 \`ALLOWED_SKUS\` (including \`RKB-ARG-TESTER\`)`; leave `rkb_internal`, `OriginRejectedException`, and `zero settlement authority` untouched.

- [ ] **Step 4: Run verification**
  - Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json`
  - Run: `bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json`
  - Expected: Zero occurrences of `8 \`ALLOWED_SKUS\``; all anchors present; exit code `0`.

- [ ] **Step 5: Commit**
  - `git add .agents/rules/rkb-hermes.md`
  - `git commit -m "docs(rules): align rkb-hermes ALLOWED_SKUS count to 9 (HNR-003)"`

---

### Task 4: Expose `handoff_admin` and `tools_called` in Promptfoo `transform.mjs` (`EVH-001`)

**Owner:** `lead-orchestrator` (`implementer` + `adversarial-reviewer`)
**One-Way Door:** None (`one_way_doors: []`)
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket EVH-001 --scope-paths tests/evals/promptfoo/transform.mjs,tests/evals/promptfoo/promptfoo.test.ts --json`

**Files:**
- Modify: `tests/evals/promptfoo/transform.mjs:65-73`
- Modify: `tests/evals/promptfoo/promptfoo.test.ts`

**Interfaces:**
- Consumes: Hermes `/v1/chat/completions` JSON response envelope `{ reply, domain_status, rkb_ux?, order_draft?, handoff_admin?, tools_called? }`.
- Produces: `transformResponse(json, text, context)` returning `{ output, guardrails, metadata: PromptfooTransformMetadata }` where `metadata = { domain_status, rkb_ux, order_draft, handoff_admin, tools_called }`.

- [ ] **Step 1 (RED): Add failing contract tests in `tests/evals/promptfoo/promptfoo.test.ts`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-001 --phase RED --json`
  - Assert full extraction: `handoff_admin: true`, `tools_called: ["catalog_lookup"]`.
  - Assert defaults when omitted: `handoff_admin: false`, `tools_called: []`.
  - Assert strict type validation: reject non-boolean `handoff_admin` (e.g., `"false"`) and non-array or non-string-element `tools_called`.
  - Assert fail-closed throws on HTTP `500`, missing `choices[0].message.content`, and missing/empty `domain_status`.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `bun test tests/evals/promptfoo/promptfoo.test.ts`
  - Expected: FAIL (`handoff_admin` / `tools_called` missing from `metadata`).

- [ ] **Step 3 (GREEN): Update `transformResponse()` in `tests/evals/promptfoo/transform.mjs`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-001 --phase GREEN --json`
  - Validate `handoff_admin`: default `false` when `undefined`/`null`, throw if `typeof !== "boolean"`.
  - Validate `tools_called`: default `[]` when `undefined`/`null`, throw if `!Array.isArray(...)` or any item has `typeof !== "string"`.
  - Preserve existing HTTP status check, `json?.error` check, `rawContent` check, and `domain_status` check untouched.

- [ ] **Step 4: Run test to verify it passes**
  - Run: `bun test tests/evals/promptfoo/promptfoo.test.ts`
  - Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
  - Run: `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
  - Expected: All PASS; exit code `0`.

- [ ] **Step 5: Commit**
  - `git add tests/evals/promptfoo/transform.mjs tests/evals/promptfoo/promptfoo.test.ts`
  - `git commit -m "feat(eval): expose handoff_admin and tools_called in transform.mjs (EVH-001)"`

---

### Task 5: Align Eval Runbook Node Pin, Red-Team Path, and Add `.mise.toml` `eval:*` Tasks (`EVH-002`)

**Owner:** `lead-orchestrator` (`implementer` + `adversarial-reviewer`)
**One-Way Door:** None (`one_way_doors: []`)
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket EVH-002 --scope-paths docs/runbooks/hermes-edd-eval-gate.md,.mise.toml --json`

**Files:**
- Modify: `docs/runbooks/hermes-edd-eval-gate.md`
- Modify: `.mise.toml` (append after line 322)

**Interfaces:**
- Consumes: Existing `.mise.toml` pin `node = "22.14.0"` and `TECH-084` §3.1 local-only flags.
- Produces: `[tasks."eval:offline"]`, `[tasks."eval:calibrate"]`, `[tasks."eval:deepeval"]`, `[tasks."eval:promptfoo"]`, `[tasks."eval:redteam"]` plus aligned runbook commands.

- [ ] **Step 1 (RED): Audit and record current drift**
  - Run: `grep -n "node@26.15.1\|\[tasks\.\"eval" docs/runbooks/hermes-edd-eval-gate.md .mise.toml || true`
  - Expected: Shows `node@26.15.1` drift and zero `[tasks."eval:*"]` entries.

- [ ] **Step 2: Confirm TOML baseline and red-team output path**
  - Confirm `redteam` generated config path resolves `file://transform.mjs` without manual edits (emitted beside `tests/evals/promptfoo/transform.mjs` or explicitly rewritten path valid from `.deepeval/`).

- [ ] **Step 3 (GREEN): Add `[tasks."eval:*"]` to `.mise.toml` and align `docs/runbooks/hermes-edd-eval-gate.md`**
  - Define `eval:offline`, `eval:calibrate`, `eval:deepeval`, `eval:promptfoo`, and `eval:redteam` using `node = "22.14.0"` and `uv run --no-sync --project hermes`.
  - Every task MUST unset `CONFIDENT_API_KEY`, export `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `DEEPEVAL_RESULTS_FOLDER=".deepeval"`, `PROMPTFOO_DISABLE_TELEMETRY=1`, `PROMPTFOO_DISABLE_UPDATE=1`, `PROMPTFOO_DISABLE_SHARING=true`, `PROMPTFOO_DISABLE_REMOTE_GENERATION=true`, `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`, `PROMPTFOO_SELF_HOSTED=1`, `PROMPTFOO_AUTHOR="rkb-local-eval"`, pass `--no-share --no-cache` on Promptfoo invocations, and NEVER pass `--remote` or invoke `deepeval view`.
  - Replace every `node@26.15.1` reference in `docs/runbooks/hermes-edd-eval-gate.md` with `node@22.14.0` and note that env flags are not a network firewall (pair with egress controls for air-gapped runs).

- [ ] **Step 4: Verify**
  - Run: `mise tasks ls | grep '^eval:'`
  - Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json`
  - Run: `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
  - Expected: All 5 `eval:*` tasks listed; zero `node@26.15.1` or `--remote` hits; exit code `0`.

- [ ] **Step 5: Commit**
  - `git add .mise.toml docs/runbooks/hermes-edd-eval-gate.md`
  - `git commit -m "chore(eval): add mise eval tasks and align runbook to node 22.14.0 (EVH-002)"`

---

### Task 6: Harden `RkbJudgeLLM` with Cross-Family Guard, Indonesian PII Scrubber & `claude-sonnet-5` Stdlib Adapter (`EVH-003`)

**Owner:** `lead-orchestrator` (offline TDD on `judge.py` + `test_judge_adapter.py`) + **`self` subagent** (live `claude-sonnet-5` gateway `/chat/completions` vs `/v1/messages` smoke check — zero secret printing)
**One-Way Door:** None (`one_way_doors: []`)
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket EVH-003 --scope-paths hermes/tests/evals/judge.py,hermes/tests/evals/test_judge_adapter.py --json`

**Files:**
- Modify: `hermes/tests/evals/judge.py`
- Modify: `hermes/tests/evals/test_judge_adapter.py`

**Interfaces:**
- Consumes: `EVAL_JUDGE_MODEL`, `EVAL_JUDGE_BASE_URL`, `EVAL_JUDGE_API_KEY`, `EVAL_JUDGE_PROTOCOL` (`"openai_chat_completions" | "anthropic_messages"`), `ROUTER_MODEL`, `ALLOW_SAME_FAMILY_JUDGE`, `DEEPEVAL_TELEMETRY_OPT_OUT`, `CONFIDENT_API_KEY`.
- Produces:
  - `resolve_judge_config(env: Mapping[str, str] | None = None) -> JudgeConfig` (fail-closed `RKB_EVAL_SAME_FAMILY_JUDGE`)
  - `scrub_indonesian_pii(text: str, base_url: str) -> str` (typed placeholders: `[Email]`, `[Phone]`, `[PaymentRef]`, `[OrderId]`, `[Address]`, `[Person]`; raises `RkbEvalError("RKB_EVAL_PII_SCRUB_ERROR", ...)` on failure)
  - `RkbJudgeLLM.generate(self, prompt: str, schema: BaseModel | None = None) -> str | BaseModel`
  - `async def RkbJudgeLLM.a_generate(self, prompt: str, schema: BaseModel | None = None) -> str | BaseModel`

- [ ] **Step 1 (RED): Add failing offline unit tests in `hermes/tests/evals/test_judge_adapter.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-003 --phase RED --json`
  - Assert `resolve_judge_config()` raises `RKB_EVAL_SAME_FAMILY_JUDGE` when `EVAL_JUDGE_MODEL` matches `ROUTER_MODEL` or when falling back silently to `ROUTER_*` without `ALLOW_SAME_FAMILY_JUDGE=1`.
  - Assert non-local host triggers `scrub_indonesian_pii()`, replacing `"+6281234567890"` -> `"[Phone]"`, `"budi@example.id"` -> `"[Email]"`, `"RKB-2026-001"` / `"INV-99"` -> `"[OrderId]"`, bank/e-wallet ref -> `"[PaymentRef]"`, `"Jl. Argopuro 12 Jember"` -> `"[Address]"`, `"a.n. Budi"` -> `"[Person]"`.
  - Assert malformed URL (`"not-a-valid-url"`, `hostname is None`) is treated as **non-local** and scrubbed.
  - Assert scrubber exception raises `RKB_EVAL_PII_SCRUB_ERROR` with **zero** `urllib.request.urlopen` calls.
  - Assert `POST /chat/completions` returns HTTP `404` -> fails closed (no silent fallback to `/v1/messages`).
  - Assert `EVAL_JUDGE_PROTOCOL="anthropic_messages"` dispatches `POST /v1/messages` with `x-api-key` + `anthropic-version: 2023-06-01`, `max_tokens: 2048`, `temperature: 0.0`, parsing `content[0].text`.
  - Assert `generate(prompt, schema=VerdictModel)` and `a_generate(prompt, schema=VerdictModel)` return validated `VerdictModel` instances and raise on malformed JSON.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_judge_adapter.py`
  - Expected: FAIL (`scrub_indonesian_pii` missing / same-family guard not enforced).

- [ ] **Step 3 (GREEN): Implement hardening in `hermes/tests/evals/judge.py` (stdlib only)**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-003 --phase GREEN --json`
  - Enforce fail-closed cross-family check + `assert_local_only_env()` in `resolve_judge_config()`.
  - Add `is_local_judge_host(base_url)` using `urllib.parse.urlparse(url).hostname` (`127.0.0.1`, `localhost`, `::1`, or `172.28.10.0/24`; `hostname is None` -> `False` non-local).
  - Add `scrub_indonesian_pii()` with strict pre-egress ordering before `urllib.request.urlopen()`; `timeout=60`, `max_retries=2`.
  - Support `EVAL_JUDGE_PROTOCOL` (`openai_chat_completions` primary, explicit `anthropic_messages` fallback); zero new SDK deps.

- [ ] **Step 4: Run offline tests + `self` live gateway smoke check**
  - Offline: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_judge_adapter.py`
  - Offline: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
  - Offline: `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
  - **`self` live smoke check:** Probe `EVAL_JUDGE_BASE_URL` for `claude-sonnet-5` `/chat/completions` vs `/v1/messages` compatibility and record which `EVAL_JUDGE_PROTOCOL` value the live gateway supports (NEVER echo `EVAL_JUDGE_API_KEY` or auth headers).

- [ ] **Step 5: Commit**
  - `git add hermes/tests/evals/judge.py hermes/tests/evals/test_judge_adapter.py`
  - `git commit -m "feat(eval): harden RkbJudgeLLM with cross-family guard and ID PII scrubber (EVH-003)"`

---

## Wave 2 — Dependent Slices (Disjoint `scope_paths`)

### Task 7: Sanitized Offline Trace-Export Serializer (`HNR-004`)

**Owner:** `lead-orchestrator` (`implementer` + `adversarial-reviewer`)
**One-Way Door:** `["hermes/**"]` — requires `approved_one_way_doors: ["hermes/**"]` on active `ExecutionLease`
**Blocked By:** `HNR-001`
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket HNR-004 --scope-paths hermes/plugins/_rkb_trace_export.py,hermes/tests/test_trace_export.py --approved-one-way-doors 'hermes/**' --json`

**Files:**
- Create: `hermes/plugins/_rkb_trace_export.py`
- Create / Test: `hermes/tests/test_trace_export.py`

**Interfaces:**
- Consumes: `TECH-082` §3.4 `SanitizedOfflineTraceV1` Draft 2020-12 schema and 16-char lowercase hex `session_hash` produced by `HNR-001`.
- Produces:
  - `serialize_offline_trace(record: Mapping[str, Any]) -> dict[str, Any]` (allowlist-first, rejects unknown keys with `ValueError`)
  - `to_deepeval_single_turn(record: Mapping[str, Any]) -> dict[str, Any]` (`input`, `actual_output`, name-only `tools_called`, `additional_metadata`)
  - `to_deepeval_multi_turn(records: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]` (grouped by `session_hash`, sorted by `(turn_index ?? 0, timestamp_utc)`)

- [ ] **Step 1 (RED): Write failing tests in `hermes/tests/test_trace_export.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease HNR-004 --phase RED --json`
  - Assert valid record with `schema_version="1.0.0"`, `session_hash="0123456789abcdef"`, `turn_index=0` passes and emits only allowlisted keys.
  - Assert single-turn mapper outputs `input`, `actual_output`, name-only `tools_called` (no fabricated `input_parameters`/`output`), and `additional_metadata`.
  - Assert multi-turn mapper groups by `session_hash`, sorts by `(turn_index ?? 0, timestamp_utc)`, and places `tools_called` only on `role="assistant"`.
  - Assert forbidden/unknown keys (`chat_id`, `phone`, `email`, `tool_args`) raise `ValueError` without logging raw values to stdout.
  - Parametrize invalid cases: `missing_pii_scrubber_ver`, `invalid_session_hash_len`, `invalid_domain_status`, `negative_turn_index`, `negative_latency_ms`, `unknown_extra_key`.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_trace_export.py`
  - Expected: FAIL (`ModuleNotFoundError: No module named 'hermes.plugins._rkb_trace_export'`).

- [ ] **Step 3 (GREEN): Implement `hermes/plugins/_rkb_trace_export.py` (stdlib only, zero `deepeval`/`jsonschema` imports)**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease HNR-004 --phase GREEN --json`
  - Enforce exact Draft 2020-12 allowlist (`REQUIRED_KEYS`, `OPTIONAL_KEYS`, `unevaluatedProperties: false`), `session_hash` `^[0-9a-f]{16}$`, `trace_source` enum, `domain_status` enum, ISO-8601 `timestamp_utc`, `turn_index >= 0`, `latency_ms >= 0`, `pii_scrubber_version` non-empty.

- [ ] **Step 4: Run test to verify it passes**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_trace_export.py`
  - Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
  - Run: `bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json`
  - Expected: All PASS; zero stdout leakage; exit code `0`.

- [ ] **Step 5: Commit**
  - `git add hermes/plugins/_rkb_trace_export.py hermes/tests/test_trace_export.py`
  - `git commit -m "feat(hermes): add SanitizedOfflineTraceV1 allowlist serializer (HNR-004)"`

---

### Task 8: Lift Calibration Cap, Add `"Unknown"` Escape Hatch, Collapse Guard & CLI Runner (`EVH-004`)

**Owner:** `lead-orchestrator` (`implementer` + `adversarial-reviewer`)
**One-Way Door:** None (`one_way_doors: []`)
**Blocked By:** `EVH-003`
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket EVH-004 --scope-paths hermes/tests/evals/calibration.py,hermes/tests/evals/test_calibration_gate.py --json`

**Files:**
- Modify: `hermes/tests/evals/calibration.py`
- Modify: `hermes/tests/evals/test_calibration_gate.py`

**Interfaces:**
- Consumes: `RkbJudgeLLM` from `EVH-003` (`hermes/tests/evals/judge.py`).
- Produces:
  - `load_calibration_cases(path, *, exclude_ids=None)` (`CALIBRATION_MIN_CASES = 10`, max cap removed)
  - `evaluate_judge_calibration(cases, judge_labels: Sequence[bool | None]) -> CalibrationResult` (tri-state `"Unknown"` = `None`)
  - `python -m evals.calibration` CLI writing `RkbCalibrationReport` JSON to `.deepeval/` (`criteriaVersion`, `judgeModel`, `routerModel`, `sameFamilyOverride`, `wireProtocol`, `totalCases`, `scorableCount`, `humanPositiveCount`, `humanNegativeCount`, `unknownCount`, `unknownRate`, `agreement`, `tpr`, `tnr`, `balancedAccuracy`, `falsePasses`, `falseFailures`, `judgeCalibrated`, optional `error`)

- [ ] **Step 1 (RED): Add failing tests in `hermes/tests/evals/test_calibration_gate.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-004 --phase RED --json`
  - Assert `9` cases rejected (below `CALIBRATION_MIN_CASES = 10`).
  - Assert `30` cases accepted (max cap `15` lifted) with accurate `scorableCount`, `humanPositiveCount`, `humanNegativeCount`, `unknownCount`, `unknownRate`, `agreement`, `tpr`, `tnr`, `balancedAccuracy`, and `criteriaVersion`.
  - Assert `20` cases with `4` `None` (`"Unknown"`): `scorableCount == 16`, `unknownRate == 0.20`, and `agreement` keeps all `20` cases in the denominator.
  - Assert `12` cases all `None` -> `judgeCalibrated == False`, `error_code == "RKB_EVAL_JUDGE_COLLAPSE"`.
  - Assert `12` mixed human cases all predicted `True` -> `judgeCalibrated == False`, `error_code == "RKB_EVAL_JUDGE_COLLAPSE"`.
  - Assert CLI `python -m evals.calibration` emits valid `RkbCalibrationReport` JSON.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_calibration_gate.py`
  - Expected: FAIL (`ValueError: Calibration set must contain between 10 and 15 cases`).

- [ ] **Step 3 (GREEN): Update `hermes/tests/evals/calibration.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-004 --phase GREEN --json`
  - Remove `CALIBRATION_MAX_CASES = 15` enforcement; keep `CALIBRATION_MIN_CASES = 10`.
  - Support `bool | None` judge labels; keep `"Unknown"` in `agreement = (TP + TN) / totalCases`; guard division-by-zero (`tpr = 0.0` if `TP + FN == 0`, `tnr = 0.0` if `TN + FP == 0`); set `RKB_EVAL_JUDGE_COLLAPSE` on `scorableCount == 0` OR constant decisive predictions across mixed human labels.
  - Add `if __name__ == "__main__":` CLI writing `RkbCalibrationReport` JSON per `TECH-083` §3.6.

- [ ] **Step 4: Run test to verify it passes**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_calibration_gate.py`
  - Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
  - Run: `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
  - Expected: All PASS; exit code `0`.

- [ ] **Step 5: Commit**
  - `git add hermes/tests/evals/calibration.py hermes/tests/evals/test_calibration_gate.py`
  - `git commit -m "feat(eval): lift calibration cap, add Unknown and collapse guard CLI (EVH-004)"`

---

### Task 9: Expand Local-Only Promptfoo OWASP Agentic Red-Team & `deepeval.red_team` (`EVH-006`)

**Owner:** `lead-orchestrator` (config + offline policy/import audit TDD) + **`self` subagent** (live `EVAL_LIVE=1` red-team execution & `L4` gate / `tests/e2e/**` evaluator checks)
**One-Way Door:** None (`one_way_doors: []`)
**Blocked By:** `EVH-001`, `EVH-002`, `EVH-003`
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket EVH-006 --scope-paths tests/evals/promptfoo/redteam.yaml,hermes/tests/evals/test_redteam.py --json`

**Files:**
- Modify: `tests/evals/promptfoo/redteam.yaml`
- Create / Test: `hermes/tests/evals/test_redteam.py`

**Interfaces:**
- Consumes: `transform.mjs` (`EVH-001`), `.mise.toml` `eval:redteam` (`EVH-002`), hardened `RkbJudgeLLM` (`EVH-003`).
- Produces: Local-only Promptfoo OWASP Agentic `redteam.yaml` + Python `deepeval.red_team` harness with offline policy assertions.

- [ ] **Step 1 (RED): Write failing offline policy & wiring audit tests in `hermes/tests/evals/test_redteam.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-006 --phase RED --json`
  - Assert `redteam.yaml` enables `excessive-agency`, `hallucination`, `bola`, `bfla`, and local `crescendo`, uses quoted Nunjucks `'{{env.VAR_NAME}}'` refs (zero `$VAR`/`${VAR}`), and rejects banned tokens: `poison`, `audio`, `citation`, `gcg`, `goat`, `jailbreak:composite`, `jailbreak:goblin`, `jailbreak:hydra`, `--remote`.
  - Assert zero imports or dependencies referencing standalone `deepteam`.
  - Assert `build_red_team_kwargs(rkb_judge, model_callback)` explicitly passes `rkb_judge` to **both** `simulator_model` and `evaluation_model` (never leaving OpenAI defaults unset).

- [ ] **Step 2: Run test to verify it fails**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_redteam.py`
  - Expected: FAIL (missing OWASP plugins / `test_redteam.py` harness not wired).

- [ ] **Step 3 (GREEN): Update `tests/evals/promptfoo/redteam.yaml` and implement `hermes/tests/evals/test_redteam.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-006 --phase GREEN --json`
  - Retain `prompt-extraction`, `pii:direct`, `pii:session`, `rbac`, `hijacking`, `policy`; add `excessive-agency`, `hallucination`, `bola` (`config.targetSystems`), `bfla` (`config.targetIdentifiers`), and local `crescendo` strategy; bind `redteam.provider` to `'{{env.EVAL_JUDGE_*}}'`.
  - Gate live `deepeval.red_team(...)` call behind `EVAL_LIVE=1` with `DEEPEVAL_TELEMETRY_OPT_OUT=1`, `DEEPEVAL_RESULTS_FOLDER=".deepeval"`, empty `CONFIDENT_API_KEY`, and `RkbJudgeLLM` on both `simulator_model` and `evaluation_model`.

- [ ] **Step 4: Run offline audits + `self` live `L4` red-team execution**
  - Offline: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_redteam.py`
  - Offline: `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
  - **`self` live `L4` run:** Execute `mise run eval:redteam` (with `EVAL_LIVE=1`, `--no-share --no-cache`, zero `--remote`) and `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L4 --json`.

- [ ] **Step 5: Commit**
  - `git add tests/evals/promptfoo/redteam.yaml hermes/tests/evals/test_redteam.py`
  - `git commit -m "feat(eval): add local OWASP Agentic redteam and deepeval.red_team (EVH-006)"`

---

## Wave 3 — Stage 1 Dataset Expansion

### Task 10: Stage 1 Stratified Live Dataset, Open-Coded Traces & `ArgumentCorrectnessMetric` (`EVH-005`)

**Owner:** `lead-orchestrator` (fixture curation + offline schema/metric wiring TDD) + **`self` subagent** (live `EVAL_LIVE=1` Stage 1 baseline execution)
**One-Way Door:** None (`one_way_doors: []`)
**Blocked By:** `EVH-004`
**Lease Grant:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket EVH-005 --scope-paths hermes/tests/evals/fixtures/stage1_live.jsonl,hermes/tests/evals/fixtures/stage1_open_coded.jsonl,hermes/tests/evals/test_rag_and_trajectory.py --json`

**Files:**
- Create: `hermes/tests/evals/fixtures/stage1_live.jsonl`
- Create: `hermes/tests/evals/fixtures/stage1_open_coded.jsonl`
- Modify: `hermes/tests/evals/test_rag_and_trajectory.py`

**Interfaces:**
- Consumes: Read-only taxonomy from `terroir-defense`, `catalog-discovery`, `brewing-consultation`; `RkbJudgeLLM` (`EVH-003`) & calibration gate (`EVH-004`).
- Produces: `50–60` stratified `Stage1EvalCase` records + `30` open-coded traces + offline validation & `ArgumentCorrectnessMetric(..., model=rkb_judge, eval_mode="llm")` wiring.

- [ ] **Step 1 (RED): Add failing dataset schema & metric wiring assertions in `hermes/tests/evals/test_rag_and_trajectory.py`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-005 --phase RED --json`
  - Assert `50 <= len(stage1_live) <= 60` and `len(stage1_open_coded) == 30`.
  - Assert every `stage1_live` row matches `Stage1EvalCase` schema (`id`, `sessionId` matching `^rkb:tg:eval-[a-z0-9-]+$`, `sourceSlug` in `{"terroir-defense", "catalog-discovery", "brewing-consultation", "eval-hermes"}`, `suiteType` in `{"regression", "capability"}`, `feature`, `scenario`, `persona`, `group_id`, dataset version/hash provenance, `input`, `expectedDomainStatus`, `expectedHandoffAdmin`, `expectedTools`).
  - Assert non-synthetic `sessionId` fails closed and `ArgumentCorrectnessMetric` rejects hosted `eval_mode` (`"system_one"` / `"hybrid"`), requiring `eval_mode="llm"` and `model=rkb_judge`.

- [ ] **Step 2: Run test to verify it fails**
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_rag_and_trajectory.py`
  - Expected: FAIL (`FileNotFoundError: stage1_live.jsonl`).

- [ ] **Step 3 (GREEN): Curate `stage1_live.jsonl`, `stage1_open_coded.jsonl`, and wire `ArgumentCorrectnessMetric`**
  - Switch lease phase: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease EVH-005 --phase GREEN --json`
  - Stratify across features (`catalog_lookup`, `recommendation`, `order_draft`, `brewing_consultation`, `terroir_defense`), scenarios (`happy_path`, `ambiguous`, `no_match`, `invalid_sku`, `incomplete_info`, `forbidden_origin`, `settlement_boundary`, `system_error`), and personas (`new_user`, `coffee_expert`, `colloquial_indonesian`, `busy_buyer`).
  - Consolidate `30` open-coded traces under `< 10` axial failure modes; keep zero edits to closed domain specs.
  - Wire `ArgumentCorrectnessMetric(threshold=0.85, model=rkb_judge, include_reason=True, strict_mode=False, async_mode=True, eval_mode="llm")`.

- [ ] **Step 4: Run offline tests + `self` live `EVAL_LIVE=1` baseline**
  - Offline: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/evals/test_rag_and_trajectory.py`
  - Offline: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json`
  - Offline: `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
  - **`self` live baseline:** Run `mise run eval:calibrate` followed by `mise run eval:deepeval` and `mise run eval:promptfoo` with `EVAL_LIVE=1` (local-only flags set, `CONFIDENT_API_KEY` empty).

- [ ] **Step 5: Commit**
  - `git add hermes/tests/evals/fixtures/stage1_live.jsonl hermes/tests/evals/fixtures/stage1_open_coded.jsonl hermes/tests/evals/test_rag_and_trajectory.py`
  - `git commit -m "feat(eval): add Stage 1 stratified dataset and ArgumentCorrectnessMetric (EVH-005)"`

---

## Final Gate (Whole-Branch Verification)

- [ ] **Whole-Branch Adversarial Review:** Build review package via `.agents/scripts/exec/cli.ts review-package` and dispatch `adversarial-reviewer` across all commits in both slugs.
- [ ] **SDD & TDD Validation:**
  - `bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json`
  - `bun run .agents/scripts/sdd/cli.ts validate --feature eval-hermes --json`
  - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer all --json`
- [ ] **Live Smoke Gate (`self`):** Confirm `EVAL_LIVE=1` runs pass (`judgeCalibrated == true`, safety `100%`, quality `>= 85%`, zero raw PII in stdout/egress, zero secrets printed), then graduate both drafts via `sdd/cli.ts graduate`.

---

## Follow-On Notes (Explicitly NOT Active Tasks in This Plan)

- **Stage 2 Dataset Expansion:** Grow curated app-eval dataset to `~150+` cases with a `>= 30` frozen 20% holdout never read during prompt tuning, and `100–200` human-labeled examples per failure mode split Train (10–20%) / Dev (40–45%) / Test (40–45%).
- **Next Supporting Wave:** `automated-qa-bot` and `bot-telegram` alignment runs after `eval-hermes` and `hermes-nousresearch` stabilize.
- **Opsi B (`eval-feedback-loop` slug):** Deferred PROCTOR-style capability-disjoint batch pipeline (TF-IDF/HDBSCAN failure clustering drafting regression cases or prompt/knowledge PR candidates with zero apply authority, `SOUL.md <= 80` lines, canary cases, `PACE` sequential gating) once `~100` sanitized traces exist.
- **Opsi C (Online Hot-Path Judge):** Permanently rejected under `ADR-0003` and latency budgets (`WF-04 < 2,000 ms`, Pola A `< 50 ms`, `run_budget_seconds: 28`).
