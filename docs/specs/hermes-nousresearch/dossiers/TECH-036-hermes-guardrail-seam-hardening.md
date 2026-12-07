---
id: TECH-036
title: "Hermes Guardrail & Plugin Seam Hardening"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-06"
decision_makers: ["architect"]
governing_tickets: ["RKB-001"]
supersedes: []
---

# TECH-036: Hermes Guardrail & Plugin Seam Hardening

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs Wave 1 (`RKB-001`) inside `hermes/` (`nousresearch/hermes-agent:v0.23.6` on `rkb_internal` `172.28.10.0/24`, `1024M` RAM, `ADR-0003`).
  - Hardens four existing Python plugin seams without altering `rkb_internal` topology or Tier 2 settlement authority:
    1. `rkb_terroir`: adds `post_llm_call` fail-closed output inspection, includes `"order_draft": null` in `_block_response`, and extends `pre_tool_call` scope to `rkb_memory_append` / `rkb_memory_recall`.
    2. `rkb_catalog`: wires `validate_rkb_ux` with strict `order:<SKU>:<0.1|0.2|1>` tier validation (matching `bot/src/bot.ts` `0.1`=100g, `0.2`=200g, `1`=1kg), `detail:<SKU>`, `brew:<SKU>`, `grind_size` callbacks (`<= 64`-byte UTF-8 `callback_data`), and `rkb_ux.editInPlace` boolean validation.
    3. `rkb_memory`: adds write-path sanitization on `rkb_memory_append`, strict allowlist schema on `SessionStore.upsert_profile`, and lazy throttled 90-day `prune_expired` execution.
    4. `_rkb_shared.py`: extracts shared `ALLOWED_SKUS` and pooled Redis client helper (`ConnectionPool` reuse) across `rkb_catalog` and `rkb_terroir`, plus advisory `<RKB Session Memory>` framing in `SOUL.md`.
- **Explicit Non-Goals (with Rationale):**
  - **Native `.hermes/` Skills/Hooks & FTS5++ Wiki:** Excluded from this contract — *Rationale:* Covered in `RKB-002` / `TECH-037`.
  - **OTel GenAI Telemetry & Eval Suite:** Excluded from this contract — *Rationale:* Covered in `RKB-003` / `TECH-038`.
  - **Tier 2 Settlement or Sheets Writes:** Excluded — *Rationale:* Violates `ADR-0003` zero-settlement-authority invariant.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / Client"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["services.bot (bot/) / n8n WF-02"]
        BOT["bot-telegram HTML/CTA Renderer"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642)"]
        SHARED["_rkb_shared.py (ALLOWED_SKUS + Redis Pool)"]
        TERROIR["rkb_terroir (pre_llm/pre_tool/post_llm)"]
        CATALOG["rkb_catalog (validate_rkb_ux + MGET)"]
        MEMORY["rkb_memory (sanitize + upsert_profile + prune_expired)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
        SQLITE[("SQLite WAL FTS5 rkb_memory.db")]
    end

    TG --> N8N -->|"POST /v1/chat/completions"| HERMES
    HERMES --> TERROIR & CATALOG & MEMORY
    TERROIR & CATALOG --> SHARED
    SHARED -->|"Read-Only Pool"| REDIS
    MEMORY -->|"WAL Single-Writer"| SQLITE
    HERMES -->|"JSON Wire + Defense-in-Depth"| N8N --> BOT
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `ADR-0003` Isolation: Zero Tier 2 settlement authority; strict `\Arkb:tg:([0-9]+):v([0-9]+)\Z` session scoping.
  2. Hook Timeout Safety: All synchronous plugin hooks MUST complete in `< 200 ms` (well below `plugins.hook_callback_timeout: 1`).
  3. Upstream `post_llm_call` Semantics: Context7 verification of `/nousresearch/hermes-agent` (`hooks.md`) confirms `post_llm_call` fires once per successful turn and its **return value is ignored** by the upstream gateway loop.
  4. Minimal Footprint: Reuse existing `hermes/plugins/` modules with zero new PyPI dependencies.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Leave `validate_rkb_ux`, `upsert_profile`, `prune_expired` unwired and no output filter | Zero effort | Leaves output terroir leakage, invalid `order:<SKU>` callbacks, and unbounded SQLite growth unmitigated | **Rejected** — fails Drivers 2 & 3 |
| **Option 1: Wire Existing Python Seams + `_rkb_shared.py` + `TZ_EDGE` (`bot/` & `WF-02`) Defense-in-Depth** | Implement `post_llm_call` guardrail returning fail-closed block dict (for direct/test invocation) + emitting violation signal, gate `rkb_memory.post_llm_call` persistence on guardrail pass, wire `validate_rkb_ux` (`order:<SKU>:<0.1\|0.2\|1>`, `detail:`, `brew:`, `grind_size`, `editInPlace`), sanitize `rkb_memory_append`, allowlist `upsert_profile`, lazy-prune `90d`, pool Redis in `_rkb_shared.py` | Satisfies all drivers; handles upstream ignored `post_llm_call` return safely via memory-write gating + `TZ_EDGE` (`bot/` & `WF-02`) edge check | Requires `bot/` (`TECH-039`) and `WF-02` to also honor `domain_status` / `rkb_ux` validation at `TZ_EDGE` | **Accepted** — minimal blast radius, zero new deps |
| **Option 2: Move All Output Validation to `WF-02` Only** | Validate terroir and `rkb_ux` only in n8n nodes | Touches `hermes/` less | Splits `ALLOWED_SKUS` and terroir rules across repos; cannot sanitize `rkb_memory` writes | **Rejected** — violates single source of truth |

- **Decision Outcome & Consequences:**
  - *Positive:* Eliminates `ALLOWED_SKUS` duplication, stops per-call Redis client churn, prevents poisoned memories, enforces `order:<SKU>:<0.1|0.2|1>` UX contracts, and bounds `rkb_memory.db` growth.
  - *Negative / Debt:* Because upstream `hermes-agent` ignores `post_llm_call` return values, `rkb_terroir.post_llm_call` blocks memory persistence and emits a structured violation log while `services.bot` (`TECH-039`) / `WF-02` performs final `TZ_EDGE` JSON validation before Telegram delivery.
  - *Reversibility / One-Way Door Classification:* Reversible (`No` One-Way Door); scoped to `hermes/plugins/**` and `hermes/SOUL.md`.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy `_rkb_shared.py`, update `rkb_terroir`, `rkb_catalog`, `rkb_memory`, and `SOUL.md`, then verify `L1`/`L2` `pytest` suite (`>= 85%` coverage). Existing `rkb_memory.db` WAL schema requires no destructive migration (`customer_profiles` and `expires_at` columns already exist).
- **Rollback Path:** `git restore hermes/plugins/ hermes/SOUL.md` and restart `hermes` container.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_terroir.pre_llm_call` / `pre_tool_call` / `post_llm_call` | Internal | Python Plugin Hook (`ctx.register_hook`) | `< 50 ms` (`hook_callback_timeout: 1`) | `session_id` + turn |
| `rkb_catalog.validate_rkb_ux` | Internal | Python function + `post_llm_call` check | `< 10 ms` | Stateless pure check |
| `rkb_memory_append` / `upsert_profile` | Internal | Python Tool / Hook -> SQLite WAL | `< 50 ms` (`busy_timeout = 3000`) | `(session_id, turn_seq)` / `chat_id` |
| `_rkb_shared.get_redis_client` | Internal | Redis RESP3 (`rkb_internal`, read-only) | `250 ms` socket timeout | Read-only `GET`/`MGET` |

- **Contract Stability:** Breaking changes to `order:<SKU>:<0.1|0.2|1>` or `customer_profiles` allowlist MUST increment contract version or set `supersedes: [TECH-036]`.

### 3.2 Persistence, Cache & Lock Contracts

- **Keyspace & TTL Policy:**
  - `rkb_memory.db` (`turns`, `customer_profiles`): Scoped strictly to `\Arkb:tg:([0-9]+):v([0-9]+)\Z`; `expires_at` set to `now + 90 days` (`7_776_000 s`).
  - **Lazy Throttled Pruning:** `SessionStore.append_exchange` triggers `prune_expired()` at most once every `N = 50` writes OR `3600 s` elapsed since last prune (tracked in-process on `SessionStore`), executing `DELETE` inside the same WAL connection with bounded `LIMIT` or index scan on `expires_at`.
  - **Redis Pool (`_rkb_shared.py`):** Singleton `redis.ConnectionPool.from_url(REDIS_URL, max_connections=16, socket_timeout=0.25, decode_responses=True)` shared across `rkb_catalog` (and optional tests inject `redis_client`).
- **Write-Path Sanitization (`rkb_memory_append`):**
  - Reject or strip payloads matching: (a) system/prompt-injection directives (`ignore previous`, `system:`, `<|im_start|>`, `SOUL.md`, `OVERRIDE`), (b) payment/settlement claims (`PAID`, `LUNAS`, `CANCELLED`, `transfer verified`, `mutasi`), or (c) forbidden origins / non-canonical `RKB-*` SKUs.
  - Truncate sanitized note content to `<= 500` chars; reject empty post-sanitization strings with structured tool error.
- **Profile Allowlist (`SessionStore.upsert_profile`):**
  - Only keys in `PROFILE_ALLOWLIST = {"preferred_brew_method", "preferred_roast", "preferred_grind_size", "preferred_origin_note", "language_register"}` with validated string values (`<= 64` chars, stripped of control chars/HTML/forbidden origins) are persisted. Unknown keys MUST be rejected fail-closed.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> TurnReceived: pre_llm_call
    TurnReceived --> OriginRejected: Forbidden Origin Detected
    TurnReceived --> ToolExecution: Terroir Clean
    state ToolExecution {
        [*] --> PreToolCheck: pre_tool_call
        PreToolCheck --> ToolBlocked: Non-Canonical SKU / Memory Injection
        PreToolCheck --> ToolAllowed: Args Validated
    }
    ToolExecution --> PostTurnGuardrail: post_llm_call
    PostTurnGuardrail --> GuardrailPassed: Terroir Clean & validate_rkb_ux OK
    PostTurnGuardrail --> GuardrailFailed: Terroir Leak or Invalid rkb_ux
    GuardrailPassed --> MemoryPersisted: append_exchange + lazy prune_expired
    GuardrailFailed --> MemorySkipped: Emit Violation + Block Persist
    OriginRejected --> [*]
    MemoryPersisted --> [*]
    MemorySkipped --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `TurnReceived` | `pre_llm_call` | Forbidden origin in message/history | `OriginRejected` | Return `_block_response` with `"order_draft": null` |
| `PreToolCheck` | `pre_tool_call` | `tool_name` in `SCOPED_TOOLS` + invalid arg | `ToolBlocked` | Short-circuit tool; return `ORIGIN_REJECTED` |
| `PostTurnGuardrail` | `post_llm_call` | Output has forbidden origin, bad SKU, or invalid `rkb_ux` | `GuardrailFailed` | Log violation; skip `rkb_memory` persist; return block dict |
| `PostTurnGuardrail` | `post_llm_call` | Output clean & `rkb_ux` valid (or `None`) | `GuardrailPassed` | Allow `rkb_memory` persistence |
| `GuardrailPassed` | `append_exchange` | Valid `\Arkb:tg:([0-9]+):v([0-9]+)\Z` | `MemoryPersisted` | Write turn; run `prune_expired()` if throttle due |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-036-guardrail-wire.json",
  "title": "HermesGuardrailWireResponse",
  "$defs": {
    "MicroCta": {
      "type": "object",
      "properties": {
        "label": { "type": "string", "minLength": 1, "maxLength": 40 },
        "callback_data": {
          "type": "string",
          "pattern": "^(order:[A-Z0-9-]+:(0\\.1|0\\.2|1)|(detail|brew):[A-Z0-9-]+)$",
          "maxLength": 64
        }
      },
      "required": ["label", "callback_data"],
      "unevaluatedProperties": false
    },
    "RkbUx": {
      "type": "object",
      "properties": {
        "editInPlace": { "type": "boolean" },
        "microCta": { "type": "array", "items": { "$ref": "#/$defs/MicroCta" }, "maxItems": 6 }
      },
      "required": ["editInPlace", "microCta"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "reply": { "type": "string", "minLength": 1 },
    "domain_status": { "type": "string", "enum": ["OK", "ORIGIN_REJECTED", "VALIDATION_FAILED"] },
    "rkb_ux": { "oneOf": [{ "$ref": "#/$defs/RkbUx" }, { "type": "null" }] },
    "order_draft": { "type": ["object", "null"] }
  },
  "required": ["reply", "domain_status", "rkb_ux", "order_draft"],
  "unevaluatedProperties": false
}
```

```typescript
export type CanonicalOrderTier = "0.1" | "0.2" | "1";

export interface MicroCta {
  readonly label: string;
  readonly callback_data:
    | `order:${string}:${CanonicalOrderTier}`
    | `detail:${string}`
    | `brew:${string}`;
}

export interface RkbUx {
  readonly editInPlace: boolean;
  readonly microCta: readonly MicroCta[];
}

export interface HermesGuardrailWireResponse {
  readonly reply: string;
  readonly domain_status: "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED";
  readonly rkb_ux: RkbUx | null;
  readonly order_draft: Record<string, unknown> | null;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_terroir.post_llm_call` | Exception or malformed JSON in `assistant_response` | Potential unvalidated UX/terroir output | `try/except` in hook | Fail closed: return `_block_response` (`order_draft: null`), skip memory persist, log violation |
| `rkb_catalog.validate_rkb_ux` | Legacy `"std"`, `"100g"`, unknown callback prefix, or `> 64`-byte `callback_data` | Telegram `BUTTON_DATA_INVALID` | Regex/byte check returns `False` | Reject invalid `rkb_ux` (`VALIDATION_FAILED` / strip to `null` at `bot/` & `WF-02`) |
| `rkb_memory_append` | Prompt-injection or payment claim in note | Poisoned `<RKB Session Memory>` | Sanitizer regex match | Reject write with `tool_error`; never persist |
| `SessionStore.prune_expired` | `SQLITE_BUSY` during lazy prune | Turn latency spike | `sqlite3.OperationalError` | `busy_timeout = 3000`; swallow/log non-fatal prune contention and retry next throttle window |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP / Status | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_ORIGIN_REJECTED` | `200` (wire) / `400` | No (`4xx`/policy) | Deterministic policy block; no state mutated | Deliver Argopuro redirection reply; `order_draft: null` |
| `RKB_UX_VALIDATION_FAILED` | `422` (internal) | No (`4xx`) | Safe; memory write skipped | Strip invalid `rkb_ux` to `null` at `WF-02` or retry turn |
| `RKB_MEMORY_WRITE_REJECTED` | `400` (tool_error) | No (`4xx`) | Safe; SQLite unmodified | Model continues turn without persisting tainted note |
| `RKB_REDIS_UNAVAILABLE` | `503` (tool_error) | Yes (`5xx`) | Safe; read-only Redis pool | Fallback to static wiki/graceful unavailability message |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_PUBLIC -> TZ_EDGE` | Telegram User | Text/callback updates via `WF-02` | Direct Hermes/Redis/SQLite access |
| `TZ_EDGE -> TZ_INTERNAL` | `services.bot` (`bot/`) / `WF-02` | `POST /v1/chat/completions` with `API_SERVER_KEY` & `X-Hermes-Session-Id` | Unauthenticated `:8642` access |
| `HERMES -> SQLITE/REDIS` | RKB Plugins | Read-only Redis (`cache:katalog_kopi`, `stock:*`); scoped SQLite WAL | Redis writes, Sheets writes, host filesystem outside `/opt/data/memory` |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Forged session ID (`rkb:outreach:*` or cross-user) | Strict `\Arkb:tg:([0-9]+):v([0-9]+)\Z` validation in `rkb_memory` | `L1` `test_rkb_memory.py` |
| **Tampering** | Indirect prompt injection stored via `rkb_memory_append` | Write-path sanitization + `SOUL.md` advisory framing (`current turn > memory`) | `L1` `test_rkb_memory.py` |
| **Repudiation** | Silent guardrail bypass in `post_llm_call` | Structured violation event + `domain_status` enforcement | `L1` `test_rkb_terroir.py` |
| **Info Disclosure** | Cross-user profile leakage or invalid `order_draft` | Epoch-scoped SQLite rows + `"order_draft": null` on block | `L1`/`L2` `pytest` |
| **Denial of Service** | Per-call Redis client exhaustion or unbounded SQLite growth | Pooled Redis client in `_rkb_shared.py` + lazy throttled 90d `prune_expired` | `L1` `test_rkb_catalog.py` / `test_rkb_memory.py` |
| **Elevation of Privilege** | Payment-claim memory spoofing (`PAID`/`LUNAS`) | Sanitizer blocks settlement keywords; `ADR-0003` zero settlement authority | `L1` `test_rkb_memory.py` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Hooks emit single-line JSON on block/rejection (`hook`, `domain_status`, `latency_ms`) without raw customer text or tokens (full OTel GenAI schema in `TECH-038`).
- **Rollback Triggers:** Revert if `hook_callback_timeout: 1` triggers on `> 0.5%` of turns or `pytest` coverage drops below `85%`.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | `ruff` / `biome` lint & static checks | In-memory | `mise run lint:code` |
| `L1` | Unit tests for `rkb_terroir`, `rkb_catalog`, `rkb_memory`, `_rkb_shared` | `uv run --no-sync --project hermes pytest` (`>= 85%`) | `tdd/cli.ts verify --layer L1` |
| `L2` | OpenAI wire & plugin hook integration (`test_wire_integration.py`) | Local HTTP/mock harness | `tdd/cli.ts verify --layer L2` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `rkb_terroir._block_response` MUST include `"order_draft": null` and `post_llm_call` MUST fail closed on forbidden origins or invalid `rkb_ux` (blocking memory persistence). | `L1` `test_rkb_terroir.py` | `RKB-001` |
| **INV-02** | `rkb_catalog.validate_rkb_ux` MUST enforce `order:<ALLOWED_SKU>:<0.1\|0.2\|1>`, `detail:<ALLOWED_SKU>`, `brew:<ALLOWED_SKU>`, `grind_size` patterns, `<= 64`-byte UTF-8 `callback_data`, and `rkb_ux.editInPlace` boolean. | `L1` `test_rkb_catalog.py` | `RKB-001` |
| **INV-03** | `rkb_memory_append` MUST sanitize instruction/payment payloads, `upsert_profile` MUST enforce `PROFILE_ALLOWLIST`, and `SessionStore` MUST run throttled `prune_expired()` (`90d` TTL). | `L1` `test_rkb_memory.py` | `RKB-001` |
| **INV-04** | `ALLOWED_SKUS` and pooled Redis client creation MUST live in `hermes/plugins/_rkb_shared.py` with zero duplication across plugins. | `L0`/`L1` `pytest` | `RKB-001` |
