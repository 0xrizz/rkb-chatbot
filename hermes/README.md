# Hermes Cognitive Co-Processor (`hermes/`)

Locked-down internal cognitive co-processor running **`NousResearch/hermes-agent:v0.23.6`** (`gateway run` on port `8642`) inside the isolated `rkb_internal` Docker bridge (`172.28.10.0/24`) per [`ADR-0003`](../docs/adr/0003-nousresearch-hermes-agent-cognitive-coprocessor.md).

`hermes/` holds **zero** Tier 2 settlement authority (`PAID`, `CANCELLED`, Google Sheets writes, or Redis stock/paycode mutations).

---

## Architecture & Lockdown

- **Base Image:** `nousresearch/hermes-agent:v0.23.6` with `redis==8.2.0` (`hermes/Dockerfile`, `hermes/pyproject.toml`).
- **Disabled Toolsets (`hermes/config.yaml`):** 11 toolsets disabled (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`).
- **Enabled Plugins (`hermes/plugins/`):**
  - `rkb_terroir`: Fail-closed `pre_llm_call`, `pre_tool_call`, and `transform_llm_output` hooks blocking 14 `FORBIDDEN_ORIGINS` + `java preanger` (masking `java rengganis`) and enforcing `ALLOWED_SKUS`.
  - `rkb_wiki`: Read-only SQLite FTS5 (`wiki.db`, `unicode61`) built from `hermes/knowledge/**/*.md` at image build time.
  - `rkb_catalog`: Reads Redis `cache:katalog_kopi` + live `MGET stock:{sku}` overlay and validates `rkb_ux` button contracts.
  - `rkb_memory`: SQLite WAL + FTS5 (`rkb_memory.db`) isolated by `(chat_id, epoch)` parsed from `X-Hermes-Session-Id` (`rkb:tg:<chat_id>:v<epoch>`).
- **MCP Server:** `exa` (`web_search_exa` only).

---

## Testing & Linting

```bash
# Run all 6 Python unit/wire-integration suites
mise run test:python

# Single test file
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py

# Lint Python & Dockerfile
mise run lint:code
mise run lint:containers
```

For wire contracts (`POST /v1/chat/completions`), see [`docs/reference/api-and-events.md`](../docs/reference/api-and-events.md).
