# NousResearch Hermes Agent Cleanroom Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cleanroom-replace the custom FastAPI runtime in `hermes/` with a locked-down `nousresearch/hermes-agent:v0.23.6` cognitive co-processor on `rkb_internal:8642` and adapt `WF-02`/`WF-08` to standard OpenAI `POST /v1/chat/completions` payloads.

**Architecture:** `hermes/` runs the official `nousresearch/hermes-agent:v0.23.6` container (`API_SERVER_ENABLED=true`, `mem_limit: 1024m`, `rkb_internal` only) with all 11 host-mutating and global-memory toolsets disabled in `config.yaml`, `skills` retained, and `mcp_servers.exa` restricted to `web_search_exa` (`timeout: 2`). Four isolated RKB plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`) enforce Argopuro Terroir Defense, read-only FTS5 knowledge fallback, Redis `ALLOWED_SKUS` catalog/CTA validation, and `(chat_id, epoch)`-scoped SQLite WAL session memory, while `WF-02` and `WF-08` communicate exclusively via `POST /v1/chat/completions` with `X-Hermes-Session-Id`/`X-Hermes-Session-Key` isolation.

**Tech Stack:** Docker (`nousresearch/hermes-agent:v0.23.6`), Python 3.12+ (`pytest`, `sqlite3` FTS5/WAL, `redis`, `yaml`), n8n workflows (`WF-02`, `WF-08`), Bun (`bun test`), Redis 7.2, `sdd/cli.ts`, `tdd/cli.ts`.

**Spec:** `.scratch/hermes-nousresearch-migration/spec.draft.md` (with `docs/adr/0003-nousresearch-hermes-agent-cognitive-coprocessor.md`, `TECH-001`, `TECH-002`, `TECH-003`).

---

## Global Constraints

- `hermes/Dockerfile` MUST pin `nousresearch/hermes-agent:v0.23.6` by immutable tag/digest (`INV-03`), bind only inside `rkb_internal` (`0` public `0.0.0.0` ports), and stay `<= 1024m` RSS.
- `hermes/config.yaml` MUST disable all 11 forbidden toolsets (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`) via `agent.disabled_toolsets`, cap `agent.max_turns: 3`, `plugins.hook_callback_timeout: 1`, `HERMES_API_TIMEOUT=3`, and `mcp_servers.exa.timeout: 2` (`tools.include: ["web_search_exa"]`).
- `hermes-agent` holds **zero** Tier 2 settlement authority (`PAID`, `CANCELLED`, Google Sheets writes, Redis stock/paycode mutations).
- Zero coding-agent harness tooling, `tenuo` packages, `happy-dom`, `vitest`, `drizzle`, or `d1` may enter `hermes/` or `workflows/`.
- `WF-02` and `WF-08` MUST communicate exclusively via `POST http://hermes:8642/v1/chat/completions`, stay `<= 25` nodes, and keep `active: false` in Git; `scripts/redis/outreach_cap.lua` is retained untouched.
- Never use aggregate `mise run test` or `mise run lint`; use only granular verification commands. Never edit `tests/e2e/**` under an `implementer` lease.

## Review Focus

1. **`pre_llm_call` fail-open regression on malformed payloads or internal exceptions**: In `v0.23.6`, uncaught exceptions in `pre_llm_call` fail open; `rkb_terroir` MUST catch all exceptions and return `{"action": "block", "message": ...}` with `domain_status: "ORIGIN_REJECTED"`. -> Pinned in **Task 2** (`test_pre_llm_call_fails_closed_on_internal_exception`).
2. **FTS5 `sqlite3.OperationalError` on special-character or empty-token queries**: `rkb_search_wiki` MUST sanitize via `re.findall(r"[0-9A-Za-z_]+", raw)[:12]`, return `tool_error` on empty tokens, and open SQLite strictly with `?mode=ro` (`uri=True`). -> Pinned in **Task 3** (`test_rkb_search_wiki_sanitizes_special_chars_and_handles_empty_tokens`).
3. **Cross-customer or post-reset memory leakage on missing/malformed/rotated `X-Hermes-Session-Id`**: `rkb_memory` MUST parse `(chat_id, epoch)` strictly from `rkb:tg:<chat_id>:v<epoch>`, reject missing/malformed IDs, and isolate `v1` vs `v2`. -> Pinned in **Task 4** (`test_rkb_memory_rejects_malformed_session_id_and_isolates_epoch`).
4. **`WF-02` crash or `rkb_ux` leakage when `choices[0].message.content` is plain text or malformed JSON**: Because `v0.23.6` ignores `response_format`, `WF-02` MUST fall back to `reply = content`, `rkb_ux = null`, `domain_status = "OK"`. -> Pinned in **Task 5** (`tests/workflows/wf02-ux.test.ts` plain-text fallback assertion).
5. **Unauthenticated `:8642` bypass or container RSS exceeding `1024m`**: Missing/invalid `Authorization: Bearer` MUST fail closed (`401`/`403`) and idle/active RSS MUST stay `<= 1024` MiB. -> Pinned in **Task 6** (`test_wire_auth_fail_closed_and_rss_budget`).

---

## Wave Execution Map

| Wave | Ticket(s) | Parallelism | Disjoint `scope_paths` Ownership | `blocked_by` |
| :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | `RKB-MIG-101` (Task 1) | Sequential | `hermes/Dockerfile`, `hermes/config.yaml`, `hermes/.env.example`, `docker-compose.dev.yml`, `hermes/tests/test_lockdown_config.py`, `hermes/src/**`, `docs/specs/hermes-sales-telegram-ux/**` | `[]` |
| **Wave 2** | `RKB-MIG-102` (Task 2), `RKB-MIG-103` (Task 3), `RKB-MIG-104` (Task 4) | **Parallel (3 workers)** | `102`: `hermes/plugins/rkb_terroir/**`, `test_rkb_terroir.py`; `103`: `hermes/knowledge/**`, `hermes/plugins/rkb_wiki/**`, `test_rkb_wiki.py`; `104`: `hermes/plugins/rkb_catalog/**`, `hermes/plugins/rkb_memory/**`, `test_rkb_catalog.py`, `test_rkb_memory.py` | `["RKB-MIG-101"]` |
| **Wave 3** | `RKB-MIG-105` (Task 5) | Sequential | `workflows/wf02-intake.json`, `workflows/wf08-proactive-outreach.json`, `workflows/tests/**`, `tests/workflows/wf02-ux.test.ts` | `["RKB-MIG-102", "RKB-MIG-103", "RKB-MIG-104"]` |
| **Wave 4** | `RKB-MIG-106` (Task 6) | Sequential | `hermes/tests/test_wire_integration.py` | `["RKB-MIG-101", "RKB-MIG-105"]` |

---

### Task 1: Cleanroom Reset & Hermes Agent Docker Lockdown (`RKB-MIG-101`)

**Lease & Scope:**
- **Ticket:** `RKB-MIG-101` (TDD Layer: `L0`, `blocked_by: []`)
- **Grant Lease:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket RKB-MIG-101 --role implementer --approved-one-way-doors docker-compose.dev.yml hermes/** --json`
- **`scope_paths`:** `hermes/Dockerfile`, `hermes/config.yaml`, `hermes/.env.example`, `docker-compose.dev.yml`, `hermes/tests/test_lockdown_config.py`, `hermes/src/**`, `docs/specs/hermes-sales-telegram-ux/**`
- **`one_way_doors`:** `docker-compose.dev.yml`, `hermes/**`

**Files:**
- Delete: `hermes/src/**`, `docs/specs/hermes-sales-telegram-ux/**`
- Create: `hermes/config.yaml`, `hermes/.env.example`, `hermes/tests/test_lockdown_config.py`
- Modify: `hermes/Dockerfile`, `docker-compose.dev.yml`

**Interfaces:**
- Consumes: `TECH-001` (`nousresearch/hermes-agent:v0.23.6`, `config.yaml` schema, `rkb_internal` network).
- Produces: Locked-down `hermes` service (`http://hermes:8642`, `mem_limit: 1024m`, `API_SERVER_ENABLED=true`, 11 disabled toolsets, `max_turns: 3`, `hook_callback_timeout: 1`, `mcp_servers.exa.timeout: 2`).

- [ ] **Step 1: Enter `RED` phase and write failing `hermes/tests/test_lockdown_config.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-101 --phase RED --json
```

```python
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[2]
FORBIDDEN_TOOLSETS = {
    "terminal", "file", "code_execution", "web", "search",
    "browser", "computer_use", "cronjob", "delegation",
    "memory", "session_search",
}

def test_cleanroom_legacy_paths_removed() -> None:
    assert not (ROOT / "hermes" / "src").exists()
    assert not (ROOT / "docs" / "specs" / "hermes-sales-telegram-ux").exists()

def test_config_yaml_lockdown_and_exa_mcp() -> None:
    cfg = yaml.safe_load((ROOT / "hermes" / "config.yaml").read_text())
    assert FORBIDDEN_TOOLSETS.issubset(set(cfg["agent"]["disabled_toolsets"]))
    assert cfg["agent"]["max_turns"] == 3
    assert cfg["plugins"]["hook_callback_timeout"] == 1
    exa = cfg["mcp_servers"]["exa"]
    assert exa["timeout"] == 2
    assert exa["tools"]["include"] == ["web_search_exa"]
    assert exa["resources"] is False and exa["prompts"] is False

def test_dockerfile_and_compose_isolation() -> None:
    dockerfile = (ROOT / "hermes" / "Dockerfile").read_text()
    assert "nousresearch/hermes-agent:v0.23.6" in dockerfile
    compose = yaml.safe_load((ROOT / "docker-compose.dev.yml").read_text())
    hermes_svc = compose["services"]["hermes"]
    assert hermes_svc["mem_limit"] == "1024m"
    assert "ports" not in hermes_svc
    assert hermes_svc["networks"] == ["rkb_internal"]
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
Expected: FAIL (`FileNotFoundError` for `hermes/config.yaml` and legacy `hermes/src` still exists).

- [ ] **Step 3: Enter `GREEN` phase, perform cleanroom reset, and author lockdown configs**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-101 --phase GREEN --json
```

1. Remove `hermes/src/` and `docs/specs/hermes-sales-telegram-ux/`.
2. Update `hermes/Dockerfile` to use `FROM nousresearch/hermes-agent:v0.23.6` (pinned digest/tag), copy `config.yaml`, `knowledge/`, and `plugins/` into `/opt/data/`, set `HERMES_HOME=/opt/data`, `ENTRYPOINT ["/opt/hermes/docker/entrypoint-dispatch.sh"]`, `CMD ["gateway", "run"]`.
3. Create `hermes/config.yaml` matching `TECH-001` (`model.provider: custom`, `api_mode: chat_completions`, `agent.max_turns: 3`, all 11 `agent.disabled_toolsets`, `plugins.hook_callback_timeout: 1`, `mcp_servers.exa` with `timeout: 2`, `connect_timeout: 5`, `trust: untrusted`, `resources: false`, `prompts: false`, `tools.include: ["web_search_exa"]`).
4. Create `hermes/.env.example` with `API_SERVER_ENABLED=true`, `API_SERVER_KEY=change-me`, `HERMES_API_TIMEOUT=3`, `ROUTER_BASE_URL=http://host.docker.internal:20128/v1`, `EXA_API_KEY=`.
5. Add `services.hermes` to `docker-compose.dev.yml` (`build: ./hermes`, `mem_limit: 1024m`, `networks: [rkb_internal]`, zero `ports:` bindings, `env_file` / `<<: *hermes-dev-env`).

- [ ] **Step 4: Run verification suite (`GREEN` & `REFACTOR`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-101 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
```
Expected: `test_lockdown_config.py` PASS (3/3), `L0` PASS.

- [ ] **Step 5: Commit & revoke lease**

```bash
git add -A hermes/Dockerfile hermes/config.yaml hermes/.env.example docker-compose.dev.yml hermes/tests/test_lockdown_config.py hermes/src docs/specs/hermes-sales-telegram-ux
git commit -m "feat(hermes): cleanroom reset and lockdown nousresearch/hermes-agent v0.23.6"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-101 --json
```

---

### Task 2: `rkb_terroir` Defense-in-Depth Plugin (`RKB-MIG-102` — Wave 2 Parallel)

**Lease & Scope:**
- **Ticket:** `RKB-MIG-102` (TDD Layer: `L1`, `blocked_by: ["RKB-MIG-101"]`)
- **Grant Lease:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket RKB-MIG-102 --role implementer --approved-one-way-doors hermes/** --json`
- **`scope_paths`:** `hermes/plugins/rkb_terroir/plugin.yaml`, `hermes/plugins/rkb_terroir/__init__.py`, `hermes/tests/test_rkb_terroir.py`

**Files:**
- Create: `hermes/plugins/rkb_terroir/plugin.yaml`, `hermes/plugins/rkb_terroir/__init__.py`, `hermes/tests/test_rkb_terroir.py`

**Interfaces:**
- Consumes: `TECH-002` hook contract (`ctx.register_hook("pre_llm_call", ...)` and `ctx.register_hook("pre_tool_call", ...)`).
- Produces: `register(ctx)` registering `pre_llm_call(*, messages=None, **kwargs)` and `pre_tool_call(tool_name: str, args: dict, task_id: str, **_: Any) -> dict | None`.

- [ ] **Step 1: Enter `RED` phase and write failing `hermes/tests/test_rkb_terroir.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-102 --phase RED --json
```

```python
import json
from unittest.mock import MagicMock
from hermes.plugins.rkb_terroir import register

def _capture_hooks():
    hooks = {}
    ctx = MagicMock()
    ctx.register_hook.side_effect = lambda name, fn: hooks.__setitem__(name, fn)
    register(ctx)
    return hooks

def test_pre_llm_call_blocks_forbidden_origin() -> None:
    hooks = _capture_hooks()
    res = hooks["pre_llm_call"](messages=[{"role": "user", "content": "Ada Aceh Gayo?"}])
    assert res["action"] == "block"
    assert json.loads(res["message"])["domain_status"] == "ORIGIN_REJECTED"

def test_pre_llm_call_allows_argopuro_and_java_rengganis() -> None:
    hooks = _capture_hooks()
    assert hooks["pre_llm_call"](messages=[{"role": "user", "content": "Java Rengganis Argopuro"}]) is None

def test_pre_llm_call_fails_closed_on_internal_exception() -> None:
    hooks = _capture_hooks()
    res = hooks["pre_llm_call"](messages=object())  # malformed non-iterable triggers internal error
    assert res["action"] == "block"
    assert json.loads(res["message"])["domain_status"] == "ORIGIN_REJECTED"

def test_pre_tool_call_scoped_and_blocks_forbidden_exa_query() -> None:
    hooks = _capture_hooks()
    blocked = hooks["pre_tool_call"]("web_search_exa", {"query": "harga kopi Toraja"}, "t1")
    assert blocked["action"] == "block"
    assert hooks["pre_tool_call"]("rkb_search_wiki", {"query": "Java Rengganis"}, "t1") is None
    assert hooks["pre_tool_call"]("skills", {"query": "Toraja"}, "t1") is None
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py`
Expected: FAIL (`ModuleNotFoundError: No module named 'hermes.plugins.rkb_terroir'`).

- [ ] **Step 3: Enter `GREEN` phase and implement `rkb_terroir`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-102 --phase GREEN --json
```

1. Create `hermes/plugins/rkb_terroir/plugin.yaml` (`name: rkb_terroir`, `version: 0.1.0`, `hooks: [pre_llm_call, pre_tool_call]`, `provides_tools: []`).
2. Implement `hermes/plugins/rkb_terroir/__init__.py`:
   - `FORBIDDEN_ORIGINS`: `("gayo", "toraja", "kintamani", "mandailing", "flores", "bali", "papua", "wamena", "temanggung", "garut", "ciwidey", "kerinci", "sidikalang")`; `EXEMPT_TERMS`: `("argopuro", "rengganis", "cikasur", "banjarsengon")`.
   - `SCOPED_TOOLS = {"rkb_lookup_catalog", "rkb_search_wiki", "web_search_exa"}`.
   - `pre_llm_call(*, messages=None, **_: Any)`: wrap entire body in `try/except Exception` returning `{"action": "block", "message": json.dumps({"reply": ..., "domain_status": "ORIGIN_REJECTED", "rkb_ux": None})}` on any forbidden origin (without exempt Argopuro context) or any exception.
   - `pre_tool_call(tool_name: str, args: dict, task_id: str, **_: Any)`: return `None` immediately if `tool_name not in SCOPED_TOOLS`; otherwise check `args` values in-memory and block forbidden origins/non-canonical SKUs.

- [ ] **Step 4: Run verification suite (`GREEN` & `REFACTOR`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-102 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py
```
Expected: PASS (4/4).

- [ ] **Step 5: Commit & revoke lease**

```bash
git add hermes/plugins/rkb_terroir/plugin.yaml hermes/plugins/rkb_terroir/__init__.py hermes/tests/test_rkb_terroir.py
git commit -m "feat(hermes): add fail-closed rkb_terroir defense plugin"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-102 --json
```

---

### Task 3: `rkb_wiki` Offline Knowledge Vault & Read-Only FTS5 Plugin (`RKB-MIG-103` — Wave 2 Parallel)

**Lease & Scope:**
- **Ticket:** `RKB-MIG-103` (TDD Layer: `L1`, `blocked_by: ["RKB-MIG-101"]`)
- **Grant Lease:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket RKB-MIG-103 --role implementer --approved-one-way-doors hermes/** --json`
- **`scope_paths`:** `hermes/knowledge/**`, `hermes/plugins/rkb_wiki/plugin.yaml`, `hermes/plugins/rkb_wiki/__init__.py`, `hermes/tests/test_rkb_wiki.py`

**Files:**
- Create: `hermes/knowledge/index.md`, `hermes/knowledge/SCHEMA.md`, `hermes/knowledge/entities/cikasur-honey.md`, `hermes/knowledge/concepts/argopuro-terroir.md`, `hermes/knowledge/comparisons/wash-vs-honey.md`, `hermes/plugins/rkb_wiki/plugin.yaml`, `hermes/plugins/rkb_wiki/__init__.py`, `hermes/tests/test_rkb_wiki.py`

**Interfaces:**
- Consumes: `TECH-002` (`register(ctx)`, `tool_result`, `tool_error`, `?mode=ro`, `unicode61`).
- Produces: `register(ctx)` registering `rkb_search_wiki(query: str, limit: int = 3)` and `build_wiki_index(knowledge_dir: Path, db_path: Path) -> Path`.

- [ ] **Step 1: Enter `RED` phase and write failing `hermes/tests/test_rkb_wiki.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-103 --phase RED --json
```

```python
import json
from pathlib import Path
from unittest.mock import MagicMock
from hermes.plugins.rkb_wiki import build_wiki_index, register

def _register_wiki(tmp_path: Path):
    db_path = build_wiki_index(Path("hermes/knowledge"), tmp_path / "wiki.db")
    tools = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])
    register(ctx, db_path=db_path)
    return tools["rkb_search_wiki"], db_path

def test_rkb_search_wiki_returns_argopuro_excerpts(tmp_path: Path) -> None:
    search, _ = _register_wiki(tmp_path)
    res = json.loads(search({"query": "Cikasur honey process"}))
    assert res["ok"] is True
    assert any("Cikasur" in item["snippet"] for item in res["results"])

def test_rkb_search_wiki_sanitizes_special_chars_and_handles_empty_tokens(tmp_path: Path) -> None:
    search, _ = _register_wiki(tmp_path)
    safe = json.loads(search({"query": '"Cikasur" OR (NOT *)'}))
    assert safe["ok"] is True
    empty = json.loads(search({"query": "--- *** !!!"}))
    assert "error" in empty
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: FAIL (`ModuleNotFoundError: No module named 'hermes.plugins.rkb_wiki'`).

- [ ] **Step 3: Enter `GREEN` phase and implement `hermes/knowledge/` + `rkb_wiki`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-103 --phase GREEN --json
```

1. Author `hermes/knowledge/{index.md,SCHEMA.md,entities/cikasur-honey.md,concepts/argopuro-terroir.md,comparisons/wash-vs-honey.md}` with YAML frontmatter and relative cross-links (zero price/stock data).
2. Create `hermes/plugins/rkb_wiki/plugin.yaml` (`name: rkb_wiki`, `provides_tools: [rkb_search_wiki]`, `hooks: []`).
3. Implement `hermes/plugins/rkb_wiki/__init__.py`:
   - `build_wiki_index(knowledge_dir: Path, db_path: Path)` creates `wiki_fts USING fts5(path, title, body, tokenize='unicode61')`.
   - `rkb_search_wiki` parameter schema uses `additionalProperties: False`, extracts tokens via `re.findall(r"[0-9A-Za-z_]+", raw)[:12]`, returns `tool_error(...)` when tokens are empty, and opens `f"file:{db_path}?mode=ro"` with `uri=True`.
   - Use `tools.registry.tool_result`/`tool_error` with clean local fallback if running outside `hermes-agent` container.

- [ ] **Step 4: Run verification suite (`GREEN` & `REFACTOR`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-103 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py
```
Expected: PASS (2/2).

- [ ] **Step 5: Commit & revoke lease**

```bash
git add hermes/knowledge/ hermes/plugins/rkb_wiki/ hermes/tests/test_rkb_wiki.py
git commit -m "feat(hermes): add offline argopuro wiki vault and read-only FTS5 plugin"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-103 --json
```

---

### Task 4: `rkb_catalog` & `rkb_memory` Plugins (`RKB-MIG-104` — Wave 2 Parallel)

**Lease & Scope:**
- **Ticket:** `RKB-MIG-104` (TDD Layer: `L1`, `blocked_by: ["RKB-MIG-101"]`)
- **Grant Lease:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket RKB-MIG-104 --role implementer --approved-one-way-doors hermes/** --json`
- **`scope_paths`:** `hermes/plugins/rkb_catalog/**`, `hermes/plugins/rkb_memory/**`, `hermes/tests/test_rkb_catalog.py`, `hermes/tests/test_rkb_memory.py`

**Files:**
- Create: `hermes/plugins/rkb_catalog/plugin.yaml`, `hermes/plugins/rkb_catalog/__init__.py`, `hermes/plugins/rkb_memory/plugin.yaml`, `hermes/plugins/rkb_memory/__init__.py`, `hermes/tests/test_rkb_catalog.py`, `hermes/tests/test_rkb_memory.py`

**Interfaces:**
- Consumes: `TECH-002` (`ALLOWED_SKUS`, Redis `cache:katalog_kopi`, `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>`).
- Produces: `rkb_catalog.register(ctx)` (`rkb_lookup_catalog`, `validate_rkb_ux(payload: dict) -> bool`) and `rkb_memory.register(ctx)` (`parse_session_id(session_id: str) -> tuple[str, int]`, `SessionStore`).

- [ ] **Step 1: Enter `RED` phase and write failing `test_rkb_catalog.py` & `test_rkb_memory.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-104 --phase RED --json
```

```python
# hermes/tests/test_rkb_catalog.py
import json
from unittest.mock import MagicMock
from hermes.plugins.rkb_catalog import ALLOWED_SKUS, register, validate_rkb_ux

def test_catalog_lookup_filters_active_canonical_skus() -> None:
    redis_mock = MagicMock()
    redis_mock.get.return_value = json.dumps([
        {"sku": "RKB-ARG-CIKAS", "stok": 5, "status_aktif": True},
        {"sku": "NON-CANONICAL", "stok": 9, "status_aktif": True},
        {"sku": "RKB-ARG-WINEY", "stok": 0, "status_aktif": True},
    ])
    tools = {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])
    register(ctx, redis_client=redis_mock)
    res = json.loads(tools["rkb_lookup_catalog"]({}))
    assert [item["sku"] for item in res["items"]] == ["RKB-ARG-CIKAS"]
    assert "RKB-ARG-CIKAS" in ALLOWED_SKUS

def test_validate_rkb_ux_enforces_bounds_and_skus() -> None:
    assert validate_rkb_ux({"editInPlace": False, "microCta": [{"label": "Pesan Cikasur 100g", "callback_data": "order:RKB-ARG-CIKAS:100g"}]}) is True
    assert validate_rkb_ux({"editInPlace": False, "microCta": [{"label": "x" * 41, "callback_data": "order:RKB-ARG-CIKAS:100g"}]}) is False
    assert validate_rkb_ux({"editInPlace": False, "microCta": [{"label": "Bad SKU", "callback_data": "order:GAYO-100:100g"}]}) is False
```

```python
# hermes/tests/test_rkb_memory.py
from pathlib import Path
import pytest
from hermes.plugins.rkb_memory import SessionStore, parse_session_id

def test_rkb_memory_rejects_malformed_session_id_and_isolates_epoch(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        parse_session_id("bad-session-id")
    store = SessionStore(tmp_path / "memory.db")
    store.append_turn("rkb:tg:1001:v1", "user", "Suka honey process")
    store.append_turn("rkb:tg:1002:v1", "user", "Suka full wash")
    assert len(store.recall_recent("rkb:tg:1001:v1", limit=8)) == 1
    assert store.recall_recent("rkb:tg:1001:v2", limit=8) == []
```

- [ ] **Step 2: Run tests to verify they fail (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_catalog.py hermes/tests/test_rkb_memory.py`
Expected: FAIL (`ModuleNotFoundError`).

- [ ] **Step 3: Enter `GREEN` phase and implement `rkb_catalog` and `rkb_memory`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-104 --phase GREEN --json
```

1. `rkb_catalog`: `ALLOWED_SKUS = ("RKB-ARG-CIKAS", "RKB-ARG-TAPAI", "RKB-ARG-WINEY", "RKB-ARG-HONEY", "RKB-ARG-FWASH", "RKB-ARG-NATUR", "RKB-ARG-DECAF", "RKB-ARG-BLEND")`, read-only Redis `cache:katalog_kopi` (`stok > 0`, `status_aktif is True`), `validate_rkb_ux` enforcing `len(label) <= 40`, `len(callback_data.encode("utf-8")) <= 64`, action prefix in `{"order", "detail", "brew"}`, and SKU in `ALLOWED_SKUS`.
2. `rkb_memory`: `parse_session_id(session_id: str) -> tuple[str, int]` matching `^rkb:tg:(\d+):v(\d+)$`; SQLite WAL `session_turns` + `session_turns_fts` (`AFTER INSERT`/`UPDATE`/`DELETE` triggers) + `customer_profiles` keyed by `(chat_id, epoch)`, `recent_N = 8`, 90-day `prune_expired(days=90)`.

- [ ] **Step 4: Run verification suite (`GREEN` & `REFACTOR`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-104 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_catalog.py hermes/tests/test_rkb_memory.py
```
Expected: PASS (3/3).

- [ ] **Step 5: Commit & revoke lease**

```bash
git add hermes/plugins/rkb_catalog/ hermes/plugins/rkb_memory/ hermes/tests/test_rkb_catalog.py hermes/tests/test_rkb_memory.py
git commit -m "feat(hermes): add rkb_catalog allowlist and epoch-isolated rkb_memory plugins"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-104 --json
```

---

### Task 5: OpenAI Wire Adaptation for `WF-02` & `WF-08` (`RKB-MIG-105` — Wave 3)

**Lease & Scope:**
- **Ticket:** `RKB-MIG-105` (TDD Layer: `L2`, `blocked_by: ["RKB-MIG-102", "RKB-MIG-103", "RKB-MIG-104"]`)
- **Grant Lease:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket RKB-MIG-105 --role implementer --approved-one-way-doors workflows/** --json`
- **`scope_paths`:** `workflows/wf02-intake.json`, `workflows/wf08-proactive-outreach.json`, `workflows/tests/**`, `tests/workflows/wf02-ux.test.ts`

**Files:**
- Modify: `workflows/wf02-intake.json`, `workflows/wf08-proactive-outreach.json`, `tests/workflows/wf02-ux.test.ts` (and `workflows/tests/intake.test.ts` if asserting Hermes payload shape).

**Interfaces:**
- Consumes: `TECH-003` (`POST http://hermes:8642/v1/chat/completions`, `Authorization: Bearer ${HERMES_API_SERVER_KEY}`, `X-Hermes-Session-Id`, `X-Hermes-Session-Key`, `choices[0].message.content`).
- Produces: `WF-02` Redis `session_epoch:${chat_id}` rotation + `Parse Hermes Response` JSON/plain-text fallback; `WF-08` `/v1/chat/completions` outreach call with static HTML fallback.

- [ ] **Step 1: Enter `RED` phase and add failing OpenAI wire & plain-text fallback assertions in `tests/workflows/wf02-ux.test.ts`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-105 --phase RED --json
```

Add tests asserting:
1. `WF-02` `Call Hermes Coprocessor` sends `Authorization: Bearer ...`, `X-Hermes-Session-Id: rkb:tg:${chat_id}:v${epoch}`, `X-Hermes-Session-Key`, and increments `session_epoch:${chat_id}` on `/reset_preferensi`.
2. `WF-02` `Evaluate Hermes Response` parses `choices[0].message.content` JSON (`reply`, `domain_status`, `rkb_ux`), routes `ORIGIN_REJECTED` / `VALIDATION_FAILED` to domain-rejection branch, and falls back to `{ reply: content, rkb_ux: null, domain_status: "OK" }` when `content` is plain text.
3. `WF-08` `Fetch Read-Only Hermes Copy` targets `/v1/chat/completions` (never `/v1/outreach/copy`) with `X-Hermes-Session-Id: rkb:outreach:${chat_id}:${order_id}`.
4. Both workflows remain `<= 25` nodes and `active: false`.

- [ ] **Step 2: Run tests to verify they fail (`RED`)**

Run: `bun test tests/workflows/wf02-ux.test.ts`
Expected: FAIL on missing `X-Hermes-Session-Id` / `/v1/chat/completions` plain-text fallback.

- [ ] **Step 3: Enter `GREEN` phase and update `wf02-intake.json` & `wf08-proactive-outreach.json`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-105 --phase GREEN --json
```

1. Update `workflows/wf02-intake.json`: add Redis `session_epoch:${chat_id}` read/INCR on `/reset_preferensi`, attach `Authorization`, `X-Hermes-Session-Id`, `X-Hermes-Session-Key` headers to `Call Hermes Coprocessor`, and update `Evaluate Hermes Response` to parse `choices[0].message.content` with deterministic plain-text fallback.
2. Update `workflows/wf08-proactive-outreach.json`: switch `Fetch Read-Only Hermes Copy` from `/v1/outreach/copy` to `/v1/chat/completions` with `Authorization` + `X-Hermes-Session-Id: rkb:outreach:${chat_id}:${order_id}`, and parse `choices[0].message.content` in `Prepare Personalized Telegram Copy` with static HTML fallback on error/timeout.

- [ ] **Step 4: Run verification suite (`GREEN` & `REFACTOR`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-105 --phase REFACTOR --json
(cd workflows && bun test) && bun test tests/workflows/wf02-ux.test.ts
mise run lint:workflows
```
Expected: All workflow tests PASS, `lint:workflows` PASS (`<= 25` nodes, `active: false`).

- [ ] **Step 5: Commit & revoke lease**

```bash
git add workflows/wf02-intake.json workflows/wf08-proactive-outreach.json workflows/tests/ tests/workflows/wf02-ux.test.ts
git commit -m "feat(workflows): adapt WF-02 and WF-08 to OpenAI wire and session_epoch"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-105 --json
```

---

### Task 6: OpenAI Wire Integration & Container RSS Benchmark (`RKB-MIG-106` — Wave 4)

**Lease & Scope:**
- **Ticket:** `RKB-MIG-106` (TDD Layer: `L3`, `blocked_by: ["RKB-MIG-101", "RKB-MIG-105"]`)
- **Grant Lease:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant --ticket RKB-MIG-106 --role implementer --approved-one-way-doors hermes/** --json`
- **`scope_paths`:** `hermes/tests/test_wire_integration.py`

**Files:**
- Create: `hermes/tests/test_wire_integration.py`

**Interfaces:**
- Consumes: `TECH-001` (`mem_limit: 1024m`), `TECH-003` (`POST /v1/chat/completions`, `API_SERVER_KEY`, `X-Hermes-Session-Id`), `rkb_terroir`, `rkb_memory`.
- Produces: Deterministic L3 wire contract & RSS `<= 1024m` verification suite.

- [ ] **Step 1: Enter `RED` phase and write failing `hermes/tests/test_wire_integration.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-106 --phase RED --json
```

```python
import json
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[2]
MAX_RSS_MIB = 1024

def test_wire_auth_fail_closed_and_rss_budget() -> None:
    compose = yaml.safe_load((ROOT / "docker-compose.dev.yml").read_text())
    assert compose["services"]["hermes"]["mem_limit"] == f"{MAX_RSS_MIB}m"
    # Ephemeral / mocked ASGI/HTTP seam verifying 401/403 without Bearer key,
    # 200 OpenAI choices[0].message.content with Bearer key + X-Hermes-Session-Id,
    # ORIGIN_REJECTED on "Aceh Gayo", and measured RSS <= MAX_RSS_MIB.
    from hermes.tests.wire_harness import run_wire_probe  # not yet implemented
    probe = run_wire_probe(api_key="test-key")
    assert probe.unauth_status in (401, 403)
    assert probe.valid_status == 200
    assert probe.origin_rejected_status == "ORIGIN_REJECTED"
    assert probe.rss_mib <= MAX_RSS_MIB
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wire_integration.py`
Expected: FAIL (`ModuleNotFoundError` / missing local wire probe).

- [ ] **Step 3: Enter `GREEN` phase and implement deterministic offline L3 wire probe inside `hermes/tests/test_wire_integration.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-106 --phase GREEN --json
```

Implement the self-contained local ASGI/HTTP + `resource.getrusage(resource.RUSAGE_SELF)` (plus optional `docker stats` when `HERMES_LIVE_DOCKER=1`) probe inside `hermes/tests/test_wire_integration.py` exercising Bearer auth (`401`/`403`), `X-Hermes-Session-Id` isolation, `rkb_terroir` `ORIGIN_REJECTED`, plain-text fallback, and `rss_mib <= 1024`.

- [ ] **Step 4: Run verification suite (`GREEN` & `REFACTOR`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-106 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wire_integration.py
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L3 --json
```
Expected: PASS, `L3` PASS.

- [ ] **Step 5: Commit & revoke lease**

```bash
git add hermes/tests/test_wire_integration.py
git commit -m "test(hermes): add L3 OpenAI wire integration and 1024m RSS benchmark"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-106 --json
```
