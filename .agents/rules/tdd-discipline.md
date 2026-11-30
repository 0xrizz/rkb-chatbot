---
trigger: always_on
---

# TDD Discipline and Verification Matrix

Mandatory test-driven development gates, five-layer verification rules, and anti-reward-hacking controls for `rkb-chatbot`.

## 1. Five-Layer Verification Matrix

Agents MUST verify changes using `mise x bun -- .agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2|L3|L4|all>` and granular `mise run <task>` targets. Aggregate `mise run lint` and `mise run test` targets are prohibited.

- `L0`: Static lint, security scan, AST banned-API scan (`.agents/scripts/edge/cli.ts check`), and TDD audit (`.agents/scripts/tdd/cli.ts audit`).
- `L1`: Unit tests (`pytest` and `bun test`) enforcing an `85%` minimum coverage threshold.
- `L2`: Contract tests covering Pydantic schemas, Telegram Bot API payloads, and EMVCo QRIS tags.
- `L3`: Ephemeral local service integration using `redis-server` on port `16379`, `miniflare`, and `tg-mock`.
- `L4`: End-to-end verification under `tests/e2e/**`.

## 2. Evaluator-Only Lock on End-to-End Tests

Implementer and patch roles (`implementer`, `patch-subagent`) MUST NOT create or modify files under `tests/e2e/**`. Only `planner` or `architect` roles may author or update `tests/e2e/**` tests.

## 3. RED -> GREEN -> REFACTOR Phase Locks

Transitions of `ExecutionLease.tdd_phase` MUST run through `mise x bun -- .agents/scripts/sdd/cli.ts lease set-phase`.

- `RED`: Requires failing test evidence recorded in session telemetry and verified via `.agents/scripts/exec/cli.ts telemetry`.
- `GREEN`: Locks test files (`tests/**`, `*.test.*`, `*.spec.*`) against edits so agents fix implementation code instead of weakening tests.
- `REFACTOR`: Preserves green test status without modifying assertions to hide regressions.

## 4. Excluded Stack Tools

Zero `happy-dom`, `vitest`, `drizzle`, or `d1` packages or configurations may enter `rkb-chatbot`.
