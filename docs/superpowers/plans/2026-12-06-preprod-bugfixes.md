# Preprod Bugfixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remediate four pre-production defects across Hermes turn budget & telemetry hook loading (`TKT-012`), `WF-04` settlement Fast-ACK & `n8n` Task Runner stability (`TKT-013`), preprod E2E per-test timeouts (`TKT-014`), and `rkb-bot` dual-mode `BOT_MODE` ingress routing (`TKT-015`).

**Architecture:** Each fix targets its minimal seam without cross-service coupling: Hermes raises `agent.max_turns` to `4` and adds `/opt/rkb-hermes` (`parents[2]`) to `rkb-telemetry/handler.py` `sys.path`; `WF-04` fans out `Is Paid Outcome?` (`true`) in parallel to `Respond 200 Settlement` and `Update Pesanan_B2B PAID -> Execute WF-05 Delivery` while `docker-compose.preprod.yml` pins `N8N_RUNNERS_*`; `tests/e2e/rkb-preprod-e2e.test.ts` adds explicit `30000 ms` timeouts (evaluator-only); and `rkb-bot` resolves `BOT_MODE` (`polling` | `webhook`) in `bot/src/server.ts` + `bot/src/index.ts` while serving `GET /health` immediately.

**Tech Stack:** Python 3.12 (`pytest`, `uv`), Bun (`bun test`), TypeScript (`grammy`, `Bun.serve`), n8n workflow JSON, Docker Compose YAML.

**Spec:**
- `.scratch/hermes-nousresearch/dossiers/TECH-040-hermes-catalog-iteration-and-hook-import.md` (`TKT-012`)
- `.scratch/settlement-matching/dossiers/TECH-041-settlement-webhook-fast-ack-and-e2e-sla.md` (`TKT-013`, `TKT-014`)
- `.scratch/bot-telegram/dossiers/TECH-042-bot-telegram-ingress-routing.md` (`TKT-015`)

## Global Constraints

- Never edit outside `ExecutionLease.scope_paths`; `lead-orchestrator` must include test files noted in each task's `Files:` block on the granted lease before `RED`/`GREEN`.
- One-Way Door globs (`hermes/**` for `TKT-012`; `workflows/**` and `docker-compose*.yml` for `TKT-013`) require `approved_one_way_doors` on the active `ExecutionLease`.
- `tests/e2e/**` (`TKT-014`) is evaluator-locked (`evaluateTestsE2eLock`): only `planner` or `architect` may edit `tests/e2e/rkb-preprod-e2e.test.ts` (never `implementer` or `patch-subagent`), and `TKT-014` is `blocked_by: [TKT-013]`.
- Keep `hermes/.hermes/config.yaml` and `hermes/config.yaml` byte-identical, preserving all 11 `disabled_toolsets` and `run_budget_seconds: 38`.
- Keep `workflows/wf04-settlement.json` `<= 25` nodes (`14` nodes) and `active: false` in Git; never alter `settleLua` semantics or `auto_refund: false`.
- Use granular verification commands only (aggregate `mise run lint` and `mise run test` are prohibited by `.agents/rules/tdd-discipline.md`).

## Review Focus

1. **`hermes/tests/test_lockdown_config.py` hardcoded `max_turns == 2`:** Lines `124` and `393` assert `cfg["agent"]["max_turns"] == 2`, which will fail once `config.yaml` is raised to `4` unless updated in Task 1.
2. **Container `/opt/rkb-hermes` `sys.path` without repo root:** `rkb-telemetry/handler.py` running in `/opt/rkb-hermes/hooks/rkb-telemetry/handler.py` lacks `hermes/plugins/`, so `parents[2]` must be inserted without deleting `parents[4]` (needed by local `pytest`), pinned in Task 1.
3. **`workflows/tests/settlement.test.ts` serial `WF-05 -> Respond 200` assertion:** Lines `489-492` assert `Execute WF-05 Delivery` connects to `Respond 200 Settlement`, which breaks under Fast-ACK parallel fan-out unless updated in Task 2.
4. **Blocking `Bun.serve` behind `await bot.start()` in `polling` mode:** `bot.start()` long-polls indefinitely; calling `await bot.start()` before `Bun.serve` prevents `:3000/health` from binding and fails Docker healthchecks, pinned in Task 4.
5. **`BOT_MODE` fallback when `BOT_MODE` is unset vs invalid:** Unset `BOT_MODE` with non-empty `TELEGRAM_WEBHOOK_URL` must default to `"webhook"`, unset with empty URL to `"polling"`, and invalid values must fail closed, pinned in Task 4.

---

### Task 1: Hermes `max_turns: 4`, `rkb-telemetry` `sys.path`, and Preprod Smoke (`TKT-012`)

**Files:**
- Modify: `hermes/.hermes/config.yaml:17-20`
- Modify: `hermes/config.yaml:17-20`
- Modify: `hermes/.hermes/hooks/rkb-telemetry/handler.py:9-17`
- Modify: `hermes/tests/test_wire_integration.py:457-471,625-640`
- Modify: `hermes/tests/test_lockdown_config.py:124,393` *(requires `lead-orchestrator` to include in `TKT-012` lease `scope_paths`)*
- Modify: `hermes/tests/test_rkb_telemetry.py:105-137` *(requires `lead-orchestrator` to include in `TKT-012` lease `scope_paths`)*

**Interfaces:**
- Consumes: `hermes.plugins._rkb_telemetry.emit_otel_event` (or `plugins._rkb_telemetry.emit_otel_event` inside `/opt/rkb-hermes`)
- Produces: `agent.max_turns: 4` in both YAML configs; `handler.py` dual `sys.path` (`parents[2]` + `parents[4]`); `_probe_live_preprod_container` returning `bot_healthy: bool`

- [ ] **Step 1: Set `RED` phase and write failing tests**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-012 --phase RED --json`

Update `hermes/tests/test_lockdown_config.py` lines `124` and `393` to assert `cfg["agent"]["max_turns"] == 4`, add a `parents[2]` `sys.path` test to `hermes/tests/test_rkb_telemetry.py`, and update `hermes/tests/test_wire_integration.py` to expect `rkb-bot-preprod` running and healthy:

```python
# hermes/tests/test_lockdown_config.py (lines 124 and 393)
assert cfg["agent"]["max_turns"] == 4

# hermes/tests/test_rkb_telemetry.py
def test_gateway_hook_inserts_hermes_home_and_repo_root_on_sys_path() -> None:
    handler = _load_handler()
    expected_hermes_home = str(HANDLER_PATH.resolve().parents[2])
    expected_repo_root = str(HANDLER_PATH.resolve().parents[4])
    assert expected_hermes_home in sys.path
    assert expected_repo_root in sys.path
    assert callable(handler.handle)
```

- [ ] **Step 2: Run tests to verify `RED` failure**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_telemetry.py`
Expected: FAIL (`assert 2 == 4` in `test_lockdown_config.py`, and `expected_hermes_home not in sys.path` in `test_rkb_telemetry.py`).

- [ ] **Step 3: Transition to `GREEN` and apply minimal implementation**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-012 --phase GREEN --json`

1. In `hermes/.hermes/config.yaml` and `hermes/config.yaml`, set `agent.max_turns: 4` (leaving `run_budget_seconds: 38` and all 11 `disabled_toolsets` untouched; keep both files byte-identical).
2. In `hermes/.hermes/hooks/rkb-telemetry/handler.py`, insert both `_HERMES_HOME = str(Path(__file__).resolve().parents[2])` and `_REPO_ROOT = str(Path(__file__).resolve().parents[4])` into `sys.path` if absent before importing `emit_otel_event`.
3. In `hermes/tests/test_wire_integration.py`:
   - In `_probe_live_preprod_container`, replace the `if "rkb-bot-preprod" in running: raise AssertionError(...)` guard with a `docker inspect --format '{{.State.Health.Status}}'` check verifying `rkb-bot-preprod` is running with status `healthy` and connected to `rkb_internal`, setting `result["bot_healthy"] = True`.
   - In `test_live_preprod_container_smoke_gate`, replace `assert res["bot_absent"] is True` with `assert res["bot_healthy"] is True`.

- [ ] **Step 4: Run `L1`/`L2` verification (`GREEN` -> `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-012 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_telemetry.py hermes/tests/test_wire_integration.py
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
bun run .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json
```
Expected: PASS (all unit + L2 checks green; `validate` `ok: true`).

- [ ] **Step 5: Commit**

```bash
git add hermes/.hermes/config.yaml hermes/config.yaml hermes/.hermes/hooks/rkb-telemetry/handler.py hermes/tests/test_wire_integration.py hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_telemetry.py
git commit -m "fix(hermes): raise max_turns to 4, fix telemetry sys.path, align bot smoke"
```

---

### Task 2: `WF-04` Fast-ACK Settlement Fan-Out & `n8n` Runner Stability (`TKT-013`)

**Files:**
- Modify: `workflows/wf04-settlement.json:389-453`
- Modify: `docker-compose.preprod.yml:85-123`
- Modify: `workflows/tests/settlement.test.ts:483-493` *(requires `lead-orchestrator` to include in `TKT-013` lease `scope_paths`)*

**Interfaces:**
- Consumes: `Is Paid Outcome?` (`wf04-if-paid`), `Respond 200 Settlement` (`wf04-respond-200`), `Update Pesanan_B2B PAID` (`wf04-update-sheets`), `Execute WF-05 Delivery` (`wf04-dispatch-wf05`)
- Produces: Parallel `main[0]` fan-out from `Is Paid Outcome?` to `Respond 200 Settlement` and `Update Pesanan_B2B PAID`; `N8N_RUNNERS_*` env vars in `docker-compose.preprod.yml`

- [ ] **Step 1: Set `RED` phase and update topology test for Fast-ACK + Runner env**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-013 --phase RED --json`

Update `workflows/tests/settlement.test.ts` (replacing lines `489-492`) and add a `docker-compose.preprod.yml` runner env assertion:

```ts
// workflows/tests/settlement.test.ts
const ifPaidMain0 = wf.connections["Is Paid Outcome?"]?.main?.[0] ?? [];
expect(ifPaidMain0.some((t) => t.node === "Respond 200 Settlement")).toBe(true);
expect(ifPaidMain0.some((t) => t.node === "Update Pesanan_B2B PAID")).toBe(true);

const wf05Main0 = wf.connections[wf05Node!.name]?.main?.[0] ?? [];
const wf05Main1 = wf.connections[wf05Node!.name]?.main?.[1] ?? [];
expect(wf05Main0.some((t) => t.node === "Respond 200 Settlement")).toBe(false);
expect(wf05Main1.some((t) => t.node === "Respond 200 Settlement")).toBe(false);
```

And add a test in `workflows/tests/settlement.test.ts` asserting `docker-compose.preprod.yml` contains `N8N_RUNNERS_ENABLED=true`, `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, and `N8N_RUNNERS_MAX_CONCURRENCY=5` under `services.n8n.environment`.

- [ ] **Step 2: Run test to verify `RED` failure**

Run: `bun test workflows/tests/settlement.test.ts`
Expected: FAIL (`ifPaidMain0` does not contain `Respond 200 Settlement` and `docker-compose.preprod.yml` lacks `N8N_RUNNERS_*`).

- [ ] **Step 3: Transition to `GREEN` and rewire `WF-04` + `docker-compose.preprod.yml`**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-013 --phase GREEN --json`

1. In `workflows/wf04-settlement.json`:
   - In `connections["Is Paid Outcome?"].main[0]`, add `{ "node": "Respond 200 Settlement", "type": "main", "index": 0 }` alongside `{ "node": "Update Pesanan_B2B PAID", "type": "main", "index": 0 }`.
   - Remove `Respond 200 Settlement` targets from `connections["Execute WF-05 Delivery"].main` (set `main: [[], []]` or omit trailing response so `WF-05` runs asynchronously post-ACK).
   - Keep `active: false` and node count `14` (`<= 25`).
2. In `docker-compose.preprod.yml` (`services.n8n.environment`), add:
   - `N8N_RUNNERS_ENABLED=true`
   - `N8N_RUNNERS_TASK_TIMEOUT=60`
   - `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`
   - `N8N_RUNNERS_MAX_CONCURRENCY=5`

- [ ] **Step 4: Run workflow & `L2` verification (`GREEN` -> `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-013 --phase REFACTOR --json
mise run validate:workflows:deep
bun test workflows/tests/settlement.test.ts
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
bun run .agents/scripts/sdd/cli.ts validate --feature settlement-matching --json
```
Expected: PASS (`validate:workflows:deep` and `settlement.test.ts` green; `validate` `ok: true`).

- [ ] **Step 5: Commit**

```bash
git add workflows/wf04-settlement.json docker-compose.preprod.yml workflows/tests/settlement.test.ts
git commit -m "fix(workflows): wire WF-04 fast-ack parallel branch and n8n runner env"
```

---

### Task 3: Explicit `30000 ms` Per-Test Timeouts in Preprod E2E (`TKT-014`)

**Files:**
- Modify: `tests/e2e/rkb-preprod-e2e.test.ts:112-336`

**Interfaces:**
- Consumes: `TKT-013` (`blocked_by: [TKT-013]`), `bun:test` `test(name, fn, 30000)`
- Produces: Explicit `30000` ms timeout on `Group 1` through `Group 6` in `tests/e2e/rkb-preprod-e2e.test.ts`

> **Role Gate:** Execute this task ONLY as `planner` or `architect` (`evaluateTestsE2eLock` blocks `implementer`/`patch-subagent` from `tests/e2e/**`).

- [ ] **Step 1: Verify `TKT-013` is complete and check `RED` state**

Confirm `TKT-013` is merged/committed, then set `RED` phase:
Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-014 --phase RED --json`
Verify `tests/e2e/rkb-preprod-e2e.test.ts` lines `112`, `149`, `165`, `209`, `269`, `311` currently omit the `30000` timeout argument (defaulting to Bun's `5000 ms`).

- [ ] **Step 2: Transition to `GREEN` and add `30000` ms timeouts**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-014 --phase GREEN --json`

Update each `test("Group ...", ..., 30000)` closing call in `tests/e2e/rkb-preprod-e2e.test.ts` for `Group 1` (line 147), `Group 2` (line 163), `Group 3` (line 207), `Group 4` (line 267), `Group 5` (line 309), and `Group 6` (line 336) to pass `, 30000` as the third argument. Leave all `expect(...)` assertions and `afterAll` Redis cleanup untouched.

- [ ] **Step 3: Run `L4` verification (`GREEN` -> `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-014 --phase REFACTOR --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L4 --json
bun run .agents/scripts/sdd/cli.ts validate --feature settlement-matching --json
```
Expected: PASS (`L4` syntax/evaluator check and `validate` `ok: true`).

- [ ] **Step 4: Commit**

```bash
git add tests/e2e/rkb-preprod-e2e.test.ts
git commit -m "test(e2e): set explicit 30000ms per-test timeouts for preprod suite"
```

---

### Task 4: Dual-Mode `BOT_MODE` Ingress Routing (`TKT-015`)

**Files:**
- Modify: `bot/src/server.ts:7-37`
- Modify: `bot/src/index.ts:1-40`
- Modify: `.env.preprod.example:20-27`
- Modify: `bot/tests/webhook.test.ts:240-267` *(requires `lead-orchestrator` to include in `TKT-015` lease `scope_paths`)*

**Interfaces:**
- Consumes: `BotConfig` (`bot/src/config.ts`), `createRkbBot`, `registerBotCommands`, `registerWebhook` (`bot/src/bot.ts`)
- Produces:
  - `export type BotIngressMode = "polling" | "webhook";` in `bot/src/server.ts`
  - `export function resolveBotMode(rawMode: string | undefined, telegramWebhookUrl: string): BotIngressMode` in `bot/src/server.ts`
  - `WebhookServerDeps.mode?: BotIngressMode` in `bot/src/server.ts`
  - `GET /health` returning `{ ok: true, service: "rkb-bot", mode }` (`200`)

- [ ] **Step 1: Set `RED` phase and write failing unit tests in `bot/tests/webhook.test.ts`**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-015 --phase RED --json`

Add tests to `bot/tests/webhook.test.ts` importing `resolveBotMode` from `../src/server`:

```ts
test("resolveBotMode defaults to webhook when URL is set, polling when empty, and rejects invalid modes", () => {
  expect(resolveBotMode("polling", "https://example.com/webhook/tg")).toBe("polling");
  expect(resolveBotMode("webhook", "https://example.com/webhook/tg")).toBe("webhook");
  expect(resolveBotMode(undefined, "https://example.com/webhook/tg")).toBe("webhook");
  expect(resolveBotMode(undefined, "")).toBe("polling");
  expect(() => resolveBotMode("invalid", "")).toThrow();
});

test("GET /health reports active ingress mode", async () => {
  const config = makeConfig();
  const { store } = makeMockRedis();
  const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO });

  for (const mode of ["polling", "webhook"] as const) {
    const handler = createWebhookHandler({ bot, redis: store, config, mode });
    const res = await handler(new Request("http://localhost:3000/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: "rkb-bot", mode });
  }
});
```

- [ ] **Step 2: Run test to verify `RED` failure**

Run: `bun test bot/tests/webhook.test.ts`
Expected: FAIL (`resolveBotMode` is not exported and `/health` does not include `mode`).

- [ ] **Step 3: Transition to `GREEN` and implement `BOT_MODE` routing**

Run: `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-015 --phase GREEN --json`

1. In `bot/src/server.ts`:
   - Export `type BotIngressMode = "polling" | "webhook"` and `resolveBotMode(rawMode: string | undefined, telegramWebhookUrl: string): BotIngressMode` (normalize trimmed lowercase; if empty/undefined return `telegramWebhookUrl.trim() ? "webhook" : "polling"`; throw `Error` on any value other than `"polling"` or `"webhook"`).
   - Add optional `mode?: BotIngressMode` to `WebhookServerDeps`, defaulting to `resolveBotMode(process.env.BOT_MODE, config.telegramWebhookUrl)`.
   - Return `Response.json({ ok: true, service: "rkb-bot", mode }, { status: 200 })` on `GET /health`.
2. In `bot/src/index.ts`:
   - Resolve `const mode = resolveBotMode(process.env.BOT_MODE, config.telegramWebhookUrl);`.
   - Pass `mode` to `createWebhookHandler({ bot, redis, config, mode })` and start `Bun.serve({ port: config.port, fetch: handler })` **before** `bot.start()` so `:3000/health` is immediately reachable.
   - If `mode === "webhook"`: call `await registerWebhook(bot, config)`.
   - If `mode === "polling"`: call `await bot.api.deleteWebhook({ drop_pending_updates: false })` and start `void bot.start({ allowed_updates: ["message", "callback_query"], onStart: () => console.info("rkb-bot polling started") })` (attaching `.catch(...)` to log and exit non-zero on fatal polling crash).
3. In `.env.preprod.example` (around line `25`), add `BOT_MODE=polling` with a comment documenting that `BOT_MODE=webhook` requires a Cloudflare Tunnel path rule `/webhook/tg -> http://bot:3000` while keeping `/webhook/checkout`, `/webhook/settlement-matching`, and `/webhook/cancel-order` on `http://n8n:5678`.

- [ ] **Step 4: Run `bot` and `L3` verification (`GREEN` -> `REFACTOR`)**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-015 --phase REFACTOR --json
bun test bot/tests/
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L3 --json
bun run .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json
```
Expected: PASS (`bot/tests/` and `L3` `tg-mock` parity green; `validate` `ok: true`).

- [ ] **Step 5: Commit**

```bash
git add bot/src/server.ts bot/src/index.ts .env.preprod.example bot/tests/webhook.test.ts
git commit -m "feat(bot): support dual-mode BOT_MODE polling and webhook ingress"
```
