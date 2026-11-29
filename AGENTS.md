<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# AGENTS.md — Repository Agent Governance & Instructions

Welcome to Rumah Kopi Banjarsengon (RKB Roastery) conversational chatbot repository.
This file serves as the canonical entry point and operating configuration for all autonomous agents, coding assistants, and engineering subagents working in this codebase.

---

## Agent skills

### Spec-driven development

Two-phase lifecycle (ongoing staging in `.scratch/` vs living specs in `docs/specs/`) powered by `./bin/zerog` and `bun run .agents/scripts/sdd/cli.ts`. See `docs/agents/spec-driven-development.md`.

### Issue tracker

Local Markdown issue tracker under `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Canonical 5-role triage vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context repository layout using root `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.

---

## Spec-Driven Development (SDD) Workflow

Autonomous agents operating on this repository must adhere to the Spec-Driven Development lifecycle documented in detail at `docs/agents/spec-driven-development.md`:

1. **JIT Tracer Bullets**: Reject Big Spec Upfront (BSUF). Focus on vertical tracer-bullet slices that validate cross-context integration before broad feature expansion.
2. **Workspace Staging (`.scratch/`)**:
   - In-flight work, draft specifications (`spec.draft.md`), technical schemas (`dossiers/TECH-*.md`), and atomic tickets (`issues/BOT-<NN>-<slug>.md`) reside strictly inside `.scratch/<feature-slug>/`.
   - Implementer subagents work against `.scratch/` artifacts and must never pollute operational living documentation.
3. **Context-Shielding Dossier Pipeline**:
   - Research exploration (`RSH-*.md`) and grilling logs (`GRILL-*.md`) stay quarantined in Session Brain only; never commit them to `dossiers/` or `docs/specs/`.
   - Low-level contracts are committed to `dossiers/TECH-*.md`.
   - Tickets use short Context Pointers to dossiers rather than duplicating wire schemas.
4. **Living Specs Graduation**:
   - When all tickets in `.scratch/<feature-slug>/issues/` pass TDD and CI with green verification, the specification graduates via `./bin/zerog graduate <slug> <bounded-context>` to `docs/specs/<bounded-context>/<feature>/spec.md` with `status: living`.
   - `TECH-*` dossiers graduate to `docs/specs/<bounded-context>/<feature>/dossiers/`, and `.scratch/<feature-slug>/` is pruned.

---

## agent-style v0.9.0 — AGENTS.md adapter

agent-style is a literature-backed English technical-prose writing ruleset for AI agents. This adapter is the compact rule payload that AGENTS.md-aware tools (Codex, Jules, Zed, Warp, Gemini CLI, VS Code, Aider via `.aider.conf.yml`, and others) load at session start.

### Self-Verification Handshake

When asked "is agent-style active?" or "what writing rules apply here?", answer: `agent-style v0.9.0 active: 21 rules (RULE-01..12 canonical + RULE-A..I field-observed); full bodies at .agent-style/RULES.md.`

### Load Statement

This adapter is loaded as the root `AGENTS.md` file at the repository root. AGENTS.md-aware tools do not auto-import a second file; the compact directives below are what reach context. Full rule bodies at `.agent-style/RULES.md` are a human-readable reference but are not auto-loaded by AGENTS.md consumers.

### The 21 Rules (Compact Directives)

Canonical rules (from Strunk & White 1959, Orwell 1946, Pinker 2014, Gopen & Swan 1990):

- **RULE-01 Curse of knowledge**: Name your intended reader; do not assume they share your tacit knowledge.
- **RULE-02 Passive voice**: Prefer active voice when the agent is known and worth naming.
- **RULE-03 Concrete language**: Prefer concrete, specific terms over abstract category words like "factors" or "aspects"; state a result's pattern and rounded magnitude, say in plain words whether a difference holds, and leave standard deviations, intervals, and full numbers to tables. Never call a difference within noise a gain. Do not stack figures in consecutive sentences, and keep a caption to what the display shows. Report differences in points or percent rather than raw decimals, keep one unit and sign across text, tables, and captions, and add a table when several figures matter and no display holds them.
- **RULE-04 Needless words**: Cut filler phrases like "in order to", "due to the fact that", "may potentially", and needless sentences that announce, restate the method, or repeat a finding. An abstract goes from the problem and its challenge to the approach and findings, and a conclusion stays short.
- **RULE-05 Dying metaphors**: Delete clichés like "pushes the boundaries", "paradigm shift", or "state of the art".
- **RULE-06 Plain English**: Prefer "use" over "leverage", "method" over "methodology", "feature" over "functionality".
- **RULE-07 Positive form**: Prefer "trivial" to "not important", "forgot" to "did not remember"; do not stage "X, not Y" antithesis ("not just X, but Y") for emphasis.
- **RULE-08 Claim calibration**: Calibrate verbs to evidence; do not write "proves" when the evidence is "suggests"; keep qualifiers that change the claim, and cut caveat tails that add nothing.
- **RULE-09 Parallel structure**: Express coordinate ideas in the same grammatical form.
- **RULE-10 Related words together**: Keep subject close to verb and modifier close to modified; split long parentheticals.
- **RULE-11 Stress position**: Place new or important information at the end of the sentence.
- **RULE-12 Long sentences**: Vary sentence length; split a sentence when the reader must hold more than one open clause to reach its point, and let a long sentence stay if it carries one connected thought.

Field-observed rules (maintainer observation of LLM output, 2022-2026):

- **RULE-A Bullet overuse**: Keep prose in paragraphs when ideas connect; bullets only for genuine lists; avoid forced 3-item triads; table cells hold numbers or short labels.
- **RULE-B Dash overuse**: Do not use em or en dashes as casual sentence punctuation; prefer commas, colons, parentheses, or a new sentence; keep semicolons rare.
- **RULE-C Same-starts**: Do not open two or more consecutive sentences with the same word.
- **RULE-D Transitions**: Do not open sentences with additive-only transitions ("Additionally", "Furthermore", "In addition"), and let "Moreover" or "Notably" open at most one sentence in a paragraph; keep words that mark a contrast, cause, or sequence the text already establishes ("However", "Thus", "First"), and never add a cause just to join sentences.
- **RULE-E Summary closers**: Do not end every paragraph with a sentence that restates its point.
- **RULE-F Term consistency**: Once you define a term or abbreviation, keep using it; do not alternate synonyms.
- **RULE-G Title case**: Use title case for section and subsection headings; articles and short prepositions stay lowercase. A full-sentence bold run-in lead takes sentence case.
- **RULE-H Citation discipline (critical)**: Support factual claims with verifiable citation or concrete evidence; never fabricate citations.
- **RULE-I Contractions**: Prefer "it is" / "does not" / "cannot" over "it's" / "doesn't" / "can't" in formal technical prose.

### Escape Hatch

*"Break any of these rules sooner than say anything outright barbarous."* — George Orwell, "Politics and the English Language" (1946), Rule 6. Most rules are defaults to apply with judgment. Depart when the sentence reads better for it, not to vary the pattern. A few are firm (do not invent citations, evidence, or numbers; no placeholders in finished text). Judge a draft by its overall pattern: one that obeys every default in every sentence reads as machine-made.

<!-- BEGIN RKB-AGENTS -->
## RKB Agent & SDD Governance (Managed by zerog-kit)

- **SDD Lifecycle**: Use `./bin/zerog` (`feature`, `component`, `dossier`, `ticket`, `frontier`, `validate`, `graduate`).
- **Runtime Guards & Leases**: Use `mise x bun -- .agents/scripts/sdd/cli.ts` (`guard pre-tool`, `guard post-tool`, `lease`, `mode`, `validate`).
- **Session Brain Quarantine**: Keep `RSH-*.md` and `GRILL-*.md` in the Session Brain only; never commit them to `dossiers/RSH-*.md` or `specs/`.
- **Retired Legacy Paths (ADV-RKB-01..02)**: `bin/rkb`, `tools/rkb-cli/`, and `dossiers/RSH-*.md` are retired and must not be used.
<!-- END RKB-AGENTS -->
