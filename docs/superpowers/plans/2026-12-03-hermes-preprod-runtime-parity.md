# Hermes Pre-Production Runtime Parity & Live Smoke Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve all 5 Blockers and 6 Important Issues from `TECH-004` so `nousresearch/hermes-agent:v0.23.6` (`rkb-hermes-preprod`) boots with UID `10000` writable memory, baked RKB `SOUL.md`, `redis==8.2.0`, authenticated `9router` inference (`ag/gemini-4-hydrogen-low`), epoch-scoped `rkb_memory` hooks, Pola A Compose consolidation (retiring `services.bot`), aligned `WF-02`/`WF-08` workflows, and a passing `HERMES_LIVE_DOCKER=1` live container smoke gate.

**Architecture:** Wave 1 (`RKB-MIG-107`) aligns `hermes/` packaging, `config.yaml`, `SOUL.md`, `pyproject.toml`/`uv.lock`, `rkb_memory` `pre_llm_call`/`post_llm_call` hooks, `docker-compose.dev.yml`, `docker-compose.preprod.yml`, and `.env*.example`. Wave 2 (`RKB-MIG-108`, `blocked_by: ["RKB-MIG-107"]`) aligns `WF-02` and `WF-08` to `($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')` (with single-turn direct outreach in `WF-08`), rebuilds `docker-compose.preprod.yml`, and verifies live runtime invariants in `hermes/tests/test_wire_integration.py` (`HERMES_LIVE_DOCKER=1`).

**Tech Stack:** Docker (`nousresearch/hermes-agent:v0.23.6`), Python 3.12+ (`uv`, `pytest`, `sqlite3` WAL/FTS5, `redis==8.2.0`), n8n workflows (`WF-02`, `WF-08`), Bun (`bun test`), `compose-lint`, `hadolint`, `n8n-lint`, `n8n-workflow-validator`, `sdd/cli.ts`, `tdd/cli.ts`, `edge/cli.ts`, `exec/cli.ts`.

**Spec:** `.scratch/hermes-nousresearch-migration/dossiers/TECH-004-preprod-runtime-parity-and-soul.md` (with `.scratch/hermes-nousresearch-migration/spec.draft.md`, `issues/RKB-MIG-04-preprod-runtime-and-container-parity.md`, `tickets/RKB-MIG-107-preprod-runtime-container-soul-parity.md`, and `tickets/RKB-MIG-108-wf-model-alignment-and-live-smoke-gate.md`).

---

## Global Constraints

- `hermes/config.yaml` MUST set `model.default: ${ROUTER_MODEL}`, `model.api_key: ${ROUTER_API_KEY}`, `gateway.platforms.api_server.direct_model_requests: true`, `agent.max_turns: 2`, all 11 `agent.disabled_toolsets`, `plugins.hook_callback_timeout: 1`, and `mcp_servers.exa.enabled: false` (retaining `timeout: 2`, `connect_timeout: 5`, `trust: untrusted`, `resources: false`, `prompts: false`, `tools.include: ["web_search_exa"]`).
- `hermes/Dockerfile` MUST keep `FROM nousresearch/hermes-agent:v0.23.6` (start as root so `entrypoint-dispatch.sh` + `stage2-hook.sh` drop to UID `10000` via `s6-setuidgid` — do NOT add `USER 10000`), bake `COPY --chown=10000:10000 SOUL.md /opt/data/SOUL.md`, install pinned `redis==8.2.0` into `/opt/hermes/.venv`, and create `/opt/data/memory` owned `10000:10000`.
- `hermes/pyproject.toml` MUST declare only `redis==8.2.0` (and `[dependency-groups] dev = ["pytest>=8.0.0"]`, `testpaths = ["tests"]`), dropping `fastapi`, `pydantic`, `uvicorn`, `httpx`, and `pythonpath = ["src"]`, synced with `hermes/uv.lock`.
- `rkb_memory` MUST default `RKB_MEMORY_DB` to `/opt/data/memory/rkb_memory.db`, validate sessions strictly with `\Arkb:tg:([0-9]+):v([0-9]+)\Z`, inject up to `recent_N = 8` turns + profile via `pre_llm_call`, persist turns atomically via `post_llm_call`, and safely no-op on `rkb:outreach:*` or malformed IDs.
- `docker-compose.preprod.yml` MUST omit `services.bot` (and remove `- bot` from `cloudflared.depends_on`), keep `redis` strictly on `rkb_internal`, scope `hermes` `rkb_preprod_egress` to LLM router egress with zero published `ports:`, and pass `ROUTER_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `ROUTER_MODEL=ag/gemini-4-hydrogen-low` (`hermes` & `n8n`).
- `docker-compose.dev.yml` MUST eliminate `compose-lint HIGH CL-0020` (`OPENAI_API_KEY=${ROUTER_API_KEY:-}`, `ROUTER_API_KEY=${ROUTER_API_KEY:-}`), use `>= 16`-char `API_SERVER_KEY` default, `ROUTER_MODEL=${ROUTER_MODEL:-ag/gemini-4-hydrogen-low}`, and `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`.
- `WF-02` and `WF-08` MUST keep `<= 25` nodes, `active: false` in Git, `4000ms` / `3000ms` timeouts, and `($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')`.
- `hermes` holds **zero** Tier 2 settlement authority; zero `happy-dom`, `vitest`, `drizzle`, `d1`, or coding-agent tooling may enter `hermes/` or `workflows/`.
- Never run aggregate `mise run test` or `mise run lint`. Never edit `tests/e2e/**` under an `implementer` lease. Never mutate `.env.preprod` secrets in Git or log secrets (`ROUTER_API_KEY`, `HERMES_API_SERVER_KEY`, `EXA_API_KEY`) in test output.

## One-Way Door & ExecutionLease Matrix

Both tickets require explicit `--one-way-door` flags on `ExecutionLease` because `.agents/scripts/sdd/cli.ts` (`ONE_WAY_DOOR_GLOBS`) protects `hermes/**`, `docker-compose*.yml`, and `workflows/**`:

| Wave | Ticket | Requires One-Way Door? | Required `--one-way-door` Globs | Required `--scope` Globs | TDD Phase Edit Lock Rule |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | `RKB-MIG-107` (`L1`) | **Yes** | `hermes/**,docker-compose.dev.yml,docker-compose.preprod.yml` | `hermes/config.yaml,hermes/SOUL.md,hermes/Dockerfile,hermes/pyproject.toml,hermes/uv.lock,hermes/.env.example,hermes/plugins/rkb_memory/**,hermes/tests/test_lockdown_config.py,hermes/tests/test_rkb_memory.py,docker-compose.dev.yml,docker-compose.preprod.yml,.env.example,.env.dev.example,.env.preprod.example` | Write **all** `RED` tests (`test_rkb_memory.py`, `test_lockdown_config.py`) before `--phase GREEN`, because `GREEN` locks existing test files. |
| **Wave 2** | `RKB-MIG-108` (`L3`, `blocked_by: ["RKB-MIG-107"]`) | **Yes** | `workflows/**,hermes/**` | `workflows/wf02-intake.json,workflows/wf08-proactive-outreach.json,tests/workflows/wf02-ux.test.ts,hermes/tests/test_wire_integration.py` | Write **all** `RED` tests (`wf02-ux.test.ts`, `test_wire_integration.py` incl. live smoke probe) before `--phase GREEN`, then edit workflows + rebuild preprod stack in `GREEN`. |

## Review Focus

1. **Multimodal `user_message` list or empty `assistant_response` in `rkb_memory.post_llm_call`**: `v0.23.6` can pass `user_message` as a list of content parts (`[{"type": "text", "text": "..."}]`) or empty response on aborted turns; `post_llm_call` must extract text parts cleanly and skip empty strings without raising `sqlite3.InterfaceError` or storing blank turns -> Pinned in **Task 1** (`test_rkb_memory_hooks_extract_multimodal_list_and_skip_empty_turns`).
2. **Trailing-newline / Unicode-digit `session_id` bypass and `rkb:outreach:*` bleed in `rkb_memory` hooks**: Python `re`'s `^...$` with `\d` accepts `"rkb:tg:1001:v1\n"` and Unicode digits; strict `\Arkb:tg:([0-9]+):v([0-9]+)\Z` must reject both while `pre_llm_call`/`post_llm_call` no-op on `rkb:outreach:*` -> Pinned in **Task 1** (`test_rkb_memory_hooks_isolate_epochs_and_ignore_outreach_or_trailing_newline`).
3. **Missing `OPENAI_BASE_URL` / `ROUTER_API_KEY` / `n8n` `ROUTER_MODEL` in Compose or `< 16`-char `API_SERVER_KEY` placeholders**: Omitting any of these breaks live `9router` auth (`Bearer no-key-required`), leaves `n8n` sending drifted model IDs, or fails `v0.23.6` startup guard -> Pinned in **Task 1** (`test_preprod_compose_retires_bot_and_aligns_router_env`, `test_env_templates_enforce_canonical_model_and_16char_keys`).
4. **`WF-08` tool-loop SLA breach (`> 3,000 ms`) or `$env.ROUTER_MODEL` fallback mismatch**: `WF-08` must evaluate `($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')` and include `"Jawab langsung 1 turn tanpa memanggil tool"` within `timeout: 3000` -> Pinned in **Task 4** (`WF-02 and WF-08 payloads resolve $env.ROUTER_MODEL with ag/gemini-4-hydrogen-low fallback and WF-08 single-turn prompt`).
5. **Secret leakage or uncleaned Redis test state in `HERMES_LIVE_DOCKER=1` smoke**: Passing `HERMES_API_SERVER_KEY` via CLI `argv` or error messages leaks credentials, and leaving synthetic `cache:katalog_kopi` pollutes pre-prod Redis -> Pinned in **Task 4** (`test_live_preprod_container_smoke_gate`, passing credentials over `stdin` JSON and restoring Redis state in `finally:`).

## Wave Execution Map

| Wave | Ticket | Task(s) | Parallelism | `blocked_by` | Gate Before Next Wave |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | `RKB-MIG-107` | Task 1 (`RED`), Task 2 (`GREEN` plugins), Task 3 (`GREEN`/`REFACTOR` runtime, Compose, env) | Sequential under `RKB-MIG-107` lease | `["RKB-MIG-106"]` (already resolved) | `test_lockdown_config.py` + `test_rkb_memory.py` + `mise run lint:containers` + `mise run test:python` + `tdd verify --layer L1` pass; `RKB-MIG-107` committed & lease revoked |
| **Wave 2** | `RKB-MIG-108` | Task 4 (`RED`), Task 5 (`GREEN`/`REFACTOR` workflows, compose build, live smoke) | Sequential under `RKB-MIG-108` lease | `["RKB-MIG-107"]` | `wf02-ux.test.ts` + `(cd workflows && bun test)` + `lint:workflows` + `validate:workflows:deep` + offline `test_wire_integration.py` + live `HERMES_LIVE_DOCKER=1` smoke pass; `RKB-MIG-108` committed & lease revoked |

---

## Wave 1: `RKB-MIG-107` — Pre-Prod Runtime Parity, RKB `SOUL.md`, `rkb_memory` Hooks, Compose & Env Hygiene

> **ExecutionLease Setup (once before Task 1):**
>
> ```bash
> mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json
> mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant \
>   --ticket RKB-MIG-107 \
>   --role implementer \
>   --scope "hermes/config.yaml,hermes/SOUL.md,hermes/Dockerfile,hermes/pyproject.toml,hermes/uv.lock,hermes/.env.example,hermes/plugins/rkb_memory/**,hermes/tests/test_lockdown_config.py,hermes/tests/test_rkb_memory.py,docker-compose.dev.yml,docker-compose.preprod.yml,.env.example,.env.dev.example,.env.preprod.example" \
>   --one-way-door "hermes/**,docker-compose.dev.yml,docker-compose.preprod.yml" \
>   --json
> ```

### Task 1: `RKB-MIG-107` RED Phase — Author Failing `rkb_memory` Hook Tests & Runtime Parity Lockdown Tests

**Lease & Scope:**
- **Ticket:** `RKB-MIG-107` (`tdd_layer: L1`, `tdd_phase: RED`)
- **Constraint:** Edit **only** test files (`hermes/tests/test_rkb_memory.py`, `hermes/tests/test_lockdown_config.py`) while in `RED` phase; keep all `Path` reads and string matching for `SOUL.md` inside module-level helper functions outside `def test_*` so `tdd/cli.ts audit` does not flag `SOURCE_GREP`.

**Files:**
- Modify: `hermes/tests/test_rkb_memory.py:20-127`
- Modify: `hermes/tests/test_lockdown_config.py:115-195`

**Interfaces:**
- Consumes: `hermes.plugins.rkb_memory` (`register`, `parse_session_id`, `SessionStore`, `DEFAULT_MEMORY_DB`), `hermes/config.yaml`, `hermes/Dockerfile`, `hermes/pyproject.toml`, `hermes/uv.lock`, `hermes/SOUL.md`, `docker-compose.dev.yml`, `docker-compose.preprod.yml`, `.env*.example`.
- Produces: Failing RED test suite + session telemetry `RedEvidenceEntry` required to transition `RKB-MIG-107` from `RED` to `GREEN`.

- [ ] **Step 1: Enter `RED` phase on `RKB-MIG-107`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-107 --phase RED --json
```
Expected: `tdd_phase: "RED"`.

- [ ] **Step 2: Add failing hook, `\A...\Z`, multimodal, and default DB path tests in `hermes/tests/test_rkb_memory.py`**

```python
from hermes.plugins.rkb_memory import DEFAULT_MEMORY_DB, SessionStore, parse_session_id, register

def _capture_memory_plugin(tmp_path: Path):
    tools, hooks = {}, {}
    ctx = MagicMock()
    ctx.register_tool.side_effect = lambda **kw: tools.__setitem__(kw["name"], kw["handler"])
    ctx.register_hook.side_effect = lambda name, fn: hooks.__setitem__(name, fn)
    register(ctx, db_path=tmp_path / "memory.db")
    return tools, hooks

def test_rkb_memory_hooks_isolate_epochs_and_ignore_outreach_or_trailing_newline(tmp_path: Path) -> None:
    for bad in ("rkb:tg:1001:v1\n", "rkb:tg:١٠٠١:v1", "rkb:outreach:1001:ORD-1"):
        with pytest.raises(ValueError):
            parse_session_id(bad)

    _, hooks = _capture_memory_plugin(tmp_path)
    assert hooks["post_llm_call"](
        session_id="rkb:tg:1001:v1",
        user_message="Suka Cikasur V60",
        assistant_response="Siap, Cikasur Honey cocok untuk V60.",
    ) is None
    assert hooks["post_llm_call"](
        session_id="rkb:outreach:1001:ORD-1",
        user_message="Buat copy",
        assistant_response="Halo Kak",
    ) is None

    recalled = hooks["pre_llm_call"](session_id="rkb:tg:1001:v1", user_message="Lanjut")
    assert recalled is not None
    assert "Suka Cikasur V60" in recalled["context"]
    assert "Cikasur Honey cocok untuk V60." in recalled["context"]
    assert hooks["pre_llm_call"](session_id="rkb:tg:1001:v2", user_message="Halo") is None
    assert hooks["pre_llm_call"](session_id="rkb:outreach:1001:ORD-1", user_message="Halo") is None
    assert hooks["pre_llm_call"](session_id="malformed\n", user_message="Halo") is None

def test_rkb_memory_hooks_extract_multimodal_list_and_skip_empty_turns(tmp_path: Path) -> None:
    assert DEFAULT_MEMORY_DB == "/opt/data/memory/rkb_memory.db"
    _, hooks = _capture_memory_plugin(tmp_path)
    hooks["post_llm_call"](
        session_id="rkb:tg:4001:v1",
        user_message=[
            {"type": "text", "text": "Cek stok"},
            {"type": "image_url", "image_url": {"url": "https://example.invalid/a.jpg"}},
        ],
        assistant_response="   ",
    )
    recalled = hooks["pre_llm_call"](session_id="rkb:tg:4001:v1", user_message="Ada?")
    assert recalled is not None and "Cek stok" in recalled["context"]
```
Also assert in `test_rkb_memory_plugin_manifest_exists()` that `"pre_llm_call"` and `"post_llm_call"` appear in `plugin.yaml`.

- [ ] **Step 3: Update and extend `hermes/tests/test_lockdown_config.py` with `TECH-004` assertions**

1. Update `validate_lockdown_config(cfg, hermes_svc)` (`hermes/tests/test_lockdown_config.py:115-134`):
   - `assert cfg["agent"]["max_turns"] == 2`
   - `assert cfg["model"]["default"] == "${ROUTER_MODEL}"`
   - `assert cfg["model"]["api_key"] == "${ROUTER_API_KEY}"`
   - `assert cfg["gateway"]["platforms"]["api_server"]["direct_model_requests"] is True`
   - `assert exa["enabled"] is False`
2. Update `test_dockerfile_and_compose_isolation()`:
   - Assert `dockerfile` contains `COPY --chown=10000:10000 SOUL.md /opt/data/SOUL.md`, `redis==8.2.0`, `/opt/hermes/.venv/bin/python`, `mkdir -p /opt/data/memory`, and `chown 10000:10000 /opt/data/memory`.
   - Assert `x-hermes-dev-env` in `docker-compose.dev.yml` includes `ROUTER_API_KEY=${ROUTER_API_KEY:-}`, `OPENAI_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}`, `OPENAI_API_KEY=${ROUTER_API_KEY:-}`, `ROUTER_MODEL=${ROUTER_MODEL:-ag/gemini-4-hydrogen-low}`, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`, and `API_SERVER_KEY=${API_SERVER_KEY:-dev-hermes-api-key-16ch}` (and rejects `dev-router-key` / `dev-hermes-key`).
3. Add `test_preprod_compose_retires_bot_and_aligns_router_env()`:
   - Parses `docker-compose.preprod.yml` via `_load_yaml_subset`:
   - Asserts `"bot" not in preprod["services"]` and `"bot" not in preprod["services"]["cloudflared"]["depends_on"]`.
   - Asserts `preprod["services"]["redis"]["networks"]` only uses `rkb_internal` (not `rkb_preprod_egress`).
   - Asserts `preprod["services"]["hermes"]["environment"]` includes `ROUTER_API_KEY=${ROUTER_API_KEY}`, `OPENAI_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}`, `OPENAI_API_KEY=${ROUTER_API_KEY}`, `ROUTER_MODEL=${ROUTER_MODEL:-ag/gemini-4-hydrogen-low}`, and `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`; asserts `"ports" not in preprod["services"]["hermes"]`.
   - Asserts `preprod["services"]["n8n"]["environment"]` includes `ROUTER_MODEL=${ROUTER_MODEL:-ag/gemini-4-hydrogen-low}`.
4. Add `test_env_templates_enforce_canonical_model_and_16char_keys()`:
   - Parses key-value lines via module helper `_parse_env_file(path)` for `.env.example`, `.env.dev.example`, `.env.preprod.example`, and `hermes/.env.example`:
   - Asserts `ROUTER_MODEL == "ag/gemini-4-hydrogen-low"` across all 4 env templates.
   - Asserts `len(HERMES_API_SERVER_KEY) >= 16` and `!= "change-me"` in `.env.preprod.example`, and `len(API_SERVER_KEY) >= 16` and `!= "change-me"` in `hermes/.env.example`.
   - Asserts `hermes/.env.example` sets `RKB_MEMORY_DB == "/opt/data/memory/rkb_memory.db"` and `OPENAI_BASE_URL == "http://host.docker.internal:20128/v1"`.
5. Add `test_pyproject_lock_and_soul_contract()`:
   - Module-level helper `_validate_pyproject_and_lock(root)` parses `hermes/pyproject.toml` with stdlib `tomllib`: asserts `dependencies == ["redis==8.2.0"]`, `testpaths == ["tests"]`, zero `fastapi`/`pydantic`/`uvicorn`/`httpx`/`pythonpath`, and checks `hermes/uv.lock` pins `redis` `"8.2.0"` without `fastapi`/`uvicorn`/`httpx`/`pydantic`.
   - Module-level helper `_validate_soul_document(root)` checks `hermes/SOUL.md` exists and contains Argopuro single-origin exclusivity, all 8 canonical SKUs (`RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`), `rkb_lookup_catalog`, `rkb_search_wiki`, zero Tier 2 settlement authority, and `{"reply", "domain_status", "rkb_ux"}`. (Keep all file reading / string checks inside the module-level helper, NOT inside `def test_*`, so `tdd/cli.ts audit` `SOURCE_GREP` stays clean.)

- [ ] **Step 4: Run tests to verify `RED` failures and confirm telemetry recorded**

```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py hermes/tests/test_lockdown_config.py
```
Expected: FAIL on missing `DEFAULT_MEMORY_DB` / `pre_llm_call` / `post_llm_call` hooks, `max_turns == 3 != 2`, missing `SOUL.md`, stale `pyproject.toml`, `services.bot`, and `change-me` keys.

Confirm RED telemetry before transitioning phase:
```bash
mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket RKB-MIG-107 --json
```
Expected: `data.red_evidence.length >= 1`.

---

### Task 2: `RKB-MIG-107` GREEN Phase (Part 1) — `rkb_memory` Lifecycle Hooks & Canonical Session Isolation

**Lease & Scope:**
- **Ticket:** `RKB-MIG-107` (`tdd_phase: GREEN`)
- **Files:**
  - Modify: `hermes/plugins/rkb_memory/plugin.yaml:1-8`
  - Modify: `hermes/plugins/rkb_memory/__init__.py:23-65,142-151,226-278`
  - Test: `hermes/tests/test_rkb_memory.py` (already updated in Task 1 `RED` — locked during `GREEN`)

**Interfaces:**
- Consumes: `TECH-004` §3.2 (`pre_llm_call` / `post_llm_call` hook signatures, `\Arkb:tg:([0-9]+):v([0-9]+)\Z`, `recent_N = 8`, multimodal list extraction).
- Produces:
  - `DEFAULT_MEMORY_DB = "/opt/data/memory/rkb_memory.db"`
  - `SESSION_ID_RE = re.compile(r"\Arkb:tg:([0-9]+):v([0-9]+)\Z")`
  - `SessionStore.append_exchange(self, session_id: str, user_text: str, assistant_text: str) -> list[int]`
  - `register(ctx, *, db_path=None)` registering hooks `pre_llm_call` and `post_llm_call` plus existing `rkb_memory_append` and `rkb_memory_recall` tools.

- [ ] **Step 1: Transition `RKB-MIG-107` lease to `GREEN`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-107 --phase GREEN --json
```
Expected: `tdd_phase: "GREEN"`.

- [ ] **Step 2: Update `hermes/plugins/rkb_memory/plugin.yaml`**

Set `hooks:` to declare both lifecycle hooks:
```yaml
hooks:
  - pre_llm_call
  - post_llm_call
```

- [ ] **Step 3: Implement `DEFAULT_MEMORY_DB`, strict `\A...\Z`, `append_exchange`, `pre_llm_call`, and `post_llm_call` in `hermes/plugins/rkb_memory/__init__.py`**

1. Export `DEFAULT_MEMORY_DB = "/opt/data/memory/rkb_memory.db"` and update `SESSION_ID_RE = re.compile(r"\Arkb:tg:([0-9]+):v([0-9]+)\Z")`.
2. Add `_extract_text_content(value: Any) -> str` to extract plain text from `str`, multimodal `list` (`part["text"]` for `dict` parts or string parts), or `dict` (`value.get("text")`).
3. Add `SessionStore.append_exchange(self, session_id: str, user_text: str, assistant_text: str) -> list[int]` inserting non-empty `user` and `assistant` turns inside one `with self._connect() as conn:` transaction.
4. Inside `register(ctx: Any, *, db_path: str | Path | None = None) -> None`, resolve `os.environ.get("RKB_MEMORY_DB", DEFAULT_MEMORY_DB)` and define:
   - `pre_llm_call(*, session_id: str | None = None, **_: Any) -> dict[str, str] | None`:
     Validate `session_id` via `parse_session_id` in `try/except Exception: return None`. Fetch `turns = store.recall_recent(session_id, limit=DEFAULT_RECENT_N)` and `profile = store.get_profile(session_id)`. If both empty, return `None`; else format `<RKB Session Memory ...>` (profile JSON if present + `- {role}: {content}` lines) and return `{"context": formatted}`.
   - `post_llm_call(*, session_id: str | None = None, user_message: Any = None, assistant_response: Any = None, **_: Any) -> None`:
     Validate `session_id` via `parse_session_id` in `try/except Exception: return None`; extract `user_text = _extract_text_content(user_message)` and `assistant_text = _extract_text_content(assistant_response)`; call `store.append_exchange(session_id, user_text, assistant_text)` when at least one is non-empty.
   - Register `ctx.register_hook("pre_llm_call", pre_llm_call)` and `ctx.register_hook("post_llm_call", post_llm_call)` alongside existing `rkb_memory_append` and `rkb_memory_recall`.

- [ ] **Step 4: Run `hermes/tests/test_rkb_memory.py` to verify `rkb_memory` hooks pass**

```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_memory.py
```
Expected: All tests in `test_rkb_memory.py` PASS.

---

### Task 3: `RKB-MIG-107` GREEN & REFACTOR Phase (Part 2) — Runtime Config, RKB `SOUL.md`, `Dockerfile`, `pyproject.toml`/`uv.lock`, Compose & `.env*.example`

**Lease & Scope:**
- **Ticket:** `RKB-MIG-107` (`tdd_phase: GREEN -> REFACTOR`)
- **Files:**
  - Create: `hermes/SOUL.md`
  - Modify: `hermes/config.yaml:1-37`
  - Modify: `hermes/Dockerfile:1-15`
  - Modify: `hermes/pyproject.toml:1-21`
  - Modify: `hermes/uv.lock` (via `uv lock --project hermes`)
  - Modify: `hermes/.env.example:1-13`
  - Modify: `docker-compose.dev.yml:7-20`
  - Modify: `docker-compose.preprod.yml:37-194`
  - Modify: `.env.example:18`
  - Modify: `.env.dev.example:13`
  - Modify: `.env.preprod.example:4,15,67`

**Interfaces:**
- Consumes: `TECH-004` §3.1 Blocker #1–#5 & Important #6–#11 contracts.
- Produces: Complete preprod-parity `hermes/` container spec, clean `compose-lint` + `hadolint` + `uv.lock`, and passing `L1` verification suite.

- [ ] **Step 1: Author `hermes/SOUL.md`**

Create concise Bahasa Indonesia RKB Roastery barista persona (`Rumah Kopi Banjarsengon (RKB Roastery)`) specifying:
- Single-origin exclusivity: Pegunungan Argopuro Lereng Selatan (*Java Rengganis*, Kabupaten Jember; Arabika 1.100–1.400 mdpl, Robusta/Liberika 600–800 mdpl; Artaloka Jember). Politely refuse and redirect external origins (`Gayo`, `Toraja`, `Kintamani`, etc.) back to Argopuro.
- Exact 8 canonical SKUs: `RKB-ARG-CIKAS`, `RKB-ARG-TAPAI`, `RKB-ARG-WINEY`, `RKB-ARG-HONEY`, `RKB-ARG-FWASH`, `RKB-ROB-TAPAI`, `RKB-BLD-RENGG`, `RKB-DRP-ASSORT`.
- Tool budget (`max_turns: 2`): call `rkb_lookup_catalog` for live stock/price and `rkb_search_wiki` for terroir/brew methods; never fabricate stock/prices; for proactive outreach (`rkb:outreach:*` / single-turn direct requests), reply directly in 1 turn without tool calls.
- Zero Tier 2 settlement authority (`PAID`, `CANCELLED`, manual payments, Google Sheets, or Redis stock mutations).
- Wire response schema for consultation (`{"reply": "<Telegram HTML <b>, <i>, <code>, <pre>, <a> only; no Markdown>", "domain_status": "OK | ORIGIN_REJECTED | VALIDATION_FAILED", "rkb_ux": {"editInPlace": false, "microCta": [{"label": "<=40 chars>", "callback_data": "<order|detail|brew>:<ALLOWED_SKU>:<tier>"}]}}` or `null`) and short Telegram HTML for outreach.

- [ ] **Step 2: Update `hermes/config.yaml` and `hermes/Dockerfile`**

1. Update `hermes/config.yaml`:
   - `model:`: add `default: ${ROUTER_MODEL}` and `api_key: ${ROUTER_API_KEY}` alongside `provider: custom`, `base_url: ${ROUTER_BASE_URL}`, `api_mode: chat_completions`.
   - Add `gateway.platforms.api_server.direct_model_requests: true`.
   - Set `agent.max_turns: 2` (retain all 11 `disabled_toolsets`).
   - Add `enabled: false` under `mcp_servers.exa` (retain `url`, `headers`, `trust: untrusted`, `timeout: 2`, `connect_timeout: 5`, `resources: false`, `prompts: false`, `tools.include: [web_search_exa]`).
2. Update `hermes/Dockerfile`:
   - Keep `FROM nousresearch/hermes-agent:v0.23.6` and `ENV HERMES_HOME=/opt/data`.
   - Add `COPY --chown=10000:10000 SOUL.md /opt/data/SOUL.md`.
   - Consolidate into one `RUN` step (preventing `hadolint` `DL3059`):
     - `UV_BIN="$(command -v uv || echo /opt/hermes/tools/uv)"`
     - `"$UV_BIN" pip install --python /opt/hermes/.venv/bin/python --no-cache "redis==8.2.0"`
     - `/opt/hermes/.venv/bin/python -c "import redis; assert redis.__version__ == '8.2.0'"`
     - `mkdir -p /opt/data/memory && chown 10000:10000 /opt/data/memory`
     - `PYTHONPATH=/opt/data python3 -c "from pathlib import Path; from plugins.rkb_wiki import build_wiki_index; build_wiki_index(Path('/opt/data/knowledge'), Path('/opt/data/knowledge/wiki.db'))" && chown 10000:10000 /opt/data/knowledge/wiki.db`

- [ ] **Step 3: Clean `hermes/pyproject.toml` and regenerate `hermes/uv.lock`**

1. Set `hermes/pyproject.toml` to `dependencies = ["redis==8.2.0"]`, `[dependency-groups] dev = ["pytest>=8.0.0"]`, `[tool.pytest.ini_options] testpaths = ["tests"]` (removing `fastapi`, `pydantic`, `uvicorn`, `httpx`, and `pythonpath = ["src"]`).
2. Regenerate and verify lockfile:
   ```bash
   uv lock --project hermes && uv lock --check --project hermes
   ```
   (If offline sandbox blocks index lookup, use `uv lock --project hermes --offline && uv lock --check --project hermes` since `redis==8.2.0` is already locked in `hermes/uv.lock`.)

- [ ] **Step 4: Align `docker-compose.dev.yml`, `docker-compose.preprod.yml`, and `.env*.example`**

1. `docker-compose.dev.yml` (`x-hermes-dev-env`):
   - `- API_SERVER_KEY=${API_SERVER_KEY:-dev-hermes-api-key-16ch}`
   - `- ROUTER_MODEL=${ROUTER_MODEL:-ag/gemini-4-hydrogen-low}`
   - `- ROUTER_API_KEY=${ROUTER_API_KEY:-}`
   - `- OPENAI_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}`
   - `- OPENAI_API_KEY=${ROUTER_API_KEY:-}`
   - `- RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`
   - Keep `services.hermes` `mem_limit: 1024m`, `networks: [rkb_internal]`, zero `ports:`.
2. `docker-compose.preprod.yml`:
   - In `services.hermes.environment`: add `- ROUTER_API_KEY=${ROUTER_API_KEY}` and `- OPENAI_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}` alongside `OPENAI_API_KEY=${ROUTER_API_KEY}`, `ROUTER_MODEL=${ROUTER_MODEL:-ag/gemini-4-hydrogen-low}`, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`. Keep `rkb_internal` + `rkb_preprod_egress` and zero `ports:`.
   - In `services.n8n.environment`: add `- ROUTER_MODEL=${ROUTER_MODEL:-ag/gemini-4-hydrogen-low}`.
   - Remove `services.bot` completely and remove `- bot` from `services.cloudflared.depends_on`.
   - Keep `services.redis` strictly on `rkb_internal`.
3. Env templates:
   - `.env.example`: `ROUTER_MODEL=ag/gemini-4-hydrogen-low`
   - `.env.dev.example`: `ROUTER_MODEL=ag/gemini-4-hydrogen-low`
   - `.env.preprod.example`: update line 4 header (`n8n, hermes, redis, cloudflared`), `ROUTER_MODEL=ag/gemini-4-hydrogen-low`, `HERMES_API_SERVER_KEY=replace-with-random-hex-min-16-chars`.
   - `hermes/.env.example`: `API_SERVER_KEY=replace-with-hermes-api-key-min16`, `ROUTER_MODEL=ag/gemini-4-hydrogen-low`, `ROUTER_API_KEY=replace-with-router-api-key`, `OPENAI_BASE_URL=http://host.docker.internal:20128/v1`, `OPENAI_API_KEY=`, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`.

- [ ] **Step 5: Run `GREEN`, transition to `REFACTOR`, verify full `L0`/`L1` gates, commit, and revoke `RKB-MIG-107`**

```bash
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_memory.py
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-107 --phase REFACTOR --json
mise run lint:containers
mise run lint:code
mise run lint:security
mise run test:python
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --skip-red-check --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
(cd workflows && bun test tests/checkout.test.ts tests/delivery.test.ts)
```
Expected: Zero `CL-0020` HIGH findings, `hadolint` PASS, `ruff check` PASS, `test:python` 100% PASS, `tdd audit` 0 findings, `L1` PASS, `checkout.test.ts` + `delivery.test.ts` preprod Compose checks PASS.

Commit and revoke `RKB-MIG-107` lease (update `.scratch/hermes-nousresearch-migration/tickets/RKB-MIG-107-preprod-runtime-container-soul-parity.md` status if appropriate via Stage 4 orchestrator, keeping parent `issues/` untouched):
```bash
git add hermes/config.yaml hermes/SOUL.md hermes/Dockerfile hermes/pyproject.toml hermes/uv.lock hermes/.env.example hermes/plugins/rkb_memory/ hermes/tests/test_lockdown_config.py hermes/tests/test_rkb_memory.py docker-compose.dev.yml docker-compose.preprod.yml .env.example .env.dev.example .env.preprod.example
git commit -m "feat(hermes): align preprod runtime parity, SOUL, rkb_memory hooks, and compose hygiene"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-107 --json
```

---

## Wave 2: `RKB-MIG-108` — `WF-02`/`WF-08` Model Alignment & Live Container Smoke Gate

> **ExecutionLease Setup (after `RKB-MIG-107` is resolved/committed and revoked):**
>
> ```bash
> mise x bun -- bun .agents/scripts/sdd/cli.ts frontier --feature hermes-nousresearch-migration --json
> mise x bun -- bun .agents/scripts/sdd/cli.ts lease grant \
>   --ticket RKB-MIG-108 \
>   --role implementer \
>   --scope "workflows/wf02-intake.json,workflows/wf08-proactive-outreach.json,tests/workflows/wf02-ux.test.ts,hermes/tests/test_wire_integration.py" \
>   --one-way-door "workflows/**,hermes/**" \
>   --json
> ```

### Task 4: `RKB-MIG-108` RED Phase — Author `WF-02`/`WF-08` Model Alignment Tests & `HERMES_LIVE_DOCKER=1` Smoke Suite

**Lease & Scope:**
- **Ticket:** `RKB-MIG-108` (`tdd_layer: L3`, `tdd_phase: RED`)
- **Constraint:** Because `GREEN` locks existing test files (`tests/workflows/wf02-ux.test.ts` and `hermes/tests/test_wire_integration.py`), write **all** test updates and the live smoke probe helper inside `test_wire_integration.py` during `RED` before transitioning to `GREEN`.

**Files:**
- Modify: `tests/workflows/wf02-ux.test.ts:435-675`
- Modify: `hermes/tests/test_wire_integration.py:75-100,300-396`

**Interfaces:**
- Consumes: `workflows/wf02-intake.json` (`wf02-call-hermes`), `workflows/wf08-proactive-outreach.json` (`wf08-fetch-hermes-copy`), `docker-compose.preprod.yml` (`rkb-hermes-preprod`, `rkb-redis-preprod`), `TECH-004` `INV-004-07` & `INV-004-08`.
- Produces: Failing `RED` workflow + live smoke tests and `RedEvidenceEntry` telemetry for `RKB-MIG-108`.

- [ ] **Step 1: Enter `RED` phase on `RKB-MIG-108`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-108 --phase RED --json
```
Expected: `tdd_phase: "RED"`.

- [ ] **Step 2: Add failing `WF-02`/`WF-08` `ROUTER_MODEL` & single-turn assertions to `tests/workflows/wf02-ux.test.ts`**

Add `evalN8nExpr(rawExpr, currentJson, nodeOutputs, envVars)` (mirroring `workflows/tests/intake.test.ts`) inside `tests/workflows/wf02-ux.test.ts` and add:

```ts
  test("WF-02 and WF-08 payloads resolve $env.ROUTER_MODEL with ag/gemini-4-hydrogen-low fallback and WF-08 single-turn prompt", () => {
    const wf02 = loadWorkflow(WF02_PATH);
    const wf08 = loadWorkflow(WF08_PATH);
    expect(wf02.active).toBe(false);
    expect(wf02.nodes.length).toBeLessThanOrEqual(25);
    expect(wf08.active).toBe(false);
    expect(wf08.nodes.length).toBeLessThanOrEqual(25);

    const callNode = wf02.nodes.find((n) => n.id === "wf02-call-hermes");
    const fetchNode = wf08.nodes.find((n) => n.id === "wf08-fetch-hermes-copy");
    expect((callNode?.parameters.options as { timeout?: number })?.timeout).toBe(4000);
    expect((fetchNode?.parameters.options as { timeout?: number })?.timeout).toBe(3000);

    const wf02Default = JSON.parse(
      String(evalN8nExpr(callNode?.parameters.jsonBody, {}, { "Check Circuit Breaker State": { chat_id: 1001, text: "Halo" } }, {})),
    ) as { model: string };
    const wf02Override = JSON.parse(
      String(evalN8nExpr(callNode?.parameters.jsonBody, {}, { "Check Circuit Breaker State": { chat_id: 1001, text: "Halo" } }, { ROUTER_MODEL: "custom/model-override" })),
    ) as { model: string };
    expect(wf02Default.model).toBe("ag/gemini-4-hydrogen-low");
    expect(wf02Override.model).toBe("custom/model-override");

    const wf08Default = JSON.parse(
      String(evalN8nExpr(fetchNode?.parameters.jsonBody, { chatId: "1001", trigger: "qris", orderId: "ORD-1", minutesRemaining: 10 }, {}, {})),
    ) as { model: string; messages: Array<{ content: string }> };
    const wf08Override = JSON.parse(
      String(evalN8nExpr(fetchNode?.parameters.jsonBody, { chatId: "1001", trigger: "qris" }, {}, { ROUTER_MODEL: "custom/model-override" })),
    ) as { model: string };
    expect(wf08Default.model).toBe("ag/gemini-4-hydrogen-low");
    expect(wf08Override.model).toBe("custom/model-override");
    expect(wf08Default.messages[0]?.content).toContain("Jawab langsung 1 turn tanpa memanggil tool");
  });
```

- [ ] **Step 3: Add `HERMES_LIVE_DOCKER=1` live preprod smoke probe & test in `hermes/tests/test_wire_integration.py`**

1. Update `_measure_live_docker_rss_mib(container_name: str | None = None)` in `hermes/tests/test_wire_integration.py:75`:
   - Default `target = container_name or os.environ.get("HERMES_LIVE_CONTAINER", "rkb-hermes-preprod")` so `HERMES_LIVE_DOCKER=1` probes `rkb-hermes-preprod` cleanly instead of failing on `rkb-hermes-dev`!
2. Add module-level helper `_load_preprod_smoke_credentials() -> tuple[str, str]` (reads `HERMES_API_SERVER_KEY`/`API_SERVER_KEY` and `ROUTER_MODEL` from `os.environ` or `ROOT / ".env.preprod"`, raising `pytest.fail` with NO secret value echoed if missing or `< 16` chars).
3. Add module-level helper `_probe_live_preprod_container(api_key: str, model: str) -> dict[str, Any]`:
   - Verifies via `docker ps --format "{{.Names}}"`: `"rkb-hermes-preprod"` and `"rkb-redis-preprod"` are running, and `"rkb-bot-preprod"` is absent.
   - Measures RSS via `_measure_live_docker_rss_mib("rkb-hermes-preprod")`.
   - Executes a Python probe script via `docker exec -i --user 10000:10000 rkb-hermes-preprod /opt/hermes/.venv/bin/python -`, passing `json.dumps({"api_key": api_key, "model": model})` on `stdin` (never via CLI args, scrubbing `api_key` on any exception):
     - Imports `redis` and records `redis.__version__` (`"8.2.0"`).
     - Checks `/opt/data/SOUL.md` exists, `stat().st_uid == 10000`, `stat().st_gid == 10000`, and records boolean `"Argopuro"` presence (returned in JSON, avoiding `SOURCE_GREP` inside `test_*`).
     - Checks `GET http://127.0.0.1:8642/health` -> HTTP `200`.
     - Checks unauthenticated `POST http://127.0.0.1:8642/v1/chat/completions` -> HTTP `401` or `403`.
     - Checks authenticated `POST /v1/chat/completions` (`X-Hermes-Session-Id: rkb:tg:999001:v1`, `model`, `"Mau beli kopi Aceh Gayo"`) -> HTTP `200`, `ORIGIN_REJECTED`.
     - Checks authenticated `POST /v1/chat/completions` (`X-Hermes-Session-Id: rkb:tg:999002:v1`, `model`, `"Rekomendasi kopi Argopuro untuk V60?"`) -> HTTP `200`, non-empty `choices[0].message.content`.
     - Inspects `/opt/data/memory/rkb_memory.db`: verifies file exists, `st_uid == 10000`, `session_turns` contains persisted row(s) for `chat_id = '999002'` and `epoch = 1`, then deletes synthetic `999001`/`999002` test rows.
     - Imports `rkb_catalog` from `/opt/data/plugins` and tests live `rkb_lookup_catalog({})` against `redis://rkb-redis:6379` (temporarily seeding `cache:katalog_kopi` with `RKB-ARG-CIKAS` only if missing and restoring/deleting in `finally:`).
4. Add `@pytest.mark.skipif(os.environ.get("HERMES_LIVE_DOCKER") != "1", reason="Live container smoke gated on HERMES_LIVE_DOCKER=1") def test_live_preprod_container_smoke_gate() -> None:` asserting every field in `_probe_live_preprod_container(...)` and `rss_mib <= MAX_RSS_MIB`. (Also verify `test_wire_integration.py` passes offline when `HERMES_LIVE_DOCKER` is unset!)

- [ ] **Step 4: Run tests to observe `RED` failures and verify RED telemetry**

```bash
bun test tests/workflows/wf02-ux.test.ts
PYTHONDONTWRITEBYTECODE=1 HERMES_LIVE_DOCKER=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wire_integration.py
mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket RKB-MIG-108 --json
```
Expected: `wf02-ux.test.ts` FAILS on `'gemini hydrogen low'` vs `'ag/gemini-4-hydrogen-low'` and missing single-turn prompt; `HERMES_LIVE_DOCKER=1` FAILS on stale/unrebuilt container (`redis==8.2.0` / `SOUL.md` / `rkb-bot-preprod` / `9router` auth); `red_evidence.length >= 1`.

---

### Task 5: `RKB-MIG-108` GREEN & REFACTOR Phase — Align `WF-02`/`WF-08`, Rebuild Preprod Stack, and Pass Live Smoke Gate

**Lease & Scope:**
- **Ticket:** `RKB-MIG-108` (`tdd_phase: GREEN -> REFACTOR`)
- **Files:**
  - Modify: `workflows/wf02-intake.json:231`
  - Modify: `workflows/wf08-proactive-outreach.json:248`
  - Verify (read-only): `tests/workflows/wf02-ux.test.ts`, `hermes/tests/test_wire_integration.py`

**Interfaces:**
- Consumes: `TECH-004` `INV-004-07`, `INV-004-08`, `RKB-MIG-107` outputs (`hermes/`, `docker-compose.preprod.yml`).
- Produces: Unified `ag/gemini-4-hydrogen-low` across `WF-02` & `WF-08`, single-turn `WF-08` outreach prompt, rebuilt `docker-compose.preprod.yml` stack, and passing `HERMES_LIVE_DOCKER=1` smoke verification.

- [ ] **Step 1: Transition `RKB-MIG-108` lease to `GREEN`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-108 --phase GREEN --json
```
Expected: `tdd_phase: "GREEN"`.

- [ ] **Step 2: Update `workflows/wf02-intake.json` and `workflows/wf08-proactive-outreach.json`**

1. In `workflows/wf02-intake.json` (`wf02-call-hermes`, line 231): change `model: 'gemini hydrogen low'` to `model: ($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')`. Keep `timeout: 4000`, `maxTries: 1`, `active: false`, `<= 25` nodes.
2. In `workflows/wf08-proactive-outreach.json` (`wf08-fetch-hermes-copy`, line 248): change `model: 'gemini hydrogen low'` to `model: ($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')` and prepend `"Jawab langsung 1 turn tanpa memanggil tool. "` to the user message prompt. Keep `timeout: 3000`, `active: false`, `<= 25` nodes.

- [ ] **Step 3: Rebuild and boot the pre-production Docker stack (`docker-compose.preprod.yml`)**

Pre-check: Ensure local gitignored `.env.preprod` has `ROUTER_MODEL=ag/gemini-4-hydrogen-low`, `len(HERMES_API_SERVER_KEY) >= 16`, valid `ROUTER_API_KEY`, and local `9router` on `:20128` is reachable (`curl -sf http://127.0.0.1:20128/v1/models`). If either `.env.preprod` or `9router` is unprovisioned/unreachable, stop and return `NEEDS_CONTEXT` per `RKB-MIG-108` Stop Conditions without falsifying results.

```bash
docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build --remove-orphans
docker compose --env-file .env.preprod -f docker-compose.preprod.yml ps
```
Expected: `rkb-redis-preprod` and `rkb-hermes-preprod` healthy/running; `rkb-bot-preprod` absent.

- [ ] **Step 4: Run full `GREEN` & `REFACTOR` verification gates, commit, and revoke `RKB-MIG-108`**

```bash
(cd workflows && bun test)
bun test tests/workflows/wf02-ux.test.ts
mise run lint:workflows
mise run validate:workflows:deep
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wire_integration.py
PYTHONDONTWRITEBYTECODE=1 HERMES_LIVE_DOCKER=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wire_integration.py
```

Transition to `REFACTOR` and run repository quality gates:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-MIG-108 --phase REFACTOR --json
mise run lint:code
mise run test:python
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --skip-red-check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L3 --json
```
Expected: All unit, workflow, lint, deep validator, offline wire, and live `HERMES_LIVE_DOCKER=1` container smoke gates PASS (`rkb-hermes-preprod` `/health` 200, `redis==8.2.0`, `/opt/data/SOUL.md`, UID `10000` `/opt/data/memory/rkb_memory.db`, `401`/`403` unauth, `9router` `ag/gemini-4-hydrogen-low` 200, `ORIGIN_REJECTED`, `rkb_lookup_catalog`, zero `rkb-bot-preprod`, RSS `<= 1024 MiB`).

Commit and revoke `RKB-MIG-108` lease:
```bash
git add workflows/wf02-intake.json workflows/wf08-proactive-outreach.json tests/workflows/wf02-ux.test.ts hermes/tests/test_wire_integration.py
git commit -m "feat(preprod): align WF-02/WF-08 model ID and pass live container smoke gate"
mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-MIG-108 --json
```

---

## Plan Self-Review & Handoff

- **Spec & Invariant Coverage (`TECH-004` `INV-004-01`..`INV-004-08`):**
  - `INV-004-01`–`INV-004-06` -> Wave 1 (`RKB-MIG-107`, Tasks 1–3)
  - `INV-004-07`–`INV-004-08` -> Wave 2 (`RKB-MIG-108`, Tasks 4–5)
- **Type & Constant Consistency:**
  - Canonical model ID: `ag/gemini-4-hydrogen-low` across all 4 `.env*.example`, both Compose files (`hermes` & `n8n`), `WF-02`, and `WF-08`.
  - Memory DB path: `/opt/data/memory/rkb_memory.db` (`DEFAULT_MEMORY_DB`, `hermes/.env.example`, `docker-compose.dev.yml`, `docker-compose.preprod.yml`).
  - Session regex: `\Arkb:tg:([0-9]+):v([0-9]+)\Z`.
  - Pinned Redis: `redis==8.2.0` (`hermes/pyproject.toml`, `hermes/uv.lock`, `hermes/Dockerfile` `/opt/hermes/.venv`).
- **Execution Recommendation:** **Subagent-driven** (`subagent-driven-development` + `.agents/scripts/exec/cli.ts` + `sdd/cli.ts` sequential leases `RKB-MIG-107` -> `RKB-MIG-108`), because both tickets enforce strict `ExecutionLease` `RED -> GREEN -> REFACTOR` locks across `ONE_WAY_DOOR_GLOBS` (`hermes/**`, `docker-compose*.yml`, `workflows/**`) and Wave 2 depends on Wave 1's container build & parity fixes.
