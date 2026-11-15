# SDD Governance Documentation and Domain Proposal Alignment Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Formally document the repository's Spec-Driven Development (SDD) governance in `docs/agents/spec-driven-development.md`, integrate it into `AGENTS.md`, and update `docs/architecture/domain-design-proposal.md` (Sections 7 & 8) to distinguish ongoing specifications (`.scratch/`) from living specifications (`docs/specs/`) powered by `bin/rkb`.

**Architecture:** Establish a single authoritative SDD operating guide in `docs/agents/` that unifies the four pillars agreed upon during grilling: two-phase lifecycle, context-shielding dossier pipeline, delta grammar with Scenario Loss Guard, and `bin/rkb` CLI workflows. Update the canonical domain proposal to reference this guide and use `bin/rkb` feature slugs, preserving all DDD tactical models in Sections 1–6.

**Tech Stack:** Markdown, Posix Shell harnesses (`verify-master.sh`, `verify-rkb-cli.sh`), `bin/rkb` CLI binary.

**Spec:** [docs/architecture/domain-design-proposal.md](file:///home/rizz/dev/rkb-chatbot/docs/architecture/domain-design-proposal.md), [AGENTS.md](file:///home/rizz/dev/rkb-chatbot/AGENTS.md), and [docs/agents/issue-tracker.md](file:///home/rizz/dev/rkb-chatbot/docs/agents/issue-tracker.md).

## Global Constraints

- **Single Source of Truth**: `docs/specs/<bounded-context>/<feature-slug>/` holds strictly graduated, living specifications that match verified code on `main`.
- **Ephemeral Staging**: Active work resides strictly inside `.scratch/<feature-slug>/` and is pruned upon graduation.
- **Context-Shielding**: Atomic tickets (`issues/BOT-<NN>-<slug>.md`) use relative context pointers to dossiers and specs; raw implementation code and multi-page research transcripts SHALL NOT be pasted into tickets.
- **CLI Authority**: All lifecycle operations (feature scaffolding, dossier creation, ticket mutation, frontier analysis, instructions synthesis, and graduation) MUST use `bin/rkb`.
- **Agent Style Discipline**: Prose must strictly follow `agent-style v0.9.0` (active voice, concrete terms, no casual dashes, Title Case headings, no conversational summary closers).

## Review Focus

1. **Dead Links in AGENTS.md and Proposal**: Document links to `docs/agents/spec-driven-development.md` must resolve to real files on disk. (Pin with file existence check).
2. **Inconsistent Feature Slugs**: Feature slugs in the traceability matrix of `domain-design-proposal.md` must be valid kebab-case accepted by `bin/rkb feature new`.
3. **Loss of DDD Tactical Models**: Edits to `domain-design-proposal.md` must leave Sections 1 through 6 intact without deleting any domain diagrams or entity definitions.
4. **Master Verification Regression**: Changes to `AGENTS.md` or templates must not break `docs/superpowers/plans/verify-master.sh`.
5. **Scenario Loss Guard Alignment**: The delta spec documentation in `spec-driven-development.md` must match the exact algorithmic behavior implemented in `tools/rkb-cli/src/core/spec-merger.ts`.

---

### Task 1: Author Authoritative SDD Governance Guide & Update AGENTS.md

**Files:**
- Create: `docs/agents/spec-driven-development.md`
- Modify: `AGENTS.md:9-42`
- Test: Verification via shell check and `verify-master.sh`

**Interfaces:**
- Consumes: Rules defined in `AGENTS.md`, `issue-tracker.md`, and `triage-labels.md`.
- Produces: `docs/agents/spec-driven-development.md` referenced by agents as the definitive SDD guide.

- [x] **Step 1: Write `docs/agents/spec-driven-development.md`**

Structure the document with:
1. **Overview & Principles**: JIT Tracer Bullets over Big Spec Upfront (BSUF), zero doc pollution.
2. **The Two-Phase Lifecycle**:
   - *Phase 1: In-Flight & Ongoing Staging (`.scratch/<feature-slug>/`)*: Ephemeral workspace containing `spec.draft.md`, `dossiers/`, and `issues/BOT-<NN>-<slug>.md`.
   - *Phase 2: Graduated Living Specifications (`docs/specs/<bounded-context>/<feature-slug>/`)*: Permanent living documentation (`status: living`, versioned, verified commit SHA, migrated dossiers, pruned `.scratch/`).
3. **Context-Shielding Dossier Pipeline**:
   - Distinction between `RSH-<slug>.md` (distilled research consensus & links) and `TECH-<slug>.md` (wire contracts, schemas, state machine definitions).
   - Rules for tickets using Context Pointers (`[Link Text](relative/path.md#section)`).
4. **Delta Specifications & Scenario Loss Guard**:
   - Delta grammar: `ADDED Requirements`, `MODIFIED Requirements`, `REMOVED Requirements`.
   - Behavioral scenario syntax: `#### Scenario: <Name>` with `WHEN ... THEN ...` Gherkin format.
   - Algorithmic enforcement: `rkb graduate` aborts if draft drops scenarios present in living spec.
5. **`bin/rkb` CLI Playbook**:
   - Command reference table: `feature new`, `dossier new`, `ticket new`, `ticket claim`, `ticket resolve`, `frontier`, `validate`, `instructions`, `graduate`.
   - Flag discipline: `--json` for machine envelopes on stdout, diagnostic logging on stderr.
   - Standardized exit codes (0 = Success, 1 = Validation failure, 2 = Argument error, 3 = IO error).

- [x] **Step 2: Update `AGENTS.md` to link SDD Guide**

Add `### Spec-driven development` under `## Agent skills` in `AGENTS.md`:
```markdown
### Spec-driven development

Two-phase lifecycle (ongoing staging in `.scratch/` vs living specs in `docs/specs/`) powered by `bin/rkb`. See `docs/agents/spec-driven-development.md`.
```
Align the summary block under `## Spec-Driven Development (SDD) Workflow` to directly point to `docs/agents/spec-driven-development.md`.

- [x] **Step 3: Verify document links and formatting**

Run:
```bash
test -f docs/agents/spec-driven-development.md && grep -q "docs/agents/spec-driven-development.md" AGENTS.md
```
Expected: Exit code 0.

- [x] **Step 4: Run repository master verification**

Run:
```bash
./docs/superpowers/plans/verify-master.sh
```
Expected: ALL CHECKS PASSED.

- [x] **Step 5: Commit Task 1 changes**

```bash
git add docs/agents/spec-driven-development.md AGENTS.md
git commit -m "docs(agents): document authoritative spec-driven development governance and link in AGENTS.md"
```

---

### Task 2: Align Domain Design Proposal with SDD Two-Phase Lifecycle & `bin/rkb`

**Files:**
- Modify: `docs/architecture/domain-design-proposal.md:685-837`
- Test: Structural review and link validation

**Interfaces:**
- Consumes: `docs/agents/spec-driven-development.md` and `bin/rkb` command signatures.
- Produces: Updated Sections 7 and 8 of `domain-design-proposal.md` aligning directory structures and execution roadmaps.

- [ ] **Step 1: Update Section 7.1 (Directory Blueprint) in `docs/architecture/domain-design-proposal.md`**

Replace the monolithic `docs/specs/.../tickets/` tree with the Two-Phase Lifecycle diagram:
1. Ongoing Staging Phase (`.scratch/<feature-slug>/`):
   ```text
   .scratch/
   ├── <feature-slug>/
   │   ├── spec.draft.md
   │   ├── dossiers/
   │   │   ├── RSH-<feature-slug>.md
   │   │   └── TECH-<feature-slug>.md
   │   └── issues/
   │       ├── BOT-01-<slug>.md
   │       └── BOT-02-<slug>.md
   ```
2. Living Specifications Phase (`docs/specs/<bounded-context>/<feature-slug>/`):
   ```text
   docs/specs/
   ├── terroir-advisory-catalog/
   │   └── <feature-slug>/
   │       ├── spec.md  (status: living)
   │       └── dossiers/
   ├── order-lifecycle/
   ├── settlement-reconciliation/
   └── document-fulfillment/
   ```

- [ ] **Step 2: Update Section 7.2 (User Story Traceability Matrix)**

Ensure all target feature paths reflect the Bounded Context mapping and kebab-case feature slugs compatible with `bin/rkb feature new`:
- `conversational-intake`
- `dynamic-qris`
- `brewing-consultation`
- `multi-channel-delivery`
- `inventory-reservation`
- `settlement-matching`
- `unique-code-allocation`
- `pdf-compilation`
- `terroir-defense`
- `expiry-rollback`

- [ ] **Step 3: Update Section 8.3 (Operational Hand-off) to Document `bin/rkb` Workflows**

Replace generic `to-specs` and `to-tickets` references with concrete `bin/rkb` CLI commands:
- Inisiasi: `./bin/rkb feature new <slug> --context=<context>`
- Dossier: `./bin/rkb dossier new <rsh|tech> <slug> "<title>"`
- Tiket: `./bin/rkb ticket new <slug> <number> "<title>" --blocked-by=<ids> --status=needs-triage`
- Analisis: `./bin/rkb frontier <slug>` & `./bin/rkb instructions <slug> <ticket-id>`
- Validasi & Kelulusan: `./bin/rkb validate <slug>` & `./bin/rkb graduate <slug> <context>`
Include direct link to [docs/agents/spec-driven-development.md](file:///home/rizz/dev/rkb-chatbot/docs/agents/spec-driven-development.md).

- [ ] **Step 4: Verify Sections 1–6 are intact**

Run diff check against `HEAD` for lines 1–684 to confirm zero regressions in domain exploration and tactical models:
```bash
git diff HEAD -- docs/architecture/domain-design-proposal.md | grep -E "^[-+][#]{2,3} [1-6]\." || true
```
Expected: Empty output (Sections 1 through 6 unchanged).

- [ ] **Step 5: Commit Task 2 changes**

```bash
git add docs/architecture/domain-design-proposal.md
git commit -m "docs(architecture): align domain proposal with sdd two-phase lifecycle and rkb cli"
```

---

### Task 3: Execute Full Master Verification & Regression Suite

**Files:**
- Execute: `docs/superpowers/plans/verify-master.sh`
- Execute: `docs/superpowers/plans/verify-rkb-cli.sh`
- Execute: `./bin/rkb validate --all`

**Interfaces:**
- Consumes: All updated documentation and compiled CLI binary.
- Produces: 100% verified repository state on `main`.

- [ ] **Step 1: Execute repository governance verification**

Run:
```bash
./docs/superpowers/plans/verify-master.sh
```
Expected: `ALL CHECKS PASSED: Repository is fully configured for engineering skills.`

- [ ] **Step 2: Execute CLI test and verification harness**

Run:
```bash
./docs/superpowers/plans/verify-rkb-cli.sh
```
Expected: `ALL CHECKS PASSED: rkb CLI is compiled, verified, and operational.` (All 57 unit tests pass).

- [ ] **Step 3: Test `bin/rkb validate` on clean repo**

Run:
```bash
./bin/rkb validate --all
```
Expected: Clean validation with zero errors.

- [ ] **Step 4: Verify git status is clean**

Run:
```bash
git status --porcelain
```
Expected: Empty output.

- [ ] **Step 5: Final hand-off confirmation**

Present completed deliverables, updated files, and instructions for next feature development.

---

## Plan Self-Review & Verification

1. **Spec & Requirements Alignment**:
   - Directly addresses user request to document SDD in `docs/agents/` and align `domain-design-proposal.md`.
   - Incorporates all 4 pillars from Grilling Round 2 (lifecycle, dossiers, scenario guard, `bin/rkb`).
   - Guarantees Sections 1–6 of `domain-design-proposal.md` are untouched.
2. **Step Granularity**: Every step has an exact target, command, and expected output.
3. **Review Focus Handled**: Dead links, inconsistent slugs, loss of tactical models, and verification suites are explicitly pinned in test steps.
