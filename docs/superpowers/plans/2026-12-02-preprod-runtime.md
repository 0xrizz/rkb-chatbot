# Pre-Production Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the pre-production container topology, Hermes environment wiring, secret hygiene, and `k6` SLA smoke benchmark across Wave 1 (`RKB-14`, `RKB-15`) and Wave 2 (`RKB-16`).

**Architecture:** Wave 1 executes in parallel across disjoint `scope_paths`: `RKB-14` wires `REDIS_URL`, `ROUTER_API_KEY`, and `ROUTER_MODEL` in `hermes/src/api/app.py`, generates `hermes/uv.lock`, and authors `hermes/Dockerfile`; `RKB-15` authors `docker-compose.preprod.yml` on isolated `rkb_internal` (`172.28.10.0/24`), hardens `.gitignore`, and aligns `.env.example` and `.env.preprod.example`. Wave 2 (`RKB-16`, `blocked_by: [RKB-14, RKB-15]`) adds `scripts/k6/preprod-sla.js` and a scoped `.mise.toml` benchmark task enforcing Pola A `p(99) < 50 ms` and PDF `p(95) < 200 ms` thresholds.

**Tech Stack:** Python `3.12`, FastAPI, Pydantic v2, `uv` (`0.6.2`), `pytest`, Docker Compose, Redis `7.2-alpine`, n8n, `cloudflared`, `k6` (`0.57.0`), `mise`, `compose-lint`, `checkov`, `trivy`.

**Spec:**
- `.scratch/preprod-runtime/dossiers/TECH-012-preprod-container-topology.md`
- `.scratch/preprod-runtime/dossiers/TECH-013-preprod-sla-and-e2e-gate.md`

## Global Constraints

- `[One-Way Door]` approved by user for `hermes/**` (`RKB-14`) and `docker-compose*.yml` (`RKB-15`); verify `approved_one_way_doors` on the active `ExecutionLease` before editing.
- Keep `hermes/pyproject.toml` free of agent tooling and maintain `requires-python = ">=3.12"`.
- Keep `hermes` and `redis` (`rkb-redis`) attached exclusively to `rkb_internal` (`172.28.10.0/24`, `internal: true`) with zero published host ports.
- Mount Staging Google Service Account JSON read-only (`/run/secrets/google-sa.json:ro`) on `n8n` and set `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` and `N8N_PROXY_HOPS=1`.
- Standardize `ROUTER_MODEL=gemini 4 hydrogen low` across `hermes/src/api/app.py`, `.env.example`, and `.env.preprod.example`.
- Do NOT modify `docker-compose.dev.yml`, `workflows/*.json`, `workers/**`, or `tests/e2e/rkb-local-flow.test.ts` (keep existing L4 tests green).
- Never use aggregate `mise run lint` or `mise run test`; run granular tasks and `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2|L3|L4>`.

## Review Focus

- Module-level `app = create_app()` in `hermes/src/api/app.py` running in unit tests when `REDIS_URL` is unset vs. set in shell: pin with `monkeypatch.delenv("REDIS_URL", raising=False)` and explicit `REDIS_URL` tests in `hermes/tests/test_app_env.py` (Task 1).
- Empty or whitespace-only `ROUTER_API_KEY` emitting a malformed `Authorization: Bearer ` header: pin with empty-key and valid-key assertions in `hermes/tests/test_app_env.py` (Task 1).
- `docker-compose.preprod.yml` exposing `hermes` or `redis` host ports or mounting Google SA JSON read-write: pin with `docker compose -f docker-compose.preprod.yml config` and `compose-lint check docker-compose.preprod.yml` (Task 2).
- `.gitignore` blocking `.env.example` / `.env.preprod.example` or failing to ignore `secrets/google-sa-staging.json`: pin with `git check-ignore` assertions in Task 2.
- `scripts/k6/preprod-sla.js` trailing-slash URL joins or static `update_id` reuse causing Redis idempotency cache hits: pin with URL normalization and `1000000000 + __VU * 100000 + __ITER` checks in Task 3.

---

## Wave 1: Parallel Execution (`RKB-14`, `RKB-15`)

`RKB-14` and `RKB-15` have disjoint `scope_paths` and `blocked_by: []`, so both run concurrently.

### Task 1 (`RKB-14`): Hermes Env Wiring, `uv.lock`, and Production Dockerfile

**Files:**
- Create: `hermes/tests/test_app_env.py`
- Modify: `hermes/src/api/app.py:23-24,96-125,161-166,220-234`
- Create: `hermes/uv.lock`
- Create: `hermes/Dockerfile`

**Interfaces:**
- Consumes: `TECH-012` (`Q-01`, `Q-03`, §3.2–3.3), `hermes/pyproject.toml` (`redis`, `httpx`, `fastapi`, `uvicorn`).
- Produces: `create_app(db_path=None, router_base_url=None, http_transport=None, request_timeout_seconds=4.0, redis_client=None, router_api_key=None, router_model=None) -> FastAPI` in `hermes/src/api/app.py`; frozen `hermes/uv.lock`; `hermes/Dockerfile` entrypoint `uvicorn api.app:app --host 0.0.0.0 --port 8642`.

- [ ] **Step 1 (RED): Lock TDD phase and write failing tests in `hermes/tests/test_app_env.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-14 --phase RED --json
```

Create `hermes/tests/test_app_env.py` covering all `RKB-14` Gherkin scenarios and Review Focus edge cases:

```python
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
import redis as redis_pkg
from fastapi.testclient import TestClient

from api.app import DEFAULT_ROUTER_MODEL, create_app


def test_default_router_model_matches_tech_012() -> None:
    assert DEFAULT_ROUTER_MODEL == "gemini 4 hydrogen low"


def test_create_app_graceful_fallback_when_redis_url_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REDIS_URL", raising=False)
    app = create_app(db_path=tmp_path / "state.db")
    with TestClient(app) as client:
        assert client.app.state.redis_client is None


def test_create_app_connects_redis_from_env_and_pings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ping_calls: list[str] = []

    class FakeRedis:
        def ping(self) -> bool:
            ping_calls.append("ping")
            return True

    def fake_from_url(url: str, **_kwargs: Any) -> FakeRedis:
        assert url == "redis://rkb-redis:6379"
        return FakeRedis()

    monkeypatch.setenv("REDIS_URL", "redis://rkb-redis:6379")
    monkeypatch.setattr(redis_pkg.Redis, "from_url", staticmethod(fake_from_url))

    app = create_app(db_path=tmp_path / "state.db")
    assert ping_calls == ["ping"]
    with TestClient(app) as client:
        assert client.app.state.redis_client is not None


def test_create_app_fails_fast_when_redis_url_unreachable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class FailingRedis:
        def ping(self) -> bool:
            raise redis_pkg.ConnectionError("connection refused")

    monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:59999")
    monkeypatch.setattr(
        redis_pkg.Redis, "from_url", staticmethod(lambda *_a, **_kw: FailingRedis())
    )

    with pytest.raises(redis_pkg.ConnectionError):
        create_app(db_path=tmp_path / "state.db")


def test_outbound_llm_forwards_router_api_key_and_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["auth"] = request.headers.get("authorization")
        captured["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={"choices": [{"message": {"role": "assistant", "content": "ok"}}]},
        )

    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("ROUTER_API_KEY", "sk-preprod-test")
    monkeypatch.setenv("ROUTER_MODEL", "gemini 4 hydrogen low")

    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
    )
    with TestClient(app) as client:
        resp = client.post(
            "/v1/chat/completions",
            json={"messages": [{"role": "user", "content": "halo"}]},
        )
    assert resp.status_code == 200
    assert captured["auth"] == "Bearer sk-preprod-test"
    assert captured["body"]["model"] == "gemini 4 hydrogen low"


def test_outbound_llm_omits_auth_header_when_router_api_key_blank(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["has_auth"] = "authorization" in request.headers
        return httpx.Response(
            200,
            json={"choices": [{"message": {"role": "assistant", "content": "ok"}}]},
        )

    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("ROUTER_API_KEY", "   ")

    app = create_app(
        db_path=tmp_path / "state.db",
        http_transport=httpx.MockTransport(handler),
    )
    with TestClient(app) as client:
        resp = client.post(
            "/v1/chat/completions",
            json={"messages": [{"role": "user", "content": "halo"}]},
        )
    assert resp.status_code == 200
    assert captured["has_auth"] is False
```

- [ ] **Step 2 (RED): Run `pytest` on `hermes/tests/test_app_env.py` to verify failure**

Run:
```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_app_env.py
```
Expected: FAIL (`AssertionError: assert 'gemini hydrogen low' == 'gemini 4 hydrogen low'` and missing `REDIS_URL` / `ROUTER_API_KEY` wiring).

- [ ] **Step 3 (GREEN): Transition to `GREEN`, wire `hermes/src/api/app.py`, generate `hermes/uv.lock`, and author `hermes/Dockerfile`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-14 --phase GREEN --json
```

1. Update `hermes/src/api/app.py`:
   - Import `redis`.
   - Set `DEFAULT_ROUTER_MODEL = "gemini 4 hydrogen low"`.
   - Extend `create_app(...)` parameters with `router_api_key: str | None = None, router_model: str | None = None`.
   - Resolve:
     - `resolved_router_model = (router_model or os.environ.get("ROUTER_MODEL") or DEFAULT_ROUTER_MODEL).strip()`
     - `raw_api_key = router_api_key if router_api_key is not None else os.environ.get("ROUTER_API_KEY", "")`
     - `resolved_api_key = raw_api_key.strip() or None`
     - `resolved_redis_client = redis_client`
     - When `resolved_redis_client is None`: read `redis_url = os.environ.get("REDIS_URL", "").strip()`; if `redis_url`, initialize `resolved_redis_client = redis.Redis.from_url(redis_url, decode_responses=True)` and call `resolved_redis_client.ping()` immediately so unreachable endpoints fail fast.
   - Store `app_instance.state.redis_client = resolved_redis_client` in `lifespan` and use `resolved_redis_client` in `chat_completions()`.
   - Set `upstream_payload["model"] = payload.model or resolved_router_model`.
   - If `resolved_api_key`: set `outbound_headers["Authorization"] = f"Bearer {resolved_api_key}"`.
2. Generate frozen lockfile without modifying `hermes/pyproject.toml`:
   ```bash
   uv lock --project hermes
   ```
3. Create `hermes/Dockerfile`:
   - Base: `FROM python:3.12-slim`
   - Install `uv==0.6.2` (`COPY --from=ghcr.io/astral-sh/uv:0.6.2 /uv /uvx /bin/`)
   - `WORKDIR /app`
   - Copy `pyproject.toml` and `uv.lock`; run `uv sync --frozen --no-dev --no-install-project`
   - Copy `src/` to `/app/src` and create `/app/data` owned by non-root user
   - `ENV PYTHONPATH=/app/src PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PATH="/app/.venv/bin:$PATH"`
   - `EXPOSE 8642`
   - `CMD ["uvicorn", "api.app:app", "--host", "0.0.0.0", "--port", "8642"]`

- [ ] **Step 4 (REFACTOR): Verify `hermes` tests, Dockerfile lint, and SDD/TDD gates**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-14 --phase REFACTOR --json
mise run test:python
hadolint hermes/Dockerfile
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature preprod-runtime --json
```
Expected: All `pytest` suites pass (`>= 85%` coverage, zero warnings/errors), `hadolint` passes, `tdd audit` and `sdd validate` exit `0`.

- [ ] **Step 5: Commit `RKB-14`**

```bash
git add hermes/Dockerfile hermes/uv.lock hermes/src/api/app.py hermes/tests/test_app_env.py
git commit -m "feat(hermes): wire preprod env vars, uv.lock, and production Dockerfile"
```

---

### Task 2 (`RKB-15`): Pre-Production Compose Stack and Secret Hygiene

**Files:**
- Create: `docker-compose.preprod.yml`
- Modify: `.gitignore:20-24`
- Modify: `.env.example:16-53`
- Modify: `.env.preprod.example:12-48`

**Interfaces:**
- Consumes: `TECH-012` (`Q-02`, `Q-03`, `Q-04`, §3.1–3.2), `hermes/Dockerfile` (runtime target).
- Produces: `docker-compose.preprod.yml` (`n8n`, `hermes`, `redis` with alias `rkb-redis`, `cloudflared`), `.gitignore` secret patterns, aligned `.env.example` and `.env.preprod.example`.

- [ ] **Step 1 (RED): Lock TDD phase and verify baseline container/gitignore failures**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-15 --phase RED --json
docker compose -f docker-compose.preprod.yml config
git check-ignore -q secrets/google-sa-staging.json
```
Expected: FAIL (`docker-compose.preprod.yml` not found; `git check-ignore` exits `1`).

- [ ] **Step 2 (GREEN): Transition to `GREEN` and author `docker-compose.preprod.yml`, `.gitignore`, `.env.example`, and `.env.preprod.example`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-15 --phase GREEN --json
```

1. Create `docker-compose.preprod.yml`:
   - `redis`: `image: redis:7.2-alpine`, `container_name: rkb-redis-preprod`, `command: redis-server --save "" --appendonly yes --maxmemory 128mb --maxmemory-policy noeviction`, `volumes: [rkb_preprod_redis_data:/data]`, `networks: rkb_internal: aliases: [rkb-redis]`, **no `ports`**, `healthcheck: ["CMD", "redis-cli", "ping"]`.
   - `hermes`: `build: { context: ./hermes, dockerfile: Dockerfile }`, `container_name: rkb-hermes-preprod`, `extra_hosts: ["host.docker.internal:host-gateway"]`, `environment` (`TZ=Asia/Jakarta`, `REDIS_URL=redis://rkb-redis:6379`, `ROUTER_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}`, `ROUTER_API_KEY=${ROUTER_API_KEY}`, `ROUTER_MODEL=${ROUTER_MODEL:-gemini 4 hydrogen low}`, `HERMES_DB_PATH=/app/data/state.db`), `volumes: [rkb_preprod_hermes_data:/app/data]`, `networks: [rkb_internal]`, **no `ports`**, `depends_on: { redis: { condition: service_healthy } }`.
   - `n8n`: `image: n8nio/n8n:latest`, `container_name: rkb-n8n-preprod`, `environment` (`TZ=Asia/Jakarta`, `N8N_PROXY_HOPS=1`, `N8N_WEBHOOK_URL=${N8N_WEBHOOK_URL}`, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `N8N_ENCRYPTION_KEY=${N8N_ENCRYPTION_KEY}`, `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE=336`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000`, `TELEGRAM_API_BASE=${TELEGRAM_API_BASE}`, `TELEGRAM_BOT_TOKEN=${TELEGRAM_BOT_TOKEN}`, `TELEGRAM_WEBHOOK_SECRET=${TELEGRAM_WEBHOOK_SECRET}`, `ADMIN_CHAT_ID=${ADMIN_CHAT_ID}`, `SETTLEMENT_SECRET=${SETTLEMENT_SECRET}`, `QRIS_WORKER_URL=${QRIS_WORKER_URL}`, `PDF_WORKER_URL=${PDF_WORKER_URL}`, `INVOICE_API_SECRET=${INVOICE_API_SECRET}`, `SMTP_HOST=${SMTP_HOST}`, `SMTP_PORT=${SMTP_PORT:-587}`, `SMTP_API_KEY=${SMTP_API_KEY}`, `KATALOG_KOPI_DOC_ID=${KATALOG_KOPI_DOC_ID}`, `PESANAN_B2B_DOC_ID=${PESANAN_B2B_DOC_ID}`), `volumes`: `rkb_preprod_n8n_data:/home/node/.n8n` and `${GOOGLE_SERVICE_ACCOUNT_FILE:-./secrets/google-sa-staging.json}:/run/secrets/google-sa.json:ro`, `networks: [rkb_internal, rkb_preprod_egress]`, `depends_on: { redis: { condition: service_healthy }, hermes: { condition: service_started } }`.
   - `cloudflared`: `image: cloudflare/cloudflared:2026.11.0`, `container_name: rkb-cloudflared-preprod`, `command: tunnel --no-autoupdate run --token ${CLOUDFLARE_TUNNEL_TOKEN}`, `networks: [rkb_internal, rkb_preprod_egress]`, `depends_on: [n8n]`.
   - `networks`: `rkb_internal` (`name: rkb_internal`, `driver: bridge`, `internal: true`, `ipam: config: [{ subnet: 172.28.10.0/24 }]`) and `rkb_preprod_egress` (`name: rkb_preprod_egress`, `driver: bridge`).
   - `volumes`: `rkb_preprod_redis_data`, `rkb_preprod_hermes_data`, `rkb_preprod_n8n_data`.
2. Update `.gitignore`:
   - Append under `# Local & Production Environment Secrets`: `secrets/`, `*-sa*.json`, `*service-account*.json`, `google-sa*.json`.
3. Update `.env.example` and `.env.preprod.example`:
   - Set `ROUTER_MODEL=gemini 4 hydrogen low` in `.env.example` (matching `.env.preprod.example`).
   - Ensure both files define `ADMIN_CHAT_ID=`, `QRIS_WORKER_URL=`, `PDF_WORKER_URL=`, `N8N_WEBHOOK_URL=`, `KATALOG_KOPI_DOC_ID=`, `PESANAN_B2B_DOC_ID=`.

- [ ] **Step 3 (REFACTOR): Verify Compose config, container lint, security scan, and `.gitignore` behavior**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-15 --phase REFACTOR --json
docker compose -f docker-compose.preprod.yml config --quiet
compose-lint check docker-compose.preprod.yml
mise run lint:containers
git check-ignore -v secrets/google-sa-staging.json
! git check-ignore -q .env.example .env.preprod.example
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
```
Expected: `docker compose config`, `compose-lint`, `lint:containers`, and `L0` pass; `secrets/google-sa-staging.json` is ignored; `.env.example` and `.env.preprod.example` are not ignored.

- [ ] **Step 4: Commit `RKB-15`**

```bash
git add docker-compose.preprod.yml .gitignore .env.example .env.preprod.example
git commit -m "feat(infra): add preprod docker-compose topology and secret hygiene"
```

---

## Wave 2: Sequential Execution (`RKB-16`, `blocked_by: [RKB-14, RKB-15]`)

### Task 3 (`RKB-16`): `k6` Pre-Production SLA Smoke Benchmark and Mise Task

**Files:**
- Create: `scripts/k6/preprod-sla.js`
- Modify: `.mise.toml:136-195`

**Interfaces:**
- Consumes: `TECH-013` (`Q-03`, §3.2 `k6` Threshold Contract), `RKB-14` + `RKB-15` preprod stack.
- Produces: `scripts/k6/preprod-sla.js` (`k6 0.57.0`), `.mise.toml` task `bench:preprod`.

- [ ] **Step 1 (RED): Lock TDD phase and verify missing `k6` script fails**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-16 --phase RED --json
k6 inspect scripts/k6/preprod-sla.js
```
Expected: FAIL (`no such file or directory`).

- [ ] **Step 2 (GREEN): Transition to `GREEN`, author `scripts/k6/preprod-sla.js`, and add `[tasks."bench:preprod"]` to `.mise.toml`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-16 --phase GREEN --json
```

1. Create `scripts/k6/preprod-sla.js`:
   - Read `__ENV.N8N_WEBHOOK_URL`, `__ENV.TELEGRAM_WEBHOOK_SECRET`, `__ENV.PDF_WORKER_URL`, `__ENV.INVOICE_API_SECRET` and strip trailing slashes (`url.replace(/\/+$/, "")`).
   - Configure `export const options = { vus: 5, iterations: 20, thresholds: { "http_req_duration{endpoint:pola_a_ack}": ["p(99)<50"], "http_req_duration{endpoint:pdf_generate}": ["p(95)<200"], http_req_failed: ["rate<0.01"] } };`.
   - In `default function ()`:
     - Compute `const updateId = 1000000000 + __VU * 100000 + __ITER;`
     - `POST ${n8nBase}/webhook/tg` with header `"X-Telegram-Bot-Api-Secret-Token": __ENV.TELEGRAM_WEBHOOK_SECRET`, `"Content-Type": "application/json"`, body `JSON.stringify({ update_id: updateId, message: { message_id: updateId, chat: { id: 999000 + __VU, type: "private" }, text: "/start" } })`, and `{ tags: { endpoint: "pola_a_ack" } }`. Assert `status === 200`.
     - `POST ${pdfBase}/invoice/generate` with header `"Authorization": "Bearer " + __ENV.INVOICE_API_SECRET`, `"Content-Type": "application/json"`, body `JSON.stringify({ order_id: "RKB-K6-" + updateId, customer_name: "k6 Smoke", total_idr: 120000, items: [{ sku: "ARG-NS-100", qty: 1, price_idr: 120000 }] })`, and `{ tags: { endpoint: "pdf_generate" } }`. Assert `status === 200`.
   - Export `handleSummary(data)` writing `scripts/k6/preprod-sla-summary.json` (`JSON.stringify(data, null, 2)`) alongside `stdout` text summary.
2. Add `[tasks."bench:preprod"]` to `.mise.toml`:
   ```toml
   [tasks."bench:preprod"]
   description = "Run k6 pre-production SLA smoke benchmark (Pola A p99 < 50ms, PDF p95 < 200ms)"
   run = "k6 run scripts/k6/preprod-sla.js"
   ```

- [ ] **Step 3 (REFACTOR): Validate `k6` script syntax, L3, TDD audit, and SDD validation**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-16 --phase REFACTOR --json
k6 inspect scripts/k6/preprod-sla.js
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L3 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature preprod-runtime --json
```
Expected: `k6 inspect` reports valid thresholds (`p(99)<50`, `p(95)<200`, `rate<0.01`), `L3`, `tdd audit`, and `sdd validate` exit `0`.

- [ ] **Step 4: Commit `RKB-16`**

```bash
git add scripts/k6/preprod-sla.js .mise.toml
git commit -m "feat(k6): add preprod SLA smoke benchmark and mise bench:preprod task"
```

---

## Final Verification Gate (Post-Wave 2)

After Wave 1 and Wave 2 are complete, run the full verification matrix (preserving `tests/e2e/rkb-local-flow.test.ts` untouched):

```bash
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L3 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L4 --json
```
