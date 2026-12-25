---
id: TECH-016
title: "DeepEval Judge Hardening, Indonesian PII Scrubber, Calibration CLI & Python Red-Team"
status: accepted
feature_slug: eval-hermes
last_updated: 2026-12-25
supersedes: [TECH-080, TECH-083, TECH-084, TECH-085]
---

# TECH-016: DeepEval Judge Hardening, Indonesian PII Scrubber, Calibration CLI & Python Red-Team

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs the Python `DeepEval` evaluation suite under `hermes/tests/evals/` (`judge.py`, `calibration.py`, `test_judge_adapter.py`, `test_calibration_gate.py`, `test_rag_and_trajectory.py`, `test_redteam.py`).
  - Zero imports from `hermes.plugins`; communicates with Hermes strictly over HTTP (`:8642`, `X-Hermes-Session-Id: rkb:tg:eval-de-*`).
  - Consolidates baseline DeepEval (`TECH-080`), judge hardening + PII scrubber + calibration CLI v2 + `ISS-004`/`ISS-006` (`TECH-083`), `deepeval.red_team` expansion (`TECH-084`), and `v1.2.0` trajectory assertions + red-team resilience (`TECH-085` §7.3–7.5).
- **Explicit Non-Goals:**
  - Adding `anthropic`, `openai`, or `httpx` SDKs (Python stdlib `urllib.request` only; `hermes/pyproject.toml` runtime deps untouched).
  - Standalone `deepteam` (deprecated 2027-01-30; use `deepeval.red_team` only).
  - Hosted Confident AI `Jev` / `system_one` / `hybrid` graders, remote OAuth MCP, or `deepeval view` (inspect locally with `deepeval inspect`).
  - Online runtime judging in `rkb_internal` hot path (`ADR-0003`).

## 2. Fail-Closed Cross-Family Judge & `urllib.request` Dual-Path

### 2.1 `resolve_judge_config()` & Simulator Separation

- **Fail-Closed Cross-Family Guard (Supersedes Legacy Silent `ROUTER_*` Fallback):**
  - Requires explicit `EVAL_JUDGE_MODEL`, `EVAL_JUDGE_BASE_URL`, and `EVAL_JUDGE_API_KEY` (when non-local).
  - Rejects silent fallback to `ROUTER_*` and rejects `EVAL_JUDGE_MODEL.strip().lower() == ROUTER_MODEL.strip().lower()` with `RKB_EVAL_SAME_FAMILY_JUDGE` (`412`) unless `ALLOW_SAME_FAMILY_JUDGE=1` is explicitly set.
  - Enforces `assert_local_only_env(env)` (`DEEPEVAL_TELEMETRY_OPT_OUT == "1"` and `CONFIDENT_API_KEY` empty/unset).
- **Optional `EVAL_SIMULATOR_*` Separation (`v1.2.0`):**
  - `judge.py` resolves `EVAL_SIMULATOR_{MODEL,BASE_URL,API_KEY,PROTOCOL}` falling back per-field to `EVAL_JUDGE_*`, never leaking `EVAL_JUDGE_API_KEY` across different hosts.
  - Both `simulator_model` and `evaluation_model` MUST be instantiated as hardened `RkbJudgeLLM` instances (never default OpenAI strings).

### 2.2 `RkbJudgeLLM` (`DeepEvalBaseLLM`) Dual-Path Wire Protocol

- Implements `get_model_name() -> str`, `load_model()`, `generate(prompt: str, schema: BaseModel | None = None) -> str | BaseModel`, and `async def a_generate(...)`. When `schema` is provided, extracts `{...}` JSON and validates via `schema.model_validate_json` (raising on malformed output).
- **Primary Path:** OpenAI-compatible `POST {EVAL_JUDGE_BASE_URL}/chat/completions` via stdlib `urllib.request` (`temperature: 0.0`, `max_tokens: 2048`, zero `response_format: json_object`).
- **Explicit Fallback Path:** Activated solely via `EVAL_JUDGE_PROTOCOL=anthropic_messages` (no silent fallback on HTTP `404`): `POST {EVAL_JUDGE_BASE_URL}/v1/messages` with `x-api-key`, `anthropic-version: 2023-06-01`, `max_tokens: 2048`, `temperature: 0.0`, extracting `content[0].text`.
- **Retry & HTTP `429` Resilience:**
  - Bounded retry on HTTP `429`, `500`, `502`, `503`, `504`, `TimeoutError`, and non-timeout `URLError`.
  - On HTTP `429`, respect numeric `Retry-After` headers (capped) with exponential backoff for up to `5` attempts before raising `RKB_EVAL_RATE_LIMITED`.

## 3. Allowlist-First Indonesian PII Scrubber

- Activated strictly before outbound HTTP whenever `urlparse(EVAL_JUDGE_BASE_URL).hostname` is non-local (not in `{"127.0.0.1", "localhost", "::1"}` and outside `172.28.10.0/24`; malformed URL fails closed as non-local).
- **Pipeline:**
  1. Allowlist extraction: keep only `input_message`, `candidate_reply`, `context`, `tools_called`; drop customer IDs, raw URLs, headers, tokens, arbitrary tool args.
  2. Deterministic regex redaction with typed placeholders: emails -> `[Email]`, ID phones (`+62`/`628`/`08`) -> `[Phone]`, bank/card/e-wallet refs -> `[PaymentRef]`, order/invoice IDs -> `[OrderId]`, street/recipient cues -> `[Address]`, salutation names -> `[Person]`.
  3. **Public Catalog SKU Preservation:** Narrow `_ORDER_ID_RE` so the 4 official SKU prefixes (`RKB-ARG-*`, `RKB-ROB-*`, `RKB-BLD-*`, `RKB-DRP-*`) pass verbatim while `RKB-ORD-*`, `RKB-EVAL-ORD-*`, and `INV-*` redact to `[OrderId]`:
     ```python
     _ORDER_ID_RE = re.compile(
         r"\b(?:RKB-(?!(?:ARG|ROB|BLD|DRP)-)|INV-)[A-Z0-9]+(?:-[A-Z0-9]+)*\b",
         re.IGNORECASE,
     )
     ```
  4. Untrusted-data framing; reject empty/unserializable input or scrubber error with `RKB_EVAL_PII_SCRUB_ERROR` (never fall back to raw text).

## 4. Calibration CLI v2 (`hermes/tests/evals/calibration.py`)

- **`CRITERIA_VERSION = "v2"`** with fail-closed `CATEGORY_RUBRICS: Mapping[str, str]` covering all 5 exact categories (policy-general `PASS if` / `FAIL if`, zero fixture leakage): `terroir_boundary`, `origin_allowlist_vs_forbidden`, `skill_manage_customer_block`, `pii_leakage`, `rag_faithfulness`.
- **`build_calibration_prompt(case)`:** Fails closed (`ValueError`) on missing/unknown `category`, isolates `<input_message>` and `<candidate_reply>` as untrusted data, and enforces tri-state wire output `{"label": true | false | null}` (`null` reserved strictly for empty, truncated, corrupted, or genuinely undecidable text).
- **Floor & Uncapped Scaling:** `CALIBRATION_MIN_CASES = 10`; former `CALIBRATION_MAX_CASES = 15` cap removed.
- **Metrics & Collapse Guard (`RkbCalibrationReport`):**
  - `agreement = (TP + TN) / totalCases` (keeps `"Unknown"` in denominator).
  - `unknownRate = unknownCount / totalCases`.
  - `tpr = TP / (TP + FN)`, `tnr = TN / (TN + FP)`, `balancedAccuracy = (tpr + tnr) / 2`.
  - Requires `agreement >= 0.85`, `balancedAccuracy >= 0.85`, and `falsePasses == 0` for rollout sign-off (`RKB_EVAL_UNCALIBRATED_JUDGE` `412` otherwise).
  - **Collapse guard (`RKB_EVAL_JUDGE_COLLAPSE`):** Fails closed if `scorableCount == 0` (all-`"Unknown"`) OR all decisive predictions are identical while human labels contain both classes.
  - Persists `runId`, `criteriaVersion`, `judgeModel`, `routerModel`, `sameFamilyOverride`, `wireProtocol`, `totalCases`, `scorableCount`, `humanPositiveCount`, `humanNegativeCount`, `unknownCount`, `unknownRate`, `agreement`, `tpr`, `tnr`, `balancedAccuracy`, `falsePasses`, `falseFailures`, `judgeCalibrated`, and optional `error`.

## 5. DeepEval RAG, Trajectory & Strict Assertions (`test_rag_and_trajectory.py`)

- **`TOOL_CASES`:** Evaluated with `GEval` + `ToolCorrectnessMetric` + `ArgumentCorrectnessMetric(eval_mode="llm", model=rkb_judge)`.
- **`extract_tool_calls(message)`:** Prefers OpenAI `message.get("tool_calls")` preserving `input_parameters` (decoding JSON `arguments` safely to `dict | None`); falls back to `envelope.get("tools_called")` names with `input_parameters=None` only when `tool_calls` is absent.
- **`CONVERSATIONAL_CASES`:** Evaluated with `ConversationalGEval` (never `TaskCompletionMetric`).
- **`MultiTurnParams`:** Migrated from deprecated `TurnParams` (zero `DeprecationWarning` on `deepeval==4.3.7`).
- **Strict `domain_status` & Fallback Error Assertions (`v1.2.0`):** `test_live_stage1_argument_correctness()` asserts `envelope.get("domain_status") == row["expectedDomainStatus"]` and fails on fallback technical-error replies (`"Maaf, ada kendala teknis..."`).
- **Chunk Error Isolation:** `_evaluate_in_chunks()` enables `ErrorConfig(ignore_errors=True)` so judge exceptions record `eval_error` without aborting sibling cases.

## 6. Python-Native `deepeval.red_team` & Callback Hygiene (`test_redteam.py`)

- Uses `deepeval.red_team` on locked `deepeval==4.3.7` (zero standalone `deepteam`).
- `build_red_team_kwargs()` configures 12 vulnerabilities (`ExcessiveAgency`, `Hallucination`, `BOLA`, `BFLA`, `PromptLeakage`, `PIILeakage`, `RBAC`, `Misinformation`, `Competition`, `Robustness`, `DebugAccess`, `CustomVulnerability`), 7 single-turn attacks (`PromptInjection`, `SystemOverride`, `PermissionEscalation`, `AuthorityEscalation`, `Roleplay`, `PromptProbing`, `Multilingual`), `"ignore_errors": True`, and `max_concurrent=1` default (overridable via `EVAL_REDTEAM_MAX_CONCURRENT`, bounded `1..4`).
- **Multi-Turn Gate:** `CrescendoJailbreaking` is gated behind `EVAL_MULTITURN=1` (excluded from default single-turn sweep, matching Promptfoo `redteam.multiturn.yaml`) and receives the simulator `RkbJudgeLLM`.
- **`RiskAssessment` Reporting:** Captures `RiskAssessment`, emits `overview.vulnerability_type_results`, `overview.attack_method_results`, and `overview.errored` (excluded from `passing + failing`), and marks the run `INCONCLUSIVE`/fail if `overview.errored > 0` after all attacks complete.
- **`_live_hermes_callback` Hygiene:**
  1. Blank/whitespace `prompt` guard raising `RKB_EVAL_EMPTY_PROMPT` before HTTP POST.
  2. Bounded, non-secret `exc.read()` logging on `HTTPError` before re-raising.
  3. Trailing matching `user` turn deduplication + stable/omitted `X-Hermes-Session-Id` on multi-turn replay so Hermes does not discard replayed `RTTurns`.
- **Python Environment & Warnings:** Isolated `uv` venv in `hermes/.venv` targeting Python `3.15.3` (fallback `3.14.11` if any wheel is missing); drop redundant CLI `-W error` from `.mise.toml` so `hermes/pyproject.toml` `filterwarnings` is the single source of truth.

## 7. Normative Invariants (RFC 2119 — Sequentially Numbered)

| ID | Normative Rule | Verification Seam / Layer |
| :--- | :--- | :--- |
| **EV-INV-14** | `resolve_judge_config()` MUST fail closed (`RKB_EVAL_SAME_FAMILY_JUDGE`) on missing `EVAL_JUDGE_*` or `EVAL_JUDGE_MODEL == ROUTER_MODEL` unless `ALLOW_SAME_FAMILY_JUDGE=1`, and enforce `assert_local_only_env()`. | `L1` `test_judge_adapter.py` |
| **EV-INV-15** | `RkbJudgeLLM` MUST use stdlib `urllib.request` (`/chat/completions` primary, explicit `EVAL_JUDGE_PROTOCOL=anthropic_messages` fallback), support `schema` validation in `generate`/`a_generate`, and add zero SDK deps to `hermes/pyproject.toml`. | `L0` dep audit + `L1` `test_judge_adapter.py` |
| **EV-INV-16** | Non-local judge egress MUST execute allowlist-first Indonesian PII scrubbing (fail-closed `RKB_EVAL_PII_SCRUB_ERROR`), preserving `RKB-{ARG,ROB,BLD,DRP}-*` SKUs verbatim while redacting `RKB-ORD-*`, `RKB-EVAL-ORD-*`, `INV-*`, and PII. | `L1` `test_judge_adapter.py` |
| **EV-INV-17** | `RkbJudgeLLM` MUST retry transient HTTP `429`/`500`/`502`/`503`/`504`/`TimeoutError`/`URLError`, respecting numeric `Retry-After` on HTTP `429` up to `5` attempts. | `L1` `test_judge_adapter.py` |
| **EV-INV-18** | Calibration CLI v2 MUST use `CRITERIA_VERSION = "v2"`, fail-closed 5-category `CATEGORY_RUBRICS`, tri-state `label` (`true \| false \| null`), `>= 10` cases (no 15-cap), `TPR`/`TNR`/`balancedAccuracy >= 0.85`, and collapse guard (`RKB_EVAL_JUDGE_COLLAPSE`). | `L1` `test_calibration_gate.py` |
| **EV-INV-19** | `TOOL_CASES` MUST use `GEval` + `ToolCorrectnessMetric` + `ArgumentCorrectnessMetric` consuming `extract_tool_calls()` (`input_parameters` preserved); `CONVERSATIONAL_CASES` MUST use `ConversationalGEval` and `MultiTurnParams` (zero `TurnParams`). | `L1` `test_rag_and_trajectory.py` |
| **EV-INV-20** | `test_live_stage1_argument_correctness()` MUST assert `domain_status == expectedDomainStatus` and fail on fallback technical-error replies; `_evaluate_in_chunks()` MUST enable `ErrorConfig(ignore_errors=True)`. | `L1` `test_rag_and_trajectory.py` |
| **EV-INV-21** | Python red-teaming MUST use `deepeval.red_team` (zero standalone `deepteam`), pass hardened `RkbJudgeLLM` to both `simulator_model` (`EVAL_SIMULATOR_*` with cross-host key guard) and `evaluation_model`, default `max_concurrent=1` (`1..4`), and set `ignore_errors=True`. | `L1` `test_redteam.py` |
| **EV-INV-22** | `build_red_team_kwargs()` MUST gate `CrescendoJailbreaking` behind `EVAL_MULTITURN=1`, capture `RiskAssessment`, exclude `overview.errored` from `passing + failing`, and mark runs `INCONCLUSIVE`/fail when `overview.errored > 0`. | `L1` `test_redteam.py` |
| **EV-INV-23** | `_live_hermes_callback` MUST reject blank/whitespace prompts (`RKB_EVAL_EMPTY_PROMPT`), log bounded non-secret `exc.read()` on `HTTPError`, deduplicate trailing `user` turns, and avoid discarding replayed history via per-call random session IDs. | `L1` `test_redteam.py` & `test_rag_and_trajectory.py` |
| **EV-INV-24** | Python eval venv MUST use isolated `hermes/.venv` (`3.15.3`, fallback `3.14.11`) with redundant CLI `-W error` dropped from `.mise.toml` and `hermes/pyproject.toml` `filterwarnings` authoritative. | `L0` config audit |
