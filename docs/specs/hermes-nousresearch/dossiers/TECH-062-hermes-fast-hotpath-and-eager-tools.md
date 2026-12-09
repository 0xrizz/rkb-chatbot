---
id: TECH-062
title: "Hermes Fast Hot-Path, Prompt Caching & Eager Core Tools"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-09"
decision_makers: ["architect"]
governing_tickets: ["ISS-001", "TKT-001"]
supersedes: []
---

# TECH-062: Hermes Fast Hot-Path, Prompt Caching & Eager Core Tools

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield configuration and lockdown-test evolution for `hermes-nousresearch` (`NousResearch/hermes-agent:v0.23.6`), governed by `ISS-001` and `TECH-001`..`TECH-052`.
  - Forensic profiling of live Telegram turns (`chat_id=7227123826`) identified 5 latency and reliability bottlenecks in `hermes/config.yaml`:
    1. Unbounded reasoning effort on `coding-china-auto` (`https://router.classai.id/v1`) and missing `providers.custom.models.coding-china-auto.prompt_caching: true` (`cache_read=0`).
    2. Misplaced `direct_model_requests` key (`gateway.api_server` instead of `gateway.platforms.api_server.direct_model_requests: true` per `gateway/platforms/api_server.py:1068-1069`).
    3. `tools.tool_search.enabled: "auto"` + `tools.connectors.enabled: true` + enabled `skills` toolset causing 5-turn discovery overhead (`skill_view` -> `tool_search` -> `tool_describe` -> `tool_call`) and `Connector search failed (D32)`.
    4. Synchronous hot-path `compression.micro_compact: true` (`threshold_tokens: 12000`, `idle_compact_after_seconds: 0`) and `auxiliary.title_generation` blocking customer replies (`59.51 s` > `HERMES_TIMEOUT_MS=45000`).
    5. `agent.max_turns: 4` diverging from `hermes/SOUL.md:21` (`max_turns: 2`).
  - **One-Way Door Impact:** `hermes/**` is in `ONE_WAY_DOOR_GLOBS`; Stage 4 execution requires `approved_one_way_doors: ["hermes/**"]` on the active `ExecutionLease`.
- **Explicit Non-Goals (with Rationale):**
  - **Switching `ROUTER_MODEL` away from `coding-china-auto`:** *Rationale:* `coding-china-auto` is the sole model available on `https://router.classai.id/v1`.
  - **Patching `NousResearch/hermes-agent` upstream (`tools/deferral.py`):** *Rationale:* Option A achieves eager Turn-1 binding purely via `hermes/config.yaml` without image rebuilds or upstream fork drift.
  - **Modifying `hermes/plugins/rkb_terroir` or `bot/` / `workflows/`:** *Rationale:* `bot-telegram` and `inventory-reservation` are handled in separate disjoint SDD slices.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge & Bot Gateway"]
        BOT["services.bot (:3000)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642, max_turns=2)"]
        PLUGINS["Eager Tools: rkb_search_wiki, rkb_lookup_catalog, web_search_exa"]
        BG["Async Daemon: background_review + idle_compact (1800s)"]
        SQLITE[("SQLite FTS5 rkb_memory.db / wiki.db (?mode=ro)")]
    end

    TG --> BOT -->|"POST /v1/chat/completions"| HERMES
    HERMES -->|"Turn 1 Eager Call"| PLUGINS
    HERMES -->|"Local Read/Write"| SQLITE
    HERMES -.->|"Post-Reply Daemon Thread"| BG
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Keep `ROUTER_MODEL=coding-china-auto` (`provider: custom`, `api_mode: chat_completions`).
  2. Eliminate 5-turn tool-discovery overhead and `Connector search failed (D32)` without patching `hermes-agent`.
  3. Keep customer reply hot-path free of synchronous LLM compaction/title calls so turns complete well within `HERMES_TIMEOUT_MS=45000` (`run_budget_seconds: 38`).
  4. Preserve all 11 forbidden host/global-memory toolsets plus `skills` in `agent.disabled_toolsets`, and maintain byte-static tool/prompt prefixes for `1h` prompt caching.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `max_turns: 4`, `micro_compact: true`, `tool_search: auto`, `skills` enabled | Zero config diff | `59.51s` hot-path stalls, `D32` connector errors, `cache_read=0` | **Rejected** — fails latency & reliability drivers |
| **Option 1: Eager Core Tools + Low Reasoning + Off-Hot-Path Maintenance (Option A)** | `reasoning_effort: "low"`, `prompt_caching: true` (`1h`), `tool_search: "off"`, `connectors.enabled: false`, `skills` disabled, `micro_compact: false`, `idle_compact_after_seconds: 1800`, `background_review.enabled: true`, `max_turns: 2` | Zero upstream patches; Turn-1 eager binding of `rkb_search_wiki`, `rkb_lookup_catalog`, `web_search_exa`; zero hot-path compaction stalls | Adds ~300 schema tokens for `web_search_exa` on Turn 1 | **Accepted** — minimal blast radius, 100% config-driven |
| **Option 2: Patch `tools/deferral.py`** | Exempt `rkb_*` plugins in Python while keeping `tool_search: "auto"` | Keeps `web_search_exa` deferred | Requires custom `hermes-agent` patch & image maintenance; `D32` / `skill_view` risk remains | **Rejected** — unnecessary upstream fork burden |

### 2.1 MADR Consequence & Reversibility Summary
- **Positive:** Turn 1 binds `rkb_search_wiki`, `rkb_lookup_catalog`, and `web_search_exa` directly; `D32` connector search errors are eliminated; `cache_control` markers and `1h` TTL activate on `coding-china-auto`; customer replies never block on `micro_compact` or `title_generation`.
- **Negative / Debt:** `hermes/tests/test_lockdown_config.py` hard-asserts legacy values (`max_turns == 4`, `micro_compact is True`, `gateway.api_server.direct_model_requests`) and must be updated atomically with `hermes/config.yaml`.
- **Reversibility:** Config-only change in `hermes/config.yaml` (and `hermes/.hermes/config.yaml`), reversible in one commit, though `hermes/**` is gated as a One-Way Door path.

## 3. Data Contracts & State Machine

### 3.1 Configuration Contract (`hermes/config.yaml` & `hermes/.hermes/config.yaml`)

```yaml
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
  max_turns: 2
  reasoning_effort: "low"
  api_max_retries: 0
  run_budget_seconds: 38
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
    - skills

tools:
  tool_search:
    enabled: "off"
  connectors:
    enabled: false

compression:
  enabled: true
  threshold_tokens: 32000
  target_ratio: 0.2
  protect_last_n: 8
  protect_first_n: 1
  hygiene_hard_message_limit: 40
  idle_compact_after_seconds: 1800
  micro_compact: false
  proactive_prune_tokens: 6000

auxiliary:
  title_generation:
    enabled: false
    model_upgrade_enabled: false
  compression:
    reasoning_effort: "low"
    timeout: 15
  background_review:
    enabled: true
```

### 3.2 Hot-Path vs Off-Conversation State Machine

```mermaid
stateDiagram-v2
    [*] --> TurnPreflight: POST /v1/chat/completions
    TurnPreflight --> Turn1EagerLLM: micro_compact=false, tokens < 32000
    TurnPreflight --> BoundedFallbackCompact: tokens >= 32000 (timeout=15s, effort=low)
    BoundedFallbackCompact --> Turn1EagerLLM: Summary ready
    Turn1EagerLLM --> ReplySent: Direct reply (1 turn) or 1 tool turn (max_turns=2)
    ReplySent --> BackgroundReview: Async daemon thread (background_review.enabled=true)
    ReplySent --> IdleCompaction: Session idle >= 1800s (gateway tick)
    BackgroundReview --> [*]: Superseded if new msg arrives (2s cancel)
    IdleCompaction --> [*]: Summary ready before next visit
```

| Current State | Event | Guard | Next State | Side Effect |
| :--- | :--- | :--- | :--- | :--- |
| `TurnPreflight` | Incoming chat turn | `micro_compact == false` AND `tokens < 32000` | `Turn1EagerLLM` | Zero preflight LLM calls |
| `TurnPreflight` | Incoming chat turn | `tokens >= 32000` | `BoundedFallbackCompact` | `auxiliary.compression` (`low`, `15s` timeout) |
| `Turn1EagerLLM` | Model response | `turns <= 2` AND `run_budget_seconds <= 38` | `ReplySent` | `cache_control` (`1h`) applied; zero `title_generation` |
| `ReplySent` | Post-reply hook | `background_review.enabled == true` | `BackgroundReview` | Async daemon thread; never blocks reply |
| `ReplySent` | Gateway housekeeping | `idle >= 1800s` | `IdleCompaction` | Compacts session off-hot-path |

## 4. Invariants, Verification Mapping & STRIDE Threat Model

### 4.1 Normative Invariants
- **INV-HERMES-062-01 (Eager Core Tools & Zero Discovery):** `tools.tool_search.enabled` SHALL be `"off"`, `tools.connectors.enabled` SHALL be `false`, and `skills` SHALL be present in `agent.disabled_toolsets` alongside all 11 forbidden toolsets (`L0`/`L1`: `hermes/tests/test_lockdown_config.py`).
- **INV-HERMES-062-02 (Bounded Reasoning & Prompt Caching):** `agent.max_turns` SHALL be `2`, `agent.reasoning_effort` SHALL be `"low"`, `providers.custom.models.coding-china-auto.prompt_caching` SHALL be `true`, and `prompt_caching.cache_ttl` SHALL be `"1h"` (`L0`/`L1`: `hermes/tests/test_lockdown_config.py`).
- **INV-HERMES-062-03 (Correct API Server Config Path):** `gateway.platforms.api_server.direct_model_requests` SHALL be `true` and `gateway.api_server.history_tool_output_max_chars` SHALL be `1500` (`L0`/`L1`: `hermes/tests/test_lockdown_config.py`).
- **INV-HERMES-062-04 (Off-Hot-Path Maintenance):** `compression.micro_compact` SHALL be `false`, `compression.threshold_tokens` SHALL be `32000`, `compression.idle_compact_after_seconds` SHALL be `1800`, `auxiliary.title_generation.enabled` SHALL be `false` (`model_upgrade_enabled: false`), `auxiliary.compression.reasoning_effort` SHALL be `"low"` (`timeout: 15`), and `auxiliary.background_review.enabled` SHALL be `true` (`L0`/`L1`: `hermes/tests/test_lockdown_config.py`).

### 4.2 STRIDE Threat Model
| Threat Category | Trust Zone | Mitigation |
| :--- | :--- | :--- |
| **Spoofing** | `TZ_EDGE -> TZ_INTERNAL` | Bearer `API_SERVER_KEY` (`>= 16` chars) required on `:8642`; no public `ports:` on Hermes. |
| **Tampering** | `TZ_INTERNAL` | `rkb_wiki` opens `wiki.db` with `?mode=ro`; `skills` & `terminal`/`file` toolsets disabled. |
| **Repudiation** | `TZ_INTERNAL` | Redacted OTel GenAI JSON telemetry (`rkb.session_hash`, `rkb.budget_breached`) emitted to `stdout`. |
| **Information Disclosure** | `TZ_INTERNAL` | `rkb_memory` epoch-scoped (`rkb:tg:<id>:v<epoch>`); prompt cache keyed on static prefix. |
| **Denial of Service** | `TZ_EDGE -> TZ_INTERNAL` | `micro_compact: false`, `title_generation.enabled: false`, `max_turns: 2`, `auxiliary.compression.timeout: 15`. |
| **Elevation of Privilege** | `TZ_INTERNAL` | All 11 host/global-memory toolsets + `skills` disabled; `rkb_terroir` fail-closed hooks. |
