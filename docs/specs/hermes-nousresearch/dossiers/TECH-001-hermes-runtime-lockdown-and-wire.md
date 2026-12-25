---
id: TECH-001
title: "Hermes Runtime Lockdown, Packaging, Wire Contract & Parity Gates"
category: technical-spec
status: accepted
feature_slug: hermes-nousresearch
last_updated: 2026-12-25
supersedes:
  - TECH-001 (legacy docker/lockdown)
  - TECH-003 (legacy OpenAI wire & WF-02/WF-08 adaptation)
  - TECH-004 (preprod runtime parity & SOUL baking)
  - TECH-040 (catalog iteration budget & telemetry hook sys.path)
  - TECH-052 (prod runtime parity & smoke gate)
  - TECH-062 (fast hot-path & eager tools — revised by TECH-073)
  - TECH-066 (max_turns 3 & parallel tools — revised by TECH-073)
  - TECH-070 (brace extract fallback & 28s run budget)
  - TECH-073 (skills re-enablement & plugin contract sync)
---

# TECH-001: Hermes Runtime Lockdown, Packaging, Wire Contract & Parity Gates

> **[One-Way Door]**: Governs `hermes/**`, `docker-compose*.yml`, and `workflows/**` (`ONE_WAY_DOOR_GLOBS`). Requires explicit human approval (`approved_one_way_doors`) before Stage 4 execution.
> **Consolidation Note**: Canonical SSOT merging the 9 runtime/lockdown/wire/parity dossiers (`TECH-001`, `TECH-003`, `TECH-004`, `TECH-040`, `TECH-052`, `TECH-062`, `TECH-066`, `TECH-070`, `TECH-073`). Resolves historical `max_turns` drift (`3 -> 2 -> 4 -> 3 -> 5`) and `skills` toggle (`disabled` in `TECH-062` -> **enabled** in `TECH-073`) to match live `hermes/config.yaml`.

## 1. Context, Scope & Non-Goals

- **Runtime Basis**: Official `nousresearch/hermes-agent:v0.23.6` container (`HERMES_HOME=/opt/rkb-hermes`, non-root UID/GID `10000:10000`, `mem_limit: 1024m`) isolated on Docker bridge `rkb_internal` (`172.28.10.0/24`) on port `8642` with zero published host `ports:`.
- **Zero Tier 2 Authority**: Hermes holds zero settlement, Google Sheets write, or Redis stock/paycode mutation authority (`ADR-0001`, `ADR-0003`).
- **Explicit Non-Goals**:
  - Patching upstream `nousresearch/hermes-agent` source code.
  - Installing coding-agent harness tooling or external `tenuo` packages inside `hermes/`.
  - Custom HTTP endpoints (`/v1/outreach/copy` and custom HTTP `422 RKB_*` payloads are retired in favor of `POST /v1/chat/completions`).
  - Modifying `bot/**`, `workers/**`, or `scripts/**` in runtime-only config updates.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API"]
        CF["Cloudflare Tunnel (cloudflared)"]
        LLM["Upstream LLM Router (9router preprod / ClassAI prod)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        EDGE["services.bot (:3000) / n8n WF-01, WF-02, WF-08 (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24) + Scoped Egress"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        HERMES["Hermes v0.23.6 (:8642, UID 10000, max_turns=5, run_budget=28s)"]
        SQLITE[("SQLite WAL rkb_memory.db & Read-Only wiki.db (?mode=ro)")]
    end

    TG --> CF --> EDGE
    EDGE -->|"POST /v1/chat/completions + Bearer API_SERVER_KEY + X-Hermes-Session-Id"| HERMES
    HERMES -->|"MGET stock:{sku}, GET cache:katalog_kopi (redis==8.2.0)"| REDIS
    HERMES -->|"Local Read/Write (UID 10000)"| SQLITE
    HERMES -->|"rkb_preprod_egress / rkb_prod_egress HTTPS"| LLM
```

## 2. Container Packaging & Lockdown Contract (`hermes/config.yaml`)

`hermes/config.yaml` and `hermes/.hermes/config.yaml` MUST remain **byte-identical**.

### 2.1 Live Canonical Configuration Values (Verified vs `hermes/config.yaml`)

```yaml
model:
  default: ${ROUTER_MODEL}
  provider: custom
  base_url: ${ROUTER_BASE_URL}
  api_key: ${ROUTER_API_KEY}
  api_mode: chat_completions

providers:
  custom:
    request_timeout_seconds: 20
    models:
      coding-china-auto:
        prompt_caching: true

prompt_caching:
  cache_ttl: "1h"

gateway:
  api_server:
    history_tool_output_max_chars: 1500
  platforms:
    api_server:
      direct_model_requests: true

agent:
  max_turns: 5
  reasoning_effort: "low"
  api_max_retries: 0
  run_budget_seconds: 28
  auto_recovery_cycles: 0
  disabled_toolsets:
    - terminal
    - file
    - code_execution
    - web
    - search
    - browser
    - computer_use
    - cronjob
    - delegation
    - memory
    - session_search

tools:
  tool_search:
    enabled: "off"
  connectors:
    enabled: false

plugins:
  enabled: [rkb_terroir, rkb_wiki, rkb_catalog, rkb_memory]
  hook_callback_timeout: 1

mcp_servers:
  exa:
    enabled: true
    url: https://mcp.exa.ai/mcp
    headers:
      x-api-key: ${EXA_API_KEY}
    trust: untrusted
    timeout: 2
    connect_timeout: 5
    resources: false
    prompts: false
    tools:
      include:
        - web_search_exa
```

- **11 Disabled Toolsets (`skills` ENABLED)**: Built-in `memory` (global per profile) and `session_search` (queries all `state.db` sessions without `gateway_session_key` filtering) plus all 9 host-mutating/web toolsets stay statically denied. Built-in `skills` is **enabled** (per `TECH-073` revision of `TECH-062`) so Hermes can load the 3 focused SOPs via `skill_view` / `skills_list`; `skill_manage` is blocked fail-closed in customer/outreach sessions by `rkb_terroir.pre_tool_call` (see `TECH-002`).
- **Exa MCP Guardrail**: `hermes-agent:v0.23.6` registers 4 MCP utility stubs from `initialize` capabilities regardless of `resources: false` / `prompts: false`; `rkb_terroir.pre_tool_call` blocks those 4 utility tools. When `EXA_API_KEY` is unprovisioned in local/preprod environments, operators disable Exa (`enabled: false`) to prevent `missing_credentials` discovery failures; `rkb_search_wiki` remains the deterministic local fallback.
- **Hot-Path vs Off-Hot-Path Discipline**: `tools.tool_search.enabled: "off"` and `tools.connectors.enabled: false` bind core tools eagerly on Turn 1 without `Connector search failed (D32)` overhead. `auxiliary.title_generation.enabled: false`, `auxiliary.background_review.enabled: false`, and `compression.micro_compact: false` keep customer replies free of blocking auxiliary LLM calls. (Compaction tuning details live in `TECH-003`.)
- **Parallel Multi-Query Tool Rule**: System prompt instructs batching multiple `rkb_search_wiki` / `rkb_lookup_catalog` calls in parallel during Turn 1; `max_turns: 5` provides headroom for `skill_view` + parallel domain tools + final JSON synthesis while `run_budget_seconds: 28` bounds wall-clock duration below caller timeouts.

### 2.2 Dockerfile, Packaging & Auth Invariants

- **Base Image**: `nousresearch/hermes-agent:v0.23.6` (pinned immutable tag/digest per `INV-03`).
- **Non-Root Storage**: `RUN mkdir -p /opt/data/memory && chown 10000:10000 /opt/data/memory`; `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` (volume mounts must never shadow `/opt/rkb-hermes` config/plugins).
- **Single `SOUL.md` SSOT**: `COPY --chown=10000:10000 .hermes/ /opt/rkb-hermes/` copies `hermes/.hermes/SOUL.md` before first-boot seeding.
- **Pinned `redis` Dependency**: `/opt/hermes/.venv` installs pinned `redis==8.2.0`; `hermes/pyproject.toml` declares `dependencies = ["redis==8.2.0"]` and `[dependency-groups] dev = ["pytest>=8.0.0"]` (`testpaths = ["tests"]`, synced with `hermes/uv.lock`, no legacy `fastapi`/`pydantic`/`uvicorn`/`httpx`/`src`).
- **Bootstrap Key Length**: `API_SERVER_KEY` / `HERMES_API_SERVER_KEY` MUST be `>= 16` characters to satisfy the `v0.23.6` startup guard. No literal secret defaults in `docker-compose.dev.yml` (prevents `compose-lint HIGH CL-0020`).
- **Telemetry Hook `sys.path`**: `hermes/.hermes/hooks/rkb-telemetry/handler.py` inserts both `Path(__file__).resolve().parents[2]` (`/opt/rkb-hermes` in container) and `Path(__file__).resolve().parents[4]` (repo root in local `pytest`) into `sys.path` to import `plugins._rkb_telemetry.emit_otel_event`.

## 3. OpenAI Wire Contract (`POST /v1/chat/completions`) & `WF-02` / `WF-08`

- **Endpoint & Auth**: `http://hermes:8642/v1/chat/completions` with `Authorization: Bearer ${HERMES_API_SERVER_KEY}`.
- **Session Isolation Headers**:
  - Customer chat (`bot/` & `WF-02`): `X-Hermes-Session-Id: rkb:tg:${chat_id}:v${epoch}` and matching `X-Hermes-Session-Key`. `/reset_preferensi` increments Redis `session_epoch:${chat_id}` (`INCR`) to rotate epochs cleanly (`v1 -> v2`).
  - Proactive outreach (`WF-08`): `X-Hermes-Session-Id: rkb:outreach:${chat_id}:${order_id}` (isolated from consultation memory; single-turn zero-tool prompt).
  - Eval SUT probes (`eval-hermes`): `X-Hermes-Session-Id: rkb:tg:eval-<slug>` (strict regex `EVAL_SESSION_ID_RE`; skips `rkb_memory` SQLite persistence).
- **JSON Envelope in `choices[0].message.content`** (workaround because `v0.23.6` ignores `response_format`):

```json
{
  "reply": "<b>Rekomendasi Argopuro</b> ...",
  "domain_status": "OK | ORIGIN_REJECTED | VALIDATION_FAILED",
  "rkb_ux": {
    "editInPlace": false,
    "microCta": [
      { "label": "Pesan Cikasur 100g", "callback_data": "order:RKB-ARG-CIKAS:100g" }
    ]
  },
  "order_draft": null,
  "handoff_admin": null
}
```

- **Brace Extraction & Neutral `VALIDATION_FAILED` Fallback** (replaces legacy `ORIGIN_REJECTED` on terroir-clean parse errors):
  1. `transform_llm_output` runs terroir and non-canonical SKU checks first (`ORIGIN_REJECTED` for forbidden origins).
  2. Extracts `{...}` (`first_brace..last_brace`) when valid JSON is wrapped in prose or optional Markdown code fences.
  3. On terroir-clean, SKU-clean malformed/non-dict JSON, returns neutral `VALIDATION_FAILED` (`{"reply": "...", "domain_status": "VALIDATION_FAILED", "rkb_ux": null, "order_draft": null}`) rather than a false `ORIGIN_REJECTED` terroir error.
  4. Customer/eval sessions (`rkb:tg:*`) emitting raw plain text with no JSON object fail closed to `VALIDATION_FAILED` (see `TECH-002`); empty `session_id` fixtures and `rkb:outreach:*` retain plain-text passthrough for `WF-08`.
- **Workflow Constraints**: Both `WF-02` (`workflows/wf02-intake.json`) and `WF-08` (`workflows/wf08-proactive-outreach.json`) remain `<= 25` nodes and `active: false` in Git. `WF-08` retains its deterministic static Telegram HTML fallback on timeout/error.

## 4. Environment Parity & Live Smoke Gates

| Environment | Container Names | Router Base URL & Model | Network Egress | Smoke Flag |
| :--- | :--- | :--- | :--- | :--- |
| **Pre-Production** | `rkb-hermes-preprod`, `rkb-redis-preprod`, `rkb-bot-preprod` | `ROUTER_BASE_URL` (`9router`, `ag/gemini-4-hydrogen-low`) | `rkb_internal` + `rkb_preprod_egress` (no published `ports:`) | `HERMES_LIVE_DOCKER=1` |
| **Production** | `rkb-hermes-prod`, `rkb-redis-prod`, `rkb-bot-prod` | `https://router.classai.id/v1` (`coding-china-auto`), `HERMES_API_TIMEOUT=15` | `rkb_internal` + `rkb_prod_egress` (no published `ports:`) | `HERMES_LIVE_DOCKER=1 HERMES_LIVE_ENV=prod` |

- `test_live_preprod_container_smoke_gate` and `test_live_prod_container_smoke_gate` in `hermes/tests/test_wire_integration.py` stay offline-skipped unless `HERMES_LIVE_DOCKER=1` is set. When enabled, they verify `/health` `200`, unauthenticated `401`/`403`, Gayo `ORIGIN_REJECTED`, Argopuro `200`, DB UID `10000`, `rkb-bot-*` healthy on `rkb_internal`, and RSS `<= 1024 MiB`.
- Note on historical staging workaround: `services.bot` was previously retired from `docker-compose.preprod.yml` in favor of Pola A `n8n` ingress (`ADR-0003`) and later restored as `rkb-bot-preprod` / `rkb-bot-prod` running on `rkb_internal` (`:3000`); live smoke gates assert the active `rkb-bot-*` container is healthy.

## 5. Error Matrix & STRIDE Controls

| Code | HTTP | Retryable? | Action |
| :--- | :--- | :--- | :--- |
| `RKB_UNAUTHORIZED_WIRE` / `RKB_PROD_AUTH_INVALID` | `401`/`403` | No | Attach valid `Bearer API_SERVER_KEY` (`>= 16` chars) |
| `RKB_ORIGIN_REJECTED` | `200` (wire) | No | Deliver Argopuro redirection; skip `rkb_memory` persist |
| `RKB_VALIDATION_FAILED` | `200` (wire) | No | Neutral fallback (`rkb_ux: null, order_draft: null`) |
| `RKB_ROUTER_TIMEOUT` | `504` | Yes (`5xx`) | Caller trips breaker (`cb:state:hermes`) / static HTML fallback |

- **Spoofing**: Bearer `API_SERVER_KEY` (`>= 16` chars), zero public `ports:`.
- **Tampering**: Byte-identical `config.yaml` / `.hermes/config.yaml`, 11 disabled toolsets, `rkb_terroir` `skill_manage` block.
- **Info Disclosure**: Global `memory` / `session_search` disabled; zero secrets in Git (`compose-lint --fail-on high`).
- **DoS**: `max_turns: 5`, `run_budget_seconds: 28`, `request_timeout_seconds: 20`, `exa.timeout: 2`, `api_max_retries: 0`, `auto_recovery_cycles: 0`, `mem_limit: 1024m`.

## 6. Normative Invariants & Verification Mapping

| Invariant ID | Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **INV-RT-01** | `hermes/config.yaml` and `hermes/.hermes/config.yaml` MUST be byte-identical with `agent.max_turns: 5`, `agent.run_budget_seconds: 28`, `agent.reasoning_effort: "low"`, `gateway.platforms.api_server.direct_model_requests: true`, `prompt_caching.cache_ttl: "1h"`, `tools.tool_search.enabled: "off"`, `tools.connectors.enabled: false`, `plugins.hook_callback_timeout: 1`, and the 11 disabled toolsets (`skills` enabled). | `L0`/`L1` `hermes/tests/test_lockdown_config.py` |
| **INV-RT-02** | `hermes/Dockerfile` MUST install `redis==8.2.0` in `/opt/hermes/.venv`, own `/opt/data/memory` as `10000:10000`, and copy `.hermes/` to `/opt/rkb-hermes/`. | `L0`/`L1` `test_lockdown_config.py` + `L3` live smoke |
| **INV-RT-03** | `rkb-telemetry/handler.py` MUST insert both `parents[2]` (`/opt/rkb-hermes`) and `parents[4]` (repo root) into `sys.path` to resolve `plugins._rkb_telemetry`. | `L1` `hermes/tests/test_telemetry.py` |
| **INV-RT-04** | `transform_llm_output` MUST extract `{...}` from prose/fenced JSON and return neutral `VALIDATION_FAILED` (`rkb_ux: null, order_draft: null`) on terroir-clean/SKU-clean malformed JSON. | `L1` `hermes/tests/test_rkb_terroir.py` |
| **INV-RT-05** | `docker-compose.prod.yml` and `.env.prod.example` MUST preserve zero `ports:`, `1024M` limit, `HERMES_API_TIMEOUT=15`, `https://router.classai.id/v1`, `coding-china-auto`, and `>= 16`-char `HERMES_API_SERVER_KEY`; `docker-compose.dev.yml` MUST pass `compose-lint --fail-on high`. | `L0`/`L1` `test_lockdown_config.py` + `mise run lint:containers` |
| **INV-RT-06** | `WF-02` and `WF-08` MUST stay `<= 25` nodes, `active: false` in Git, and send `X-Hermes-Session-Id` + `Authorization: Bearer ...` on `POST /v1/chat/completions`. | `L2` `mise run lint:workflows` + `wf02-ux.test.ts` |
