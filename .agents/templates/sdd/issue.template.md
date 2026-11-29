---
id: RKB-XXX
title: "<Architecture or Research Issue Title>"
feature_slug: "<feature-slug>"
status: open
ticket_role: architecture # architecture | research (implementation is FORBIDDEN)
priority: normal
approved_dossiers: []
decision_owner: "<architect | researcher | lead-orchestrator>"
timebox: "<e.g. 2h | 1d>"
blocked_by: []
context_pointers: []
created_at: "<YYYY-MM-DD>"
# NOTE: verification_command is FORBIDDEN in issues/ (INV-SDD-06).
---

# RKB-XXX: <Architecture or Research Issue Title>

> **Phase 1 Gate (`INV-SDD-06`):** No `verification_command` YAML key is permitted in `issues/`. Keep raw exploration notes (`RSH-*.md`, `GRILL-*.md`) in Session Brain only—never commit them to `.scratch/`, `dossiers/`, or `docs/specs/`. Transition `status` to `resolved` only after `approved_dossiers` lists at least one accepted `TECH-XXX` dossier.

<!-- AUTHORING GUARDRAILS (DO / DON'T)
DO:
1. Choose ONE `ticket_role`: `research` (complete Section 3A, remove 3B) or `architecture` (complete Section 3B, remove 3A).
2. Separate Observed Evidence (command outputs, p99 latencies, verified file paths) from Assumptions.
3. Always evaluate `Option 0: Do Nothing` in Section 3B before proposing new components or protocols.
4. Keep all candidate options in 3B at the SAME level of abstraction (do not compare a protocol to a library flag).
5. Record exact conclusion limits in Section 5 so Phase 2 implementers do not over-extrapolate spike findings.
6. Route every blocking open question in Section 4 to an explicit owner and target `TECH-XXX` dossier.

DON'T:
1. Do NOT add a `verification_command` YAML key in frontmatter (`INV-SDD-06` hard failure).
2. Do NOT write Phase 2 implementation tasks, file-level checklists, or Gherkin tickets inside `issues/`.
3. Do NOT commit `RSH-*.md` or `GRILL-*.md` notes into `dossiers/` or `specs/` (Session Brain only).
4. Do NOT reference meta-harness CLI commands or external kit paths; use `.agents/scripts/...` and `.agents/templates/sdd/`.
5. Do NOT set `status: resolved` while `approved_dossiers` is empty.
-->

## 1. Context, Problem & Evidence

- **Quantified Problem Statement:**
  - [Describe the architectural ambiguity, latency/concurrency bottleneck, or contract gap with measurable impact—e.g., p99 latency, error rate, lock contention, or token ceiling.]
- **Observed Evidence vs. Assumptions:**
  - *Observed (Verified):*
    - [Exact file path, symbol, benchmark output, or log line observed in this repo/runtime.]
    - [Baseline metric with sample size or test condition.]
  - *Assumptions (To Confirm or Falsify):*
    - [Unverified hypothesis that Section 3 must test or resolve.]
- **Affected Surfaces & Prior Decisions:**
  - *Surfaces:* `[workflows/** | workers/** | hermes/** | scripts/lua/** | .agents/**]`
  - *One-Way Door Impact:* `[Yes/No — list matching ONE_WAY_DOOR_GLOBS if any]`
  - *Prior Decisions:* [Link existing `TECH-XXX` dossiers or `PRD.md` constraints: Pola A `< 50 ms`, `rkb_internal` (`172.28.10.0/24`), Redis `noeviction` + AOF, Zero-Write Sheets.]

## 2. Goals, Non-Goals & Decision Drivers

- **Phase 1 Goals:**
  - [Specific architectural decision or falsified research hypothesis required before Phase 2 slicing.]
  - [Target `TECH-XXX` contract(s) to produce in `../dossiers/`.]
  - [Explicitly bound the blast radius before `planner` generates Phase 2 tickets.]
- **Non-Goals (Explicitly Excluded):**
  - [Out-of-scope features, premature optimizations, or adjacent domains deferred to future issues.]
  - [Deferred UI, reporting, or secondary integrations.]
- **Decision Drivers:**
  - *Hard Constraints (Must Satisfy):*
    - [e.g., Pola A Fast-ACK `< 50 ms` p99 at n8n webhook ingress.]
    - [e.g., `rkb_internal` (`172.28.10.0/24`) network isolation; Hermes has zero direct public ingress.]
    - [e.g., Atomic Redis Lua CAS state transitions; Zero-Write Sheets invariant.]
  - *Preferences (Optimize When Possible):*
    - [e.g., Minimal LOC, zero new runtime dependencies, single-roundtrip Redis Lua.]

| Driver ID | Type | Criterion | Target / Threshold | Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| D-01 | Hard | Pola A Ingress Latency | `p99 < 50 ms` | L2 Webhook Benchmark |
| D-02 | Hard | Network Isolation | `rkb_internal` only | `edge/cli.ts check` |
| D-03 | Hard | State Atomicity | Zero negative stock / race | L3 Lua Test (`16379`) |
| D-04 | Pref | Implementation Footprint | Minimal LOC, no new deps | Code / diff review |

## 3. Investigation Plan OR Design Space

> Complete **3A** for `ticket_role: research` OR **3B** for `ticket_role: architecture`. Remove the unused subsection when authoring.

### 3A. Research Spike Protocol (`ticket_role: research`)

- **Single Research Question:**
  - [One sharp, answerable question—e.g., "Can SQLite FTS5 `SessionDB` sustain 20 concurrent read/write turns under `rkb_internal` without `SQLITE_BUSY`?"]
- **Falsifiable Hypothesis:**
  - [If `<configuration/mechanism>` is applied under `<workload>`, then `<metric>` remains `<threshold>`; otherwise reject.]
- **Smallest Useful Check:**
  - [Minimal isolated benchmark, `ast-grep` structural query, or L3 Redis (`16379`) reproduction command.]
- **Disposable Prototype Flag:**
  - `disposable_prototype: true | false` — [If `true`, spike code lives in scratch/tmp only and MUST NOT be promoted as production code.]
- **Measurable Decision Criteria:**
  - *Confirm if:* [Quantitative pass threshold met across N runs.]
  - *Reject / Pivot if:* [Quantitative failure threshold or invariant violation.]
- **Timebox & Early-Stop Trigger:**
  - `timebox: <e.g. 2h>` — [Stop immediately if a hard constraint is violated or hypothesis is falsified early.]
- **Spike Isolation Rule:**
  - Run untrusted scripts or external probes under read-only/offline sandbox isolation; never mutate production state.

### 3B. Candidate Options & Trade-Offs (`ticket_role: architecture`)

> Present `Option 0` and all candidate options at the **same level of abstraction**.

#### Option 0: Do Nothing (Baseline / Status Quo)
- **Summary:** Keep current behavior/topology unchanged.
- **Good (vs. Drivers):** Zero migration risk, zero new code, no `ONE_WAY_DOOR_GLOBS` edits.
- **Bad (vs. Drivers):** [Which hard constraint or quantified problem remains unsolved.]
- **Neutral:** [Operational traits that remain unchanged.]
- **Blast Radius & Rollback:** None.

#### Option 1: <Primary Candidate Architecture>
- **Summary:** [Concrete mechanism, trust boundary, and data/control flow.]
- **Good (vs. Drivers):** [How it satisfies hard constraints and preferences.]
- **Bad (vs. Drivers):** [Complexity, latency overhead, lock contention, or operational cost.]
- **Neutral:** [Trade-offs that neither help nor hurt drivers.]
- **Blast Radius & Rollback:** [Affected `ONE_WAY_DOOR_GLOBS`, state migration, and deterministic rollback steps.]

#### Option 2: <Alternative Candidate Architecture>
- **Summary:** [Distinct alternative at the same abstraction level.]
- **Good (vs. Drivers):** [Strengths against drivers.]
- **Bad (vs. Drivers):** [Weaknesses against drivers.]
- **Neutral:** [Unchanged traits.]
- **Blast Radius & Rollback:** [Affected surfaces and rollback steps.]

#### Option Comparison Matrix (MADR 4.0)

| Option | Satisfies Hard Drivers? | Complexity | One-Way Door? | Rollback Effort | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Option 0: Do Nothing | No | None | No | None | Rejected |
| Option 1: `<Primary>` | Yes | Low / Medium | `[yes \| no]` | Low | Candidate |
| Option 2: `<Alternative>` | Partial | Medium / High | `[yes \| no]` | Medium | Candidate |

<!-- WORKED rkb-chatbot MINI-EXAMPLES (Strip or replace with real issue content)
Example A (ticket_role: research — Redis Lua EVALSHA Spike):
- Research Question: Does `EVALSHA` fallback on `NoScriptError` add > 5 ms p99 overhead on `rkb-redis:6379`?
- Hypothesis: Preloading SHA via `register_script` keeps p99 < 2 ms; cold `NoScriptError` reload occurs <= 1x per restart.
- Smallest Check: 500-iteration Bun script against L3 Redis (`16379`) measuring `EVALSHA` vs `NoScriptError` recovery.
- Disposable Prototype: `true` (run in scratch, discard script after recording metrics in Section 5).
- Decision Criteria: Confirm if p99 < 2 ms and 0 lost stock decrements; Reject if > 5 ms or race detected.

Example B (ticket_role: architecture — Pola A Fast-ACK Ingress):
- Context: Synchronous n8n -> Hermes `/v1/chat/completions` takes 1.8 s p95, breaching Telegram 50 ms Fast-ACK and triggering duplicate webhooks.
- Option 0 (Do Nothing): Keep synchronous call -> fails Pola A `< 50 ms` hard constraint.
- Option 1 (Redis Stream + Idempotency Lock): `SET idemp:tg:{update_id} 1 NX EX 900` + `XADD rkb:ingress * ...` -> `< 8 ms` p99, preserves `rkb_internal` decoupling.
- Option 2 (In-Memory n8n Queue): Loses durability on container restart and lacks cross-worker `update_id` deduplication.

Example C (ticket_role: architecture — Hermes rkb_internal SessionDB):
- Context: Concurrent Telegram turns contend on SQLite `SessionDB` inside `rkb_internal` (`172.28.10.0/24`).
- Option 0 (Do Nothing): Default journal mode -> `SQLITE_BUSY` under 5+ concurrent turns.
- Option 1 (WAL + `busy_timeout=3000` + Single-Writer Queue): Eliminates `SQLITE_BUSY` with zero external DB dependency.
- Option 2 (Migrate SessionDB to Postgres): Violates minimal footprint and adds container operational overhead.
-->

## 4. Open Questions & Cross-Cutting Risks

| ID | Category | Open Question / Cross-Cutting Risk | Owner | Blocking? | Target `TECH-XXX` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Q-01 | Interface | [Contract, payload schema, or CLI envelope ambiguity] | `<owner>` | `yes \| no` | `TECH-XXX` |
| Q-02 | Failure Mode | [Timeout, partial write, Lua `false` vs `nil`, or retry storm] | `<owner>` | `yes \| no` | `TECH-XXX` |
| Q-03 | Security / Trust | [Trust boundary crossing, `rkb_internal` egress, PII redaction] | `<owner>` | `yes \| no` | `TECH-XXX` |
| Q-04 | Concurrency / State | [Redlock TTL, ZSET `10..99`/`100..999` collision, or AOF durability] | `<owner>` | `yes \| no` | `TECH-XXX` |

## 5. Evidence Log & Findings

- **Observed Results & Metrics:**
  - `[YYYY-MM-DD]` — [Command/experiment run, exact exit code, p50/p99 latency, or token/line measurement.]
  - `[YYYY-MM-DD]` — [Secondary validation run or negative/edge check.]

| Run ID | Date | Command / Probe | Observed Metric / Exit Code | Conclusion |
| :--- | :--- | :--- | :--- | :--- |
| E-01 | `<YYYY-MM-DD>` | `<scoped command>` | `<p99 / exit 0>` | `<Confirmed / Falsified>` |
| E-02 | `<YYYY-MM-DD>` | `<scoped command>` | `<p99 / exit 0>` | `<Confirmed / Falsified>` |

- **Artifact Status:**
  - [Link any accepted `TECH-XXX` dossier drafted in `../dossiers/TECH-XXX-<topic>.md` or disposable spike notes in Session Brain.]
  - [Record whether any disposable spike files were removed.]
- **Remaining Unknowns & Conclusion Limits:**
  - [Explicitly state what was NOT tested (e.g., production burst load, multi-node failover) so Phase 2 does not over-extrapolate.]
  - [State conditions under which this decision must be revisited.]
  - [List any non-blocking follow-up issues to file separately.]

## 6. Resolution Gate & Phase 2 Handoff

- **Resolution Verdict:** `Proceed | Pivot | Abandon | Deferred`
- **Decision Rationale:** [1–3 sentences tying Observed Evidence and Decision Drivers to the chosen option.]
- **Required Dossier Deliverables:**
  - [ ] Author `../dossiers/TECH-XXX-<topic>.md` using `.agents/templates/sdd/TECH-XXX.template.md` (`status: accepted`).
  - [ ] Populate `approved_dossiers: [TECH-XXX]` in this issue's frontmatter before setting `status: resolved`.
  - [ ] Verify Phase 1 gate passes: `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json`.
- **Phase 2 Slicing Constraints (For `planner` / `pm`):**
  - [ ] Maximum slice size (`estimate: 1`), disjoint `scope_paths`, and explicit `one_way_doors` if touching `ONE_WAY_DOOR_GLOBS`.
  - [ ] Required TDD layers (`L0`–`L3`) and evaluator (`tests/e2e/**`) handoff boundaries.
  - [ ] Wave ordering: list which slices can run in parallel vs. sequential `blocked_by` edges.

| Proposed Slice | `tdd_layer` | `blocked_by` | `one_way_doors` | Disjoint `scope_paths` |
| :--- | :--- | :--- | :--- | :--- |
| `RKB-XXX` (`<slice-1>`) | `L1` | `[]` | `[]` | `src/<domain>/<a.ts>` |
| `RKB-YYY` (`<slice-2>`) | `L3` | `[RKB-XXX]` | `scripts/lua/**` | `scripts/lua/<b.lua>` |

<!-- AUTHORING NOTES: Phase 1 -> Phase 2 Transition Protocol
1. Confirm `approved_dossiers` lists every `TECH-XXX` dossier required by this issue.
2. Confirm each listed `TECH-XXX` has `status: accepted` in `../dossiers/`.
3. Verify zero `verification_command` YAML key exists anywhere in this file.
4. Set `status: resolved` only after `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json` exits 0.
5. Hand off to `planner` / `pm` to create Phase 2 implementation tickets in `../tickets/` using `.agents/templates/sdd/ticket.template.md`.
-->

<!-- SELF-CHECK CHECKLIST (Verify before setting status: resolved)
- [ ] Zero `verification_command` YAML key in frontmatter (`INV-SDD-06`).
- [ ] `ticket_role` is strictly `architecture` or `research`.
- [ ] `RSH-*` / `GRILL-*` notes remain in Session Brain only, never committed in repo.
- [ ] Only ONE of 3A (`research`) or 3B (`architecture`, starting with `Option 0: Do Nothing`) is active.
- [ ] Every open question in Section 4 has an owner and target `TECH-XXX`.
- [ ] Section 5 records observed metrics, artifact status, and conclusion limits.
- [ ] Section 6 sets `Resolution Verdict` and Phase 2 wave slicing constraints.
- [ ] `approved_dossiers` is non-empty and `bun run .agents/scripts/sdd/cli.ts validate --feature <feature-slug> --json` passes.
- [ ] Zero meta-harness CLI or external kit path references.

END-OF-TEMPLATE: Replace all placeholder brackets `[...]` and `<...>` before setting `status: resolved`.
-->
