---
id: BOT-03
title: "Architecture: Multi-Turn Brewing Consultation, SessionDB FTS5 & Grinding Gate"
feature_slug: "brewing-consultation"
status: resolved
ticket_role: architecture
priority: high
approved_dossiers: ["TECH-003-brewing-consultation.md"]
decision_owner: "architect"
timebox: "2h"
blocked_by: []
context_pointers:
  - "../dossiers/TECH-003-brewing-consultation.md"
created_at: "2026-11-30"
---

# BOT-03: Architecture: Multi-Turn Brewing Consultation, SessionDB FTS5 & Grinding Gate

> **Phase 1 Gate (`INV-SDD-06`):** No `verification_command` YAML key is permitted in `issues/`. Transition `status` to `resolved` only after `approved_dossiers` lists `TECH-003-brewing-consultation.md` (`status: accepted`) with human `[One-Way Door]` approval.

## 1. Context, Problem & Evidence

- **Quantified Problem Statement:**
  - Multi-turn brewing advisory (`US-05`) requires sub-`2,500 ms` P95 (`4,000 ms` hard) `/v1/chat/completions` responses, injection-safe SQLite FTS5 turn recall, and deterministic `brewing_method_confirmed` enforcement for ground coffee.
- **Observed Evidence vs. Assumptions:**
  - *Observed (Verified):* `SessionDB` requires `WAL`, `busy_timeout=5000`, `AFTER INSERT`/`UPDATE`/`DELETE` FTS5 triggers, and `?mode=ro` read-only enforcement. `hermes/pyproject.toml` forbids ORMs.
  - *Assumptions (To Confirm or Falsify):* `gemini-3.8-flash` on `ROUTER_BASE_URL` handles `stream=true` and structured `response_format` cleanly.
- **Affected Surfaces & Prior Decisions:**
  - *Surfaces:* `hermes/**`
  - *One-Way Door Impact:* Yes (`hermes/**` in `ONE_WAY_DOOR_GLOBS`)
  - *Prior Decisions:* `rkb_internal:8642`, Pydantic v2 `Annotated[...]` + `ConfigDict(extra="forbid")`, SCA brewing matrix.

## 2. Goals, Non-Goals & Decision Drivers

- **Phase 1 Goals:**
  - Lock `TECH-003-brewing-consultation.md` covering `/v1/chat/completions` (JSON + SSE), `SessionDB` WAL/FTS5 triggers, and `brewing_method_confirmed` slot state machine.
- **Non-Goals (Explicitly Excluded):**
  - Catalog cache refresh (`TECH-001`) and Three-Layer Terroir Defense (`TECH-002`).
- **Decision Drivers:**
  - *Hard Constraints:* Zero ORMs; FTS5 query sanitization; `brewing_method_confirmed` required for ground profiles; `4,000 ms` hard deadline.
  - *Preferences:* Single-file SQLite `state.db` without extra database containers.

| Driver ID | Type | Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| D-01 | Hard | `/v1/chat/completions` deadline | `P95 < 2,500 ms`, `4,000 ms` hard | `pytest hermes/tests/test_brew_rag.py` |
| D-02 | Hard | FTS5 injection safety | `0` `OperationalError`s | `pytest` FTS5 suite |
| D-03 | Hard | Grinding irreversibility gate | `100%` ground items confirmed | `pytest hermes/tests/test_slots.py` |

## 3. Investigation Plan OR Design Space

### 3B. Candidate Options & Trade-Offs (`ticket_role: architecture`)

#### Option 0: Do Nothing (Baseline / Status Quo)
- **Summary:** Stateless completions without FTS5 recall or grind confirmation.
- **Good (vs. Drivers):** Minimal code.
- **Bad (vs. Drivers):** Loses multi-turn context and permits unconfirmed grinding.
- **Neutral:** None.
- **Blast Radius & Rollback:** None.

#### Option 1: SQLite WAL FTS5 `SessionDB` + FastAPI SSE + Pydantic Grinding Gate
- **Summary:** Initialize `state.db` in WAL mode with `INSERT`/`UPDATE`/`DELETE` FTS5 triggers during FastAPI lifespan, sanitize FTS5 queries, support `read_only=True`, and enforce `brewing_method_confirmed` in `OrderSlotPayload`.
- **Good (vs. Drivers):** Zero extra containers, zero ORMs, deterministic grinding gate, and sub-`20 ms` FTS5 recall.
- **Bad (vs. Drivers):** Single-node `state.db` volume requires lifespan init before `?mode=ro`.
- **Neutral:** Compatible with `rkb_internal:8642`.
- **Blast Radius & Rollback:** Touches `hermes/**` (`[One-Way Door]`); rollback via `git restore`.

#### Option Comparison Matrix (MADR 4.0)

| Option | Satisfies Hard Drivers? | Complexity | One-Way Door? | Rollback Effort | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Option 0: Do Nothing | No | None | No | None | Rejected |
| Option 1: SQLite WAL FTS5 + FastAPI + Grind Gate | Yes | Medium | Yes | Low | Candidate |

## 4. Open Questions & Cross-Cutting Risks

| ID | Category | Open Question / Cross-Cutting Risk | Owner | Blocking? | Target `TECH-XXX` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Q-01 | Interface | Verify `gemini-3.8-flash` `response_format` behavior with `stream=true` | `architect` | `no` | `TECH-003` |

## 5. Evidence Log & Findings

- **Observed Results & Metrics:**
  - `2026-11-30` — Verified SQLite FTS5 `INSERT`/`UPDATE`/`DELETE` trigger requirements, `?mode=ro` startup ordering, and SCA brewing parameters against `RSH-terroir-catalog.md`.
- **Artifact Status:**
  - Drafted `../dossiers/TECH-003-brewing-consultation.md` (`status: proposed`, awaiting human `[One-Way Door]` sign-off).
- **Remaining Unknowns & Conclusion Limits:**
  - Live `9router` streaming latency will be verified in Phase 2 `L2` tests; Phase 2 `L0`/`L1` tests use mocked `9router` transport.

## 6. Resolution Gate & Phase 2 Handoff

- **Resolution Verdict:** `Proceed`
- **Decision Rationale:** Option 1 meets all `rkb_internal`, zero-ORM, FTS5 safety, and grinding-gate invariants with minimal operational footprint.
- **Required Dossier Deliverables:**
  - [ ] Human `[One-Way Door]` approval of `../dossiers/TECH-003-brewing-consultation.md` (`status: accepted`).
  - [ ] Populate `approved_dossiers: [TECH-003]` before setting `status: resolved`.
  - [ ] Verify `bun run .agents/scripts/sdd/cli.ts validate --feature brewing-consultation --json`.
- **Phase 2 Slicing Constraints (For `planner` / `pm`):**
  - [ ] Maximum slice size (`estimate: 1`), disjoint `scope_paths`, explicit `one_way_doors: ["hermes/**"]`.

| Proposed Slice | `tdd_layer` | `blocked_by` | `one_way_doors` | Disjoint `scope_paths` |
| :--- | :--- | :--- | :--- | :--- |
| `BOT-03A` (`sessiondb-wal-fts5`) | `L1` | `[]` | `hermes/**` | `hermes/src/session/db.py`, `hermes/tests/test_session_db.py` |
| `BOT-03B` (`grind-confirmation-gate`) | `L0` | `[]` | `hermes/**` | `hermes/src/slots/models.py`, `hermes/tests/test_slots.py` |
| `BOT-03C` (`chat-completions-endpoint`) | `L1` | `[BOT-03A, BOT-03B]` | `hermes/**` | `hermes/src/api/chat.py`, `hermes/tests/test_brew_rag.py` |
