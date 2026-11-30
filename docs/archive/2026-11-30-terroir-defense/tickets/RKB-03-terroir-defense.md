---
id: RKB-03
title: "Three-Layer Argopuro Terroir Defense & OriginRejectedException"
feature_slug: "terroir-defense"
status: resolved
ticket_role: implementation
priority: normal
estimate: 1
tdd_layer: L1
blocked_by: ["RKB-02"]
origin_issue: "BOT-02"
approved_dossiers: ["TECH-002-terroir-defense.md"]
context_pointers: ["../dossiers/TECH-002-terroir-defense.md#L83-L116", "../dossiers/TECH-002-terroir-defense.md#L174-L186"]
scope_paths: ["hermes/src/terroir/**", "hermes/tests/test_terroir.py"]
one_way_doors: ["hermes/**"]
verification_command: "uv run --project hermes pytest hermes/tests/test_terroir.py"
created_at: "2026-11-30"
---

# RKB-03: Three-Layer Argopuro Terroir Defense & OriginRejectedException

## Vertical Slice & Non-Goals

**Outcome (Caller -> Persistence):** Enforce RKB's Three-Layer Terroir Defense in `hermes/src/terroir/**`: Layer 1 regex pre-hook injects `[GUARDRAIL TRIGGERED]` for external origins while passing `"Java Rengganis"`, Layer 2 maps sensory equivalents to canonical `RKB-*` SKUs, and Layer 3 Pydantic `AllowedSku` + `ValidationInfo.context["active_skus"]` raises `OriginRejectedException` (`422 RKB_ORIGIN_REJECTED`) on foreign SKUs.

**Non-Goals (Shape Up No-Gos):**
- `brewing_method_confirmed` grinding irreversibility gate or `SessionDB` FTS5 recall (handled in `RKB-04`).
- Redis Lua stock reservation (`scripts/lua/**`).

## Preconditions & Guardrails

- **Dependencies:** `RKB-02` resolved; `TECH-002-terroir-defense.md` accepted.
- **ExecutionLease:** Verify via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json`. Never edit outside `ExecutionLease.scope_paths`.
- **One-Way Doors (`ONE_WAY_DOOR_GLOBS`):** `hermes/**` requires `approved_one_way_doors` on the active lease.
- **Evaluator Lock:** `tests/e2e/**` is restricted to `planner`/`architect`. Implementers MUST NOT edit `tests/e2e/**`.
- **Granular CLIs:** Use `.agents/scripts/` and scoped `pytest` targets only.

## Technical Seams & Rabbit Holes

- **Accepted Contracts:** `../dossiers/TECH-002-terroir-defense.md` (`L83-L116`, `L174-L186`).
- **Public Seam:** `scan_terroir_inbound(text: str)` (Layer 1/2) and `TerroirGate.validate_sku(payload, active_skus)` raising `OriginRejectedException` (Layer 3).
- **RKB Limits & Rabbit Holes:**
  - Ban `java\s+preanger`, NEVER bare `java`, so `"Java Rengganis"` passes without false positives.
  - **Rabbit Hole to Avoid:** Do not raise `OriginRejectedException` when a canonical `RKB-*` SKU has `stock == 0` (return sold-out alternatives instead).

## Acceptance Criteria (Gherkin)

```gherkin
Feature: Three-Layer Argopuro Terroir Defense

  Rule: External coffee origins MUST be redirected politely and rejected deterministically at Layer 3 without blocking Java Rengganis

    Scenario: Layer 1 flags external origins while passing Java Rengganis
      Given the Layer 1 regex pre-hook is initialized with the 14 core tokens and extended safe aliases
      When inbound text is "Ada kopi Aceh Gayo atau Toraja?"
      Then scan_terroir_inbound injects the "[GUARDRAIL TRIGGERED]" directive
      And when inbound text is "Saya mau Java Rengganis Argopuro"
      Then scan_terroir_inbound does not trigger the guardrail

    Scenario: Layer 3 raises OriginRejectedException on foreign SKU or extra keys
      Given a tool payload with sku "EXT-GAYO-100" or unexpected field "discount_override"
      When Layer 3 Pydantic validation executes with ConfigDict(extra="forbid")
      Then it fails closed with OriginRejectedException (422 RKB_ORIGIN_REJECTED) or extra_forbidden

    Scenario Outline: Layer 3 SKU and stock outcome matrix
      Given canonical active_skus from cache:katalog_kopi
      When TerroirGate validates "<sku>" with extra_key "<extra>"
      Then validation outcome is "<outcome>"

      Examples:
        | sku           | extra | outcome             |
        | RKB-ARG-CIKAS | none  | accepted            |
        | EXT-GAYO-100  | none  | RKB_ORIGIN_REJECTED |
        | ARG-NAT-250   | none  | RKB_ORIGIN_REJECTED |
        | RKB-ARG-CIKAS | yes   | extra_forbidden     |
```

## TDD Execution & Verification Gate

1. **RED:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-03 --phase RED --json`; write 50-prompt adversarial & Layer 3 tests in `hermes/tests/test_terroir.py`.
2. **GREEN:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-03 --phase GREEN --json`; implement `hermes/src/terroir/**`.
3. **REFACTOR:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-03 --phase REFACTOR --json`; keep `test_terroir.py` green.
4. **Verification Suite:**
   - `uv run --project hermes pytest hermes/tests/test_terroir.py`
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
   - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
   - `mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket RKB-03 --json`
   - `bun run .agents/scripts/sdd/cli.ts validate --feature terroir-defense --json`

## Stop Conditions, Rollback & Output Contract

- **Return `NEEDS_CONTEXT` if:** `TECH-002` regex list or `RKB-02` `AllowedSku` contract is missing/ambiguous.
- **Return `BLOCKED` if:** Fix requires editing outside `scope_paths`, unapproved `ONE_WAY_DOOR_GLOBS`, or `tests/e2e/**`.
- **Rollback:** `git restore -- hermes/src/terroir hermes/tests/test_terroir.py`, preserve `transcript.jsonl`, and revoke lease.
- **Required `ImplementerResponse` JSON:**

```json
{
  "status": "DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED",
  "files_changed": ["<path/relative/to/repo>"],
  "verification": {
    "command": "uv run --project hermes pytest hermes/tests/test_terroir.py",
    "exit_code": 0,
    "summary": "<observed pass/fail counts>"
  },
  "concerns_or_blocker": "Optional; required for DONE_WITH_CONCERNS, NEEDS_CONTEXT, or BLOCKED."
}
```
