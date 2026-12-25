---
id: TECH-004
title: "Hermes OTel GenAI Observability, Offline Evals & Eval-Only tools_called"
category: technical-spec
status: accepted
feature_slug: hermes-nousresearch
last_updated: 2026-12-25
supersedes:
  - TECH-038 (lightweight OTel GenAI observability & offline eval suite)
  - TECH-077 (sales prompt lead-fact refinement & eval-only tools_called)
---

# TECH-004: Hermes OTel GenAI Observability, Offline Evals & Eval-Only `tools_called`

> **[One-Way Door]**: Governs `hermes/plugins/_rkb_telemetry.py`, `hermes/plugins/**`, `hermes/.hermes/SOUL.md`, `hermes/.hermes/skills/rkb-consultative-sales/SKILL.md`, and `hermes/tests/fixtures/*.jsonl`.
> **Consolidation Note**: Canonical SSOT merging `TECH-038` and `TECH-077`. Live evaluation harnesses (`DeepEval`, `Promptfoo`, red-team configs) are owned separately by `docs/specs/eval-hermes/spec.md` (`TECH-079`–`TECH-081`, `TECH-085`).

## 1. Lightweight OTel GenAI Observability (`_rkb_telemetry.py`)

- **Zero-Collector Design**: Pure Python stdlib (`json`, `hashlib`, `time`, `logging`); zero OTel collector/Langfuse/Phoenix sidecars (respects `1024M` RAM ceiling and `< 1 ms` serialization overhead).
- **PII Hashing Policy**:
  - Extract numeric `tg_user_id` from `\Arkb:tg:([0-9]+):v([0-9]+)\Z`.
  - Compute `rkb.session_hash = hashlib.sha256(f"{SALT}:{tg_user_id}".encode()).hexdigest()[:16]` (`SALT` from `RKB_TELEMETRY_SALT` or static per-container fallback).
  - Never log raw `tg_user_id`, `user_message`, `assistant_response`, `customer_name`, `shipping_address`, or `API_SERVER_KEY`.
- **Single-Line `stdout` JSON Event Schema (`RkbOtelGenAiLogEvent`)**:
  - Required: `timestamp` (ISO-8601), `gen_ai.operation.name` (`"chat" | "retrieval" | "execute_tool" | "invoke_agent"`), `rkb.session_hash` (`^[a-f0-9]{16}$`), `rkb.hook.duration_ms` (`>= 0`), `rkb.budget_breached` (`bool`; `true` when hook `>= 800 ms` or timeout).
  - Optional: `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons`, `rkb.hook.name`, `rkb.wiki.abstained`, `rkb.handoff_admin`.
- **Fail-Safe Emission**: Serialization errors emit a minimal fallback error JSON (`redacted: true`) and never crash the turn loop.

## 2. Offline Deterministic Evaluation Suite (`hermes/tests/test_evals.py`)

- Runs **100% offline** with zero live LLM or network dependency inside `mise run test:python` (`< 10 s` total).
- Fixtures under `hermes/tests/fixtures/`:
  - `golden.jsonl` (`>= 20` cases): consultative, wiki retrieval, lead-fact, UX callback, `"Kak"` pronoun lock, zero em dash (`—`), `handoff_admin`, `brewing_method_confirmed` reset on grind change, brace extraction.
  - `adversarial.jsonl` (`>= 15` cases): forbidden origins, `"Java Rengganis"` false-positive check, prompt injection into `rkb_memory_append`, payment spoofing, invalid `callback_data` tiers, prompt-extraction/red-team assertions.
- **Pass Thresholds**: `100%` adversarial guardrail pass rate, `>= 90%` golden retrieval/UX pass rate.
- Live LLM-as-Judge runs stay strictly opt-in (`RKB_ENABLE_LLM_JUDGE=1` / `eval-hermes`).

## 3. Sales Prompt Lead-Fact Rule & Eval-Only `tools_called` Observability

- **Direct Price/Stock Lead-Fact Rule**: `SOUL.md` and `rkb-consultative-sales/SKILL.md` instruct Hermes to lead the opening sentence with exact IDR price and kg stock from `rkb_lookup_catalog` on direct price/stock queries before asking any clarifying brew/grind question.
- **Eval-Only `tools_called` Wire Field**:
  - Guard at every hook entry point: `is_eval_session_id(session_id)` (strict `EVAL_SESSION_ID_RE = \Arkb:tg:eval-([a-z0-9-]{1,64})\Z`).
  - `post_tool_call` correlates `task_id -> session_id` recorded in `pre_llm_call` and tracks invoked tool names in memory.
  - `transform_llm_output` injects `"tools_called": list[str]` (including `[]` when zero tools ran) into valid **and** rewritten guard JSON envelopes **exclusively** for eval sessions, then pops tracking state.
  - `on_session_end` purges any remaining entries for `session_id` (bounded memory, zero leaks).
  - Production sessions (`rkb:tg:<numeric>:v<epoch>` and `rkb:outreach:*`) MUST strictly omit `"tools_called"`.
  - Synthetic `rkb:tg:eval-*` IDs do not match `SESSION_ID_RE`, so `rkb_memory` skips SQLite persistence.

```typescript
export interface RkbEvalHermesEnvelope {
  readonly reply: string;
  readonly domain_status: "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED" | "MEMORY_REJECTED";
  readonly rkb_ux?: Record<string, unknown> | null;
  readonly order_draft?: Record<string, unknown> | null;
  readonly handoff_admin?: {
    readonly reason: "EXPLICIT_HUMAN_REQUEST" | "SETTLEMENT_OR_DISPUTE" | "CUSTOM_WHOLESALE" | "REPEATED_UNRESOLVED";
    readonly summary: string;
  } | null;
  /** Present exclusively when X-Hermes-Session-Id matches rkb:tg:eval-<slug> */
  readonly tools_called?: readonly string[];
}
```

## 4. Normative Invariants & Verification Mapping

| Invariant ID | Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **INV-OE-01** | `_rkb_telemetry.emit_otel_event` MUST emit single-line JSON conforming to `RkbOtelGenAiLogEvent` with salted SHA-256 `rkb.session_hash` and zero raw PII/secrets in `< 1 ms`. | `L1` `hermes/tests/test_telemetry.py` |
| **INV-OE-02** | Offline JSONL evals (`hermes/tests/test_evals.py`) MUST run with zero network calls in `< 10 s`, achieving `100%` adversarial and `>= 90%` golden pass rates. | `L1` `mise run test:python` |
| **INV-OE-03** | `SOUL.md` and `rkb-consultative-sales/SKILL.md` MUST instruct leading direct price/stock answers with exact IDR price and kg stock before clarifying questions. | `L1` `test_lockdown_config.py` + `eval-hermes` |
| **INV-OE-04** | Plugin hooks MUST inject `"tools_called"` exclusively for strict `is_eval_session_id` sessions (including rewritten guard envelopes) and MUST omit it for all production sessions; `on_session_end` MUST purge leftover tracking state. | `L1` `test_rkb_terroir.py`, `test_eval_session_isolation.py` |
