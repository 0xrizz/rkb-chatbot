---
id: RKB-04
title: "Brewing Consultation /v1/chat/completions & SessionDB FTS5"
feature_slug: "brewing-consultation"
status: resolved
ticket_role: implementation
priority: normal
estimate: 1
tdd_layer: L1
blocked_by: ["RKB-02"]
origin_issue: "BOT-03"
approved_dossiers: ["TECH-003-brewing-consultation.md"]
context_pointers: ["../dossiers/TECH-003-brewing-consultation.md#L73-L114", "../dossiers/TECH-003-brewing-consultation.md#L178-L194"]
scope_paths: ["hermes/src/api/**", "hermes/src/session_db.py", "hermes/tests/test_brew_rag.py"]
one_way_doors: ["hermes/**"]
verification_command: "uv run --project hermes pytest hermes/tests/test_brew_rag.py"
created_at: "2026-11-30"
---

# RKB-04: Brewing Consultation /v1/chat/completions & SessionDB FTS5

## Vertical Slice & Non-Goals

**Outcome (Caller -> Persistence):** Expose `POST /v1/chat/completions` (JSON + SSE `data: [DONE]`, `4,000 ms` hard timeout) in `hermes/src/api/**` backed by SQLite WAL `SessionDB` (`hermes/src/session_db.py`) with `INSERT`/`UPDATE`/`DELETE` FTS5 triggers, `sanitize_fts5_query`, `read_only=True` enforcement, and `OrderSlotPayload` `brewing_method_confirmed` gating.

**Non-Goals (Shape Up No-Gos):**
- Production `router.classai.id` credentials (use `ROUTER_BASE_URL` / mocked `httpx` transport in tests).
- Redis Lua stock reservation (`OrderLifecycle`) or Layer 1 terroir regex (`RKB-03`).

## Preconditions & Guardrails

- **Dependencies:** `RKB-02` resolved; `TECH-003-brewing-consultation.md` accepted.
- **ExecutionLease:** Verify via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json`. Never edit outside `ExecutionLease.scope_paths`.
- **One-Way Doors (`ONE_WAY_DOOR_GLOBS`):** `hermes/**` requires `approved_one_way_doors` on the active lease.
- **Evaluator Lock:** `tests/e2e/**` is restricted to `planner`/`architect`. Implementers MUST NOT edit `tests/e2e/**`.
- **Granular CLIs:** Use `.agents/scripts/` and scoped `pytest` targets only.

## Technical Seams & Rabbit Holes

- **Accepted Contracts:** `../dossiers/TECH-003-brewing-consultation.md` (`L73-L114`, `L178-L194`).
- **Public Seam:** `POST /v1/chat/completions` (`ChatCompletionRequest`), `SessionDB(db_path, read_only=...)`, and `OrderSlotPayload` validator.
- **RKB Limits & Rabbit Holes:**
  - Initialize writable WAL `state.db` in FastAPI lifespan BEFORE opening `?mode=ro` readers.
  - **Rabbit Hole to Avoid:** Never omit `AFTER UPDATE`/`AFTER DELETE` FTS5 triggers or allow `grind_size` changes to retain stale `brewing_method_confirmed=True`.

## Acceptance Criteria (Gherkin)

```gherkin
Feature: Brewing Consultation, SessionDB FTS5 & Grinding Gate

  Rule: /v1/chat/completions MUST recall SessionDB safely via sanitized FTS5 and enforce brewing_method_confirmed on ground profiles

    Scenario: Multi-turn FTS5 recall and SSE completion within 4000ms
      Given SessionDB is initialized in WAL mode with a prior "V60" turn for chat_id "1001"
      When a client posts to POST /v1/chat/completions with stream true and mocked 9router transport
      Then response status is 200 text/event-stream ending with finish_reason "stop" and data: [DONE]
      And FTS5 search with "NOT OR NEAR * ^ \" - !!! ???" completes without OperationalError

    Scenario: Read-only SessionDB rejects writes and upstream timeout returns 504
      Given SessionDB(db_path, read_only=True) is opened
      When append_turn is called on the read-only instance
      Then it raises PermissionError
      And an upstream 9router timeout (> 4000ms) returns 504 RKB_UPSTREAM_TIMEOUT

    Scenario Outline: Grinding irreversibility gate enforces brewing_method_confirmed
      Given an OrderSlotPayload with grind_size "<grind_size>" and brewing_method_confirmed <confirmed>
      When Pydantic v2 validates OrderSlotPayload
      Then validation outcome is "<outcome>"

      Examples:
        | grind_size    | confirmed | outcome              |
        | Biji Utuh     | false     | accepted             |
        | Giling Sedang | false     | needs_brewing_method |
        | Giling Halus  | true      | accepted             |
```

## TDD Execution & Verification Gate

1. **RED:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-04 --phase RED --json`; write failing tests in `hermes/tests/test_brew_rag.py`.
2. **GREEN:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-04 --phase GREEN --json`; implement `hermes/src/api/**` and `hermes/src/session_db.py`.
3. **REFACTOR:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-04 --phase REFACTOR --json`; keep `test_brew_rag.py` green.
4. **Verification Suite:**
   - `uv run --project hermes pytest hermes/tests/test_brew_rag.py`
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
   - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
   - `mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket RKB-04 --json`
   - `bun run .agents/scripts/sdd/cli.ts validate --feature brewing-consultation --json`

## Stop Conditions, Rollback & Output Contract

- **Return `NEEDS_CONTEXT` if:** `TECH-003` contract or `RKB-02` catalog loader interface is missing/ambiguous.
- **Return `BLOCKED` if:** Fix requires editing outside `scope_paths`, unapproved `ONE_WAY_DOOR_GLOBS`, or `tests/e2e/**`.
- **Rollback:** `git restore -- hermes/src/api hermes/src/session_db.py hermes/tests/test_brew_rag.py`, preserve `transcript.jsonl`, and revoke lease.
- **Required `ImplementerResponse` JSON:**

```json
{
  "status": "DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED",
  "files_changed": ["<path/relative/to/repo>"],
  "verification": {
    "command": "uv run --project hermes pytest hermes/tests/test_brew_rag.py",
    "exit_code": 0,
    "summary": "<observed pass/fail counts>"
  },
  "concerns_or_blocker": "Optional; required for DONE_WITH_CONCERNS, NEEDS_CONTEXT, or BLOCKED."
}
```
