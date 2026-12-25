---
id: TECH-017
title: "Production Container Topology, Env Contract, n8n v3.6.8 External Runners & 90s Timeout"
status: accepted
feature_slug: prod-runtime
last_updated: 2026-12-25
supersedes: [TECH-048, TECH-066, TECH-071, TECH-075]
---

# TECH-017: Production Container Topology, Env Contract, `n8n` `3.6.8` External Runners & `90s` Timeout

> **[One-Way Door]:** Governs `docker-compose.{prod,preprod,dev}.yml` and `scripts/{prod,preprod}.sh` (`ONE_WAY_DOOR_GLOBS`). Database migration from `2.50.16 -> 3.6.8` is one-way and reversible only via stopped-container `.n8n` volume restore + matching `N8N_ENCRYPTION_KEY`.

## 1. Context, Scope & Non-Goals

- **Context:** Consolidates the 6-service production/pre-production Compose topology, `.env.prod` separation & `scripts/prod.sh` preflight (`TECH-048`), `HERMES_TIMEOUT_MS=90000` headroom across `prod`/`preprod`/`dev` (`TECH-071`, superseding `TECH-066`'s `60000`), and pinned `n8nio/n8n:3.6.8` + `n8nio/runners:3.6.8` external task runners with the preprod-first two-hop upgrade protocol (`TECH-075`, superseding `TECH-048`'s `1.85.4` / 5-service / `N8N_RUNNERS_ENABLED=true`).
- **Explicit Non-Goals:**
  - Migrating `n8n` from SQLite (`sqlite-pooled` WAL) to PostgreSQL.
  - Direct `1.85.4 -> 3.6.8` upgrades skipping `2.50.16` `Settings > Migration Report`.
  - Modifying `workflows/wf01`..`wf08` business logic unrelated to `3.x` runner builtin allowlisting.
  - Cloudflare Tunnel/Workers (`TECH-018`) or EC2 hardening/backups (`TECH-018`).

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public Ingress (Untrusted)"]
        TG["Telegram Bot API / MacroDroid POS"]
        CF_EDGE["Cloudflare Zero Trust Edge"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway & Egress Bridge"]
        CLOUDFLARED["cloudflared (rkb-production Tunnel)"]
        BOT["bot (:3000, NODE_ENV=production, BOT_MODE=webhook, HERMES_TIMEOUT_MS=90000)"]
        N8N["n8n (n8nio/n8n:3.6.8, :5678, N8N_RUNNERS_MODE=external)"]
        CLASSAI["ClassAI Router (https://router.classai.id/v1) + Exa"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24, internal: true)"]
        RUNNERS["n8n-runners (n8nio/runners:3.6.8, :5680)"]
        REDIS[("Redis 7.2 (alias: rkb-redis, noeviction + AOF)")]
        HERMES["Hermes Co-Processor (:8642, run_budget_seconds=28)"]
        SQLITE[("rkb_prod_n8n_data (sqlite-pooled WAL)")]
        MEMDB[("SQLite FTS5 SessionDB")]
        SA_MOUNT[("google-sa-prod.json (:ro /run/secrets/google-sa.json)")]
    end

    TG --> CF_EDGE --> CLOUDFLARED
    CLOUDFLARED -->|"bot.rkb-chatbot-hobby.my.id"| BOT
    CLOUDFLARED -->|"n8n.rkb-chatbot-hobby.my.id"| N8N
    N8N -->|"Task Broker :5679 + N8N_RUNNERS_AUTH_TOKEN"| RUNNERS
    BOT -->|"SET idemp:tg:{id} NX EX 900 + cb:state:hermes"| REDIS
    BOT -->|"HTTP POST :8642 (AbortSignal 90000ms)"| HERMES
    N8N -->|"Lua CAS / Streams"| REDIS
    N8N -->|"Read-Only Prod SA"| SA_MOUNT
    N8N -->|"Local Volume"| SQLITE
    HERMES -->|"REDIS_URL"| REDIS
    HERMES -->|"HTTPS Bearer ROUTER_API_KEY"| CLASSAI
    HERMES -->|"Local Read/Write"| MEMDB
```

## 2. 6-Service Compose Topology & Environment Contracts

- **Sorted Services (`prod` & `preprod` parity):** `["bot", "cloudflared", "hermes", "n8n", "n8n-runners", "redis"]`.
- **Network & Port Isolation:** Zero published host ports across all 6 services; healthchecks defined on all 6 services. `redis` and `n8n-runners` attach exclusively to `rkb_internal` (`172.28.10.0/24`, `internal: true`).
- **Redis (`rkb-redis-prod`):** `redis:7.2-alpine`, `--save "" --appendonly yes --maxmemory 128mb --maxmemory-policy noeviction --protected-mode no`, volume `rkb_prod_redis_data:/data`, alias `rkb-redis`.
- **Hermes (`rkb-hermes-prod`):** `HERMES_HOME=/opt/rkb-hermes`, `RKB_MEMORY_DB=/opt/data/memory/rkb_memory.db` on `rkb_prod_hermes_data`, `ROUTER_BASE_URL=https://router.classai.id/v1`, `ROUTER_MODEL=coding-china-auto`, `EXA_API_KEY`, zero `host.docker.internal`, memory limit `1024M`.
- **Bot (`rkb-bot-prod`):** `NODE_ENV=production`, `BOT_MODE=webhook`, `HERMES_TIMEOUT_MS=90000` (matched across `docker-compose.prod.yml`, `docker-compose.preprod.yml`, and `docker-compose.dev.yml` for `30s` headroom over `60s` so slow LLM + wrap-up turns `~40s + ~20s <= 65s` do not prematurely abort), memory limit `256M`.
- **Cloudflared (`rkb-cloudflared-prod`):** `cloudflare/cloudflared:2026.11.0`, `tunnel --no-autoupdate run --token ${CLOUDFLARE_TUNNEL_TOKEN}`, memory limit `128M`.
- **n8n Main (`rkb-n8n-prod`):**
  - `image: n8nio/n8n:3.6.8` (pinned across both `prod` and `preprod`, zero `:latest`).
  - `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_BROKER_LISTEN_ADDRESS=0.0.0.0`, `N8N_RUNNERS_AUTH_TOKEN=${N8N_RUNNERS_AUTH_TOKEN}` (`>= 16` chars).
  - `N8N_RUNNERS_TASK_TIMEOUT=60`, `N8N_RUNNERS_HEARTBEAT_INTERVAL=5`, `N8N_RUNNERS_MAX_CONCURRENCY=5`.
  - `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, `N8N_PROXY_HOPS=1`.
  - `DB_SQLITE_POOL_SIZE=2` (`sqlite-pooled` WAL on `rkb_prod_n8n_data:/home/node/.n8n`), `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE=336`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000`, memory limit `1024M`.
  - Deprecated `N8N_RUNNERS_ENABLED=true` and `NODE_FUNCTION_ALLOW_BUILTIN` removed from `services.n8n.environment`.
  - Read-only prod Google SA mount: `/opt/rkb/secrets/google-sa-prod.json:/run/secrets/google-sa.json:ro`.
- **n8n External Task Runners (`n8n-runners`):**
  - `image: n8nio/runners:3.6.8` (exact semver parity with `n8n` across `prod` and `preprod`).
  - `N8N_RUNNERS_TASK_BROKER_URI=http://n8n:5679`, `N8N_RUNNERS_AUTH_TOKEN=${N8N_RUNNERS_AUTH_TOKEN}`, `N8N_RUNNERS_MAX_CONCURRENCY=5`, `N8N_RUNNERS_TASK_TIMEOUT=60`.
  - Mounts `./n8n/n8n-task-runners.json:/etc/n8n-task-runners.json:ro` allowlisting `NODE_FUNCTION_ALLOW_BUILTIN=crypto,net,zlib,node:crypto,node:net,node:zlib`.
  - `depends_on: { n8n: { condition: service_healthy } }`, healthcheck on `127.0.0.1:5680/healthz`, `rkb_internal` only, zero host ports.

## 3. Fail-Closed Preflight (`scripts/prod.sh`) & Required Env

- `VALID_SERVICES` in `scripts/prod.sh` and `scripts/preprod.sh` includes all 6 services including `n8n-runners`.
- Preflight validates required keys (`NODE_ENV=production`, `BOT_MODE=webhook`, `TELEGRAM_WEBHOOK_URL=https://bot.rkb-chatbot-hobby.my.id/webhook/tg`, `N8N_WEBHOOK_URL=https://n8n.rkb-chatbot-hobby.my.id`, `ROUTER_BASE_URL=https://router.classai.id/v1`, `ROUTER_MODEL=coding-china-auto`, `ROUTER_API_KEY`, `EXA_API_KEY`, `HERMES_API_SERVER_KEY`, `INTERNAL_WEBHOOK_SECRET`, `N8N_RUNNERS_AUTH_TOKEN` `>= 16` chars, `GOOGLE_SERVICE_ACCOUNT_FILE=/opt/rkb/secrets/google-sa-prod.json`, `KATALOG_KOPI_DOC_ID`, `PESANAN_B2B_DOC_ID`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, `ADMIN_CHAT_ID`) and fails closed (`exit 1`) before starting containers.
- Deterministic error codes: `PROD_ENV_MISSING_KEY`, `PROD_SA_FILE_NOT_FOUND`, `PROD_STAGING_LEAK_DETECTED`, `PROD_ROUTER_CONFIG_INVALID`, `RKB_COMPOSE_PARITY_DRIFT`, `RKB_RUNNER_AUTH_INVALID`, `RKB_RUNNER_UNAVAILABLE`, `RKB_BACKUP_REQUIRED`.

## 4. Preprod-First Two-Hop `n8n` Upgrade Protocol

1. **Repo Contract Cutover:** Keep `n8n/n8n-task-runners.json`, `.env.{prod,preprod}.example`, `docker-compose.{prod,preprod}.yml`, `scripts/{prod,preprod}.sh`, and `tests/prod/compose-env.test.ts` aligned at `3.6.8`.
2. **Preprod Hop 1 (`-> 2.50.16`):** Stop `preprod` `n8n`/`n8n-runners`, back up `rkb_preprod_n8n_data` + `N8N_ENCRYPTION_KEY`, boot `2.50.16`, verify `Settings > Migration Report`.
3. **Preprod Hop 2 (`2.50.16 -> 3.6.8`):** Stop `n8n`/`n8n-runners`, take stopped-container backup, boot `3.6.8`, run smoke/E2E across `wf01`..`wf08` Code nodes.
4. **Prod Hop 1 (`1.85.4 -> 2.50.16`):** Stop `prod` `n8n`, run `prod-backup.sh` + archive `N8N_ENCRYPTION_KEY`, boot `2.50.16`, verify zero unresolved blockers in `Settings > Migration Report`.
5. **Prod Hop 2 (`2.50.16 -> 3.6.8`):** Stop `prod` `n8n`/`n8n-runners`, take pre-3.x stopped-container backup, deploy `3.6.8`, run `./scripts/prod-smoke.sh` + `healthz`.
6. **Rollback:** Restore the pre-hop stopped-container `.n8n` tarball + matching `N8N_ENCRYPTION_KEY` (never downgrade image tag alone on a migrated `3.x` SQLite DB).

## 5. Normative Invariants & Verification Matrix

| ID | Normative Rule (RFC 2119) | Seam & Layer |
| :--- | :--- | :--- |
| **PR-INV-01** | `prod` and `preprod` Compose manifests MUST define exactly 6 healthchecked services (`bot`, `cloudflared`, `hermes`, `n8n`, `n8n-runners`, `redis`), zero host ports, and `redis` + `n8n-runners` exclusively on `rkb_internal`. | `L0` (`tests/prod/compose-env.test.ts`) + `lint:containers` |
| **PR-INV-02** | `prod` and `preprod` MUST pin `n8nio/n8n:3.6.8` and `n8nio/runners:3.6.8` with `N8N_RUNNERS_MODE=external`, `N8N_RUNNERS_AUTH_TOKEN`, `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true`, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, and `DB_SQLITE_POOL_SIZE=2`. | `L0` (`tests/prod/compose-env.test.ts`) |
| **PR-INV-03** | `n8n-runners` MUST mount `n8n/n8n-task-runners.json` `:ro` allowlisting `crypto,net,zlib,node:crypto,node:net,node:zlib`. | `L0` (`tests/prod/compose-env.test.ts`) |
| **PR-INV-04** | `docker-compose.{prod,preprod,dev}.yml` MUST explicitly set `HERMES_TIMEOUT_MS=90000` for `bot`. | `L0` (`tests/prod/compose-env.test.ts`) |
| **PR-INV-05** | `scripts/prod.sh` and `scripts/preprod.sh` MUST include `n8n-runners` in `VALID_SERVICES`, validate `N8N_RUNNERS_AUTH_TOKEN`, and fail closed on missing keys, missing prod SA, or staging credential leakage. | `L0`/`L1` (`lint:code` + `tests/prod/`) |
| **PR-INV-06** | `n8n` upgrades from `1.85.4` to `3.6.8` MUST execute `preprod`-first two-hop (`2.50.16` `Migration Report`) with stopped-container `.n8n` volume + `N8N_ENCRYPTION_KEY` backups before each hop. | `L4` (`docs/runbooks/n8n-upgrade-v3.md`) |
