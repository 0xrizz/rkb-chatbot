---
id: TECH-065
title: "Hermes Raw JSON SOUL Wire Format & Compaction Tuning"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-09"
decision_makers: ["architect"]
governing_tickets: ["ISS-002", "TKT-002", "TKT-003"]
supersedes: []
---

# TECH-065: Hermes Raw JSON SOUL Wire Format & Compaction Tuning

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield prompt and configuration hardening for `hermes-nousresearch` (`NousResearch/hermes-agent:v0.23.6`), governed by `ISS-002` and extending `TECH-004` / `TECH-062`.
  - Forensic analysis of live production sessions (`chat_id=6108970482` and `chat_id=7227123826`, deploy `371950d`) identified two `hermes/` root causes:
    1. **Markdown-fenced JSON (`"Respond bot kotor"`):** `hermes/SOUL.md#L31-L47` wraps the `WF-02` Wire Format example in ```` ```json ... ``` ```` Markdown code fences. Because `nousresearch/hermes-agent` `/v1/chat/completions` does not forward `response_format`, `coding-china-auto` mimicked the fenced example and emitted unclosed ```` ```json\n{...} ```` payloads across all 3 turns of `rkb:tg:7227123826:v1`.
    2. **Synchronous Compaction & Idle Compaction Stalls (`45s` timeout):** `hermes/config.yaml` (`threshold_tokens: 32000`, `idle_compact_after_seconds: 1800`) triggered `28.3s–39.0s` synchronous compaction inline during `6108970482:v6` (breaching `bot/`'s `45,000 ms` timeout) and fired `12.7s–13.3s` idle compaction calls on retired sessions (`v3`, `v5`) that `bot/` already rotates via 24h `rkb:epoch:{chatId}`.
  - **One-Way Door Impact:** `hermes/**` is in `ONE_WAY_DOOR_GLOBS`; Stage 4 execution requires `approved_one_way_doors: ["hermes/**"]` on the active `ExecutionLease`.
- **Explicit Non-Goals (with Rationale):**
  - **Changing `ROUTER_MODEL` away from `coding-china-auto`:** *Rationale:* `coding-china-auto` is the sole production router model on `https://router.classai.id/v1`.
  - **Modifying `bot/` files (`bot/src/clients.ts`, `bot/src/config.ts`, `bot/src/bot.ts`):** *Rationale:* Defensive fence stripping, `HERMES_TIMEOUT_MS=60000`, and `hermes_wire_fallback` logging belong to the disjoint `bot-telegram` SDD slice.
  - **Disabling `compression.enabled` (`false`):** *Rationale:* Keeping `compression.enabled: true` with `threshold_tokens: 128000` preserves a safety net if an extreme session exceeds 128k tokens within 24 hours.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram User"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge & Bot Gateway"]
        BOT["services.bot (:3000) — 24h rkb:epoch:{chatId}"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes (:8642) + SOUL.md Raw JSON Prompt"]
        COMP["Compaction: idle=0, threshold=128000"]
        ROUTER["ClassAI Router (coding-china-auto)"]
    end

    TG --> BOT -->|"POST /v1/chat/completions"| HERMES
    HERMES --> COMP
    HERMES -->|"Raw JSON { ... } Wire"| ROUTER
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Eliminate ```` ```json ```` Markdown fence priming at the source (`hermes/SOUL.md`) while keeping `SOUL.md <= 80` lines and preserving all `test_lockdown_config.py` invariants.
  2. Eliminate redundant idle compaction (`idle_compact_after_seconds`) and premature `32k`-token inline compaction stalls without removing the extreme-session safety net.
  3. Keep `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `hermes/tests/test_lockdown_config.py` (`SC-007`), and `spec.draft.md` in strict parity.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep fenced example in `SOUL.md`, `idle_compact_after_seconds: 1800`, `threshold_tokens: 32000` | Zero diff | Continues emitting ```` ```json ```` fences and 28–39s inline compaction stalls | **Rejected** — fails reliability & latency drivers |
| **Option 1: Raw JSON `SOUL.md` + Option A Compaction Tuning** | Remove ```` ```json ```` fence from `SOUL.md`, instruct `{...}` raw JSON only; set `idle_compact_after_seconds: 0`, `threshold_tokens: 128000`, `enabled: true`, `proactive_prune_tokens: 6000` | Eliminates fence priming and wasted idle/32k compactions; preserves 128k safety net | Extreme sessions >128k tokens still compact inline | **Accepted** — minimal blast radius, zero upstream patches |
| **Option 2: Disable `compression.enabled: false`** | Turn off all context compression and rely solely on 24h `rkb:epoch:{chatId}` | Zero compaction ever | Extreme <24h sessions >100k tokens hit provider context limit | **Rejected** — removes extreme-session safety net |

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `hermes/SOUL.md`, `hermes/config.yaml`, `hermes/.hermes/config.yaml`, and `hermes/tests/test_lockdown_config.py` in lockstep, then rebuild/restart `rkb-hermes-prod`.
- **Rollback Path:** `git revert` the `hermes/` commit and redeploy `rkb-hermes-prod`.

## 3. Interface, State & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / File | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Parity |
| :--- | :--- | :--- | :--- | :--- |
| `hermes/SOUL.md` | Prompt Contract | Mounted at `/opt/rkb-hermes/SOUL.md` | `<= 80` lines | Raw JSON `{...}` only, zero fences |
| `hermes/config.yaml` | Runtime Config | YAML (`nousresearch/hermes-agent:v0.23.6`) | `run_budget_seconds: 38` | Identical to `hermes/.hermes/config.yaml` |
| `POST /v1/chat/completions` | Internal Wire | HTTP + Bearer `API_SERVER_KEY` (`rkb_internal`) | `request_timeout_seconds: 20` | `X-Hermes-Session-Id: rkb:tg:<id>:v<epoch>` |

- **Contract Stability:** `proactive_prune_min_result_chars: 2000` is documented as an optional tuning parameter in `hermes-agent:v0.23.6` (default `8000`); if omitted, `proactive_prune_tokens: 6000` remains active with the default `8000`-char floor so prompt-cache invalidation stays minimal.

### 3.2 Persistence, Cache & Compaction Contracts

- **Compaction Policy (`hermes/config.yaml` & `hermes/.hermes/config.yaml`):**
  - `compression.enabled: true`
  - `compression.threshold_tokens: 128000` (raised from `32000`)
  - `compression.idle_compact_after_seconds: 0` (disabled; `bot/` rotates sessions on 24h idle via `rkb:epoch:{chatId}`)
  - `compression.micro_compact: false`
  - `compression.proactive_prune_tokens: 6000` (`proactive_prune_min_result_chars` optional)

### 3.3 Composite State Machine & Transition Table

```mermaid
stateDiagram-v2
    [*] --> ActiveTurn: POST /v1/chat/completions
    ActiveTurn --> RawJsonReply: tokens < 128000 (No Compaction)
    ActiveTurn --> SafetyCompaction: tokens >= 128000
    SafetyCompaction --> RawJsonReply: Summary Committed
    RawJsonReply --> [*]: Output starts with '{' and ends with '}'
```

| Current State | Event / Trigger | Guard Condition | Next State | Side Effect / Audit |
| :--- | :--- | :--- | :--- | :--- |
| `[*] -> ActiveTurn` | `TURN_RECEIVED` | Bearer auth valid | `ActiveTurn` | Load `rkb:tg:<id>:v<epoch>` |
| `ActiveTurn -> RawJsonReply` | `NORMAL_GENERATION` | `tokens < 128000` and `idle_compact_after_seconds == 0` | `RawJsonReply` | Zero compaction LLM calls |
| `ActiveTurn -> SafetyCompaction` | `EXTREME_CONTEXT` | `tokens >= 128000` and `compression.enabled == true` | `SafetyCompaction` | Compact before generation |
| `RawJsonReply -> [*]` | `WIRE_EMITTED` | Starts with `{`, ends with `}`, zero ```` ``` ```` | `[*]` | Emit OTel JSON log |

### 3.4 JSON Schema (Draft 2020-12) & TypeScript Contract

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://rkb.internal/schemas/tech-065-hermes-wire.json",
  "title": "HermesRawWireEnvelope",
  "type": "object",
  "properties": {
    "reply": { "type": "string", "minLength": 1 },
    "domain_status": { "type": "string", "enum": ["OK", "ORIGIN_REJECTED", "VALIDATION_FAILED"] },
    "rkb_ux": { "type": ["object", "null"] },
    "order_draft": { "type": ["object", "null"] },
    "handoff_admin": { "type": ["object", "null"] }
  },
  "required": ["reply", "domain_status", "rkb_ux", "order_draft"],
  "unevaluatedProperties": false
}
```

```typescript
export interface HermesRawWireEnvelope {
  readonly reply: string;
  readonly domain_status: "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED";
  readonly rkb_ux: Record<string, unknown> | null;
  readonly order_draft: Record<string, unknown> | null;
  readonly handoff_admin?: Record<string, unknown> | null;
}
```

## 4. Failure Modes, Error Matrix & Resilience

### 4.1 FMEA & Circuit-Breaker Fallback Matrix

| Component / Seam | Failure Mode | Effect | Detection | Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| `hermes/SOUL.md` | LLM still emits ```` ```json ```` despite raw prompt | `JSON.parse` fails in `bot/` | `hermes_wire_fallback` warn log | Paired `bot/` `parseHermesWireEnvelope` fence-stripping (separate slice) |
| `hermes/config.yaml` | `config.yaml` and `.hermes/config.yaml` drift | Prod container uses stale `32000` / `1800` | `test_lockdown_config.py` parity test | CI/L1 `pytest` fails on any mismatch |
| `compression` | Session exceeds `128000` tokens in <24h | Safety compaction runs | OTel turn latency metric | `compression.enabled: true` compacts safely instead of context overflow |

### 4.2 Retryability & Idempotency Rules

- Configuration and `SOUL.md` updates are declarative and idempotent across container restarts.

## 5. Security, Threat Model & Invariants

### 5.1 STRIDE Threat Matrix Across Trust Zones

| Threat | Zone | Vector | Mitigation |
| :--- | :--- | :--- | :--- |
| **Spoofing** | `TZ_INTERNAL` | Unauthenticated `/v1/chat/completions` | Bearer `API_SERVER_KEY` fail-closed (`401`/`403`) |
| **Tampering** | `TZ_INTERNAL` | Prompt injection overriding `SOUL.md` | `rkb_terroir` pre/post hooks + `HERMES_WRITE_SAFE_ROOT` |
| **Repudiation** | `TZ_INTERNAL` | Unlogged wire-format or budget failures | Redacted OTel JSON `stdout` with `rkb.session_hash` |
| **Information Disclosure** | `TZ_PUBLIC` | Raw JSON / internal fields leaked to Telegram | Raw JSON `SOUL.md` instruction + `bot/` fence stripper |
| **Denial of Service** | `TZ_INTERNAL` | Idle compaction / 32k compaction storms | `idle_compact_after_seconds: 0`, `threshold_tokens: 128000` |
| **Elevation of Privilege** | `TZ_INTERNAL` | Toolset or Tier 2 settlement access | 12 `disabled_toolsets` + zero Tier 2 authority in `SOUL.md` |

### 5.2 Normative Invariants & Verification Mapping

| Invariant ID | RFC 2119 Requirement | Verification Seam | Layer |
| :--- | :--- | :--- | :--- |
| `INV-065-01` | `hermes/SOUL.md` SHALL NOT contain ```` ```json ```` or ```` ``` ```` fences in the Wire Format example, SHALL instruct raw JSON `{...}` output, and SHALL stay `<= 80` lines. | `hermes/tests/test_lockdown_config.py` | `L1` |
| `INV-065-02` | `hermes/config.yaml` and `hermes/.hermes/config.yaml` SHALL be byte-identical and set `compression.idle_compact_after_seconds: 0`, `compression.threshold_tokens: 128000`, `compression.enabled: true`, and `compression.proactive_prune_tokens: 6000`. | `hermes/tests/test_lockdown_config.py` | `L1` |
