# RKB Agent Developer CLI (`rkb`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the custom, high-performance TypeScript developer CLI tool `rkb` in `tools/rkb-cli/` (compiled to standalone binary `bin/rkb`), combining OpenSpec's specification rigor (delta grammar, scenario loss guard, prompt instructions) with Matt Pocock's Lifecycle Engineering Development (atomic DAG tickets, two-phase context-shielding dossiers, and Bounded-Context living specs).

**Architecture:** A lightweight TypeScript project hosted under `tools/rkb-cli/` executed by Bun 1.4.4. The CLI uses `citty` (UnJS) for lazy subcommand loading, `eemeli/yaml` CST parsing for comment-preserving frontmatter mutations, and an in-house topological DAG engine (Kahn's algorithm) for calculating startable ticket frontiers. The compiled binary (`bin/rkb`) delivers sub-5ms invocation latency with a dual-surface interface: machine-readable JSON envelopes on `stdout` (`--json`) and human-friendly terminal styling (`picocolors`).

**Tech Stack:** TypeScript 5.8+, Bun 1.4.4 (Runtime & Compiler), `citty` 0.1+, `yaml` 2.7+ (CST Document API), `picocolors` 1.1+, POSIX shell test harnesses.

**Spec & Primary Research Dossiers:**
Implementers MUST read the companion research dossiers before executing tasks:
1. **OpenSpec & Matt Pocock Hybridization Dossier**: [`research-openspec-mattpocock-hybridization.md`](file:///home/rizz/.gemini/antigravity/brain/5f7f0a83-135c-42c7-b686-896af42e9e71/research-openspec-mattpocock-hybridization.md) — Comprehensive technical consensus on OpenSpec delta specs, scenario loss guard, and Matt Pocock integration.
2. **TypeScript CLI Tooling Dossier**: [`research-typescript-cli-tooling.md`](file:///home/rizz/.gemini/antigravity/brain/5f7f0a83-135c-42c7-b686-896af42e9e71/research-typescript-cli-tooling.md) — Empirical benchmarks (Bun 4.9ms vs Node 32ms), AST preservation analysis, and DAG algorithms.
3. **Repository Agent Governance**: [`AGENTS.md`](file:///home/rizz/dev/rkb-chatbot/AGENTS.md) — Canonical agent instructions, triage states, and SDD workflow rules.
4. **Local Issue Tracker Spec**: [`docs/agents/issue-tracker.md`](file:///home/rizz/dev/rkb-chatbot/docs/agents/issue-tracker.md) — File layout and conventions for `.scratch/<feature-slug>/`.
5. **Template Catalog**: [`docs/templates/`](file:///home/rizz/dev/rkb-chatbot/docs/templates/) — Authoritative templates for specs, tickets, and dossiers.

## Global Constraints

- **Project Isolation**: All TypeScript source code, package manifests, and unit tests MUST reside strictly inside `tools/rkb-cli/`. Root `package.json` SHALL NOT be created.
- **Binary Output Location**: The standalone compiled executable MUST be compiled directly to `bin/rkb` at the repository root and made executable (`chmod +x`).
- **Zero-Dependency Runtime**: The compiled binary in `bin/rkb` MUST run standalone without requiring Node.js, Bun, or `node_modules` present at runtime.
- **Non-Destructive Frontmatter Editing**: Frontmatter manipulation MUST use `yaml` CST Document APIs (`YAML.parseDocument()`). Raw regex replacement or `js-yaml.safeDump()` (which strips comments and alters whitespace) is strictly prohibited.
- **Agent-First Output Isolation**: In `--json` mode, `stdout` MUST emit strictly valid, parseable JSON envelopes (`{ "success": boolean, "data"?: any, "error"?: { "code": string, "message": string } }`). All informational logs, progress bars, or warnings MUST go to `stderr`.
- **Exit Code Semantics**: The CLI MUST exit with code `0` on success, `1` on domain/validation failure, `2` on CLI argument error, and `3` on filesystem/IO error.

## Review Focus

1. **YAML Comment Stripping & Formatting Loss**: Editing a ticket's status strips human-authored markdown comments, blank lines, or reorders frontmatter keys. (Expected: `yaml` Document API preserves 100% of comments and formatting).
2. **Stdout Contamination in `--json` Mode**: A warning or console message is printed to `stdout`, causing autonomous agents' `JSON.parse()` to throw syntax errors. (Expected: Strict redirection of non-JSON output to `stderr`).
3. **DAG Cyclic Deadlock**: Circular dependencies in `blocked_by` (e.g., A blocks B and B blocks A) freeze the frontier engine. (Expected: Kahn's algorithm detects cycles and emits a clear diagnostic error with exit code 1).
4. **Premature Feature Graduation**: `rkb graduate` executes while open tickets remain in `issues/` or before the test suite passes. (Expected: Strict pre-flight validation aborting graduation if any ticket is not `resolved`).
5. **Scenario Loss during Delta Merging**: Modifying an existing specification drops historical scenarios. (Expected: Scenario Loss Guard checks diff against living spec before promotion).

---

### Task 1: Initialize Isolated TypeScript Project & Bun Test Environment

**Files:**
- Create: `tools/rkb-cli/package.json`
- Create: `tools/rkb-cli/tsconfig.json`
- Create: `tools/rkb-cli/src/types.ts`
- Create: `tools/rkb-cli/tests/smoke.test.ts`
- Test: `bun test` inside `tools/rkb-cli/`

**Interfaces:**
- Consumes: Bun 1.4.4 runtime from mise.
- Produces: Base project structure and type definitions for tickets, specs, dossiers, and CLI envelopes.

- [x] **Step 1: Create `tools/rkb-cli/package.json`**

```json
{
  "name": "rkb-cli",
  "version": "1.0.0",
  "description": "Agent Developer CLI for RKB Roastery Spec-Driven Development",
  "type": "module",
  "scripts": {
    "test": "bun test",
    "build": "bun build ./src/cli.ts --compile --bytecode --minify --outfile=../../bin/rkb",
    "dev": "bun run ./src/cli.ts"
  },
  "dependencies": {
    "citty": "^0.1.6",
    "picocolors": "^1.1.1",
    "yaml": "^2.7.0"
  },
  "devDependencies": {
    "@types/bun": "latest",
    "typescript": "^5.8.0"
  }
}
```

- [x] **Step 2: Create `tools/rkb-cli/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "allowSyntheticDefaultImports": true,
    "forceConsistentCasingInFileNames": true,
    "types": ["bun-types"]
  },
  "include": ["src/**/*", "tests/**/*"]
}
```

- [x] **Step 3: Define Core Domain Types in `tools/rkb-cli/src/types.ts`**

Define TypeScript interfaces:
- `TicketFrontmatter`: `ticket_id`, `parent_feature`, `status` (`needs-triage` | `needs-info` | `ready-for-agent` | `ready-for-human` | `wontfix` | `in-progress` | `resolved`), `type`, `blocked_by?: string[]`.
- `DraftSpecFrontmatter`: `title`, `feature_slug`, `bounded_context`, `status: "draft"`, `author`, `created_date`, `target_tracer_bullet`.
- `LivingSpecFrontmatter`: `title`, `feature_slug`, `bounded_context`, `status: "living"`, `version`, `verified_commit`, `last_updated`.
- `DossierFrontmatter`: `dossier_id`, `feature_slug`, `status`, `synthesized_by | author`, `date | last_updated`.
- `JsonEnvelope<T>`: `{ success: true, data: T } | { success: false, error: { code: string, message: string } }`.

- [x] **Step 4: Install dependencies via Bun**

Run: `cd tools/rkb-cli && bun install`  
Expected: Dependencies installed into `tools/rkb-cli/node_modules`.

- [x] **Step 5: Write initial smoke test in `tools/rkb-cli/tests/smoke.test.ts`**

```typescript
import { expect, test } from "bun:test";
import { TicketStatus } from "../src/types";

test("smoke test: domain types are valid", () => {
  const status: TicketStatus = "ready-for-agent";
  expect(status).toBe("ready-for-agent");
});
```

- [x] **Step 6: Run test to verify passes**

Run: `cd tools/rkb-cli && bun test`  
Expected: 1 pass

- [x] **Step 7: Commit Task 1 changes**

```bash
git add tools/rkb-cli/
git commit -m "chore(tools): scaffold isolated typescript project for rkb-cli with bun"
```

---

### Task 2: Implement Core Domain Engines (AST Frontmatter, DAG Frontier, & Paths)

**Files:**
- Create: `tools/rkb-cli/src/core/paths.ts`
- Create: `tools/rkb-cli/src/core/frontmatter.ts`
- Create: `tools/rkb-cli/src/core/dag.ts`
- Create: `tools/rkb-cli/tests/frontmatter.test.ts`
- Create: `tools/rkb-cli/tests/dag.test.ts`

**Interfaces:**
- Consumes: POSIX paths and Markdown text streams.
- Produces: 
  - `paths`: Resolves repository root, `.scratch/<slug>/`, `docs/specs/<ctx>/`, and `docs/templates/`.
  - `frontmatter`: `readFrontmatter<T>(content: string)`, `mutateFrontmatter(content: string, updates: Record<string, any>): string`.
  - `dag`: `resolveFrontier(tickets: TicketItem[]): { frontier: TicketItem[], tiers: TicketItem[][], cycles: string[] }`.

- [ ] **Step 1: Write failing tests for Frontmatter and DAG**

Write `tools/rkb-cli/tests/frontmatter.test.ts`:
- Asserts parsing valid frontmatter extracts keys without errors.
- Asserts updating a key (e.g. `status` to `in-progress`) preserves existing YAML comments (`# comment`) and markdown body intact.

Write `tools/rkb-cli/tests/dag.test.ts`:
- Asserts a ticket with no blockers is immediately in `frontier`.
- Asserts a ticket blocked by an uncompleted ticket is excluded from `frontier`.
- Asserts a ticket blocked by a `resolved` ticket is unblocked and promoted to `frontier`.
- Asserts circular dependency detection returns cycle list.

- [ ] **Step 2: Run tests to verify failure**

Run: `cd tools/rkb-cli && bun test tests/frontmatter.test.ts tests/dag.test.ts`  
Expected: FAIL with "Cannot find module"

- [ ] **Step 3: Implement `tools/rkb-cli/src/core/paths.ts`**

Implement path helper functions resolving:
- Repo root: Walks up until `AGENTS.md` or `.git` is found.
- Scratch root: `<repo>/ .scratch`
- Specs root: `<repo>/docs/specs`
- Templates root: `<repo>/docs/templates`

- [ ] **Step 4: Implement `tools/rkb-cli/src/core/frontmatter.ts` using `yaml` Document API**

Split markdown by `^---\r?\n` into frontmatter block and body.  
Parse frontmatter via `YAML.parseDocument(fmText)`.  
Implement `get(key)`, `set(key, val)`, and `toString()`. Recombine with `---` delimiters and body.

- [ ] **Step 5: Implement `tools/rkb-cli/src/core/dag.ts` using Kahn's Algorithm**

Parse ticket dependencies from:
1. `blocked_by: string[]` in frontmatter.
2. `## 2. Blocked by` lines matching `BOT-\d+` or numbers.
Build in-degree map and adjacency lists. Compute topological tiers. Tickets with in-degree 0 whose status is `ready-for-agent` form the `frontier`.

- [ ] **Step 6: Run tests to verify passes**

Run: `cd tools/rkb-cli && bun test tests/frontmatter.test.ts tests/dag.test.ts`  
Expected: All tests pass.

- [ ] **Step 7: Commit Task 2 changes**

```bash
git add tools/rkb-cli/src/core/ tools/rkb-cli/tests/
git commit -m "feat(rkb-cli): implement path resolution, frontmatter ast engine, and dag topological resolver"
```

---

### Task 3: Implement Scaffolding Commands (`feature`, `dossier`, `ticket`)

**Files:**
- Create: `tools/rkb-cli/src/commands/feature.ts`
- Create: `tools/rkb-cli/src/commands/dossier.ts`
- Create: `tools/rkb-cli/src/commands/ticket.ts`
- Create: `tools/rkb-cli/tests/scaffold-commands.test.ts`

**Interfaces:**
- Consumes: Template files from `docs/templates/`.
- Produces: 
  - `rkb feature new <slug> [--context <ctx>]`
  - `rkb dossier new <rsh|tech> <slug> <title>`
  - `rkb ticket new <slug> <number> <title> [--blocked-by <ids>] [--status <status>]`
  - `rkb ticket claim <slug> <ticket-id>`
  - `rkb ticket resolve <slug> <ticket-id>`

- [ ] **Step 1: Write failing tests in `tools/rkb-cli/tests/scaffold-commands.test.ts`**

Tests create a temporary fixture directory and verify:
- `feature new` copies `spec.draft.template.md`, populates slug and date, and creates `dossiers/` and `issues/` directories.
- `dossier new rsh` and `dossier new tech` generate files with valid frontmatter.
- `ticket new` generates `issues/BOT-01-<slug>.md` with frontmatter and context pointers.
- `ticket claim` mutates status to `in-progress`.
- `ticket resolve` mutates status to `resolved`.

- [ ] **Step 2: Run test to verify failure**

Run: `cd tools/rkb-cli && bun test tests/scaffold-commands.test.ts`  
Expected: FAIL

- [ ] **Step 3: Implement `tools/rkb-cli/src/commands/feature.ts`**

Define `featureCommand` using `citty`:
- Subcommand `new`: validates kebab-case slug, copies `docs/templates/spec.draft.template.md` to `.scratch/<slug>/spec.draft.md`, interpolates frontmatter, and creates empty `dossiers/` and `issues/`.

- [ ] **Step 4: Implement `tools/rkb-cli/src/commands/dossier.ts`**

Define `dossierCommand`:
- Subcommand `new`: accepts type (`rsh` or `tech`), slug, title. Reads `docs/templates/dossier-rsh.template.md` or `dossier-tech.template.md`, interpolates frontmatter, and writes to `.scratch/<slug>/dossiers/<TYPE>-<slug>.md`.

- [ ] **Step 5: Implement `tools/rkb-cli/src/commands/ticket.ts`**

Define `ticketCommand`:
- Subcommand `new`: accepts slug, number, title, `--blocked-by`, `--status` (defaults to `needs-triage`). Formats filename `BOT-<pad2>-<slug>.md`. Populates `ticket.template.md`.
- Subcommand `claim`: sets `status: in-progress`.
- Subcommand `resolve`: sets `status: resolved`.

- [ ] **Step 6: Run tests to verify passes**

Run: `cd tools/rkb-cli && bun test tests/scaffold-commands.test.ts`  
Expected: PASS

- [ ] **Step 7: Commit Task 3 changes**

```bash
git add tools/rkb-cli/src/commands/ tools/rkb-cli/tests/scaffold-commands.test.ts
git commit -m "feat(rkb-cli): implement feature, dossier, and ticket scaffolding and mutation commands"
```

---

### Task 4: Implement Analysis & Agent Instruction Commands (`frontier`, `validate`, `instructions`)

**Files:**
- Create: `tools/rkb-cli/src/commands/frontier.ts`
- Create: `tools/rkb-cli/src/commands/validate.ts`
- Create: `tools/rkb-cli/src/commands/instructions.ts`
- Create: `tools/rkb-cli/tests/analysis-commands.test.ts`

**Interfaces:**
- Consumes: `.scratch/<slug>/` state and template rules.
- Produces: 
  - `rkb frontier <slug> [--json]`
  - `rkb validate [<slug>] [--all] [--json]`
  - `rkb instructions <slug> <ticket-id> [--json]`

- [ ] **Step 1: Write failing tests in `tools/rkb-cli/tests/analysis-commands.test.ts`**

Tests verify:
- `frontier` scans ticket files, returns array of startable tickets matching `status == 'ready-for-agent'` whose blockers are all `resolved`.
- `validate` verifies YAML frontmatter across all tickets/specs, flags missing context pointers, and detects DAG cycles.
- `instructions` reads ticket context pointers, extracts referenced sections from `TECH-*.md`, `GLOSSARY.md`, and `AGENTS.md`, and emits a unified prompt envelope.

- [ ] **Step 2: Run test to verify failure**

Run: `cd tools/rkb-cli && bun test tests/analysis-commands.test.ts`  
Expected: FAIL

- [ ] **Step 3: Implement `tools/rkb-cli/src/commands/frontier.ts`**

Scans `.scratch/<slug>/issues/`, parses all tickets with `dag.ts`, computes `frontier`, and emits human table or JSON envelope.

- [ ] **Step 4: Implement `tools/rkb-cli/src/commands/validate.ts`**

Lints:
1. Valid YAML frontmatter syntax and required keys.
2. Valid ticket triage statuses (must be one of 5 canonical roles + `in-progress` + `resolved`).
3. File existence for context pointers (`TECH-*`, `RSH-*`).
4. Absence of dependency cycles.

- [ ] **Step 5: Implement `tools/rkb-cli/src/commands/instructions.ts`**

Reads target ticket. Resolves relative context pointers (`dossiers/TECH-*.md`, `GLOSSARY.md`, `AGENTS.md`). Inlines the relevant sections and outputs a concise prompt payload for autonomous subagents.

- [ ] **Step 6: Run tests to verify passes**

Run: `cd tools/rkb-cli && bun test tests/analysis-commands.test.ts`  
Expected: PASS

- [ ] **Step 7: Commit Task 4 changes**

```bash
git add tools/rkb-cli/src/commands/ tools/rkb-cli/tests/analysis-commands.test.ts
git commit -m "feat(rkb-cli): implement frontier resolver, linter validator, and agent instruction synthesizer"
```

---

### Task 5: Implement Feature Graduation Engine (`graduate`) with Scenario Loss Guard

**Files:**
- Create: `tools/rkb-cli/src/core/spec-merger.ts`
- Create: `tools/rkb-cli/src/commands/graduate.ts`
- Create: `tools/rkb-cli/tests/graduate.test.ts`

**Interfaces:**
- Consumes: Verified completed feature in `.scratch/<slug>/`.
- Produces: `rkb graduate <slug> <bounded-context>` promoting to `docs/specs/<bounded-context>/<slug>/`.

- [ ] **Step 1: Write failing tests in `tools/rkb-cli/tests/graduate.test.ts`**

Tests verify:
- Aborts if any ticket in `.scratch/<slug>/issues/` is not `resolved`.
- Aborts if `spec.draft.md` is missing or invalid.
- Merges delta requirements into living spec, preventing scenario loss.
- Updates frontmatter to `status: living`, injects commit SHA and version `1.0.0`.
- Moves `dossiers/` to `docs/specs/<bounded-context>/<slug>/dossiers/`.
- Deletes `.scratch/<slug>/`.

- [ ] **Step 2: Run test to verify failure**

Run: `cd tools/rkb-cli && bun test tests/graduate.test.ts`  
Expected: FAIL

- [ ] **Step 3: Implement `tools/rkb-cli/src/core/spec-merger.ts`**

Implements scenario loss guard:
- Extracts `#### Scenario:` names from draft and existing living spec.
- Asserts that modified requirements do not silently drop historical scenarios.
- Converts draft structure to living spec template format.

- [ ] **Step 4: Implement `tools/rkb-cli/src/commands/graduate.ts`**

Integrates validation pre-flight, spec transformation, file relocations, and scratch cleanup.

- [ ] **Step 5: Run tests to verify passes**

Run: `cd tools/rkb-cli && bun test tests/graduate.test.ts`  
Expected: PASS

- [ ] **Step 6: Commit Task 5 changes**

```bash
git add tools/rkb-cli/src/core/spec-merger.ts tools/rkb-cli/src/commands/graduate.ts tools/rkb-cli/tests/graduate.test.ts
git commit -m "feat(rkb-cli): implement feature graduation engine with scenario loss guard"
```

---

### Task 6: CLI Entrypoint, Binary Compilation (`bin/rkb`), & Master Verification Harness

**Files:**
- Create: `tools/rkb-cli/src/cli.ts`
- Build: `bin/rkb` (via `bun build --compile`)
- Create: `docs/superpowers/plans/verify-rkb-cli.sh`
- Test: Master verification of native executable

**Interfaces:**
- Consumes: All subcommands and Bun compiler.
- Produces: The standalone binary executable `bin/rkb` at repo root.

- [ ] **Step 1: Implement `tools/rkb-cli/src/cli.ts`**

Register all commands with `citty`:
- `feature`
- `dossier`
- `ticket`
- `frontier`
- `validate`
- `instructions`
- `graduate`

Configure global `--json` flag. Route errors to `stderr` and print structured JSON to `stdout` when `--json` is set. Set appropriate POSIX exit codes.

- [ ] **Step 2: Compile binary to `bin/rkb`**

Run:
```bash
cd tools/rkb-cli && bun run build
```
Expected: `bin/rkb` created at repo root with executable mode (`100755`).

- [ ] **Step 3: Write master test harness `docs/superpowers/plans/verify-rkb-cli.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "=========================================================="
echo "Master Verification Harness: rkb Standalone Developer CLI"
echo "=========================================================="

# 1. Verify binary exists and is executable
test -x "bin/rkb" || (echo "FAIL: bin/rkb not found or not executable" && exit 1)

# 2. Test --help
./bin/rkb --help | grep -q "Agent Developer CLI" || (echo "FAIL: help text invalid" && exit 1)

# 3. Test feature new in dry test
TEST_FEATURE="test-verification-slug"
./bin/rkb feature new "$TEST_FEATURE" --context="order-lifecycle" --json > /tmp/rkb-feat.json
grep -q '"success":true' /tmp/rkb-feat.json || (echo "FAIL: feature new failed" && exit 1)
test -f ".scratch/$TEST_FEATURE/spec.draft.md" || (echo "FAIL: spec.draft.md missing" && exit 1)

# 4. Test ticket new & frontier
./bin/rkb ticket new "$TEST_FEATURE" 1 "Test Ticket One" --status="ready-for-agent" --json > /tmp/rkb-t1.json
grep -q '"success":true' /tmp/rkb-t1.json || (echo "FAIL: ticket new failed" && exit 1)

./bin/rkb frontier "$TEST_FEATURE" --json > /tmp/rkb-front.json
grep -q '"ticket_id":"BOT-01-test-ticket-one"' /tmp/rkb-front.json || (echo "FAIL: frontier missing ticket" && exit 1)

# 5. Clean up test fixture
rm -rf ".scratch/$TEST_FEATURE" /tmp/rkb-*.json

# 6. Run all internal unit tests in tools/rkb-cli
(cd tools/rkb-cli && bun test)

echo "=========================================================="
echo "ALL CHECKS PASSED: rkb CLI is compiled, verified, and operational."
echo "=========================================================="
```

- [ ] **Step 4: Execute master verification harness**

Run: `chmod +x docs/superpowers/plans/verify-rkb-cli.sh && ./docs/superpowers/plans/verify-rkb-cli.sh`  
Expected: ALL CHECKS PASSED

- [ ] **Step 5: Commit final binary and CLI source**

```bash
git add bin/rkb tools/rkb-cli/ docs/superpowers/plans/verify-rkb-cli.sh
git commit -m "feat(rkb): compile standalone rkb developer cli binary and pass master verification"
```

---

## Plan Self-Review & Verification

1. **Spec & Research Alignment**:
   - Compiles Bun standalone binary to `bin/rkb` as specified in empirical research.
   - Preserves Matt Pocock atomic ticket DAGs (`BOT-<NN>-<slug>.md`) while adopting OpenSpec delta grammar and `rkb instructions`.
   - Adopts non-destructive frontmatter mutation via `eemeli/yaml` CST API.
   - Enforces dual interface with `--json` on `stdout` and logs on `stderr`.
2. **Step Granularity**: Every step contains exact file targets, failing tests, implementation approaches, and verification commands.
3. **Review Focus Handled**:
   - YAML comments preserved (tested in Task 2).
   - Stdout isolation in `--json` (tested in Task 4 & 6).
   - DAG cycle detection (tested in Task 2 & 4).
   - Scenario loss guard in graduation (tested in Task 5).
