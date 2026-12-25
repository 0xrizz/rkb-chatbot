# AGENTS.md

Root entry point for coding agents working in **Rumah Kopi Banjarsengon (`rkb-chatbot`)**. Keep repo-wide commands and non-obvious boundaries here; read path-scoped rules and runbooks on demand via Progressive Disclosure.

## Commands

All toolchains are pinned in `.mise.toml`. Use granular tasks rather than aggregate `mise run lint` or `mise run test` (prohibited by `.agents/rules/tdd-discipline.md`).

- **Single Python test (`hermes/`)**:
  `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -p no:cacheprovider hermes/tests/<test_file>.py`
- **Python suite (`hermes/`)**: `mise run test:python`
- **Bot gateway tests & typecheck (`bot/`)**: `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
- **Live QA harness tests & typecheck (`scripts/qa-live/`)**: `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)`
- **Single Agent script test**: `(cd .agents/scripts/<module> && bun test <file>.test.ts)` (modules: `edge`, `exec`, `roadmap`, `sandbox`, `sdd`, `tdd`; full suite: `mise run test:agents`)
- **Workers tests**: `(cd workers && bun test)`
- **Redis Lua L3 tests**: `mise run test:redis:lua` (ephemeral Redis on port `16379`, `REDIS_TEST_URL=redis://127.0.0.1:16379`)
- **Layered TDD verification**: `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2|L3|L4|all>`
- **Pre-production stack (`./scripts/preprod.sh`)**: `mise run preprod:{up,down,status,logs,rebuild}`
- **Production stack (`./scripts/prod.sh`)**: `./scripts/prod.sh <up|down|status|logs|rebuild|preflight>`, `./scripts/prod-smoke.sh`, `./scripts/prod-backup.sh`
- **Live E2E & QA runs**: `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts` and `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts`
- **Lint & static analysis**: `mise run lint:code` (`biome`, `ruff`, `shellcheck`, `shfmt`), `mise run lint:workflows`, `mise run validate:workflows:deep`, `mise run lint:containers`, `mise run lint:security` (`lint:style` is deprecated)
- **SDD lifecycle CLI**: `mise x bun -- bun .agents/scripts/sdd/cli.ts <validate|frontier|graduate|reopen|abort|lease|mode|guard> --json` (use `graduate --bump <major|minor|patch>`; shortcut: `mise run validate:sdd`)
- **Sibling harness CLIs**: `.agents/scripts/tdd/cli.ts`, `.agents/scripts/roadmap/cli.ts`, `.agents/scripts/exec/cli.ts`, `.agents/scripts/edge/cli.ts`, `.agents/scripts/sandbox/cli.ts`

## Boundaries & Architecture

- **`bot/`**: grammY + Bun Telegram gateway on `:3000` (`BOT_MODE=polling|webhook`), owning `idemp:tg:{update_id}`, HTML templates (`bot/src/templates.ts`), `cb:state:hermes` circuit breaker, and `:8642` Hermes wire client.
- **`workflows/`**: n8n `3.6.8` ingress and orchestration workflows (`WF-01`..`WF-08`, max 25 nodes, `active: false` in git) with external `n8n-runners` (`:5680`, 6 preprod/prod services) behind `cloudflared` on port `5678` (Pola A fast ack `< 50 ms`; `WF-04` Fast-ACK `< 2,000 ms`).
- **`hermes/`**: Internal cognitive co-processor on port `8642` running locked-down `NousResearch/hermes-agent` (`HERMES_TIMEOUT_MS=90000`, `max_turns: 5`, `run_budget_seconds: 28`) per `ADR-0003` and `docs/specs/hermes-nousresearch/spec.md`. Holds zero settlement authority; `hermes/` stays free of coding-agent harness tooling.
- **`workers/`**: Cloudflare Workers edge fulfilment (128 MB V8 isolate, `< 10 ms` CPU for QRIS/settlement, `< 50 ms` CPU for `pdf-lib` invoices with `shipping_address` and optional `grind_size`). `workers/package.json` stays free of agent tooling.
- **`scripts/`**: Operational shell scripts (`scripts/preprod.sh`, `scripts/prod.sh`, `scripts/prod-backup.sh`, `scripts/prod-smoke.sh`) and atomic Redis Lua scripts (`maxmemory-policy noeviction`, finite Redlock TTLs, `ZSET` payment codes). Google Sheets is strictly read-only from bot runtime.
- **`scripts/qa-live/`**: `automated-qa-bot` MTProto + Gmail (`gmail.readonly`) live QA harness (`QA_LIVE_RUN=1`; offline under default `bun test`).
- **Docker network isolation**: `bot/`, `hermes/`, and `workflows/` communicate exclusively over the isolated bridge `rkb_internal` (`172.28.10.0/24` in `docker-compose.dev.yml`). Do not reference `app_internal`.
- **Retired legacy paths**: Do not use `bin/rkb` or `tools/rkb-cli/` (replaced by `.agents/scripts/sdd/cli.ts`). Keep `RSH-*.md` and `GRILL-*.md` in Session Brain only; repository `dossiers/` holds only `TECH-XXX.md`.

## Deterministic Enforcement

Zero-exception invariants are enforced by hooks and CLI gates rather than prose emphasis:

- **Tool guards**: `.agents/hooks.json` routes `PreToolUse` and `PostToolUse` to `mise x bun -- bun .agents/scripts/sdd/cli.ts guard pre-tool|post-tool`, enforcing `ExecutionLease` write locks on `workflows/**`, `hermes/**`, `workers/**`, `scripts/**`, `RSH-*`/`GRILL-*` quarantine, and `pm` write locks.
- **TDD phase locks**: `.agents/scripts/tdd/cli.ts` and `sdd/cli.ts lease set-phase` enforce `RED -> GREEN -> REFACTOR` locks and evaluator-only authorship for `tests/e2e/**`.
- **Edge & sandbox audits**: `.agents/scripts/edge/cli.ts check` blocks disallowed V8 APIs; `.agents/scripts/sandbox/cli.ts` enforces offline dependency pinning (`INV-03`).
- **Graphify auto-sync**: Native git hooks (`graphify hook install`) refresh code AST automatically on commit/merge/checkout/rewrite, respecting `.graphifyignore`. When core markdown docs change, `.git/hooks/post-commit` writes `graphify-out/needs_update` so agents know to run semantic doc refresh (`/graphify --update`) and regenerate `wiki/`, `obsidian/`, and `graph.svg` when requested.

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
