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
  - TECH-072-hermes-wiki-expansion-and-fts5.md
  - TECH-073-hermes-skills-reenable-and-plugin-contracts.md
  - TECH-074-barista-antislop-style-kak-and-evals.md
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-11
version: 1.1.8
verified_commit: 2e406e29cab76dd209ee192f9369f169dae1054b
last_updated: 2026-12-11
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/hermes-nousresearch/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/hermes-nousresearch/spec.md` (`status: living`) via:
> `mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
`hermes/` packages a locked-down `NousResearch/hermes-agent` (`v0.23.6`) runtime on `rkb_internal:8642` as RKB Roastery's internal cognitive co-processor. It serves OpenAI-compatible `POST /v1/chat/completions` for `services.bot` (`bot-telegram`), `WF-02`, and `WF-08` while holding zero Tier 2 settlement authority, enforcing Argopuro terroir exclusivity, epoch-scoped session memory, bilingual weighted FTS5++ wiki grounding, consultative Telegram UX, and redacted OTel GenAI observability across dev, preprod, and production.

### Problem Statement (`TECH-070`)
- **Trigger**: Live Telegram test on `2026-12-10` (`rkb:tg:7227123826:v5`) surfaced two production failures:
  1. **False `ORIGIN_REJECTED` on `malformed_json`**: After `API call #15`, `rkb_terroir.transform_llm_output` logged `action=block reason=malformed_json` and returned `_origin_rejected_json()` (`domain_status: "ORIGIN_REJECTED"`) even though zero forbidden origin and zero non-canonical SKU were present, because `transform_llm_output` lacked `{...}` brace extraction for prose-wrapped JSON and conflated terroir-clean `malformed_json` with `ORIGIN_REJECTED`.
  2. **`60s` Bot `TimeoutError` vs `38s` `run_budget_seconds` + wrap-up call**: `API call #16` took `40.2s`; Hermes evaluated `agent.run_budget_seconds: 38` between turns, injected a wrap-up notice, and issued `API call #17` (`20.3s`), finishing at `60.7s` — `715 ms` after `bot` aborted at `60,001 ms`.
- **Impact**: Customers receive false Gunung Argopuro terroir-rejection messages on valid consultations or premature `TimeoutError` fallback menus when a slow LLM call triggers a wrap-up turn.

### Problem Statement (Re-open Wave `TECH-072`..`TECH-074`)
1. **Incomplete `hermes/knowledge/` & `rkb_wiki` FTS5 Coverage (Pillar 1)**: Eight canonical SKUs lacked individual entity pages, key brewing methods (AeroPress `GLD-002`, Japanese Iced Coffee, Kalita Wave/Chemex, French Press, Specialty vs Traditional Tubruk, SCA water & Coffee Compass) and concepts (degassing/storage, post-harvest processing, SCA sensory & Nusantara pairing) were missing, `_SYNONYM_MAP` lacked core coffee/brewing terms, and `build_wiki_index` indexed meta-governance files (`SCHEMA.md`, `index.md`) into `wiki_fts`.
2. **Runtime `skills` Lockout & Plugin Contract Drift (Pillar 2)**: `TECH-062` placed `skills` in `disabled_toolsets`, preventing runtime `skill_view`/`skills_list` SOP loading; `rkb_terroir/plugin.yaml` omitted `transform_llm_output`; `hermes/README.md:12` reported `11` instead of `12` disabled toolsets; and `SessionStore.upsert_profile` (`PROFILE_ALLOWLIST`) was not exposed as a targeted `rkb_memory_update_profile` tool.
3. **Barista Anti-Slop Style, `"min"` -> `"Kak"` Pronoun Drift & Template Em Dashes (Pillar 3)**: Customer replies risked robotic filler, em dashes (`—`), echoing `"Min"`/`"Admin"`/`"Mimin"` back to customers instead of `"Kak"`, and exceeding Telegram scannability limits (`15-35` / `45-75` words). `bot/src/templates.ts` also emitted em dashes (`—`) on lines `79` and `145`.

### Proposed Solution
- **`TECH-070`**:
  1. In `rkb_terroir.transform_llm_output` (`hermes/plugins/rkb_terroir/__init__.py`), extract `{...}` (`first_brace..last_brace`, matching `bot/src/clients.ts`) before `json.loads` so valid JSON wrapped in leading/trailing prose parses cleanly as `OK`.
  2. If `json.loads` still fails and the text has zero forbidden origin and zero non-canonical SKU, return `domain_status: "VALIDATION_FAILED"` (`rkb_ux: null`, `order_draft: null`) with a neutral customer-friendly fallback reply instead of `_origin_rejected_json()`, and update `hermes/tests/test_rkb_terroir.py:404-410`.
  3. Lower `agent.run_budget_seconds` in `hermes/config.yaml` (and byte-identical `hermes/.hermes/config.yaml`) from `38` to `28` and update `hermes/tests/test_lockdown_config.py:129`, giving `HERMES_TIMEOUT_MS=90000` (`prod-runtime` `TECH-071`) ample headroom for 1 slow LLM call + 1 wrap-up call.
- **3-Pillar Upgrade (`TECH-072`..`TECH-074`)**:
  - **Pillar 1 (`TECH-072`)**: Expand `hermes/knowledge/` per `SCHEMA.md` (8 individual SKU entity pages, `brewing-guides.md` additions, 3 `concepts/*.md`, 3 `comparisons/*.md`, `index.md` links), expand `_SYNONYM_MAP` in `hermes/plugins/rkb_wiki/__init__.py`, and exclude `SCHEMA.md` and `index.md` from `build_wiki_index`.
  - **Pillar 2 (`TECH-073`, revising `TECH-062`)**: Remove `skills` from `disabled_toolsets` in `hermes/config.yaml` and `hermes/.hermes/config.yaml`, raise `agent.max_turns` from `3` to `5` (`run_budget_seconds: 28` preserved), block `skill_manage` in `rkb_terroir.pre_tool_call` during live customer sessions (`rkb:tg:*`, `rkb:outreach:*`) while allowing `skill_manage` outside customer sessions as maintenance, expose `rkb_memory_update_profile` for `PROFILE_ALLOWLIST`, sync `rkb_terroir/plugin.yaml` (`transform_llm_output`) and `hermes/README.md`, and update `test_lockdown_config.py`.
  - **Pillar 3 (`TECH-074`)**: Author concise `SOUL.md` + 3 focused skills (`rkb-brewing-guide`, `rkb-consultative-sales`, `rkb-barista-style`), lock customer addressing `"Kak"` (bot self-reference `"aku"`/`"mimin"`), enforce zero em dashes (`—`), `Empathy -> Clarify -> Solve`, Rule of One soft cross-sell, remove em dashes in `bot/src/templates.ts`, and add regression evals in `hermes/tests/fixtures/`.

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

### Story 3 (P1): Runtime `skill_view`, Wiki FTS5++ & Barista Anti-Slop `"Kak"` Lock (`TECH-072`..`TECH-074`)
- **Actor**: Customer / `Hermes Agent` / `services.bot`
- **Why this priority**: Grounds barista/brewing answers in expanded FTS5++ wiki, enables modular runtime skill lookup without allowing `skill_manage` in customer chats, persists customer preferences, and prevents `"Min"`/`—`/slop drift.
- **Independent Test**: Verify via `pytest` (`test_rkb_wiki.py`, `test_lockdown_config.py`, `test_rkb_terroir.py`, `test_rkb_memory.py`, `test_evals.py`) and `cd bot && bun test`.

### Edge Cases & Unwanted Behavior
- **Malformed Non-Dict JSON**: JSON arrays (`[...]`) or primitives without forbidden origin/SKU or non-dict payloads fail safely without leaking raw stack traces.
- **PII Leakage in Logs**: `transform_llm_output` warning logs MUST log only `action`, `reason`, and 16-char hex `session_hash`.

---

## 3. Behavioral & Delta Requirements (OpenSpec + EARS + Gherkin)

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

### Requirement: [FR-01] `rkb_wiki` Meta Exclusion & Static `SCHEMA.md` Compliance (`TECH-072`)
`build_wiki_index` MUST exclude `SCHEMA.md` and `index.md` from `wiki_fts`. All `hermes/knowledge/**/*.md` files MUST pass `SCHEMA.md` frontmatter rules (`title`, `type`, `domain`, `updated`, `aliases`, `tags`) with zero dynamic commercial data (prices, stock, promo, transaction instructions).

### Requirement: [FR-02] `skills` Runtime Re-enablement & `skill_manage` Guard (`TECH-073`)
`skill_view` and `skills_list` MUST be enabled at runtime with `agent.max_turns: 5`. `rkb_terroir.pre_tool_call` MUST fail-closed block `skill_manage` when `session_id` matches `rkb:tg:*` or `rkb:outreach:*` (or is empty without `HERMES_MAINTENANCE_MODE=1`), and allow `skill_manage` outside customer sessions.

### Requirement: [FR-03] `rkb_memory_update_profile` Tool (`TECH-073`)
`rkb_memory` MUST expose `rkb_memory_update_profile` strictly validating keys against `PROFILE_ALLOWLIST` and rejecting HTML, control chars, >64 chars, or forbidden origins.

### Requirement: [FR-04] Barista Anti-Slop & `"Kak"` Address (`TECH-074`)
Hermes replies MUST address customers as `"Kak"` (never echoing `"Min"`/`"Admin"`/`"Mimin"`), contain zero em dashes (`—`), follow `15-35` word (clarify) / `45-75` word (consultative) budgets, and apply Rule of One soft cross-sell.

### Requirement: [FR-05] `bot/src/templates.ts` Em-Dash Cleanup (`TECH-074`)
`renderCatalogMenu` and `renderBrewGuide` MUST replace `—` with `:` or `,` without breaking HTML escaping or callback payloads.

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
| `SkillManageGuard` | `(session_id, HERMES_MAINTENANCE_MODE)` | `blocked_customer \| blocked_empty \| allowed_maintenance` | `rkb:tg:*` and `rkb:outreach:*` always fail-closed block `skill_manage` |

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Guardrail, brace-extract & fallback pass rate | `100%` pass (`OK` for prose-wrapped JSON, `VALIDATION_FAILED` for terroir-clean `malformed_json`) | `L1` `pytest` `hermes/tests/test_rkb_terroir.py` |
| `SC-002` | Lockdown config & byte-parity check | `run_budget_seconds == 28`, `max_turns == 5`, `hermes/config.yaml == hermes/.hermes/config.yaml` | `L1` `pytest` `hermes/tests/test_lockdown_config.py` |
| `SC-003` | Python test coverage | `>= 85%` across `hermes/plugins/` | `mise run test:python` |
| `SC-004` | Bot template em-dash parity & typecheck | Zero `—` in catalog/brew templates; `0` TS errors | `cd bot && bun test && bunx tsc --noEmit -p tsconfig.json` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-001`..`TECH-068` — prior Hermes runtime & lockdown contracts.
  - `dossiers/TECH-070-hermes-brace-extract-fallback-and-run-budget.md` — `{...}` brace extraction, neutral `VALIDATION_FAILED` fallback on terroir-clean/SKU-clean `malformed_json`, and `agent.run_budget_seconds: 28`.
  - `dossiers/TECH-072-hermes-wiki-expansion-and-fts5.md` — static wiki expansion, `SCHEMA.md`/`index.md` exclusion, and `_SYNONYM_MAP` expansion.
  - `dossiers/TECH-073-hermes-skills-reenable-and-plugin-contracts.md` — `skills` re-enablement (`max_turns: 5`), fail-closed `skill_manage` customer guard, `rkb_memory_update_profile`, and `rkb_terroir/plugin.yaml` / `README.md` sync.
  - `dossiers/TECH-074-barista-antislop-style-kak-and-evals.md` — concise `SOUL.md` + 3 focused skills, `"Kak"` addressing lock, zero em-dash cleanup (`hermes/` & `bot/src/templates.ts`), and regression evals.
- **Cross-Boundary Interactions**:
  - Coordinated with `prod-runtime` `TECH-071` (`HERMES_TIMEOUT_MS=90000` in Compose manifests); `bot/src/clients.ts` handles `domain_status: "VALIDATION_FAILED"` cleanly; `bot/src/templates.ts` aligns em-dash removal.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `workers/**`, `workflows/**`, and `scripts/qa-live/**` remain unchanged.

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions (`Q1`–`Q9`, `Q1`–`Q4`, `Q1`–`Q3`) were settled during `/grilling` (`2026-12-10`–`2026-12-11`).

### Out of Scope
- Modifying `workflows/**`, `workers/**`, `scripts/qa-live/**`, or `docker-compose*.yml`.
- Numbering note: `TECH-071` is claimed by `docs/specs/prod-runtime/dossiers/TECH-071-compose-hermes-timeout-90s-headroom.md`; this wave uses `TECH-072`..`TECH-074`.
