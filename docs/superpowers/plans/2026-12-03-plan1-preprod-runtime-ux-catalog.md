# Plan 1: Preprod Runtime, Bot UX & Catalog Auto-Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden pre-production runtime readiness (`RKB-201`), Telegram bot UX with deterministic `/start`, `/status`, and checkout-trigger routing in `WF-02` (`RKB-202`), and 4-minute catalog cache auto-refresh in `WF-03` (`RKB-203`).

**Architecture:** `Hermes` (`hermes/src/api/app.py`) exposes lightweight `/health` and `/ready` probes while `docker-compose.preprod.yml` persists `rkb_preprod_egress` on `hermes` across container recreations. `WF-02` (`workflows/wf02-intake.json`) intercepts `/start`, `/status`, and `order:`/`/order` triggers deterministically before the Hermes circuit breaker while staying within the 25-node cap, and `WF-03` (`workflows/wf03-refresh-catalog.json`) adds a `*/4 * * * *` `Schedule Trigger` with webhook-only response guards to keep `cache:katalog_kopi` (`EX 300`) continuously warm.

**Tech Stack:** Python 3.12+, FastAPI, Pydantic v2, `redis-py`, `pytest`, Docker Compose, n8n workflow JSON (`<= 25` nodes), Node `net` RESP client, Bun `bun:test`.

**Spec:**
- `.scratch/conversational-intake/dossiers/TECH-012-preprod-intake-egress.md` (`RKB-201`, `RKB-202`)
- `.scratch/catalog-discovery/dossiers/TECH-013-preprod-catalog-auto-refresh.md` (`RKB-203`)

## Global Constraints

- `[One-Way Door]` & `ExecutionLease` Gate: `docker-compose.preprod.yml`, `hermes/**`, and `workflows/**` are guarded by `.agents/scripts/sdd/cli.ts guard pre-tool`; Stage 4 `lead-orchestrator` MUST grant an `ExecutionLease` with matching `scope_paths` and advance `tdd_phase` (`RED -> GREEN -> REFACTOR`) via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase` before any edit.
- `WF-02` and `WF-03` MUST each remain `<= 25` nodes and `active: false` in git (`mise run lint:workflows && mise run validate:workflows:deep`).
- `hermes/src/api/app.py` `/ready` MUST return booleans only (`redis`, `session_db`, `catalog_cache`) and never expose `ROUTER_API_KEY` or `REDIS_URL`.
- `docker-compose.preprod.yml` `hermes` service MUST attach both `rkb_internal` and `rkb_preprod_egress` with zero published host `ports:`.
- `WF-03` MUST acquire `lock:refresh:katalog_kopi` (`NX EX 30` / `lockPx`) before reading Google Sheets (read-only), write `cache:katalog_kopi` with `EX 300`, and skip all `Respond to Webhook` nodes when `trigger_source === "schedule"`.
- Zero `happy-dom`, `vitest`, `drizzle`, or `d1` packages or configurations may enter `rkb-chatbot`.

## Review Focus

1. **`GET /ready` when `REDIS_URL` is unset or `cache:katalog_kopi` is missing:** Must return HTTP `503` with `{"status": "degraded", "checks": {"redis": false, "session_db": true, "catalog_cache": false}}` rather than raising `AttributeError` or returning `200` (pinned in Task 1).
2. **`WF-02` `/status` when `session:{chat_id}` has no active `order_id` or Redis is unreachable:** Must reply deterministically with a "no active order + `/menu` hint" message instead of crashing or falling through to Hermes (pinned in Task 3).
3. **`WF-02` `/order` or `order:` callback checkout trigger:** Must route deterministically without calling Hermes or exceeding the 25-node cap, preserving the `TECH-014` (`WF-07`) handoff seam (pinned in Task 3).
4. **`WF-03` `Schedule Trigger` execution hitting `Respond to Webhook`:** Must bypass all 4 reachable `Respond to Webhook` nodes (`200`, `409`, `422`, `503`) when `trigger_source === "schedule"` so n8n never throws a missing-webhook-response error (pinned in Task 4).
5. **`docker-compose.preprod.yml` `hermes` recreate & port exposure:** Must declare both `rkb_internal` and `rkb_preprod_egress` and zero `ports:` entries so `docker compose up -d --force-recreate` preserves `9router` egress without exposing `8642` (pinned in Task 2).

---

### Task 1 (`RKB-201` Part 1): Hermes `GET /health` and `GET /ready` Endpoints

**Files:**
- Modify: `hermes/src/api/app.py:154-176` (add `/health` and `/ready` routes inside `create_app`)
- Test: `hermes/tests/test_api_health.py` (create)

**Interfaces:**
- Consumes: `app_instance.state.session_db` (`SessionDB`), `app_instance.state.redis_client` (`redis.Redis | None`), `load_active_catalog` (`hermes/src/catalog.py`)
- Produces:
  - `GET /health` -> `JSONResponse(200, {"status": "ok"})`
  - `GET /ready` -> `JSONResponse(200 | 503, {"status": "ok" | "degraded", "checks": {"redis": bool, "session_db": bool, "catalog_cache": bool}})`

- [ ] **Step 1: Write the failing test (`RED`)**

Create `hermes/tests/test_api_health.py`:

```python
"""Tests for Hermes /health and /ready liveness/readiness probes (RKB-201)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
import pytest

from api.app import create_app


class _FakeRedisReady:
    def __init__(self, *, ping_ok: bool = True, has_catalog: bool = True) -> None:
        self._ping_ok = ping_ok
        self._has_catalog = has_catalog

    def ping(self) -> bool:
        if not self._ping_ok:
            raise ConnectionError("redis unreachable")
        return True

    def get(self, key: str) -> str | None:
        if key == "cache:katalog_kopi" and self._has_catalog:
            return "[]"
        return None


@pytest.mark.anyio
async def test_health_returns_200_ok(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    app = create_app(db_path=tmp_path / "state.db")
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.get("/health")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok"}


@pytest.mark.anyio
async def test_ready_returns_200_when_redis_session_db_and_catalog_ok(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    app = create_app(
        db_path=tmp_path / "state.db",
        redis_client=_FakeRedisReady(ping_ok=True, has_catalog=True),
    )
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            resp = await client.get("/ready")
    assert resp.status_code == 200
    assert resp.json() == {
        "status": "ok",
        "checks": {"redis": True, "session_db": True, "catalog_cache": True},
    }


@pytest.mark.anyio
async def test_ready_returns_503_degraded_when_redis_missing_or_catalog_cold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    app_no_redis = create_app(db_path=tmp_path / "state_no_redis.db")
    async with app_no_redis.router.lifespan_context(app_no_redis):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_no_redis),
            base_url="http://test",
        ) as client:
            resp_no_redis = await client.get("/ready")
    assert resp_no_redis.status_code == 503
    assert resp_no_redis.json() == {
        "status": "degraded",
        "checks": {"redis": False, "session_db": True, "catalog_cache": False},
    }

    app_cold = create_app(
        db_path=tmp_path / "state_cold.db",
        redis_client=_FakeRedisReady(ping_ok=True, has_catalog=False),
    )
    async with app_cold.router.lifespan_context(app_cold):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app_cold),
            base_url="http://test",
        ) as client:
            resp_cold = await client.get("/ready")
    assert resp_cold.status_code == 503
    assert resp_cold.json() == {
        "status": "degraded",
        "checks": {"redis": True, "session_db": True, "catalog_cache": False},
    }
```

- [ ] **Step 2: Run test to verify it fails**

Run:
`PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_api_health.py`
Expected: FAIL with `404 != 200` on `GET /health` and `GET /ready`.

- [ ] **Step 3: Implement `GET /health` and `GET /ready` in `hermes/src/api/app.py` (`GREEN` / `REFACTOR`)**

1. Add `@app_instance.get("/health")` returning `JSONResponse(status_code=200, content={"status": "ok"})`.
2. Add `@app_instance.get("/ready")`:
   - Check `session_db`: `getattr(app_instance.state, "session_db", None) is not None` (and verify connection via `session_db._conn.execute("SELECT 1")` or `session_db.search("__health__", "ping", limit=1)` in `asyncio.to_thread`, catching exceptions -> `False`).
   - Check `redis`: if `resolved_redis_client is not None`, call `await asyncio.to_thread(resolved_redis_client.ping)` in `try/except` -> `True` else `False`.
   - Check `catalog_cache`: if `redis_ok`, call `await asyncio.to_thread(resolved_redis_client.get, "cache:katalog_kopi")` -> `bool(raw)` else `False`.
   - Return `200` with `{"status": "ok", "checks": ...}` when `all(checks.values())`, else `503` with `{"status": "degraded", "checks": ...}`. Never include URLs, tokens, or exception strings in the response body.

- [ ] **Step 4: Run tests to verify they pass**

Run:
`PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_api_health.py`
Expected: PASS (`3 passed`).

- [ ] **Step 5: Commit**

```bash
git add hermes/src/api/app.py hermes/tests/test_api_health.py
git commit -m "feat(hermes): add /health and /ready probes (RKB-201)"
```

---

### Task 2 (`RKB-201` Part 2): Persist `rkb_preprod_egress` and Healthcheck on `hermes` in `docker-compose.preprod.yml`

**Files:**
- Modify: `docker-compose.preprod.yml:59-64` (`hermes.networks` and `hermes.healthcheck`)
- Test: `hermes/tests/test_api_health.py` (append compose topology assertion)

**Interfaces:**
- Consumes: `GET /health` from Task 1 (`http://127.0.0.1:8642/health`)
- Produces: Declarative `rkb_internal` + `rkb_preprod_egress` network attachment on `rkb-hermes-preprod` with zero published `ports:`.

- [ ] **Step 1: Write the failing test (`RED`)**

Append to `hermes/tests/test_api_health.py`:

```python
def test_preprod_compose_attaches_egress_and_omits_host_ports() -> None:
    compose_path = Path(__file__).resolve().parents[2] / "docker-compose.preprod.yml"
    content = compose_path.read_text(encoding="utf-8")
    hermes_block = content.split("  hermes:\n", 1)[1].split("  n8n:\n", 1)[0]
    assert "rkb_internal" in hermes_block
    assert "rkb_preprod_egress" in hermes_block
    assert "ports:" not in hermes_block
    assert "healthcheck:" in hermes_block
```

- [ ] **Step 2: Run test to verify it fails**

Run:
`PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_api_health.py -k compose`
Expected: FAIL (`AssertionError: assert 'rkb_preprod_egress' in hermes_block`).

- [ ] **Step 3: Update `docker-compose.preprod.yml` (`GREEN` / `REFACTOR`)**

In `docker-compose.preprod.yml` under `services.hermes`:
1. Add `- rkb_preprod_egress` to `networks:` alongside `- rkb_internal`.
2. Add `healthcheck:` probing `http://127.0.0.1:8642/health` (using Python `urllib.request.urlopen` or `curl` available in the image) with `interval: 10s`, `timeout: 3s`, `retries: 5`, `start_period: 5s`.
3. Do NOT add `ports:`.

- [ ] **Step 4: Run tests and container lint**

Run:
`PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_api_health.py && mise run lint:containers`
Expected: PASS (`4 passed`) and `lint:containers` exits 0.

- [ ] **Step 5: Commit**

```bash
git add docker-compose.preprod.yml hermes/tests/test_api_health.py
git commit -m "fix(infra): persist rkb_preprod_egress and healthcheck on hermes (RKB-201)"
```

---

### Task 3 (`RKB-202`): Telegram `setMyCommands` Contract and Deterministic `/start`, `/status`, Checkout Trigger in `WF-02`

**Files:**
- Modify: `workflows/wf02-intake.json` (add `Route Deterministic Command` Code node + `Is Deterministic Reply?` If node; total `23 <= 25` nodes)
- Test: `workflows/tests/intake.test.ts` (append `RKB-202` describe block)

**Interfaces:**
- Consumes: `When Called by WF-01` / `Answer Callback Query` payload (`chat_id`, `text`, `callback_data`), Redis `session:{chat_id}` (`HGET order_id`) and `order:{order_id}:status` (`GET`), `wf02-send-tg` (`$json.reply_markup` support)
- Produces:
  - Deterministic `/start` HTML welcome + `InlineKeyboardMarkup` (`reply_markup` with `/menu` & `/order` callbacks)
  - Deterministic `/status` read-only Redis lookup reply (active status or no-active-order `/menu` hint)
  - Deterministic `order:` / `/order` checkout-trigger handoff payload (`deterministic_route: "checkout_delegate"`, ready for `TECH-014` `WF-07`)
  - Telegram `setMyCommands` + `setMyDescription` JSON contract

- [ ] **Step 1: Write the failing tests (`RED`)**

Append to `workflows/tests/intake.test.ts` (reusing `loadWf02`, `runCodeNode`, and `redisCommand` helpers already in that file):

1. Test `WF-02` preserves `active: false` and `nodes.length <= 25` (23 nodes), and `Route Deterministic Command` + `Is Deterministic Reply?` sit between `Is Admin Settle Cmd?` (branch `false`) and `Check Circuit Breaker State` / `Has Valid Chat ID?`.
2. Test `Route Deterministic Command` on `/start` returns `handled: true`, `deterministic_route: "start"`, non-empty HTML `text` mentioning Argopuro, and `reply_markup.inline_keyboard` containing `menu` and `order:` buttons.
3. Test `Route Deterministic Command` on `/status` against ephemeral Redis (`16379`) returns:
   - Active order status when `HSET session:{chat_id} order_id ORD-100` and `SET order:ORD-100:status PENDING_PAYMENT` exist.
   - Deterministic no-active-order message with `/menu` hint when no `session:{chat_id}` exists.
4. Test `Route Deterministic Command` on `/order RKB-ARG-CIKAS 1` or `callback_data: "order:RKB-ARG-CIKAS"` returns `handled: true`, `deterministic_route: "checkout_delegate"` without calling Hermes.
5. Test `Route Deterministic Command` on `/menu`, `/batal`, and free-form text returns `handled: false` so it falls through to `Check Circuit Breaker State` -> Hermes.
6. Test canonical `setMyCommands` 6-command list (`start`, `menu`, `order`, `status`, `batal`, `settle`) matches `TECH-012`.

- [ ] **Step 2: Run test to verify it fails**

Run:
`(cd workflows && bun test tests/intake.test.ts)`
Expected: FAIL because `wf02-route-deterministic` node does not exist in `workflows/wf02-intake.json`.

- [ ] **Step 3: Implement deterministic routing in `workflows/wf02-intake.json` (`GREEN` / `REFACTOR`)**

1. Add node `wf02-route-deterministic` (`Route Deterministic Command`, `n8n-nodes-base.code`):
   - Inspect normalized `text = String($json.text ?? '').trim()` and `callbackData = String($json.callback_data ?? '').trim()`.
   - If `/^\/start(?:@\w+)?(?:\s|$)/i.test(text)`: return `{ ...$json, handled: true, deterministic_route: "start", text: "<welcome HTML>", reply_markup: { inline_keyboard: [...] } }`.
   - If `/^\/status(?:@\w+)?(?:\s|$)/i.test(text)`: query Redis (`$env.REDIS_HOST || 'rkb-redis'`, `$env.REDIS_PORT || 6379`) `HGET session:{chat_id} order_id` and `GET order:{order_id}:status` (read-only); format status HTML or no-active-order `/menu` hint; return `{ ...$json, handled: true, deterministic_route: "status", text: "<status HTML>" }`.
   - If `/^\/order(?:@\w+)?(?:\s|$)/i.test(text) || callbackData.startsWith("order:")`: return `{ ...$json, handled: true, deterministic_route: "checkout_delegate", text: "<checkout handoff prompt>" }`.
   - Otherwise: return `{ ...$json, handled: false, deterministic_route: "hermes" }`.
2. Add node `wf02-is-deterministic` (`Is Deterministic Reply?`, `n8n-nodes-base.if`): checks `$json.handled === true`.
   - Branch `0` (`true`) -> `Has Valid Chat ID?` (`wf02-if-valid-chat`)
   - Branch `1` (`false`) -> `Check Circuit Breaker State` (`wf02-cb-check`)
3. Rewire `Is Admin Settle Cmd?` branch `1` (`false`) from `Check Circuit Breaker State` to `Route Deterministic Command` -> `Is Deterministic Reply?`.
4. Verify node count is `23` (`<= 25`).

- [ ] **Step 4: Run workflow tests and deep validation**

Run:
`(cd workflows && bun test tests/intake.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS; `WF-02` node count `23 <= 25`, `active: false`.

- [ ] **Step 5: Apply `setMyCommands` and `setMyDescription` on `@stagingrkbchatbot` (Deploy Verification)**

Run (against preprod/staging Telegram Bot API using `.env.preprod`):
```bash
curl -fsS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setMyCommands" \
  -H "Content-Type: application/json" \
  -d '{"commands":[{"command":"start","description":"Mulai & lihat menu kopi Argopuro"},{"command":"menu","description":"Lihat katalog & stok kopi aktif"},{"command":"order","description":"Pesan kopi (contoh: /order RKB-ARG-CIKAS 1)"},{"command":"status","description":"Cek status pesanan aktif"},{"command":"batal","description":"Batalkan atau reset sesi percakapan"},{"command":"settle","description":"Konfirmasi pembayaran pesanan (Admin)"}]}'
```
Expected: `{"ok":true,"result":true}`.

- [ ] **Step 6: Commit**

```bash
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "feat(wf02): add deterministic /start, /status, and checkout trigger (RKB-202)"
```

---

### Task 4 (`RKB-203`): Add 4-Minute `Schedule Trigger` and Webhook Response Guards to `WF-03`

**Files:**
- Modify: `workflows/wf03-refresh-catalog.json` (add `Schedule Trigger (4 min)` + 4 `Is Webhook Trigger?` If guards; total `22 <= 25` nodes)
- Test: `workflows/tests/catalog.test.ts` (append `RKB-203` describe block)

**Interfaces:**
- Consumes: `Webhook Refresh Catalog` (`wf03-webhook`), `Schedule Trigger (4 min)` (`*/4 * * * *`), `Prepare Lock Token` (`wf03-prepare-lock`)
- Produces: `trigger_source: "webhook" | "schedule"` propagated across `WF-03` so `Respond 200 OK`, `Respond 409 Locked`, `Respond 422 Schema Invalid`, and `Respond 503 Unavailable` execute only when `trigger_source === "webhook"`.

- [ ] **Step 1: Write the failing tests (`RED`)**

Append to `workflows/tests/catalog.test.ts`:

1. Test `WF-03` preserves `active: false`, `nodes.length <= 25` (`22` nodes), and includes `n8n-nodes-base.scheduleTrigger` with cron expression `*/4 * * * *` connected to `Prepare Lock Token`.
2. Test `Prepare Lock Token` sets `trigger_source: "webhook"` when webhook `headers` are present and `trigger_source: "schedule"` when invoked by `Schedule Trigger` (empty/no `headers`).
3. Test all 4 reachable `Respond to Webhook` nodes (`Respond 200 OK`, `Respond 409 Locked`, `Respond 422 Schema Invalid`, `Respond 503 Unavailable`) are preceded by an `Is Webhook Trigger?` `if` node checking `trigger_source === "webhook"`, so `schedule` runs never hit `Respond to Webhook`.

- [ ] **Step 2: Run test to verify it fails**

Run:
`(cd workflows && bun test tests/catalog.test.ts)`
Expected: FAIL because `Schedule Trigger` and `trigger_source` guards are not yet in `workflows/wf03-refresh-catalog.json`.

- [ ] **Step 3: Implement `Schedule Trigger` and webhook guards in `workflows/wf03-refresh-catalog.json` (`GREEN` / `REFACTOR`)**

1. Add `wf03-schedule-trigger` (`Schedule Trigger (4 min)`, `n8n-nodes-base.scheduleTrigger`, `typeVersion: 1.2`) with `rule.interval: [{ field: "cronExpression", expression: "*/4 * * * *" }]`, connected to `Prepare Lock Token`.
2. Update `Prepare Lock Token` (`wf03-prepare-lock`) to emit `trigger_source: input.headers ? 'webhook' : 'schedule'` alongside `lockKey`, `lockToken`, `cacheKey`, `ttlSeconds: 300`, `lockPx: 5000`.
3. Add 4 `n8n-nodes-base.if` guard nodes (`Is Webhook? (200)`, `Is Webhook? (409)`, `Is Webhook? (422)`, `Is Webhook? (503)`) checking `($('Prepare Lock Token').first()?.json?.trigger_source ?? $json.trigger_source) === 'webhook'` before `Respond 200 OK`, `Respond 409 Locked`, `Respond 422 Schema Invalid`, and `Respond 503 Unavailable` respectively (`true` -> Respond node, `false` -> no-op).
4. Verify node count is `22` (`<= 25`).

- [ ] **Step 4: Run workflow tests and deep validation**

Run:
`(cd workflows && bun test tests/catalog.test.ts) && mise run lint:workflows && mise run validate:workflows:deep`
Expected: PASS; `WF-03` node count `22 <= 25`, `active: false`.

- [ ] **Step 5: Commit**

```bash
git add workflows/wf03-refresh-catalog.json workflows/tests/catalog.test.ts
git commit -m "feat(wf03): add 4-minute schedule trigger with webhook response guards (RKB-203)"
```

---

## Final Plan Verification Gate

After all 4 tasks are complete, run the layered verification gates:
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0`
- `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_api_health.py`
- `(cd workflows && bun test tests/intake.test.ts tests/catalog.test.ts)`
- `mise run lint:workflows && mise run validate:workflows:deep && mise run lint:containers`
