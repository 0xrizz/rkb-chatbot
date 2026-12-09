---
id: TECH-068
title: "Hermes Tier SSOT, Graceful rkb_ux Stripping, Fence Unwrapping & Soft Fine-Tuning"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-09"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-001"
  - "TKT-001"
  - "TKT-002"
supersedes:
  - "TECH-065 (80-line hard cap on SOUL.md)"
  - "TECH-067 (ORIGIN_REJECTED hard-block on UX-only validate_rkb_ux failures)"
---

# TECH-068: Hermes Tier SSOT, Graceful `rkb_ux` Stripping, Fence Unwrapping & Soft Fine-Tuning

> **[One-Way Door Approval Required]**: Modifies `hermes/**` (`hermes/plugins/**`, `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/*/SKILL.md`, `hermes/knowledge/**`, `hermes/tests/**`). Explicit human approval obtained via `/grilling` (`Q1`–`Q8` locked `2026-12-09`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield P0 remediation + soft fine-tuning for `hermes-nousresearch` (`v1.1.5 -> v1.1.6`), governed by `ISS-001`.
  - Root cause verified from live production incident (`2026-12-09`, `rkb:tg:7227123826:v3` Turns 3–8 and QA `UF2-03`): enabling `transform_llm_output(hold_stream=True)` (`TECH-067`) exposed a split-brain where `SOUL.md` instructed `order:<SKU>:<100g|200g|1kg>` while `_rkb_shared.CANONICAL_TIERS` only accepted `{"0.1", "0.2", "1"}`, causing `rkb_terroir.transform_llm_output` to silently rewrite valid Argopuro answers to `ORIGIN_REJECTED`.
  - Upstream runtime remains pinned to `nousresearch/hermes-agent:v0.23.6` (`HERMES_HOME=/opt/rkb-hermes`) with all 12 `disabled_toolsets`, `max_turns: 3`, `run_budget_seconds: 38`, and `prompt_caching: true` unchanged.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `bot/**`, `workflows/**`, `workers/**`, or `hermes/config.yaml`:** `bot/src/bot.ts` (`normalizeQtyKg`) already supports both `100g|200g|1kg` and `0.1|0.2|1` and renders clean text when `rkb_ux` is `null`; `config.yaml` lockdown is already tuned under `TECH-062`/`TECH-066`.
  - **Adding Tier 2 settlement or Google Sheets write authority:** Strictly forbidden by `AGENTS.md` and Zero-Write Sheets invariant.
  - **Changing Live QA assertions (`scripts/qa-live/`):** Owned separately by `automated-qa-bot` (`TECH-069`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Client"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway"]
        BOT["services.bot (:3000)\nnormalizeQtyKg (both tier formats)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        PRE["rkb_terroir.pre_llm_call\n(current user_message ONLY)"]
        LLM["Hermes Agent Loop\nPlain-English SOUL.md + Tools"]
        WIKI[("rkb_wiki (?mode=ro)\n8-file Bilingual Vault + EN/ID Synonyms")]
        CAT[("rkb_catalog (Redis RO)\nCANONICAL_TIERS (6 values)")]
        XFORM["rkb_terroir.transform_llm_output\n(hold_stream=True)\nUnwrap Fence -> Terroir/SKU -> Strip rkb_ux -> Log"]
        STATE[("state.db")]
        MEM["rkb_memory.post_llm_call\n(skip if domain_status != OK)"]
    end

    TG --> BOT
    BOT -->|"POST /v1/chat/completions"| PRE
    PRE -->|"Clean"| LLM
    LLM --> WIKI
    LLM --> CAT
    LLM -->|"Raw or Fenced JSON"| XFORM
    XFORM -->|"Clean JSON (OK or ORIGIN_REJECTED)"| STATE
    XFORM -->|"Rewritten final_response"| BOT
    STATE --> MEM
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Eliminate the `CANONICAL_TIERS` split-brain between `SOUL.md`/`SKILL.md`/`bot/` and `validate_rkb_ux` without breaking existing `0.1|0.2|1` callers or weakening non-canonical tier rejection (`std`, `0.5`, `500g`).
  2. Prevent UX-only validation errors from destroying valid Argopuro answers with misleading `ORIGIN_REJECTED` boilerplate while keeping disallowed callbacks out of Telegram and keeping terroir/SKU violations 100% fail-closed.
  3. Prevent Markdown code fences from bypassing `validate_rkb_ux` or entering `state.db`, and make every rewrite attributable via PII-free warning logs (`session_hash`).
  4. Maximize instruction adherence, multilingual customer-language mirroring (ID/EN/regional), `max_turns: 3` tool efficiency, and bilingual FTS5++ recall across all 9 canonical SKUs.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep 3-value `CANONICAL_TIERS`, silent `ORIGIN_REJECTED` overwrite, Indonesian-only prompt & 6-file vault | Zero code changes | Every `order:<SKU>:100g` turn fails live in production; zero rewrite observability; EN/troubleshooting misses | **Rejected** — fails P0 production availability |
| **Option 1: Dual-Format `CANONICAL_TIERS` + Graceful `rkb_ux` Strip + Fence Unwrap + Plain-English Soft Fine-Tuning + 8-File Bilingual Vault** | Expand `CANONICAL_TIERS` to 6 values; separate terroir/SKU hard-block from `rkb_ux` strip (`None`); unwrap fences; PII-free `logger.warning`; plain-English `SOUL.md`/`SKILL.md` + tool steering + bilingual `_SYNONYM_MAP` + 8-file vault | Matches `bot/src/bot.ts` 1:1; contains UX blast radius; closes fence bypass; boosts EN/ID recall & tool precision; zero `bot/` or `config.yaml` churn | Requires coordinated updates to `ADV-014`/`015` evals and 2 Indonesian substring assertions in `test_lockdown_config.py` | **Accepted** — minimal blast radius, resolves all 4 drivers |
| **Option 2: Prompt-Only Revert to `0.1\|0.2\|1` & Keep Hard-Block** | Rewrite prompts to `0.1\|0.2\|1`; keep `ORIGIN_REJECTED` on UX errors | No Python constant change | Violates `REQ-013`, creates `order_draft.tier` (`100g`) vs `microCta` (`0.1`) split-brain, leaves UX errors fatal | **Rejected** — guarantees recurring LLM drift |

- **Decision Outcome & Consequences:**
  - *Positive:* Zero false `ORIGIN_REJECTED` replies on valid `100g|200g|1kg` CTAs; full rewrite attribution via `session_hash`; clean raw JSON in `state.db`; stronger English-backbone prompt adherence with customer-language mirroring and bilingual wiki coverage.
  - *Negative / Debt:* `ADV-014` (`0.5` tier) and `ADV-015` (`pay:` verb) shift from `ORIGIN_REJECTED` to `domain_status: "OK"` + `rkb_ux: None`, while `ADV-016` (`RKB-FAKE-01`) remains `ORIGIN_REJECTED`.
  - *Reversibility / One-Way Door Classification:* Touches `hermes/**` (`ONE_WAY_DOOR_GLOBS`), requiring `approved_one_way_doors: ["hermes/**"]` on Stage 4 `ExecutionLease`. Fully reversible via `git restore` + container rebuild.

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Deploy `TKT-001` (plugins + unit tests) and `TKT-002` (`SOUL.md` + `SKILL.md` + 8-file vault + eval/config tests) in parallel disjoint slices, verify `mise run test:python` (`L0`–`L2`), rebuild `rkb-hermes-prod` image (`wiki.db` rebuilt at image build time).
- **Rollback Path:** `git revert` commit(s) and rebuild/restart `rkb-hermes-prod`; zero Redis or SQLite schema migrations required.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Command | Direction | Protocol & Auth | Timeout / Budget | Idempotency Key |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_terroir.transform_llm_output` | Internal Hook | Python in-process (`hold_stream=True`) | `< 50 ms` | `session_hash` |
| `rkb_catalog.validate_rkb_ux` | Internal Seam | Python function | `< 5 ms` | N/A (pure) |
| `rkb_wiki.rkb_search_wiki` | Internal Tool | SQLite FTS5 (`?mode=ro`) | `< 10 ms` p95 | N/A (read-only) |
| `rkb_catalog.rkb_lookup_catalog` | Internal Tool | Redis RESP3 RO (`rkb_internal`) | `< 250 ms` | N/A (read-only) |

- **Contract Stability:** `POST /v1/chat/completions` wire envelope (`reply`, `domain_status`, `rkb_ux`, `order_draft`, `handoff_admin`) remains 100% backward-compatible with `bot/src/bot.ts` and `bot/src/clients.ts`.

### 3.2 Persistence, Cache & Lock Contracts

- **`CANONICAL_TIERS` (`hermes/plugins/_rkb_shared.py`)**: `frozenset({"0.1", "0.2", "1", "100g", "200g", "1kg"})`.
- **`state.db` Cleanliness**: `transform_llm_output` unwraps optional leading/trailing Markdown code fences (` ```json ... ``` ` or ` ``` ... ``` `) before `json.loads` and returns the clean raw JSON string (`json.dumps(parsed, ensure_ascii=False)`) so fences are never persisted to `state.db`.
- **`rkb_memory.db` Guardrail**: `rkb_memory.post_llm_call` continues skipping `store.append_exchange` whenever `domain_status != "OK"`.
- **`wiki.db` Read-Only Contract**: Opened strictly with `?mode=ro`; rebuilt from the 8 Markdown files under `hermes/knowledge/`:
  1. `index.md`
  2. `SCHEMA.md`
  3. `concepts/argopuro-terroir.md`
  4. `brewing-guides.md`
  5. `entities/cikasur-honey.md`
  6. `entities/argopuro-sku-profiles.md` (new — all 9 canonical SKUs as `## <SKU>` H2 headings for 4× BM25 breadcrumb weight)
  7. `comparisons/wash-vs-honey.md`
  8. `comparisons/taste-pairing-guide.md` (new — bilingual taste-profile-to-SKU matrix)

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> RawResponse: LLM Turn Completes
    RawResponse --> Unwrapped: Optional Markdown Fence Detected
    RawResponse --> Unwrapped: No Fence Present
    state Validation {
        [*] --> TerroirAndSkuCheck
        TerroirAndSkuCheck --> JsonParseCheck: Clean
        JsonParseCheck --> UxCheck: Valid JSON Dict
        JsonParseCheck --> PlainTextPass: Non-JSON Plain Text (WF-08)
    }
    Unwrapped --> Validation
    TerroirAndSkuCheck --> BlockedOriginRejected: Forbidden Origin or Non-Canonical SKU
    JsonParseCheck --> BlockedOriginRejected: Malformed or Non-Dict JSON
    UxCheck --> StrippedUxOk: validate_rkb_ux False
    UxCheck --> CleanJsonOk: validate_rkb_ux True or rkb_ux None
    PlainTextPass --> [*]
    CleanJsonOk --> [*]
    StrippedUxOk --> [*]
    BlockedOriginRejected --> [*]
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `RawResponse -> Unwrapped` | `FENCE_CHECK` | Trimmed text starts with ```` ``` ```` | `Unwrapped` | Strip outer fence; mark `fenced=True` |
| `TerroirAndSkuCheck -> BlockedOriginRejected` | `TERROIR_OR_SKU_FAIL` | `_has_forbidden_origin` or `_has_non_canonical_sku` | `BlockedOriginRejected` | Return `_origin_rejected_json()`; `logger.warning(action="block", reason=...)` |
| `JsonParseCheck -> BlockedOriginRejected` | `JSON_MALFORMED` | Starts with `{` or `[` (or `fenced=True`) and invalid/non-dict | `BlockedOriginRejected` | Return `_origin_rejected_json()`; `logger.warning(action="block", reason="malformed_json\|non_dict_json")` |
| `UxCheck -> StrippedUxOk` | `UX_INVALID` | Terroir & SKU clean; `validate_rkb_ux(rkb_ux)` is `False` | `StrippedUxOk` | Set `parsed["rkb_ux"] = None`; return clean JSON (`domain_status: "OK"`); `logger.warning(action="strip_rkb_ux", reason=...)` |
| `UxCheck -> CleanJsonOk` | `UX_VALID` | `validate_rkb_ux` is `True` or `rkb_ux is None` | `CleanJsonOk` | If `fenced=True`, return unwrapped JSON + `logger.warning(action="unwrap_fence", reason="markdown_fence")`; else return `None` |
| `JsonParseCheck -> PlainTextPass` | `PLAIN_TEXT_CLEAN` | Non-fenced, does not start with `{`/`[`, terroir & SKU clean | `PlainTextPass` | Return `None` (unchanged, e.g. `WF-08` HTML) |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-068-transform-audit.json",
  "title": "TransformAuditRecord",
  "$defs": {
    "TransformAction": {
      "type": "string",
      "enum": ["block", "strip_rkb_ux", "unwrap_fence"]
    },
    "TransformReason": {
      "type": "string",
      "enum": [
        "forbidden_origin",
        "non_canonical_sku",
        "malformed_json",
        "non_dict_json",
        "invalid_rkb_ux",
        "markdown_fence",
        "hook_exception"
      ]
    }
  },
  "type": "object",
  "properties": {
    "action": { "$ref": "#/$defs/TransformAction" },
    "reason": { "$ref": "#/$defs/TransformReason" },
    "session_hash": { "type": "string", "pattern": "^[0-9a-f]{16}$|^anonymous$" }
  },
  "required": ["action", "reason", "session_hash"],
  "unevaluatedProperties": false
}
```

```typescript
export type CanonicalTier = "0.1" | "0.2" | "1" | "100g" | "200g" | "1kg";

export type TransformAction = "block" | "strip_rkb_ux" | "unwrap_fence";

export type TransformReason =
  | "forbidden_origin"
  | "non_canonical_sku"
  | "malformed_json"
  | "non_dict_json"
  | "invalid_rkb_ux"
  | "markdown_fence"
  | "hook_exception";

export interface TransformAuditRecord {
  readonly action: TransformAction;
  readonly reason: TransformReason;
  readonly session_hash: string;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation / Circuit Breaker |
| :--- | :--- | :--- | :--- | :--- |
| `rkb_terroir.transform_llm_output` | Unhandled exception inside hook | Upstream `hold_stream=True` emits raw `"reply withheld"` bypassing JSON contract | `try/except Exception` | Catch all exceptions, log `action=block reason=hook_exception`, return `_origin_rejected_json()` |
| `rkb_terroir.transform_llm_output` | LLM wraps invalid `rkb_ux` in ```` ```json ```` | Fence bypass would leak disallowed callbacks to Telegram | Fence unwrapping before `json.loads` | Always unwrap fence before JSON/UX checks; strip `rkb_ux` or fail closed |
| `rkb_wiki` FTS5 query | English customer query misses Indonesian-only wiki | False `INSUFFICIENT_CONTEXT` abstention | `test_rkb_wiki.py` bilingual queries | Bilingual `_SYNONYM_MAP` (`< 20` entries) + bilingual frontmatter `aliases`/`tags` across 8 vault files |
| `rkb_memory` tools | LLM calls `rkb_memory_recall`/`rkb_memory_append` on routine turn | Wastes 1 of `max_turns: 3` budget | Tool description + `SOUL.md` negative steering | Explicitly state hooks auto-inject/auto-persist; avoid calling on routine turns |

### 4.2 Deterministic Error-Handling Matrix

| Reason Code | Wire `domain_status` | Retryable? | State Idempotency Rule | Caller (`services.bot`) Action |
| :--- | :--- | :--- | :--- | :--- |
| `forbidden_origin` | `ORIGIN_REJECTED` | No | Skipped by `rkb_memory.post_llm_call` | Render Argopuro-only message; zero buttons |
| `non_canonical_sku` | `ORIGIN_REJECTED` | No | Skipped by `rkb_memory.post_llm_call` | Render Argopuro-only message; zero buttons |
| `malformed_json` / `non_dict_json` | `ORIGIN_REJECTED` | No | Skipped by `rkb_memory.post_llm_call` | Render fail-closed message; never leak broken JSON |
| `invalid_rkb_ux` | `OK` (`rkb_ux: null`) | No | Persisted cleanly without broken CTA | Render clean `reply` text without inline buttons |
| `markdown_fence` | `OK` (unwrapped JSON) | No | Clean raw JSON persisted to `state.db` | Parse JSON normally without fence stripping needed |

## 5. Security Threat Model & Trust Boundaries

### 5.1 Least-Privilege Trust Boundaries

| Boundary Crossing | Principal | Allowed Capabilities | Explicitly Denied |
| :--- | :--- | :--- | :--- |
| `TZ_EDGE -> TZ_INTERNAL` | `services.bot` | `POST /v1/chat/completions` with `API_SERVER_KEY` & `X-Hermes-Session-Id` | Direct SQLite or plugin mutation |
| `TZ_INTERNAL -> SQLite` | `rkb_wiki` | `?mode=ro` FTS5 reads on 8-file vault | Write access, commercial/payment data in vault |
| `TZ_INTERNAL -> External` | Hermes (`web_search_exa`) | Untrusted `2s` fallback-only general coffee science | RKB prices, stock, or non-Argopuro origin queries |

### 5.2 STRIDE Threat & Control Matrix

| STRIDE Category | Threat Scenario | Control / Countermeasure | Verification Seam |
| :--- | :--- | :--- | :--- |
| **Spoofing** | Disallowed `pay:` callback injected by LLM in `rkb_ux` | `validate_rkb_ux` rejects `pay:` and `transform_llm_output` strips `rkb_ux = None` | `L1` `test_rkb_terroir.py` & `test_evals.py` (`ADV-015`) |
| **Tampering** | Markdown-fenced JSON bypasses `validate_rkb_ux` or pollutes `state.db` | Fence unwrapping runs before `json.loads` and `validate_rkb_ux`; returns clean raw JSON | `L1` `test_rkb_terroir.py` |
| **Repudiation** | Silent rewrites in `transform_llm_output` hide production failures | Structured `logger.warning` with `action`, `reason`, `session_hash` on every rewrite | `L1` `test_rkb_terroir.py` (`caplog`) |
| **Info Disclosure** | Raw `tg_user_id` or prompt text leaked in warning logs | Strictly hash `session_id` via `_rkb_telemetry.hash_session_id`; log short reason codes only | `L1` `test_rkb_terroir.py` & `test_telemetry.py` |
| **Denial of Service** | Redundant `rkb_memory_*` calls exhaust `max_turns: 3` | Negative steering in `rkb_memory` tool descriptions and `SOUL.md` | `L1` `test_rkb_memory.py` & `test_lockdown_config.py` |
| **Elevation of Privilege** | Commercial/payment terms or forbidden origins seeded into `hermes/knowledge/` | `test_rkb_wiki.py` asserts `0` hits for all 10 commercial terms and all forbidden origins | `L1` `test_rkb_wiki.py` |

## 6. Observability, Invariants & Traceability

- **Structured Logging & Redaction:**
  - `rkb_terroir.transform_llm_output` MUST log:
    `logger.warning("rkb_terroir transform_llm_output action=%s reason=%s session_hash=%s", action, reason, hash_session_id(session_id))`
  - Never log raw `chat_id`, `session_id`, user prompt, or assistant reply text.
- **Rollback Triggers:**
  - Revert if `test_evals.py` adversarial pass rate drops below `100%`, golden pass rate drops below `90%`, or `test_rkb_wiki.py` detects any commercial term or forbidden origin.

### 6.1 TDD Layer & Seam Verification Mapping (`L0`–`L4`)

| Layer | Scope & Isolation | Target Runtime / Port | Required Gate |
| :--- | :--- | :--- | :--- |
| `L0` | Lint (`ruff`), security scan, banned-API check | In-memory | `tdd/cli.ts verify --layer L0` |
| `L1` | Unit tests (`test_rkb_{shared,catalog,terroir,wiki,memory}.py`, `test_lockdown_config.py`, `test_evals.py`) | `uv run --no-sync --project hermes pytest` (`>= 85%` coverage) | `tdd/cli.ts verify --layer L1` |
| `L2` | Contract verification (Pydantic / Telegram callback `<= 64B` / JSON wire envelope) | `pytest` | `tdd/cli.ts verify --layer L2` |

### 6.2 Normative Invariants & Traceability Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer | Governing Ticket |
| :--- | :--- | :--- | :--- |
| **INV-01** | `CANONICAL_TIERS` MUST equal `frozenset({"0.1", "0.2", "1", "100g", "200g", "1kg"})` and reject `std`, `0.5`, `500g`. | `L1` `test_rkb_shared.py`, `test_rkb_catalog.py` | `TKT-001` |
| **INV-02** | `transform_llm_output` MUST unwrap optional Markdown fences, strip only `rkb_ux=None` on UX-only errors, hard-block terroir/SKU/malformed JSON to `ORIGIN_REJECTED`, and emit PII-free `logger.warning` with `session_hash`. | `L1` `test_rkb_terroir.py`, `test_evals.py` | `TKT-001`, `TKT-002` |
| **INV-03** | `rkb_search_wiki`, `rkb_lookup_catalog`, `rkb_memory_recall`, and `rkb_memory_append` MUST carry sharpened/negative steering descriptions, and `rkb_wiki._SYNONYM_MAP` MUST include bilingual EN↔ID mappings (`< 20` entries). | `L1` `test_rkb_wiki.py`, `test_rkb_catalog.py`, `test_rkb_memory.py` | `TKT-001` |
| **INV-04** | `hermes/.hermes/SOUL.md` MUST be plain English with customer-language mirroring, U-shaped attention, zero fences, zero forbidden origins, zero ghost `skills` reference, and `SKILL.md` files MUST conform to `https://agentskills.io/specification`. | `L1` `test_lockdown_config.py` | `TKT-002` |
| **INV-05** | `hermes/knowledge/` MUST contain 8 bilingual vault files covering all 9 SKUs (H2 headings), `Lini S795`/`Kartika`, and troubleshooting (preserving SCA strings), with `0` banned commercial terms and `0` forbidden origins. | `L1` `test_rkb_wiki.py`, `test_evals.py` | `TKT-002` |

```bash
# Phase 1 & Phase 2 Gate Commands
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_shared.py hermes/tests/test_rkb_catalog.py hermes/tests/test_rkb_terroir.py hermes/tests/test_rkb_wiki.py hermes/tests/test_rkb_memory.py
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_evals.py
```
