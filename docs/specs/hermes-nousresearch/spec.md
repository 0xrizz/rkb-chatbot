---
title: Hermes NousResearch Cognitive Co-Processor Draft Specification
feature_slug: hermes-nousresearch
target: rkb-chatbot
tier: macro
bounded_context: TerroirAdvisoryCatalog
prd_ref: "PRD.md#hermes-nousresearch"
approved_dossiers:
  - TECH-001-hermes-agent-docker-and-lockdown.md
  - TECH-002-rkb-plugins-and-fts5-isolation.md
  - TECH-003-openai-wire-wf02-wf08-adaptation.md
  - TECH-004-preprod-runtime-parity-and-soul.md
  - TECH-036-hermes-guardrail-seam-hardening.md
  - TECH-037-hermes-native-hybrid-and-wiki-fts5.md
  - TECH-038-hermes-observability-and-evals.md
  - TECH-040-hermes-catalog-iteration-and-hook-import.md
  - TECH-052-prod-runtime-parity-and-smoke-gate.md
  - TECH-062-hermes-fast-hotpath-and-eager-tools.md
  - TECH-065-hermes-raw-json-soul-and-compaction-tuning.md
  - TECH-066-hermes-max-turns-3-and-parallel-tools.md
  - TECH-067-hermes-self-poisoning-lockout-and-soul-ssot.md
  - TECH-068-hermes-tier-ssot-ux-strip-and-soft-finetuning.md
  - TECH-070-hermes-brace-extract-fallback-and-run-budget.md
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-10
version: 1.1.7
verified_commit: d505476fd04f8275d556ffa019719eb5033de075
last_updated: 2026-12-09
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/specs/hermes-nousresearch/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/hermes-nousresearch/spec.md` (`status: living`) via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
`hermes/` packages a locked-down `NousResearch/hermes-agent` (`v0.23.6`) runtime on `rkb_internal:8642` as RKB Roastery's internal cognitive co-processor. It serves OpenAI-compatible `POST /v1/chat/completions` for `services.bot` (`bot-telegram`), `WF-02`, and `WF-08` while holding zero Tier 2 settlement authority, enforcing Argopuro terroir exclusivity, epoch-scoped session memory, bilingual weighted FTS5++ wiki grounding, consultative Telegram UX, and redacted OTel GenAI observability across dev, preprod, and production.

### Problem Statement
- **Trigger**: Live Telegram test on `2026-12-10` (`rkb:tg:7227123826:v5`) surfaced two production failures:
  1. **False `ORIGIN_REJECTED` on `malformed_json`**: After `API call #15`, `rkb_terroir.transform_llm_output` logged `action=block reason=malformed_json` and returned `_origin_rejected_json()` (`domain_status: "ORIGIN_REJECTED"`) even though zero forbidden origin and zero non-canonical SKU were present, because `transform_llm_output` lacked `{...}` brace extraction for prose-wrapped JSON and conflated terroir-clean `malformed_json` with `ORIGIN_REJECTED`.
  2. **`60s` Bot `TimeoutError` vs `38s` `run_budget_seconds` + wrap-up call**: `API call #16` took `40.2s`; Hermes evaluated `agent.run_budget_seconds: 38` between turns, injected a wrap-up notice, and issued `API call #17` (`20.3s`), finishing at `60.7s` — `715 ms` after `bot` aborted at `60,001 ms`.
- **Impact**: Customers receive false Gunung Argopuro terroir-rejection messages on valid consultations or premature `TimeoutError` fallback menus when a slow LLM call triggers a wrap-up turn.

### Proposed Solution
Extend `hermes-nousresearch` (`v1.1.6 -> v1.1.7`) via `TECH-070`:
1. In `rkb_terroir.transform_llm_output` (`hermes/plugins/rkb_terroir/__init__.py`), extract `{...}` (`first_brace..last_brace`, matching `bot/src/clients.ts`) before `json.loads` so valid JSON wrapped in leading/trailing prose parses cleanly as `OK`.
2. If `json.loads` still fails and the text has zero forbidden origin and zero non-canonical SKU, return `domain_status: "VALIDATION_FAILED"` (`rkb_ux: null`, `order_draft: null`) with a neutral customer-friendly fallback reply instead of `_origin_rejected_json()`, and update `hermes/tests/test_rkb_terroir.py:404-410`.
3. Lower `agent.run_budget_seconds` in `hermes/config.yaml` (and byte-identical `hermes/.hermes/config.yaml`) from `38` to `28` and update `hermes/tests/test_lockdown_config.py:129`, giving `HERMES_TIMEOUT_MS=90000` (`prod-runtime` `TECH-071`) ample headroom for 1 slow LLM call + 1 wrap-up call.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Brace Extraction & Neutral `VALIDATION_FAILED` Fallback on `malformed_json`
- **Actor**: `services.bot` / `rkb_terroir`
- **Why this priority**: Eliminates false `ORIGIN_REJECTED` terroir rejections when LLM responses wrap valid JSON in prose or emit unparseable JSON without forbidden origins/SKUs.
- **Independent Test**: Verify via offline `pytest` (`hermes/tests/test_rkb_terroir.py`).
- **Acceptance Scenarios**:
  1. **Given** a terroir-clean, SKU-clean assistant output with valid JSON wrapped in leading/trailing prose, **When** `transform_llm_output` evaluates the turn, **Then** it extracts `{...}` (`first_brace..last_brace`), validates `rkb_ux`, and returns clean JSON with `domain_status: "OK"`.
  2. **Given** a terroir-clean, SKU-clean assistant output whose `{...}` or fenced payload still fails `json.loads`, **When** `transform_llm_output` evaluates the turn, **Then** it returns `domain_status: "VALIDATION_FAILED"` (`rkb_ux: null`, `order_draft: null`) with a neutral Indonesian fallback reply (NOT `_origin_rejected_json()`) and logs `session_hash` without PII.
  3. **Given** an assistant output containing a forbidden origin or non-canonical SKU, **When** `transform_llm_output` evaluates the turn, **Then** it still hard-blocks to `ORIGIN_REJECTED`.

### Story 2 (P1): Lower `agent.run_budget_seconds` to `28` for Timeout Headroom
- **Actor**: `Hermes Agent` / `services.bot`
- **Why this priority**: Ensures slow single LLM turns (`~40s`) + wrap-up call (`~20s`) stay well below `HERMES_TIMEOUT_MS=90000` (`prod-runtime` `TECH-071`).
- **Independent Test**: Verify via offline `pytest` (`hermes/tests/test_lockdown_config.py`).
- **Acceptance Scenarios**:
  1. **Given** `hermes/config.yaml` and `hermes/.hermes/config.yaml`, **When** `test_lockdown_config.py` validates lockdown invariants, **Then** `agent.run_budget_seconds` equals `28` and both config files remain byte-identical.

### Edge Cases & Unwanted Behavior
- **Malformed Non-Dict JSON**: JSON arrays (`[...]`) or primitives without forbidden origin/SKU or non-dict payloads fail safely without leaking raw stack traces.
- **PII Leakage in Logs**: `transform_llm_output` warning logs MUST log only `action`, `reason`, and 16-char hex `session_hash`.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-016] Brace Extraction, Neutral `VALIDATION_FAILED` Fallback & `run_budget_seconds: 28` (`TECH-070`)
`rkb_terroir.transform_llm_output` SHALL extract `{...}` (`first_brace..last_brace`) before `json.loads` on JSON-like/fenced outputs so prose-wrapped valid JSON parses cleanly as `OK`; when `json.loads` still fails on terroir-clean and SKU-clean text, it SHALL return `domain_status: "VALIDATION_FAILED"` (`rkb_ux: null`, `order_draft: null`) with a neutral customer-friendly fallback reply instead of `_origin_rejected_json()`; and `hermes/config.yaml` (and byte-identical `hermes/.hermes/config.yaml`) SHALL set `agent.run_budget_seconds: 28`.

#### Scenario: Prose-wrapped JSON parses as OK and terroir-clean malformed JSON returns VALIDATION_FAILED
```gherkin
Scenario: Prose-wrapped JSON parses as OK and terroir-clean malformed JSON returns VALIDATION_FAILED
  Given a terroir-clean and SKU-clean assistant reply with valid JSON wrapped in leading or trailing prose
  When rkb_terroir.transform_llm_output evaluates the reply
  Then it extracts the outer brace object and returns clean raw JSON with domain_status "OK"
  And when the payload is "{not-valid-json" with zero forbidden origins and zero non-canonical SKUs
  Then it returns domain_status "VALIDATION_FAILED" with a neutral fallback reply and rkb_ux null
  And hermes/config.yaml sets agent.run_budget_seconds to 28
```

## MODIFIED Requirements

### Requirement: [REQ-004] Pre-Persistence `transform_llm_output` Error Separation, Fence Unwrapping & PII-Free Logging (`TECH-067`, `TECH-068`, `TECH-070`)
`rkb_terroir.transform_llm_output` (`hold_stream=True`) SHALL unwrap optional Markdown JSON fences and extract `{...}` (`first_brace..last_brace`) before parsing, return `ORIGIN_REJECTED` (`order_draft: null`, `rkb_ux: null`) on forbidden origins or non-canonical SKUs, return `VALIDATION_FAILED` (`order_draft: null`, `rkb_ux: null`) with a neutral fallback reply on terroir-clean & SKU-clean `malformed_json`, strip only `rkb_ux` to `None` (preserving `reply` and `domain_status: "OK"`) when `validate_rkb_ux` fails on terroir-clean & SKU-clean replies, emit PII-free `logger.warning` with `session_hash` on every rewrite, and `rkb_memory.post_llm_call` SHALL skip persistence whenever `domain_status != "OK"`.

#### Scenario: UX-only failure strips rkb_ux while terroir-clean malformed JSON returns VALIDATION_FAILED
```gherkin
Scenario: UX-only failure strips rkb_ux while terroir-clean malformed JSON returns VALIDATION_FAILED
  Given a terroir-clean and SKU-clean assistant JSON reply with invalid callback_data "pay:RKB-ARG-CIKAS"
  When rkb_terroir.transform_llm_output evaluates the reply
  Then it returns clean raw JSON with domain_status "OK" and rkb_ux null
  And a reply with forbidden origin or non-canonical SKU "RKB-FAKE-01" still hard-blocks to ORIGIN_REJECTED
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `TransformOutcome` | `(session_hash, action)` | `pass_through \| unwrap_fence \| extract_braces \| strip_rkb_ux \| fallback_validation_failed \| block_origin_rejected` | Terroir-clean `malformed_json` never emits `ORIGIN_REJECTED`; `domain_status != "OK"` never persists to `rkb_memory` |
| `HermesRunBudget` | `agent.run_budget_seconds` | `28` (`hermes/config.yaml == hermes/.hermes/config.yaml`) | `run_budget_seconds` (`28s`) + wrap-up overhead stays strictly under `HERMES_TIMEOUT_MS=90000` |

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Guardrail, brace-extract & fallback pass rate | `100%` pass (`OK` for prose-wrapped JSON, `VALIDATION_FAILED` for terroir-clean `malformed_json`) | `L1` `pytest` `hermes/tests/test_rkb_terroir.py` |
| `SC-002` | Lockdown config & byte-parity check | `run_budget_seconds == 28` and `hermes/config.yaml == hermes/.hermes/config.yaml` | `L1` `pytest` `hermes/tests/test_lockdown_config.py` |
| `SC-003` | Python test coverage | `>= 85%` across `hermes/plugins/` | `mise run test:python` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-001`..`TECH-068` — prior Hermes runtime & lockdown contracts.
  - `dossiers/TECH-070-hermes-brace-extract-fallback-and-run-budget.md` — `{...}` brace extraction, neutral `VALIDATION_FAILED` fallback on terroir-clean/SKU-clean `malformed_json`, and `agent.run_budget_seconds: 28`.
- **Cross-Boundary Interactions**:
  - Coordinated with `prod-runtime` `TECH-071` (`HERMES_TIMEOUT_MS=90000` in Compose manifests); `bot/src/clients.ts` already handles `domain_status: "VALIDATION_FAILED"` cleanly without `bot/` code changes.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `bot/src/**`, `workflows/**`, `workers/**`, `scripts/qa-live/**`, and `hermes/.hermes/SOUL.md` remain unchanged.

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions (`Q1`–`Q3`) were settled during `/grilling` (`2026-12-10`).

### Out of Scope
- Modifying `bot/**`, `workflows/**`, `workers/**`, `scripts/qa-live/**`, `docker-compose*.yml`, or `docs/guide/**`.
