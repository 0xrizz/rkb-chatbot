---
id: TECH-001
title: "NousResearch Hermes Agent Docker Packaging, API Server, and Toolset Lockdown"
feature_slug: "hermes-nousresearch-migration"
issue_id: RKB-MIG-01
status: accepted
created_at: "2026-12-03"
---

# TECH-001: Hermes Agent Docker Packaging, API Server, and Toolset Lockdown

> [!NOTE]
> **Amended by `TECH-004` (`RKB-MIG-04`):** Adds `model.default: ${ROUTER_MODEL}`, `model.api_key: ${ROUTER_API_KEY}`, `gateway.platforms.api_server.direct_model_requests: true`, `agent.max_turns: 2`, `mcp_servers.exa.enabled: false`, `SOUL.md` baking (`/opt/data/SOUL.md`), `/opt/data/memory` UID `10000` ownership, pinned `redis==8.2.0` in `/opt/hermes/.venv`, `>= 16`-char `API_SERVER_KEY` placeholders, and `rkb_preprod_egress` scope reconciliation.

## 1. Decision Summary

`hermes/` runs the official `nousresearch/hermes-agent:v0.23.6` Docker image (pinned by immutable tag/digest per `INV-03`) inside `rkb_internal` (`172.28.10.0/24`) on port `8642`, exposing only the built-in OpenAI-compatible API server (`API_SERVER_ENABLED=true`, `API_SERVER_KEY`). Built-in host-mutating toolsets and cross-session global memory tools are globally disabled, while built-in `skills` and a strictly filtered Exa MCP server replace `browser`.

## 2. Container & Runtime Contract

- **Base Image**: `nousresearch/hermes-agent:v0.23.6` (pinned immutable tag/digest).
- **Entrypoint / Command**: `ENTRYPOINT ["/opt/hermes/docker/entrypoint-dispatch.sh"]`, command `gateway run` (`HERMES_HOME=/opt/data`, UID `10000`).
- **Persistent Volume / Layout (`/opt/data`)**:
  - `/opt/data/.env`: `API_SERVER_ENABLED=true`, `API_SERVER_KEY=${HERMES_API_SERVER_KEY}`, `HERMES_API_TIMEOUT=3`, `ROUTER_BASE_URL`, `EXA_API_KEY`.
  - `/opt/data/config.yaml`: Custom provider routing, turn/timeout caps, `mcp_servers.exa`, and `agent.disabled_toolsets`.
  - `/opt/data/plugins/rkb_*/`: Isolated RKB plugins (`plugin.yaml` + `__init__.py`).
  - `/opt/data/knowledge/`: Read-only Mount Argopuro roastery markdown wiki (`*.md`).
- **Network & Resource Limits (`docker-compose.dev.yml`)**:
  - Network: `rkb_internal` only (`0` public ports).
  - Memory limit: `mem_limit: 1024m` initial (`v0.23.6` min `1 GB` without `browser`/`computer_use`), with mandatory Phase 2 RSS measurement.

## 3. Global Toolset Lockdown, Routing & Exa MCP (`config.yaml`)

```yaml
model:
  provider: custom
  base_url: ${ROUTER_BASE_URL}
  api_mode: chat_completions

agent:
  max_turns: 3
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

plugins:
  hook_callback_timeout: 1

mcp_servers:
  exa:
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

- **Security Note (`memory` & `session_search` disabled)**: Verified in `v0.23.6` that built-in `memory` (`~/.hermes/memories/`) is global per profile and `session_search` queries all `state.db` sessions without `gateway_session_key` filtering. Both MUST remain in `agent.disabled_toolsets` to prevent cross-customer PII leakage across multi-tenant Telegram requests.
- **Built-in `skills` retained**: Non-host-mutating `skills` remains enabled for Roastery prompt/skill loading.
- **Zero Tier 2 Authority**: No `PAID`, `CANCELLED`, Google Sheets write, or Redis stock/paycode mutation tools exist.
- **Cleanroom Provenance & Lockdown Patterns**:
  - *Host-Escape Deny-List (`tenuo-ai/hermes-guests`, cleanroom)*: All 11 host-mutating and cross-session toolsets are statically denied in `config.yaml` (`agent.disabled_toolsets`) without installing external `tenuo` packages or running `hermes plugins install`.
  - *SDK-Boundary & Turn/Step Ceilings (`apoapostolov/hermes-agent-awesome-plugins`, cleanroom)*: `agent.max_turns: 3`, `HERMES_API_TIMEOUT=3`, and `mcp_servers.exa.timeout: 2` enforce bounded iteration/step budgets and prevent stalled external calls from breaching the `4,000 ms` Tier 1 SLA; plugins stay strictly inside the SDK surface with zero `.env` or `config.yaml` runtime mutation.
  - *Offline Admin Knowledge Vault (`tjboudreaux/hermes-wiki`, cleanroom)*: `/opt/data/knowledge/` adopts the Markdown `index.md`, `SCHEMA.md`, `entities/`, `concepts/`, `comparisons/` layout for offline admin curation only; the container mounts/serves it read-only (`?mode=ro` FTS5 projection).

## 4. Verification Criteria (Phase 2)

- `docker compose config` validates `hermes` service on `rkb_internal` with `1024m` limit and zero `0.0.0.0` port bindings.
- Config test asserts all 11 forbidden toolsets in `agent.disabled_toolsets`, `max_turns == 3`, `hook_callback_timeout == 1`, and `mcp_servers.exa.timeout == 2` with `tools.include: ["web_search_exa"]`.
- Container RSS benchmark confirms `<= 1024m` idle and active turn.
