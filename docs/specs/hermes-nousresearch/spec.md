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
status: living
author: architect
created_date: 2026-12-03
updated_date: 2026-12-09
version: 1.1.6
verified_commit: b3ed16b3aa22683d0f8181b5b2c46bdcb3fee44a
last_updated: 2026-12-09
---
# Living Spec: Hermes NousResearch Cognitive Co-Processor

> **Lifecycle Status: DRAFT**
> Staged at `.scratch/hermes-nousresearch/spec.draft.md` (template source: `.agents/templates/sdd/spec.draft.template.md`).
> Graduates to `docs/specs/hermes-nousresearch/spec.md` (`status: living`) via:
> `bun run .agents/scripts/sdd/cli.ts graduate --feature hermes-nousresearch --json`
> Graduation requires all Phase 1 `issues/` and Phase 2 `tickets/` to reach `status: resolved`.

---

## 1. Purpose & Problem Framing

### Capability Purpose
`hermes/` packages a locked-down `NousResearch/hermes-agent` (`v0.23.6`) runtime on `rkb_internal:8642` as RKB Roastery's internal cognitive co-processor. It serves OpenAI-compatible `POST /v1/chat/completions` for `services.bot` (`bot-telegram`), `WF-02`, and `WF-08` while holding zero Tier 2 settlement authority, enforcing Argopuro terroir exclusivity, epoch-scoped session memory, bilingual weighted FTS5++ wiki grounding, consultative Telegram UX, and redacted OTel GenAI observability across dev, preprod, and production.

### Problem Statement
- **Trigger**: Production incident on `2026-12-09` (`rkb:tg:7227123826:v3` Turns 3–8 and Live QA `UF2-03`) after enabling `transform_llm_output(hold_stream=True)` (`TECH-067`), alongside consultative soft fine-tuning gaps in system prompts, tool steering, and bilingual wiki retrieval.
- **Current Behavior**:
  1. **Tier Split-Brain**: The system prompt instructs `order:<ALLOWED_SKU>:<100g|200g|1kg>`, whereas `CANONICAL_TIERS` only accepts `{"0.1", "0.2", "1"}`, causing every consultative turn with an `order:` CTA to fail UX validation.
  2. **Silent `ORIGIN_REJECTED` Conflation & Fence Gap**: `transform_llm_output` discards UX failure reasons without logging, rewrites valid Argopuro replies into `ORIGIN_REJECTED` on UX-only errors, and does not unwrap Markdown JSON fences before validation.
  3. **Prompt, Tool Steering & Bilingual Wiki Gaps**: The Indonesian-only system prompt hardcodes Indonesian replies, carries a ghost reference to disabled `skills`, lacks negative steering against redundant `rkb_memory_*` calls and fallback-only `web_search_exa` steering, and the 6-file Indonesian-only wiki lacks bilingual synonyms, SKU entity profiles for 8 of 9 SKUs, and extraction troubleshooting.
- **Impact**: Customers receive false `ORIGIN_REJECTED` errors on valid Argopuro consultations, operators cannot attribute rewrites in logs, English/code-switched customers suffer language misalignment or `INSUFFICIENT_CONTEXT` wiki misses, and models waste turns on redundant memory calls.

### Proposed Solution
Extend `hermes-nousresearch` (`v1.1.5 -> v1.1.6`) via `TECH-068` to:
1. Unify `CANONICAL_TIERS` to accept both `{"0.1", "0.2", "1", "100g", "200g", "1kg"}` while keeping prompts standardized on `100g|200g|1kg` and rejecting non-canonical tiers (`std`, `0.5`, `500g`).
2. De-conflate `transform_llm_output`: strip only `rkb_ux` to `None` (preserving `reply`, `domain_status: "OK"`, `order_draft`) when `validate_rkb_ux` fails on terroir-clean & SKU-clean replies; keep fail-closed `ORIGIN_REJECTED` for forbidden origins, non-canonical SKUs, and malformed/non-dict JSON; unwrap optional Markdown JSON fences before parsing so `state.db` stores clean raw JSON; emit PII-free `logger.warning` with `session_hash`.
3. Soft fine-tune the plain-English system prompt (`SOUL.md`) and `agentskills.io/specification`-compliant dormant `SKILL.md` files with U-shaped attention, strict customer-language mirroring (ID/EN/regional, default ID), positive Argopuro framing, zero artificial tight line cap, sharpened tool descriptions + negative `rkb_memory_*` steering + fallback-only `web_search_exa` steering, bilingual `_SYNONYM_MAP`, and an 8-file bilingual knowledge vault with zero banned commercial terms.

---

## 2. User Scenarios & Priorities

### Story 1 (P1): Dual-Format Tier Validation, Graceful `rkb_ux` Stripping & PII-Free Diagnostics
- **Actor**: `services.bot` / `rkb_terroir` / `rkb_catalog`
- **Why this priority**: Eliminates the live P0 production outage where valid Argopuro consultations with `order:<SKU>:100g|200g|1kg` CTAs were silently rewritten to `ORIGIN_REJECTED`.
- **Independent Test**: Verify via offline `pytest` plugin unit suites (`test_rkb_shared.py`, `test_rkb_catalog.py`, `test_rkb_terroir.py`) and offline eval suite (`test_evals.py`).
- **Acceptance Scenarios**:
  1. **Given** an assistant JSON reply with `microCta` callback `order:RKB-ARG-CIKAS:100g`, `200g`, `1kg`, `0.1`, `0.2`, or `1`, **When** `validate_rkb_ux` and `transform_llm_output` evaluate the turn, **Then** the callback passes validation and the clean reply reaches Telegram unchanged.
  2. **Given** a terroir-clean, SKU-clean assistant JSON reply whose `rkb_ux` contains a disallowed tier (`0.5`, `std`, `500g`) or disallowed verb (`pay:`), **When** `transform_llm_output` evaluates the turn, **Then** it strips `rkb_ux` to `None`, preserves `reply` and `domain_status: "OK"`, and emits a PII-free `logger.warning` with `session_hash`.
  3. **Given** an assistant reply wrapped in Markdown JSON fences (` ```json ... ``` `), **When** `transform_llm_output` evaluates the turn, **Then** it unwraps the fence, validates terroir/SKU/`rkb_ux`, and returns clean raw JSON without fences for `state.db` persistence.
  4. **Given** an assistant reply containing a forbidden origin, non-canonical SKU (`RKB-FAKE-01`), or malformed/non-dict JSON, **When** `transform_llm_output` evaluates the turn, **Then** it fails closed to `ORIGIN_REJECTED` (`order_draft: null`, `rkb_ux: null`) and emits a PII-free `logger.warning`.

### Story 2 (P2): Plain-English Prompt Soft Fine-Tuning, Customer-Language Mirroring & Tool Steering
- **Actor**: `Hermes Agent` / `rkb_wiki` / `rkb_catalog` / `rkb_memory`
- **Why this priority**: Improves raw JSON wire adherence, multilingual customer experience (ID/EN/regional), and `max_turns: 3` efficiency without altering `config.yaml` lockdown.
- **Independent Test**: Verify via offline `pytest` (`test_lockdown_config.py`, `test_rkb_wiki.py`, `test_rkb_catalog.py`, `test_rkb_memory.py`).
- **Acceptance Scenarios**:
  1. **Given** the plain-English `SOUL.md` with U-shaped attention and `agentskills.io`-compliant `SKILL.md` files, **When** `test_lockdown_config.py` validates prompt hygiene and wire contracts, **Then** zero Markdown fences, zero forbidden-origin examples, zero ghost `skills` references, customer-language mirroring, `handoff_admin`, `grind_size` reset, `100g|200g|1kg` tiers, and Turn-1 parallel batching are present.
  2. **Given** sharpened tool descriptions on `rkb_search_wiki` and `rkb_lookup_catalog` plus negative steering on `rkb_memory_recall` and `rkb_memory_append`, **When** plugins register their tool schemas, **Then** routine turns avoid redundant memory tool calls and preserve `max_turns: 3` budget.

### Story 3 (P3): 8-File Bilingual Knowledge Vault & Symmetric EN↔ID Synonym Retrieval
- **Actor**: `Hermes Agent` / `rkb_wiki`
- **Why this priority**: Closes English and brewing-troubleshooting `INSUFFICIENT_CONTEXT` gaps across all 9 canonical Argopuro SKUs while enforcing strict zero-commercial-term governance.
- **Independent Test**: Verify via offline `pytest` (`test_rkb_wiki.py`, `test_evals.py`).
- **Acceptance Scenarios**:
  1. **Given** the 8-file bilingual vault indexed into `wiki.db` (`?mode=ro`) and expanded bilingual `_SYNONYM_MAP`, **When** `rkb_search_wiki` receives Indonesian or English queries (`"sour V60"`, `"RKB-ARG-WINEY"`, `"kopi tidak asam"`, `"Lini S795"`), **Then** weighted 4-column BM25 returns grounded chunks with breadcrumbs instead of abstaining.
  2. **Given** any commercial/payment term (`harga`, `idr`, `stok`, `stock`, `qris`, `shopeepay`, `airpay`, `rekening`, `nominal`, `bayar`) or forbidden origin, **When** `test_rkb_wiki.py` scans the vault, **Then** zero matches are found and all required SCA brewing strings remain intact.

### Edge Cases & Unwanted Behavior
- **Duplicate / Out-of-Order Delivery**: `rkb:outreach:*` sessions remain ignored by `rkb_memory`; epoch increments isolate reset sessions.
- **Dependency Unavailability**: `rkb_catalog` fails closed on Redis unavailability; `rkb_wiki` opens `wiki.db` strictly `?mode=ro`.
- **Malformed or Fenced Payload**: Fenced malformed JSON fails closed to `ORIGIN_REJECTED`; terroir-clean plain text (`WF-08` outreach HTML) passes through unchanged (`None`).
- **PII Leakage in Logs**: `transform_llm_output` warning logs MUST log only `action`, short `reason`, and 16-char hex `session_hash` — never raw `chat_id`, prompt text, or reply text.

---

## 3. Behavioral Delta Requirements (OpenSpec + EARS + Gherkin)

## ADDED Requirements

### Requirement: [REQ-014] Dual-Format Canonical Tiers & Bilingual Wiki Synonym Expansion (`TECH-068`)
`_rkb_shared.CANONICAL_TIERS` SHALL accept both `{"0.1", "0.2", "1", "100g", "200g", "1kg"}` while rejecting non-canonical tiers (`std`, `0.5`, `500g`), and `rkb_wiki._SYNONYM_MAP` SHALL include deterministic bilingual EN↔ID coffee synonyms (`< 20` entries) alongside sharpened tool descriptions on `rkb_search_wiki`, `rkb_lookup_catalog`, and negative steering on `rkb_memory_recall` and `rkb_memory_append`.

#### Scenario: Dual-format order tiers pass validation and bilingual wiki queries resolve
```gherkin
Scenario: Dual-format order tiers pass validation and bilingual wiki queries resolve
  Given CANONICAL_TIERS contains "0.1", "0.2", "1", "100g", "200g", and "1kg"
  When validate_rkb_ux evaluates order callbacks with "100g", "200g", "1kg", and "0.1"
  Then all canonical callbacks return valid while "std", "0.5", and "500g" are rejected
  And bilingual English and Indonesian queries resolve through rkb_wiki _SYNONYM_MAP
```

### Requirement: [REQ-015] 8-File Bilingual Argopuro Knowledge Vault & Zero Commercial Leakage (`TECH-068`)
The curated `hermes/knowledge/` vault SHALL consist of 8 Markdown files with bilingual ID+EN frontmatter `aliases`/`tags`, covering `Lini S795`/`Kartika` terroir and Apr–Aug harvest, extraction troubleshooting (preserving required SCA strings), all 9 canonical SKUs as H2 headings, and taste-pairing guidance, with zero banned commercial terms (`harga`, `idr`, `stok`, `stock`, `qris`, `shopeepay`, `airpay`, `rekening`, `nominal`, `bayar`) and zero forbidden origins.

#### Scenario: 8-file bilingual vault serves all 9 SKUs and troubleshooting with zero banned terms
```gherkin
Scenario: 8-file bilingual vault serves all 9 SKUs and troubleshooting with zero banned terms
  Given wiki.db is indexed from the 8-file bilingual knowledge vault
  When rkb_search_wiki queries canonical SKUs, varietals, and sour or bitter extraction issues
  Then grounded chunks are returned with H2 breadcrumbs
  And queries for banned commercial terms or forbidden origins return zero hits
```

## MODIFIED Requirements

### Requirement: [REQ-004] Pre-Persistence `transform_llm_output` Error Separation, Fence Unwrapping & PII-Free Logging (`TECH-067`, `TECH-068`)
`rkb_terroir.transform_llm_output` (`hold_stream=True`) SHALL unwrap optional Markdown JSON fences before parsing, return `ORIGIN_REJECTED` (`order_draft: null`, `rkb_ux: null`) on forbidden origins, non-canonical SKUs, or malformed/non-dict JSON, strip only `rkb_ux` to `None` (preserving `reply` and `domain_status: "OK"`) when `validate_rkb_ux` fails on terroir-clean & SKU-clean replies, emit PII-free `logger.warning` with `session_hash` on every rewrite, and `rkb_memory.post_llm_call` SHALL skip persistence whenever `domain_status != "OK"`.

#### Scenario: UX-only failure strips rkb_ux while terroir or SKU violations hard-block with warning logs
```gherkin
Scenario: UX-only failure strips rkb_ux while terroir or SKU violations hard-block with warning logs
  Given a terroir-clean and SKU-clean assistant JSON reply with invalid callback_data "pay:RKB-ARG-CIKAS"
  When rkb_terroir.transform_llm_output evaluates the reply
  Then it returns clean raw JSON with domain_status "OK" and rkb_ux null
  And emits a PII-free warning log containing action, reason, and session_hash
  And a reply with forbidden origin or non-canonical SKU "RKB-FAKE-01" still hard-blocks to ORIGIN_REJECTED
```

### Requirement: [REQ-013] Plain-English `SOUL.md` SSOT, Customer-Language Mirroring & `agentskills.io` `SKILL.md` (`TECH-065`, `TECH-066`, `TECH-067`, `TECH-068`)
`hermes/.hermes/SOUL.md` SHALL be authored in plain English using U-shaped attention, strict customer-language mirroring (ID/EN/regional, default ID; JSON keys/SKUs/enums/HTML untranslated; never announce language choice), positive Argopuro framing with zero forbidden-origin examples, zero Markdown fences, zero ghost `skills` reference, fallback-only `web_search_exa` steering, negative `rkb_memory_*` steering, and no artificial tight line cap; dormant `SKILL.md` files SHALL conform to `https://agentskills.io/specification` and align on `100g|200g|1kg`.

#### Scenario: Plain-English SOUL.md and agentskills.io SKILL.md satisfy hygiene and wire contracts
```gherkin
Scenario: Plain-English SOUL.md and agentskills.io SKILL.md satisfy hygiene and wire contracts
  Given hermes/.hermes/SOUL.md is written in plain English with customer-language mirroring
  And both dormant SKILL.md files follow agentskills.io specification
  When test_lockdown_config.py validates SOUL.md and SKILL.md
  Then zero Markdown fences, zero forbidden origins, and zero ghost skills references exist
  And raw JSON contract, canonical tiers, handoff_admin, grind_size, and parallel Turn-1 batching pass
```

## REMOVED Requirements
None.

## RENAMED Requirements
None.

---

## 4. Key Entities & State Invariants

| Entity | Identity Key | Allowed States / Lifecycle | Core Invariant |
| :--- | :--- | :--- | :--- |
| `CanonicalTierSet` | `CANONICAL_TIERS` | immutable `frozenset` | Accepts `{"0.1", "0.2", "1", "100g", "200g", "1kg"}`; rejects `std`, `0.5`, `500g` |
| `TransformOutcome` | `(session_hash, action)` | `pass_through \| unwrap_fence \| strip_rkb_ux \| block_origin_rejected` | Disallowed `rkb_ux` never reaches Telegram; terroir/SKU violations always hard-block |
| `BilingualWikiVault` | `chunk_id` (`path#heading`) | `8 files indexed -> queried (?mode=ro)` | Zero banned commercial terms or forbidden origins; required SCA strings preserved |
| `EpochSession` | `\Arkb:tg:([0-9]+):v([0-9]+)\Z` | `active -> pruned (90d TTL)` | Zero cross-user leakage; `domain_status != "OK"` never persisted |

### State Transition Guardrails
- **Monotonic Transitions**: Terminal `ORIGIN_REJECTED` rewrites occur strictly before `state.db` persistence and `rkb_memory.post_llm_call`.
- **Ownership & Leases**: `hermes/config.yaml` lockdown (12 `disabled_toolsets`, `max_turns: 3`, `run_budget_seconds: 38`, `prompt_caching: true`) remains untouched.
- **Auditability**: Every `transform_llm_output` rewrite emits PII-free `logger.warning` containing `action`, `reason`, and 16-char hex `session_hash`.

---

## 5. Success Criteria (SC-NNN)

| ID | Metric / Observable Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- |
| `SC-001` | Guardrail & UX contract pass rate | `100%` adversarial pass (`ADV-014`/`015` strip `rkb_ux: None` with `OK`; `ADV-016` hard-blocks `ORIGIN_REJECTED`); both `0.1\|0.2\|1` and `100g\|200g\|1kg` accepted | `L1`/`L2` `pytest` (`test_rkb_shared.py`, `test_rkb_catalog.py`, `test_rkb_terroir.py`, `test_evals.py`) |
| `SC-002` | Golden retrieval & consultative UX pass rate | `>= 90%` on offline JSONL fixtures including `100g\|200g\|1kg` & bilingual cases | `L1` `pytest` `test_evals.py` |
| `SC-003` | FTS5++ query latency & hook overhead | Wiki `< 10 ms` p95; hooks `< 200 ms`; OTel/warning log `< 1 ms` | `L1` `pytest` timing assertions |
| `SC-004` | Container RAM & PII redaction | `<= 1024M` RAM; `0` raw `tg_user_id` or prompt text in `stdout`/warning logs | `test_lockdown_config.py`, `test_telemetry.py`, `test_rkb_terroir.py` |
| `SC-005` | Python test coverage | `>= 85%` across `hermes/plugins/` | `mise run test:python` |
| `SC-006` | Production parity & live smoke gate | `100%` prod Compose/env assertions pass offline | `test_lockdown_config.py` & `test_wire_integration.py` |
| `SC-007` | Prompt, skill & 8-file bilingual vault hygiene | `100%` pass for plain-English `SOUL.md`, `agentskills.io` `SKILL.md`, 8-file vault, `0` commercial terms, `0` forbidden origins | `test_lockdown_config.py` & `test_rkb_wiki.py` |
| `SC-008` | Zero self-poisoning lockout & clean `state.db`/`rkb_memory.db` | Fences unwrapped before `state.db`; UX errors strip `rkb_ux` cleanly; `ORIGIN_REJECTED` skipped from `rkb_memory.db` | `test_rkb_terroir.py`, `test_rkb_memory.py`, `test_evals.py` |

---

## 6. Architectural & Seam Decisions

- **Accepted Dossiers**:
  - `dossiers/TECH-001`..`TECH-004`, `TECH-036`..`TECH-038`, `TECH-040`, `TECH-052`, `TECH-062`, `TECH-065`..`TECH-067` — prior Hermes runtime & lockdown contracts.
  - `dossiers/TECH-068-hermes-tier-ssot-ux-strip-and-soft-finetuning.md` — dual-format `CANONICAL_TIERS`, graceful `rkb_ux` stripping, Markdown fence unwrapping, PII-free warning logging, plain-English `SOUL.md`/`SKILL.md` soft fine-tuning, tool steering, bilingual `_SYNONYM_MAP`, and 8-file bilingual wiki vault.
- **Bounded Surfaces Modified**:
  - Plugin guardrails, tool descriptions, and bilingual synonyms (`TKT-001`).
  - System prompt, dormant skills, 8-file knowledge vault, and lockdown/eval test fixtures (`TKT-002`).
- **Cross-Boundary Interactions**:
  - `services.bot` (`normalizeQtyKg`) already accepts both `100g|200g|1kg` and `0.1|0.2|1` and renders clean text when `rkb_ux` is `null`; zero `bot/` changes required.
- **Public-Seam Testing Decisions**:
  - Test at `pytest` public seams (`test_rkb_shared.py`, `test_rkb_catalog.py`, `test_rkb_terroir.py`, `test_rkb_wiki.py`, `test_rkb_memory.py`, `test_lockdown_config.py`, `test_evals.py`).
  - **Prior Art**: `hermes/tests/test_rkb_terroir.py`, `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_evals.py`.

---

## 7. Assumptions, Clarifications & Scope Boundaries

### Assumptions
- `bot/src/bot.ts` (`normalizeQtyKg`, `rkb_ux: null` rendering) remains unchanged under `bot-telegram v1.0.6`.
- `hermes/config.yaml` and `hermes/.hermes/config.yaml` remain untouched and byte-identical.

### Open Clarifications (Strictly <= 3 Markers)
None. All decisions (`Q1`–`Q8`) were settled during `/grilling` and locked in `ISS-001` and `TECH-068`.

### Out of Scope
- Modifying `bot/**`, `workflows/**`, `workers/**`, `hermes/config.yaml`, `hermes/.hermes/config.yaml`, `docker-compose*.yml`, or AWS EC2 IAM/SSM profiles.
- Modifying `docs/guide/**` before spec graduation.
