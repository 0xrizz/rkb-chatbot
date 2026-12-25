---
title: "Multi-Turn Brewing Consultation Living Specification"
feature_slug: brewing-consultation
target: rkb-chatbot
tier: subfeature
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#us-05"
approved_dossiers:
  - TECH-003-brewing-consultation.md
  - TECH-032-brewing-guides-sca-alignment.md
status: living
author: architect
created_date: 2026-11-30
version: 1.0.2
verified_commit: 75a430ff136f458805bfe4eb02712c40c63fe183
last_updated: 2026-12-25
---
# Living Spec: Multi-Turn Brewing Consultation

---

## 1. Purpose & Problem Framing

### Capability Purpose
Deliver multi-turn Barista RKB advisory and SCA-standardized Argopuro brewing guidance over FastAPI `/v1/chat/completions`, backed by SQLite WAL FTS5 conversation recall (`SessionDB`), an SCA-aligned `hermes/knowledge/brewing-guides.md` corpus (`wiki.db`), and a deterministic `brewing_method_confirmed` grinding irreversibility gate.

### Problem Framing & Resolution Summary
- **Multi-Turn Recall, Grinding Gate & FTS5 Safety (`TECH-003`)**: Customers asking for brewing recipes (V60, Aeropress, Tubruk) across multiple Telegram turns need persistent context; selecting a ground coffee profile (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) without confirming the brewing device risks irreversible mis-grinding; punctuated queries risk `sqlite3.OperationalError` in FTS5. Resolved via SQLite WAL `SessionDB` with `INSERT`/`UPDATE`/`DELETE` FTS5 triggers, `sanitize_fts5_query`, `read_only=True` isolation, and Pydantic v2 `brewing_method_confirmed` enforcement.
- **SCA Parameter Parity (`TECH-032`)**: Previously, `hermes/knowledge/brewing-guides.md` drifted from the normative V60 brew time (`2:15-2:30`) and omitted the Aeropress `1:14.3` ratio. **Implemented State**: `hermes/knowledge/brewing-guides.md:53,97` now specifies `2:15-2:30` for V60 and `:90` specifies `1:14.3` for Aeropress, served deterministically via `rkb_search_wiki` (`hermes/plugins/rkb_wiki/__init__.py:311`).

### Implemented Architecture
Expose `POST /v1/chat/completions` on `hermes` (`rkb_internal:8642`) supporting both JSON (`stream=false`) and SSE (`stream=true`) within a `4,000 ms` hard deadline (`< 2,500 ms` P95). Persist turns in SQLite WAL `SessionDB` with full `INSERT`/`UPDATE`/`DELETE` FTS5 triggers, sanitized `sanitize_fts5_query` search, `read_only=True` recall mode, SCA-aligned `hermes/knowledge/brewing-guides.md`, and enforce `brewing_method_confirmed` on all ground profiles using Pydantic v2 `Annotated[...]` + `ConfigDict(extra="forbid")`.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): SCA Brewing Consultation & Multi-Turn `SessionDB` FTS5 Recall
- **Actor**: `Telegram End User` / `Hermes Co-Processor`
- **Why this priority**: Core advisory experience (`US-05`) connecting Argopuro roast/process profiles to SCA extraction parameters across multi-turn conversations.
- **Independent Test**: Append turns to a `tmp_path` SQLite `SessionDB`, query `/v1/chat/completions` with `stream=false` and `stream=true`, and verify SCA ratios (`1:15` V60, `1:14.3` Aeropress, `1:15` Tubruk) and FTS5 recall.
- **Acceptance Scenarios**:
  1. **Given** a prior turn in `SessionDB` mentions `"V60"` for `chat_id: "1001"`, **When** the customer asks `"Suhu airnya berapa?"` in the next turn, **Then** `SessionDB` FTS5 recalls `"V60"` and Hermes replies with `91-93°C`, `15 g` coffee, `225 ml` water, `Giling Sedang`, `2:15-2:30` extraction.
  2. **Given** a client requests `stream=true` on `POST /v1/chat/completions`, **When** Hermes responds, **Then** it emits valid `text/event-stream` `data: <ChatCompletionChunk>` frames ending with `finish_reason: "stop"` and `data: [DONE]`.
  3. **Given** `hermes/knowledge/brewing-guides.md` is indexed into `wiki.db`, **When** `rkb_search_wiki` queries V60 or Aeropress, **Then** V60 brew time is `2:15-2:30` and Aeropress ratio is `1:14.3`.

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

## 3. Requirements (OpenSpec + EARS + Gherkin)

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

### Requirement: [REQ-004] SCA V60 & Aeropress Parameter Parity in Knowledge Base (`TECH-032`)
`hermes/knowledge/brewing-guides.md` SHALL specify V60 brew time `2:15-2:30` and Aeropress ratio `1:14.3` so `rkb_search_wiki` answers match the normative SCA parameters in this specification. *(Originally tracked as delta `REQ-001` in `TECH-032-brewing-guides-sca-alignment.md`.)*

#### Scenario: Brewing guides match SCA V60 brew time and Aeropress ratio
```gherkin
Scenario: Brewing guides match SCA V60 brew time and Aeropress ratio
  Given hermes/knowledge/brewing-guides.md is updated
  When test_rkb_wiki.py queries V60 and Aeropress guidance
  Then V60 brew time is "2:15-2:30"
  And Aeropress ratio is "1:14.3"
```

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `SessionTurn` | `(chat_id, id)` | `appended -> indexed -> recalled \| pruned` | Stored in SQLite `WAL` (`busy_timeout=5000`); synced to `session_turns_fts` via `INSERT`/`UPDATE`/`DELETE` triggers |
| `GrindConfirmationSlot` | `(trace_id, sku)` | `whole_bean \| unconfirmed_ground \| confirmed_ground` | Ground profiles MUST have `brewing_method_confirmed=True`; changing `grind_size` resets to `False` |
| `BrewingGuideWiki` | `hermes/knowledge/brewing-guides.md` | `indexed -> queried` | V60 brew time `2:15-2:30`; Aeropress ratio `1:14.3` |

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
| `SC-004` | SCA brewing-guide parameter parity | V60 `2:15-2:30`, Aeropress `1:14.3` | `pytest hermes/tests/test_rkb_wiki.py` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-003-brewing-consultation.md` — Defines `POST /v1/chat/completions` (JSON + SSE), `SessionDB` WAL/FTS5 triggers and `sanitize_fts5_query`, and `brewing_method_confirmed` slot state machine.
  - `dossiers/TECH-032-brewing-guides-sca-alignment.md` — Aligns `hermes/knowledge/brewing-guides.md` V60 brew time (`2:15-2:30`) and Aeropress ratio (`1:14.3`) with normative SCA parameters.
- **Bounded Surfaces Modified**:
  - `hermes/`: FastAPI `/v1/chat/completions` router, `SessionDB` SQLite WAL/FTS5 module, `OrderSlotPayload` Pydantic gate, and `hermes/knowledge/brewing-guides.md`.
- **Cross-Boundary Interactions**:
  - `n8n` / `bot` -> `Hermes` (`rkb_internal:8642`): `POST /v1/chat/completions`.
  - `Hermes` -> `9router` (`ROUTER_BASE_URL`): OpenAI-compatible upstream LLM call.
  - `Hermes` -> `SQLite SessionDB`: Local `state.db` (`WAL`, `busy_timeout=5000`).
  - `Hermes rkb_wiki` -> `wiki.db`: Read-only FTS5 lookup indexed from `hermes/knowledge/brewing-guides.md`.
- **Public-Seam Testing Decisions**:
  - Test via `pytest` + FastAPI `TestClient` with `app.dependency_overrides` for `9router` mock transport, fake Redis, and `tmp_path` SQLite `state.db`.
  - **Prior Art**: `hermes/tests/test_rkb_wiki.py`, `hermes/tests/test_brew_rag.py`, `hermes/tests/test_slots.py`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `SessionDB` `state.db` resides on a persistent Docker volume local to the `hermes` container.
- `gemini-3.8-flash` via `ROUTER_BASE_URL` supports OpenAI-compatible `stream=true` and `response_format`.

### Open Clarifications
1. Confirm exact `response_format` JSON schema compatibility for `gemini-3.8-flash` on `ROUTER_BASE_URL` when `stream=true`.

### Out of Scope
- Redis Lua CAS stock reservation (`OrderLifecycle`).
- External-origin regex and `OriginRejectedException` (`terroir-defense`, `TECH-002`).

---

## 8. Authoring Guardrails (`DO` vs `DON'T`)

| `DO` (Conforming Spec) | `DON'T` (Anti-Pattern / Rejection Cause) |
| :--- | :--- |
| Define `AFTER INSERT`, `AFTER UPDATE`, and `AFTER DELETE` triggers on `session_turns_fts`. | Omit `UPDATE`/`DELETE` triggers and risk FTS5 index corruption. |
| Initialize `state.db` in writable WAL mode before opening `?mode=ro`. | Open `read_only=True` before lifespan creates `state.db`. |
| Reset `brewing_method_confirmed` to `False` when `grind_size` changes. | Carry stale `brewing_method_confirmed=True` across grind changes. |
| Keep `hermes/knowledge/brewing-guides.md` aligned to V60 `2:15-2:30` and Aeropress `1:14.3`. | Drift brewing guide times/ratios away from normative SCA values. |

---

## 9. Living Spec Maintenance Checklist

- [x] Frontmatter uses canonical `status: living`, `last_updated`, `verified_commit`, and `version` (no duplicate `updated_date`).
- [x] `approved_dossiers` lists all accepted `dossiers/TECH-*.md` basenames (`TECH-003`, `TECH-032`).
- [x] Requirements use EARS + RFC 2119 with matching `#### Scenario:` and `Scenario:` names.
- [x] `hermes/knowledge/brewing-guides.md` parity verified against `wiki.db` (`2:15-2:30`, `1:14.3`).
- [x] No stale draft banners or staging-path prose references remain.
