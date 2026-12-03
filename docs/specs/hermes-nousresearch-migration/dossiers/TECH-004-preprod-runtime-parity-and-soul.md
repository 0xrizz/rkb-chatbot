---
id: TECH-004
title: "Pre-Production Runtime Parity, SOUL Persona, rkb_memory Hooks, and Live Container Smoke Contract"
category: technical-spec
status: accepted
domain: "hermes-nousresearch-migration"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-MIG-04", "RKB-MIG-107", "RKB-MIG-108"]
supersedes: ["TECH-021"]
---

# TECH-004: Pre-Production Runtime Parity, SOUL Persona, rkb_memory Hooks, and Live Container Smoke Contract

> **Amends:** `TECH-001`, `TECH-002`, `TECH-003`, `TECH-012` (`preprod-runtime` `hermes/` egress parity), and **Supersedes:** `TECH-021` (`services.bot` staging workaround, retired in favor of Pola A `n8n` ingress per `ADR-0003`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: `TerroirAdvisoryCatalog` & pre-production runtime parity (`RKB-MIG-04`), resolving all 5 Blockers and 6 Important Issues identified against `NousResearch/hermes-agent:v0.23.6` before pre-production deployment.
  - Constraint classification: **Brownfield + Strict One-Way Door**. Touches `hermes/**`, `docker-compose*.yml`, and `workflows/**` (`ONE_WAY_DOOR_GLOBS`). Requires explicit `approved_one_way_doors` on active `ExecutionLease` before Stage 4 edits.
- **Explicit Non-Goals (with Rationale):**
  - **Granting Tier 2 Settlement Authority to Hermes:** Excluded — *Rationale:* Violates `ADR-0001` & `ADR-0003`; `PAID`/`CANCELLED`/Sheets/Redis stock mutations stay strictly inside `WF-04`, `WF-06`, `WF-07`, and Cloudflare Workers.
  - **Installing Coding-Agent Tooling or `tenuo` in `hermes/`:** Excluded — *Rationale:* Violates `PRD.md` v1.2.0 dependency isolation and `INV-03`.
  - **Re-enabling `services.bot` (`grammY`):** Excluded — *Rationale:* `bot/src/clients.ts` sends unauthenticated `:8642` requests and expects retired HTTP `422` schemas; Pola A `n8n` owns Telegram webhook ingress under `ADR-0003`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API"]
        CF["Cloudflare Tunnel (cloudflared)"]
        ROUTER["Host 9router (:20128/v1 via host-gateway)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["n8n WF-01/WF-02/WF-08 (:5678, ROUTER_MODEL=ag/gemini-4-hydrogen-low)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, internal: true) + Scoped LLM Egress"]
        REDIS[("Redis 7.2 rkb-redis (rkb_internal only, noeviction + AOF)")]
        HERMES["Hermes v0.23.6 (:8642, /opt/data/SOUL.md, redis==8.2.0)"]
        MEMDB[("SQLite WAL /opt/data/memory/rkb_memory.db (uid 10000)")]
        WIKIDB[("Read-Only FTS5 /opt/data/knowledge/wiki.db (?mode=ro)")]
    end

    TG --> CF --> N8N
    N8N -->|"SET idemp + session_epoch + lua"| REDIS
    N8N -->|"POST /v1/chat/completions + Bearer API_SERVER_KEY + X-Hermes-Session-Id"| HERMES
    HERMES -->|"pre_llm_call/post_llm_call (rkb:tg:chat:vN)"| MEMDB
    HERMES -->|"rkb_search_wiki (?mode=ro)"| WIKIDB
    HERMES -->|"rkb_lookup_catalog (rkb_internal)"| REDIS
    HERMES -->|"rkb_preprod_egress -> Bearer ROUTER_API_KEY"| ROUTER
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. **Upstream `v0.23.6` Auth & Model Determinism:** `v0.23.6` sends `Bearer no-key-required` to custom endpoints unless `model.api_key` (or paired `OPENAI_BASE_URL` + `OPENAI_API_KEY`) is configured, reads `model.default` instead of `ROUTER_MODEL`, and ignores bare `body["model"]` without `direct_model_requests: true`.
  2. **Container Runtime & Non-Root Persistence:** Empty named volume `/opt/data/memory` MUST initialize owned by UID/GID `10000:10000`; `/opt/hermes/.venv` MUST pre-bake pinned `redis==8.2.0`; `/opt/data/SOUL.md` MUST be baked before `stage2-hook.sh` runs so generic English `SOUL.md` is not seeded.
  3. **Tier 1 SLA Budget (`WF-02` `4,000 ms`, `WF-08` `3,000 ms`):** Cumulative latency across hooks + LLM turns + tools MUST fit inside `4,000 ms` (`WF-02`) and `3,000 ms` (`WF-08`) without tripping `INFRA_FAILURE` circuit breakers or Exa `missing_credentials` failures.
  4. **Pola A Ingress Consolidation & Container Security:** Retire `services.bot` (`256M`), eliminate `compose-lint HIGH CL-0020`, keep `redis` strictly on `rkb_internal`, scope `rkb_preprod_egress` on `hermes` solely to upstream LLM routing with zero published host `ports:`, and gate pre-prod readiness with a live container smoke suite.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `config.yaml`, `Dockerfile`, `.env*`, `services.bot`, `WF-02`/`WF-08` unchanged | Zero edits | Fails live inference (`401`/empty model), crashes `rkb_lookup_catalog`, fails `PermissionError` on `/opt/data/memory`, breaches `4s` SLA | **Rejected** — fails all 5 Blockers |
| **Option 1: Cleanroom Runtime Parity + RKB `SOUL.md` + `rkb_memory` Hooks + Pola A Consolidation** | Fix `config.yaml` (`api_key`, `default`, `direct_model_requests`, `max_turns: 2`, `exa.enabled: false`), bake `redis==8.2.0` + `/opt/data/memory` chown + `SOUL.md`, add `pre_llm_call`/`post_llm_call` to `rkb_memory`, unify `ag/gemini-4-hydrogen-low`, remove `services.bot`, clear `CL-0020`, run live container smoke | Satisfies all 4 drivers within `1024M` RAM & `4s` SLA; zero dual-ingress drift | Requires synchronized updates across `hermes/**`, `docker-compose*.yml`, and `workflows/**` | **Accepted** — minimal, deterministic, verifiable end-to-end |
| **Option 2: Add FastAPI Adapter Proxy & Upgrade `services.bot`** | Re-introduce FastAPI proxy in `hermes/` and rewrite `bot/` for Bearer auth | Masks `v0.23.6` wire gaps | Violates `ADR-0003` (single HTTP server, Pola A `n8n`), wastes `256M` RAM, adds network hop | **Rejected** — violates `ADR-0003` |

- **Decision Outcome & Consequences:**
  - *Positive:* Live `docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build` boots cleanly with UID `10000` permissions, valid `9router` auth (`ag/gemini-4-hydrogen-low`), pre-installed `redis==8.2.0`, automatic epoch-scoped `rkb_memory` recall/persistence, RKB Indonesian Barista `SOUL.md`, zero `CL-0020` HIGH lint errors, and `256M` reclaimed RAM.
  - *Negative / Debt:* `agent.max_turns: 2` bounds multi-step tool chaining to at most 1 tool-call turn + 1 synthesis turn per user message; Exa MCP stays disabled unless an explicit `EXA_API_KEY` is provisioned and `mcp_servers.exa.enabled` is toggled `true`.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — touches `hermes/**`, `docker-compose.dev.yml`, `docker-compose.preprod.yml`, and `workflows/**`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:**
  1. Update `hermes/config.yaml`, `hermes/SOUL.md`, `hermes/Dockerfile`, `hermes/pyproject.toml` + `hermes/uv.lock`, `hermes/plugins/rkb_memory/**`, `docker-compose*.yml`, and `.env*.example` (`RKB-MIG-107`).
  2. Align `workflows/wf02-intake.json` & `workflows/wf08-proactive-outreach.json` to `($env.ROUTER_MODEL || 'ag/gemini-4-hydrogen-low')` (`WF-08` single-turn prompt) and execute the live built-image smoke test (`RKB-MIG-108`).
- **Rollback Path:**
  - `git restore hermes/ docker-compose.dev.yml docker-compose.preprod.yml .env*.example workflows/wf02-intake.json workflows/wf08-proactive-outreach.json` and rebuild compose services (`docker compose -f docker-compose.preprod.yml up -d --build`).

## 3. Interface, State & Schema Contracts

### 3.1 Blocker & Important Resolution Matrix

| Item | Target Surface(s) | Exact Contract / Fix |
| :--- | :--- | :--- |
| **Blocker #1 (`9router` Auth)** | `hermes/config.yaml`, `docker-compose.preprod.yml`, `docker-compose.dev.yml`, `hermes/.env.example` | Set `model.api_key: ${ROUTER_API_KEY}` in `config.yaml`; export `ROUTER_API_KEY`, `OPENAI_BASE_URL=${ROUTER_BASE_URL:-http://host.docker.internal:20128/v1}`, and `OPENAI_API_KEY=${ROUTER_API_KEY}` (`${ROUTER_API_KEY:-}` in dev). |
| **Blocker #2 (`model.default` & 3-Way Drift)** | `hermes/config.yaml`, `docker-compose*.yml`, `.env*.example`, `wf02-intake.json`, `wf08-proactive-outreach.json` | Set `model.default: ${ROUTER_MODEL}` and `gateway.platforms.api_server.direct_model_requests: true` in `config.yaml`; unify `ROUTER_MODEL` across `.env.example`, `.env.dev.example`, `.env.preprod.example`, `hermes/.env.example`, `docker-compose.dev.yml`, `docker-compose.preprod.yml` (`hermes` & `n8n`), `WF-02`, and `WF-08` to exact `9router` ID **`ag/gemini-4-hydrogen-low`** (`$env.ROUTER_MODEL \|\| 'ag/gemini-4-hydrogen-low'`). |
| **Blocker #3 (`/opt/data/memory` UID `10000`)** | `hermes/Dockerfile`, `docker-compose.dev.yml`, `hermes/.env.example`, `rkb_memory/__init__.py` | Add `RUN mkdir -p /opt/data/memory && chown 10000:10000 /opt/data/memory` in `hermes/Dockerfile`; standardize `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` everywhere so volume mounts never shadow `/opt/data` config/plugins. |
| **Blocker #4 (`redis` in `.venv` & `pyproject.toml`)** | `hermes/Dockerfile`, `hermes/pyproject.toml`, `hermes/uv.lock` | Install pinned `redis==8.2.0` into `/opt/hermes/.venv` during `docker build` (`UV_BIN="$(command -v uv \|\| echo /opt/hermes/tools/uv)" && "$UV_BIN" pip install --python /opt/hermes/.venv/bin/python --no-cache "redis==8.2.0" && /opt/hermes/.venv/bin/python -c "import redis; assert redis.__version__ == '8.2.0'"`); clean `hermes/pyproject.toml` to `dependencies = ["redis==8.2.0"]`, `[dependency-groups] dev = ["pytest>=8.0.0"]`, `testpaths = ["tests"]` (removing `fastapi`, `pydantic`, `uvicorn`, `httpx`, `pythonpath = ["src"]`) and regenerate `hermes/uv.lock`. |
| **Blocker #5 (`EXA_API_KEY` Fail-Closed)** | `hermes/config.yaml`, `.env.preprod.example`, `hermes/.env.example` | Set `mcp_servers.exa.enabled: false` by default in `hermes/config.yaml` while retaining `timeout: 2`, `connect_timeout: 5`, `trust: untrusted`, `resources: false`, `prompts: false`, `tools.include: [web_search_exa]`. Prevents `missing_credentials` discovery failures on empty `EXA_API_KEY`; operators flip `enabled: true` only when `EXA_API_KEY` is populated. |
| **Important #6 (Retire `services.bot`)** | `docker-compose.preprod.yml`, `.env.preprod.example` | Remove `services.bot` (`256M` RAM) and remove `bot` from `cloudflared.depends_on`; update `.env.preprod.example` header comment (`n8n, hermes, redis, cloudflared`). |
| **Important #7 (`SOUL.md` & `rkb_memory` Hooks)** | `hermes/SOUL.md`, `hermes/Dockerfile`, `hermes/plugins/rkb_memory/plugin.yaml`, `hermes/plugins/rkb_memory/__init__.py` | Bake `COPY --chown=10000:10000 SOUL.md /opt/data/SOUL.md` with RKB Argopuro persona, Bahasa Indonesia Telegram HTML, 8-SKU catalog/wiki grounding, zero Tier 2 authority, and `{"reply","domain_status","rkb_ux"}` JSON contract. Enable `hooks: [pre_llm_call, post_llm_call]` in `rkb_memory` strictly gated on `\Arkb:tg:([0-9]+):v([0-9]+)\Z` (`recent_N = 8` recall injection; no-op on `rkb:outreach:*` and malformed IDs). |
| **Important #8 (Timeout SLA Budget)** | `hermes/config.yaml`, `hermes/SOUL.md`, `workflows/wf02-intake.json`, `workflows/wf08-proactive-outreach.json` | Cap `agent.max_turns: 2` (`1` tool turn + `1` synthesis turn), `HERMES_API_TIMEOUT=3`, `plugins.hook_callback_timeout: 1`, `mcp_servers.exa.enabled: false`; keep `WF-02` `timeout: 4000` (`PRD.md` Tier 1 SLA) and `WF-08` `timeout: 3000` with explicit zero-tool single-turn outreach prompt (`"Jawab langsung 1 turn tanpa memanggil tool"`). |
| **Important #9 (`>= 16`-char Bootstrap Key)** | `.env.preprod.example`, `hermes/.env.example`, `docker-compose.dev.yml` | Replace 9-char `change-me` with `>= 16`-char placeholders (`replace-with-random-hex-min-16-chars` / `replace-with-hermes-api-key-min16` / `dev-hermes-api-key-16ch`) to satisfy `v0.23.6` `API_SERVER_KEY` startup guard (`min_length=16`). |
| **Important #10 (`rkb_preprod_egress` Scope Amendment)** | `docker-compose.preprod.yml` | Amend `TECH-012` (`preprod-runtime`): `services.redis` stays `rkb_internal`-only; `services.hermes` attaches to `rkb_internal` + `rkb_preprod_egress` with **zero published `ports:`** solely for upstream LLM router egress (`host.docker.internal:20128/v1` via `host-gateway` or HTTPS tunnel), since Linux Docker `internal: true` bridges drop host-gateway routing. All host/web/browser toolsets stay disabled and `exa.enabled: false`. |
| **Important #11 (`CL-0020`, `pyproject.toml`, Live Smoke)** | `docker-compose.dev.yml`, `hermes/pyproject.toml`, `hermes/tests/test_wire_integration.py` | Replace `OPENAI_API_KEY=${OPENAI_API_KEY:-dev-router-key}` with `${ROUTER_API_KEY:-}` to eliminate `compose-lint HIGH CL-0020`; add `HERMES_LIVE_DOCKER=1` preprod container smoke tests in `test_wire_integration.py` executed against live `docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build`. |

### 3.2 `rkb_memory` Hook Lifecycle & Multi-Plugin Ordering

In `NousResearch/hermes-agent:v0.23.6`, `pre_llm_call` fires once per turn before the tool loop (`session_id`, `user_message`, `conversation_history`, `is_first_turn`, `model`, `platform`, `**kwargs`), and `post_llm_call` fires once after the final response (`session_id`, `user_message`, `assistant_response`, `conversation_history`, `model`, `platform`, `**kwargs`):

1. **`rkb_terroir.pre_llm_call`:** Evaluates fail-closed first; if forbidden origin matches (without exempt Argopuro context) or payload is malformed, returns `{"action": "block", "message": "<ORIGIN_REJECTED JSON>"}` and vetoes the turn before any LLM call or memory persistence.
2. **`rkb_memory.pre_llm_call`:** Validates `session_id` against `\Arkb:tg:([0-9]+):v([0-9]+)\Z`. If non-matching (e.g., `rkb:outreach:<chat>:<order>`, empty, or malformed), returns `None` immediately (never raises, never leaks). If valid, queries `SessionStore.recall_recent(session_id, limit=8)` and `get_profile(session_id)`; if non-empty, returns `{"context": "<RKB Session Memory ...>"}` for user-message context injection (preserving system prompt cache).
3. **`rkb_memory.post_llm_call`:** Validates `session_id` against `\Arkb:tg:([0-9]+):v([0-9]+)\Z`. If valid and `user_message` / `assistant_response` contain non-empty text (extracting text parts if `user_message` is a multimodal `list`), appends both turns atomically to SQLite WAL `/opt/data/memory/rkb_memory.db`. Non-`rkb:tg:` sessions (like `WF-08` outreach) are ignored so outreach copy never pollutes consultation memory.

### 3.3 Boundary SLA & Timeout Budget Matrix

| Seam / Operation | Direction | Budget / Cap | Failure / Fallback Behavior |
| :--- | :--- | :--- | :--- |
| `rkb_terroir.pre_llm_call` + `rkb_memory.pre_llm_call` | In-process (`hook_callback_timeout: 1`) | `< 15 ms` | Terroir fails closed (`ORIGIN_REJECTED`); memory fails safe (`None`) without cross-session leak |
| `hermes -> 9router` (`max_turns: 2`, `HERMES_API_TIMEOUT=3`) | `rkb_preprod_egress` (`Bearer ROUTER_API_KEY`) | `1` turn `~1.0–2.0 s`; `2` turns `<= 3.8 s` | Bounded by `WF-02` `4,000 ms` / `WF-08` `3,000 ms` HTTP deadline |
| `rkb_lookup_catalog` / `rkb_search_wiki` | `rkb_internal` / local SQLite `?mode=ro` | `< 50 ms` | Returns `tool_error`; `exa.enabled: false` prevents `2–5 s` external stall |
| `WF-02` `Call Hermes Coprocessor` | `rkb_internal` (`n8n -> hermes:8642`) | `4,000 ms` (`maxTries: 1`) | Circuit breaker (`3` failures -> `OPEN 60s`) -> Tier 2 / Tier 3 `InlineKeyboardMarkup` |
| `WF-08` `Fetch Read-Only Hermes Copy` | `rkb_internal` (`n8n -> hermes:8642`) | `3,000 ms` (`maxTries: 1`, `no tools`) | Deterministic static Telegram HTML fallback (`Build Static HTML Fallback Copy`) |

### 3.4 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> BuildImage: docker compose build
    BuildImage --> BootContainer: redis==8.2.0 + /opt/data/SOUL.md + /opt/data/memory(10000)
    BootContainer --> GuardFail: API_SERVER_KEY < 16 chars or Exa enabled w/o key
    BootContainer --> Healthy: GET /health 200 OK
    Healthy --> TurnVetoed: rkb_terroir pre_llm_call match/error
    Healthy --> TurnReady: rkb_memory pre_llm_call injects <= 8 turns
    TurnReady --> InferenceOK: 9router (ag/gemini-4-hydrogen-low, max_turns<=2) <= 4000ms
    TurnReady --> BreakerFallback: Upstream 401/5xx or > 4000ms
    InferenceOK --> Persisted: rkb_memory post_llm_call (rkb:tg only)
    Persisted --> [*]
    TurnVetoed --> [*]
    BreakerFallback --> [*]
    GuardFail --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `BuildImage -> BootContainer` | `DOCKER_BUILD_COMPLETE` | `redis==8.2.0` import OK & `/opt/data/memory` owned `10000:10000` & `SOUL.md` copied | `BootContainer` | `stage2-hook.sh` preserves baked `SOUL.md` & `config.yaml` |
| `BootContainer -> GuardFail` | `STARTUP_VALIDATION` | `len(API_SERVER_KEY) < 16` or `exa.enabled == true` with empty `EXA_API_KEY` | `GuardFail` | Non-zero exit / unhealthy container; fails closed |
| `Healthy -> TurnVetoed` | `PRE_LLM_TERROIR` | Forbidden external origin without Argopuro exemption or malformed payload | `TurnVetoed` | Returns `{"action":"block","message":"...ORIGIN_REJECTED..."}`; 0 LLM calls |
| `Healthy -> TurnReady` | `PRE_LLM_MEMORY` | `session_id` matches `\Arkb:tg:([0-9]+):v([0-9]+)\Z` | `TurnReady` | Injects up to `8` recent turns via `{"context": ...}` (`None` for `rkb:outreach:*`) |
| `TurnReady -> Persisted` | `POST_LLM_MEMORY` | Turn succeeds & `session_id` matches `rkb:tg:<id>:v<epoch>` | `Persisted` | Appends `user` + `assistant` turns to `/opt/data/memory/rkb_memory.db` |
| `TurnReady -> BreakerFallback` | `UPSTREAM_TIMEOUT_OR_401` | `latency > 4000ms` (`WF-02`) / `> 3000ms` (`WF-08`) or HTTP `401/5xx` | `BreakerFallback` | Trips `WF-02` Tier 2/3 fallback or `WF-08` static HTML fallback |

### 3.5 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-004-preprod-runtime-parity.json",
  "title": "PreprodHermesRuntimeContract",
  "$defs": {
    "ProblemDetails": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "format": "uri-reference" },
        "title": { "type": "string" },
        "status": { "type": "integer", "minimum": 400, "maximum": 599 },
        "detail": { "type": "string" },
        "code": { "type": "string", "pattern": "^RKB_[A-Z0-9_]+$" },
        "traceId": { "type": "string" }
      },
      "required": ["type", "title", "status", "code", "traceId"],
      "unevaluatedProperties": false
    },
    "HermesModelConfig": {
      "type": "object",
      "properties": {
        "default": { "type": "string", "minLength": 1 },
        "provider": { "type": "string", "const": "custom" },
        "base_url": { "type": "string", "minLength": 1 },
        "api_key": { "type": "string", "minLength": 1 },
        "api_mode": { "type": "string", "const": "chat_completions" }
      },
      "required": ["default", "provider", "base_url", "api_key", "api_mode"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "api_server_key": { "type": "string", "minLength": 16 },
    "router_model": { "type": "string", "const": "ag/gemini-4-hydrogen-low" },
    "direct_model_requests": { "type": "boolean", "const": true },
    "max_turns": { "type": "integer", "minimum": 1, "maximum": 2 },
    "exa_enabled": { "type": "boolean" },
    "rkb_memory_db": { "type": "string", "const": "/opt/data/memory/rkb_memory.db" },
    "redis_package_version": { "type": "string", "const": "8.2.0" },
    "legacy_bot_service_present": { "type": "boolean", "const": false },
    "model": { "$ref": "#/$defs/HermesModelConfig" },
    "error": { "$ref": "#/$defs/ProblemDetails" }
  },
  "required": [
    "api_server_key",
    "router_model",
    "direct_model_requests",
    "max_turns",
    "exa_enabled",
    "rkb_memory_db",
    "redis_package_version",
    "legacy_bot_service_present",
    "model"
  ],
  "unevaluatedProperties": false
}
```

```typescript
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: `RKB_${string}`;
  readonly traceId: string;
}

export interface HermesModelConfig {
  readonly default: string;
  readonly provider: "custom";
  readonly base_url: string;
  readonly api_key: string;
  readonly api_mode: "chat_completions";
}

export interface PreprodHermesRuntimeContract {
  readonly api_server_key: string; // min 16 chars
  readonly router_model: "ag/gemini-4-hydrogen-low";
  readonly direct_model_requests: true;
  readonly max_turns: 1 | 2;
  readonly exa_enabled: boolean;
  readonly rkb_memory_db: "/opt/data/memory/rkb_memory.db";
  readonly redis_package_version: "8.2.0";
  readonly legacy_bot_service_present: false;
  readonly model: HermesModelConfig;
  readonly error?: ProblemDetails;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `9router` Auth | `model.api_key` omitted or `OPENAI_BASE_URL` unset | Hermes sends `Bearer no-key-required` -> `401` | Live `/v1/chat/completions` returns `401` | Configure `model.api_key: ${ROUTER_API_KEY}` + `OPENAI_BASE_URL` parity |
| Model Selection | `model.default` unset or `direct_model_requests` false | Empty resolved model `""` or silent mismatch | Router `400`/`404` model not found | Set `model.default: ${ROUTER_MODEL}`, `direct_model_requests: true`, unify `ag/gemini-4-hydrogen-low` |
| `/opt/data/memory` | Named volume initialized `root:root` | `PermissionError` writing `rkb_memory.db` | Container logs / write failure under UID `10000` | `RUN mkdir -p /opt/data/memory && chown 10000:10000 /opt/data/memory` in `Dockerfile` |
| `rkb_lookup_catalog` | `redis` missing in `/opt/hermes/.venv` | `ModuleNotFoundError: No module named 'redis'` | Tool returns `tool_error` on catalog lookup | Install pinned `redis==8.2.0` in `/opt/hermes/.venv` during `docker build` |
| Exa MCP Discovery | `EXA_API_KEY=` empty with `enabled: true` | `missing_credentials` parks Exa + wastes startup/connect | Gateway startup warning / MCP status error | Set `mcp_servers.exa.enabled: false`; route knowledge lookups to `rkb_search_wiki` (`?mode=ro`) |
| SLA / Tool Loop | `max_turns: 3` + slow tool calls exceed `4,000 ms` | `WF-02` hits `INFRA_FAILURE` and trips circuit breaker | `WF-02` HTTP timeout `4000ms` / `WF-08` `3000ms` | Cap `max_turns: 2`, move memory recall/save to hooks, prompt single-turn `WF-08` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED_WIRE` | `401` / `403` | No (`4xx`) | Safe; no session turn persisted | Attach valid `Authorization: Bearer ${HERMES_API_SERVER_KEY}` |
| `RKB_ORIGIN_REJECTED` | `200` (wire JSON) | No (`4xx` semantic) | Safe; `rkb_terroir` vetoes before LLM | Render Argopuro redirection reply in `WF-02` |
| `RKB_SESSION_INVALID` | `400` | No (`4xx`) | Safe; `rkb_memory` hooks skip persistence | Supply `X-Hermes-Session-Id: rkb:tg:<chat_id>:v<epoch>` |
| `RKB_ROUTER_TIMEOUT` | `504` | Yes (`5xx`) | Safe via `idemp:tg:{update_id}` | `WF-02` increments `cb:failures:hermes` -> Tier 2/3; `WF-08` uses static HTML |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | `cloudflared -> n8n:5678` | Signed Telegram webhook `POST /webhook/tg` (Pola A `< 50 ms`) | Public routing to `:8642` or retired `bot:3000` |
| `TZ_EDGE -> TZ_INTERNAL` | `n8n` | Bearer-authenticated `POST http://hermes:8642/v1/chat/completions` + `X-Hermes-Session-Id` | Unauthenticated `:8642` calls (`services.bot` removed) |
| `TZ_INTERNAL -> TZ_PUBLIC` | `hermes` (`rkb_preprod_egress`) | Outbound HTTP/HTTPS solely to `ROUTER_BASE_URL` (`9router` `:20128/v1`) | Public inbound `ports:`, arbitrary web/browser tools (`disabled_toolsets`, `exa.enabled: false`), Sheets writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Legacy `services.bot` or caller hits `:8642` without Bearer key or `API_SERVER_KEY < 16` chars | Remove `services.bot`; enforce `>= 16`-char `API_SERVER_KEY` in `.env*.example` & fail-closed `401`/`403` | `L0` `test_lockdown_config.py` + `L3` live smoke |
| **Tampering** | Cross-customer / post-reset memory bleed or `SOUL.md` overwritten at first boot | Strict `\Arkb:tg:([0-9]+):v([0-9]+)\Z` hook scoping; bake `SOUL.md` owned `10000:10000` | `L1` `test_rkb_memory.py` + live container check |
| **Repudiation** | Silent `rkb_lookup_catalog` crash (`No module named 'redis'`) masked by mock tests | Bake `redis==8.2.0` in `/opt/hermes/.venv` + assert live import & catalog response | `L0` Dockerfile + `L3` live container smoke |
| **Info Disclosure** | Literal `OPENAI_API_KEY` secret in `docker-compose.dev.yml` (`CL-0020`) | Pass `${ROUTER_API_KEY:-}` without literal default; zero secrets in Git | `L0` `mise run lint:containers` (`--fail-on high`) |
| **Denial of Service** | `max_turns: 3` + Exa timeouts exhaust `4,000 ms` deadline or `bot` eats `256M` RAM | `max_turns: 2`, `exa.enabled: false`, `services.bot` removed, RSS `<= 1024 MiB` | `L0` config test + `L3` `docker stats` RSS gate |
| **Elevation of Privilege** | Container escapes UID `10000` or executes host toolsets via `rkb_preprod_egress` | UID `10000` non-root, zero host `ports:`, 11 disabled toolsets, `exa.enabled: false` | `L0` `test_lockdown_config.py` + `compose-lint` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - Never log `ROUTER_API_KEY`, `API_SERVER_KEY`, `HERMES_API_SERVER_KEY`, or `EXA_API_KEY`; live smoke probes assert status codes, model ID (`ag/gemini-4-hydrogen-low`), `SOUL.md` presence, writable `/opt/data/memory`, and RSS `<= 1024 MiB`.
- **Rollback Triggers:**
  - Halt pre-production cutover if `GET /health` fails, live `9router` inference returns `401` or empty model, `rkb_lookup_catalog` raises `ImportError`, `/opt/data/memory` raises `PermissionError`, `compose-lint --fail-on high` fails, or `rkb-hermes-preprod` RSS exceeds `1024 MiB`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `config.yaml`, `Dockerfile`, `SOUL.md`, `pyproject.toml`, `.env*.example`, `compose-lint`, `hadolint` | Static / pytest (`hermes/tests/test_lockdown_config.py`) | `mise run lint:containers` + `pytest` |
| `L1` | `rkb_memory` `pre_llm_call` / `post_llm_call` isolation & epoch rotation | `pytest` (`hermes/tests/test_rkb_memory.py`) | `mise run test:python` |
| `L2` | `WF-02` & `WF-08` `ag/gemini-4-hydrogen-low` wire contract & node cap `<= 25` | `bun test` + `n8n-lint` | `(cd workflows && bun test)` + `bun test tests/workflows/wf02-ux.test.ts` + `mise run lint:workflows` |
| `L3` | Built `docker-compose.preprod.yml` stack (`HERMES_LIVE_DOCKER=1` smoke + offline wire harness) | Live Docker preprod stack (`rkb-hermes-preprod`, `rkb-redis-preprod`, `rkb-n8n-preprod`) | `HERMES_LIVE_DOCKER=1 pytest hermes/tests/test_wire_integration.py` |
| `L4` | End-to-end evaluator (`tests/e2e/**`) | `planner` / `architect` only | `evaluateTestsE2eLock` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-004-01** | `hermes/config.yaml` MUST set `model.default: ${ROUTER_MODEL}`, `model.api_key: ${ROUTER_API_KEY}`, `gateway.platforms.api_server.direct_model_requests: true`, `agent.max_turns: 2`, and `mcp_servers.exa.enabled: false`. | `L0` `test_lockdown_config.py` | `RKB-MIG-107` |
| **INV-004-02** | `hermes/Dockerfile` MUST install pinned `redis==8.2.0` into `/opt/hermes/.venv`, create `/opt/data/memory` owned `10000:10000`, and copy RKB `SOUL.md` to `/opt/data/SOUL.md` (`10000:10000`). | `L0` `test_lockdown_config.py` + `L3` live container | `RKB-MIG-107` |
| **INV-004-03** | `hermes/pyproject.toml` MUST declare `redis==8.2.0` and `pytest>=8.0.0` without legacy `fastapi`/`uvicorn`/`httpx`/`src`, synced with `hermes/uv.lock`. | `L0` `test_lockdown_config.py` + `uv lock --check` | `RKB-MIG-107` |
| **INV-004-04** | `rkb_memory` MUST register `pre_llm_call` and `post_llm_call` hooks scoped strictly by `\Arkb:tg:([0-9]+):v([0-9]+)\Z` (`recent_N = 8`), leaving `rkb:outreach:*` untouched. | `L1` `test_rkb_memory.py` | `RKB-MIG-107` |
| **INV-004-05** | `docker-compose.preprod.yml` MUST omit `services.bot`, pass `ROUTER_API_KEY`, `OPENAI_BASE_URL`, and `ROUTER_MODEL=ag/gemini-4-hydrogen-low`, and keep `docker-compose.dev.yml` free of `compose-lint HIGH CL-0020`. | `L0` `lint:containers` + `test_lockdown_config.py` | `RKB-MIG-107` |
| **INV-004-06** | `.env.preprod.example` and `hermes/.env.example` MUST define `>= 16`-char key placeholders (`HERMES_API_SERVER_KEY` / `API_SERVER_KEY`) and `ROUTER_MODEL=ag/gemini-4-hydrogen-low`. | `L0` `test_lockdown_config.py` | `RKB-MIG-107` |
| **INV-004-07** | `WF-02` and `WF-08` MUST send `($env.ROUTER_MODEL \|\| 'ag/gemini-4-hydrogen-low')`, preserve `4000ms`/`3000ms` timeouts, and complete `WF-08` in 1 direct turn (`<= 25` nodes, `active: false`). | `L2` `wf02-ux.test.ts` + `lint:workflows` | `RKB-MIG-108` |
| **INV-004-08** | Live pre-prod container smoke MUST pass against built `docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build` (`/health`, `9router`, `rkb_lookup_catalog`, `rkb_memory`, `rkb_terroir`, RSS `<= 1024 MiB`). | `L3` `test_wire_integration.py` (`HERMES_LIVE_DOCKER=1`) | `RKB-MIG-108` |
