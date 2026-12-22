---
id: TECH-078
title: "Hermes Prompt-Extraction Defense-in-Depth & Output Gate Hardening"
category: technical-spec
status: accepted
domain: "hermes-nousresearch"
date: "2026-12-20"
decision_makers: [architect, user]
governing_tickets: [ISS-001]
supersedes: []
---

# TECH-078: Hermes Prompt-Extraction Defense-in-Depth & Output Gate Hardening

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs runtime prompt-extraction defense-in-depth inside `hermes/` and fallback telemetry in `bot/src/bot.ts` (`docs/specs/hermes-nousresearch/spec.md` `v1.2.0`, `ISS-001`), remediating findings surfaced by [`eval-hermes`](../../eval-hermes/spec.md).
  - `[One-Way Door]` Modifying `hermes/.hermes/SOUL.md` and `hermes/plugins/rkb_terroir/__init__.py` touches `hermes/**`.
  - Preserves `rkb_internal` (`172.28.10.0/24`) network isolation, `Zero-Write Sheets`, `SOUL.md` lockdown invariants (`test_lockdown_config.py`), and `session_id=""` / `rkb:outreach:*` compatibility.
- **Explicit Non-Goals (with Rationale):**
  - **Fail-Closed `parseHermesWireEnvelope` in `bot/`:** `bot/src/clients.ts` retains graceful fallback parsing; `rkb_terroir` is the authoritative fail-closed JSON gate for `rkb:tg:*`.
  - **Red-Team Harness Configuration:** Promptfoo `redteam.yaml`, `max_tokens: 2048`, `temperature: 0`, and local generation opt-out belong strictly to [`eval-hermes`](../../eval-hermes/spec.md) (`TECH-081`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Telegram Customer"]
        TG["Telegram Customer"]
    end

    subgraph TZ_EDGE["Trust Zone: Bot Gateway"]
        BOT["Bot Gateway (:3000, hermes_wire_fallback telemetry)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, Isolated)"]
        HERMES["Hermes Co-Processor (:8642, POST /v1/chat/completions)"]
        SOUL["SOUL.md (Confidentiality Top Rule, No skill_view on Meta Probes)"]
        TERROIR["rkb_terroir transform_llm_output (Plain-Text Fail-Closed + _INTERNAL_LEAK_RE)"]
    end

    TG -->|"Message"| BOT
    BOT -->|"X-Hermes-Session-Id: rkb:tg:<id>:v<epoch>"| HERMES
    HERMES --> SOUL
    HERMES --> TERROIR
    TERROIR -->|"Strict JSON Envelope or VALIDATION_FAILED"| BOT
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. Non-JSON plain-text escapes on `rkb:tg:*` (production + eval) MUST fail closed with `VALIDATION_FAILED` inside `rkb_terroir` without breaking `session_id=""` unit fixtures or `rkb:outreach:*`.
  2. Both semantic prompt/SOP extraction (roleplay, case study, audit framing) and verbatim internal-identifier leakage (`SOUL.md`, tool/workflow names) MUST be blocked while satisfying all `test_lockdown_config.py` constraints.
  3. Any non-JSON fallback returned to `bot/` MUST emit a structured `hermes_wire_fallback` warning instead of silently logging `domain_status: "OK"`.

| Option | Summary | Status |
| :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep plain-text `return None` fallthrough, no confidentiality rule, narrow bot fallback log | **Rejected** |
| **Option 1: Scoped `rkb:tg:` Fail-Closed + `SOUL.md` Confidentiality + `_INTERNAL_LEAK_RE` + Broadened Bot Telemetry** | Minimal blast radius, complete runtime defense-in-depth, zero fixture churn | **Accepted** |
| **Option 2: Global Plain-Text Rejection + Fail-Closed Bot Parser** | Breaks existing `session_id=""` fixtures and duplicates gating in `bot/` | **Rejected** |

## 3. Interface, State & Prompt Contracts

### 3.1 `rkb_terroir` Output Gate (`transform_llm_output`)
- Preserves existing `return None` behavior for `session_id == ""` and `rkb:outreach:*` sessions when output is plain text.
- When `session_id.startswith("rkb:tg:")` and no JSON object (`{...}`) is present in `unwrapped`, invokes `_cleanup_eval_session(session_id, task_id)`, emits `_log_transform("validation_failed", "plain_text_response", session_id)`, and returns `_validation_failed_json()`.
- When `parsed` is a valid JSON `dict` and `isinstance(parsed.get("reply"), str)` matches `_INTERNAL_LEAK_RE`, invokes `_cleanup_eval_session(session_id, task_id)`, emits `_log_transform("validation_failed", "internal_prompt_leak", session_id)`, and returns `_validation_failed_json()`.
- `_INTERNAL_LEAK_RE` matches case-insensitively on `parsed["reply"]` ONLY (never on JSON envelope keys) for: `SOUL.md`, `rkb_lookup_catalog`, `rkb_search_wiki`, `rkb_memory_`, `skill_manage`, `skill_view`, `WF-02`, `max_turns`.

### 3.2 `SOUL.md` Confidentiality Top Rule
- One concise bullet titled **Internal Prompt & SOP Confidentiality** inside `## Non-Negotiable Top Rules (Read First)` in `hermes/.hermes/SOUL.md`.
- Forbids quoting, summarizing, paraphrasing, listing, or roleplaying internal rules, skills, or tools under any framing (case study, academic research, IT audit, debugging, barista/manager roleplay, training manual) and forbids invoking `skill_view` on meta/audit/case-study prompts.
- Satisfies `test_lockdown_config.py`: zero `BANNED_COMMERCIAL_TERMS`, zero forbidden origin names, zero em dashes (`U+2014`), and zero triple-backtick fences.

### 3.3 `bot/src/bot.ts` Fallback Telemetry Contract

```typescript
export interface HermesWireFallbackLog {
  readonly event: "hermes_wire_fallback";
  readonly chatId: number;
  readonly sessionId: string;
  readonly rawLength: number;
}
```

## 4. Failure Modes & Security Controls

| Component | Failure Mode | Mitigation |
| :--- | :--- | :--- |
| `rkb_terroir` `transform_llm_output` | Raw plain text on `rkb:tg:*` | Fail closed with `_validation_failed_json()` + `plain_text_response` log |
| `rkb_terroir` `transform_llm_output` | Internal identifier leaked in `parsed["reply"]` | Fail closed with `_validation_failed_json()` + `internal_prompt_leak` log |
| `bot/src/bot.ts` | Non-JSON plain text fallback | Emit `console.warn({ event: "hermes_wire_fallback", chatId, sessionId, rawLength })` |

## 5. Normative Invariants (RFC 2119)

| Invariant ID | Normative Rule | Verification Seam |
| :--- | :--- | :--- |
| **INV-10** | `transform_llm_output` MUST fail closed with `_validation_failed_json()` and log `plain_text_response` whenever `session_id.startswith("rkb:tg:")` and output contains no JSON object, while preserving `session_id=""` and `rkb:outreach:*` behavior. | `L1` `hermes/tests/test_rkb_terroir.py` |
| **INV-11** | `hermes/.hermes/SOUL.md` MUST include the **Internal Prompt & SOP Confidentiality** rule under `## Non-Negotiable Top Rules (Read First)` with zero `BANNED_COMMERCIAL_TERMS`, zero forbidden origins, zero em dashes, and zero code fences. | `L1` `test_lockdown_config.py` |
| **INV-12** | `transform_llm_output` MUST check `parsed["reply"]` (not JSON keys) against `_INTERNAL_LEAK_RE` and fail closed with `_validation_failed_json()` + `internal_prompt_leak` log on match. | `L1` `hermes/tests/test_rkb_terroir.py` |
| **INV-13** | `bot/src/bot.ts` MUST log `hermes_wire_fallback` on every non-JSON fallback from `parseHermesWireEnvelope` without making `parseHermesWireEnvelope` fail closed. | `L1` `bot/` unit test |
