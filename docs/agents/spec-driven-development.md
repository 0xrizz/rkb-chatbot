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
|                                                                                   |
|  .scratch/<feature-slug>/                                                         |
|  ├── spec.draft.md              # Working draft with delta requirements           |
|  ├── dossiers/                  # Context-shielding architectural schemas         |
|  │   ├── RSH-<feature-slug>.md  # Approved research and verified sources         |
|  │   └── TECH-<feature-slug>.md # Low-level wire schemas and state machine        |
|  └── issues/                    # Atomic, DAG-coordinated tickets                |
|      ├── BOT-01-<slug>.md       # Atomic ticket (starts as needs-triage)          |
|      └── BOT-02-<slug>.md       # Atomic ticket (with Blocked by: references)     |
+-----------------------------------------------------------------------------------+
                                          |
                                          | rkb graduate <slug> <bounded-context>
                                          | (Enforces 100% resolved tickets, green
                                          |  test suites, and Scenario Loss Guard)
                                          v
+-----------------------------------------------------------------------------------+
| Phase 2: Graduated Living Specifications (docs/specs/<bounded-context>/<slug>/)  |
| Permanent, version-controlled Single Source of Truth for verified systems         |
|                                                                                   |
|  docs/specs/<bounded-context>/<feature-slug>/                                     |
|  ├── spec.md                    # Living specification (status: living, v1.0.0+)  |
|  └── dossiers/                  # Relocated reference schemas (TECH-* and RSH-*)  |
|                                                                                   |
|  * Note: The .scratch/<feature-slug>/ workspace is automatically pruned upon      |
|    graduation, removing ephemeral ticket coordination overhead.                  |
+-----------------------------------------------------------------------------------+
```

### Phase 1: In-Flight Staging (`.scratch/<feature-slug>/`)
Every new capability begins in an isolated directory under `.scratch/<feature-slug>/`. This directory holds:
- **`spec.draft.md`**: The draft specification using delta requirement syntax.
- **`dossiers/`**: Supporting research syntheses (`RSH-*.md`) and technical wire contracts (`TECH-*.md`).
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
    subgraph BrainContext ["Main Agent Conversation Context"]
        RSH_Exploration["Conversational Research & Web Scraping<br/>(Exa, Context7, Firecrawl, Paper Search)"]
    end

    subgraph ScratchWorkspace [".scratch/<feature-slug>/dossiers/"]
        RSH_Doc["RSH-<feature-slug>.md<br/>(Distilled Consensus & Official Docs)"]
        TECH_Doc["TECH-<feature-slug>.md<br/>(Interface Schemas, State Enums, Wire Payloads)"]
    end

    subgraph AtomicTickets [".scratch/<feature-slug>/issues/"]
        Ticket1["BOT-01-<slug>.md<br/>Context Pointer -> TECH-*.md#section"]
        Ticket2["BOT-02-<slug>.md<br/>Context Pointer -> TECH-*.md#section"]
    end

    RSH_Exploration -->|Distill Consensus| RSH_Doc
    RSH_Doc -->|Synthesize Contracts| TECH_Doc
    TECH_Doc -.->|Relative Markdown Links| Ticket1
    TECH_Doc -.->|Relative Markdown Links| Ticket2
```

1. **Research Dossiers (`RSH-<feature-slug>.md`)**: Preliminary exploration, competing options, and raw benchmark logs stay in the conversational scratchpad. Once the user approves an architectural approach, the agent distills the final consensus and official source links into `dossiers/RSH-<feature-slug>.md`.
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

## 5. Developer CLI Tooling: `bin/rkb`

The repository provides a standalone, native compiled binary at `bin/rkb` to automate every phase of the Spec-Driven Development workflow. The binary runs without external runtime dependencies and executes commands in under five milliseconds.

### Command Reference

| Command | Usage | Description |
|---|---|---|
| `feature new` | `rkb feature new <slug> [--context <ctx>]` | Initializes `.scratch/<slug>/` with `spec.draft.md`, `dossiers/`, and `issues/`. |
| `dossier new` | `rkb dossier new <rsh\|tech> <slug> "<title>"` | Scaffolds a research or technical dossier with standardized frontmatter. |
| `ticket new` | `rkb ticket new <slug> <num> "<title>" [--blocked-by <ids>]` | Creates an atomic ticket with dependency edges, defaulting to `needs-triage`. |
| `ticket claim` | `rkb ticket claim <slug> <ticket-id>` | Sets ticket status to `in-progress` via non-destructive AST mutation. |
| `ticket resolve` | `rkb ticket resolve <slug> <ticket-id>` | Sets ticket status to `resolved` upon passing verification tests. |
| `frontier` | `rkb frontier <slug> [--json]` | Computes startable tickets (`ready-for-agent` with all blockers resolved) via Kahn's algorithm. |
| `instructions` | `rkb instructions <slug> <ticket-id> [--json]` | Inlines relative context pointers into a unified, self-contained subagent prompt. |
| `validate` | `rkb validate [<slug>] [--all] [--json]` | Lints frontmatter schemas, canonical statuses, context pointer targets, and DAG cycles. |
| `graduate` | `rkb graduate <slug> <bounded-context> [--json]` | Enforces pre-flight checks, runs Scenario Loss Guard, and promotes spec to `docs/specs/`. |

### Output and Stdio Discipline
Autonomous subagents invoke `rkb` with the `--json` flag to receive structured data.
- **`stdout`**: Emits strictly parseable JSON envelopes:
  ```json
  {
    "success": true,
    "data": { ... }
  }
  ```
  Or on failure:
  ```json
  {
    "success": false,
    "error": {
      "code": "VALIDATION_FAILED",
      "message": "Specific explanation of error."
    }
  }
  ```
- **`stderr`**: Carries all human-readable terminal styling, progress indicators, and informational messages.

### POSIX Exit Codes
Scripts and autonomous harnesses rely on standard exit codes returned by `bin/rkb`:
- `0`: Success.
- `1`: Domain or validation error (for example, open tickets remaining during graduation, DAG dependency cycle, or scenario loss).
- `2`: CLI argument or usage error (for example, missing positional arguments or invalid flag values).
- `3`: Filesystem or input-output error (for example, missing template file or permission denied).

---

## 6. End-to-End Feature Delivery Workflow

Autonomous implementer agents and engineers follow this standard sequence for every new feature:

1. **Scaffold Workspace**:
   ```bash
   ./bin/rkb feature new tracer-bullet-spine --context=order-lifecycle
   ```
2. **Author Technical Contracts**:
   ```bash
   ./bin/rkb dossier new tech tracer-bullet-spine "Vertical Spine Technical Architecture"
   ```
3. **Decompose Into Atomic Tickets**:
   ```bash
   ./bin/rkb ticket new tracer-bullet-spine 1 "Scaffold n8n Ingress Webhook" --status=ready-for-agent
   ./bin/rkb ticket new tracer-bullet-spine 2 "Wire Redis Ephemeral Buffer" --blocked-by=BOT-01 --status=ready-for-agent
   ```
4. **Identify Startable Frontier**:
   ```bash
   ./bin/rkb frontier tracer-bullet-spine
   ```
5. **Synthesize Subagent Instructions**:
   ```bash
   ./bin/rkb instructions tracer-bullet-spine BOT-01-scaffold-n8n-ingress-webhook
   ```
6. **Implement, Verify, and Resolve**:
   ```bash
   ./bin/rkb ticket claim tracer-bullet-spine BOT-01-scaffold-n8n-ingress-webhook
   # (Implement minimal code, execute test suite, commit changes)
   ./bin/rkb ticket resolve tracer-bullet-spine BOT-01-scaffold-n8n-ingress-webhook
   ```
7. **Graduate to Living Documentation**:
   ```bash
   ./bin/rkb graduate tracer-bullet-spine order-lifecycle
   ```
