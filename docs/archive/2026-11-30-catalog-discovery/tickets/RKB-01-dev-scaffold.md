---
id: RKB-01
title: "Dev-Only Local Scaffold (9router, Miniflare, tg-mock, Redis)"
feature_slug: "catalog-discovery"
status: resolved
ticket_role: implementation
priority: normal
estimate: 1
tdd_layer: L0
blocked_by: []
origin_issue: "BOT-01"
approved_dossiers: ["TECH-001-catalog-discovery.md"]
context_pointers: ["../dossiers/TECH-001-catalog-discovery.md#L74-L95", "../dossiers/TECH-003-brewing-consultation.md#L75-L80"]
scope_paths: ["hermes/pyproject.toml", "workers/package.json", "workers/wrangler.jsonc", "workflows/package.json", "docker-compose.dev.yml"]
one_way_doors: ["hermes/**", "workers/**", "workflows/**", "docker-compose*.yml"]
verification_command: "mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json"
created_at: "2026-11-30"
---

# RKB-01: Dev-Only Local Scaffold (9router, Miniflare, tg-mock, Redis)

## Vertical Slice & Non-Goals

**Outcome (Caller -> Persistence):** Provision the full-local development scaffold so `hermes` (FastAPI + Pydantic v2 + `uv`), `workers` (Miniflare + `pdf-lib` + `postal-mime`), `workflows`, and `docker-compose.dev.yml` (`redis` with `noeviction` + AOF, `tg-mock`, and `9router` at `http://host.docker.internal:20128/v1` with `ROUTER_MODEL=gemini hydrogen low`) pass `L0` schema/config validation cleanly.

**Non-Goals (Shape Up No-Gos):**
- Production VPS deployment manifests, `cloudflared` tunnels, or `router.classai.id` credentials.
- Business logic implementation for catalog discovery, terroir defense, or brewing consultation (handled in `RKB-02`..`RKB-04`).

## Preconditions & Guardrails

- **Dependencies:** `approved_dossiers` (`TECH-001-catalog-discovery.md`) accepted; `blocked_by` empty.
- **ExecutionLease:** Verify via `mise x bun -- bun .agents/scripts/sdd/cli.ts lease list --json`. Never edit outside `ExecutionLease.scope_paths`.
- **One-Way Doors (`ONE_WAY_DOOR_GLOBS`):** `hermes/**`, `workers/**`, `workflows/**`, and `docker-compose*.yml` require `approved_one_way_doors` on the active lease.
- **Evaluator Lock:** `tests/e2e/**` is restricted to `planner`/`architect`. Implementers MUST NOT edit `tests/e2e/**`.
- **Granular CLIs:** Use `.agents/scripts/` and scoped targets only; never run aggregate `mise run test` or `mise run lint`.

## Technical Seams & Rabbit Holes

- **Accepted Contracts:** `../dossiers/TECH-001-catalog-discovery.md` (`L74-L95`) and `../dossiers/TECH-003-brewing-consultation.md` (`L75-L80`).
- **Public Seam:** Local dev manifests (`hermes/pyproject.toml`, `workers/package.json`, `workers/wrangler.jsonc`, `workflows/package.json`, `docker-compose.dev.yml`) wiring `rkb_internal` (`172.28.10.0/24`), `9router`, Miniflare, `tg-mock`, and Redis `7.2`.
- **RKB Limits & Rabbit Holes:**
  - `hermes/pyproject.toml` runtime `dependencies` MUST stay minimal (`fastapi>=0.115.0`, `pydantic>=2.9.0`, `uvicorn>=0.32.0`, `redis`, `httpx`; zero ORMs).
  - **Rabbit Hole to Avoid:** Do not include production `cloudflared` services, live Telegram tokens, or `router.classai.id` secrets in `docker-compose.dev.yml`.

## Acceptance Criteria (Gherkin)

```gherkin
Feature: Dev-Only Local Scaffold

  Rule: Local development manifests MUST wire 9router, Miniflare, tg-mock, and Redis without production secrets or ORMs

    Scenario: Valid local dev scaffold passes L0 verification
      Given hermes/pyproject.toml defines minimal FastAPI/Pydantic/Redis/httpx dependencies with zero ORMs
      And workers/package.json and workers/wrangler.jsonc configure Miniflare with pdf-lib and postal-mime
      And docker-compose.dev.yml defines redis (noeviction + AOF), tg-mock, and ROUTER_BASE_URL=http://host.docker.internal:20128/v1
      When L0 verification runs via tdd/cli.ts verify --layer L0 --json
      Then all schema and manifest checks pass with exit code 0

    Scenario: Reject production tunnel or ORM dependency in dev scaffold
      Given docker-compose.dev.yml or hermes/pyproject.toml is inspected
      When a check searches for cloudflared prod tunnels or sqlalchemy/orm packages
      Then zero production tunnel definitions or ORM dependencies are present

    Scenario Outline: Required dev environment variables and packages are declared
      Given the dev manifest "<manifest>"
      When parsed for "<required_entry>"
      Then "<required_entry>" is present and equals "<expected_mode>"

      Examples:
        | manifest               | required_entry        | expected_mode                      |
        | docker-compose.dev.yml | ROUTER_BASE_URL       | http://host.docker.internal:20128/v1 |
        | docker-compose.dev.yml | ROUTER_MODEL          | gemini hydrogen low                |
        | workers/package.json   | pdf-lib               | declared                           |
        | workers/package.json   | postal-mime           | declared                           |
```

## TDD Execution & Verification Gate

1. **RED:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-01 --phase RED --json`; verify missing/invalid manifests fail `L0`.
2. **GREEN:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-01 --phase GREEN --json`; author minimal manifests within `scope_paths`.
3. **REFACTOR:** `mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-01 --phase REFACTOR --json`; remove unused keys while keeping `L0` green.
4. **Verification Suite:**
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json`
   - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
   - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
   - `mise x bun -- bun .agents/scripts/exec/cli.ts telemetry --ticket RKB-01 --json`
   - `bun run .agents/scripts/sdd/cli.ts validate --feature catalog-discovery --json`

## Stop Conditions, Rollback & Output Contract

- **Return `NEEDS_CONTEXT` if:** Required `TECH-001` or `TECH-003` contract is ambiguous or `wrangler.jsonc` compatibility date is unspecified.
- **Return `BLOCKED` if:** Fix requires editing outside `scope_paths`, unapproved `ONE_WAY_DOOR_GLOBS`, or `tests/e2e/**`.
- **Rollback:** `git restore -- hermes/pyproject.toml workers/package.json workers/wrangler.jsonc workflows/package.json docker-compose.dev.yml`, preserve `transcript.jsonl`, and revoke lease.
- **Required `ImplementerResponse` JSON:**

```json
{
  "status": "DONE | DONE_WITH_CONCERNS | NEEDS_CONTEXT | BLOCKED",
  "files_changed": ["<path/relative/to/repo>"],
  "verification": {
    "command": "mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json",
    "exit_code": 0,
    "summary": "<observed pass/fail counts>"
  },
  "concerns_or_blocker": "Optional; required for DONE_WITH_CONCERNS, NEEDS_CONTEXT, or BLOCKED."
}
```
