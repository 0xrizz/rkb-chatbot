---
id: TECH-028
title: "Pre-Prod Live QA Round 2: Hermes Volume Isolation, Session Compression, Timeout Alignment & WF-05 Telemetry"
category: technical-spec
status: accepted
domain: "preprod-live-qa-fixes"
date: "2026-12-05"
decision_makers:
  - "architect"
  - "human-operator"
governing_tickets:
  - "RKB-LIVE-005"
  - "RKB-LIVE-006"
  - "RKB-LIVE-007"
  - "RKB-LIVE-008"
supersedes: []
---

# TECH-028: Pre-Prod Live QA Round 2: Hermes Volume Isolation, Session Compression, Timeout Alignment & WF-05 Telemetry

> **[One-Way Door] Explicit Approval:** This dossier governs protected `ONE_WAY_DOOR_GLOBS` (`hermes/**`, `workflows/**`, and `docker-compose*.yml`) and authorizes Stage 4 `ExecutionLease` grants with `approved_one_way_doors: ["hermes/**", "workflows/**", "docker-compose*.yml"]` for `RKB-LIVE-107`..`RKB-LIVE-110`.

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield remediation of 4 verified pre-prod live QA defects discovered after `TECH-027` deployment:
    1. **Hermes `/opt/data` Anonymous Volume Overwrite:** `nousresearch/hermes-agent:v0.23.6` declares `VOLUME /opt/data`. Because `hermes/Dockerfile` sets `HERMES_HOME=/opt/data` and `docker-compose.preprod.yml` only mounts `rkb_preprod_hermes_data:/opt/data/memory`, Docker creates/reuses an anonymous volume for `/opt/data`, shadowing image-baked `plugins/`, `config.yaml`, `SOUL.md`, and `knowledge/wiki.db` across rebuilds.
    2. **Hermes Session History & Prompt Bloat (`state.db`):** `nousresearch/hermes-agent:v0.23.6` defaults `compression.threshold: 0.5` (~500k tokens on 1M-context models), `threshold_tokens: null`, `protect_last_n: 20`, `hygiene_hard_message_limit: 5000`, `idle_compact_after_seconds: 0`, and `gateway.api_server.history_tool_output_max_chars: 0`. Session `rkb:tg:7227123826:v1` in `state.db` grew to 181 messages (`70,994` chars), causing `91,978–107,253` `promptTokens` per turn to `9router`.
    3. **`WF-02` vs `Hermes` Timeout & Retry Mismatch:** `WF-02` `Call Hermes Coprocessor` (`wf02-call-hermes`) uses `options.timeout: 20000` (20s) with `retryOnFail: true, maxTries: 1`, while Hermes defaults `agent.api_max_retries: 3` + `providers.custom.request_timeout_seconds: 15` (90–140s+ total). Orphaned Hermes requests finish 1–2 minutes after `WF-02` falls back to Tier 3 and write undelivered turns to `rkb_memory.db` / `state.db`.
    4. **`WF-05` `Emit INVOICE_DELIVERED Event` `undefined` Telemetry Fields:** In `WF-05` execution `3409`, `Emit INVOICE_DELIVERED Event` emitted `"traceId": "undefined"`, `"orderId": "undefined"`, `"invoiceNumber": "undefined"` because `$('Record TG & Claim SMTP').isExecuted` did not resolve upstream context after `Send Email via Resend`, and `String(smtpCtx.traceId)` stringified `undefined`.
- **Explicit Non-Goals (with Rationale):**
  - **Changing `RKB_MEMORY_DB` path (`/opt/data/memory/rkb_memory.db`):** Excluded — `rkb_preprod_hermes_data:/opt/data/memory` already persists `rkb_memory.db` cleanly; keeping `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` preserves existing pre-prod memory data.
  - **Adding new n8n nodes to `WF-02`:** Excluded — `WF-02` is at the 25-node cap; fixes must modify existing nodes only.
  - **Modifying `WF-04` or `WF-07`:** Excluded — not implicated in these 4 defects.

## 2. Architecture Decisions (MADR 4.0)

| Decision ID | Surface | Decision | Rationale |
| :--- | :--- | :--- | :--- |
| **INV-LIVE-07** | `hermes/Dockerfile`, `docker-compose.preprod.yml` | Set `HERMES_HOME=/opt/rkb-hermes` and `HERMES_WRITE_SAFE_ROOT=/opt/rkb-hermes` in `hermes/Dockerfile`, baking `config.yaml`, `SOUL.md`, `knowledge/`, and `plugins/` into `/opt/rkb-hermes/`. Keep `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` on named volume `rkb_preprod_hermes_data:/opt/data/memory`. | `/opt/rkb-hermes` is outside the base image's `VOLUME /opt/data` declaration, so `docker compose up -d --build` always serves current repo `plugins/`, `config.yaml`, `SOUL.md`, and `wiki.db`, while `rkb_memory.db` remains persisted in `/opt/data/memory`. |
| **INV-LIVE-08** | `hermes/config.yaml`, `workflows/wf02-intake.json` | Configure bounded compaction in `hermes/config.yaml` (`compression.enabled: true`, `threshold_tokens: 12000`, `target_ratio: 0.2`, `protect_last_n: 8`, `protect_first_n: 1`, `hygiene_hard_message_limit: 40`, `idle_compact_after_seconds: 900`, `micro_compact: true`, `proactive_prune_tokens: 6000`) and `gateway.api_server.history_tool_output_max_chars: 1500`. In `WF-02`, increment `session_epoch:<chatId>` in Redis on `/reset_preferensi` / `reset:profile` so `X-Hermes-Session-Id` rotates to `:v<N+1>`. | Prevents `state.db` prompt bloat (`>100k` tokens) by forcing token-based compression at `12,000` tokens and message-count hygiene at `40` messages, while `/reset_preferensi` cleanly isolates both `state.db` and `rkb_memory.db` into a new epoch. |
| **INV-LIVE-09** | `hermes/config.yaml`, `workflows/wf02-intake.json` | Set `agent.api_max_retries: 0`, `agent.run_budget_seconds: 14`, and `providers.custom.request_timeout_seconds: 12` in `hermes/config.yaml`. Set `retryOnFail: false` on `WF-02` `Call Hermes Coprocessor` (`wf02-call-hermes`) while keeping `options.timeout: 20000` and `onError: "continueErrorOutput"`. | Ensures Hermes completes or aborts within `<= 14s`, strictly inside `WF-02`'s `20s` HTTP timeout, eliminating orphaned 90–140s LLM retries and undelivered `rkb_memory.db` writes. |
| **INV-LIVE-10** | `workflows/wf05-delivery.json` | Update `Emit INVOICE_DELIVERED Event` (`wf05-emit-delivered`) to resolve context via ordered `try/catch` node lookups (`Record TG & Claim SMTP` -> `Prepare Binary PDF Attachment` -> `Init Context & Claim TG Lock` -> trigger nodes) without relying solely on `.isExecuted`, and guard `traceId`, `orderId`, `invoiceNumber`, and `telegramMessageId` against `undefined`/`NaN`. | Eliminates `"undefined"` telemetry fields when `Send Email via Resend` returns `{ id: "..." }` and `.isExecuted` fails to resolve in n8n's runtime sandbox. |

## 3. Verification & Rollback

- **Hermes Verification:** `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py`
- **Workflow Verification:** `bun test workflows/tests/intake.test.ts workflows/tests/delivery.test.ts && mise run validate:workflows:deep`
- **Live Pre-Prod Rollout Note:** When deploying `RKB-LIVE-107` to pre-prod, recreate `rkb-hermes-preprod` with `docker compose --env-file .env.preprod -f docker-compose.preprod.yml up -d --build --force-recreate hermes` (and prune any orphaned anonymous `/opt/data` volume if desired).
- **Rollback:** `git restore -- hermes/Dockerfile hermes/config.yaml docker-compose.preprod.yml workflows/wf02-intake.json workflows/wf05-delivery.json`, rebuild `rkb-hermes-preprod`, and re-import `wf02-intake.json` / `wf05-delivery.json`.
