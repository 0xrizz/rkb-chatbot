---
id: TECH-001
title: "Consultative Sommelier Sales Engine, Read-Only Wiki & Micro-CTA Envelope"
category: technical-spec
status: accepted
domain: "hermes-sales-telegram-ux"
date: "2026-12-03"
decision_makers: ["architect"]
governing_tickets: ["RKB-UX-01"]
supersedes: []
---

# TECH-001: Consultative Sommelier Sales Engine, Read-Only Wiki & Micro-CTA Envelope

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `RKB-UX-01`: upgrading `hermes/` (`hermes/src/api/app.py`, `models.py`, `slots/validator.py`, `hermes/knowledge/*.md`) from a passive text responder into a consultative coffee sommelier with a Read-Only FTS5 Roastery Wiki and deterministic `rkb_ux` micro-CTA output.
  - Strict brownfield boundary: `hermes/` runs inside `rkb_internal` (`172.28.10.0/24`), holds zero settlement authority, and `hermes/pyproject.toml` adds zero external agent frameworks (`NousResearch/hermes-agent`, `tenuo`).
- **Explicit Non-Goals (with Rationale):**
  - **Hard-funnel aggressive sales scripts:** Excluded per Shared Understanding (`Q4`); discovery is capped at `0–2` light questions.
  - **Runtime-writable Wiki or external URL fetching:** Excluded to prevent prompt injection and preserve `rkb_internal` isolation; mutable price/stock remains exclusively in `cache:katalog_kopi`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Client"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (Pola A < 50 ms)"]
        N8N["n8n WF-01 / WF-02 (:5678)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        HERMES["Hermes Sommelier (:8642)"]
        REDIS[("Redis cache:katalog_kopi")]
        WIKI[("SQLite FTS5 wiki_chunks_fts")]
        LLM["Upstream LLM Router"]
    end

    TG --> N8N
    N8N -->|"POST /v1/chat/completions (4s timeout)"| HERMES
    HERMES -->|"Read active SKUs & stock"| REDIS
    HERMES -->|"Read-only bm25() ASC"| WIKI
    HERMES -->|"Prompt + Catalog + Wiki"| LLM
    HERMES -->|"Catalog Allowlist + rkb_ux"| N8N
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `hermes/` MUST hold zero settlement authority and NEVER emit CTA buttons for non-existent or out-of-stock SKUs.
  2. Perceived responsiveness MUST stay within `WF-02`'s `4000 ms` HTTP timeout (zero retry loops on invalid LLM CTA JSON).
  3. Zero new dependencies in `hermes/pyproject.toml` (reuse FastAPI, Pydantic v2 `ConfigDict`, SQLite FTS5).

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Flat catalog prompt + raw text reply | Zero effort | Passive replies, no micro-CTAs, no brewing/terroir wiki | **Rejected** — fails sales & UX goals |
| **Option 1: Sommelier Prompt + `rkb_ux` Envelope + FTS5 Wiki** | Adaptive 0–2 turn prompt, optional top-level `rkb_ux` validated against Redis catalog, local FTS5 wiki | Zero new deps, `< 4000 ms` single-turn, deterministic CTA guardrail | Slight prompt token increase | **Accepted** — minimal blast radius |
| **Option 2: Multi-Turn LLM Tool-Calling Loop** | Agentic tool loop per message | Dynamic tool chaining | Breaches `4000 ms` timeout, higher cost | **Rejected** — latency risk |

- **Decision Outcome & Consequences:**
  - *Positive:* Backward-compatible OpenAI `choices[0].message.content` preserved; `WF-02` consumes `rkb_ux` deterministically without regex parsing.
  - *Negative / Debt:* Requires maintaining curated `hermes/knowledge/*.md` files in git.
  - *Reversibility / One-Way Door Classification:* Reversible via feature flag / prompt & router revert; `hermes/**` edits require `ExecutionLease` in Phase 2.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Index `hermes/knowledge/*.md` at Hermes startup into `wiki_chunks_fts`; deploy `rkb_ux` optional top-level field (ignored by older `WF-02` until `TECH-003` lands).
- **Rollback Path:** Revert `hermes/src/api/` prompt/envelope builder and drop `wiki_chunks_fts` table.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` | Inbound (`TZ_EDGE -> TZ_INTERNAL`) | HTTP (`rkb_internal`) + `X-Trace-Id` | `4000 ms` (`WF-02`) / `8000 ms` (`Hermes`) | `update_id` (upstream `WF-01`) |
| `SQLite wiki_chunks_fts` | Internal | Local SQLite FTS5 (`bm25()` ASC) | `< 5 ms` | Static content hash |
| `Redis cache:katalog_kopi` | Internal | Redis read-only | `< 10 ms` | N/A (read-only) |

### 3.2 Persistence, Cache & Lock Contracts

- **Read-Only Wiki Index (`wiki_chunks_fts`):**
  - Populated on Hermes startup from `hermes/knowledge/*.md` (`content=''`, `contentless_delete=1` or rebuild-on-startup).
  - Query uses `ORDER BY bm25(wiki_chunks_fts) ASC LIMIT 3` (per SQLite docs, `bm25()` is negative so lower = better match).
  - Strictly excludes pricing, stock counts, and payment instructions.
- **Code-Level Catalog Allowlist:**
  - Every `micro_cta` item referencing `sku` MUST match an active product in `cache:katalog_kopi` with `stok_tersedia_kg > 0`.
  - Allowed verbs: `menu | detail | order | brew | reset | optout`. Any unrecognized verb or invalid `sku` is stripped deterministically before returning `rkb_ux`.

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> Discovery: User Message (0-2 turns)
    Discovery --> Recommendation: Preference Clear OR Turn >= 2
    Recommendation --> MicroCTA: Catalog Allowlist Validated
    Recommendation --> DeterministicFallback: LLM CTA Invalid / Empty
    MicroCTA --> [*]
    DeterministicFallback --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> Discovery` | `CHAT_RECEIVED` | Valid `ChatCompletionRequest` | `Discovery` | Load `customer_profiles` + Wiki `bm25` |
| `Discovery -> Recommendation` | `SIGNALS_SUFFICIENT` | `prefs_present \|\| turns >= 2` | `Recommendation` | Format 1–2 curated SKUs from `cache:katalog_kopi` |
| `Recommendation -> MicroCTA` | `LLM_UX_PARSED` | All verbs in allowlist & `sku` in stock & `callback_data <= 64B` | `MicroCTA` | Emit `rkb_ux` (`fallback_used: false`) |
| `Recommendation -> DeterministicFallback` | `LLM_UX_INVALID` | Parse error or empty CTA | `DeterministicFallback` | Emit default `📋 Lihat Menu` / `☕ Tanya Seduh` (`fallback_used: true`) |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-001-rkb-ux.json",
  "title": "RkbUxEnvelope",
  "$defs": {
    "MicroCtaButton": {
      "type": "object",
      "properties": {
        "label": { "type": "string", "minLength": 1, "maxLength": 40 },
        "verb": { "type": "string", "enum": ["menu", "detail", "order", "brew", "reset", "optout"] },
        "target": { "type": "string", "maxLength": 32 },
        "callbackData": { "type": "string", "minLength": 1, "maxLength": 64 }
      },
      "required": ["label", "verb", "callbackData"],
      "unevaluatedProperties": false
    }
  },
  "type": "object",
  "properties": {
    "microCta": {
      "type": "array",
      "maxItems": 4,
      "items": { "$ref": "#/$defs/MicroCtaButton" }
    },
    "mediaSku": { "type": ["string", "null"], "maxLength": 32 },
    "editInPlace": { "type": "boolean" },
    "fallbackUsed": { "type": "boolean" }
  },
  "required": ["microCta", "editInPlace", "fallbackUsed"],
  "unevaluatedProperties": false
}
```

```typescript
export type RkbCtaVerb = "menu" | "detail" | "order" | "brew" | "reset" | "optout";

export interface MicroCtaButton {
  readonly label: string;
  readonly verb: RkbCtaVerb;
  readonly target?: string;
  readonly callbackData: string;
}

export interface RkbUxEnvelope {
  readonly microCta: readonly MicroCtaButton[];
  readonly mediaSku?: string | null;
  readonly editInPlace: boolean;
  readonly fallbackUsed: boolean;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| LLM `rkb_ux` Output | Malformed JSON or hallucinated SKU | Invalid CTA buttons | Pydantic `model_validate` / catalog check fails | Strip invalid buttons; emit deterministic fallback CTA (`fallbackUsed: true`) |
| Wiki FTS5 Lookup | Missing `knowledge/` or empty match | No wiki context injected | `rows == []` | Proceed with catalog context only; never fail request |
| Upstream LLM | Timeout (`> 4000 ms`) | `WF-02` timeout | HTTP `504` / timeout | Return deterministic catalog menu CTA without LLM |

### 4.2 RFC 9457 Deterministic Error-Code Matrix

| Code | HTTP | Retryable? | Read-Timeout Idempotency Rule | Caller Action |
| :--- | :--- | :--- | :--- | :--- |
| `RKB_INVALID_PAYLOAD` | `400` | No (`4xx`) | Safe; no state mutated | Fix request schema (`ConfigDict(extra='forbid')`) |
| `RKB_RATE_LIMITED` | `429` | Yes (`429`) | Safe to retry after `Retry-After` | Backoff with jitter |
| `RKB_UPSTREAM_TIMEOUT` | `504` | Yes (`5xx`) | Safe; read-only inference | Fallback to deterministic menu reply in `WF-02` |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | `WF-02` | `POST /v1/chat/completions` (`rkb_internal`) | Direct SQLite or LLM Router access |
| `TZ_INTERNAL -> External` | Hermes | Allowlisted LLM inference only | Runtime Wiki writes, Sheets writes, settlement |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Fake SKU injected via prompt | Deterministic `cache:katalog_kopi` allowlist check | L1 unit test |
| **Tampering** | User attempts to alter Wiki knowledge | Wiki is static repo Markdown, read-only at runtime | L1 startup/query test |
| **Repudiation** | Unattributed CTA fallback | Log `traceId`, `fallbackUsed`, stripped CTA count | L1 unit test |
| **Info Disclosure** | System prompt or internal errors leaked | RFC 9457 omits stack traces; HTML sanitizer strips raw errors | L2 contract test |
| **Denial of Service** | LLM slowness stalls chat | Single-turn inference + no retry on CTA parse failure | L2 timing probe |
| **Elevation of Privilege** | Prompt injection emits admin/settlement verb | Fixed `RkbCtaVerb` enum (`menu|detail|order|brew|reset|optout`) | L1 Pydantic test |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:** Emit single-line JSON with `traceId`, `chatIdHash`, `wikiHits`, `fallbackUsed`, `latencyMs`.
- **Rollback Triggers:** Revert if `5xx` rate `> 1%` or p95 latency exceeds `4000 ms`.

### 6.1 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-UX1-01** | Hermes MUST validate every `rkb_ux.microCta` SKU against `cache:katalog_kopi` (`stok > 0`) and `RkbCtaVerb` enum in Python code. | `L1` pytest | `RKB-UX-01` |
| **INV-UX1-02** | Hermes MUST NOT retry upstream LLM on invalid `rkb_ux` output and MUST degrade to deterministic fallback CTAs. | `L1` pytest | `RKB-UX-01` |
| **INV-UX1-03** | Roastery Wiki MUST remain strictly read-only at runtime and MUST NOT store mutable prices or stock counts. | `L0`/`L1` pytest | `RKB-UX-01` |
