# Compose Timeout (`HERMES_TIMEOUT_MS=60000`) & Hermes `max_turns: 3` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align `HERMES_TIMEOUT_MS=60000` across all three Docker Compose profiles (`prod`, `preprod`, `dev`) and raise Hermes `agent.max_turns` from `2` to `3` with a Turn-1 parallel tool-batching rule in `SOUL.md` so `45s–58s` Hermes turns no longer abort at `45001 ms` or exhaust `max_turns` on two-step lookups.

**Architecture:** Two independent, disjoint-scope Wave 1 slices resolve `ISS-001`. Slice A (`prod-runtime/TKT-001`) updates `bot.environment.HERMES_TIMEOUT_MS` to `60000` in `docker-compose.prod.yml`, `docker-compose.preprod.yml`, and `docker-compose.dev.yml` and pins all three in `tests/prod/compose-env.test.ts` (`L0`). Slice B (`hermes-nousresearch/TKT-001`) raises `agent.max_turns: 3` in byte-identical `hermes/config.yaml` and `hermes/.hermes/config.yaml`, adds Turn-1 parallel `rkb_search_wiki`/`rkb_lookup_catalog` batching to `hermes/SOUL.md` (`<= 80` lines, zero code fences), updates `hermes/.hermes/SOUL.md`, and updates `hermes/tests/test_lockdown_config.py` (`L1`).

**Tech Stack:** Docker Compose YAML, Bun (`bun:test`), Python 3.12 (`uv` + `pytest`), YAML, SDD/TDD harness CLIs (`.agents/scripts/{sdd,tdd,edge,exec}/cli.ts`).

**Spec:**
- `.scratch/prod-runtime/spec.draft.md` (`REQ-005`) & `.scratch/prod-runtime/dossiers/TECH-066-compose-hermes-timeout-alignment.md`
- `.scratch/hermes-nousresearch/spec.draft.md` & `.scratch/hermes-nousresearch/dossiers/TECH-066-hermes-max-turns-3-and-parallel-tools.md`

## Global Constraints

- **Disjoint Wave 1 `scope_paths`:** Implementers MUST NOT edit outside their granted `ExecutionLease.scope_paths`.
- **One-Way Door Approvals (`ONE_WAY_DOOR_GLOBS`):**
  - `prod-runtime/TKT-001` requires `approved_one_way_doors: ["docker-compose*.yml"]` on its Stage 4 `ExecutionLease`.
  - `hermes-nousresearch/TKT-001` requires `approved_one_way_doors: ["hermes/**"]` on its Stage 4 `ExecutionLease`.
- **Evaluator-Only Lock:** `tests/e2e/**` is locked to `planner` / `architect`; never edit `tests/e2e/**` in Wave 1 implementer leases.
- **No Unrequested Runtime Code Changes:** Do NOT modify `bot/src/config.ts`, `bot/src/clients.ts`, `hermes/plugins/**`, `run_budget_seconds: 38`, or `reasoning_effort: "low"`.
- **Compose Network & Security Invariants:** Preserve `rkb_internal` (`internal: true`), zero published host ports in `docker-compose.prod.yml`, and zero `host.docker.internal` / `tg-mock` references in `prod`.
- **Hermes Config & SOUL Invariants:** `hermes/config.yaml` and `hermes/.hermes/config.yaml` MUST remain byte-identical; `hermes/SOUL.md` MUST stay `<= 80` lines with zero Markdown code fences (` ``` `).
- **Granular Verification Only:** Never run aggregate `mise run test` or `mise run lint` (prohibited by `.agents/rules/tdd-discipline.md`).

## Review Focus

1. **Preprod & Dev Compose `HERMES_TIMEOUT_MS` drift:** `tests/prod/compose-env.test.ts` previously only parsed `docker-compose.prod.yml`, leaving `preprod` and `dev` unguarded; Task 1 adds explicit `HERMES_TIMEOUT_MS === "60000"` assertions for `prod`, `preprod`, and `dev`.
2. **Compose `bot.environment` array-vs-map parsing:** `docker compose config --format json` normalizes `environment` to a string-keyed map (`"60000"`), whereas raw YAML uses `- HERMES_TIMEOUT_MS=60000`; Task 1 tests `docker compose config --format json` on `prod` and `preprod`/`dev` so both syntax and rendered value are verified.
3. **`hermes/config.yaml` vs `hermes/.hermes/config.yaml` byte drift:** Editing only one file breaks `test_native_hermes_home_layout_and_dockerfile_copy` (`read_bytes()` equality); Task 2 updates both and verifies byte parity.
4. **`hermes/SOUL.md` line budget (`<= 80` lines) & Markdown fence ban:** Adding multi-line parallel tool examples or backtick fences fails `_validate_soul_document`; Task 2 keeps the parallel batching rule to 1–2 concise lines under `## Anggaran Tool & Kebijakan Grounding` with zero ` ``` ` fences.
5. **Dual `max_turns` assertions in `hermes/tests/test_lockdown_config.py`:** `max_turns == 2` appears in both `validate_lockdown_config` (line 125) and `_validate_native_hermes_home` (line 411); Task 2 updates both and adds `SOUL.md` parallel-batching and `max_turns: 3` assertions.

---

## Wave 1 Execution Plan (2 Parallel Tasks, Disjoint `scope_paths`)

| Wave | Ticket | `scope_paths` | `one_way_doors` | `tdd_layer` | `blocked_by` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Wave 1 | `prod-runtime/TKT-001` | `docker-compose.prod.yml`, `docker-compose.preprod.yml`, `docker-compose.dev.yml`, `tests/prod/compose-env.test.ts` | `["docker-compose*.yml"]` | `L0` | `[]` |
| Wave 1 | `hermes-nousresearch/TKT-001` | `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/SOUL.md`, `hermes/.hermes/SOUL.md`, `hermes/tests/test_lockdown_config.py` | `["hermes/**"]` | `L1` | `[]` |

> **Collision Check:** Zero overlapping paths between `prod-runtime/TKT-001` and `hermes-nousresearch/TKT-001`. Both tasks may execute concurrently under separate Stage 4 `ExecutionLease` grants.

---

### Task 1 (`prod-runtime/TKT-001`): Align `HERMES_TIMEOUT_MS=60000` in Prod, Preprod, and Dev Compose Files

**Files:**
- Modify: `tests/prod/compose-env.test.ts:10-58` (add `HERMES_TIMEOUT_MS=60000` assertions for `prod`, `preprod`, and `dev`)
- Modify: `docker-compose.prod.yml:163` (`- HERMES_TIMEOUT_MS=45000` -> `- HERMES_TIMEOUT_MS=60000`)
- Modify: `docker-compose.preprod.yml:156` (`- HERMES_TIMEOUT_MS=45000` -> `- HERMES_TIMEOUT_MS=60000`)
- Modify: `docker-compose.dev.yml:109` (`- HERMES_TIMEOUT_MS=45000` -> `- HERMES_TIMEOUT_MS=60000`)

**Interfaces:**
- Consumes: `docker compose --env-file <env> -f <compose-file> config --format json` -> `services.bot.environment.HERMES_TIMEOUT_MS`
- Produces: Deterministic `L0` contract guaranteeing `HERMES_TIMEOUT_MS === "60000"` (`> 58000 ms` Hermes worst-case turn budget) across `prod`, `preprod`, and `dev`.

- [ ] **Step 1: Transition lease to `RED` and write failing `L0` Compose timeout assertions**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase RED --json
```

In `tests/prod/compose-env.test.ts`:
1. Inside the existing `docker-compose.prod.yml` test (around line 46), assert `expect(botEnv.HERMES_TIMEOUT_MS).toBe("60000");`.
2. Add a `test("docker-compose.preprod.yml and docker-compose.dev.yml align HERMES_TIMEOUT_MS=60000", ...)` block that reads `docker-compose.preprod.yml` and `docker-compose.dev.yml` (or renders `docker compose config --format json` for `dev` and parses/renders `preprod` with `.env.preprod.example` if present, falling back to `readFileSync` line match `- HERMES_TIMEOUT_MS=60000` and rejecting `HERMES_TIMEOUT_MS=45000` / `HERMES_TIMEOUT_MS=30000`):

```ts
  test("docker-compose.preprod.yml and docker-compose.dev.yml align HERMES_TIMEOUT_MS=60000", () => {
    for (const file of ["docker-compose.prod.yml", "docker-compose.preprod.yml", "docker-compose.dev.yml"]) {
      const raw = readFileSync(join(ROOT_DIR, file), "utf8");
      expect(raw, `${file} must set HERMES_TIMEOUT_MS=60000`).toContain("- HERMES_TIMEOUT_MS=60000");
      expect(raw, `${file} must not retain HERMES_TIMEOUT_MS=45000`).not.toContain("HERMES_TIMEOUT_MS=45000");
    }
  });
```

- [ ] **Step 2: Run test to verify `RED` failure**

Run: `bun test tests/prod/compose-env.test.ts`
Expected: FAIL (`Expected: "60000"`, `Received: "45000"`).

- [ ] **Step 3: Transition lease to `GREEN` and update `HERMES_TIMEOUT_MS=60000` in all three Compose files**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase GREEN --json
```

Apply exact single-line edits:
- `docker-compose.prod.yml:163`: `- HERMES_TIMEOUT_MS=45000` -> `- HERMES_TIMEOUT_MS=60000`
- `docker-compose.preprod.yml:156`: `- HERMES_TIMEOUT_MS=45000` -> `- HERMES_TIMEOUT_MS=60000`
- `docker-compose.dev.yml:109`: `- HERMES_TIMEOUT_MS=45000` -> `- HERMES_TIMEOUT_MS=60000`

Do not alter `rkb_internal`, healthchecks, port bindings, or any other environment variables.

- [ ] **Step 4: Run test to verify `GREEN` pass and transition to `REFACTOR`**

Run:
```bash
bun test tests/prod/compose-env.test.ts
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase REFACTOR --json
```
Expected: `bun test tests/prod/compose-env.test.ts` PASS (all tests passing, 0 failures).

- [ ] **Step 5: Verify `L0` & SDD parity for `prod-runtime` and commit**

Run:
```bash
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature prod-runtime --json
git add docker-compose.prod.yml docker-compose.preprod.yml docker-compose.dev.yml tests/prod/compose-env.test.ts
git commit -m "fix(prod-runtime): align HERMES_TIMEOUT_MS=60000 across compose profiles"
```

---

### Task 2 (`hermes-nousresearch/TKT-001`): Raise `agent.max_turns` to `3` and Add Turn-1 Parallel Tool Batching Rule in `SOUL.md`

**Files:**
- Modify: `hermes/tests/test_lockdown_config.py:125,287-328,411`
- Modify: `hermes/config.yaml:26` (`max_turns: 2` -> `max_turns: 3`)
- Modify: `hermes/.hermes/config.yaml:26` (`max_turns: 2` -> `max_turns: 3`, byte-identical to `hermes/config.yaml`)
- Modify: `hermes/SOUL.md:21-25` (update `max_turns: 3` + add concise Turn-1 parallel tool batching rule, `<= 80` lines total, zero ` ``` ` fences)
- Modify: `hermes/.hermes/SOUL.md:12` (`max_turns: 2` -> `max_turns: 3`)

**Interfaces:**
- Consumes: `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/SOUL.md`, `hermes/.hermes/SOUL.md`
- Produces: Verified `L1` lockdown contract (`agent.max_turns == 3`, `agent.run_budget_seconds == 38`, `agent.reasoning_effort == "low"`, byte-identical configs, `SOUL.md <= 80` lines with Turn-1 parallel tool batching).

- [ ] **Step 1: Transition lease to `RED` and update `hermes/tests/test_lockdown_config.py` assertions**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase RED --json
```

Update `hermes/tests/test_lockdown_config.py`:
1. Line 125 (`validate_lockdown_config`): change `assert cfg["agent"]["max_turns"] == 2` to `assert cfg["agent"]["max_turns"] == 3`.
2. Line 411 (`_validate_native_hermes_home`): change `assert cfg["agent"]["max_turns"] == 2` to `assert cfg["agent"]["max_turns"] == 3`.
3. In `_validate_soul_document(root)` (around line 305): assert `max_turns: 3` and parallel Turn-1 batching rule are present in `hermes/SOUL.md`:
```python
    assert "max_turns: 3" in content
    assert "paralel" in content.lower()
    assert "turn 1" in content.lower()
```
4. In `_validate_native_hermes_home(root)` (around line 426): assert `assert "max_turns: 3" in soul`.

- [ ] **Step 2: Run test to verify `RED` failure**

Run:
```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py
```
Expected: FAIL (`AssertionError` on `cfg["agent"]["max_turns"] == 3` and `max_turns: 3` in `SOUL.md`).

- [ ] **Step 3: Transition lease to `GREEN` and update Hermes configs and `SOUL.md` files**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase GREEN --json
```

Apply edits:
1. `hermes/config.yaml:26`: change `max_turns: 2` to `max_turns: 3`. Keep `reasoning_effort: "low"` and `run_budget_seconds: 38` unchanged.
2. `hermes/.hermes/config.yaml:26`: change `max_turns: 2` to `max_turns: 3` so `hermes/config.yaml` and `hermes/.hermes/config.yaml` remain byte-identical.
3. `hermes/SOUL.md:21-25`:
   - Change line 21 from `## Anggaran Tool & Kebijakan Grounding (\`max_turns: 2\`)` to `## Anggaran Tool & Kebijakan Grounding (\`max_turns: 3\`)`.
   - Add one concise bullet under that heading (keeping total file `<= 80` lines and zero ` ``` ` fences):
     `- Jika membutuhkan beberapa kueri \`rkb_search_wiki\` atau \`rkb_lookup_catalog\`, gabungkan semuanya sebagai pemanggilan tool **paralel** dalam **Turn 1** (bukan berurutan lintas turn) agar sisa giliran cukup untuk jawaban JSON final.`
4. `hermes/.hermes/SOUL.md:12`: change `(\`max_turns: 2\`)` to `(\`max_turns: 3\`)`.

- [ ] **Step 4: Run test to verify `GREEN` pass and transition to `REFACTOR`**

Run:
```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase REFACTOR --json
```
Expected: PASS (all tests in `test_lockdown_config.py` pass with `-W error`).

- [ ] **Step 5: Verify Python suite, `L1`, and SDD parity for `hermes-nousresearch` and commit**

Run:
```bash
mise run test:python
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json
git add hermes/config.yaml hermes/.hermes/config.yaml hermes/SOUL.md hermes/.hermes/SOUL.md hermes/tests/test_lockdown_config.py
git commit -m "fix(hermes): raise agent.max_turns to 3 and enforce Turn-1 parallel tool batching"
```

---

## Cross-Wave Final Verification & SDD Graduation Gate

After both Wave 1 tasks are complete and their leases are revoked by `lead-orchestrator`:

- [ ] **Step 1: Run scoped tests and static lint**
```bash
bun test tests/prod/compose-env.test.ts
mise run test:python
mise run lint:code
```

- [ ] **Step 2: Run layered TDD verification (`L0`, `L1`, `L2`)**
```bash
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
```

- [ ] **Step 3: Validate SDD state and graduate both features to `docs/specs/`**
Ensure `TKT-001` in both `.scratch/prod-runtime/tickets/TKT-001-compose-hermes-timeout-alignment.md` and `.scratch/hermes-nousresearch/tickets/TKT-001.md` are marked `status: resolved` by `pm` / `lead-orchestrator`, then run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature prod-runtime --json
mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json
```
