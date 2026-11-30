---
id: TECH-003
title: "Brewing Consultation, FastAPI /v1/chat/completions & SessionDB FTS5 Contract"
category: technical-spec
status: accepted
domain: "brewing-consultation"
date: "2026-11-30"
decision_makers: ["architect", "lead-orchestrator"]
governing_tickets: ["BOT-03"]
supersedes: []
---

# TECH-003: Brewing Consultation, FastAPI /v1/chat/completions & SessionDB FTS5 Contract

> **[One-Way Door]**: This contract governs `hermes/**`, which is in `ONE_WAY_DOOR_GLOBS` and requires explicit human approval before Stage 4 execution.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-05` (`TerroirAdvisoryCatalog` / `brewing-consultation`) for issue `BOT-03`.
  - Constrained by `rkb_internal` (`172.28.10.0/24:8642`), `4,000 ms` hard deadline (`< 2,500 ms` P95), minimal `hermes/pyproject.toml` dependencies (zero ORMs), and Pydantic v2 `Annotated[T, Field(...)]` + `ConfigDict(extra="forbid")`.
- **Explicit Non-Goals (with Rationale):**
  - **Order Checkout & Lua Stock CAS:** Excluded — belongs to `OrderLifecycle`.
  - **Terroir Origin Ban Regex:** Excluded — governed by `TECH-002`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress"]
        TG["Telegram Bot API"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        N8N["n8n Orchestrator (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes FastAPI (:8642 /v1/chat/completions)"]
        SQLITE[("SQLite WAL + FTS5 SessionDB")]
        ROUTER["9router (ROUTER_BASE_URL)"]
    end

    TG --> N8N
    N8N -->|"POST /v1/chat/completions (4000ms)"| HERMES
    HERMES -->|"WAL Write / ?mode=ro FTS5 Recall"| SQLITE
    HERMES -->|"OpenAI-Compat LLM Call"| ROUTER
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Sub-2.5s P95 OpenAI-compatible `/v1/chat/completions` (JSON and SSE) with zero ORM bloat.
  2. Crash-safe SQLite FTS5 multi-turn recall without `SQLITE_BUSY` or FTS5 syntax injection.
  3. Deterministic `brewing_method_confirmed` guard preventing irreversible grinding without device confirmation.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Stateless turns without FTS5 or grind gate | Zero DB setup | Loses multi-turn context, risks ruined grinds | **Rejected** — fails hard drivers 2 & 3 |
| **Option 1: SQLite WAL FTS5 + FastAPI + Pydantic Grind Gate** | `SessionDB` with WAL, full triggers, `sanitize_fts5_query`, and `brewing_method_confirmed` validator | Zero external DB, zero ORMs, deterministic gate | Single-node `state.db` volume | **Accepted** — minimal footprint |
| **Option 2: External Vector DB / Postgres** | Add external DB container for turn recall | Multi-node scaling | Violates minimal container & dependency budget | **Rejected** — unnecessary complexity |

- **Decision Outcome & Consequences:**
  - *Positive:* Fast local FTS5 BM25 recall, clean `?mode=ro` read separation, and strict grind confirmation.
  - *Negative / Debt:* `state.db` must be initialized in writable mode during FastAPI lifespan before `?mode=ro` queries run.
  - *Reversibility / One-Way Door Classification:* `[One-Way Door]` — modifies `hermes/**`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Initialize `state.db` schema (`WAL`, `busy_timeout=5000`, `session_turns`, `session_turns_fts` + 3 triggers) on FastAPI lifespan startup; deploy `/v1/chat/completions` and `OrderSlotPayload`.
- **Rollback Path:** Revert `hermes/` via `git restore` and remove `state.db` volume if rolling back schema.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` | Inbound (`rkb_internal`) | HTTP (`172.28.10.0/24:8642`) | `4,000 ms` hard (`< 2,500 ms` P95) | `X-Trace-Id` |
| Upstream LLM (`ROUTER_BASE_URL`) | Outbound (OpenAI-Compat) | Dev: `http://host.docker.internal:20128/v1` (`9router`, `ROUTER_MODEL=gemini hydrogen low`); Prod: `https://router.classai.id/v1` (`ROUTER_API_KEY`) | `4,000 ms` hard | `X-Trace-Id` |
| `SessionDB.search(chat_id, raw)` | Internal | SQLite URI `?mode=ro` | `< 15 ms` | Read-only |
| `SessionDB.append_turn(...)` | Internal | SQLite WAL (`busy_timeout=5000`) | `< 20 ms` | `(chat_id, turn_id)` |

### 3.2 Persistence, Cache & Lock Contracts

- **`SessionDB` SQLite WAL & FTS5 Contract:**
  - Startup PRAGMAs: `PRAGMA journal_mode=WAL;`, `PRAGMA synchronous=NORMAL;`, `PRAGMA busy_timeout=5000;`.
  - Tables: `session_turns(id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)` and `session_turns_fts USING fts5(content, content='session_turns', content_rowid='id')`.
  - Triggers: MUST create `AFTER INSERT`, `AFTER UPDATE`, and `AFTER DELETE` triggers (`INSERT INTO session_turns_fts(session_turns_fts, rowid, content) VALUES('delete', old.id, old.content)`).
  - Read-Only Isolation: `SessionDB(db_path, read_only=True)` opens `file:{db_path.resolve()}?mode=ro` (`uri=True, check_same_thread=False`) and raises `PermissionError` on `append_turn()`.
  - Query Sanitization (`sanitize_fts5_query`): `re.findall(r"[0-9A-Za-z_]+", raw)[:12]`, quote each token `"tok"`, join with space; return `[]` immediately if empty. Query `ORDER BY rank LIMIT 5`.
- **SCA Brewing Reference Matrix:**
  - Pour Over V60 (Fullwash & Honey): `15 g`, `Giling Sedang` (500–800 µm), `225 ml` at `91–93°C`, `1:15`, `2:15–2:30`.
  - Aeropress Inverted (Cikasur & Tapai Moka): `14 g`, Medium-Fine, `200 ml` at `88–90°C`, `1:45`.
  - Kopi Tubruk Tradisional (Robusta Tapai & Blend Rengganis): `10 g`, `Giling Halus` (200–400 µm), `150 ml` at `94–96°C`, `4:00`.

### 3.3 Composite State Machine & Transition Table (`GrindConfirmationSlot`)

```mermaid
stateDiagram-v2
    [*] --> WholeBean: grind_size == Biji Utuh
    [*] --> UnconfirmedGround: grind_size in GroundProfiles
    UnconfirmedGround --> ConfirmedGround: User Confirms Brewing Device
    ConfirmedGround --> UnconfirmedGround: grind_size Changed
    WholeBean --> UnconfirmedGround: grind_size Changed to Ground
    WholeBean --> [*]: Ready
    ConfirmedGround --> [*]: Ready
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> WholeBean` | `SLOT_SET` | `grind_size == "Biji Utuh"` | `WholeBean` | `brewing_method_confirmed` optional |
| `[*] -> UnconfirmedGround` | `SLOT_SET` | `grind_size` is ground & `confirmed == false` | `UnconfirmedGround` | Emit `needs_brewing_method=True` / `EMIT_INLINE_KEYBOARD` |
| `UnconfirmedGround -> ConfirmedGround` | `DEVICE_CONFIRMED` | Valid `brewing_method` provided | `ConfirmedGround` | Set `brewing_method_confirmed = true` |
| `ConfirmedGround -> UnconfirmedGround` | `GRIND_CHANGED` | New `grind_size != old` | `UnconfirmedGround` | Reset `brewing_method_confirmed = false` |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-003-brew-slot.json",
  "title": "ChatAndSlotContract",
  "$defs": {
    "ChatMessage": {
      "type": "object",
      "properties": {
        "role": { "type": "string", "enum": ["system", "user", "assistant", "tool"] },
        "content": { "type": "string", "minLength": 1, "maxLength": 8000 }
      },
      "required": ["role", "content"],
      "unevaluatedProperties": false
    },
    "OrderSlotPayload": {
      "type": "object",
      "properties": {
        "sku": { "type": "string" },
        "grind_size": { "type": "string", "enum": ["Biji Utuh", "Giling Kasar", "Giling Sedang", "Giling Halus"] },
        "brewing_method": { "type": ["string", "null"], "enum": ["V60", "Aeropress", "Tubruk", "Espresso", "Cold Brew", "French Press", "Moka Pot", null] },
        "brewing_method_confirmed": { "type": "boolean" }
      },
      "required": ["sku", "grind_size", "brewing_method_confirmed"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "model": { "type": "string", "minLength": 1, "maxLength": 64 },
    "messages": { "type": "array", "items": { "$ref": "#/$defs/ChatMessage" }, "minItems": 1, "maxItems": 50 },
    "temperature": { "type": "number", "minimum": 0, "maximum": 2 },
    "stream": { "type": "boolean" },
    "user": { "type": ["string", "null"], "maxLength": 64 }
  },
  "required": ["model", "messages"],
  "unevaluatedProperties": false
}
```

```typescript
export type GrindSize = "Biji Utuh" | "Giling Kasar" | "Giling Sedang" | "Giling Halus";

export interface OrderSlotPayload {
  readonly sku: string;
  readonly grind_size: GrindSize;
  readonly brewing_method?: string | null;
  readonly brewing_method_confirmed: boolean;
}

export interface ChatCompletionRequest {
  readonly model: string;
  readonly messages: readonly { readonly role: "system" | "user" | "assistant" | "tool"; readonly content: string }[];
  readonly temperature?: number;
  readonly stream?: boolean;
  readonly user?: string | null;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `SessionDB` FTS5 | Operator injection (`NOT`, `*`, `"`) | `OperationalError` | `sanitize_fts5_query` | Tokenize `[0-9A-Za-z_]+` and double-quote each token |
| `SessionDB` Startup | `?mode=ro` opened before DB exists | `OperationalError` | Lifespan check | Initialize writable WAL `state.db` in FastAPI lifespan first |
| `9router` Upstream | Timeout (`> 4,000 ms`) | Request hangs | `httpx` timeout | Abort at `4,000 ms`, return `504 RKB_UPSTREAM_TIMEOUT` |
| Grinding Slot | Unconfirmed ground item | Bad grind shipped | Pydantic validator | Return `VALIDATION_FAILED` + `EMIT_INLINE_KEYBOARD` |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_NEEDS_BREWING_METHOD` | `422` | No (`4xx`) | Safe; no order mutated | Emit Telegram inline keyboard for brewing method |
| `RKB_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Safe; advisory turn is read-only | Retry once with backoff or send fallback reply |
| `RKB_SESSION_READ_ONLY` | `403` | No (`4xx`) | Safe; `PermissionError` raised | Use writable `SessionDB` instance for writes |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | n8n Worker | `POST /v1/chat/completions` on `rkb_internal:8642` | Direct SQLite file access |
| `Hermes Recall -> SQLite` | `SessionDB(read_only=True)` | `SELECT` via `?mode=ro` | `INSERT` / `UPDATE` / `DELETE` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Cross-chat FTS5 turn leakage | Mandatory `WHERE t.chat_id = ?` in FTS5 join | `pytest` `L1` `SessionDB` test |
| **Tampering** | FTS5 index desync on delete/update | `AFTER INSERT`, `AFTER UPDATE`, `AFTER DELETE` triggers | `pytest` `L1` trigger test |
| **Repudiation** | Unattributed chat turn | Record `chat_id`, `role`, `created_at` and log `traceId` | `pytest` `L1` |
| **Info Disclosure** | Extra keys leak internal state | `ConfigDict(extra="forbid")` on request/response models | `pytest` `L0` |
| **Denial of Service** | `SQLITE_BUSY` or slow LLM router | `WAL` + `busy_timeout=5000` + `4,000 ms` `httpx` timeout | `pytest` `L1` |
| **Elevation of Privilege** | FTS5 syntax injection | `sanitize_fts5_query` tokenizes & quotes `[0-9A-Za-z_]+` | `pytest` `L0` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Emit `traceId`, `chatId`, `stream`, `ftsHits`, and `latencyMs`. Never log `ROUTER_API_KEY`.
- **Rollback Triggers:** Halt rollout if `OperationalError` occurs on punctuated queries or if ground items pass without `brewing_method_confirmed=True`.

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-BRW-01** | `SessionDB` MUST run in `WAL` mode with `INSERT`/`UPDATE`/`DELETE` FTS5 triggers and raise `PermissionError` on writes when `read_only=True`. | `pytest` `L1` (`test_brew_rag.py`) | `BOT-03` |
| **INV-BRW-02** | Ground profiles (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) MUST require `brewing_method_confirmed=True` and reset on `grind_size` change. | `pytest` `L0`/`L1` (`test_slots.py`) | `BOT-03` |
| **INV-BRW-03** | `POST /v1/chat/completions` MUST support `stream=False` and `stream=True` (`data: [DONE]`) within `4,000 ms` using `Annotated[...]` + `ConfigDict(extra="forbid")`. | `pytest` `L1` (`test_brew_rag.py`) | `BOT-03` |

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `OrderSlotPayload` & `ChatCompletionRequest` Pydantic validation | In-memory `pytest` | `pytest hermes/tests/test_slots.py` |
| `L1` | `/v1/chat/completions` (JSON + SSE) & `SessionDB` FTS5 | FastAPI `TestClient` + `tmp_path` | `pytest hermes/tests/test_brew_rag.py` |
