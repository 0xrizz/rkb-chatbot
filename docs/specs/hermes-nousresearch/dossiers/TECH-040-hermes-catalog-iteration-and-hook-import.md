---
id: TECH-040
title: "Hermes Catalog Iteration Budget, Telemetry Hook sys.path & Preprod Smoke Alignment"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-005"]
supersedes: []
---

# TECH-040: Hermes Catalog Iteration Budget, Telemetry Hook `sys.path` & Preprod Smoke Alignment

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield runtime defect remediation for `hermes-nousresearch` (`RKB-005`) affecting `hermes/.hermes/config.yaml`, `hermes/config.yaml`, `hermes/.hermes/hooks/rkb-telemetry/handler.py`, and `hermes/tests/test_wire_integration.py`.
  - Touches `hermes/**` (`ONE_WAY_DOOR_GLOBS`); requires explicit `one_way_doors: ["hermes/**"]` on the Phase 2 ticket and `ExecutionLease`.
- **Explicit Non-Goals (with Rationale):**
  - **Re-enabling Disabled Toolsets:** None of the 11 locked-down host/memory toolsets (`terminal`, `file`, `code_execution`, `web`, `search`, `browser`, `computer_use`, `cronjob`, `delegation`, `memory`, `session_search`) are re-enabled. — *Rationale:* Violates `ADR-0003` and `TECH-001` lockdown.
  - **Tier 2 Settlement Authority:** Hermes remains strictly read-only on `cache:katalog_kopi` and `stock:{sku}`. — *Rationale:* Tier 2 mutations belong to `WF-04`/`WF-06`/`WF-07`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        BOT["rkb-bot-preprod (:3000)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["rkb-hermes-preprod (:8642, max_turns=4)"]
        HOOK["rkb-telemetry/handler.py (parents[2]=/opt/rkb-hermes)"]
        REDIS[("rkb-redis-preprod (:6379)")]
    end

    TG --> BOT -->|"POST /v1/chat/completions (45s)"| HERMES
    HERMES -->|"rkb_lookup_catalog (<= 4 turns)"| REDIS
    HERMES -->|"session/turn hook"| HOOK
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Live catalog/price lookup (`rkb_lookup_catalog` + `skills/` view + final synthesis) requires up to 4 agent turns without triggering `Iteration budget exhausted (2/2)` or burning turns on unconfigured hosted connector probing (`D32`).
  2. `rkb-telemetry/handler.py` MUST resolve `plugins._rkb_telemetry` inside `/opt/rkb-hermes` (`parents[2]`) as well as repository root (`parents[4]`) without raising `ModuleNotFoundError`.
  3. `test_live_preprod_container_smoke_gate` MUST reflect `TECH-039`/`TKT-011` where `rkb-bot-preprod` is intentionally active and healthy on `rkb_internal`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `max_turns: 2`, `parents[4]`, `bot_absent` check | Zero diff | Live catalog queries exhaust budget; hook fails; live smoke fails | **Rejected** — fails all 3 drivers |
| **Option 1: `max_turns: 4` + `parents[2]`/`parents[4]` `sys.path` + `bot_healthy` Smoke** | Raise `max_turns` to `4`, disable unused hosted connector probing if configurable, add `parents[2]` to `sys.path`, assert `rkb-bot-preprod` healthy | Bounded latency (`run_budget_seconds: 38` < `45s`), dual-path import, live smoke parity | Slight increase in max LLM round-trips per turn | **Accepted** — minimal blast radius |
| **Option 2: Unbounded `max_turns` (`>= 10`)** | Allow unconstrained tool loops | Never hits turn cap | Breaches `45000 ms` bot/n8n HTTP timeout | **Rejected** — violates latency SLA |

- **Decision Outcome & Consequences:**
  - *Positive:* Eliminates `Iteration budget exhausted (2/2)` on `cache:katalog_kopi` / `stock:{sku}` queries, restores `rkb-telemetry` OTel JSON emission in `rkb-hermes-preprod`, and aligns `HERMES_LIVE_DOCKER=1` smoke gate.
  - *Negative / Debt:* Max 4 turns can approach `run_budget_seconds: 38` if upstream LLM is slow; `request_timeout_seconds: 20` and `run_budget_seconds: 38` remain hard caps.
  - *Reversibility / One-Way Door Classification:* `hermes/**` is a One-Way Door glob (`ONE_WAY_DOOR_GLOBS`); reversible via `git restore` + container rebuild.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` | Inbound (`rkb_internal`) | HTTP + `Bearer API_SERVER_KEY` | `run_budget_seconds: 38` (`< 45s` caller) | `X-Hermes-Session-Id` |
| `rkb-telemetry/handler.py` | Internal Hook | Python in-process (`HOOK.yaml`) | `hook_callback_timeout: 1` s (non-blocking) | `event` + `session_id` |
| `test_live_preprod_container_smoke_gate` | Verification (`L2`) | Docker CLI + HTTP `:8642` | `45 s` probe timeout | `HERMES_LIVE_DOCKER=1` |

### 3.2 Configuration & Import Path Contract

- **`hermes/.hermes/config.yaml` & `hermes/config.yaml` (must remain in parity):**
  - `agent.max_turns: 4` (raised from `2`).
  - `agent.run_budget_seconds: 38` (preserved below `bot/` `45000 ms` timeout).
  - `agent.disabled_toolsets`: all 11 forbidden toolsets preserved intact.
  - If `hermes-agent` supports disabling hosted connector probing (e.g. `connectors.enabled: false` or equivalent validated config key), set it; otherwise document that `D32` warning is non-fatal when `connectors` is unconfigured.
- **`hermes/.hermes/hooks/rkb-telemetry/handler.py`:**
  - Insert both `Path(__file__).resolve().parents[2]` (`/opt/rkb-hermes` in container) and `Path(__file__).resolve().parents[4]` (repo root in local `pytest`) into `sys.path` if absent, then import `emit_otel_event` from `plugins._rkb_telemetry` (or `hermes.plugins._rkb_telemetry`).
- **`hermes/tests/test_wire_integration.py`:**
  - Replace `if "rkb-bot-preprod" in running: raise AssertionError(...)` and `result["bot_absent"]` with a check that `rkb-bot-preprod` is running and healthy (`docker inspect` health status `healthy` and connected to `rkb_internal`).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> TurnStart: POST /v1/chat/completions
    state TurnLoop {
        [*] --> Reasoning: turn <= 4
        Reasoning --> ToolCall: rkb_lookup_catalog / rkb_search_wiki
        ToolCall --> Reasoning: result within run_budget_seconds (38s)
        Reasoning --> FinalAnswer: JSON envelope ready
    }
    TurnStart --> TurnLoop: rkb-telemetry hook loaded
    TurnLoop --> Completed: emit_otel_event (stdout)
    TurnLoop --> BudgetCapped: turn == 4 or 38s elapsed
    BudgetCapped --> Completed: summarize response
    Completed --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> TurnStart` | `SESSION_TURN` | `API_SERVER_KEY` valid | `TurnLoop` | `rkb-telemetry` resolves `plugins._rkb_telemetry` |
| `Reasoning -> ToolCall` | `TOOL_INVOKED` | `turn < 4` and `elapsed < 38s` | `ToolCall` | Read-only Redis/SQLite lookup |
| `Reasoning -> FinalAnswer` | `ENVELOPE_READY` | Valid RKB JSON envelope | `Completed` | Redacted OTel JSON to `stdout` |
| `TurnLoop -> BudgetCapped` | `BUDGET_REACHED` | `turn == 4` or `elapsed >= 38s` | `Completed` | `rkb.budget_breached: true` logged |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-040-hermes-runtime-config.json",
  "title": "HermesRuntimeBudgetConfig",
  "$defs": {
    "TelemetryHookImport": {
      "type": "object",
      "properties": {
        "hermesHomeRoot": { "type": "string", "const": "/opt/rkb-hermes" },
        "module": { "type": "string", "const": "plugins._rkb_telemetry" }
      },
      "required": ["hermesHomeRoot", "module"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "max_turns": { "type": "integer", "minimum": 4, "maximum": 4 },
    "run_budget_seconds": { "type": "integer", "minimum": 10, "maximum": 38 },
    "bot_container_healthy": { "type": "boolean", "const": true },
    "telemetry": { "$ref": "#/$defs/TelemetryHookImport" }
  },
  "required": ["max_turns", "run_budget_seconds", "bot_container_healthy", "telemetry"],
  "unevaluatedProperties": false
}
```

```typescript
export interface TelemetryHookImport {
  readonly hermesHomeRoot: "/opt/rkb-hermes";
  readonly module: "plugins._rkb_telemetry";
}

export interface HermesRuntimeBudgetConfig {
  readonly max_turns: 4;
  readonly run_budget_seconds: number;
  readonly bot_container_healthy: true;
  readonly telemetry: TelemetryHookImport;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `hermes/.hermes/config.yaml` | Drift vs `hermes/config.yaml` | Wrong `max_turns` in container | `test_lockdown_config.py` | Keep both YAML files identical (`max_turns: 4`) |
| `rkb-telemetry/handler.py` | `ModuleNotFoundError` in container | Hook disabled at startup | `[hooks] Error loading hook` log | Insert `parents[2]` (`/opt/rkb-hermes`) + fail-safe `try/except` |
| `test_wire_integration.py` | Fails when `rkb-bot-preprod` runs | `HERMES_LIVE_DOCKER=1` fails | `pytest` exit code 1 | Assert `rkb-bot-preprod` healthy on `rkb_internal` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_HERMES_UNAUTHORIZED` | `401` | No (`4xx`) | Safe; no turn executed | Verify `API_SERVER_KEY` |
| `RKB_HERMES_BUDGET_TIMEOUT` | `504` | Yes (`5xx`) | Safe to retry with same `X-Hermes-Session-Id` | Fallback to `/menu` if breaker open |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | `rkb-bot-preprod` | `POST /v1/chat/completions` on `:8642` | Host shell, `memory` toolset, Redis writes |
| `TZ_INTERNAL -> Hook` | `rkb-telemetry` | Read-only `stdout` OTel JSON emission | Raising uncaught exceptions into turn loop |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Unauthenticated `:8642` call | `API_SERVER_KEY` Bearer check | `L2` `test_wire_integration.py` |
| **Tampering** | Re-enabling forbidden toolsets during edit | `disabled_toolsets` 11-item assertion | `L1` `test_lockdown_config.py` |
| **Repudiation** | Missing turn telemetry due to broken hook | `parents[2]` `sys.path` fix | `L1` `test_telemetry.py` |
| **Info Disclosure** | Raw PII in `rkb-telemetry` logs | `emit_otel_event` SHA-256 session hash | `L1` `test_telemetry.py` |
| **Denial of Service** | Unbounded turns exceeding `45s` SLA | `max_turns: 4` + `run_budget_seconds: 38` | `L1` `test_lockdown_config.py` |
| **Elevation of Privilege** | Hosted connector / external tool escape | `disabled_toolsets` + `rkb_internal` | `L2` `test_wire_integration.py` |

## 6. Observability, Invariants & Traceability

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L1` | Config parity, hook import, telemetry redaction | `pytest` offline | `mise run test:python` |
| `L2` | Wire integration + `HERMES_LIVE_DOCKER=1` smoke | `rkb_internal` Docker | `tdd/cli.ts verify --layer L2` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `hermes/.hermes/config.yaml` and `hermes/config.yaml` MUST set `agent.max_turns: 4` and preserve all 11 `disabled_toolsets`. | `L1` `test_lockdown_config.py` | `RKB-005` |
| **INV-02** | `rkb-telemetry/handler.py` MUST resolve `plugins._rkb_telemetry` from `/opt/rkb-hermes` (`parents[2]`) and repo root (`parents[4]`). | `L1` `test_telemetry.py` | `RKB-005` |
| **INV-03** | `test_live_preprod_container_smoke_gate` MUST assert `rkb-bot-preprod` is running and healthy on `rkb_internal`. | `L2` `test_wire_integration.py` | `RKB-005` |
