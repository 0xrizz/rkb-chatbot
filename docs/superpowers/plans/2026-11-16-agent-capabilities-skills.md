# Developer Agent Harness Capabilities Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Author the six agnostic developer agent skills in `.agents/skills/`, configure Profile A Model Context Protocol (MCP) tooling in `.agents/mcp_config.json`, and establish automated structural and compliance verification harnesses for autonomous coding agents.

**Architecture:** Implement workspace-level developer agent capabilities within the repository root `.agents/` directory conforming to the Antigravity Customization System (`agy-customizations`) loading hierarchy (Priority 1 Workspace Discovery). Each skill adheres to Anthropic's official skill authoring best practices (`customaize-agent:apply-anthropic-skill-best-practices`) with strict YAML frontmatter metadata, concise progressive disclosure (< 500 lines), self-documenting parameters, and deterministic code patterns.

**Tech Stack:** Antigravity Customization System, Markdown, YAML frontmatter, Bash, JSON schema, Redis 7.2 Lua, Fast-ACK n8n node contracts, Telegram Bot HTML formatting, EMVCo QRIS TLV/CRC16-CCITT, pure JS pdf-lib, FastAPI / Pydantic v2.

**Spec:** [docs/architecture/agent-capabilities-proposal.md](file:///home/rizz/dev/rkb-chatbot/docs/architecture/agent-capabilities-proposal.md)

## Global Constraints

- **Repository Skill Location**: Custom skills must reside strictly in `.agents/skills/<skill-name>/SKILL.md` relative to the repository root.
- **Agnostic Directory Naming**: Skill directories must remain strictly product-agnostic (`n8n-workflow-governance`, `telegram-bot-guardrails`, `emvco-qris-mutator`, `serverless-pdf-lib`, `redis-concurrency-persistence`, `cognitive-coprocessor-patterns`), forbidding product branding (`rkb`) or coffee varietal names in paths.
- **Frontmatter Metadata Contract**: YAML frontmatter must contain exactly `name` (maximum 64 characters, descriptive noun phrase or gerund) and `description` (maximum 1,024 characters, written strictly in third-person, starting with triggering conditions).
- **Progressive Disclosure Envelope**: Every `SKILL.md` body must stay under 500 lines, keeping references one level deep (`references/` or companion files).
- **Agent Style Discipline (`agent-style v0.9.0`)**: Use active voice, Title Case for headings, concrete figures, calibrated claims, and zero conversational summary closers. Em and en dashes are strictly forbidden; use commas, colons, parentheses, or "to".
- **Deterministic Code Patterns**: Forbid magic numbers and unexplained constants. Every script and template must provide self-documenting configurations and error-handling defaults.
- **Master Verification Guardrail**: All tasks must pass `./docs/superpowers/plans/verify-master.sh`, `./docs/superpowers/plans/verify-rkb-cli.sh`, `./docs/superpowers/plans/verify-local-dev.sh`, and the new `./docs/superpowers/plans/verify-agent-skills.sh`.

## Review Focus

1. **Frontmatter Syntax and Length Violations**: Implementers may exceed the 64-character limit for `name` or 1,024-character limit for `description`, or write descriptions in second-person ("You can use..."). Verify frontmatter with automated regex and character counters.
2. **En and Em Dash Infiltration (`agent-style RULE-B`)**: Automated LLM output frequently inserts unicode en dashes (`\u2013`) or em dashes (`\u2014`) in tables, code comments, and lists. Enforce zero tolerance via `grep -P "[\x{2013}\x{2014}]"`.
3. **Redis Lua Nil Bulk Reply Misconception**: Redis Lua returns boolean `false` for RESP Nil Bulk replies, not `nil`. Ensure `redis-concurrency-persistence` skill explicitly warns agents against `if val == nil` in favor of `if not val then`.
4. **QRIS CRC16 Math Inaccuracy**: Implementers might omit the mandatory CRC16-CCITT polynomial `0x1021` specification or initial value `0xFFFF`. Ensure `emvco-qris-mutator` defines the complete bitwise algorithm and test vector `CRC("123456789") == "29B1"`.
5. **A4 Coordinate Inversion and Standard 14 Fonts**: Implementers might attempt to use headless Chromium or custom TTF fonts for serverless invoice generation. Ensure `serverless-pdf-lib` mandates pure JS `pdf-lib`, Standard 14 fonts (`Helvetica`, `Helvetica-Bold`), and bottom-left origin coordinate tracking.

---

### Task 1: Scaffold Workspace `.agents/` and Author `skills/n8n-workflow-governance/SKILL.md`

**Files:**
- Create: `.agents/skills/n8n-workflow-governance/SKILL.md`
- Test: `tests/skills/test-n8n-workflow-governance.sh`

**Interfaces:**
- Consumes: Architectural invariants `INV-POLA-A`, `INV-FAST-ACK`, `INV-ZERO-WRITE` from `docs/architecture/agent-capabilities-proposal.md`.
- Produces: Official n8n workflow engineering skill governing sub-50ms Fast-ACK, 6-sub-workflow modularity, execution data pruning, and zero-write buffering.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.agents/skills/n8n-workflow-governance/SKILL.md`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit**

```bash
git add tests/skills/test-n8n-workflow-governance.sh .agents/skills/n8n-workflow-governance/SKILL.md
git commit -m "feat(skills): add n8n-workflow-governance skill"
```

---

### Task 2: Author `skills/telegram-bot-guardrails/SKILL.md`

**Files:**
- Create: `.agents/skills/telegram-bot-guardrails/SKILL.md`
- Test: `tests/skills/test-telegram-bot-guardrails.sh`

**Interfaces:**
- Consumes: Telegram Bot API specifications from `docs/architecture/agent-capabilities-proposal.md`.
- Produces: Official messaging skill governing HTML parse mode, 64-byte callback payloads, spinner clearing SLA, and multipart binary streaming.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.agents/skills/telegram-bot-guardrails/SKILL.md`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit**

```bash
git add tests/skills/test-telegram-bot-guardrails.sh .agents/skills/telegram-bot-guardrails/SKILL.md
git commit -m "feat(skills): add telegram-bot-guardrails skill"
```

---

### Task 3: Author `skills/emvco-qris-mutator/SKILL.md`

**Files:**
- Create: `.agents/skills/emvco-qris-mutator/SKILL.md`
- Test: `tests/skills/test-emvco-qris-mutator.sh`

**Interfaces:**
- Consumes: EMVCo Merchant-Presented Mode specifications from `docs/architecture/agent-capabilities-proposal.md`.
- Produces: Official cryptography and payload mutation skill governing Tag 01 mutation, Tag 54 injection, merchant data preservation, and CRC16-CCITT polynomial `0x1021`.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.agents/skills/emvco-qris-mutator/SKILL.md`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit**

```bash
git add tests/skills/test-emvco-qris-mutator.sh .agents/skills/emvco-qris-mutator/SKILL.md
git commit -m "feat(skills): add emvco-qris-mutator skill"
```

---

### Task 4: Author `skills/serverless-pdf-lib/SKILL.md`

**Files:**
- Create: `.agents/skills/serverless-pdf-lib/SKILL.md`
- Test: `tests/skills/test-serverless-pdf-lib.sh`

**Interfaces:**
- Consumes: Cloudflare Worker isolate execution envelope from `docs/architecture/agent-capabilities-proposal.md`.
- Produces: Official PDF generation skill governing pure JS `pdf-lib` execution, Standard 14 font selection, A4 coordinate mathematics, and binary streaming.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.agents/skills/serverless-pdf-lib/SKILL.md`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit**

```bash
git add tests/skills/test-serverless-pdf-lib.sh .agents/skills/serverless-pdf-lib/SKILL.md
git commit -m "feat(skills): add serverless-pdf-lib skill"
```

---

### Task 5: Author `skills/redis-concurrency-persistence/SKILL.md`

**Files:**
- Create: `.agents/skills/redis-concurrency-persistence/SKILL.md`
- Test: `tests/skills/test-redis-concurrency-persistence.sh`

**Interfaces:**
- Consumes: Concurrency invariants `INV-CONCURRENCY`, `INV-ZERO-WRITE`, and Redis RESP Nil Bulk fix from `local-dev-tools-proposal.md`.
- Produces: Official Redis persistence and locking skill governing noeviction policies, atomic CAS stock decrement, ZSET unique code allocation, and write-behind queues.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.agents/skills/redis-concurrency-persistence/SKILL.md`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit**

```bash
git add tests/skills/test-redis-concurrency-persistence.sh .agents/skills/redis-concurrency-persistence/SKILL.md
git commit -m "feat(skills): add redis-concurrency-persistence skill"
```

---

### Task 6: Author `skills/cognitive-coprocessor-patterns/SKILL.md`

**Files:**
- Create: `.agents/skills/cognitive-coprocessor-patterns/SKILL.md`
- Test: `tests/skills/test-cognitive-coprocessor-patterns.sh`

**Interfaces:**
- Consumes: Cognitive co-processor patterns and domain defense from `docs/architecture/agent-capabilities-proposal.md`.
- Produces: Official cognitive agent skill governing FastAPI / Pydantic v2 endpoints, 3-layer domain defense, grinding gate, and zero settlement authority.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.agents/skills/cognitive-coprocessor-patterns/SKILL.md`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit**

```bash
git add tests/skills/test-cognitive-coprocessor-patterns.sh .agents/skills/cognitive-coprocessor-patterns/SKILL.md
git commit -m "feat(skills): add cognitive-coprocessor-patterns skill"
```

---

### Task 7: Configure MCP Profile A in `.agents/mcp_config.json` and Document Profile B

**Files:**
- Create: `.agents/mcp_config.json`
- Create: `.agents/mcp-profiles.md`
- Test: `tests/skills/test-mcp-config.sh`

**Interfaces:**
- Consumes: MCP Stratification matrix (Profile A Local vs Profile B Remote) from `docs/architecture/agent-capabilities-proposal.md`.
- Produces: Machine-readable Profile A configuration for Antigravity MCP discovery and documentation for Profile B staging setup.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Run test to verify it fails**
- [x] **Step 3: Implement `.agents/mcp_config.json` and `.agents/mcp-profiles.md`**
- [x] **Step 4: Run test to verify it passes**
- [x] **Step 5: Commit**

```bash
git add tests/skills/test-mcp-config.sh .agents/mcp_config.json .agents/mcp-profiles.md
git commit -m "feat(mcp): configure Profile A MCP and document Profile B"
```

---

### Task 8: Implement Master Verification Suite `docs/superpowers/plans/verify-agent-skills.sh`

**Files:**
- Create: `docs/superpowers/plans/verify-agent-skills.sh`
- Modify: `docs/superpowers/plans/verify-master.sh`
- Test: `bash docs/superpowers/plans/verify-agent-skills.sh`

**Interfaces:**
- Consumes: Test scripts from Tasks 1 through 7 (`tests/skills/*.sh`).
- Produces: Single master gate verifying skill files, frontmatter length boundaries, progressive disclosure line caps, agent-style en/em dash absence, and MCP configuration syntax.

- [x] **Step 1: Write the failing test**
- [x] **Step 2: Implement `docs/superpowers/plans/verify-agent-skills.sh`**
- [x] **Step 3: Modify `docs/superpowers/plans/verify-master.sh` to include skills verification**
- [x] **Step 4: Run verification suites to ensure they pass**
- [x] **Step 5: Commit**
