---
id: TECH-002
title: "Isolated RKB Plugins for Terroir Defense, Catalog Allowlist, FTS5 Wiki, Memory, and Exa Guard"
feature_slug: "hermes-nousresearch-migration"
issue_id: RKB-MIG-02
status: accepted
created_at: "2026-12-03"
---

# TECH-002: Isolated RKB Plugins for Terroir Defense, Catalog Allowlist, FTS5 Wiki, Memory, and Exa Guard

> [!NOTE]
> **Amended by `TECH-004` (`RKB-MIG-04`):** `rkb_memory` adds `pre_llm_call` (`recent_N = 8` context injection) and `post_llm_call` persistence strictly scoped by `\Arkb:tg:([0-9]+):v([0-9]+)\Z` (no-op on `rkb:outreach:*`), standardizes `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db`, and `rkb_catalog` requires `redis==8.2.0` baked into `/opt/hermes/.venv`.

## 1. Plugin Suite Layout (`hermes/plugins/`)

Each plugin provides `plugin.yaml` (`name`, `version`, `description`, `author`, `hooks`, `provides_tools`) + `__init__.py` exposing `register(ctx)` (`v0.23.6`), ported cleanroom from `NousResearch/hermes-example-plugins` (`plugin-tool-example` & `plugin-hook-example` boilerplate: `from tools.registry import tool_error, tool_result`, JSON Schemas with `additionalProperties: False`, and keyword-only `**_: Any` hook signatures) and `42-evey/hermes-plugins`:

1. **`rkb_terroir`** (Defense-in-Depth):
   - **`pre_llm_call` hook**: Intercepts external coffee origins (`Gayo`, `Toraja`, `Kintamani`, `Mandailing`, etc.) with `Java Rengganis` / Mount Argopuro exemption before any LLM request. Because `pre_llm_call` is fail-open on uncaught exceptions/timeouts in `v0.23.6`, the handler MUST wrap all logic in `try/except` and return `{"action": "block", "message": "<structured JSON>"}` on any match or internal parse error (`tenuo-ai/hermes-guests` fail-closed pattern).
   - **`pre_tool_call` hook** (`def cb(tool_name: str, args: dict, task_id: str, **_: Any):`, fail-closed in `v0.23.6`): Explicitly scopes to `{"rkb_lookup_catalog", "rkb_search_wiki", "web_search_exa"}` (`apoapostolov/hermes-agent-awesome-plugins` tool-name scoping rule) so unrelated `skills` calls pass through; returns `{"action": "block", "message": "..."}` if any forbidden origin or non-canonical SKU appears. Keep `pre_tool_call` fast/in-memory to avoid the 60s callback suppression window.
2. **`rkb_catalog`**:
   - Registers read-only tool `rkb_lookup_catalog` via `ctx.register_tool(...)` returning `tool_result(...)` / `tool_error(...)` after reading Redis `cache:katalog_kopi` (`stok > 0`, `status_aktif == true`) against the 8 canonical `ALLOWED_SKUS`.
   - Validates `rkb_ux` micro-CTA buttons (`label <= 40` chars, `callback_data <= 64` bytes, fixed action verbs + allowed SKUs only).
3. **`rkb_wiki`**:
   - Registers read-only tool `rkb_search_wiki` querying SQLite FTS5 (`?mode=ro`, `uri=True`, `tokenize='unicode61'`) built from `hermes/knowledge/` (`index.md`, `SCHEMA.md`, `entities/`, `concepts/`, `comparisons/` with YAML frontmatter & relative cross-links, ported cleanroom from `tjboudreaux/hermes-wiki` for offline admin curation only; zero runtime `wiki_ingest`/`wiki_create_page` or price/stock data).
   - Sanitizes FTS5 queries (`re.findall(r"[0-9A-Za-z_]+", raw)[:12]`) to prevent `OperationalError`.
   - Acts as deterministic local fallback if `web_search_exa` times out (`timeout: 2s`, `apoapostolov/hermes-agent-awesome-plugins` stalled-tool continuity pattern).
4. **`rkb_memory`**:
   - Scoped strictly by `X-Hermes-Session-Id` (`rkb:tg:<chat_id>:v<epoch>`) because built-in `memory`/`session_search` are global per profile and disabled (`TECH-001`, `tenuo-ai/hermes-guests` stable Telegram ID binding).
   - Maintains SQLite WAL `session_turns` + `session_turns_fts` (`AFTER INSERT`/`UPDATE`/`DELETE` triggers) + `customer_profiles` keyed by `(chat_id, epoch)`, loading `recent_N = 8` turns and pruning turns `> 90` days.

## 2. Latency & Safety Invariants

- All plugins are pure-Python/SQLite/Redis read-only (for catalog) + local SQLite (for session memory) with zero settlement authority.
- Hook + tool execution budget leaves headroom for upstream LLM within the `4,000 ms` Tier 1 deadline (`< 2,500 ms` target).
