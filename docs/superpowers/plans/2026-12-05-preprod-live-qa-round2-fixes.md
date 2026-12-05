# Pre-Prod Live QA Round 2 Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remediate 4 pre-prod live QA Round 2 defects across Hermes volume isolation (`RKB-LIVE-107`), bounded session compression and LLM timeout/retry alignment (`RKB-LIVE-108`), `WF-02` Hermes retry disablement and `/reset_preferensi` epoch rotation tests (`RKB-LIVE-109`), and `WF-05` `Emit INVOICE_DELIVERED Event` safe upstream context resolution (`RKB-LIVE-110`).

**Architecture:** Relocate `HERMES_HOME` and `HERMES_WRITE_SAFE_ROOT` to `/opt/rkb-hermes` outside the base image's `VOLUME /opt/data` while preserving `rkb_preprod_hermes_data:/opt/data/memory` for `rkb_memory.db`. Bound Hermes `state.db` growth via token/message compression and `12s` / `0`-retry / `14s` run-budget caps inside `WF-02`'s `20s` HTTP timeout (`retryOnFail: false`), and harden `WF-05` `Emit INVOICE_DELIVERED Event` with ordered `try/catch` node lookups that never emit literal `"undefined"`.

**Tech Stack:** Docker / Docker Compose, `nousresearch/hermes-agent:v0.23.6` (`config.yaml`), Python (`pytest` via `uv`), n8n workflow JSON (`wf02-intake.json`, `wf05-delivery.json`), Bun (`bun test`), Redis 7.2.

**Spec:** [.scratch/preprod-live-qa-fixes/dossiers/TECH-028-live-qa-round2-fixes.md](file:///home/rizz/dev/rkb-chatbot/.scratch/preprod-live-qa-fixes/dossiers/TECH-028-live-qa-round2-fixes.md)

## Global Constraints

- `RKB_MEMORY_DB` MUST remain `/opt/data/memory/rkb_memory.db` mounted on `rkb_preprod_hermes_data:/opt/data/memory` (never move `rkb_memory.db` out of `/opt/data/memory`).
- `WF-02` (`workflows/wf02-intake.json`) is at the `25/25` node cap; zero new nodes may be added.
- `WF-05` (`workflows/wf05-delivery.json`) MUST remain `active: false` and `<= 25` nodes (`22` nodes).
- Zero `happy-dom`, `vitest`, `drizzle`, or `d1` packages may enter `rkb-chatbot`.
- `One-Way Door` globs (`hermes/**`, `workflows/**`, `docker-compose*.yml`) require explicit `approved_one_way_doors` on Stage 4 `ExecutionLease` grants.
- Evaluator-only lock: `implementer` and `patch-subagent` MUST NOT modify `tests/e2e/**`.

## Review Focus

- `hermes/Dockerfile` `/opt/rkb-hermes` directory ownership when `HERMES_HOME` moves out of `/opt/data`: if `/opt/rkb-hermes` is created implicitly by `COPY` as `root:root`, UID `10000` cannot write `state.db` or `logs/` at runtime — pinned by Task 1 `mkdir -p /opt/rkb-hermes && chown 10000:10000 /opt/rkb-hermes` assertion.
- `hermes/config.yaml` YAML key nesting for `history_tool_output_max_chars`: `direct_model_requests: true` already lives under `gateway.platforms.api_server`, not `gateway.api_server` — pinned by Task 2 assertion on `cfg["gateway"]["platforms"]["api_server"]["history_tool_output_max_chars"] == 1500`.
- `WF-02` `wf02-call-hermes` `retryOnFail` + `maxTries` interaction: setting `retryOnFail: false` while leaving `options.timeout: 20000` and `onError: "continueErrorOutput"` intact ensures single-attempt `<= 20s` fail-fast — pinned by Task 3 assertion.
- `WF-02` `/reset_preferensi` and `reset:profile` when `session_epoch:<chatId>` does not yet exist in Redis: `SET NX` initializes to `1` and `INCR` returns `2` so `X-Hermes-Session-Id` rotates to `rkb:tg:<chatId>:v2` — pinned by Task 3 Redis integration test.
- `WF-05` `Emit INVOICE_DELIVERED Event` when `Send Email via Resend` returns `{ id: "re_123" }` and `$('Record TG & Claim SMTP').isExecuted` is falsy or throws `ExpressionError` in n8n sandbox: ordered `try/catch` lookups across `Record TG & Claim SMTP` -> `Prepare Binary PDF Attachment` -> `Init Context & Claim TG Lock` -> trigger nodes must resolve `traceId`, `orderId`, `invoiceNumber`, and `telegramMessageId` without emitting `"undefined"` or `NaN` — pinned by Task 4 test.

---

### Task 1: RKB-LIVE-107 — Relocate `HERMES_HOME` Outside `/opt/data` Anonymous Volume

**Files:**
- Modify: `hermes/Dockerfile:1-23`
- Modify: `docker-compose.preprod.yml:58-62`
- Test: `hermes/tests/test_lockdown_config.py:155-171,315-326`

**Interfaces:**
- Consumes: `hermes/plugins/rkb_wiki/__init__.py` (`build_wiki_index`), `rkb_preprod_hermes_data` volume at `/opt/data/memory`.
- Produces: Image-baked `/opt/rkb-hermes/{config.yaml,SOUL.md,knowledge/wiki.db,plugins/}` with `HERMES_HOME=/opt/rkb-hermes` and `RKB_WIKI_DB_PATH=/opt/rkb-hermes/knowledge/wiki.db`.

- [ ] **Step 1: Write failing tests in `hermes/tests/test_lockdown_config.py` (RED)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-107 --phase RED --json
```

Update `_validate_dockerfile` (`hermes/tests/test_lockdown_config.py:155-167`) and `test_preprod_compose_retires_bot_and_aligns_router_env` (`hermes/tests/test_lockdown_config.py:315-326`) to assert:
```python
    assert "HERMES_HOME=/opt/rkb-hermes" in dockerfile
    assert "HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes" in dockerfile
    assert "mkdir -p /opt/rkb-hermes" in dockerfile
    assert "chown 10000:10000 /opt/rkb-hermes" in dockerfile
    assert "COPY --chown=10000:10000 config.yaml /opt/rkb-hermes/config.yaml" in dockerfile
    assert "COPY --chown=10000:10000 plugins/ /opt/rkb-hermes/plugins/" in dockerfile
    assert "COPY --chown=10000:10000 SOUL.md /opt/rkb-hermes/SOUL.md" in dockerfile
    assert "mkdir -p /opt/data/memory" in dockerfile
    assert "chown 10000:10000 /opt/data/memory" in dockerfile
    assert "/opt/rkb-hermes/knowledge/wiki.db" in dockerfile
```
And in `test_preprod_compose_retires_bot_and_aligns_router_env`:
```python
        "RKB_WIKI_DB_PATH=/opt/rkb-hermes/knowledge/wiki.db",
        "RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db",
```
Plus `assert "rkb_preprod_hermes_data:/opt/data/memory" in hermes_svc["volumes"]`.

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: FAIL on `assert "HERMES_HOME=/opt/rkb-hermes" in dockerfile`.

- [ ] **Step 3: Update `hermes/Dockerfile` and `docker-compose.preprod.yml` (GREEN)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-107 --phase GREEN --json
```

In `hermes/Dockerfile`:
- Set `ENV HERMES_HOME=/opt/rkb-hermes` and `ENV HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes`.
- Copy `config.yaml`, `SOUL.md`, `knowledge/`, `plugins/` into `/opt/rkb-hermes/`.
- In the `RUN` step, run `mkdir -p /opt/rkb-hermes && chown 10000:10000 /opt/rkb-hermes`, keep `mkdir -p /opt/data/memory && chown 10000:10000 /opt/data/memory`, and build `wiki.db` using `sys.path.insert(0, '/opt/rkb-hermes/plugins')` and `build_wiki_index(Path('/opt/rkb-hermes/knowledge'), Path('/opt/rkb-hermes/knowledge/wiki.db'))` followed by `chown 10000:10000 /opt/rkb-hermes/knowledge/wiki.db`.

In `docker-compose.preprod.yml:58`:
- Update `RKB_WIKI_DB_PATH=/opt/rkb-hermes/knowledge/wiki.db` while keeping `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` and `rkb_preprod_hermes_data:/opt/data/memory`.

- [ ] **Step 4: Run test to verify it passes and set REFACTOR**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-107 --phase REFACTOR --json
```

- [ ] **Step 5: Commit**

```bash
git add hermes/Dockerfile docker-compose.preprod.yml hermes/tests/test_lockdown_config.py
git commit -m "fix(hermes): relocate HERMES_HOME to /opt/rkb-hermes outside /opt/data volume"
```

---

### Task 2: RKB-LIVE-108 — Bounded Session Compression & Timeout/Retry Alignment in `hermes/config.yaml`

*(Blocked by Task 1 `RKB-LIVE-107` due to shared `hermes/tests/test_lockdown_config.py` scope.)*

**Files:**
- Modify: `hermes/config.yaml:8-31`
- Test: `hermes/tests/test_lockdown_config.py:116-140`

**Interfaces:**
- Consumes: `hermes/tests/test_lockdown_config.py` (`_load_yaml_subset`, `validate_lockdown_config`).
- Produces: Bounded `compression.*`, `gateway.platforms.api_server.history_tool_output_max_chars: 1500`, `providers.custom.request_timeout_seconds: 12`, `agent.api_max_retries: 0`, `agent.run_budget_seconds: 14`.

- [ ] **Step 1: Write failing tests in `hermes/tests/test_lockdown_config.py` (RED)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-108 --phase RED --json
```

In `validate_lockdown_config` (`hermes/tests/test_lockdown_config.py:121-128`), update `request_timeout_seconds` from `15` to `12` and add assertions:
```python
    assert cfg["agent"]["api_max_retries"] == 0
    assert cfg["agent"]["run_budget_seconds"] == 14
    assert cfg["providers"]["custom"]["request_timeout_seconds"] == 12
    assert cfg["gateway"]["platforms"]["api_server"]["history_tool_output_max_chars"] == 1500

    comp = cfg["compression"]
    assert comp["enabled"] is True
    assert comp["threshold_tokens"] == 12000
    assert comp["target_ratio"] == 0.2
    assert comp["protect_last_n"] == 8
    assert comp["protect_first_n"] == 1
    assert comp["hygiene_hard_message_limit"] == 40
    assert comp["idle_compact_after_seconds"] == 900
    assert comp["micro_compact"] is True
    assert comp["proactive_prune_tokens"] == 6000
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: FAIL with `KeyError: 'api_max_retries'`.

- [ ] **Step 3: Update `hermes/config.yaml` (GREEN)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-108 --phase GREEN --json
```

In `hermes/config.yaml`:
- Set `providers.custom.request_timeout_seconds: 12`.
- Under `gateway.platforms.api_server`, add `history_tool_output_max_chars: 1500`.
- Under `agent`, add `api_max_retries: 0` and `run_budget_seconds: 14`.
- Add top-level `compression:` block with `enabled: true`, `threshold_tokens: 12000`, `target_ratio: 0.2`, `protect_last_n: 8`, `protect_first_n: 1`, `hygiene_hard_message_limit: 40`, `idle_compact_after_seconds: 900`, `micro_compact: true`, `proactive_prune_tokens: 6000`.

- [ ] **Step 4: Run test to verify it passes and set REFACTOR**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: PASS

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-108 --phase REFACTOR --json
```

- [ ] **Step 5: Commit**

```bash
git add hermes/config.yaml hermes/tests/test_lockdown_config.py
git commit -m "fix(hermes): bound session compression and align LLM timeout/retries in config.yaml"
```

---

### Task 3: RKB-LIVE-109 — `WF-02` Hermes Retry Alignment & `/reset_preferensi` Epoch Rotation Tests

**Files:**
- Modify: `workflows/wf02-intake.json:188-245`
- Test: `workflows/tests/intake.test.ts:3480-3540`

**Interfaces:**
- Consumes: `wf02-call-hermes` (`Call Hermes Coprocessor`), `wf02-route-deterministic` (`Route Deterministic Command`), `wf02-check-cb` (`Check Circuit Breaker State`).
- Produces: `wf02-call-hermes` with `retryOnFail: false`, `options.timeout: 20000`, `onError: "continueErrorOutput"`; regression tests proving `session_epoch:<chatId>` rotation on `/reset_preferensi` and `reset:profile`.

- [ ] **Step 1: Write failing test in `workflows/tests/intake.test.ts` (RED)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-109 --phase RED --json
```

Add `test("RKB-LIVE-109: WF-02 Call Hermes Coprocessor disables retryOnFail and /reset_preferensi rotates session_epoch", async () => { ... })` at the end of `workflows/tests/intake.test.ts`:
- Assert `wf02.nodes.length <= 25`.
- Assert `wf02-call-hermes` has `retryOnFail === false`, `onError === "continueErrorOutput"`, and `(parameters.options as { timeout?: number }).timeout === 20000`.
- Reset `session_epoch:${chatId}` in Redis, invoke `runRouteDeterministicNode` with `text: "/reset_preferensi"` (and a second chat with `callback_data: "reset:profile"`), and assert `session_epoch:${chatId}` in Redis increments to `"2"` and `out[0].json.session_epoch === 2` while `out[0].json.handled === false` and `out[0].json.deterministic_route === "hermes"`.
- Run `Check Circuit Breaker State` with that `chat_id` and assert `hermes_session_id === "rkb:tg:" + chatId + ":v2"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workflows/tests/intake.test.ts`
Expected: FAIL on `expect(callHermes?.retryOnFail).toBe(false)` (currently `true`).

- [ ] **Step 3: Update `wf02-call-hermes` in `workflows/wf02-intake.json` (GREEN)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-109 --phase GREEN --json
```

In `workflows/wf02-intake.json:197`, change `"retryOnFail": true` to `"retryOnFail": false` on `wf02-call-hermes` (keep `options.timeout: 20000`, `onError: "continueErrorOutput"`, and `25` total nodes).

- [ ] **Step 4: Run test & deep workflow validation to verify pass, then set REFACTOR**

Run: `bun test workflows/tests/intake.test.ts && mise run validate:workflows:deep && mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
Expected: PASS

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-109 --phase REFACTOR --json
```

- [ ] **Step 5: Commit**

```bash
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "fix(wf02): disable retryOnFail on Call Hermes Coprocessor and pin session_epoch rotation"
```

---

### Task 4: RKB-LIVE-110 — `WF-05` `Emit INVOICE_DELIVERED Event` Safe Upstream Context Resolution

**Files:**
- Modify: `workflows/wf05-delivery.json:483-494`
- Test: `workflows/tests/delivery.test.ts:3100-3124`

**Interfaces:**
- Consumes: `Record TG & Claim SMTP`, `Prepare Binary PDF Attachment`, `Init Context & Claim TG Lock`, `When Called for Delivery`, `Webhook Delivery`.
- Produces: `Emit INVOICE_DELIVERED Event` (`wf05-emit-delivered`) resolving `traceId`, `orderId`, `invoiceNumber`, and `telegramMessageId` without relying solely on `.isExecuted` and never emitting literal `"undefined"` or `NaN`.

- [ ] **Step 1: Write failing test in `workflows/tests/delivery.test.ts` (RED)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-110 --phase RED --json
```

Add `test("RKB-LIVE-110: Emit INVOICE_DELIVERED Event resolves upstream context even when Record TG & Claim SMTP isExecuted is falsy", async () => { ... })` in `workflows/tests/delivery.test.ts`:
- Extract `wf05-emit-delivered` `jsCode` and execute it with `$input.first().json = { id: "re_123" }`, where `$('Record TG & Claim SMTP')` has `isExecuted: false` (and `.first()` throws `ExpressionError`), while `$('Prepare Binary PDF Attachment').first().json` (or `$('Init Context & Claim TG Lock').first().json`) has `{ traceId: "tr-110", orderId: "ORD-110", invoiceNumber: "INV-110", telegramMessageId: 42 }`.
- Assert `out[0].json.traceId === "tr-110"`, `out[0].json.orderId === "ORD-110"`, `out[0].json.invoiceNumber === "INV-110"`, `out[0].json.telegramMessageId === 42`, and `JSON.stringify(out[0].json)` does not contain `"undefined"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workflows/tests/delivery.test.ts`
Expected: FAIL with `out[0].json.traceId === "undefined"`.

- [ ] **Step 3: Update `wf05-emit-delivered` `jsCode` in `workflows/wf05-delivery.json` (GREEN)**

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-110 --phase GREEN --json
```

In `workflows/wf05-delivery.json:492`, replace `wf05-emit-delivered` `jsCode` to collect candidate context objects via ordered `try/catch` lookups (`incoming`, `Record TG & Claim SMTP`, `Prepare Binary PDF Attachment`, `Init Context & Claim TG Lock`, `When Called for Delivery`, `Webhook Delivery` body), picking the first non-empty string for `traceId` (`trace_id`), `orderId` (`order_id`), `invoiceNumber` (`invoice_number`), and first finite integer for `telegramMessageId` (`telegram_message_id`, defaulting to `0` if absent rather than `NaN`), and never passing `undefined` into `String(...)`.

- [ ] **Step 4: Run test & deep workflow validation to verify pass, then set REFACTOR**

Run: `bun test workflows/tests/delivery.test.ts && mise run validate:workflows:deep && mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
Expected: PASS

Set lease phase:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-110 --phase REFACTOR --json
```

- [ ] **Step 5: Commit**

```bash
git add workflows/wf05-delivery.json workflows/tests/delivery.test.ts
git commit -m "fix(wf05): resolve upstream telemetry context safely in Emit INVOICE_DELIVERED Event"
```

---

## Live Pre-Prod Rollout & L4 Verification (Post-Wave 2)

1. Rebuild and force-recreate `rkb-hermes-preprod` so Docker drops any anonymous `/opt/data` volume over `HERMES_HOME`:
   ```bash
   docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build --force-recreate hermes
   ```
2. Re-import `workflows/wf02-intake.json` and `workflows/wf05-delivery.json` into `rkb-n8n-preprod`.
3. Run L4 E2E verification (`PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts`).
