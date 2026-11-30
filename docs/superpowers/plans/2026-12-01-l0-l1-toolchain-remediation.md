# L0/L1 Toolchain & Harness Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `tdd/cli.ts verify --layer L0 --json` and `tdd/cli.ts verify --layer L1 --json` pass cleanly by fixing `.mise.toml` tool pins and `test:python`, adding a minimal root `biome.json`, and fixing `bun` script invocation in `.agents/scripts/tdd/cli.ts`.

**Architecture:** Update `.mise.toml` to use locally available/valid `tokei` (`15.0.0`) and `trivy` (`0.76.2`) versions plus `hermes/tests/` for `test:python`, add a minimal `biome.json` (`1.9.4`) matching `.agents/scripts/` idiomatic TypeScript style with safe formatting only, and update `VERIFY_MATRIX` in `.agents/scripts/tdd/cli.ts` to invoke `.agents/scripts/{sdd,edge}/cli.ts` through `bun`.

**Tech Stack:** `mise`, `trivy` `0.76.2`, `checkov` `3.4.5`, `tokei` `15.0.0`, `biome` `1.9.4`, `ruff` `0.9.7`, `bun` `1.4.4`, `uv` `0.6.2`, `pytest`.

**Spec:** Session Brain grilling record `GRILL-l0-l1-toolchain-remediation.md` (agreed Shared Understanding).

## Global Constraints

- Zero changes to BC1 application logic (`hermes/src/**`, `workflows/**`, `workers/**`).
- Zero `git push` to `origin` or production deployment changes.
- Zero `--unsafe` Biome rewrites; only safe formatting (`biome check --write`) and explicit `biome.json` rule calibration are permitted so `.agents/scripts/` behavior stays unchanged.
- All `.agents/scripts/tdd/tests/cli.test.ts` and `hermes/tests/` tests MUST pass (`0` failures, `0` warnings).
- `tests/e2e/**` remains locked to `planner`/`architect`.

## Review Focus

- **Trivy 404 or `lint:security` failure on `docker-compose.dev.yml` (Task 1):** Updating `trivy` to `0.76.2` must install without 404 and `mise run lint:security` (`checkov` + `trivy config docker-compose.dev.yml`) must exit `0`.
- **Biome `noNonNullAssertion` / formatting regressions (Task 2):** `biome.json` must match `biome@1.9.4` schema and `mise run lint:code` must exit `0` without breaking `mise run test:agents`.
- **`tdd/cli.ts` `L0` `Permission denied` on `sdd/cli.ts` and `edge/cli.ts` (Task 3):** `VERIFY_MATRIX` must pass `"bun"` before `.agents/scripts/{sdd,edge}/cli.ts` so `tdd verify --layer L0 --json` exits `0`.
- **`tdd/cli.ts` `L1` `test:python` target mismatch (Task 1 & Task 3):** `test:python` must run `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/` and `L1` `requiredTargetDir` must target `hermes/tests` (leaving zero untracked `__pycache__`).
- **`bun test` at repo root in `L1` (Task 3):** Verify `tdd/cli.ts verify --layer L1 --json` exits `0` (`bun test` at root or `mise run test:agents`).

---

### Task 1: Pin Valid `tokei` & `trivy` Versions and Align `test:python` in `.mise.toml`

**Files:**
- Modify: `.mise.toml:74,92,120-122`

**Interfaces:**
- Consumes: `mise` registry (`trivy` `0.76.2`), local `tokei` `15.0.0`, `hermes/pyproject.toml` & `hermes/tests/`.
- Produces: Working `mise run lint:security` and `mise run test:python` tasks with zero `auto_install` failures.

- [ ] **Step 1: Verify current failure (`RED`)**

Run: `mise run lint:security` and `mise run test:python`
Expected: FAIL (`tokei@12.1.2` cargo missing, `trivy@0.59.1` HTTP 404; `test:python` targets empty root `tests/`).

- [ ] **Step 2: Update `.mise.toml` tool pins and `test:python`**

In `.mise.toml`:
- Line 74: change `trivy = "0.59.1"` to `trivy = "0.76.2"`.
- Line 92: change `tokei = "12.1.2"` to `tokei = "15.0.0"`.
- Lines 120–122: update `[tasks."test:python"]`:
  ```toml
  [tasks."test:python"]
  description = "Execute pytest test suite for cognitive co-processor"
  run = "PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/"
  ```

- [ ] **Step 3: Run `lint:security` and `test:python` to verify pass (`GREEN`)**

Run: `mise run lint:security && mise run test:python`
Expected: PASS (`checkov` + `trivy config docker-compose.dev.yml` exit `0`, `106 passed` in `hermes/tests/`, `git status -s` shows no untracked `__pycache__`).

- [ ] **Step 4: Commit**

```bash
git add .mise.toml
git commit -m "chore(mise): pin valid tokei/trivy versions and align test:python to hermes/tests"
```

---

### Task 2: Add Root `biome.json` and Format `.agents/scripts/` Safely

**Files:**
- Create: `biome.json`
- Modify: `.agents/scripts/**/*.ts` (safe formatting only via `biome check --write`, zero `--unsafe`)

**Interfaces:**
- Consumes: `biome` `1.9.4` (Task 1 `.mise.toml`), `.agents/scripts/`.
- Produces: Root `biome.json` configuration enabling `mise run lint:code` to exit `0` while keeping `mise run test:agents` green.

- [ ] **Step 1: Verify current `biome check` failure (`RED`)**

Run: `mise x biome -- biome check .agents/scripts/`
Expected: FAIL (exits `1` with 202 errors across 50 files).

- [ ] **Step 2: Author minimal `biome.json` and run safe formatting (`GREEN`)**

Create `biome.json` at repository root:
- `"$schema": "https://biomejs.dev/schemas/1.9.4/schema.json"`
- `"files": { "include": [".agents/scripts/**/*.ts"], "ignore": ["**/.agents/node_modules/**", "**/node_modules/**", "**/.venv/**"] }`
- `"formatter": { "enabled": true, "indentStyle": "space", "indentWidth": 2, "lineWidth": 100 }`
- `"linter": { "enabled": true, "rules": { "recommended": true, "style": { "noNonNullAssertion": "off", "noUselessElse": "off", "noUnusedTemplateLiteral": "off", "useTemplate": "off" }, "correctness": { "noUnnecessaryContinue": "off" }, "suspicious": { "noImplicitAnyLet": "off", "noAssignInExpressions": "off" }, "performance": { "noDelete": "off" } } }`

Then run safe formatting (without `--unsafe`):
`mise x biome -- biome check --write .agents/scripts/`

- [ ] **Step 3: Verify `lint:code` and `test:agents` pass (`GREEN`)**

Run: `mise run lint:code && mise run test:agents`
Expected: PASS (both exit `0`; `biome check .agents/scripts/` and `ruff check .` report 0 errors, all 6 `.agents/scripts/*` test suites pass).

- [ ] **Step 4: Commit**

```bash
git add biome.json .agents/scripts/
git commit -m "chore(lint): add biome.json and format .agents/scripts for lint:code"
```

---

### Task 3: Fix `tdd/cli.ts` `L0` `bun` Invocation & `L1` `hermes/tests` Target

**Files:**
- Modify: `.agents/scripts/tdd/cli.ts:1008-1025`
- Modify: `.agents/scripts/tdd/tests/cli.test.ts:319-338`

**Interfaces:**
- Consumes: `mise run lint:code`, `mise run lint:security`, `mise run test:python` (Tasks 1 & 2).
- Produces: Passing `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json` and `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`.

- [ ] **Step 1: Write failing test assertions in `.agents/scripts/tdd/tests/cli.test.ts` (`RED`)**

Add assertions inside `"executes L0 verify steps via CommandRunner and reports failures cleanly"` (and check `L1` `requiredTargetDir`):
```ts
expect(
  calls.some(
    (c) =>
      c.cmd[0] === "mise" &&
      c.cmd.includes("bun") &&
      c.cmd.includes(".agents/scripts/sdd/cli.ts"),
  ),
).toBe(true);
expect(
  calls.some(
    (c) =>
      c.cmd[0] === "mise" &&
      c.cmd.includes("bun") &&
      c.cmd.includes(".agents/scripts/edge/cli.ts"),
  ),
).toBe(true);
```
And verify `L1` `test:python` step checks `hermes/tests` (`requiredTargetDir: "hermes/tests"`).

- [ ] **Step 2: Run `bun test` to verify it fails (`RED`)**

Run: `cd .agents/scripts/tdd && mise x bun -- bun test`
Expected: FAIL (because `VERIFY_MATRIX` omits `"bun"` after `"--"`).

- [ ] **Step 3: Update `VERIFY_MATRIX` in `.agents/scripts/tdd/cli.ts` (`GREEN`)**

In `.agents/scripts/tdd/cli.ts:1008-1025`:
- Change `sdd` command to `["mise", "x", "bun", "--", "bun", ".agents/scripts/sdd/cli.ts", "validate", "--json"]`.
- Change `edge` command to `["mise", "x", "bun", "--", "bun", ".agents/scripts/edge/cli.ts", "check", "--json"]`.
- Change `L1` `test:python` `requiredTargetDir` from `"tests"` to `"hermes/tests"`.

- [ ] **Step 4: Run `tdd` unit tests, `L0`, `L1`, and `lint:code` (`GREEN`)**

Run:
```bash
(cd .agents/scripts/tdd && mise x bun -- bun test)
mise run lint:code
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
```
Expected: PASS (all commands exit `0`, `tdd verify --layer L0 --json` and `--layer L1 --json` return `"ok": true`).

- [ ] **Step 5: Commit**

```bash
git add .agents/scripts/tdd/cli.ts .agents/scripts/tdd/tests/cli.test.ts
git commit -m "fix(tdd): invoke sdd/edge via bun in L0 and target hermes/tests in L1"
```
