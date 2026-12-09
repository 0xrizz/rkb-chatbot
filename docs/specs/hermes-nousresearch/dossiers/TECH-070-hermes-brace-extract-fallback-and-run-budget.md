---
id: TECH-070
title: "Hermes Brace Extraction, Neutral VALIDATION_FAILED Fallback & 28s Run Budget"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-10"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-001"
  - "TKT-001"
supersedes:
  - "TECH-062 (agent.run_budget_seconds: 38)"
  - "TECH-068 (ORIGIN_REJECTED fallback on terroir-clean/SKU-clean malformed_json)"
---

# TECH-070: Hermes Brace Extraction, Neutral `VALIDATION_FAILED` Fallback & 28s Run Budget

> **[One-Way Door Approval Required]**: Modifies `hermes/**` (`hermes/plugins/rkb_terroir/__init__.py`, `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/tests/**`). Explicit human approval obtained via `/grilling` (`Q1`–`Q3` locked `2026-12-10`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield remediation for `hermes-nousresearch` (`v1.1.6 -> v1.1.7`), governed by `ISS-001`.
  - Root cause verified from live Telegram test (`2026-12-10`, `rkb:tg:7227123826:v5`):
    1. `transform_llm_output` in `hermes/plugins/rkb_terroir/__init__.py:241-247` ran `json.loads(stripped)` directly without `{...}` brace extraction and returned `_origin_rejected_json()` (`domain_status: "ORIGIN_REJECTED"`) on `malformed_json` even when zero forbidden origin and zero non-canonical SKU were present.
    2. `agent.run_budget_seconds: 38` (`hermes/config.yaml:29`) is checked between turns; a `40.2s` LLM call triggered a wrap-up notice and a `20.3s` second LLM call (`60.7s` total), racing `bot`'s `60s` `AbortSignal.timeout`.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `bot/**`, `workflows/**`, `workers/**`, or `scripts/qa-live/**`:** `bot/src/clients.ts` already extracts `{...}` and handles `VALIDATION_FAILED`; `docker-compose*.yml` timeout headroom (`90000 ms`) is owned by `prod-runtime` `TECH-071`.
  - **Changing `max_turns: 3`, `request_timeout_seconds: 20`, or `disabled_toolsets`:** Lockdown invariants remain unchanged.

```mermaid
flowchart TD
    LLM["LLM Raw Output (unwrapped)"] --> TERROIR{"Forbidden origin or\nnon-canonical SKU?"}
    TERROIR -->|"Yes"| REJ["ORIGIN_REJECTED\n(_origin_rejected_json)"]
    TERROIR -->|"No"| BRACE["Extract {...} (first_brace..last_brace)\nif JSON-like or fenced"]
    BRACE --> PARSE{"json.loads succeeds\n& isinstance(dict)?"}
    PARSE -->|"Yes"| UX["Validate rkb_ux -> OK\n(strip rkb_ux if invalid)"]
    PARSE -->|"No"| VAL["VALIDATION_FAILED\n(neutral fallback reply, rkb_ux: null)"]
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Prose-wrapped valid JSON from the LLM MUST parse cleanly as `OK` instead of triggering `malformed_json`.
  2. Terroir-clean, SKU-clean `malformed_json` MUST NOT emit `ORIGIN_REJECTED` (Gunung Argopuro terroir error); it MUST return `VALIDATION_FAILED` with a neutral customer-friendly fallback.
  3. `agent.run_budget_seconds` MUST be lowered from `38` to `28` (and synced between `hermes/config.yaml` and `hermes/.hermes/config.yaml`) so slow turns + wrap-up stay within `HERMES_TIMEOUT_MS=90000`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep strict `json.loads` + `_origin_rejected_json()` + `run_budget_seconds: 38` | Zero diff | False `ORIGIN_REJECTED` & `60s` timeout races persist | **Rejected** |
| **Option 1: `{...}` Extraction + Neutral `VALIDATION_FAILED` + `run_budget_seconds: 28`** | Extract `first_brace..last_brace`, return neutral `VALIDATION_FAILED` on terroir-clean parse failure, set `run_budget_seconds: 28` | Fixes both root causes cleanly; matches `bot/src/clients.ts` | Touches `hermes/**` (One-Way Door) | **Accepted** |

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `hermes/plugins/rkb_terroir/__init__.py`, `hermes/tests/test_rkb_terroir.py`, `hermes/config.yaml`, `hermes/.hermes/config.yaml`, and `hermes/tests/test_lockdown_config.py`, then verify via `pytest`.
- **Rollback Path:** `git restore` the 5 files and rebuild/restart `rkb-hermes-prod`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `transform_llm_output(payload, context)` | Internal Hook | Python in-process (`hold_stream=True`) | `< 1 ms` | Stateless |
| `hermes/config.yaml` (`agent.run_budget_seconds`) | Config SSOT | YAML (`hermes/.hermes/config.yaml` byte-identical) | `28 s` | N/A |

### 3.2 Neutral `VALIDATION_FAILED` Envelope Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-070-validation-failed-envelope.json",
  "title": "ValidationFailedEnvelope",
  "type": "object",
  "properties": {
    "reply": { "type": "string", "minLength": 1 },
    "domain_status": { "const": "VALIDATION_FAILED" },
    "rkb_ux": { "type": "null" },
    "order_draft": { "type": "null" }
  },
  "required": ["reply", "domain_status", "rkb_ux", "order_draft"],
  "additionalProperties": false
}
```

### 3.3 Public-Seam Verification

- `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py hermes/tests/test_lockdown_config.py`
- `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
