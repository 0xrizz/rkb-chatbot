# Rumah Kopi Banjarsengon (`rkb-chatbot`)

Automated Telegram conversational commerce, Mount Argopuro (*Java Rengganis*) terroir-grounded barista consultation, EMVCo dynamic QRIS payment orchestration, real-time MacroDroid POS settlement matching, and serverless A4 PDF invoicing for **RKB Roastery** (Jember, East Java).

---

## System Overview

`rkb-chatbot` uses **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State** (`ADR-0001`, `ADR-0002`, `ADR-0003`):

- **`bot/` (`rkb-bot`, `:3000`)** is the Telegram ingress gateway (`BOT_MODE=polling|webhook`, `POST /webhook/tg`, `GET /health`). It enforces `idemp:tg:{update_id}` deduplication, renders centralised HTML templates, runs the `cb:state:hermes` circuit breaker (`HERMES_TIMEOUT_MS=90000` in Compose; `60000` default in `bot/src/config.ts`), and routes requests to `hermes:8642` and `n8n:5678`.
- **`n8n` (`WF-01`..`WF-08`, `:5678`)** owns Tier 2 deterministic and financial state, including `WF-02` `awaiting_grind` intake, `WF-04` Fast-ACK settlement (`< 2,000 ms`), `WF-05` delivery, `WF-06` expiry rollback, and `WF-07` checkout.
- **`hermes` (`NousResearch/hermes-agent`, `:8642`)** runs strictly as an internal, locked-down cognitive co-processor (Tier 1 conversational reasoning) over the isolated `rkb_internal` Docker bridge (`172.28.10.0/24`).
- **`workers/` (`rkb-qris-worker`, `rkb-pdf-worker`, `rkb-email-ingest-worker`)** handle EMVCo dynamic QRIS mutation, stateless `pdf-lib` A4 PDF invoices (with `shipping_address` and `grind_size`), and bounded email settlement audit ingestion.

<img src="./docs/assets/diagrams/system-overview.svg" alt="System Overview" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart TB
    subgraph External["External APIs"]
        TG["Telegram Bot API"]
        MD["MacroDroid POS"]
        Sheets["Google Sheets (SSOT)"]
        Router["LLM Router"]
    end

    subgraph Edge["Cloudflare Edge"]
        Tunnel["cloudflared (QUIC)"]
        Workers["CF Workers<br/>(QRIS, PDF w/ grind_size & Email)"]
    end

    subgraph Internal["rkb_internal"]
        Bot["bot/ Gateway (:3000)<br/>(TG Ingress + cb:state:hermes)"]:::focal
        N8N["n8n Workflows (WF-01..08)<br/>(WF-02 awaiting_grind, WF-04 Fast-ACK)"]:::focal
        Hermes["hermes-agent (:8642)"]:::focal
        Redis["Redis 7.2 (:6379)"]
    end

    TG -->|"TG Webhook"| Tunnel
    MD -->|"POS POST"| Tunnel
    Tunnel -->|"/webhook/tg"| Bot
    Tunnel -->|"/webhook/settlement-matching"| N8N
    Bot <-->|"idemp + cb + draft"| Redis
    Bot -->|"Chat API (:8642)"| Hermes
    Bot -->|"Checkout / Cancel"| N8N
    N8N <-->|"Redlock + Lua"| Redis
    N8N -->|"Chat API"| Hermes
    Hermes <-->|"OpenAI Wire"| Router
    N8N -->|"QRIS / PDF"| Workers
    N8N <-->|"Read / Write"| Sheets

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

---

## Quickstart (Local Development)

All runtimes and linters are pinned in [`.mise.toml`](.mise.toml).

1. **Install the pinned toolchain:**
   ```bash
   mise install
   ```
2. **Configure local environment:**
   ```bash
   cp .env.dev.example .env.dev
   ```
3. **Start local dev services (`tg-mock` on `:8081`, `redis` on `:6379`, `hermes` on `:8642`, `bot` on `:3000`):**
   ```bash
   docker compose -f docker-compose.dev.yml up -d
   ```
4. **Run unit and contract test suites:**
   ```bash
   mise run test:python
   (cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)
   (cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
   mise run test:edge:local
   mise run test:redis:lua
   ```
5. **Run full L0–L4 verification matrix:**
   ```bash
   mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json
   ```

## Pre-Production Stack (`scripts/preprod.sh`)

Manage the 6-service Pre-Production stack (`redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, `cloudflared`) via `./scripts/preprod.sh` or its `mise run preprod:*` tasks. `up` and `rebuild` run strict preflight checks (`.env.preprod` secrets, Google Service Account file, dev-stack conflict, and host `9router` on `:20128`) and wait for all container healthchecks:

```bash
./scripts/preprod.sh <up|down|status|logs|rebuild>
# or via mise:
mise run preprod:up       # strict preflight + start + wait for healthchecks
mise run preprod:status   # container status and health
mise run preprod:logs     # follow logs (or pass service: mise run preprod:logs -- bot)
mise run preprod:rebuild  # strict preflight + rebuild images + wait
mise run preprod:down     # stop pre-production containers
```

To run the automated live Telegram + Gmail QA harness (`scripts/qa-live/`), set `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts` (disabled by default for offline `bun test`).

For full setup details, see the [Getting Started Guide](docs/guide/getting-started.md) and [Environment & Deployment Setup](docs/guide/environment-and-deployment-setup.md).

## Production Deployment (`scripts/prod.sh`)

Run the 6-service production stack (`docker-compose.prod.yml` with `.env.prod` copied from `.env.prod.example`) via `./scripts/prod.sh`, verify live endpoints non-destructively with `./scripts/prod-smoke.sh`, and schedule volume backups with `./scripts/prod-backup.sh`:

```bash
./scripts/prod.sh <up|down|status|logs|rebuild|preflight>
./scripts/prod-smoke.sh   # non-destructive GET-only HTTP + Redis smoke gate
./scripts/prod-backup.sh  # encrypted/restricted (umask 077) Redis, n8n & Hermes backups
```

For full host setup, TLS/Tunnel routing, and cutover procedures, see the [Production Deployment Guide](docs/guide/production-deployment.md).

---

## Repository Layout

| Directory | Purpose | Service Guide |
| :--- | :--- | :--- |
| `bot/` | grammY + Bun Telegram ingress gateway (`:3000`, `BOT_MODE=polling\|webhook`), HTML templates, `cb:state:hermes` | [docs/specs/bot-telegram/spec.md](docs/specs/bot-telegram/spec.md) |
| `workflows/` | 8 n8n workflows (`WF-01`..`WF-08`, `active: false` in Git; `WF-02` `awaiting_grind`, `WF-04` Fast-ACK) | [workflows/README.md](workflows/README.md) |
| `hermes/` | Locked-down `NousResearch/hermes-agent:v0.23.6` + 4 Python plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`) | [hermes/README.md](hermes/README.md) |
| `workers/` | Cloudflare Workers (`qris`, `pdf` w/ `shipping_address` + `grind_size`, `email-ingest`) in TypeScript | [workers/README.md](workers/README.md) |
| `scripts/` | Atomic Redis 7.2 Lua scripts (`scripts/lua/`), `preprod.sh`, `prod*.sh`, `k6` SLA benchmarks, and `scripts/qa-live/` (`automated-qa-bot`) | [scripts/README.md](scripts/README.md) |
| `tests/e2e/` | L4 local and pre-production end-to-end test suites (`PREPROD_E2E=1`) | [docs/reference/testing-and-verification.md](docs/reference/testing-and-verification.md) |
| `docs/` | Standardised documentation (Diátaxis + arc42/C4 + ADRs + SDD specs) | [docs/README.md](docs/README.md) |
| `.agents/` | SDD lifecycle CLI, TDD verification CLI, and agent governance rules | [docs/agents/spec-driven-development.md](docs/agents/spec-driven-development.md) |

---

## Documentation Navigation

Start at **[docs/README.md](docs/README.md)**, routed by audience:

- **Stakeholders & Report Team:**
  - [Executive Summary](docs/executive-summary.md)
  - [Business Context (`rkb-roastery.md`)](docs/business-context/rkb-roastery.md)
  - [Product Requirements (`PRD.md`)](docs/PRD.md)
  - [Architecture Overview (arc42 & C4)](docs/architecture/README.md)
  - [Architecture Decision Records (`docs/adr/`)](docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md)
  - [Verification & Live QA Report](docs/qa/verification-report.md)
- **Technical Collaborators:**
  - [Getting Started](docs/guide/getting-started.md)
  - [Environment & Deployment Setup](docs/guide/environment-and-deployment-setup.md)
  - [API & Event Contracts](docs/reference/api-and-events.md)
  - [Redis Keyspace & Lua Scripts](docs/reference/redis-keyspace-and-lua.md)
  - [Contributing Guidelines](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Glossary](GLOSSARY.md)

---

## License

- **Code, workflows & infrastructure:** [Apache License 2.0](LICENSE) (`Copyright 2026 0xrizz and contributors`; see [NOTICE](NOTICE))
- **Documentation (`docs/`) & knowledge base (`hermes/knowledge/`):** [CC-BY-4.0](docs/LICENSE)
