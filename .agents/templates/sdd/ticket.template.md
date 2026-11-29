---
id: RKB-XXX
title: "<Concise Vertical Slice Title>"
feature_slug: "<feature-slug>"
status: open
ticket_role: implementation
priority: normal
estimate: 1
tdd_layer: L1
blocked_by: []
origin_issue: "RKB-XXX"
approved_dossiers: []
context_pointers: []
scope_paths:
  - "src/<domain>/<slice>.ts"
  - "tests/<domain>/<slice>.test.ts"
one_way_doors: []
verification_command: "mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json"
created_at: "<YYYY-MM-DD>"
---

# RKB-XXX: <Concise Vertical Slice Title>

<!-- STRIP-ON-AUTHOR: Guidance & Guardrails (remove all HTML comments when hydrating a real ticket so `exec/cli.ts brief --max-tokens 1200` stays < 1,200 tokens)
SPIDR Vertical Slicing Guide:
- Spike: Isolate unknown protocol/runtime behavior in Phase 1 `issues/` before authoring this ticket.
- Paths: Split happy path, negative/fail-closed path, and edge retries into separate `estimate: 1` tickets if > 5 files.
- Interfaces: Target the highest-level public seam (webhook route, CLI command, or service method), never internal helpers.
- Data: Cover one cohesive entity/keyspace (`idemp:tg:{id}`, `order:{id}:status`, `stock:{sku}`) per slice.
- Rules: Encode business/security invariants as explicit Gherkin `Rule:` + `Scenario:` + `Scenario Outline:` blocks.

DO:
1. Slice vertically end-to-end from caller/ingress to persistence.
2. Keep `scope_paths` minimal, disjoint from parallel wave tickets, and never include `tests/e2e/**`.
3. Keep `estimate: 1` (single session, <= 5 files). Split larger work into dependent slices via `blocked_by`.
4. Place `Acceptance Criteria (Gherkin)` BEFORE trailing checklists so brief tail-truncation never drops behavioral specs.
5. Link `origin_issue` and `approved_dossiers` (`TECH-XXX`) and use `context_pointers` to cite exact line ranges.

DON'T:
1. Do NOT write horizontal layer tasks ("add types only", "create helper file", "update schema only").
2. Do NOT paste full `TECH-XXX` prose or >12-line code blocks into the ticket; reference `context_pointers` instead.
3. Do NOT reference meta-harness CLI commands or external kit paths; use `.agents/scripts/...` and `.agents/templates/sdd/`.
4. Do NOT weaken existing test assertions or edit files outside `ExecutionLease.scope_paths`.
5. Do NOT touch `ONE_WAY_DOOR_GLOBS` (`scripts/lua/**`, `docker-compose*.yml`, `workers/**`, `workflows/**`, `hermes/**`) without `approved_one_way_doors`.
-->

## Vertical Slice & Non-Goals

**Outcome (Caller -> Persistence):** [Single end-to-end behavior from caller/user perspective: public entrypoint, state change, and deterministic output.]

**Non-Goals (Shape Up No-Gos):**
- [Explicitly excluded path, schema surface, or adjacent slice deferred to another ticket.]
- [Out-of-scope optimization or speculative abstraction.]

<!-- STRIP-ON-AUTHOR: Worked rkb-chatbot Mini-Example 1 (Pola A Ingress Slice)
**Outcome (Caller -> Persistence):** Telegram webhook `POST /webhook/tg` acquires `idemp:tg:{update_id}` (`SET ... NX EX 900`), enqueues payload to Redis stream `rkb:ingress`, and returns `200 OK` in `< 50 ms` (Pola A Fast-ACK).
**Non-Goals:** Synchronous Hermes `/v1/chat/completions` invocation, Google Sheets writes (Zero-Write Sheets), or dead-letter retry UI.
-->

<!-- STRIP-ON-AUTHOR: Worked rkb-chatbot Mini-Example 2 (Redis Lua CAS Slice)
**Outcome (Caller -> Persistence):** `reserveOrderStock(sku, qty, orderId)` executes atomic Lua CAS against `stock:{sku}` and `order:{orderId}:status`, returning `ok: true` or fail-closed `RKB_INSUFFICIENT_STOCK`.
**Non-Goals:** Payment-code ZSET (`10..99` / `100..999`) allocation or Redlock renewal loops (handled in separate slices).
-->

<!-- STRIP-ON-AUTHOR: Worked rkb-chatbot Mini-Example 3 (Hermes rkb_internal Bridge Slice)
**Outcome (Caller -> Persistence):** `dispatchHermesTurn(turn)` posts to `http://hermes:8642/v1/chat/completions` over `rkb_internal` (`172.28.10.0/24`) with `X-Trace-Id` and `15 s` timeout, persisting turn state to SQLite FTS5 `SessionDB`.
**Non-Goals:** Public internet egress from Hermes or multi-node session replication.
-->

## Preconditions & Guardrails

- **Dependencies:** `blocked_by` resolved; `approved_dossiers` accepted (`status: accepted`).
- **ExecutionLease:** Verify via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json`. Never edit outside `ExecutionLease.scope_paths`.
- **One-Way Doors (`ONE_WAY_DOOR_GLOBS`):** Never modify `scripts/lua/**`, `docker-compose*.yml`, `workers/**`, `workflows/**`, or `hermes/**` without `approved_one_way_doors` on the active lease.
- **Evaluator Lock:** `tests/e2e/**` is restricted to `planner`/`architect` (`evaluateTestsE2eLock`). Implementers MUST NOT edit `tests/e2e/**`.
- **Granular CLIs:** Use `.agents/scripts/` and scoped `mise run <task>` targets only; never run aggregate `mise run test` or `mise run lint`.

<!-- STRIP-ON-AUTHOR: TDD Layer Selection Guide (tdd_layer)
- L0: Pure schema/type/config validation (no I/O, < 100 ms).
- L1: Unit & boundary logic with injected mocks/fakes (default for single-slice business rules).
- L2: Container/HTTP/Docker integration (`rkb_internal`, n8n webhook -> Redis stream).
- L3: Real Redis 7.2 Lua CAS & ZSET tests on isolated test port (`16379`).
- L4: End-to-end evaluator suite (`tests/e2e/**`, locked to `planner` and `architect` only).
-->

## Technical Seams & Rabbit Holes

- **Accepted Contracts:** `../dossiers/TECH-XXX-<topic>.md` (read sections in `context_pointers`).
- **Public Seam:** `<moduleOrEndpointSignature>` — [input schema, state mutation, and deterministic return/error envelope].
- **RKB Limits & Rabbit Holes:**
  - [Pola A `< 50 ms` / `rkb_internal` (`172.28.10.0/24`) / Redis Lua `false` vs `nil` + `tonumber(ARGV)` / `idemp:tg:{update_id}` TTL.]
  - **Rabbit Hole to Avoid:** [Specific trap or over-engineering pitfall to skip.]

<!-- STRIP-ON-AUTHOR: Optional Trimmed Prototype Snippet (<= 12 lines max, delete if unused)
```typescript
// Seam signature only; never paste full implementations into tickets.
export interface ReserveStockInput {
  readonly sku: string;
  readonly qty: number;
  readonly orderId: string;
}
```
-->

## Acceptance Criteria (Gherkin)

```gherkin
Feature: <Slice Feature Name>

  Rule: <Core business or invariant rule enforced by this slice>

    Scenario: <Happy path observable behavior>
      Given <initial state and preconditions>
      When <public seam is invoked with valid input>
      Then <deterministic state change and response envelope>

    Scenario: <Negative / fail-closed boundary behavior>
      Given <precondition causing invalid state, lock contention, or schema mismatch>
      When <public seam is invoked>
      Then <fail-closed error code is returned and state remains unchanged>

    Scenario Outline: <Boundary & edge-case matrix>
      Given <precondition with <input_case>>
      When <public seam is invoked>
      Then <expected outcome <result>>

      Examples:
        | input_case        | result                |
        | <min_valid_value> | <expected_ok_status>  |
        | <zero_or_overmax> | <expected_error_code> |
```

<!-- STRIP-ON-AUTHOR: Worked rkb-chatbot Gherkin Mini-Example
```gherkin
Feature: Atomic Redis Stock Reservation

  Rule: Stock reservation MUST fail closed without negative inventory

    Scenario: Reserve available stock atomically
      Given SKU "argopuro-250g" has available stock 5 in Redis
      When reserveStock("argopuro-250g", 2, "ord-101") runs via Lua CAS
      Then stock becomes 3 and order "ord-101" status is "reserved"

    Scenario: Reject reservation when stock is insufficient
      Given SKU "argopuro-250g" has available stock 1 in Redis
      When reserveStock("argopuro-250g", 2, "ord-102") runs via Lua CAS
      Then it returns error "RKB_INSUFFICIENT_STOCK" and stock remains 1

    Scenario Outline: Reject invalid reservation quantities
      Given SKU "argopuro-250g" has available stock 5 in Redis
      When reserveStock("argopuro-250g", <qty>, "ord-103") runs
      Then it fails closed with "<error_code>"

      Examples:
        | qty | error_code          |
        | 0   | RKB_INVALID_PAYLOAD |
        | -1  | RKB_INVALID_PAYLOAD |
```
-->

## TDD Execution & Verification Gate

1. **RED:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease <ticket-id> --phase RED --json`; write failing test(s) and record failure in `transcript.jsonl`.
2. **GREEN:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease <ticket-id> --phase GREEN --json`; implement minimal code within `scope_paths` without weakening existing assertions.
3. **REFACTOR:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease <ticket-id> --phase REFACTOR --json`; remove duplication while keeping scoped tests green.
4. **Verification Suite:**
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2|L3> --json`
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
   - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
   - `mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket <ticket-id> --json`
   - `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json`

## Stop Conditions, Rollback & Output Contract

- **Return `NEEDS_CONTEXT` if:** Required `TECH-XXX` contract is missing/ambiguous, interface conflicts with `scope_paths`, or `blocked_by` is unresolved.
- **Return `BLOCKED` if:** Fix requires editing outside `scope_paths`, unapproved `ONE_WAY_DOOR_GLOBS`, `tests/e2e/**`, or exceeds complexity/retry bounds.
- **Rollback:** `git restore -- <paths>`, preserve `transcript.jsonl` evidence, and revoke lease via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease revoke --ticket <ticket-id> --json`.
- **Required `ImplementerResponse` JSON:**

```json
{
  "status": "DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED",
  "files_changed": ["<path/relative/to/repo>"],
  "verification": {
    "command": "<exact verification_command run>",
    "exit_code": 0,
    "summary": "<observed pass/fail counts>"
  },
  "concerns_or_blocker": "Optional; required for DONE_WITH_CONCERNS, NEEDS_CONTEXT, or BLOCKED."
}
```

<!-- STRIP-ON-AUTHOR: Self-Check Checklist (Remove before committing hydrated ticket)
- [ ] Frontmatter (`<= 20` lines): `ticket_role: implementation`, non-empty `scope_paths`, `estimate`, `tdd_layer`, `origin_issue`, `approved_dossiers`, `context_pointers`, `one_way_doors`, `verification_command`.
- [ ] Tail-truncation safe order: `Vertical Slice` -> `Preconditions` -> `Technical Seams` -> `Acceptance Criteria (Gherkin)` -> `TDD Gate` -> `Stop/Rollback/ImplementerResponse`.
- [ ] Gherkin includes `Rule:`, Happy `Scenario:`, Negative `Scenario:`, and `Scenario Outline:` + `Examples:`.
- [ ] Hydrated ticket (after stripping `STRIP-ON-AUTHOR` comments) is `< 1,200` tokens for `exec/cli.ts brief --max-tokens 1200`.
- [ ] `scope_paths` is disjoint from parallel wave tickets and excludes `tests/e2e/**`.
- [ ] Zero meta-harness CLI or external kit path references.
-->
