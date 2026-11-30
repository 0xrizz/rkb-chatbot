# BC1 TerroirAdvisoryCatalog (Full Local Dev) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `TerroirAdvisoryCatalog` bounded context (`RKB-01`..`RKB-04`) in full-local development mode (`9router`, `tg-mock`, `redis`, `Miniflare`, and `hermes` FastAPI + SQLite WAL FTS5).

**Architecture:** `docker-compose.dev.yml` and local package manifests wire Redis `7.2`, `tg-mock`, Miniflare, and `9router` (`http://host.docker.internal:20128/v1`). `n8n` `WF-03` populates `cache:katalog_kopi` (`EX 300`) under `lock:refresh:katalog_kopi` (`NX PX 5000`), while `hermes` serves `POST /v1/chat/completions` (JSON and SSE `data: [DONE]`) with read-only Redis catalog overlay, Three-Layer Argopuro Terroir Defense, `SessionDB` FTS5 recall, and `OrderSlotPayload` grinding confirmation.

**Tech Stack:** Python 3.12+ (`uv`), FastAPI `>=0.115.0`, Pydantic v2 `>=2.9.0`, Uvicorn `>=0.32.0`, `redis`, `httpx`, SQLite 3 WAL + FTS5, Bun/Wrangler/Miniflare (`pdf-lib`, `postal-mime`), Docker Compose, `pytest`.

**Spec:** `.scratch/catalog-discovery/spec.draft.md` (`TECH-001`), `.scratch/terroir-defense/spec.draft.md` (`TECH-002`), `.scratch/brewing-consultation/spec.draft.md` (`TECH-003`), and Phase 2 tickets `RKB-01`..`RKB-04`.

## Global Constraints

- Scope is **Development (`full local`) ONLY**: `ROUTER_BASE_URL=http://host.docker.internal:20128/v1`, `ROUTER_MODEL=gemini hydrogen low`, `tg-mock`, `redis`, `uv run --project hermes pytest`; zero production VPS, `cloudflared`, or `router.classai.id` credentials.
- `hermes/pyproject.toml` runtime `dependencies` MUST stay minimal (`fastapi>=0.115.0`, `pydantic>=2.9.0`, `uvicorn>=0.32.0`, `redis`, `httpx`); zero ORMs (`sqlalchemy`, `sqlmodel`, etc.).
- Every Pydantic v2 model MUST use `Annotated[T, Field(...)]` and `model_config = ConfigDict(extra="forbid")`.
- Canonical 8 SKUs ONLY: `RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`.
- Zero-Read Sheets on chat turns and Zero-Write Sheets globally: `hermes` MUST NEVER call Google Sheets HTTP APIs or mutate `cache:katalog_kopi`.
- Hard `4,000 ms` deadline on `POST /v1/chat/completions` and outbound `9router` calls (`504 RKB_UPSTREAM_TIMEOUT` on timeout).
- Implementer tasks MUST edit strictly within their ticket `scope_paths`; `tests/e2e/**` is locked to `planner`/`architect`.

## Review Focus

- **Nullable drip price leakage on non-drip SKUs (Task 2):** `harga_200g_idr` and `harga_1kg_idr` MUST accept `None` exclusively on `RKB-DRP-ASSORT` and raise `ValidationError` if `None` on any of the other 7 canonical SKUs.
- **Layer 1 obfuscation vs `"Java Rengganis"` false positive (Task 3):** Mixed-case/punctuated external origins (`"gAyO?!"`, `"kintamani-bali"`, `"Java Preanger"`) MUST inject `[GUARDRAIL TRIGGERED]`, while `"Java Rengganis"` MUST pass unflagged.
- **Sold-out canonical SKU vs `OriginRejectedException` (Task 3):** Canonical `RKB-*` SKUs with `stock == 0.0` or `status_aktif == False` MUST return `outcome="sold_out"` with active Argopuro alternatives, never `OriginRejectedException`.
- **FTS5 trigger desync and punctuation-only queries (Task 4):** `AFTER UPDATE` and `AFTER DELETE` triggers MUST keep `session_turns_fts` synced with `session_turns`, and punctuation-only input (`"!!! ???"`) MUST return `[]` without `OperationalError`.
- **Stale `brewing_method_confirmed=True` on `grind_size` change (Task 4):** Changing `grind_size` on a confirmed ground `OrderSlotPayload` MUST reset `brewing_method_confirmed` to `False` and fail validation until re-confirmed.

---

### Task 1: Dev-Only Local Scaffold (`RKB-01`)

**Files:**
- Create: `hermes/pyproject.toml`
- Create: `workers/package.json`
- Create: `workers/wrangler.jsonc`
- Create: `workflows/package.json`
- Modify: `docker-compose.dev.yml:1-68`

**Interfaces:**
- Consumes: `TECH-001` (`L74-L95`) and `TECH-003` (`L75-L80`) local dev port/env contracts.
- Produces: Installable `hermes` Python project (`uv run --project hermes pytest`), `workers` Miniflare manifest (`pdf-lib`, `postal-mime`), `workflows` manifest, and `docker-compose.dev.yml` (`redis` with `noeviction` + AOF, `tg-mock`, `ROUTER_BASE_URL=http://host.docker.internal:20128/v1`, `ROUTER_MODEL=gemini hydrogen low`).

- [ ] **Step 1: Write the failing L0 scaffold check (`RED`)**

Verify that the required local dev manifests do not yet satisfy `RKB-01` (missing `hermes/pyproject.toml`, `workers/package.json`, `workers/wrangler.jsonc`, `workflows/package.json`, and `ROUTER_BASE_URL` / `--appendonly yes` in `docker-compose.dev.yml`).

```bash
test -f hermes/pyproject.toml && test -f workers/package.json && test -f workers/wrangler.jsonc && test -f workflows/package.json && grep -q "ROUTER_BASE_URL=http://host.docker.internal:20128/v1" docker-compose.dev.yml
```

- [ ] **Step 2: Run check to verify it fails**

Run: `test -f hermes/pyproject.toml && grep -q "ROUTER_BASE_URL=http://host.docker.internal:20128/v1" docker-compose.dev.yml`
Expected: FAIL (exit code 1; `hermes/pyproject.toml` missing).

- [ ] **Step 3: Author minimal dev-only manifests within `scope_paths`**

- `hermes/pyproject.toml`: `[project]` `name = "hermes"`, `requires-python = ">=3.12"`, `dependencies = ["fastapi>=0.115.0", "pydantic>=2.9.0", "uvicorn>=0.32.0", "redis", "httpx"]`, `[dependency-groups]` `dev = ["pytest>=8.0.0"]`, `[tool.pytest.ini_options]` `pythonpath = ["src"]`, `testpaths = ["tests"]`. Zero ORMs.
- `workers/package.json`: `dependencies` declaring `pdf-lib` and `postal-mime`; `devDependencies` declaring `wrangler` and `miniflare`.
- `workers/wrangler.jsonc`: `name: "rkb-workers"`, `main: "src/index.ts"`, `compatibility_date: "2026-11-01"`.
- `workflows/package.json`: `name: "rkb-workflows"`, `private: true`, scripts for JSON validation.
- `docker-compose.dev.yml`: Update `redis` command to `--appendonly yes --maxmemory-policy noeviction`, add `rkb_internal` (`172.28.10.0/24`) or keep `tg-mock` + `redis` with `x-hermes-dev-env` / environment defaults `ROUTER_BASE_URL=http://host.docker.internal:20128/v1` and `ROUTER_MODEL=gemini hydrogen low`. Zero `cloudflared` or `router.classai.id`.

- [ ] **Step 4: Run L0 verification and manifest checks to verify pass (`GREEN`)**

Run: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json && grep -q "ROUTER_BASE_URL=http://host.docker.internal:20128/v1" docker-compose.dev.yml && grep -q "ROUTER_MODEL=gemini hydrogen low" docker-compose.dev.yml`
Expected: PASS (exit code 0; zero ORM packages, zero production tunnel definitions).

- [ ] **Step 5: Commit**

```bash
git add hermes/pyproject.toml workers/package.json workers/wrangler.jsonc workflows/package.json docker-compose.dev.yml
git commit -m "chore(dev): provision full-local dev scaffold for RKB-01"
```

---

### Task 2: Read-Only Redis Catalog Discovery & `/refresh_catalog` Contract (`RKB-02`)

**Files:**
- Create: `hermes/src/catalog/__init__.py`
- Create: `hermes/src/catalog/models.py`
- Create: `hermes/src/catalog/loader.py`
- Create: `workflows/wf03-refresh-catalog.json`
- Test: `hermes/tests/test_catalog.py`

**Interfaces:**
- Consumes: `hermes/pyproject.toml` (Task 1), Redis keys `cache:katalog_kopi` and `stock:{sku}` (`TECH-001` §3.2–§3.4).
- Produces:
  - `AllowedSku = Literal["RKB-ARG-CIKAS", "RKB-ARG-TAPAI", "RKB-ARG-WINEY", "RKB-ARG-HONEY", "RKB-ARG-FWASH", "RKB-ROB-TAPAI", "RKB-BLD-RENGG", "RKB-DRP-ASSORT"]`
  - `TerroirProductVO(BaseModel)` (`ConfigDict(extra="forbid")`, `Annotated[...]`)
  - `CatalogCacheEnvelope(BaseModel)` (`ConfigDict(extra="forbid")`)
  - `CatalogUnavailableError(Exception)` (`code = "RKB_CATALOG_UNAVAILABLE"`, `status = 503`)
  - `load_active_catalog(redis_client: Any) -> list[TerroirProductVO]`

- [ ] **Step 1: Write the failing test in `hermes/tests/test_catalog.py` (`RED`)**

```python
import json
import pytest
from pydantic import ValidationError
from catalog.models import TerroirProductVO, CatalogCacheEnvelope
from catalog.loader import load_active_catalog, CatalogUnavailableError

def test_active_sku_discovery_overlays_live_stock_without_sheets(fake_redis):
    # Seed cache:katalog_kopi with RKB-ARG-CIKAS (status_aktif=True) and RKB-ARG-HONEY (status_aktif=False)
    # Seed stock:RKB-ARG-CIKAS = "12.5"
    items = load_active_catalog(fake_redis)
    assert [item.sku for item in items] == ["RKB-ARG-CIKAS"]
    assert items[0].stok_tersedia_kg == 12.5

def test_nullable_drip_tiers_exclusive_to_drp_assort():
    drip = TerroirProductVO(
        sku="RKB-DRP-ASSORT", nama_produk="Drip Assorted", kategori="Assorted",
        proses_pasca_panen="Mixed", cupping_score=None, tasting_notes=[], rekomendasi_seduh=["V60"],
        harga_100g_idr=45000, harga_200g_idr=None, harga_1kg_idr=None, stok_tersedia_kg=5.0, status_aktif=True,
    )
    assert drip.harga_200g_idr is None
    with pytest.raises(ValidationError):
        TerroirProductVO(
            sku="RKB-ARG-CIKAS", nama_produk="Cikasur", kategori="Arabika",
            proses_pasca_panen="Natural", cupping_score=86.5, tasting_notes=["Berry"], rekomendasi_seduh=["V60"],
            harga_100g_idr=45000, harga_200g_idr=None, harga_1kg_idr=320000, stok_tersedia_kg=5.0, status_aktif=True,
        )

def test_fail_closed_on_cold_cache_or_unknown_sku(fake_redis):
    with pytest.raises(CatalogUnavailableError):
        load_active_catalog(fake_redis)
    with pytest.raises(ValidationError):
        TerroirProductVO.model_validate({"sku": "EXT-GAYO-100", "extra_key": 1})

def test_wf03_workflow_uses_mutex_and_ex_300():
    wf = json.loads(open("workflows/wf03-refresh-catalog.json").read())
    raw = json.dumps(wf)
    assert "lock:refresh:katalog_kopi" in raw
    assert "NX" in raw and "5000" in raw
    assert "cache:katalog_kopi" in raw and "300" in raw
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run --project hermes pytest hermes/tests/test_catalog.py`
Expected: FAIL with `ModuleNotFoundError: No module named 'catalog'`.

- [ ] **Step 3: Implement `hermes/src/catalog/*` and `workflows/wf03-refresh-catalog.json` (`GREEN`)**

- `hermes/src/catalog/models.py`: Define `AllowedSku` `Literal` (8 canonical `RKB-*` SKUs), `ALLOWED_SKUS: tuple[str, ...]`, `TerroirProductVO` with `Annotated[T, Field(...)]`, `model_config = ConfigDict(extra="forbid")`, and `@model_validator(mode="after")` rejecting `None` for `harga_200g_idr`/`harga_1kg_idr` when `sku != "RKB-DRP-ASSORT"`. Define `CatalogCacheEnvelope` (`version`, `ttl_seconds: Literal[300]`, `source: Literal["Katalog_Kopi"]`, `items`).
- `hermes/src/catalog/loader.py`: Implement `CatalogUnavailableError` and `load_active_catalog(redis_client: Any) -> list[TerroirProductVO]` reading `GET cache:katalog_kopi`, validating `CatalogCacheEnvelope`, filtering `status_aktif is True`, and overlaying `MGET stock:{sku}` (never mutating `cache:katalog_kopi` or calling HTTP).
- `hermes/src/catalog/__init__.py`: Export public symbols.
- `workflows/wf03-refresh-catalog.json`: n8n `WF-03` webhook `/refresh_catalog` acquiring `lock:refresh:katalog_kopi` (`NX PX 5000`), validating rows, `SET cache:katalog_kopi ... EX 300` only if all rows pass, and releasing lock via token-checked Lua.

- [ ] **Step 4: Run test to verify it passes**

Run: `uv run --project hermes pytest hermes/tests/test_catalog.py`
Expected: PASS (all tests in `test_catalog.py` green).

- [ ] **Step 5: Commit**

```bash
git add hermes/src/catalog hermes/tests/test_catalog.py workflows/wf03-refresh-catalog.json
git commit -m "feat(catalog): add read-only Redis catalog loader and WF-03 refresh contract (RKB-02)"
```

---

### Task 3: Three-Layer Argopuro Terroir Defense & `OriginRejectedException` (`RKB-03`)

**Files:**
- Create: `hermes/src/terroir/__init__.py`
- Create: `hermes/src/terroir/guardrail.py`
- Create: `hermes/src/terroir/gate.py`
- Test: `hermes/tests/test_terroir.py`

**Interfaces:**
- Consumes: `AllowedSku`, `ALLOWED_SKUS` from `catalog.models` (Task 2).
- Produces:
  - `GUARDRAIL_DIRECTIVE: str`
  - `TerroirScanResult(BaseModel)` (`triggered: bool`, `matched_tokens: list[str]`, `directive: str | None`)
  - `scan_terroir_inbound(text: str) -> TerroirScanResult`
  - `OriginRejectedException(Exception)` (`status: int = 422`, `code: str = "RKB_ORIGIN_REJECTED"`, `requested: str`, `trace_id: str`)
  - `TerroirToolPayload(BaseModel)` (`ConfigDict(extra="forbid")`, `sku: AllowedSku`)
  - `TerroirValidationResult(BaseModel)` (`outcome: Literal["accepted", "redirected", "sold_out", "origin_rejected"]`, `sku: str | None`, `redirect_skus: list[str]`)
  - `TerroirGate.validate_sku(payload: dict[str, Any], active_skus: set[str], stock_by_sku: dict[str, float] | None = None, trace_id: str = "local") -> TerroirValidationResult`

- [ ] **Step 1: Write the failing test in `hermes/tests/test_terroir.py` (`RED`)**

Include the 50-prompt adversarial external-origin suite (mixed case `"gAyO?!"`, hyphenated `"kintamani-bali"`, `"java preanger"`, etc.), `"Java Rengganis"` negative check, Layer 3 `OriginRejectedException` / `extra_forbidden`, and sold-out canonical SKU handling.

```python
import pytest
from pydantic import ValidationError
from terroir.guardrail import scan_terroir_inbound, GUARDRAIL_DIRECTIVE
from terroir.gate import TerroirGate, OriginRejectedException

@pytest.mark.parametrize("prompt", [
    "Ada kopi Aceh Gayo?", "gAyO?!", "kintamani-bali", "Toraja Sapan",
    "Mandailing 200g", "Sidikalang", "Bajawa Flores", "Java Preanger",
    "Wamena Papua", "Lampung robusta", "Temanggung", "Ciwidey",
    "Ethiopia Guji", "Colombia Pink Bourbon", "Kenya AA", "Brazil Santos",
    # ... 50 adversarial prompts total
])
def test_layer1_flags_50_adversarial_external_origins(prompt):
    res = scan_terroir_inbound(prompt)
    assert res.triggered is True
    assert res.directive == GUARDRAIL_DIRECTIVE

def test_layer1_allows_java_rengganis_without_false_positive():
    res = scan_terroir_inbound("Saya mau Java Rengganis Argopuro 100g")
    assert res.triggered is False
    assert res.directive is None

def test_layer3_rejects_foreign_sku_and_extra_keys():
    active = {"RKB-ARG-CIKAS", "RKB-ARG-FWASH"}
    with pytest.raises(OriginRejectedException) as exc:
        TerroirGate.validate_sku({"sku": "EXT-GAYO-100"}, active_skus=active)
    assert exc.value.code == "RKB_ORIGIN_REJECTED"
    assert exc.value.status == 422
    with pytest.raises(ValidationError):
        TerroirGate.validate_sku({"sku": "RKB-ARG-CIKAS", "discount_override": 99}, active_skus=active)

def test_sold_out_canonical_sku_returns_sold_out_not_origin_rejected():
    active = {"RKB-ARG-CIKAS", "RKB-ARG-FWASH"}
    res = TerroirGate.validate_sku(
        {"sku": "RKB-ARG-FWASH"},
        active_skus=active,
        stock_by_sku={"RKB-ARG-FWASH": 0.0, "RKB-ARG-CIKAS": 5.0},
    )
    assert res.outcome == "sold_out"
    assert "RKB-ARG-CIKAS" in res.redirect_skus
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run --project hermes pytest hermes/tests/test_terroir.py`
Expected: FAIL with `ModuleNotFoundError: No module named 'terroir'`.

- [ ] **Step 3: Implement `hermes/src/terroir/*` (`GREEN`)**

- `hermes/src/terroir/guardrail.py`: Pre-compile linear-time word-boundary regex (`re.IGNORECASE`) over the 14 core tokens + extended safe aliases (`java\s+preanger`, never bare `java`). Define `SENSORY_REDIRECT_MAP` and `scan_terroir_inbound(text: str) -> TerroirScanResult`.
- `hermes/src/terroir/gate.py`: Define `OriginRejectedException`, `TerroirToolPayload` (`ConfigDict(extra="forbid")`, `Annotated[...]`), `TerroirValidationResult`, and `TerroirGate.validate_sku(...)` checking `ConfigDict(extra="forbid")` first, raising `OriginRejectedException` if `sku` not in `ALLOWED_SKUS`, and returning `outcome="sold_out"` with active `redirect_skus` when `sku not in active_skus` or `stock_by_sku.get(sku, 1.0) <= 0`.
- `hermes/src/terroir/__init__.py`: Export public symbols.

- [ ] **Step 4: Run test to verify it passes**

Run: `uv run --project hermes pytest hermes/tests/test_terroir.py`
Expected: PASS (50+ adversarial cases, `"Java Rengganis"`, Layer 3, and sold-out tests green).

- [ ] **Step 5: Commit**

```bash
git add hermes/src/terroir hermes/tests/test_terroir.py
git commit -m "feat(terroir): implement Three-Layer Argopuro Terroir Defense (RKB-03)"
```

---

### Task 4: Brewing Consultation `/v1/chat/completions` & `SessionDB` FTS5 (`RKB-04`)

**Files:**
- Create: `hermes/src/session_db.py`
- Create: `hermes/src/api/__init__.py`
- Create: `hermes/src/api/models.py`
- Create: `hermes/src/api/app.py`
- Test: `hermes/tests/test_brew_rag.py`

**Interfaces:**
- Consumes: `load_active_catalog` (`catalog.loader`, Task 2); `scan_terroir_inbound`, `OriginRejectedException` (`terroir`, Task 3).
- Produces:
  - `sanitize_fts5_query(raw: str) -> str`
  - `SessionDB(db_path: Path, read_only: bool = False)` (`append_turn(chat_id: str, role: str, content: str) -> int`, `search(chat_id: str, raw_query: str, limit: int = 5) -> list[dict[str, Any]]`)
  - `OrderSlotPayload(BaseModel)` (`ConfigDict(extra="forbid")`, `with_grind_size(new_grind: GrindSize) -> OrderSlotPayload` resetting `brewing_method_confirmed=False` on change)
  - `ChatCompletionRequest(BaseModel)` (`ConfigDict(extra="forbid")`)
  - `create_app(db_path: Path | None = None, router_base_url: str | None = None, http_transport: httpx.AsyncBaseTransport | None = None) -> FastAPI` with `POST /v1/chat/completions` (JSON + SSE `data: [DONE]`, `4,000 ms` timeout -> `504 RKB_UPSTREAM_TIMEOUT`).

- [ ] **Step 1: Write the failing test in `hermes/tests/test_brew_rag.py` (`RED`)**

```python
import asyncio
import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from session_db import SessionDB, sanitize_fts5_query
from api.models import OrderSlotPayload
from api.app import create_app

def test_fts5_sanitization_triggers_and_read_only_isolation(tmp_path):
    db_path = tmp_path / "state.db"
    writer = SessionDB(db_path, read_only=False)
    row_id = writer.append_turn("1001", "user", "Saya mau seduh V60")
    writer.conn.execute("UPDATE session_turns SET content = ? WHERE id = ?", ("Ganti Aeropress", row_id))
    writer.conn.commit()
    assert writer.search("1001", "V60") == []
    assert len(writer.search("1001", "Aeropress")) == 1
    assert sanitize_fts5_query("NOT OR NEAR * ^ \" - !!! ???") != ""
    assert SessionDB(db_path, read_only=True).search("1001", "!!! ???") == []
    with pytest.raises(PermissionError):
        SessionDB(db_path, read_only=True).append_turn("1001", "user", "blocked")

def test_grinding_irreversibility_gate_and_reset_on_change():
    whole = OrderSlotPayload(sku="RKB-ARG-CIKAS", grind_size="Biji Utuh", brewing_method=None, brewing_method_confirmed=False)
    assert whole.grind_size == "Biji Utuh"
    with pytest.raises(ValidationError):
        OrderSlotPayload(sku="RKB-ARG-CIKAS", grind_size="Giling Sedang", brewing_method="V60", brewing_method_confirmed=False)
    confirmed = OrderSlotPayload(sku="RKB-ARG-CIKAS", grind_size="Giling Sedang", brewing_method="V60", brewing_method_confirmed=True)
    changed = confirmed.with_grind_size("Giling Halus")
    assert changed.brewing_method_confirmed is False

def test_chat_completions_sse_and_4000ms_timeout(tmp_path):
    # Mock httpx.AsyncBaseTransport for 9router stream=True (data: [DONE]) and >4000ms timeout -> 504 RKB_UPSTREAM_TIMEOUT
    app = create_app(db_path=tmp_path / "state.db", http_transport=...)
    with TestClient(app) as client:
        res = client.post("/v1/chat/completions", json={"model": "gemini hydrogen low", "messages": [{"role": "user", "content": "Suhu V60?"}], "stream": True, "user": "1001"})
        assert res.status_code == 200
        assert "data: [DONE]" in res.text
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run --project hermes pytest hermes/tests/test_brew_rag.py`
Expected: FAIL with `ModuleNotFoundError: No module named 'session_db'`.

- [ ] **Step 3: Implement `hermes/src/session_db.py` and `hermes/src/api/*` (`GREEN`)**

- `hermes/src/session_db.py`: Initialize SQLite `WAL`, `synchronous=NORMAL`, `busy_timeout=5000`, `session_turns`, `session_turns_fts`, and all 3 triggers (`AFTER INSERT`, `AFTER UPDATE`, `AFTER DELETE`). When `read_only=True`, open `file:{db_path.resolve()}?mode=ro` (`uri=True, check_same_thread=False`) and raise `PermissionError` on `append_turn`. Implement `sanitize_fts5_query` (`re.findall(r"[0-9A-Za-z_]+", raw)[:12]`, double-quoted, joined by space) and `search` (`WHERE t.chat_id = ?` + `ORDER BY rank LIMIT 5`).
- `hermes/src/api/models.py`: Define `ChatMessage`, `ChatCompletionRequest`, `OrderSlotPayload` (all `Annotated[T, Field(...)]`, `ConfigDict(extra="forbid")`), enforcing `brewing_method_confirmed=True` for ground profiles (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) and `with_grind_size(...)` resetting `brewing_method_confirmed=False`.
- `hermes/src/api/app.py`: FastAPI lifespan initializes writable `SessionDB(db_path)` before `?mode=ro` readers. Register `@app.exception_handler(OriginRejectedException)` -> `422` `RKB_ORIGIN_REJECTED`. Implement `POST /v1/chat/completions` calling `scan_terroir_inbound`, recalling `SessionDB(db_path, read_only=True).search(...)`, and forwarding to `ROUTER_BASE_URL` (`http://host.docker.internal:20128/v1` default) with `httpx.AsyncClient(timeout=4.0, transport=http_transport)`, returning `504` `RKB_UPSTREAM_TIMEOUT` on `httpx.TimeoutException`. Support both `stream=False` JSON and `stream=True` `text/event-stream` ending with `finish_reason: "stop"` and `data: [DONE]`.
- `hermes/src/api/__init__.py`: Export `create_app` and `app`.

- [ ] **Step 4: Run test to verify it passes**

Run: `uv run --project hermes pytest hermes/tests/test_brew_rag.py`
Expected: PASS (all `SessionDB`, grinding gate, SSE `data: [DONE]`, and `504 RKB_UPSTREAM_TIMEOUT` tests green).

- [ ] **Step 5: Commit**

```bash
git add hermes/src/session_db.py hermes/src/api hermes/tests/test_brew_rag.py
git commit -m "feat(api): add /v1/chat/completions, SessionDB FTS5, and grinding gate (RKB-04)"
```
