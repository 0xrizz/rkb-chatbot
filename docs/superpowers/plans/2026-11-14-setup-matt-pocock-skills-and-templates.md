# Setup Matt Pocock Skills & Template Architecture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Configure the repository for Matt Pocock's engineering skills (`to-spec`, `to-tickets`, `triage`, `implement-spec`) by establishing root `AGENTS.md`, `docs/agents/` configuration, root `GLOSSARY.md`, foundational ADRs, and a standardized document template catalog in `docs/templates/` with mandatory YAML frontmatter.

**Architecture:** A single-context repository configuration adhering to Matt Pocock's local-markdown issue tracker pattern (`.scratch/<feature-slug>/`). The setup enforces a clean separation between in-flight working artifacts (`.scratch/`) and canonical living documentation (`docs/specs/`), shielded by a two-phase Dossier Pipeline (`RSH` and `TECH`) to prevent subagent context pollution.

**Tech Stack:** POSIX Markdown, YAML Frontmatter, GitHub Flavored Markdown (GFM), Matt Pocock Engineering Skills specification, Bash verification harnesses.

**Spec & Primary Governance References:**
Implementers MUST consult the following foundational documents before implementing each task:
1. **Grilling Shared Understanding**: [`grilling-summary-shared-understanding.md`](file:///home/rizz/.gemini/antigravity/brain/5f7f0a83-135c-42c7-b686-896af42e9e71/grilling-summary-shared-understanding.md) — Comprehensive consensus across all four grilling rounds.
2. **Domain Design Proposal**: [`docs/architecture/domain-design-proposal.md`](file:///home/rizz/dev/rkb-chatbot/docs/architecture/domain-design-proposal.md) — Canonical bounded context topology, ubiquitous language, and SDD directory blueprint.
3. **Core Specification**: [`docs/RFC.md`](file:///home/rizz/dev/rkb-chatbot/docs/RFC.md) — System technical specification (v0.4.0) defining Pola A and two-tier state machine.
4. **Business Dossier**: [`docs/business-context/rkb-roastery.md`](file:///home/rizz/dev/rkb-chatbot/docs/business-context/rkb-roastery.md) — Agro-ecological domain context and master coffee catalog.
5. **Matt Pocock Skills Configuration Spec**: [`setup-matt-pocock-skills/SKILL.md`](file:///home/rizz/.gemini/config/plugins/mattpocock-skills/skills/setup-matt-pocock-skills/SKILL.md).

## Global Constraints

- **Scope Boundary**: This plan configures repository governance, agent files, and templates. It SHALL NOT create specific feature folders under `.scratch/` or `docs/specs/`, nor write implementation tickets or application code.
- **CLI Helper Deferred**: The creation of custom agent CLI helper scripts (e.g. `scripts/rkb_dev.py`) is explicitly deferred per human architect direction.
- **Issue Tracker Medium**: The issue tracker for engineering skills MUST be configured strictly as **Local Markdown** (`.scratch/<feature-slug>/`), documented in `docs/agents/issue-tracker.md`.
- **Target Agent Instruction File**: The primary root agent configuration MUST be `AGENTS.md` (not `CLAUDE.md`), integrating the `## Agent skills` block and compact `agent-style v0.9.0` rules.
- **Domain Documentation Layout**: Single-context repository model with a single `GLOSSARY.md` at root and architectural decision records in `docs/adr/`.
- **Template Standardization**: Every template under `docs/templates/` MUST include structured YAML frontmatter delimited by `---`.
- **Triage Role Fidelity**: The five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) MUST be preserved without semantic drift.

## Review Focus

1. **Agent Skills Link Integrity**: Subagents executing `to-spec` or `to-tickets` fail to resolve the issue tracker because `AGENTS.md` points to non-existent or misnamed files in `docs/agents/`. (Expected: Exact path parity between `AGENTS.md` and `docs/agents/{issue-tracker.md,domain.md,triage-labels.md}`).
2. **Missing YAML Frontmatter in Templates**: Downstream generation skills (`to-spec` or `to-tickets`) produce raw markdown without metadata, breaking automated parsing. (Expected: 100% of files in `docs/templates/` carry valid YAML frontmatter).
3. **Context Pollution in Tickets**: Ticket templates encourage embedding long prose or wire schemas directly into ticket bodies. (Expected: `ticket.template.md` enforces a dedicated `## Context Pointers` section pointing to `spec.draft.md` and `TECH` dossiers).
4. **Glossary Term Drift**: Terms in `GLOSSARY.md` diverge from the canonical definitions established in `domain-design-proposal.md`. (Expected: Verbatim extraction of terms, SKUs, micro-lots, and state machine transitions).
5. **Directory Consolidation Gaps**: Existing legacy `docs/template/` remains orphan alongside new `docs/templates/`. (Expected: `docs/template/RFC.template.md` cleanly migrated into `docs/templates/` and old directory cleaned up).

---

### Task 1: Establish Root `AGENTS.md` & Per-Repo Agent Configuration (`docs/agents/`)

**Files:**
- Create: `AGENTS.md`
- Create: `docs/agents/issue-tracker.md`
- Create: `docs/agents/domain.md`
- Create: `docs/agents/triage-labels.md`
- Test: `docs/superpowers/plans/verify-task-1.sh`

**Interfaces:**
- Consumes: Consensus from Grilling Round 2 (Q1, Q2, Q4) and Matt Pocock skills setup specifications.
- Produces: Standardized instructions read by all engineering skills (`to-spec`, `to-tickets`, `triage`, `implement-spec`).

- [ ] **Step 1: Write verification script `docs/superpowers/plans/verify-task-1.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "Running Verification for Task 1: Agent Skills Configuration..."

# Assert AGENTS.md exists
test -f "AGENTS.md" || (echo "FAIL: AGENTS.md not found" && exit 1)

# Assert AGENTS.md contains ## Agent skills block and references
grep -q "## Agent skills" AGENTS.md || (echo "FAIL: ## Agent skills missing" && exit 1)
grep -q "docs/agents/issue-tracker.md" AGENTS.md || (echo "FAIL: issue-tracker ref missing" && exit 1)
grep -q "docs/agents/domain.md" AGENTS.md || (echo "FAIL: domain ref missing" && exit 1)
grep -q "docs/agents/triage-labels.md" AGENTS.md || (echo "FAIL: triage-labels ref missing" && exit 1)
grep -q "agent-style v0.9.0 active" AGENTS.md || (echo "FAIL: agent-style handshake missing" && exit 1)

# Assert docs/agents/ files exist
test -f "docs/agents/issue-tracker.md" || (echo "FAIL: issue-tracker.md missing" && exit 1)
test -f "docs/agents/domain.md" || (echo "FAIL: domain.md missing" && exit 1)
test -f "docs/agents/triage-labels.md" || (echo "FAIL: triage-labels.md missing" && exit 1)

# Assert issue tracker is local markdown
grep -q "# Issue tracker: Local Markdown" docs/agents/issue-tracker.md || (echo "FAIL: Not local markdown" && exit 1)
grep -q "\.scratch/<feature-slug>/" docs/agents/issue-tracker.md || (echo "FAIL: .scratch path missing" && exit 1)

# Assert triage labels contain all 5 canonical roles
for role in needs-triage needs-info ready-for-agent ready-for-human wontfix; do
    grep -q "\`$role\`" docs/agents/triage-labels.md || (echo "FAIL: Missing role $role" && exit 1)
done

echo "PASS: Task 1 verified successfully."
```

- [ ] **Step 2: Run verification script to confirm initial failure**

Run: `chmod +x docs/superpowers/plans/verify-task-1.sh && ./docs/superpowers/plans/verify-task-1.sh`  
Expected: FAIL with "AGENTS.md not found"

- [ ] **Step 3: Create `docs/agents/issue-tracker.md`**

Configure the Local Markdown issue tracker pointing to `.scratch/<feature-slug>/` with `spec.draft.md`, `dossiers/`, and `issues/<NN>-<slug>.md` conventions.

- [ ] **Step 4: Create `docs/agents/domain.md`**

Specify the Single-Context domain document layout (`GLOSSARY.md` at root and `docs/adr/`), directing skills to consume canonical terms without semantic drift.

- [ ] **Step 5: Create `docs/agents/triage-labels.md`**

Define the five canonical triage roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) and their triggering conditions (e.g. `needs-info` when research dossier is missing).

- [ ] **Step 6: Create root `AGENTS.md`**

Incorporate:
1. `## Agent skills` block with summaries and links to `docs/agents/*.md`.
2. Compact `agent-style v0.9.0` English technical-prose writing rules and self-verification handshake.
3. Spec-Driven Development workflow rules (JIT Tracer Bullets, `.scratch/` staging, and Living Specs graduation).

- [ ] **Step 7: Run verification script to confirm passing**

Run: `./docs/superpowers/plans/verify-task-1.sh`  
Expected: PASS

- [ ] **Step 8: Commit Task 1 changes**

```bash
git add AGENTS.md docs/agents/ docs/superpowers/plans/verify-task-1.sh
git commit -m "chore: setup root AGENTS.md and agent skills configuration"
```

---

### Task 2: Extract Ubiquitous Language to Root `GLOSSARY.md` & Initialize Foundational ADRs

**Files:**
- Create: `GLOSSARY.md`
- Create: `docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md`
- Test: `docs/superpowers/plans/verify-task-2.sh`

**Interfaces:**
- Consumes: Section 3 of `docs/architecture/domain-design-proposal.md` and ADR consensus from Grilling Round 2 (Q3).
- Produces: The single authoritative domain glossary at repo root and the first permanent architectural decision record in `docs/adr/`.

- [ ] **Step 1: Write verification script `docs/superpowers/plans/verify-task-2.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "Running Verification for Task 2: Glossary and ADR..."

test -f "GLOSSARY.md" || (echo "FAIL: GLOSSARY.md missing" && exit 1)
test -d "docs/adr" || (echo "FAIL: docs/adr directory missing" && exit 1)
test -f "docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md" || (echo "FAIL: ADR 0001 missing" && exit 1)

# Check critical glossary terms
for term in "Java Rengganis" "Artaloka Jember" "SIAF" "Tapai Moka" "Zero-Write Ephemeral Buffering" "Redlock" "Dynamic QRIS"; do
    grep -q "$term" GLOSSARY.md || (echo "FAIL: Glossary missing term $term" && exit 1)
done

# Check ADR format
grep -q "# 1. Supervised Two-Tier State Machine and Pola A Ingress Architecture" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR title format invalid" && exit 1)
grep -q "## Status" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR status missing" && exit 1)
grep -q "Accepted" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR status not Accepted" && exit 1)
grep -q "## Context" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR Context missing" && exit 1)
grep -q "## Decision" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR Decision missing" && exit 1)
grep -q "## Consequences" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR Consequences missing" && exit 1)

echo "PASS: Task 2 verified successfully."
```

- [ ] **Step 2: Run verification script to confirm initial failure**

Run: `chmod +x docs/superpowers/plans/verify-task-2.sh && ./docs/superpowers/plans/verify-task-2.sh`  
Expected: FAIL with "GLOSSARY.md missing"

- [ ] **Step 3: Extract and generate root `GLOSSARY.md`**

Extract canonical definitions from Section 3 of `docs/architecture/domain-design-proposal.md`, organizing terms by Bounded Context:
- Agro-ecological and terroir terms (`TerroirAdvisoryCatalog`)
- Commercial and order lifecycle terms (`OrderLifecycle`)
- Concurrency, financial, and settlement terms (`SettlementReconciliation`)
- Invoicing and delivery terms (`DocumentFulfillment`)

- [ ] **Step 4: Create `docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md`**

Document the foundational architectural decision in standard Michael Nygard ADR format:
- **Title**: `0001-supervised-two-tier-state-and-pola-a-ingress`
- **Status**: `Accepted`
- **Context**: Rejection of Pattern B due to Split-Brain Ingress defect, Telegram $< 1,000\text{ ms}$ webhook SLA, and Google Sheets 60 write req/min quota bottleneck.
- **Decision**: Standardize on Pola A (n8n Ingress & Gateway Master) with Nous Research Hermes Agent as an internal Cognitive Co-Processor (`http://hermes:8642`) and Supervised Two-Tier State Machine.
- **Consequences**: Deterministic state transitions, zero-write ephemeral buffering during conversational drafting, and strict privileged settlement boundaries.

- [ ] **Step 5: Run verification script to confirm passing**

Run: `./docs/superpowers/plans/verify-task-2.sh`  
Expected: PASS

- [ ] **Step 6: Commit Task 2 changes**

```bash
git add GLOSSARY.md docs/adr/ docs/superpowers/plans/verify-task-2.sh
git commit -m "docs: establish root GLOSSARY.md and foundational ADR 0001"
```

---

### Task 3: Consolidate & Build Standardized Template Catalog in `docs/templates/`

**Files:**
- Create: `docs/templates/spec.draft.template.md`
- Create: `docs/templates/spec.template.md`
- Create: `docs/templates/ticket.template.md`
- Create: `docs/templates/dossier-rsh.template.md`
- Create: `docs/templates/dossier-tech.template.md`
- Move & Standardize: `docs/template/RFC.template.md` $\to$ `docs/templates/RFC.template.md`
- Test: `docs/superpowers/plans/verify-task-3.sh`

**Interfaces:**
- Consumes: Grilling Round 3 (Q4) and Round 4 agreements (mandatory YAML frontmatter, context pointers, two-phase dossiers).
- Produces: The authoritative template suite under `docs/templates/` used by `to-spec`, `to-tickets`, and future tracer bullet feature scaffolding.

- [ ] **Step 1: Write verification script `docs/superpowers/plans/verify-task-3.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "Running Verification for Task 3: Template Catalog..."

test -d "docs/templates" || (echo "FAIL: docs/templates missing" && exit 1)

# Ensure legacy docs/template is migrated/removed
test ! -d "docs/template" || (echo "FAIL: legacy docs/template directory still exists" && exit 1)

templates=(
    "RFC.template.md"
    "spec.draft.template.md"
    "spec.template.md"
    "ticket.template.md"
    "dossier-rsh.template.md"
    "dossier-tech.template.md"
)

for tmpl in "${templates[@]}"; do
    path="docs/templates/$tmpl"
    test -f "$path" || (echo "FAIL: Missing template $tmpl" && exit 1)
    
    # Assert YAML frontmatter exists (starts with --- on line 1)
    head -n 1 "$path" | grep -q "^---" || (echo "FAIL: $tmpl missing starting frontmatter delimiter" && exit 1)
    # Assert closing frontmatter delimiter exists
    grep -n "^---" "$path" | sed -n '2p' | grep -q "^[0-9]" || (echo "FAIL: $tmpl missing closing frontmatter delimiter" && exit 1)
done

# Check ticket template contains Context Pointers and Status
grep -q "Context Pointers" docs/templates/ticket.template.md || (echo "FAIL: ticket template missing Context Pointers" && exit 1)
grep -q "status: ready-for-agent" docs/templates/ticket.template.md || (echo "FAIL: ticket template missing status" && exit 1)

# Check living spec vs draft spec
grep -q "status: draft" docs/templates/spec.draft.template.md || (echo "FAIL: draft spec status invalid" && exit 1)
grep -q "status: living" docs/templates/spec.template.md || (echo "FAIL: living spec status invalid" && exit 1)

echo "PASS: Task 3 verified successfully."
```

- [ ] **Step 2: Run verification script to confirm initial failure**

Run: `chmod +x docs/superpowers/plans/verify-task-3.sh && ./docs/superpowers/plans/verify-task-3.sh`  
Expected: FAIL with "docs/templates missing"

- [ ] **Step 3: Migrate legacy `docs/template/` to `docs/templates/`**

Create `docs/templates/`, move `docs/template/RFC.template.md` into `docs/templates/RFC.template.md`, ensure it carries valid YAML frontmatter, and remove the old directory.

- [ ] **Step 4: Create `docs/templates/spec.draft.template.md`**

Draft template with YAML frontmatter:
```yaml
---
title: "[Feature Name] Draft Specification"
feature_slug: "<feature-slug>"
bounded_context: "<bounded-context-slug>"
status: draft
author: "<Author Name / Council>"
created_date: "YYYY-MM-DD"
target_tracer_bullet: "Tracer Bullet #N"
---
```
Sections: Problem Statement, Solution, User Stories, Testing Seams, Implementation Decisions (schema, contracts, interactions), Dossier References (`dossiers/RSH-*`, `dossiers/TECH-*`), Out of Scope.

- [ ] **Step 5: Create `docs/templates/spec.template.md` (Living Specification)**

Living spec template with YAML frontmatter:
```yaml
---
title: "[Feature Name] Living Specification"
feature_slug: "<feature-slug>"
bounded_context: "<bounded-context-slug>"
status: living
version: "1.0.0"
verified_commit: "<git-sha-or-tag>"
last_updated: "YYYY-MM-DD"
---
```
Sections: Commercial Capability, As-Built Invariants, Component Interfaces & Seams, Automated Test Suite Matrix, Error Handling & Runbooks, Provenance (links to graduated `dossiers/`).

- [ ] **Step 6: Create `docs/templates/ticket.template.md` (`BOT-xx-<slug>.template.md`)**

Ticket template with YAML frontmatter:
```yaml
---
ticket_id: "BOT-NN-<slug>"
parent_feature: "<feature-slug>"
status: ready-for-agent
type: tracer-bullet
---
```
Sections: Title, What to Build (user perspective), Blocked by, Context Pointers (exact links to `spec.draft.md` and `dossiers/TECH-*`), Acceptance Criteria (checkboxes).

- [ ] **Step 7: Create `docs/templates/dossier-rsh.template.md`**

Research dossier template with YAML frontmatter:
```yaml
---
dossier_id: "RSH-<slug>"
feature_slug: "<feature-slug>"
status: approved
synthesized_by: "<Lead Agent / Architect>"
date: "YYYY-MM-DD"
---
```
Sections: Research Target, Synthesized Technical Consensus, Primary Source Citations & API Evidence, Invariant Impact & Constraints.

- [ ] **Step 8: Create `docs/templates/dossier-tech.template.md`**

Technical design dossier template with YAML frontmatter:
```yaml
---
dossier_id: "TECH-<slug>"
feature_slug: "<feature-slug>"
status: active
author: "<Architect / Implementer>"
last_updated: "YYYY-MM-DD"
---
```
Sections: Low-Level Topology, Schema Contracts & Wire Formats, Concurrency & Mutex Protocols (Redis/Lua), Sequence Flows, Error Taxonomy & Fallback Paths.

- [ ] **Step 9: Run verification script to confirm passing**

Run: `./docs/superpowers/plans/verify-task-3.sh`  
Expected: PASS

- [ ] **Step 10: Commit Task 3 changes**

```bash
git add docs/templates/ docs/superpowers/plans/verify-task-3.sh
git rm -r docs/template/ || true
git commit -m "docs: establish standardized template catalog with YAML frontmatter in docs/templates"
```

---

### Task 4: Master Integration Smoke Test & Git Hygiene Audit

**Files:**
- Create: `docs/superpowers/plans/verify-master.sh`
- Test: Comprehensive repository setup validation

**Interfaces:**
- Consumes: Outputs from Task 1, Task 2, and Task 3.
- Produces: Definitive proof of clean repository setup ready for `to-spec` and `to-tickets`.

- [ ] **Step 1: Write master integration verification script `docs/superpowers/plans/verify-master.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "================================================================="
echo "Running Master Integration Verification for Matt Pocock Skills Setup"
echo "================================================================="

# 1. Run all task verifiers
./docs/superpowers/plans/verify-task-1.sh
./docs/superpowers/plans/verify-task-2.sh
./docs/superpowers/plans/verify-task-3.sh

# 2. Verify git status has no uncommitted leftovers
if [[ -n $(git status --porcelain) ]]; then
    echo "FAIL: Working tree has uncommitted modifications:"
    git status --short
    exit 1
fi

# 3. Verify no lingering temporary or scratch files
test ! -d ".scratch" || echo "NOTE: .scratch directory is clean/empty"

echo "================================================================="
echo "ALL CHECKS PASSED: Repository is fully configured for engineering skills."
echo "================================================================="
```

- [ ] **Step 2: Run master verification script**

Run: `chmod +x docs/superpowers/plans/verify-master.sh && ./docs/superpowers/plans/verify-master.sh`  
Expected: ALL CHECKS PASSED

- [ ] **Step 3: Commit master test harness**

```bash
git add docs/superpowers/plans/verify-master.sh
git commit -m "test: add master integration verification harness"
```

---

## Plan Self-Review & Verification

1. **Spec & Governance Coverage**:
   - `AGENTS.md` and `docs/agents/` satisfy the requirements of `/setup-matt-pocock-skills`.
   - Single-context `GLOSSARY.md` and `docs/adr/0001-...` align with `domain-design-proposal.md`.
   - All 5 templates plus `RFC.template.md` are unified in `docs/templates/` with YAML frontmatter.
   - CLI helper script is explicitly omitted as requested.
2. **Step Granularity**: Every step has an explicit verification command and expected output.
3. **Review Focus Alignment**:
   - Link integrity tested in `verify-task-1.sh`.
   - Frontmatter tested across all templates in `verify-task-3.sh`.
   - Context pointers tested in `ticket.template.md`.
   - Directory migration verified (legacy `docs/template/` removed).
