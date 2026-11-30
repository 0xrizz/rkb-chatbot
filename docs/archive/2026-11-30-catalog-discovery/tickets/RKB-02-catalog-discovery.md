---
id: RKB-02
title: "Read-Only Redis Catalog Discovery & /refresh_catalog Contract"
feature_slug: "catalog-discovery"
status: resolved
ticket_role: implementation
priority: normal
estimate: 1
tdd_layer: L1
blocked_by: ["RKB-01"]
origin_issue: "BOT-01"
approved_dossiers: ["TECH-001-catalog-discovery.md"]
context_pointers: ["../dossiers/TECH-001-catalog-discovery.md#L74-L167", "../dossiers/TECH-001-catalog-discovery.md#L208-L215"]
scope_paths: ["hermes/src/catalog/**", "hermes/tests/test_catalog.py", "workflows/wf03-refresh-catalog.json"]
one_way_doors: ["hermes/**", "workflows/**"]
verification_command: "uv run --project hermes pytest hermes/tests/test_catalog.py"
created_at: "2026-11-30"
---

# RKB-02: Read-Only Redis Catalog Discovery & /refresh_catalog Contract

## Vertical Slice & Non-Goals

**Outcome (Caller -> Persistence):** Hermes loads `cache:katalog_kopi` from Redis in read-only mode, validates the 8 canonical `RKB-*` SKUs via `TerroirProductVO` (`Annotated[T, Field(...)]`, `ConfigDict(extra="forbid")`), overlays live `stock:{sku}` balances, and n8n `WF-03` (`workflows/wf03-refresh-catalog.json`) populates `cache:katalog_kopi` (`EX 300`) under `lock:refresh:katalog_kopi` (`NX PX 5000`).

**Non-Goals (Shape Up No-Gos):**
- Atomic stock decrement/reservation (`scripts/lua/**` `OrderLifecycle`).
- Direct Google Sheets HTTP calls from Hermes or any Google Sheets writes (Zero-Write Sheets).

## Preconditions & Guardrails

- **Dependencies:** `RKB-01` resolved; `TECH-001-catalog-discovery.md` accepted.
- **ExecutionLease:** Verify via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json`. Never edit outside `ExecutionLease.scope_paths`.
- **One-Way Doors (`ONE_WAY_DOOR_GLOBS`):** `hermes/**` and `workflows/**` require `approved_one_way_doors` on the active lease.
- **Evaluator Lock:** `tests/e2e/**` is restricted to `planner`/`architect`. Implementers MUST NOT edit `tests/e2e/**`.
- **Granular CLIs:** Use `.agents/scripts/` and scoped `pytest` targets only.

## Technical Seams & Rabbit Holes

- **Accepted Contracts:** `../dossiers/TECH-001-catalog-discovery.md` (`L74-L167`, `L208-L215`).
- **Public Seam:** `load_active_catalog(redis_client) -> list[TerroirProductVO]` and `workflows/wf03-refresh-catalog.json` `/refresh_catalog` webhook -> Redis `SET cache:katalog_kopi ... EX 300`.
- **RKB Limits & Rabbit Holes:**
  - `harga_200g_idr` and `harga_1kg_idr` are `int | None` exclusively for `RKB-DRP-ASSORT`; all other 7 SKUs require positive integers.
  - **Rabbit Hole to Avoid:** Never mutate `cache:katalog_kopi` on stock reads or raise `OriginRejectedException` when a canonical SKU has `stock:{sku} == 0`.

## Acceptance Criteria (Gherkin)

```gherkin
Feature: Read-Only Catalog Discovery & Stampede-Safe Refresh

  Rule: Hermes MUST serve active canonical SKUs from cache:katalog_kopi + stock:{sku} with zero Sheets reads

    Scenario: Active SKU discovery overlays live stock without Google Sheets calls
      Given Redis holds cache:katalog_kopi with RKB-ARG-CIKAS (status_aktif true) and RKB-ARG-HONEY (status_aktif false)
      And stock:RKB-ARG-CIKAS is "12.5"
      When the catalog loader reads active SKUs from Redis
      Then RKB-ARG-CIKAS is returned with 12.5 kg availability and RKB-ARG-HONEY is omitted
      And zero Google Sheets HTTP requests occur

    Scenario: Fail closed on cold cache or unknown SKU
      Given Redis returns nil for cache:katalog_kopi or contains unknown SKU "EXT-GAYO-100"
      When the catalog loader validates the payload
      Then it fails closed with RKB_CATALOG_UNAVAILABLE or ValidationError (extra_forbidden / literal_error)
      And prior valid cache in Redis is never overwritten by Hermes

    Scenario Outline: Canonical 8-SKU and nullable drip tier validation
      Given a TerroirProductVO payload for "<sku>" with harga_200g_idr <p200> and harga_1kg_idr <p1k>
      When Pydantic v2 validates TerroirProductVO
      Then validation result is "<result>"

      Examples:
        | sku            | p200  | p1k    | result   |
        | RKB-DRP-ASSORT | null  | null   | valid    |
        | RKB-ARG-CIKAS  | 75000 | 320000 | valid    |
        | ARG-NAT-250    | 75000 | 320000 | rejected |
```

## TDD Execution & Verification Gate

1. **RED:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-02 --phase RED --json`; write failing tests in `hermes/tests/test_catalog.py`.
2. **GREEN:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-02 --phase GREEN --json`; implement `hermes/src/catalog/**` and `workflows/wf03-refresh-catalog.json`.
3. **REFACTOR:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-02 --phase REFACTOR --json`; keep `test_catalog.py` green.
4. **Verification Suite:**
   - `uv run --project hermes pytest hermes/tests/test_catalog.py`
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
   - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
   - `mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket RKB-02 --json`
   - `bun run .agents/scripts/sdd/cli.ts validate --feature catalog-discovery --json`

## Stop Conditions, Rollback & Output Contract

- **Return `NEEDS_CONTEXT` if:** `TECH-001` schema or `RKB-01` scaffold is missing/ambiguous.
- **Return `BLOCKED` if:** Fix requires editing outside `scope_paths`, unapproved `ONE_WAY_DOOR_GLOBS`, or `tests/e2e/**`.
- **Rollback:** `git restore -- hermes/src/catalog hermes/tests/test_catalog.py workflows/wf03-refresh-catalog.json`, preserve `transcript.jsonl`, and revoke lease.
- **Required `ImplementerResponse` JSON:**

```json
{
  "status": "DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED",
  "files_changed": ["<path/relative/to/repo>"],
  "verification": {
    "command": "uv run --project hermes pytest hermes/tests/test_catalog.py",
    "exit_code": 0,
    "summary": "<observed pass/fail counts>"
  },
  "concerns_or_blocker": "Optional; required for DONE_WITH_CONCERNS, NEEDS_CONTEXT, or BLOCKED."
}
```
