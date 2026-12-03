---
id: TECH-002
title: "Tiered Persistent Client Memory & Preference Profile in Hermes"
category: technical-spec
status: accepted
domain: "hermes-sales-telegram-ux"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-UX-02"]
supersedes: []
---

# TECH-002: Tiered Persistent Client Memory & Preference Profile in Hermes

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `RKB-UX-02`: upgrading `hermes/src/session_db.py` and `hermes/src/api/app.py` to support Tiered Persistent Client Memory (Working Memory `recent_N = 8`, Structured `customer_profiles`, Compact `session_summaries` with 90-day TTL, and fixing streaming assistant-turn loss).
  - Runs on local SQLite WAL (`HERMES_DB_PATH=/app/data/state.db`) inside `rkb_internal` (`172.28.10.0/24`).
- **Explicit Non-Goals (with Rationale):**
  - **Storing order/payment/stock truth in SQLite:** Excluded; `workers/` and Redis own settlement state.
  - **External Vector DB / Postgres containers:** Excluded to preserve minimal footprint and zero new dependencies.

```mermaid
flowchart TD
    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        N8N["n8n WF-02 (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        HERMES["Hermes FastAPI (:8642)"]
        BG["FastAPI BackgroundTasks"]
        SQLITE[("SQLite WAL state.db\nbusy_timeout=3000")]
    end

    N8N -->|"POST /v1/chat/completions"| HERMES
    HERMES -->|"1. Read recent_N=8 + profile + summary"| SQLITE
    HERMES -->|"2. Return response (+ SSE buffer)"| N8N
    HERMES -.->|"3. Post-turn async"| BG
    BG -->|"4. Upsert profile / turn / TTL prune"| SQLITE
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Zero foreground latency penalty: profile extraction MUST run post-turn via FastAPI `BackgroundTasks.add_task(...)`.
  2. Zero `SQLITE_BUSY` or FTS5 index corruption when pruning 90-day TTL rows (`DELETE` must sync FTS5 via `AFTER DELETE` trigger or `contentless_delete=1`).
  3. Customer privacy: explicit `/reset_preferensi` / `reset:profile` wipe and auto-overwrite on preference changes.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | FTS5-only `session_turns` | Zero changes | Amnesia on greetings, drops streamed assistant turns | **Rejected** — fails continuity |
| **Option 1: Tiered SQLite `SessionDB` + `BackgroundTasks`** | `recent_N=8` window, `customer_profiles`, `session_summaries`, FTS5 delete triggers, post-turn extraction | Zero new containers, `< 5 ms` reads, safe TTL delete | Single-writer SQLite lock discipline needed | **Accepted** — minimal & resilient |
| **Option 2: External Vector DB** | Separate vector container | Arbitrary semantic search | Violates minimal footprint | **Rejected** — over-engineered |

- **Decision Outcome & Consequences:**
  - *Positive:* Returning customers get personalized greetings and continuity immediately; streamed responses are persisted accurately.
  - *Negative / Debt:* Requires `AFTER DELETE` FTS5 sync trigger when pruning 90-day old `session_turns`.
  - *Reversibility / One-Way Door Classification:* Additive SQLite tables (`customer_profiles`, `session_summaries`); reversible without data loss to `session_turns`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Run `CREATE TABLE IF NOT EXISTS` + `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;` on `SessionDB.__init__`.
- **Rollback Path:** Revert `session_db.py` / `app.py`; existing `session_turns` table remains intact.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `SessionDB.get_context(chat_id)` | Internal | Local SQLite WAL | `< 10 ms` | `chat_id` |
| `BackgroundTasks` post-turn upsert | Internal | Async post-response | `< 50 ms` | `(chat_id, turn_id)` |
| `SessionDB.reset_profile(chat_id)` | Internal | Triggered by `/reset_preferensi` or `reset:profile` | `< 10 ms` | `chat_id` |

### 3.2 Persistence, Cache & Lock Contracts

- **SQLite Pragmas:** `PRAGMA journal_mode=WAL;` (persistent) and `PRAGMA busy_timeout=3000;` (per connection).
- **Tables:**
  - `session_turns`: existing `(id, chat_id, role, content, created_at)` + `AFTER DELETE` trigger calling `INSERT INTO session_turns_fts(session_turns_fts, rowid, content) VALUES('delete', old.id, old.content)` so 90-day TTL `DELETE` never corrupts FTS5.
  - `customer_profiles`: `(chat_id TEXT PRIMARY KEY, customer_name TEXT, brew_method TEXT, flavor_profile TEXT, grind_size TEXT, pack_tier TEXT, last_sku_interest TEXT, opt_out_proactive INTEGER DEFAULT 0, last_interaction_at TEXT, updated_at TEXT)`.
  - `session_summaries`: `(chat_id TEXT PRIMARY KEY, summary TEXT, updated_at TEXT)` with 90-day TTL.
- **SSE Streaming Capture:** `_sse_event_stream` accumulates `choices[0].delta.content` chunks and persists the complete `assistant` turn in `finally` / stream completion before scheduling `BackgroundTasks` extraction.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> EmptyProfile: First Chat
    EmptyProfile --> ActiveProfile: Deterministic Callback OR Post-Turn Extract
    ActiveProfile --> ActiveProfile: Auto-Overwrite New Preference
    ActiveProfile --> EmptyProfile: Customer Reset (/reset_preferensi)
    ActiveProfile --> PrunedHistory: 90d TTL Deletes Old Turns Only
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `EmptyProfile -> ActiveProfile` | `PREF_CAPTURED` | Valid `callback_data` or post-turn extract | `ActiveProfile` | Upsert `customer_profiles` (`updated_at`) |
| `ActiveProfile -> ActiveProfile` | `PREF_CHANGED` | Non-null new preference value | `ActiveProfile` | Overwrite changed column only |
| `ActiveProfile -> EmptyProfile` | `USER_RESET` | `from.id` verified | `EmptyProfile` | `DELETE FROM customer_profiles WHERE chat_id=?` |
| `ActiveProfile -> PrunedHistory` | `TTL_90D_ELAPSED` | `created_at < now - 90 days` | `PrunedHistory` | Delete old `session_turns` (trigger syncs FTS5) |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-002-customer-profile.json",
  "title": "CustomerProfile",
  "type": "object",
  "properties": {
    "chatId": { "type": "string", "minLength": 1 },
    "customerName": { "type": ["string", "null"], "maxLength": 64 },
    "brewMethod": { "type": ["string", "null"], "maxLength": 32 },
    "flavorProfile": { "type": ["string", "null"], "maxLength": 64 },
    "grindSize": { "type": ["string", "null"], "maxLength": 32 },
    "packTier": { "type": ["string", "null"], "maxLength": 32 },
    "lastSkuInterest": { "type": ["string", "null"], "maxLength": 32 },
    "optOutProactive": { "type": "boolean" },
    "lastInteractionAt": { "type": "string", "format": "date-time" }
  },
  "required": ["chatId", "optOutProactive", "lastInteractionAt"],
  "unevaluatedProperties": false
}
```

```typescript
export interface CustomerProfile {
  readonly chatId: string;
  readonly customerName?: string | null;
  readonly brewMethod?: string | null;
  readonly flavorProfile?: string | null;
  readonly grindSize?: string | null;
  readonly packTier?: string | null;
  readonly lastSkuInterest?: string | null;
  readonly optOutProactive: boolean;
  readonly lastInteractionAt: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| SQLite `SessionDB` | `SQLITE_BUSY` on concurrent write | Post-turn profile update fails | `sqlite3.OperationalError` (`code 5`) | `busy_timeout=3000` + bounded retry; never fail foreground reply |
| FTS5 Index | Index out of sync after 90d TTL delete | `DatabaseError` on `MATCH` | `AFTER DELETE` trigger missing | Mandatory `AFTER DELETE` trigger in schema migration |
| Streaming Buffer | Client disconnects mid-SSE | Partial assistant response | `GeneratorExit` / cancel | Persist partial buffer only if non-empty and >= 1 complete sentence |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; no DB write | Fix `chat_id` / payload |
| `RKB_STORAGE_BUSY` | `503` | Yes (`5xx`) | Safe; retry read only | Degrade to stateless turn if read fails |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-02` | Trigger profile reset via verified `from.id` | Arbitrary SQL or cross-`chat_id` reads |
| `TZ_INTERNAL -> SQLite` | Hermes | Parameterized queries scoped by `chat_id` | Storing payment tokens or raw PII beyond `first_name` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | User A resets User B's profile | Verify `from.id == chat_id` on DM reset | L1/L2 test |
| **Tampering** | SQL injection in FTS5 or profile fields | Parameterized `?` bindings + `sanitize_fts5_query` | L1 unit test |
| **Repudiation** | Silent profile wipe without audit | Log `chatIdHash` + `reset` event | L1 unit test |
| **Info Disclosure** | Prompt leaks another user's profile | Strict `WHERE chat_id = ?` scoping on all queries | L1 unit test |
| **Denial of Service** | Unbounded history bloats prompt & DB | `recent_N = 8` cap + 90-day TTL pruning | L1 unit test |
| **Elevation of Privilege** | Profile text injected as system instruction | Inject profile as structured data block, never executable directive | L1 prompt test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Log `traceId`, `chatIdHash`, `recentTurnsCount`, `profileHit`, `latencyMs`. Never log raw `customer_name` or message bodies at `INFO`.
- **Rollback Triggers:** Revert if `SQLITE_BUSY` rate `> 0.5%` or FTS5 integrity check fails.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-UX2-01** | Post-turn profile extraction MUST run asynchronously after foreground response delivery. | `L1` pytest | `RKB-UX-02` |
| **INV-UX2-02** | Streaming responses MUST persist the complete `assistant` turn to `session_turns`. | `L1` pytest | `RKB-UX-02` |
| **INV-UX2-03** | 90-day TTL pruning MUST maintain FTS5 index consistency via `AFTER DELETE` trigger. | `L1` pytest | `RKB-UX-02` |
