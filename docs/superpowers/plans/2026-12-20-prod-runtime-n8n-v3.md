# Production Runtime `n8n` `3.6.8` & External Task Runners Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pin `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8` across `prod` and `preprod` Compose stacks with isolated external task runners, 6-service operational preflight validation, and a `preprod`-first two-hop upgrade runbook.

**Architecture:** Extract JavaScript Code node execution from the main `n8n` container (`N8N_RUNNERS_MODE=external`, task broker on `:5679` with `N8N_RUNNERS_AUTH_TOKEN`) into an isolated `n8n-runners` sidecar attached exclusively to `rkb_internal` with a read-only `/etc/n8n-task-runners.json` builtin allowlist (`crypto,net,zlib,node:crypto,node:net,node:zlib`). Enforce `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, `DB_SQLITE_POOL_SIZE=2` (`sqlite-pooled` WAL), 6-service `VALID_SERVICES` + `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars) preflight checks in `scripts/prod.sh` and `scripts/preprod.sh`, and a two-hop upgrade protocol (`1.85.4 -> 2.50.16` `Settings > Migration Report` -> `3.6.8`) with stopped-container `.n8n` volume + `N8N_ENCRYPTION_KEY` backups before each hop.

**Tech Stack:** Docker Compose v2 (`docker compose config --format json`), `n8nio/n8n:3.6.8`, `n8nio/runners:3.6.8`, Bun (`bun test`), Bash (`shellcheck`, `shfmt`), Python (`pytest` lockdown parity in `hermes/tests/test_lockdown_config.py`).

**Spec:** [.scratch/prod-runtime/spec.draft.md](file:///home/rizz/dev/rkb-chatbot/.scratch/prod-runtime/spec.draft.md) and [TECH-075-prod-n8n-v3-external-runners-and-two-hop-upgrade.md](file:///home/rizz/dev/rkb-chatbot/.scratch/prod-runtime/dossiers/TECH-075-prod-n8n-v3-external-runners-and-two-hop-upgrade.md)

## Global Constraints

- **Two-Wave Dependency Order:** `TKT-001` (Wave 1, `blocked_by: []`) MUST resolve before `TKT-002` (Wave 2, `blocked_by: ["TKT-001"]`).
- **One-Way Door Gate:** `TKT-001` modifies `docker-compose*.yml`; `lead-orchestrator` MUST grant the lease with `approved_one_way_doors: ["docker-compose*.yml"]` before edits begin. `TKT-002` has `one_way_doors: []` and MUST NOT modify `docker-compose*.yml`.
- **Evaluator Lock:** `tests/e2e/**` is restricted to `planner`/`architect`; implementers MUST NOT edit `tests/e2e/**`.
- **Exact Image Pinning:** Both `docker-compose.prod.yml` and `docker-compose.preprod.yml` MUST pin `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8` (zero `:latest`).
- **6-Service `rkb_internal` Topology:** Sorted service list MUST equal `["bot", "cloudflared", "hermes", "n8n", "n8n-runners", "redis"]`, all 6 MUST define `healthcheck` and zero host `ports`, and `n8n-runners` MUST attach exclusively to `rkb_internal`.
- **No Direct `1.x -> 3.x` Jump & No SQLite-to-Postgres Migration:** Retain `sqlite-pooled` WAL (`DB_SQLITE_POOL_SIZE=2`) and mandate `1.85.4 -> 2.50.16` (`Settings > Migration Report`) `-> 3.6.8` with stopped-container backups before each hop.
- **No Secret Leakage:** Never log `N8N_RUNNERS_AUTH_TOKEN` or `N8N_ENCRYPTION_KEY` in `scripts/prod.sh`, `scripts/preprod.sh`, or `docs/runbooks/n8n-upgrade-v3.md`.
- **Granular Verification Only:** Never run aggregate `mise run test` or `mise run lint`; use scoped commands (`bun test tests/prod/...`, `mise run lint:code`, `mise run test:python`).
- **Lockdown Parity:** Keep `ROUTER_MODEL=${ROUTER_MODEL:-gemini-combo}` in `docker-compose.preprod.yml` `services.n8n.environment` and preserve `hermes`/`bot`/`redis` contracts so `hermes/tests/test_lockdown_config.py` remains green.

## Review Focus

1. **`N8N_RUNNERS_AUTH_TOKEN` missing, placeholder (`replace-with-*`), or `< 16` chars in `.env.prod` or `.env.preprod`:** `scripts/prod.sh` (`PROD_ENV_MISSING_KEY`) and `scripts/preprod.sh` MUST fail closed (non-zero exit) without printing the token value to stdout or stderr (pinned in Task 2, `tests/prod/prod-preflight.test.ts`).
2. **Deprecated `N8N_RUNNERS_ENABLED` or `NODE_FUNCTION_ALLOW_BUILTIN` left on `services.n8n` or `:latest` drift on `preprod`:** `tests/prod/compose-env.test.ts` MUST assert `N8N_RUNNERS_ENABLED` and `NODE_FUNCTION_ALLOW_BUILTIN` are undefined on `services.n8n.environment` and both `prod` and `preprod` pin `3.6.8` (pinned in Task 1, `tests/prod/compose-env.test.ts`).
3. **`n8n-runners` attached to egress network (`rkb_prod_egress`/`rkb_preprod_egress`), exposing host ports, or missing `depends_on: n8n (service_healthy)`:** `tests/prod/compose-env.test.ts` MUST assert `Object.keys(n8nRunners.networks)` equals `["rkb_internal"]`, `n8nRunners.ports` is undefined, and `n8nRunners.depends_on.n8n.condition` equals `"service_healthy"` (pinned in Task 1, `tests/prod/compose-env.test.ts`).
4. **`n8n/n8n-task-runners.json` missing `node:`-prefixed builtins or mounted read-write:** `tests/prod/compose-env.test.ts` MUST assert `NODE_FUNCTION_ALLOW_BUILTIN === "crypto,net,zlib,node:crypto,node:net,node:zlib"` in `n8n/n8n-task-runners.json` and `n8n-runners.volumes` mounts `/etc/n8n-task-runners.json` read-only (`:ro` / `read_only: true`) (pinned in Task 1, `tests/prod/compose-env.test.ts`).
5. **`scripts/prod.sh` / `scripts/preprod.sh` rejecting `n8n-runners` in `logs`/`shell`, or `n8n-upgrade-v3.md` omitting stopped-container backup / `2.50.16` Migration Report gate:** `tests/prod/prod-preflight.test.ts` MUST verify `n8n-runners` is accepted by `VALID_SERVICES` in both scripts and verify `docs/runbooks/n8n-upgrade-v3.md` documents `2.50.16`, `Settings > Migration Report`, `docker compose stop n8n n8n-runners`, and `N8N_ENCRYPTION_KEY` pairing (pinned in Task 2, `tests/prod/prod-preflight.test.ts`).

---

## Execution Lease & Wave Governance

1. **Wave 1 (`TKT-001`):** `lead-orchestrator` grants `ExecutionLease` for `TKT-001` with `approved_one_way_doors: ["docker-compose*.yml"]` and `scope_paths` matching [TKT-001.md](file:///home/rizz/dev/rkb-chatbot/.scratch/prod-runtime/tickets/TKT-001.md#L17-L25). Implementer runs `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase RED --json` before Step 1, `--phase GREEN` before Step 3, and `--phase REFACTOR` before Step 5.
2. **Wave 2 (`TKT-002`, after `TKT-001` resolves):** `lead-orchestrator` grants `ExecutionLease` for `TKT-002` (`scope_paths` matching [TKT-002.md](file:///home/rizz/dev/rkb-chatbot/.scratch/prod-runtime/tickets/TKT-002.md#L19-L24)). Implementer cycles `RED -> GREEN -> REFACTOR` via `sdd/cli.ts lease set-phase --lease TKT-002`.

---

### Task 1 (`TKT-001`): Pin `n8n` `3.6.8` with External `n8n-runners` Sidecar and 6-Service Compose Contract

**Files:**
- Create: `n8n/n8n-task-runners.json`
- Modify: `.env.prod.example:53-63`
- Modify: `.env.preprod.example:53-63`
- Modify: `docker-compose.prod.yml:82-150`
- Modify: `docker-compose.preprod.yml:81-204`
- Test: `tests/prod/compose-env.test.ts:1-99`

**Interfaces:**
- Consumes: `TECH-075` §3.1 (`services.n8n` and `services.n8n-runners` env/mount contracts) and §3.4 (`N8nTaskRunnersConfig` JSON Schema).
- Produces: Validated 6-service `docker-compose.prod.yml` and `docker-compose.preprod.yml` pinning `n8nio/n8n:3.6.8` & `n8nio/runners:3.6.8`, `n8n/n8n-task-runners.json`, and `N8N_RUNNERS_AUTH_TOKEN` in `.env.{prod,preprod}.example`.

- [ ] **Step 1 (`RED`): Update `tests/prod/compose-env.test.ts` for 6-service `3.6.8` parity, external `n8n-runners` isolation, and `n8n-task-runners.json` allowlist**

Update `tests/prod/compose-env.test.ts` so both `prod` and `preprod` Compose manifests are rendered via `docker compose --env-file ... -f ... config --format json` and checked against `TECH-075` invariants (including Review Focus #2, #3, #4):

```ts
// In tests/prod/compose-env.test.ts
const TASK_RUNNERS_CFG_PATH = join(ROOT_DIR, "n8n", "n8n-task-runners.json");
const COMPOSE_PREPROD_PATH = join(ROOT_DIR, "docker-compose.preprod.yml");
const ENV_PREPROD_EXAMPLE_PATH = join(ROOT_DIR, ".env.preprod.example");
const EXPECTED_BUILTIN_ALLOWLIST = "crypto,net,zlib,node:crypto,node:net,node:zlib";

// Inside describe("TKT-001: docker-compose.prod.yml & .env.prod.example contract", ...)
// Update existing prod test + add preprod & task-runner config assertions:
for (const profile of [
  { name: "prod", composePath: COMPOSE_PROD_PATH, envPath: ENV_PROD_EXAMPLE_PATH },
  { name: "preprod", composePath: COMPOSE_PREPROD_PATH, envPath: ENV_PREPROD_EXAMPLE_PATH },
]) {
  test(`${profile.name} compose enforces 6-service rkb_internal topology, 3.6.8 parity, and external n8n-runners`, () => {
    const proc = Bun.spawnSync(
      ["docker", "compose", "--env-file", profile.envPath, "-f", profile.composePath, "config", "--format", "json"],
      { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const cfg = JSON.parse(proc.stdout.toString()) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
    };

    expect(Object.keys(cfg.services).sort()).toEqual([
      "bot",
      "cloudflared",
      "hermes",
      "n8n",
      "n8n-runners",
      "redis",
    ]);
    for (const [name, svc] of Object.entries(cfg.services)) {
      expect(svc.ports).toBeUndefined();
      expect(svc.healthcheck, `${name} must define healthcheck`).toBeDefined();
    }

    const n8n = cfg.services.n8n!;
    expect(String(n8n.image)).toBe("n8nio/n8n:3.6.8");
    const n8nEnv = n8n.environment as Record<string, string | undefined>;
    expect(n8nEnv.N8N_RUNNERS_MODE).toBe("external");
    expect(n8nEnv.N8N_RUNNERS_BROKER_LISTEN_ADDRESS).toBe("0.0.0.0");
    expect(n8nEnv.N8N_RUNNERS_AUTH_TOKEN).toBeDefined();
    expect(n8nEnv.N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS).toBe("true");
    expect(n8nEnv.N8N_BLOCK_ENV_ACCESS_IN_NODE).toBe("false");
    expect(n8nEnv.DB_SQLITE_POOL_SIZE).toBe("2");
    expect(n8nEnv.N8N_RUNNERS_ENABLED).toBeUndefined();
    expect(n8nEnv.NODE_FUNCTION_ALLOW_BUILTIN).toBeUndefined();

    const runners = cfg.services["n8n-runners"]!;
    expect(String(runners.image)).toBe("n8nio/runners:3.6.8");
    expect(Object.keys((runners.networks as Record<string, unknown>) ?? {})).toEqual(["rkb_internal"]);
    expect(runners.ports).toBeUndefined();
    const dependsOn = runners.depends_on as Record<string, { condition?: string }> | undefined;
    expect(dependsOn?.n8n?.condition).toBe("service_healthy");
    const runnersEnv = runners.environment as Record<string, string | undefined>;
    expect(runnersEnv.N8N_RUNNERS_TASK_BROKER_URI).toBe("http://n8n:5679");
    expect(runnersEnv.N8N_RUNNERS_AUTH_TOKEN).toBeDefined();
    const volumes = runners.volumes as Array<{ target?: string; read_only?: boolean }>;
    const runnerMount = volumes.find((v) => v.target === "/etc/n8n-task-runners.json");
    expect(runnerMount).toBeDefined();
    expect(runnerMount?.read_only).toBe(true);
  });
}

test("n8n/n8n-task-runners.json matches N8nTaskRunnersConfig schema and builtin allowlist", () => {
  expect(existsSync(TASK_RUNNERS_CFG_PATH)).toBe(true);
  const parsed = JSON.parse(readFileSync(TASK_RUNNERS_CFG_PATH, "utf8")) as {
    "task-runners": Array<{ "runner-type": string; "env-overrides": Record<string, string> }>;
  };
  expect(Array.isArray(parsed["task-runners"])).toBe(true);
  const jsRunner = parsed["task-runners"].find((r) => r["runner-type"] === "javascript");
  expect(jsRunner).toBeDefined();
  expect(jsRunner?.["env-overrides"].NODE_FUNCTION_ALLOW_BUILTIN).toBe(EXPECTED_BUILTIN_ALLOWLIST);
});

test(".env.prod.example and .env.preprod.example define N8N_RUNNERS_AUTH_TOKEN", () => {
  for (const envPath of [ENV_PROD_EXAMPLE_PATH, ENV_PREPROD_EXAMPLE_PATH]) {
    const raw = readFileSync(envPath, "utf8");
    expect(raw).toContain("N8N_RUNNERS_AUTH_TOKEN=");
  }
});
```

- [ ] **Step 2 (`RED`): Run `compose-env.test.ts` to verify it fails against the current 5-service `1.85.4` / `:latest` setup**

Run: `bun test tests/prod/compose-env.test.ts`
Expected: FAIL (5 services instead of 6, `n8nio/n8n:1.85.4` / `n8nio/n8n:latest`, missing `n8n/n8n-task-runners.json` and `N8N_RUNNERS_AUTH_TOKEN`).

- [ ] **Step 3 (`GREEN`): Create `n8n/n8n-task-runners.json` and update `.env.{prod,preprod}.example`**

1. Create `n8n/n8n-task-runners.json`:
   - `task-runners`: `[{ "runner-type": "javascript", "env-overrides": { "NODE_FUNCTION_ALLOW_BUILTIN": "crypto,net,zlib,node:crypto,node:net,node:zlib" } }]`.
2. Update `.env.prod.example` (after `N8N_ENCRYPTION_KEY`) and `.env.preprod.example` (after `N8N_ENCRYPTION_KEY`):
   - Add `N8N_RUNNERS_AUTH_TOKEN=replace-with-prod-n8n-runners-auth-token` (in `.env.prod.example`) and `N8N_RUNNERS_AUTH_TOKEN=replace-with-staging-n8n-runners-auth-token` (in `.env.preprod.example`) with a comment `# Generate via: openssl rand -hex 24 (min 16 chars)`.

- [ ] **Step 4 (`GREEN`): Update `docker-compose.prod.yml` and `docker-compose.preprod.yml` to `3.6.8` + external `n8n-runners` sidecar**

1. In `docker-compose.prod.yml`:
   - Update header comment `TECH-048` -> `TECH-048, TECH-075`.
   - Under `services.n8n`:
     - Set `image: n8nio/n8n:3.6.8`.
     - Remove `N8N_RUNNERS_ENABLED=true` and `NODE_FUNCTION_ALLOW_BUILTIN=...`.
     - Add `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`, `N8N_RUNNERS_AUTH_TOKEN=${N8N_RUNNERS_AUTH_TOKEN}`, `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, `DB_SQLITE_POOL_SIZE=2`.
     - Keep `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, `N8N_RUNNERS_MAX_CONCURRENCY=5`.
   - Add `services.n8n-runners` immediately after `services.n8n`:
     - `image: n8nio/runners:3.6.8`, `container_name: rkb-n8n-runners-prod`, `restart: unless-stopped`.
     - `environment`: `TZ=Asia/Jakarta`, `N8N_RUNNERS_TASK_BROKER_URI=http://n8n:5679`, `N8N_RUNNERS_AUTH_TOKEN=${N8N_RUNNERS_AUTH_TOKEN}`, `N8N_RUNNERS_MAX_CONCURRENCY=5`, `N8N_RUNNERS_TASK_TIMEOUT=60`.
     - `volumes`: `./n8n/n8n-task-runners.json:/etc/n8n-task-runners.json:ro`.
     - `deploy.resources.limits`: `cpus: "0.50"`, `memory: 512M`.
     - `networks`: `["rkb_internal"]` only (zero host `ports`).
     - `healthcheck`: `test: ["CMD", "wget", "-qO-", "http://127.0.0.1:5680/healthz"]`, `interval: 10s`, `timeout: 3s`, `retries: 5`, `start_period: 10s`.
     - `depends_on`: `n8n: { condition: service_healthy }`.
2. In `docker-compose.preprod.yml`:
   - Under `services.n8n`:
     - Set `image: n8nio/n8n:3.6.8`.
     - Remove `N8N_RUNNERS_ENABLED=true` and `NODE_FUNCTION_ALLOW_BUILTIN=...`.
     - Add `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`, `N8N_RUNNERS_AUTH_TOKEN=${N8N_RUNNERS_AUTH_TOKEN}`, `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, `DB_SQLITE_POOL_SIZE=2`.
     - Keep `ROUTER_MODEL=${ROUTER_MODEL:-gemini-combo}` (required by `hermes/tests/test_lockdown_config.py`).
     - Add `healthcheck` (`wget -qO- http://127.0.0.1:5678/healthz`, `interval: 10s`, `timeout: 3s`, `retries: 5`, `start_period: 15s`) so `n8n-runners` can `depends_on: n8n (service_healthy)`.
   - Add `services.n8n-runners` (`container_name: rkb-n8n-runners-preprod`, `image: n8nio/runners:3.6.8`, identical env/mount/`rkb_internal`-only/healthcheck/`depends_on` contract).
   - Add `healthcheck` to `services.cloudflared` (`["CMD", "cloudflared", "--version"]`, `interval: 30s`, `timeout: 5s`, `retries: 3`, `start_period: 5s`) so all 6 `preprod` services define a `healthcheck`.

- [ ] **Step 5 (`GREEN` / `REFACTOR`): Verify `compose-env.test.ts`, Python lockdown parity, TDD/Edge audits, and SDD validation**

Run:
```bash
bun test tests/prod/compose-env.test.ts
mise run test:python
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun run .agents/scripts/sdd/cli.ts validate --feature prod-runtime --json
```
Expected: All commands exit `0` with zero failures.

- [ ] **Step 6: Commit `TKT-001`**

```bash
git add n8n/n8n-task-runners.json .env.prod.example .env.preprod.example docker-compose.prod.yml docker-compose.preprod.yml tests/prod/compose-env.test.ts
git commit -m "feat(prod-runtime): pin n8n 3.6.8 with external n8n-runners sidecar"
```

---

### Task 2 (`TKT-002`): Update Operational Scripts for 6-Service Preflight and Author Two-Hop Upgrade Runbook

**Files:**
- Modify: `scripts/prod.sh:21-47,115-175`
- Modify: `scripts/preprod.sh:20-47,114-155`
- Create: `docs/runbooks/n8n-upgrade-v3.md`
- Test: `tests/prod/prod-preflight.test.ts:17-162`

**Interfaces:**
- Consumes: `TKT-001` `.env.{prod,preprod}.example` (`N8N_RUNNERS_AUTH_TOKEN`), 6-service `docker-compose.{prod,preprod}.yml` (`n8n-runners` service name), and `TECH-075` §2.1, §3.2, §3.3, §4.1.
- Produces: 6-service `VALID_SERVICES` and fail-closed `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars, zero secret leakage) preflight in `scripts/prod.sh` and `scripts/preprod.sh`, plus `docs/runbooks/n8n-upgrade-v3.md`.

- [ ] **Step 1 (`RED`): Add failing `N8N_RUNNERS_AUTH_TOKEN`, `n8n-runners` `VALID_SERVICES`, and two-hop runbook assertions to `tests/prod/prod-preflight.test.ts`**

Update `writeFixture` in `tests/prod/prod-preflight.test.ts` to include `N8N_RUNNERS_AUTH_TOKEN: "secret-runners-token-16ch"`, then add tests covering Review Focus #1 and #5:

```ts
// In tests/prod/prod-preflight.test.ts
test("fails closed with PROD_ENV_MISSING_KEY when N8N_RUNNERS_AUTH_TOKEN is missing or < 16 chars without leaking secret", () => {
  const fMissing = writeFixture({}, ["N8N_RUNNERS_AUTH_TOKEN"]);
  const resMissing = runPreflight(fMissing.envFile, fMissing.saFile);
  expect(resMissing.exitCode).not.toBe(0);
  expect(resMissing.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");

  const fShort = writeFixture({ N8N_RUNNERS_AUTH_TOKEN: "short-token" });
  const resShort = runPreflight(fShort.envFile, fShort.saFile);
  expect(resShort.exitCode).not.toBe(0);
  expect(resShort.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");
  expect(resShort.stderr.toString()).not.toContain("short-token");
});

test("prod.sh and preprod.sh accept n8n-runners in VALID_SERVICES and preprod.sh rejects short N8N_RUNNERS_AUTH_TOKEN", () => {
  for (const scriptName of ["prod.sh", "preprod.sh"]) {
    const scriptPath = join(ROOT_DIR, "scripts", scriptName);
    const checkSvc = Bun.spawnSync(
      ["bash", "-c", `source "${scriptPath}" && is_valid_service "n8n-runners"`],
      { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" },
    );
    expect(checkSvc.exitCode, `${scriptName} must accept n8n-runners`).toBe(0);
  }
});

test("docs/runbooks/n8n-upgrade-v3.md enforces preprod-first two-hop upgrade and stopped-container backups", () => {
  const runbookPath = join(ROOT_DIR, "docs", "runbooks", "n8n-upgrade-v3.md");
  expect(existsSync(runbookPath)).toBe(true);
  const content = readFileSync(runbookPath, "utf8");
  for (const required of [
    "1.85.4",
    "2.50.16",
    "3.6.8",
    "Settings > Migration Report",
    "docker compose",
    "stop n8n n8n-runners",
    "N8N_ENCRYPTION_KEY",
    "rkb_prod_n8n_data",
  ]) {
    expect(content).toContain(required);
  }
});
```

- [ ] **Step 2 (`RED`): Run `prod-preflight.test.ts` to verify new tests fail**

Run: `bun test tests/prod/prod-preflight.test.ts`
Expected: FAIL (`N8N_RUNNERS_AUTH_TOKEN` not checked in `prod.sh`, `n8n-runners` not in `VALID_SERVICES`, `docs/runbooks/n8n-upgrade-v3.md` missing).

- [ ] **Step 3 (`GREEN`): Update `scripts/prod.sh` and `scripts/preprod.sh`**

1. In `scripts/prod.sh`:
   - Line 21: `readonly VALID_SERVICES=(redis hermes n8n n8n-runners bot cloudflared)`
   - Lines 36 & 46 (`usage`): update `5 prod services` -> `6 prod services` and list `redis, hermes, n8n, n8n-runners, bot, cloudflared`.
   - In `check_env_and_secrets`: add `N8N_RUNNERS_AUTH_TOKEN` to `required_keys`, and add length guard:
     ```bash
     if ((${#N8N_RUNNERS_AUTH_TOKEN} < 16)); then
       err "PROD_ENV_MISSING_KEY: N8N_RUNNERS_AUTH_TOKEN must be at least 16 characters."
       exit 1
     fi
     ```
2. In `scripts/preprod.sh`:
   - Line 20: allow override `ENV_FILE="${ENV_FILE:-${ROOT_DIR}/.env.preprod}"` (matching `prod.sh` pattern for testability).
   - Line 21: `readonly VALID_SERVICES=(redis hermes n8n n8n-runners bot cloudflared)`
   - Lines 36 & 46 (`usage`): update `5 preprod services` -> `6 preprod services` and list `redis, hermes, n8n, n8n-runners, bot, cloudflared`.
   - In `check_env_and_secrets`: add `N8N_RUNNERS_AUTH_TOKEN` to `required_keys`, and add length guard (`< 16` chars exits 1 without printing the value).

- [ ] **Step 4 (`GREEN`): Author `docs/runbooks/n8n-upgrade-v3.md`**

Create `docs/runbooks/n8n-upgrade-v3.md` documenting:
- **Preconditions:** `preprod` Compose stack passing `bun test tests/prod/`, `N8N_RUNNERS_AUTH_TOKEN` (`>= 16` chars) generated via `openssl rand -hex 24`, and `N8N_ENCRYPTION_KEY` backed up securely (never logged/committed).
- **Phase 1 — Preprod Two-Hop (`1.85.4 -> 2.50.16 -> 3.6.8`):**
  1. Stop `preprod` `n8n` and `n8n-runners` (`docker compose --env-file .env.preprod -f docker-compose.preprod.yml stop n8n n8n-runners`).
  2. Back up `rkb_preprod_n8n_data` + `N8N_ENCRYPTION_KEY` (or run `./scripts/preprod.sh reset` if `:latest` already drifted `preprod` to `3.x`, then seed from `prod` backup if testing migration).
  3. Boot `n8nio/n8n:2.50.16` + `n8nio/runners:2.50.16`, verify `Settings > Migration Report` has 0 unresolved blockers.
  4. Stop `n8n` and `n8n-runners`, take second stopped-container backup.
  5. Boot `3.6.8` (`./scripts/preprod.sh up`), verify `n8n-runners` healthcheck and run `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts`.
- **Phase 2 — Prod Two-Hop (`1.85.4 -> 2.50.16 -> 3.6.8`):**
  1. Stop `prod` `n8n` (`docker compose --env-file .env.prod -f docker-compose.prod.yml stop n8n`) so `-wal`/`-shm` SQLite files checkpoint cleanly, run `./scripts/prod-backup.sh` (`/var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data`), and archive `N8N_ENCRYPTION_KEY`.
  2. Hop to `n8nio/n8n:2.50.16`, inspect `Settings > Migration Report` (abort if any blocker).
  3. Stop `n8n` and `n8n-runners`, capture second stopped-container backup.
  4. Deploy `3.6.8` (`./scripts/prod.sh up`), verify `0600` on `.n8n/config` and run `./scripts/prod-smoke.sh`.
- **Rollback Procedure:** Stop `n8n` and `n8n-runners`, wipe mutated `rkb_prod_n8n_data`, restore pre-hop tarball + matching `N8N_ENCRYPTION_KEY`, restore prior Compose tag (`1.85.4` or `2.50.16`), and start stack (never downgrade image tag alone against a `3.x`-migrated SQLite DB).

- [ ] **Step 5 (`GREEN` / `REFACTOR`): Run L1 preflight tests, `lint:code`, TDD audit, and SDD validation**

Run:
```bash
bun test tests/prod/
mise run lint:code
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
bun run .agents/scripts/sdd/cli.ts validate --feature prod-runtime --json
```
Expected: All tests pass, `shellcheck`/`shfmt`/`biome` report zero issues, and `sdd validate` exits `0`.

- [ ] **Step 6: Commit `TKT-002`**

```bash
git add scripts/prod.sh scripts/preprod.sh tests/prod/prod-preflight.test.ts docs/runbooks/n8n-upgrade-v3.md
git commit -m "feat(prod-runtime): add 6-service preflight and n8n v3 two-hop runbook"
```
