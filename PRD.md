---
target: rkb-chatbot
status: living
version: 1.0.0
last_updated: 2026-11-26
verified_commit: 440736049f52859a5c14cf615ae5afface4032c3
---

# Product PRD: rkb-chatbot

> **Lifecycle Status: LIVING**  
> Staged at `.products/rkb-chatbot/.scratch/prd.md`. Graduates to `.products/rkb-chatbot/PRD.md` with `status: living` via `./bin/zerog prd graduate --target rkb-chatbot`.

## 1. Target Repo & Harness Constraints

- **Target Repository**: `/home/rizz/dev/rkb-chatbot`
- **Target Stack & Runtime (Non-Website Backend/Edge/Bot)**:
  - **Ingress & Workflow Gateway**: n8n (`:5678`, Pola A Fast-ACK `< 50 ms`) via Cloudflare Tunnel (`cloudflared`), Telegram Bot API (`parse_mode: HTML`, `tg-mock` dev).
  - **Cognitive Co-Processor**: Nous Research Hermes Agent (`http://hermes:8642/v1/chat/completions`, FastAPI, Pydantic v2, SQLite FTS5 `SessionDB`, Three-Layer Argopuro Terroir Defense) on isolated Docker bridge `rkb_internal` (`172.28.10.0/24`).
  - **Concurrency & State**: Redis 7.2 (`noeviction`, Redlock mutex, Lua atomic stock CAS, ZSET unique payment code, Zero-Write Ephemeral Buffering to Google Sheets).
  - **Edge & Fulfillment**: Cloudflare Workers (V8 isolate: EMVCo Dynamic QRIS mutator `Tag 01/54/63`, Cloudflare Email Routing ingest, serverless `pdf-lib` invoice, zero Node OS/headless-browser APIs) + SMTP relay.
  - **Dev Toolchain**: `.mise.toml` (Bun, Node, Python 3.12, `uv`, `redis`, `wrangler`, `miniflare`, `cloudflared`, `ruff`, `biome`, `oxlint`, `shellcheck`, `hadolint`, `trivy`).
- **Cleanroom Reference Source**: Existing target artifacts in `/home/rizz/dev/rkb-chatbot/.agents/` and `docs/` (audited in Session Brain `RSH-rkb-chatbot.md` and `RSH-rkb-chatbot-prd-upgrade.md`; reconstructed cleanroom with `origin: inspired` metadata, never copied raw).
- **Deliverable Roots**:
  - Living Specs: `.products/rkb-chatbot/specs/<bounded-context>/<feature-slug>/spec.md`
  - Agent Components: `.products/rkb-chatbot/components/` (`agents`, `skills`, `rules`, `mcp`, `scripts`, `templates`)
- **Technical, Token & Isolation Constraints**:
  - **Target-Local Primacy (`INV-01`)**: `.products/rkb-chatbot/components/` overrides global defaults.
  - **Token Budget Ceilings (`INV-02`)**: YAML frontmatter $\le 250$ tokens ($\le 25$ lines), `SKILL.md` $\le 2,500$ tokens ($\le 500$ lines, offload deep schemas/examples to `references/`), `agent.md` $\le 3,000$ tokens ($\le 600$ lines), rules $\le 2,000$ tokens ($\le 400$ lines) with `trigger: glob` scoping (`workers/**`, `hermes/**`, `workflows/**`) to protect `defaultRulesBudget`.
  - **Sandbox Isolation (`INV-03`)**: Untrusted scripts, skill evals, and external package checks run under Bubblewrap (`--unshare-net`) with offline/pinned tooling.
  - **SDD Two-Phase Gating (`INV-SDD-06`)**: `issues/` (`architecture` / `research` $\rightarrow$ `TECH-XXX` dossiers) strictly precedes `tickets/` (`implementation` with Gherkin scenarios), with `RSH-*` and grilling reports quarantined to Session Brain.
  - **Zero Application Bloat**: Zero agent tooling dependencies may be added to target `workers/package.json` or `hermes/pyproject.toml`; target-side harness CLI dependencies stay isolated in `.agents/package.json` and `.mise.toml`.
  - **Target-Repo Advisories**: Defects discovered in `/home/rizz/dev/rkb-chatbot` outside harness scope (e.g., `app_internal` drift in `agent-capabilities-proposal.md`, `dev-tunnel.sh` secret hygiene, app-level `pytest` suites) are recorded as formal **Target-Repo Advisories** rather than mutated directly during harness authoring.
- **Sync & Target-Repo Bootstrap Boundaries**:
  - Register `rkb-chatbot` in `kit.config.json` mapping **6 components**: `agents`, `skills`, `rules`, `mcp` (`modular_bundle`, pointing `mappings.mcp.source` directly to `.products/rkb-chatbot/components/mcp` for Profile A default), `scripts` (`target: ".agents/scripts"`), and `templates` (`.products/rkb-chatbot/components/templates` -> `.agents/templates`, including adding `templates` mapping support in `zerog-kit` schema/`syncer.ts`). *(Cross-product note: `zerog-cli` `mcp.ts`/`syncer.ts` two-layer Local Primacy for `modular_bundle` remains a shared `zerog-kit` improvement outside this PRD's critical path.)*
  - Target `AGENTS.md` and `.agents/hooks.json` (wiring `pre_tool_guard` / `post_tool_sync`), plus Profile B (VPS) MCP reference/override, are managed via explicit bootstrap/script outside `zerog sync push`.
  - Retire/deprecate legacy `bin/rkb` (`tools/rkb-cli/`) in `/home/rizz/dev/rkb-chatbot` during target migration so `zerog-kit` + `.agents/scripts/sdd/cli.ts` is the sole SDD workflow.

## 2. Agent Product Vision & Problem Statement

### 2.1 Vision
Provide a cleanroom, token-budgeted, Bun-native, security-hardened agent support harness (`agents`, `skills`, `rules`, `mcp`, `scripts`, `templates`) for `/home/rizz/dev/rkb-chatbot` that enforces Pola A ingress boundaries, `rkb_internal` isolation, Redis/Lua concurrency invariants, Cloudflare V8 isolate constraints, `ExecutionLease`-guarded delegation, and 5-Layer (`L0`–`L4`) anti-reward-hacking verification.

### 2.2 Problem Statement
1. **INV-02 Token Violations & Missing Progressive Disclosure**: Three of six existing skills in `rkb-chatbot` exceed the 2,500-token ceiling (`serverless-pdf-lib` 3,494 tokens, `cognitive-coprocessor-patterns` 2,935 tokens, `redis-concurrency-persistence` 2,627 tokens) and lack `references/` subdirectories and `origin: inspired` provenance.
2. **Semantic Drift & Context Traps**: `agent-capabilities-proposal.md` and `n8n-workflow-governance/SKILL.md` reference `app_internal` instead of `rkb_internal`, and target `AGENTS.md` instructs committing `RSH-*.md` into `dossiers/` instead of Session Brain.
3. **Dual SDD CLI Conflict**: Legacy `bin/rkb` (`tools/rkb-cli/`) implements single-phase `issues/BOT-NN` without `INV-SDD-06`, `boost`, `prd`, or `abort`, conflicting with `zerog-kit`.
4. **Missing Execution Guardrails, Leases & Bun CLI Seams**: Target repo lacks `.agents/agents/`, `.agents/rules/`, `.agents/hooks.json`, `ExecutionLease` subagent-safe Controller Lockout, `progress.md`/`preflight.md` ledgers, `< 15 MB` streaming `telemetry`, and deterministic `CliEnvelope<T>` Bun CLI automation.
5. **Shallow Verification & Sandbox Gaps**: Existing `tests/skills/*.sh` rely on static `grep`/`jq`/`wc -l` checks without a multi-layer (`L0`–`L4`) or `tdd_phase` anti-reward-hacking contract, and `.agents/mcp_config.json` / `.mise.toml` run unpinned `npx -y` / `uvx` without INV-03 sandbox isolation.

## 3. Bounded Context & Sub-Feature Map

Decompose the `rkb-chatbot` agent harness into **6 Bounded Contexts** and **7 Macro Sub-Features** staged via `./bin/zerog feature new <feature-slug> --scope target --target rkb-chatbot`. Atomic component breakdowns are deferred to macro `issues/` and `TECH-XXX` dossiers.

Delivery stage alignment: **Stage 1 (`SDDLifecycleMigration`)** `bin/rkb` retirement, `kit.config.json`, `CliEnvelope<T>` SDD seams & Session Brain quarantine $\rightarrow$ **Stage 2 (`SprintAndWaveGovernance`)** non-executable roadmaps & disjoint parallel waves (`workflows/`, `hermes/`, `workers/`, `scripts/`) $\rightarrow$ **Stage 3 (`AgentExecutionHarness` & `TDDAndVerificationDiscipline`)** 8-persona charters, `ExecutionLease`, `pre_tool_guard`, recovery ledgers & 5-Layer `L0`–`L4` contracts $\rightarrow$ **Stage 4 (`CoreBotAndStateSkills`, `EdgeFulfillmentSkills`, `MCPAndSandboxGovernance`)** cleanroom domain skills, MCP Profile A/B & INV-03 sandbox controls.

| Bounded Context | Sub-Feature Slug | Harness Scope | Primary Goal | Status |
| :--- | :--- | :--- | :--- | :--- |
| `SDDLifecycleMigration` | `sdd-lifecycle` | `rules / scripts / templates` | Align target SDD workflow to `INV-SDD-06`, register `rkb-chatbot` in `kit.config.json` (`scripts.target: ".agents/scripts"`, `templates.target: ".agents/templates"` + `zerog-kit` schema/`syncer.ts` `templates` support), provide thin `.agents/scripts/sdd/cli.ts` (`CliEnvelope<T>`) + shared `sdd/lib/`, enforce Session Brain `RSH-*` quarantine, and retire `bin/rkb` directly during cutover. | planned |
| `SprintAndWaveGovernance` | `sprint-wave-governance` | `skills / scripts` | Govern `INV-RM-01` non-executable staging roadmaps and Kahn's DAG / CPM wave collision guards (`max_concurrency <= 4`, `scope_paths` disjointness across `workflows/`, `hermes/`, `workers/`, `scripts/`). | planned |
| `AgentExecutionHarness` | `agent-execution-harness` | `agents / rules / scripts` | Reconstruct 8-persona charters (`lead-orchestrator`, `architect`, `planner`, `pm`, `researcher`, `implementer`, `patch-subagent`, `adversarial-reviewer`), `trigger: glob` domain rules (`rkb_internal`, Pola A, Zero-Write Sheets), `ExecutionLease` + atomic `.agents/state.json` subagent-safe Controller Lockout, `progress.md`/`preflight.md` ledgers, `Rulings, not stalls`, Brief Quarantine (`< 1,200` tok), `< 15 MB` streaming `telemetry`, and `AGENTS.md` + `hooks.json` bootstrap. | planned |
| `TDDAndVerificationDiscipline` | `tdd-verification-discipline` | `rules / skills / scripts` | Define RKB 5-Layer (`L0`–`L4`) $\times$ 4-Quadrant verification contract (`L0` static/guardrails, `L1` `pytest`+`bun test`, `L2` Pydantic/Telegram/EMVCo contracts, `L3` ephemeral `redis-server`+`miniflare`+`tg-mock`, `L4` Evaluator E2E), `ExecutionLease.tdd_phase` GREEN-phase lock, and behavioral/AST replacement for `tests/skills/*.sh` `grep` checks. | planned |
| `CoreBotAndStateSkills` | `core-bot-state-skills` | `skills` | Cleanroom-reconstruct `n8n-workflow-governance` (fix `rkb_internal` drift), `telegram-bot-guardrails`, `redis-concurrency-persistence` (split to `references/`), and `cognitive-coprocessor-patterns` (split to `references/`). | planned |
| `EdgeFulfillmentSkills` | `edge-fulfillment-skills` | `skills` | Cleanroom-reconstruct `emvco-qris-mutator` and `serverless-pdf-lib` (split to `references/`), and adopt `cloudflare-workers` from `zerog-kit`. | planned |
| `MCPAndSandboxGovernance` | `mcp-sandbox-governance` | `mcp / rules / scripts` | Configure Profile A (default sync via `.products/rkb-chatbot/components/mcp`) vs Profile B (VPS reference/override), enforce INV-03 pinning/isolation for `npx`/`uvx` and `dev-tunnel.sh` secret hygiene, and formalize Target-Repo Advisories. | planned |

## 4. Success Criteria & Verification Strategy

- **Token Budget & Provenance Compliance (`INV-02`)**: 100% of `.products/rkb-chatbot/components/` pass `./bin/zerog test --strict` (`0 errors, 0 warnings`), with adapted skills carrying `origin: inspired` / `inspired_by:` metadata, `references/` offloads, and `trigger: glob` rule scoping.
- **Zero Application Bloat**: 0 agent tooling dependencies in `workers/package.json` or `hermes/pyproject.toml`; target harness Bun scripts isolate dependencies in `.agents/package.json` and `.mise.toml`.
- **Deterministic CLI & Sync Verification**:
  - `bun test tools/zerog-cli/tests/` passes all governance and SDD checks.
  - `./bin/zerog sync push --target rkb-chatbot --dry-run` projects `agents`, `skills`, `rules`, `mcp` (Profile A), `scripts` (`.agents/scripts`), and `templates` (`.agents/templates`) cleanly.
- **Behavioral, Lease & Guard Verification**: Harness tests verify `CliEnvelope<T>`, `ExecutionLease` subagent-safe Controller Lockout, `tdd_phase` GREEN-phase test protection, exfiltration/destructive command blocking, and `rkb_internal` / Pola A adherence.

## 5. Out-of-Scope

- **Target Business Application Code**: Implementing or modifying RKB production `workflows/`, Cloudflare `workers/`, `hermes/` Python code, or app-level `pytest` suites is strictly out of scope for this harness PRD (tracked via Target-Repo Advisories when defects are observed).
- **Website/Frontend Harness Components**: Next.js, RSC, Drizzle, D1, Tailwind, shadcn/ui, and Vitest-DOM (`happy-dom`) components from `dbsn-new` are excluded.
- **Global `syncer.ts` Refactoring**: Modifying `tools/zerog-cli/src/harness/syncer.ts` / `mcp.ts` to layer `modular_bundle` MCP configs is deferred; `kit.config.json` points `mappings.mcp.source` directly to `.products/rkb-chatbot/components/mcp`.
