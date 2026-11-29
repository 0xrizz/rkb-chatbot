<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# Spec-Driven Development Operating Guide

This guide establishes the canonical Spec-Driven Development (SDD) operating standards for autonomous engineering agents and human contributors working within the Rumah Kopi Banjarsengon (RKB Roastery) codebase.

---

## 1. Core Principles

Spec-Driven Development coordinates software delivery through clear behavioral specifications and small, test-driven implementation units. This repository follows two strict operational tenets:

1. **Just-In-Time (JIT) Tracer Bullets**: Contributors must reject Big Spec Upfront (BSUF). Features evolve through vertical tracer bullets that prove end-to-end integration across services before expanding horizontal capabilities.
2. **Zero Documentation Pollution**: In-flight drafts, exploratory research, and working task tickets must never pollute the permanent living documentation directories. The `docs/specs/` hierarchy contains only verified specifications that match production code on `main`.

---

## 2. The Two-Phase Lifecycle

Specifications and tasks progress through two distinct, decoupled environments:

```
+-----------------------------------------------------------------------------------+
| Phase 1: In-Flight Staging (.scratch/<feature-slug>/)                             |
| Ephemeral workspace for autonomous agents and active implementation               |
| (Note: RSH-*.md and GRILL-*.md stay quarantined in Session Brain only)            |
|                                                                                   |
|  .scratch/<feature-slug>/                                                         |
|  ├── spec.draft.md              # Working draft with delta requirements           |
|  ├── dossiers/                  # Context-shielding architectural schemas         |
|  │   └── TECH-<feature-slug>.md # Low-level wire schemas and state machine        |
|  └── issues/                    # Atomic, DAG-coordinated tickets                |
|      ├── BOT-01-<slug>.md       # Atomic ticket (starts as needs-triage)          |
|      └── BOT-02-<slug>.md       # Atomic ticket (with Blocked by: references)     |
+-----------------------------------------------------------------------------------+
                                          |
                                          | ./bin/zerog graduate <slug> <bounded-context>
                                          | (Enforces 100% resolved tickets, green
                                          |  test suites, and Scenario Loss Guard)
                                          v
+-----------------------------------------------------------------------------------+
| Phase 2: Graduated Living Specifications (docs/specs/<bounded-context>/<slug>/)  |
| Permanent, version-controlled Single Source of Truth for verified systems         |
|                                                                                   |
|  docs/specs/<bounded-context>/<feature-slug>/                                     |
|  ├── spec.md                    # Living specification (status: living, v1.0.0+)  |
|  └── dossiers/                  # Relocated reference schemas (TECH-*)            |
|                                                                                   |
|  * Note: The .scratch/<feature-slug>/ workspace is automatically pruned upon      |
|    graduation, removing ephemeral ticket coordination overhead.                  |
+-----------------------------------------------------------------------------------+
```

### Phase 1: In-Flight Staging (`.scratch/<feature-slug>/`)
Every new capability begins in an isolated directory under `.scratch/<feature-slug>/`. This directory holds:
- **`spec.draft.md`**: The draft specification using delta requirement syntax.
- **`dossiers/`**: Technical wire contracts (`TECH-*.md`). Research (`RSH-*.md`) and grilling (`GRILL-*.md`) notes stay quarantined in Session Brain only.
- **`issues/`**: Atomic task tickets named `BOT-<NN>-<slug>.md`. Each ticket contains an explicit dependency list (`Blocked by:`), a canonical triage status, and links to relevant dossier sections.

Autonomous subagents work strictly within `.scratch/<feature-slug>/`.

### Phase 2: Graduated Living Specifications (`docs/specs/<bounded-context>/<feature-slug>/`)
When every ticket within `.scratch/<feature-slug>/issues/` achieves `status: resolved` and all automated test suites pass, the feature graduates:
- The specification compiles into `docs/specs/<bounded-context>/<feature-slug>/spec.md` with `status: living`.
- The compilation step records the current Git commit SHA and increments the semantic version.
- Supporting dossiers move into `docs/specs/<bounded-context>/<feature-slug>/dossiers/`.
- The staging directory `.scratch/<feature-slug>/` is permanently pruned.

---

## 3. Context-Shielding Dossier Pipeline

Autonomous language models suffer performance degradation when prompts contain hundreds of lines of raw API responses, preliminary debates, or duplicate database schemas. This repository uses a two-stage dossier pipeline to protect implementer agent context:

```mermaid
flowchart TD
    subgraph BrainContext ["Session Brain Quarantine"]
        RSH_Exploration["Research & Grilling Notes<br/>(RSH-*.md & GRILL-*.md)"]
    end

    subgraph ScratchWorkspace [".scratch/<feature-slug>/dossiers/"]
        TECH_Doc["TECH-<feature-slug>.md<br/>(Interface Schemas, State Enums, Wire Payloads)"]
    end

    subgraph AtomicTickets [".scratch/<feature-slug>/issues/"]
        Ticket1["BOT-01-<slug>.md<br/>Context Pointer -> TECH-*.md#section"]
        Ticket2["BOT-02-<slug>.md<br/>Context Pointer -> TECH-*.md#section"]
    end

    RSH_Exploration -->|Synthesize Contracts| TECH_Doc
    TECH_Doc -.->|Relative Markdown Links| Ticket1
    TECH_Doc -.->|Relative Markdown Links| Ticket2
```

1. **Session Brain Quarantine (`RSH-*.md`, `GRILL-*.md`)**: Preliminary exploration, competing options, and grilling transcripts stay strictly in Session Brain (`<appDataDir>/brain/<conversation-id>/`) and must never be committed to `dossiers/` or `docs/specs/`.
2. **Technical Dossiers (`TECH-<feature-slug>.md`)**: Concrete wire schemas, database structures, state transition tables, and error payloads reside in `dossiers/TECH-<feature-slug>.md`.
3. **Context Pointers in Tickets**: Tickets must never duplicate full JSON payloads or interface contracts. Instead, tickets reference specific anchors within technical dossiers using relative markdown links (for example, `[Order State Machine Contract](../dossiers/TECH-order-flow.md#state-machine)`).

---

## 4. Delta Specifications and the Scenario Loss Guard

Living specifications evolve over time as roastery operations expand. To manage specification updates safely, this repository adopts OpenSpec delta grammar combined with an automated Scenario Loss Guard.

### Delta Requirements Syntax
Draft specifications specify modifications against existing systems using three explicit requirement prefixes:
- `ADDED Requirements`: Brand new capabilities introduced by this feature.
- `MODIFIED Requirements`: Existing behaviors that this feature changes.
- `REMOVED Requirements`: Deprecated behaviors that this feature eliminates.

### Gherkin Scenario Syntax
Every functional requirement must carry at least one behavioral acceptance scenario formatted as a fourth-level heading:

```markdown
### Requirement: Dynamic Nominal Calculation
The system MUST calculate the unique payment code and append it to the base invoice total.

#### Scenario: Unique code allocation without collision
WHEN a customer confirms order draft "ORD-101" with base total 45000 IDR
THEN the settlement engine allocates unique code 42
AND the resulting payable amount is 45042 IDR.
```

### The Scenario Loss Guard
When modifying an established feature that already possesses a living specification under `docs/specs/<bounded-context>/<slug>/spec.md`, the graduation engine extracts every `#### Scenario:` heading from both the draft and the living specification.

If any historical scenario name from the living specification is missing in the draft, the graduation command aborts immediately with exit code `1` and emits an error detailing the missing scenario. This automated guard prevents accidental behavioral regressions during long-running feature evolutions.

---

## 5. Developer CLI Tooling: `./bin/zerog` & `sdd/cli.ts`

The repository uses `./bin/zerog` for SDD lifecycle scaffolding and `bun run .agents/scripts/sdd/cli.ts` for runtime guards, leases, validation, and frontier checks (`bin/rkb` and `tools/rkb-cli/` are retired).

### Command Reference

| Tool | Usage | Description |
|---|---|---|
| `./bin/zerog` | `./bin/zerog feature new <slug> [--context <ctx>]` | Initializes `.scratch/<slug>/` with `spec.draft.md`, `dossiers/`, and `issues/`. |
| `./bin/zerog` | `./bin/zerog dossier new tech <slug> "<title>"` | Scaffolds a technical dossier (`TECH-*`) from `.agents/templates/sdd/`. |
| `./bin/zerog` | `./bin/zerog ticket new <slug> <num> "<title>" [--blocked-by <ids>]` | Creates an atomic ticket with dependency edges, defaulting to `needs-triage`. |
| `./bin/zerog` | `./bin/zerog ticket resolve <slug> <ticket-id>` | Marks a ticket `resolved` upon passing verification tests. |
| `./bin/zerog` | `./bin/zerog graduate <slug> <bounded-context>` | Enforces pre-flight checks, runs Scenario Loss Guard, and promotes spec to `docs/specs/`. |
| `sdd/cli.ts` | `bun run .agents/scripts/sdd/cli.ts validate [--feature <slug>] --json` | Validates frontmatter schemas, quarantine rules, context pointers, and DAG cycles. |
| `sdd/cli.ts` | `bun run .agents/scripts/sdd/cli.ts frontier [--feature <slug>] --json` | Computes unblocked startable tickets via Kahn's algorithm. |
| `sdd/cli.ts` | `bun run .agents/scripts/sdd/cli.ts lease grant\|set-phase\|revoke ...` | Manages execution leases and `scope_paths` collision locks for parallel waves. |
| `sdd/cli.ts` | `bun run .agents/scripts/sdd/cli.ts mode set\|get ...` | Sets or inspects the active SDD agent mode (`architect`, `implementer`, etc.). |

### Output and Stdio Discipline
Autonomous subagents invoke `sdd/cli.ts` with the `--json` flag to receive structured JSON envelopes (`ok`, `command`, `exit_code`, `data`, `errors`).

---

## 6. End-to-End Feature Delivery Workflow

Autonomous implementer agents and engineers follow this standard sequence for every new feature:

1. **Scaffold Workspace**:
   ```bash
   ./bin/zerog feature new tracer-bullet-spine --context=order-lifecycle
   ```
2. **Author Technical Contracts**:
   ```bash
   ./bin/zerog dossier new tech tracer-bullet-spine "Vertical Spine Technical Architecture"
   ```
3. **Decompose Into Atomic Tickets**:
   ```bash
   ./bin/zerog ticket new tracer-bullet-spine 1 "Scaffold n8n Ingress Webhook" --status=ready-for-agent
   ./bin/zerog ticket new tracer-bullet-spine 2 "Wire Redis Ephemeral Buffer" --blocked-by=BOT-01 --status=ready-for-agent
   ```
4. **Validate & Identify Startable Frontier**:
   ```bash
   bun run .agents/scripts/sdd/cli.ts validate --feature tracer-bullet-spine --json
   bun run .agents/scripts/sdd/cli.ts frontier --feature tracer-bullet-spine --json
   ```
5. **Grant Lease, Implement, Verify, and Resolve**:
   ```bash
   bun run .agents/scripts/sdd/cli.ts lease grant --ticket BOT-01 --scope <paths>
   # (Implement minimal code, execute test suite, commit changes)
   bun run .agents/scripts/sdd/cli.ts lease revoke --ticket BOT-01
   ./bin/zerog ticket resolve tracer-bullet-spine BOT-01-scaffold-n8n-ingress-webhook
   ```
6. **Graduate to Living Documentation**:
   ```bash
   ./bin/zerog graduate tracer-bullet-spine order-lifecycle
   ```
