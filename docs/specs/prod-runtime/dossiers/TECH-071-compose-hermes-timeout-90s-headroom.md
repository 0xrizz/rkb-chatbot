---
id: TECH-071
title: "Compose HERMES_TIMEOUT_MS 90000ms Headroom Alignment Across Runtime Profiles"
category: technical-spec
status: accepted
domain: "prod-runtime"
date: "2026-12-10"
decision_makers:
  - "architect"
  - "user"
governing_tickets:
  - "ISS-001"
  - "TKT-001"
supersedes:
  - "TECH-066 (HERMES_TIMEOUT_MS=60000 value)"
---

# TECH-071: Compose `HERMES_TIMEOUT_MS` 90000ms Headroom Alignment Across Runtime Profiles

> **[One-Way Door Approval Required]**: Modifies `docker-compose*.yml` (`docker-compose.prod.yml`, `docker-compose.preprod.yml`, `docker-compose.dev.yml`). Explicit human approval obtained via `/grilling` (`Q2`–`Q3` locked `2026-12-10`).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Bounded context: `prod-runtime` Compose environment injection for `bot` (`rkb-bot-prod`, `rkb-bot-preprod`, `rkb-bot-dev`), extending `TECH-066` after live production evidence (`2026-12-10`, `rkb:tg:7227123826:v5`) where a `40.2s` LLM call + `20.3s` wrap-up call finished at `60.7s` — `715 ms` after `bot` aborted at `60,001 ms` (`HERMES_TIMEOUT_MS=60000`).
  - Raising `HERMES_TIMEOUT_MS` to `90000` across `prod`, `preprod`, and `dev` Compose manifests (paired with `hermes-nousresearch` `TECH-070` lowering `agent.run_budget_seconds` to `28`) ensures `bot`'s `AbortSignal.timeout` strictly exceeds `run_budget_seconds: 28` + slow LLM call + wrap-up call.
- **Explicit Non-Goals (with Rationale):**
  - **Modifying `bot/src/**`:** `bot/src/config.ts` (`loadBotConfig`) and `bot/src/clients.ts` (`AbortSignal.timeout(config.hermesTimeoutMs)`) already honor `HERMES_TIMEOUT_MS=90000`.
  - **Modifying `hermes/**`:** Owned by `hermes-nousresearch` `TECH-070`.

```mermaid
flowchart LR
    BOT["rkb-bot (HERMES_TIMEOUT_MS=90000)"] -->|"POST /v1/chat/completions"| HERMES["Hermes (run_budget_seconds=28)"]
    HERMES -->|"Slow call ~40s + wrap-up ~20s <= 65s < 90s"| BOT
```

## 2. Architecture Decisions (MADR 4.0)

- **Decision Drivers:**
  1. `HERMES_TIMEOUT_MS` MUST strictly exceed `run_budget_seconds: 28` + slow LLM call (`~40s`) + wrap-up call (`~20s`).
  2. All three Compose profiles (`prod`, `preprod`, `dev`) MUST remain parity-aligned per `TECH-066`.

| Option | Summary | Pros (vs. Drivers) | Cons (vs. Drivers) | Status & Rejection Rationale |
| :--- | :--- | :--- | :--- | :--- |
| **Option 0: Do Nothing** | Keep `HERMES_TIMEOUT_MS=60000` | Zero diff | Aborts valid turns when wrap-up call pushes total > `60s` | **Rejected** |
| **Option 1: Set `HERMES_TIMEOUT_MS=90000` in `prod`, `preprod`, `dev` + `compose-env.test.ts`** | Raise `HERMES_TIMEOUT_MS` to `90000` across all 3 Compose files and update contract test | `30s` headroom above `60s`; preserves `TECH-066` cross-env parity; zero `bot/src/` changes | Touches `docker-compose*.yml` (One-Way Door) | **Accepted** |

### 2.1 MADR Consequence & Reversibility Summary

- **Migration Path:** Update `HERMES_TIMEOUT_MS=90000` in `docker-compose.prod.yml`, `docker-compose.preprod.yml`, `docker-compose.dev.yml`, and `tests/prod/compose-env.test.ts`, verify via `bun test tests/prod/compose-env.test.ts`, and recreate `bot` container during deploy.
- **Rollback Path:** `git restore docker-compose.prod.yml docker-compose.preprod.yml docker-compose.dev.yml tests/prod/compose-env.test.ts` and recreate `bot`.

## 3. Interface, State & Schema Contracts

- **Compose Contract:** `services.bot.environment` includes `HERMES_TIMEOUT_MS=90000` in `docker-compose.prod.yml:163`, `docker-compose.preprod.yml:156`, and `docker-compose.dev.yml:109`.
- **Public-Seam Verification:** `bun test tests/prod/compose-env.test.ts` (`L0` contract verification via `docker compose config --format json` and raw YAML parity assertions).
