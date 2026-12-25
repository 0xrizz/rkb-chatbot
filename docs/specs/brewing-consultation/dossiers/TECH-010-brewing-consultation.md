---
id: TECH-010
title: "Brewing Consultation, Hermes Plugin Seams, SessionDB FTS5 & SCA Guide Alignment"
status: accepted
feature_slug: brewing-consultation
last_updated: 2026-12-25
supersedes: [TECH-003, TECH-032]
---

# TECH-010: Brewing Consultation, Hermes Plugin Seams, `SessionDB` FTS5 & SCA Guide Alignment

> **[One-Way Door]:** Governs `hermes/**`, which is in `ONE_WAY_DOOR_GLOBS` and requires explicit human approval before Stage 4 execution.
>
> **Note:** Consolidates `TECH-003` and `TECH-032`. Replaces obsolete FastAPI `hermes/src/api/app.py` / `OrderSlotPayload` references with the active `NousResearch/hermes-agent` plugin seams (`hermes/plugins/rkb_memory/__init__.py`, `hermes/plugins/rkb_wiki/__init__.py`, `hermes/plugins/rkb_terroir`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `US-05` (`TerroirAdvisoryCatalog` / `brewing-consultation`) over `rkb_internal` (`172.28.10.0/24:8642`).
  - Constrained by `4,000 ms` hard deadline (`< 2,500 ms` P95 target), zero ORMs, `NousResearch/hermes-agent` plugin isolation, and SCA-standardized Argopuro brewing parameters in `hermes/knowledge/brewing-guides.md`.
- **Explicit Non-Goals (with Rationale):**
  - **Order Checkout & Lua Stock CAS:** Owned by `OrderLifecycle` (`inventory-reservation`).
  - **Terroir Origin Ban Regex:** Owned by `terroir-defense`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress"]
        TG["Telegram Bot API"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        BOT["bot/ Gateway (:3000) / n8n (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Agent (:8642 POST /v1/chat/completions)"]
        MEM["rkb_memory Plugin (SQLite WAL + FTS5, chat_id + epoch)"]
        WIKI["rkb_wiki Plugin (wiki.db FTS5, brewing-guides.md)"]
        TERROIR["rkb_terroir Plugin (Origin Guard)"]
        ROUTER["9router (ROUTER_BASE_URL)"]
    end

    TG --> BOT
    BOT -->|"POST /v1/chat/completions (JSON / SSE)"| HERMES
    HERMES --> MEM
    HERMES --> WIKI
    HERMES --> TERROIR
    HERMES -->|"OpenAI-Compat LLM Call"| ROUTER
```

## 2. Architecture Decisions (MADR 4.0)

1. **`NousResearch/hermes-agent` Plugin Seams (Code-Drift Resolution):**
   - Replaced legacy standalone FastAPI `hermes/src/api/app.py` with active Hermes plugins:
     - `hermes/plugins/rkb_memory/__init__.py` — SQLite WAL + FTS5 multi-turn memory isolated by `(chat_id, epoch)`.
     - `hermes/plugins/rkb_wiki/__init__.py` — Read-only `rkb_search_wiki` FTS5 lookup over `wiki.db` indexed from `hermes/knowledge/brewing-guides.md`.
     - `hermes/plugins/rkb_terroir` — Pre-tool and origin defense hook.
2. **OpenAI-Compatible `/v1/chat/completions` (JSON + SSE):**
   - Serves both `stream=false` (JSON) and `stream=true` (`text/event-stream` ending with `finish_reason: "stop"` and `data: [DONE]`) on `rkb_internal:8642`.
   - Strict schema validation (`Annotated[T, Field(...)]` + `ConfigDict(extra="forbid")`).
3. **Crash-Safe SQLite WAL + FTS5 Recall:**
   - PRAGMAs: `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`.
   - External-content `session_turns_fts` MUST define `AFTER INSERT`, `AFTER UPDATE`, and `AFTER DELETE` triggers (`VALUES('delete', old.id, old.content)`).
   - `sanitize_fts5_query`: `re.findall(r"[0-9A-Za-z_]+", raw)[:12]`, double-quote each token, join with space; return `[]` if empty. Query `ORDER BY rank LIMIT 5` with mandatory `WHERE t.chat_id = ?` (and `epoch` isolation in `rkb_memory`).
   - Read-only isolation: `read_only=True` opens `file:{db_path.resolve()}?mode=ro` (`uri=True, check_same_thread=False`) and raises `PermissionError` on write attempts.
   - Startup order: initialize writable WAL DB before opening any `?mode=ro` reader.
4. **Grinding Irreversibility Gate (`brewing_method_confirmed`):**
   - `"Biji Utuh"` / `"Whole Bean"` requires no brewing device confirmation.
   - Ground profiles (`"Giling Kasar"`, `"Giling Sedang"`, `"Giling Halus"`) require `brewing_method_confirmed === true`; changing `grind_size` resets `brewing_method_confirmed` to `false`.
   - Multi-item orders fail validation if any ground item is unconfirmed.
5. **SCA Brewing Guide Alignment (`TECH-032` Folded In):**
   - `hermes/knowledge/brewing-guides.md` (served via `rkb_search_wiki`):
     - **Pour Over V60** (Fullwash & Honey): `15 g`, `Giling Sedang` (500–800 µm), `225 ml` at `91–93°C`, ratio **`1:15`**, brew time **`2:15–2:30`**.
     - **Aeropress Inverted** (Cikasur & Tapai Moka): `14 g`, Medium-Fine, `200 ml` at `88–90°C`, ratio **`1:14.3`**, brew time `1:45`.
     - **Kopi Tubruk Tradisional** (Robusta Tapai & Blend Rengganis): `10 g`, `Giling Halus` (200–400 µm), `150 ml` at `94–96°C`, ratio `1:15`, brew time `4:00`.

## 3. Interface & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Isolation Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` | Inbound (`rkb_internal`) | HTTP (`:8642`) | `4,000 ms` advisory target | `X-Hermes-Session-Id` (`rkb:tg:{chatId}:v{epoch}`) |
| `ROUTER_BASE_URL` | Outbound | OpenAI-Compat + `Bearer ROUTER_API_KEY` | `request_timeout_seconds: 20` | `X-Trace-Id` |
| `rkb_memory` FTS5 Search | Internal | SQLite URI `?mode=ro` | `< 15 ms` | `(chat_id, epoch)` |
| `rkb_wiki` `rkb_search_wiki` | Internal | SQLite `wiki.db` FTS5 | `< 15 ms` | Read-only |

### 3.2 `GrindConfirmationSlot` State Machine

```mermaid
stateDiagram-v2
    [*] --> WholeBean: grind_size == Whole Bean / Biji Utuh
    [*] --> UnconfirmedGround: grind_size in GroundProfiles
    UnconfirmedGround --> ConfirmedGround: User Confirms Brewing Device
    ConfirmedGround --> UnconfirmedGround: grind_size Changed (reset confirmed=false)
    WholeBean --> UnconfirmedGround: grind_size Changed to Ground
    WholeBean --> [*]: Ready
    ConfirmedGround --> [*]: Ready
```

### 3.3 RFC 9457 Error Codes

| Code | HTTP | Retryable? | Caller Action |
| :--- | :--- | :--- | :--- |
| `RKB_NEEDS_BREWING_METHOD` | `422` | No | Emit Telegram inline keyboard for brewing method |
| `RKB_UPSTREAM_TIMEOUT` | `504` | Yes | Retry once with backoff or send fallback reply |
| `RKB_SESSION_READ_ONLY` | `403` | No | Use writable DB instance for writes |

## 4. Security & Failure Modes

| Failure Mode / Threat | Mitigation |
| :--- | :--- |
| FTS5 operator injection (`NOT`, `OR`, `NEAR`, `*`, `"`) | `sanitize_fts5_query` tokenizes `[0-9A-Za-z_]+` (max 12) and double-quotes each token |
| Cross-chat / cross-epoch recall leakage | Mandatory `WHERE t.chat_id = ?` and epoch isolation in `rkb_memory` |
| FTS5 index desync on update/delete | `AFTER INSERT`, `AFTER UPDATE`, `AFTER DELETE` triggers |
| `?mode=ro` opened before DB exists | Initialize writable WAL DB before any read-only reader |
| Unconfirmed ground item ordered | Reset `brewing_method_confirmed = false` on grind change; emit `EMIT_INLINE_KEYBOARD` |

## 5. Normative Invariants & Verification Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer |
| :--- | :--- | :--- |
| **INV-BRW-01** | `SessionDB` / `rkb_memory` MUST run in `WAL` mode (`busy_timeout=5000`) with `INSERT`/`UPDATE`/`DELETE` FTS5 triggers, sanitized queries, `(chat_id, epoch)` isolation, and raise `PermissionError` on writes when `read_only=True`. | `L1` (`pytest hermes/tests/test_brew_rag.py`) |
| **INV-BRW-02** | Ground profiles (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) MUST require `brewing_method_confirmed=True` and reset confirmation to `False` whenever `grind_size` changes. | `L0` / `L1` (`pytest hermes/tests/test_slots.py`) |
| **INV-BRW-03** | `POST /v1/chat/completions` MUST support `stream=False` and `stream=True` (`data: [DONE]`) using `Annotated[...]` + `ConfigDict(extra="forbid")`. | `L1` (`pytest hermes/tests/test_brew_rag.py`) |
| **INV-BRW-04** | `hermes/knowledge/brewing-guides.md` MUST specify V60 brew time `2:15-2:30` and Aeropress ratio `1:14.3` for `rkb_search_wiki` parity. | `L1` (`pytest hermes/tests/test_rkb_wiki.py`) |
