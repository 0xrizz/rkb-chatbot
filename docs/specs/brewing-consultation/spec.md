---
title: Multi-Turn Brewing Consultation Draft Specification
feature_slug: brewing-consultation
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-05"
approved_dossiers:
  - TECH-003-brewing-consultation.md
status: living
author: architect
created_date: 2026-11-30
updated_date: 2026-11-30
version: 1.0.0
verified_commit: 749b33d5bc9ef5d0bcc01b371f9e40658c52e5ac
last_updated: 2026-11-30
---
# Living Spec: Multi-Turn Brewing Consultation

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/brewing-consultation/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/brewing-consultation/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature brewing-consultation --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
Deliver multi-turn Barista RKB advisory and SCA-standardized Argopuro brewing guidance over FastAPI `/v1/chat/completions`, backed by SQLite WAL FTS5 conversation recall (`SessionDB`) and a deterministic `brewing_method_confirmed` grinding irreversibility gate.

### Problem Statement
- **Trigger**: A customer asks for brewing recipes (V60, Aeropress, Tubruk) across multiple Telegram turns or selects a ground coffee option (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) without confirming their brewing device.
- **Current Behavior**: Without FTS5 turn recall, multi-turn preferences are lost; without a grinding gate, irreversible grinding occurs for the wrong brewer; without FTS5 query sanitization, punctuation or boolean tokens trigger `sqlite3.OperationalError`.
- **Impact**: Customers receive ruined grind profiles, inconsistent recipes, or 500 errors on punctuated Indonesian chat queries.

### Proposed Solution
Expose `POST /v1/chat/completions` on `hermes` (`rkb_internal:8642`) supporting both JSON (`stream=false`) and SSE (`stream=true`) within a `4,000 ms` hard deadline (`< 2,500 ms` P95). Persist turns in SQLite WAL `SessionDB` with full `INSERT`/`UPDATE`/`DELETE` FTS5 triggers, sanitized `sanitize_fts5_query` search, `read_only=True` recall mode, and enforce `brewing_method_confirmed` on all ground profiles using Pydantic v2 `Annotated[...]` + `ConfigDict(extra="forbid")`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): SCA Brewing Consultation & Multi-Turn `SessionDB` FTS5 Recall
- **Actor**: `Telegram End User` / `Hermes Co-Processor`
- **Why this priority**: Core advisory experience (`US-05`) connecting Argopuro roast/process profiles to SCA extraction parameters across multi-turn conversations.
- **Independent Test**: Append turns to a `tmp_path` SQLite `SessionDB`, query `/v1/chat/completions` with `stream=false` and `stream=true`, and verify SCA ratios (`1:15` V60, `1:14.3` Aeropress, `1:15` Tubruk) and FTS5 recall.
- **Acceptance Scenarios**:
  1. **Given** a prior turn in `SessionDB` mentions `"V60"` for `chat_id: "1001"`, **When** the customer asks `"Suhu airnya berapa?"` in the next turn, **Then** `SessionDB` FTS5 recalls `"V60"` and Hermes replies with `91-93°C`, `15 g` coffee, `225 ml` water, `Giling Sedang`, `2:15-2:30` extraction.
  2. **Given** a client requests `stream=true` on `POST /v1/chat/completions`, **When** Hermes responds, **Then** it emits valid `text/event-stream` `data: <ChatCompletionChunk>` frames ending with `finish_reason: "stop"` and `data: [DONE]`.

### Story 2 (P2): `brewing_method_confirmed` Grinding Irreversibility Gate
- **Actor**: `Hermes Slot Validator` / `Telegram End User`
- **Why this priority**: Grinding roasted beans is irreversible; confirming the brewing method prevents shipping incompatible grind sizes.
- **Independent Test**: Submit `OrderSlotPayload` variants (`Biji Utuh`, `Giling Sedang`, `Giling Halus`) to the Pydantic gate and assert `VALIDATION_FAILED` (`EMIT_INLINE_KEYBOARD`) when ground items lack `brewing_method_confirmed=True`.
- **Acceptance Scenarios**:
  1. **Given** `grind_size` is `"Biji Utuh"` and `brewing_method_confirmed` is `false`, **When** slot validation runs, **Then** validation passes without requiring a brewing device.
  2. **Given** `grind_size` is `"Giling Sedang"` and `brewing_method_confirmed` is `false`, **When** slot validation runs, **Then** Hermes returns `needs_brewing_method: true` and `action_required: "EMIT_INLINE_KEYBOARD"` prompting for V60, Aeropress, Tubruk, Espresso, or Cold Brew.
  3. **Given** a confirmed `"Giling Sedang"` turn is later changed to `"Giling Halus"`, **When** the slot updates, **Then** `brewing_method_confirmed` resets to `false` until the new device is confirmed.

### Story 3 (P3): FTS5 Injection Safety & `read_only=True` Enforcement
- **Actor**: `Hermes SessionDB`
- **Why this priority**: Protects SQLite FTS5 against syntax errors from user punctuation and enforces read-only isolation on recall paths.
- **Independent Test**: Query `SessionDB.search()` with `"NOT OR NEAR * ^ \" - !!! ???"` and call `append_turn()` on `SessionDB(read_only=True)`.
- **Acceptance Scenarios**:
  1. **Given** a query string containing `"NOT OR NEAR * ^ \" - !!! ???"`, **When** `sanitize_fts5_query` processes it, **Then** `SessionDB.search()` executes without `sqlite3.OperationalError` and returns `[]` for empty token sets.
  2. **Given** a `SessionDB` opened with `read_only=True` (`?mode=ro`), **When** `append_turn()` is called, **Then** it raises `PermissionError`.

### Edge Cases & Unwanted Behavior
- **FTS5 Index Corruption Prevention**: External-content `session_turns_fts` MUST define `AFTER INSERT`, `AFTER UPDATE`, and `AFTER DELETE` triggers so pruning or editing turns never corrupts the FTS5 index.
- **Startup Order (`mode=ro`)**: App lifespan MUST initialize `state.db` in writable WAL mode before any `read_only=True` reader opens `?mode=ro`.
- **Multi-Item Grinding Gate**: A multi-item order containing one `Biji Utuh` item and one unconfirmed `Giling Halus` item MUST fail validation on the ground item.
- **Router Timeout (`4,000 ms`)**: Upstream LLM router timeouts MUST return a bounded `504 RKB_UPSTREAM_TIMEOUT` envelope or graceful fallback without hanging n8n.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-001] OpenAI-Compatible `/v1/chat/completions` & SCA Consultation
When n8n posts a turn to `POST /v1/chat/completions` on `rkb_internal:8642`, Hermes SHALL validate the request with `ConfigDict(extra="forbid")`, recall relevant `SessionDB` turns, and return a JSON or SSE `chat.completion` response within `4,000 ms`.

#### Scenario: Multi-turn SSE and JSON consultation returns SCA parameters
```gherkin
Background:
  Given Hermes FastAPI lifespan initialized SessionDB in WAL mode
  And SessionDB holds a prior V60 turn for chat_id "1001"

Scenario: Multi-turn SSE and JSON consultation returns SCA parameters
  Given a valid ChatCompletionRequest for chat_id "1001" with stream true
  When the client posts to POST /v1/chat/completions
  Then the response status is 200 with media type text/event-stream
  And the stream ends with finish_reason "stop" and data: [DONE]
  And the advisory cites SCA V60 parameters (15 g, 225 ml, 91-93 C)
```

### Requirement: [REQ-002] Grinding Irreversibility Gate (`brewing_method_confirmed`)
While `grind_size` is a ground profile (`Giling Kasar`, `Giling Sedang`, `Giling Halus`), Hermes SHALL require `brewing_method_confirmed: true` before finalizing a purchasable item, and SHALL reset confirmation if `grind_size` changes.

#### Scenario Outline: Grinding gate enforces device confirmation per grind profile
```gherkin
Scenario Outline: Grinding gate enforces device confirmation per grind profile
  Given an OrderSlotPayload with grind_size "<grind_size>" and brewing_method_confirmed <confirmed>
  When the Pydantic slot gate validates the payload
  Then validation outcome is "<outcome>"

  Examples:
    | grind_size    | confirmed | outcome                      |
    | Biji Utuh     | false     | accepted                     |
    | Giling Sedang | false     | needs_brewing_method         |
    | Giling Halus  | true      | accepted                     |
```

### Requirement: [REQ-003] Sanitized FTS5 Recall & Read-Only Isolation
The `SessionDB` store SHALL sanitize FTS5 queries with alphanumeric token quoting, maintain `INSERT`/`UPDATE`/`DELETE` FTS5 triggers in WAL mode, and raise `PermissionError` on write attempts when `read_only=True`.

#### Scenario: FTS5 search neutralizes operator injection and enforces read-only mode
```gherkin
Scenario: FTS5 search neutralizes operator injection and enforces read-only mode
  Given SessionDB is initialized in WAL mode with AFTER INSERT, UPDATE, and DELETE FTS5 triggers
  When a caller searches with "NOT OR NEAR * ^ \" - !!! ???"
  Then search completes without sqlite3.OperationalError
  And calling append_turn on a read_only=True SessionDB raises PermissionError
```

## MODIFIED Requirements
None.

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `SessionTurn` | `(chat_id, id)` | `appended -> indexed -> recalled \| pruned` | Stored in SQLite `WAL` (`busy_timeout=5000`); synced to `session_turns_fts` via `INSERT`/`UPDATE`/`DELETE` triggers |
| `GrindConfirmationSlot` | `(trace_id, sku)` | `whole_bean \| unconfirmed_ground \| confirmed_ground` | Ground profiles MUST have `brewing_method_confirmed=True`; changing `grind_size` resets to `False` |

### State Transition Guardrails
- **Dependency Hygiene**: `hermes/pyproject.toml` runtime `dependencies` MUST stay minimal (`fastapi>=0.115.0`, `pydantic>=2.9.0`, `uvicorn>=0.32.0`, `redis`, `httpx`). Zero ORMs.
- **Pydantic Strictness**: All request, response, and slot models MUST use `Annotated[T, Field(...)]` and `ConfigDict(extra="forbid")`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | `/v1/chat/completions` P95 latency (mocked router) | `< 2,500 ms` (`4,000 ms` hard) | `pytest hermes/tests/test_brew_rag.py` |
| `SC-002` | FTS5 operator injection error rate | `0` `OperationalError`s | `pytest` FTS5 unit suite |
| `SC-003` | Grinding gate enforcement accuracy | `100%` across single & multi-item orders | `pytest hermes/tests/test_slots.py` |

---

## 6. Architectural & Seam Decisions

- **Proposed Dossier**:
  - `dossiers/TECH-003-brewing-consultation.md` — Defines `POST /v1/chat/completions` (JSON + SSE), `SessionDB` WAL/FTS5 triggers and `sanitize_fts5_query`, and `brewing_method_confirmed` slot state machine.
- **Bounded Surfaces Modified**:
  - `hermes/`: FastAPI `/v1/chat/completions` router, `SessionDB` SQLite WAL/FTS5 module, and `OrderSlotPayload` Pydantic gate.
- **Cross-Boundary Interactions**:
  - `n8n` -> `Hermes` (`rkb_internal:8642`): `POST /v1/chat/completions` (`4,000 ms` timeout).
  - `Hermes` -> `9router` (`ROUTER_BASE_URL`): OpenAI-compatible upstream LLM call.
  - `Hermes` -> `SQLite SessionDB`: Local `state.db` (`WAL`, `busy_timeout=5000`).
- **Public-Seam Testing Decisions**:
  - Test via `pytest` + FastAPI `TestClient` with `app.dependency_overrides` for `9router` mock transport, fake Redis, and `tmp_path` SQLite `state.db`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `SessionDB` `state.db` resides on a persistent Docker volume local to the `hermes` container.
- `gemini-3.8-flash` via `ROUTER_BASE_URL` supports OpenAI-compatible `stream=true` and `response_format`.

### Open Clarifications (Strictly <= 3 Markers)
1. `[NEEDS CLARIFICATION: Confirm exact response_format JSON schema compatibility for gemini-3.8-flash on ROUTER_BASE_URL when stream=true.]`

### Out of Scope
- Redis Lua CAS stock reservation (`OrderLifecycle`).
- External-origin regex and `OriginRejectedException` (`terroir-defense`, `TECH-002`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec Draft) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Define `AFTER INSERT`, `AFTER UPDATE`, and `AFTER DELETE` triggers on `session_turns_fts`. | Omit `UPDATE`/`DELETE` triggers and risk FTS5 index corruption. |
| Initialize `state.db` in writable WAL mode before opening `?mode=ro`. | Open `read_only=True` before lifespan creates `state.db`. |
| Reset `brewing_method_confirmed` to `False` when `grind_size` changes. | Carry stale `brewing_method_confirmed=True` across grind changes. |

---

## 9. Pre-Validation Self-Check Checklist

- [x] Frontmatter has `<= 15` lines, `target: rkb-chatbot`, `tier: "subfeature"`, `status: draft`.
- [x] `Capability Purpose` is `>= 50` characters without implementation file paths.
- [x] User scenarios are ordered `P1` -> `P2` -> `P3` with `Why this priority`, `Independent Test`, and `Edge Cases`.
- [x] Requirements use EARS + RFC 2119 (`<= 500` chars) with matching `#### Scenario:` and `Scenario:` names.
- [x] `[NEEDS CLARIFICATION: ...]` count is `<= 3`.
- [ ] `bun run .agents/scripts/sdd/cli.ts validate --feature brewing-consultation --json` passes with zero errors.
