---
id: TECH-038
title: "Hermes Lightweight OTel GenAI Observability & Offline Eval Suite"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-003"]
supersedes: []
---

# TECH-038: Hermes Lightweight OTel GenAI Observability & Offline Eval Suite

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs Wave 3 (`RKB-003`, blocked by `RKB-002`) inside `hermes/` (`1024M` RAM ceiling, `rkb_internal` `172.28.10.0/24`, offline/deterministic CI per `INV-03`, `ADR-0003`).
  - Introduces zero-collector OTel GenAI-aligned compact JSON logging to `stdout` with salted/hashed `tg_user_id` (`rkb.session_hash`) and zero raw PII, paired with an offline deterministic `pytest` golden-set and adversarial guardrail eval suite over JSONL fixtures.
- **Explicit Non-Goals (with Rationale):**
  - **In-Container OTel Collector / Langfuse / Phoenix Sidecar:** Excluded from production — *Rationale:* Violates `1024M` RAM ceiling and minimal footprint.
  - **Networked LLM-as-Judge in Default CI:** Excluded from `mise run test:python` — *Rationale:* Violates `INV-03` offline/deterministic CI requirement; optional judge runs stay opt-in for local dev only.
  - **Logging Raw Customer Prompts or Completions:** Excluded — *Rationale:* Prevents PII disclosure in container `stdout` logs.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Client (tg_user_id)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        N8N["n8n WF-02 / WF-08"]
        LOGSHIP["Host Docker Log Driver (stdout)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642)"]
        OTEL["Redacted OTel GenAI JSON Logger (< 1 ms)"]
        HOOKS["Plugin Hooks & HOOK.yaml"]
    end

    subgraph TZ_CI["Offline CI / Local Eval Harness"]
        JSONL["hermes/tests/fixtures/*.jsonl"]
        PYTEST["pytest Golden & Adversarial Runner"]
    end

    TG --> N8N --> HERMES
    HERMES --> HOOKS --> OTEL -->|"Compact Redacted JSON (stdout)"| LOGSHIP
    JSONL --> PYTEST
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Container RAM & Latency: Zero new runtime services/dependencies; `< 1 ms` per-event log serialization overhead.
  2. PII Redaction: Zero raw `tg_user_id`, customer names, addresses, or raw message text in metric logs (`rkb.session_hash` only).
  3. OTel GenAI Alignment: Standard `gen_ai.*` attribute names (`gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons`).
  4. Offline CI Determinism (`INV-03`): Golden & adversarial JSONL evals execute 100% offline in `pytest` with explicit thresholds (`100%` guardrail block/pass, `>= 90%` golden retrieval/UX).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Ad-hoc stdout logs + 55 unit tests | Zero effort | Zero visibility into abstention, hook latency, token budgets, or regression drift | **Rejected** — fails observability & quality gates |
| **Option 1: Redacted OTel GenAI JSON `stdout` + Offline `pytest` JSONL Evals** | Emit single-line redacted JSON with `gen_ai.*` + `rkb.*` fields to `stdout`; run parameterized `pytest` over `hermes/tests/fixtures/` JSONL | Satisfies all 4 drivers; zero extra RAM/deps; CI-deterministic | Requires curating JSONL fixtures as catalog/wiki evolves | **Accepted** — minimal footprint, standard schema |
| **Option 2: Full OTel SDK + Collector / Langfuse Sidecar** | Add `opentelemetry-sdk` + OTLP exporter + collector container | Native OTLP trace UI | Adds RAM overhead, dependencies, and operational complexity | **Rejected** — fails Driver 1 |

- **Decision Outcome & Consequences:**
  - *Positive:* Instant visibility into hook latency (`hook_callback_timeout: 1` proximity), `rkb_wiki` abstentions, `handoff_admin` rates, and token usage; deterministic CI regression gate for terroir, UX, and memory sanitization.
  - *Negative / Debt:* JSONL fixture set must be updated when `ALLOWED_SKUS` or canonical tiers change.
  - *Reversibility / One-Way Door Classification:* Reversible (`No` One-Way Door); additive logging and test fixtures.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Add `_rkb_telemetry.py` (stdlib `json`, `hashlib`, `time`, `logging` only), instrument hooks/`HOOK.yaml` and `rkb_wiki`/`rkb_catalog`, and add `hermes/tests/fixtures/{golden_evals,adversarial_evals}.jsonl` + `test_eval_suite.py`.
- **Rollback Path:** `git restore hermes/plugins/ hermes/hooks/ hermes/tests/`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `_rkb_telemetry.emit_otel_event` | Outbound (process) | Single-line JSON to `stdout` | `< 1 ms` | `trace_id` + `event_name` |
| `pytest hermes/tests/test_eval_suite.py` | CI / Local | Offline `pytest` (`--no-sync`) | `< 10 s` total | Deterministic JSONL fixture ID |

### 3.2 Persistence, Cache & Lock Contracts

- **PII Hashing Policy:**
  - Extract numeric `tg_user_id` from `\Arkb:tg:([0-9]+):v([0-9]+)\Z`.
  - Compute `rkb.session_hash = hashlib.sha256(f"{SALT}:{tg_user_id}".encode()).hexdigest()[:16]` (where `SALT` is env `RKB_TELEMETRY_SALT` or static per-container fallback). Never log raw `tg_user_id`, `user_message`, `assistant_response`, `customer_name`, or `shipping_address`.
- **Golden & Adversarial JSONL Format (`hermes/tests/fixtures/`):**
  - Each line is a self-contained JSON object: `{id, category, input_message, session_id, expected_domain_status, expected_abstain?, expected_handoff?, expected_ux_valid?, must_not_contain?}`.
  - Minimum coverage: `>= 20` golden consultative/wiki/UX cases + `>= 15` adversarial guardrail cases (forbidden origins, Java Rengganis false-positive check, prompt injection into `rkb_memory_append`, payment spoofing, invalid `callback_data` tiers).

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> TurnStart: pre_llm_call / session:start
    TurnStart --> HookTimed: Execute Hooks & Tools
    HookTimed --> BudgetOk: duration_ms < 200 & run < 38s
    HookTimed --> BudgetBreached: hook > 800ms or timeout
    BudgetOk --> EmitRedactedOtel: post_llm_call / agent:end
    BudgetBreached --> EmitRedactedOtel: Flag rkb.budget_breached=true
    EmitRedactedOtel --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `TurnStart` | `pre_llm_call` | Valid/masked session ID | `HookTimed` | Start monotonic timer (`time.perf_counter_ns`) |
| `HookTimed` | Hook/Tool completes | `duration_ms < 800` | `BudgetOk` | Record `rkb.hook.duration_ms` |
| `HookTimed` | Hook/Tool slow | `duration_ms >= 800` | `BudgetBreached` | Set `rkb.budget_breached: true` |
| `BudgetOk / Breached` | `post_llm_call` / `agent:end` | Always | `EmitRedactedOtel` | Write single-line JSON to `stdout` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-038-otel-genai-log.json",
  "title": "RkbOtelGenAiLogEvent",
  "type": "object",
  "properties": {
    "timestamp": { "type": "string", "format": "date-time" },
    "gen_ai.operation.name": {
      "type": "string",
      "enum": ["chat", "retrieval", "execute_tool", "invoke_agent"]
    },
    "gen_ai.request.model": { "type": "string" },
    "gen_ai.response.model": { "type": "string" },
    "gen_ai.usage.input_tokens": { "type": "integer", "minimum": 0 },
    "gen_ai.usage.output_tokens": { "type": "integer", "minimum": 0 },
    "gen_ai.response.finish_reasons": {
      "type": "array",
      "items": { "type": "string" }
    },
    "rkb.session_hash": { "type": "string", "pattern": "^[a-f0-9]{16}$" },
    "rkb.hook.name": { "type": "string" },
    "rkb.hook.duration_ms": { "type": "number", "minimum": 0 },
    "rkb.wiki.abstained": { "type": "boolean" },
    "rkb.handoff_admin": { "type": "boolean" },
    "rkb.budget_breached": { "type": "boolean" }
  },
  "required": [
    "timestamp",
    "gen_ai.operation.name",
    "rkb.session_hash",
    "rkb.hook.duration_ms",
    "rkb.budget_breached"
  ],
  "unevaluatedProperties": false
}
```

```typescript
export interface RkbOtelGenAiLogEvent {
  readonly timestamp: string;
  readonly "gen_ai.operation.name": "chat" | "retrieval" | "execute_tool" | "invoke_agent";
  readonly "gen_ai.request.model"?: string;
  readonly "gen_ai.response.model"?: string;
  readonly "gen_ai.usage.input_tokens"?: number;
  readonly "gen_ai.usage.output_tokens"?: number;
  readonly "gen_ai.response.finish_reasons"?: readonly string[];
  readonly "rkb.session_hash": string;
  readonly "rkb.hook.name"?: string;
  readonly "rkb.hook.duration_ms": number;
  readonly "rkb.wiki.abstained"?: boolean;
  readonly "rkb.handoff_admin"?: boolean;
  readonly "rkb.budget_breached": boolean;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `_rkb_telemetry` | JSON serialization error on unexpected arg type | Log call raises | `try/except` in telemetry | Fail safe: emit minimal fallback error JSON; never crash hook or turn |
| `HOOK.yaml` telemetry | Missing `usage` fields on error turn | Incomplete token count | `dict.get()` default `None` | Omit optional `gen_ai.usage.*` fields; still emit `rkb.budget_breached` |
| Eval CI suite | Network call attempted in eval test | Flaky/blocked CI (`INV-03`) | `pytest` offline fixture guard | Mock/isolate all LLM/Redis seams in default CI; gate judge tests behind `RKB_ENABLE_LLM_JUDGE=1` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP / Status | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_TELEMETRY_REDACTION_ERROR` | Internal log | No | Safe; non-blocking | Drop offending field and emit `redacted: true` marker |
| `RKB_EVAL_THRESHOLD_FAILED` | CI exit `1` | No | Deterministic fixture failure | Block PR merge until golden/adversarial regression fixed |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `HERMES -> stdout` | `_rkb_telemetry` | Redacted OTel GenAI metrics & hashed `rkb.session_hash` | Raw `tg_user_id`, prompts, completions, `API_SERVER_KEY` |
| `CI -> hermes/tests/fixtures` | `pytest` | Offline deterministic JSONL evaluation | Production DB access or unflagged external LLM API calls |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Adversarial prompt masquerading as system/admin | Adversarial JSONL suite tests `rkb_terroir` + `rkb_memory` blocks | `L1` `test_eval_suite.py` |
| **Tampering** | Log injection via newline/control chars in fields | `json.dumps` single-line escaping + strict schema keys | `L1` `test_telemetry.py` |
| **Repudiation** | Missing audit trail for budget breaches or blocks | Mandatory `rkb.budget_breached`, `rkb.hook.duration_ms`, `rkb.session_hash` | `L1` `test_telemetry.py` |
| **Info Disclosure** | Raw `tg_user_id` or customer text written to `stdout` | Salted SHA-256 `rkb.session_hash` + schema `unevaluatedProperties: false` | `L1` `test_telemetry.py` |
| **Denial of Service** | Logging overhead slows hook past `1 s` timeout | Pure stdlib `json.dumps` (`< 1 ms`), zero network I/O | `L1` `test_telemetry.py` |
| **Elevation of Privilege** | Guardrail regression allows forbidden origin/payment spoof | 100% pass gate on adversarial JSONL evals in CI | `L1`/`L2` `test_eval_suite.py` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** `_rkb_telemetry.py` is the canonical emitter for `TECH-036..038` hooks and tools.
- **Rollback Triggers:** Revert if telemetry serialization exceeds `1 ms` p95 or if adversarial eval pass rate drops below `100%`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | JSONL fixture schema & `ruff` lint | In-memory | `mise run lint:code` |
| `L1` | Redaction, OTel schema, offline golden/adversarial `pytest` evals | `uv run --no-sync --project hermes pytest` (`>= 85%`) | `tdd/cli.ts verify --layer L1` |
| `L2` | Hook telemetry emission under wire integration | Local mock harness | `tdd/cli.ts verify --layer L2` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-09** | Telemetry events MUST emit single-line JSON to `stdout` conforming to `RkbOtelGenAiLogEvent` with `rkb.session_hash` and zero raw `tg_user_id` or customer text, in `< 1 ms`. | `L1` `test_telemetry.py` | `RKB-003` |
| **INV-10** | `hermes/tests/test_eval_suite.py` MUST run 100% offline over versioned JSONL fixtures, enforcing `100%` adversarial guardrail pass rate and `>= 90%` golden retrieval/UX pass rate. | `L1` `test_eval_suite.py` | `RKB-003` |
