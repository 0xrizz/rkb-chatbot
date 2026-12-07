---
id: TECH-037
title: "Hermes Native Hybrid Layout, SQLite FTS5++ Wiki & Consultative UX"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-002"]
supersedes: []
---

# TECH-037: Hermes Native Hybrid Layout, SQLite FTS5++ Wiki & Consultative UX

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs Wave 2 (`RKB-002`, blocked by `RKB-001`) inside `hermes/` (`nousresearch/hermes-agent:v0.23.6`, `HERMES_HOME=/opt/rkb-hermes`, `1024M` RAM, `rkb_internal` `172.28.10.0/24`, `ADR-0003`).
  - Establishes a hybrid native layout in `hermes/.hermes/` copied to `/opt/rkb-hermes` at image build, upgrades `rkb_wiki` to SQLite FTS5++ (4-column weighted BM25, Indonesian coffee synonym expansion, `H1/H2/H3` chunking, `INSUFFICIENT_CONTEXT` abstention), reconciles `hermes/knowledge/` with `SCHEMA.md`/`index.md`, and defines consultative UX + 4 deterministic `handoff_admin: true` escalation triggers for `WF-02`.
- **Explicit Non-Goals (with Rationale):**
  - **External Vector DB / `sqlite-vec` / Local Embeddings:** Excluded — *Rationale:* Violates `1024M` RAM ceiling and millisecond FTS5 latency target.
  - **Enabling Built-in `memory` Toolset (`MEMORY.md`/`USER.md`):** Excluded — *Rationale:* Context7 verification confirms `MEMORY.md`/`USER.md` are global to `HERMES_HOME` and would leak PII across Telegram users.
  - **Moving Blocking Hooks to `HOOK.yaml`:** Excluded — *Rationale:* Context7 verification confirms `HOOK.yaml` is gateway-only and cannot block tools or inject LLM context.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Client"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["n8n WF-02 (:5678)"]
        ADMIN["Admin Escalation Route (handoff_admin: true)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642, HERMES_HOME=/opt/rkb-hermes)"]
        SKILLS["/opt/rkb-hermes/skills/ (3-Level Disclosure)"]
        HOOKS["/opt/rkb-hermes/hooks/ (HOOK.yaml Telemetry Only)"]
        PLUGINS["/opt/rkb-hermes/plugins/ (rkb_terroir, rkb_wiki, rkb_catalog, rkb_memory)"]
        WIKI[("wiki.db (SQLite FTS5++ ?mode=ro)")]
    end

    TG --> N8N -->|"POST /v1/chat/completions"| HERMES
    HERMES --> SKILLS & HOOKS & PLUGINS
    PLUGINS -->|"Weighted BM25 + Synonyms"| WIKI
    HERMES -->|"handoff_admin: true"| N8N --> ADMIN
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Multi-User Isolation: Keep `agent.disabled_toolsets: [memory]` enforced so zero cross-user PII enters `MEMORY.md`/`USER.md`.
  2. Memory & Latency Budget: Container `<= 1024M` RAM; `rkb_wiki` FTS5++ query `< 10 ms` p95 with zero external vector services.
  3. Token Efficiency under `max_turns: 2`: Offload verbose procedural SOPs from `SOUL.md` into native `skills/` 3-level progressive disclosure (`skills_list` -> `skill_view`), while keeping `SOUL.md` compact enough that turn-1 responses don't exhaust `max_turns: 2`.
  4. Grounded Anti-Hallucination: Explicit `INSUFFICIENT_CONTEXT` abstention when FTS5++ yields zero or sub-threshold matches.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep all SOPs in `SOUL.md`, unweighted FTS5, and drifted `knowledge/` | Zero migration effort | Bloats prompt, misses Indonesian coffee slang, risks hallucination, leaves `index.md` drifted | **Rejected** — fails Drivers 2, 3, 4 |
| **Option 1: Hybrid `hermes/.hermes/` + FTS5++ Wiki + Deterministic Escalation** | Copy `hermes/.hermes/` -> `/opt/rkb-hermes`; `skills/` for SOPs; `HOOK.yaml` for non-blocking telemetry; `plugins/` for blocking; 4-col weighted BM25 + synonym lexicon + `H1/H2/H3` chunks + `INSUFFICIENT_CONTEXT`; 4 `handoff_admin` triggers | Satisfies all drivers; zero new services; clean separation of native vs RKB-specific enforcement | Requires `wiki.db` rebuild in `Dockerfile` and frontmatter discipline | **Accepted** — optimal balance of native `hermes-agent` & `ADR-0003` |
| **Option 2: Full Native `MEMORY.md` + `HOOK.yaml`** | Re-enable `memory` toolset and replace `plugins/` with `HOOK.yaml` | 100% upstream defaults | Breaks multi-user isolation (Driver 1) and loses `pre_tool_call` blocking | **Rejected** — severe security regression |

- **Decision Outcome & Consequences:**
  - *Positive:* Reduces `SOUL.md` prompt tokens, aligns container layout with `hermes-agent` native discovery (`HERMES_HOME=/opt/rkb-hermes`), improves Indonesian coffee query recall, and gives `WF-02` deterministic admin handoff signals.
  - *Negative / Debt:* Under `max_turns: 2`, calling `skills_list` + `skill_view` + `rkb_lookup_catalog` could consume 2 tool turns; mitigated by pre-indexing skill names/purposes in `SOUL.md` so the model calls `skill_view(name)` directly in 1 step when needed.
  - *Reversibility / One-Way Door Classification:* Reversible (`No` One-Way Door); scoped to `hermes/`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Stage `hermes/.hermes/` (`SOUL.md`, `config.yaml`, `.hermes.md`, `skills/`, `hooks/`), consolidate `hermes/knowledge/` (merge `argopuro-terroir.md` into `concepts/argopuro-terroir.md`, remove `telegram-ui-templates.md` to `bot-telegram`, update `SCHEMA.md` & `index.md`), update `rkb_wiki` FTS5++ schema & `Dockerfile` `COPY`, and rebuild `wiki.db`.
- **Rollback Path:** `git restore hermes/` and rebuild Docker image.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_search_wiki(query, limit, path_prefix?)` | Internal | Python Plugin Tool -> SQLite `?mode=ro` | `< 10 ms` p95 | Read-only deterministic query |
| `skills_list` / `skill_view` | Internal | Native `hermes-agent` `skills` toolset | `< 10 ms` | Read-only `/opt/rkb-hermes/skills/` |
| `HOOK.yaml` (`agent:end`, `session:start`) | Internal | Gateway Hook (`handler.py`) | `< 5 ms` (non-blocking) | `session_id` + event |
| `services.bot` / `WF-02` Escalation Wire (`handoff_admin`) | Outbound (`TZ_INTERNAL -> TZ_EDGE`) | JSON in `choices[0].message.content` | Within `15 s` Hermes SLA | `X-Hermes-Session-Id` + `handoff_admin.reason` |

### 3.2 Persistence, Cache & Lock Contracts

- **SQLite FTS5++ Schema (`wiki.db`, opened `?mode=ro`):**
  - Virtual table: `CREATE VIRTUAL TABLE wiki_fts USING fts5(title, breadcrumb, aliases, body, path UNINDEXED, chunk_id UNINDEXED, tokenize = "unicode61 remove_diacritics 0 tokenchars '-_'");`
  - **4-Column BM25 Weights:** `ORDER BY bm25(wiki_fts, 8.0, 4.0, 3.0, 1.0)` (recall: SQLite FTS5 `bm25()` returns negative scores where smaller = better match).
  - **Chunking (`H1/H2/H3`):** Split Markdown at `H1/H2/H3` boundaries, merging heading-only fragments with the following paragraph, emitting `{chunk_id, path, breadcrumb, content}` (e.g., `breadcrumb: "Panduan Seduh > V60 > Rasio Air"`).
  - **Indonesian Coffee Synonym Lexicon:** Deterministic query-time expansion map (preserving `raw_query` for display/logging, protecting `RKB-*` SKUs from mangling): e.g., `kopsu -> "kopi susu"`, `tubruk -> "tubruk seduh tradisional"`, `halus -> "giling halus espresso mokapot"`, `kasar -> "giling kasar french press cold brew"`, `ongkir -> "ongkos kirim"`, `asam -> "acidity cerah citrus"`, `pahit -> "body bold cokelat"`.
  - **Abstention Gate (`INSUFFICIENT_CONTEXT`):** If FTS5++ returns 0 rows OR best `bm25()` score fails minimum relevance threshold (e.g., `score > -0.5` with zero exact domain-term overlap), return `{"status": "INSUFFICIENT_CONTEXT", "chunks": [], "message": "..."}` so `SOUL.md` asks a clarifying question or triggers handoff instead of fabricating facts.
- **Knowledge Vault Consolidation (`hermes/knowledge/`):**
  - Merge root `argopuro-terroir.md` into `concepts/argopuro-terroir.md`.
  - Move `telegram-ui-templates.md` out of `hermes/knowledge/` (tracked under `bot-telegram`).
  - Every `hermes/knowledge/**/*.md` (excluding `SCHEMA.md` and `index.md` or explicitly indexed) MUST have valid YAML frontmatter (`title`, `type`, `domain`, `updated`, optional `aliases`, `tags`) and be listed in `index.md`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Discovery: Customer Message
    Discovery --> WikiLookup: Brewing / Terroir Question
    WikiLookup --> GroundedReply: BM25 Match >= Threshold
    WikiLookup --> AbstainClarify: INSUFFICIENT_CONTEXT
    Discovery --> ConsultativeRec: Product / Taste Need
    ConsultativeRec --> CrossSellOnce: Eligible & Not Declined
    ConsultativeRec --> HandoffAdmin: Escalation Trigger Matched
    AbstainClarify --> HandoffAdmin: >= 2 Consecutive Abstentions
    GroundedReply --> [*]
    CrossSellOnce --> [*]
    HandoffAdmin --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `WikiLookup` | `rkb_search_wiki` | Top `bm25` passes threshold | `GroundedReply` | Cite `{chunk_id, breadcrumb}` |
| `WikiLookup` | `rkb_search_wiki` | Empty or weak match | `AbstainClarify` | Return `INSUFFICIENT_CONTEXT`; ask clarifying Q |
| `ConsultativeRec` | Recommendation ready | `cross_sell_count == 0` in session | `CrossSellOnce` | Suggest max 1 contextual item (e.g., `RKB-ARG-TESTER`) |
| `Any` | Escalation trigger | Matches 1 of 4 deterministic triggers | `HandoffAdmin` | Set `handoff_admin: { reason, summary }` (`!= null`) |

- **4 Deterministic `handoff_admin` Escalation Triggers (`services.bot` / `WF-02`):**
  1. `EXPLICIT_HUMAN_REQUEST`: Customer explicitly asks for human/admin/CS (`admin`, `cs`, `manusia`, `owner`, `orang asli`).
  2. `SETTLEMENT_OR_DISPUTE`: Payment verification, refund, complaint, or order cancellation outside Hermes Tier 1 authority.
  3. `CUSTOM_WHOLESALE`: Bulk/B2B/custom grind or packaging request outside canonical `0.1|0.2|1` tiers.
  4. `REPEATED_UNRESOLVED`: `>= 2` consecutive turns ending in `INSUFFICIENT_CONTEXT` or `VALIDATION_FAILED`.

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-037-wiki-and-handoff.json",
  "title": "RkbWikiAndHandoffContract",
  "$defs": {
    "WikiChunk": {
      "type": "object",
      "properties": {
        "chunk_id": { "type": "string", "minLength": 1 },
        "path": { "type": "string", "minLength": 1 },
        "breadcrumb": { "type": "string", "minLength": 1 },
        "content": { "type": "string", "minLength": 1 },
        "bm25_score": { "type": "number" }
      },
      "required": ["chunk_id", "path", "breadcrumb", "content", "bm25_score"],
      "unevaluatedProperties": false
    },
    "HandoffReason": {
      "type": "string",
      "enum": [
        "EXPLICIT_HUMAN_REQUEST",
        "SETTLEMENT_OR_DISPUTE",
        "CUSTOM_WHOLESALE",
        "REPEATED_UNRESOLVED"
      ]
    "HandoffAdmin": {
      "type": "object",
      "properties": {
        "reason": { "$ref": "#/$defs/HandoffReason" },
        "summary": { "type": "string", "maxLength": 400 },
        "ticket_id": { "type": ["string", "null"] },
        "priority": { "type": "string", "enum": ["normal", "high", "urgent"] }
      },
      "required": ["reason", "summary"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "wiki_status": { "type": "string", "enum": ["OK", "INSUFFICIENT_CONTEXT"] },
    "chunks": { "type": "array", "items": { "$ref": "#/$defs/WikiChunk" } },
    "handoff_admin": { "oneOf": [{ "$ref": "#/$defs/HandoffAdmin" }, { "type": "null" }] }
  },
  "required": ["wiki_status", "chunks", "handoff_admin"],
  "unevaluatedProperties": false
}
```

```typescript
export type HandoffReason =
  | "EXPLICIT_HUMAN_REQUEST"
  | "SETTLEMENT_OR_DISPUTE"
  | "CUSTOM_WHOLESALE"
  | "REPEATED_UNRESOLVED";

export interface WikiChunk {
  readonly chunk_id: string;
  readonly path: string;
  readonly breadcrumb: string;
  readonly content: string;
  readonly bm25_score: number;
}

export interface HandoffAdminPayload {
  readonly reason: HandoffReason;
  readonly summary: string;
  readonly ticket_id?: string | null;
  readonly priority?: "normal" | "high" | "urgent";
}

export interface RkbWikiAndHandoffContract {
  readonly wiki_status: "OK" | "INSUFFICIENT_CONTEXT";
  readonly chunks: readonly WikiChunk[];
  readonly handoff_admin: HandoffAdminPayload | null;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_wiki` FTS5++ | `wiki.db` missing or FTS5 syntax error | Lookup fails | `sqlite3.OperationalError` | Sanitize tokens (`[a-zA-Z0-9_-]`), fail safe to `INSUFFICIENT_CONTEXT` |
| `HOOK.yaml` handler | Exception in telemetry handler | Gateway warning | Gateway log | Non-blocking by design; never disrupts turn execution |
| `skills/` under `max_turns: 2` | Model spends both turns reading skills | No final tool call | `max_turns` reached | Pre-index skill names in `SOUL.md` so `skill_view` takes 1 turn |
| `knowledge/` build | Missing frontmatter or orphan file | Stale/incomplete `wiki.db` | Build-time lint check | Fail Docker build / `L1` test on frontmatter or `index.md` drift |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP / Status | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_WIKI_INSUFFICIENT_CONTEXT` | `200` (tool) | No | Read-only; safe | Ask clarifying question or escalate after 2nd abstention |
| `RKB_WIKI_DB_UNAVAILABLE` | `503` (tool) | Yes (`5xx`) | Read-only; safe | Return `INSUFFICIENT_CONTEXT` fallback |
| `RKB_HANDOFF_ADMIN_TRIGGERED` | `200` (wire) | No | `WF-02` records handoff state before forwarding | Pause bot auto-reply and notify admin with `handoff_summary` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `HERMES -> /opt/rkb-hermes/skills` | `hermes-agent` | Read-only `skills_list` / `skill_view` | `skill_manage` writes, `terminal`/`file` execution |
| `HERMES -> wiki.db` | `rkb_wiki` | Read-only `?mode=ro` FTS5 queries | Any `INSERT`/`UPDATE`/`DELETE` at runtime |
| `HERMES -> MEMORY.md/USER.md` | Disabled | None (`disabled_toolsets: [memory]`) | Cross-user profile reads/writes |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Customer fakes admin handoff or bypasses `WF-02` | `handoff_admin` only triggers `WF-02` admin notification; zero settlement authority | `L2` wire test |
| **Tampering** | FTS5 query injection via special operators (`NEAR`, `*`, quotes) | Strip non-alphanumeric tokens and quote terms safely in `rkb_wiki` | `L1` `test_rkb_wiki.py` |
| **Repudiation** | Unexplained admin escalation | Mandatory `handoff_reason` enum + `handoff_summary` | `L1`/`L2` `pytest` |
| **Info Disclosure** | Cross-user PII in `MEMORY.md`/`USER.md` | `agent.disabled_toolsets: [memory]` enforced in `test_lockdown_config.py` | `L1` `test_lockdown_config.py` |
| **Denial of Service** | Oversized query / `wiki.db` scan | Cap query tokens (`<= 12`), cap `limit <= 10`, `< 10 ms` p95 | `L1` `test_rkb_wiki.py` |
| **Elevation of Privilege** | `HOOK.yaml` or `skills/` invokes `terminal` | `terminal`/`file`/`code_execution` disabled in `config.yaml` | `L1` `test_lockdown_config.py` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Emit `rkb.wiki.abstained` (bool), `rkb.wiki.bm25_top` (float), `rkb.handoff_admin` (bool), and `rkb.handoff_reason` (enum) in compact JSON logs (per `TECH-038`).
- **Rollback Triggers:** Revert if `wiki.db` query p95 exceeds `10 ms`, container RSS exceeds `900M`, or `test_lockdown_config.py` fails.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Knowledge frontmatter & `index.md` parity lint | In-memory | `mise run lint:code` + `pytest` |
| `L1` | Weighted BM25, synonym expansion, `H1/H2/H3` chunking, abstention, `disabled_toolsets` | `uv run --no-sync --project hermes pytest` (`>= 85%`) | `tdd/cli.ts verify --layer L1` |
| `L2` | `Dockerfile` `/opt/rkb-hermes` layout + `WF-02` `handoff_admin` wire contract | Container / wire harness | `tdd/cli.ts verify --layer L2` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-05** | `hermes/Dockerfile` MUST copy `hermes/.hermes/` to `/opt/rkb-hermes` (`HERMES_HOME`) while `config.yaml` keeps `disabled_toolsets: [memory]` and `HOOK.yaml` remains non-blocking telemetry only. | `L1` `test_lockdown_config.py` | `RKB-002` |
| **INV-06** | `rkb_wiki` MUST use 4-column weighted BM25 (`title`, `breadcrumb`, `aliases`, `body` with `unicode61`), Indonesian coffee synonyms, `H1/H2/H3` chunks, and `INSUFFICIENT_CONTEXT` abstention. | `L1` `test_rkb_wiki.py` | `RKB-002` |
| **INV-07** | `hermes/knowledge/` MUST have zero duplicate `argopuro-terroir.md`, zero `telegram-ui-templates.md`, valid frontmatter, and 100% `index.md` parity. | `L1` `test_rkb_wiki.py` | `RKB-002` |
| **INV-08** | Consultative responses MUST offer at most 1 contextual cross-sell and emit `handoff_admin: { reason, summary }` (`!= null`, matching `TECH-039`) for the 4 deterministic escalation triggers. | `L1`/`L2` `pytest` | `RKB-002` |
