# Rumah Kopi Banjarsengon (`rkb-chatbot`)

Automated Telegram conversational commerce, Mount Argopuro (*Java Rengganis*) terroir-grounded barista consultation, EMVCo dynamic QRIS payment orchestration, real-time MacroDroid POS settlement matching, and serverless A4 PDF invoicing for **RKB Roastery** (Jember, East Java).

---

## System Overview

`rkb-chatbot` uses **Asynchronous Fast-Acknowledge Ingress with Supervised Two-Tier State** (`ADR-0001`, `ADR-0002`, `ADR-0003`): `n8n` acts as the public webhook gateway (returning `< 50 ms` fast acknowledgements to Telegram) and owns Tier 2 deterministic/financial state, while `NousResearch/hermes-agent` (`:8642`) runs strictly as an internal, locked-down cognitive co-processor (Tier 1 conversational reasoning) over the isolated `rkb_internal` Docker bridge (`172.28.10.0/24`).

<img src="./docs/assets/diagrams/system-overview.svg" alt="System Overview" />

<details>
<summary>Mermaid source</summary>

```mermaid
flowchart LR
    subgraph External["External Actors & APIs"]
        TG["Telegram Bot API"]
        MD["MacroDroid Android POS"]
        Sheets["Google Sheets (Read-Only SSOT + Order Ledger)"]
        Router["LLM Router (9router / ClassAI)"]
    end

    subgraph Edge["Cloudflare Edge"]
        Tunnel["cloudflared (QUIC UDP/7844)"]
        QRIS["rkb-qris-worker (/qris/generate)"]
        PDF["rkb-pdf-worker (/invoice/generate)"]
    end

    subgraph Internal["rkb_internal (172.28.10.0/24)"]
        N8N["n8n Workflows (WF-01..WF-08, :5678)"]
        Hermes["hermes-agent v0.23.6 (:8642)"]
        Redis["Redis 7.2 (noeviction, :6379)"]
    end

    TG -->|"POST /webhook/tg"| Tunnel
    MD -->|"POST /webhook/settlement-matching"| Tunnel
    Tunnel --> N8N
    N8N <-->|"Redlock + Lua CAS"| Redis
    N8N -->|"POST /v1/chat/completions"| Hermes
    Hermes <-->|"OpenAI Wire"| Router
    N8N -->|"EMVCo Tag 01/54/63"| QRIS
    N8N -->|"pdf-lib A4 Invoice"| PDF
    N8N -->|"Catalog Read / Order Write"| Sheets
```

</details>

---

## Quickstart (Local Development)

All runtimes and linters are pinned in [`.mise.toml`](.mise.toml).

1. **Install pinned toolchain:**
   ```bash
   mise install
   ```
2. **Configure local environment:**
   ```bash
   cp .env.dev.example .env.dev
   ```
3. **Start local dev services (`tg-mock` on `:8081`, `redis` on `:6379`, `hermes` on `:8642`):**
   ```bash
   docker compose -f docker-compose.dev.yml up -d
   ```
4. **Run unit & contract test suites:**
   ```bash
   mise run test:python
   mise run test:edge:local
   mise run test:redis:lua
   ```
5. **Run full L0–L4 verification matrix:**
   ```bash
   mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json
   ```

For full Pre-Production (`docker-compose.preprod.yml` + `cloudflared` + `n8n`) setup, see the [Getting Started Guide](docs/guide/getting-started.md) and [Environment & Deployment Setup](docs/guide/environment-and-deployment-setup.md).

---

## Repository Layout

| Directory | Purpose | Service Guide |
| :--- | :--- | :--- |
| `workflows/` | 8 n8n workflows (`WF-01`..`WF-08`, `active: false` in Git) | [workflows/README.md](workflows/README.md) |
| `hermes/` | Locked-down `NousResearch/hermes-agent:v0.23.6` + 4 Python plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`) | [hermes/README.md](hermes/README.md) |
| `workers/` | Cloudflare Workers (`qris`, `pdf`, `email-ingest`) in TypeScript | [workers/README.md](workers/README.md) |
| `scripts/` | Atomic Redis 7.2 Lua scripts (`scripts/lua/`), `k6` SLA benchmarks, and local dev scripts | [scripts/README.md](scripts/README.md) |
| `tests/e2e/` | L4 local & pre-production end-to-end test suites | [docs/reference/testing-and-verification.md](docs/reference/testing-and-verification.md) |
| `docs/` | Standardized documentation (Diátaxis + arc42/C4 + ADRs + SDD specs) | [docs/README.md](docs/README.md) |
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
