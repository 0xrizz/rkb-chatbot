# AGENTS.md

Root entry point for coding agents working in **Rumah Kopi Banjarsengon (`rkb-chatbot`)**. Keep repo-wide commands and non-obvious boundaries here; read path-scoped rules and runbooks on demand via Progressive Disclosure.

## Commands

All toolchains are pinned in `.mise.toml`. Use granular tasks rather than aggregate `mise run lint` or `mise run test` (prohibited by `.agents/rules/tdd-discipline.md`).

- **Single Python test (`hermes/`)**:
  `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/<test_file>.py`
- **Python suite (`hermes/`)**: `mise run test:python`
- **Single Agent script test**: `(cd .agents/scripts/<module> && bun test <file>.test.ts)` (modules: `edge`, `exec`, `roadmap`, `sandbox`, `sdd`, `tdd`; full suite: `mise run test:agents`)
- **Workers tests**: `(cd workers && bun test)`
- **Redis Lua L3 tests**: `mise run test:redis:lua` (ephemeral Redis on port `16379`, `REDIS_TEST_URL=redis://127.0.0.1:16379`)
- **Layered TDD verification**: `mise x bun -- .agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2|L3|L4|all>`
- **Lint & static analysis**: `mise run lint:code` (`biome`, `ruff`, `shellcheck`, `shfmt`), `mise run lint:workflows`, `mise run validate:workflows:deep`, `mise run lint:containers`, `mise run lint:security`, `mise run lint:style`
- **SDD lifecycle CLI**: `mise x bun -- .agents/scripts/sdd/cli.ts <validate|frontier|graduate|abort|lease|mode|guard> --json` (shortcut: `mise run validate:sdd`)
- **Sibling harness CLIs**: `.agents/scripts/tdd/cli.ts`, `.agents/scripts/roadmap/cli.ts`, `.agents/scripts/exec/cli.ts`, `.agents/scripts/edge/cli.ts`, `.agents/scripts/sandbox/cli.ts`

## Boundaries & Architecture

- **`workflows/`**: n8n ingress workflows (`WF-01`..`WF-08`, max 25 nodes, `active: false` in git) behind `cloudflared` on port `5678` (Pola A fast ack `< 50 ms`).
- **`hermes/`**: Internal cognitive co-processor on port `8642` running locked-down `NousResearch/hermes-agent` per `ADR-0003` and `docs/specs/hermes-nousresearch/spec.md`. Holds zero settlement authority; `hermes/` stays free of coding-agent harness tooling.
- **`workers/`**: Cloudflare Workers edge fulfillment (128 MB V8 isolate, `< 10 ms` CPU for QRIS/settlement, `< 50 ms` CPU for `pdf-lib` invoices). `workers/package.json` stays free of agent tooling.
- **`scripts/`**: Operational shell and atomic Redis Lua scripts (`maxmemory-policy noeviction`, finite Redlock TTLs, `ZSET` payment codes). Google Sheets is strictly read-only from bot runtime.
- **Docker network isolation**: `hermes/` and `workflows/` communicate exclusively over the isolated bridge `rkb_internal` (`172.28.10.0/24` in `docker-compose.dev.yml`). Do not reference `app_internal`.
- **Retired legacy paths**: Do not use `bin/rkb` or `tools/rkb-cli/` (replaced by `.agents/scripts/sdd/cli.ts`). Keep `RSH-*.md` and `GRILL-*.md` in Session Brain only; repository `dossiers/` holds only `TECH-XXX.md`.

## Deterministic Enforcement

Zero-exception invariants are enforced by hooks and CLI gates rather than prose emphasis:

- **Tool guards**: `.agents/hooks.json` routes `PreToolUse` and `PostToolUse` to `mise x bun -- .agents/scripts/sdd/cli.ts guard pre-tool|post-tool`, enforcing `ExecutionLease` write locks on `workflows/**`, `hermes/**`, `workers/**`, `scripts/**`, `RSH-*`/`GRILL-*` quarantine, and `pm` write locks.
- **TDD phase locks**: `.agents/scripts/tdd/cli.ts` and `sdd/cli.ts lease set-phase` enforce `RED -> GREEN -> REFACTOR` locks and evaluator-only authorship for `tests/e2e/**`.
- **Edge & sandbox audits**: `.agents/scripts/edge/cli.ts check` blocks disallowed V8 APIs; `.agents/scripts/sandbox/cli.ts` enforces offline dependency pinning (`INV-03`).

## Progressive Disclosure

Read domain guides, modular rules, and multi-step runbooks on demand using plain paths rather than inline imports:

| Scope | Path | Load Mechanism |
| :--- | :--- | :--- |
| Domain & Architecture | `GLOSSARY.md`, `docs/adr/`, `docs/architecture/`, `docs/specs/` | On-demand `read_file` |
| SDD & Issue Workflow | `.agents/rules/sdd-lifecycle-governance.md`, `docs/agents/spec-driven-development.md` | `model_decision` / `read_file` |
| Service Rules | `.agents/rules/rkb-hermes.md`, `.agents/rules/rkb-workers.md`, `.agents/rules/rkb-workflows.md`, `.agents/rules/rkb-redis-lua.md` | `glob` trigger on path edit |
| TDD & Research Quarantine | `.agents/rules/tdd-discipline.md`, `.agents/rules/research-quarantine.md` | `always_on` |
| MCP, Sandbox & Roadmaps | `.agents/rules/mcp-tooling-strategy.md`, `.agents/rules/roadmap-governance.md` | `model_decision` |
| Task Runbooks | `.agents/skills/*/SKILL.md` | On-demand skill trigger |
