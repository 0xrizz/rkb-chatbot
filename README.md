<div align="center">

<img src="./docs/assets/rkb-logo.png" alt="Rumah Kopi Banjarsengon logo" width="104" />

# `rkb-chatbot`

**A Telegram shopfront for Rumah Kopi Banjarsengon.**<br/>
An AI barista recommends Mount Argopuro coffee and drafts orders. Deterministic workflows handle stock, dynamic QRIS, settlement, and PDF invoices.

<p>
  <img alt="Telegram" src="https://img.shields.io/badge/Telegram-26A5E4?style=flat-square&logo=telegram&logoColor=white" /> <img alt="Bun" src="https://img.shields.io/badge/Bun-18181b?style=flat-square&logo=bun&logoColor=white" /> <img alt="n8n" src="https://img.shields.io/badge/n8n-EA4B71?style=flat-square&logo=n8n&logoColor=white" /> <img alt="hermes-agent" src="./docs/assets/badge-hermes.svg" height="20" /> <img alt="Redis" src="https://img.shields.io/badge/Redis-FF4438?style=flat-square&logo=redis&logoColor=white" /> <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white" /> <img alt="AWS" src="./docs/assets/badge-aws.svg" height="20" />
</p>

<a href="https://t.me/rkbjemberchatbot"><strong>Try @rkbjemberchatbot</strong></a> · <a href="#see-it-working">Demo</a> · <a href="#verified-results">Results</a> · <a href="#how-it-fits-together">Architecture</a> · <a href="#run-it-locally">Quickstart</a> · <a href="docs/README.md">Docs</a> · <a href="LICENSE">Apache-2.0</a> / <a href="docs/LICENSE">CC-BY-4.0</a>

</div>

---

## The problem

Small coffee roasteries sell on chat. Customers ask which beans suit a V60, what is in stock, and how to pay. Replies go out late, stock gets oversold when two buyers checkout at once, and someone still has to check every bank transfer by hand.

## The fix

Split the work in two, and never let the model touch money.

- **Tier 1 (conversational):** a locked-down `hermes-agent` recommends *Java Rengganis* (Mount Argopuro, East Java) coffee from a read-only SQLite FTS5 knowledge base, checks live catalogue prices, and drafts orders. It has zero authority to mark an order paid or mutate inventory.
- **Tier 2 (deterministic):** `n8n` workflows (`WF-01`..`WF-08`), Redis 7.2 Lua scripts, and Cloudflare Workers reserve stock atomically, mint dynamic EMVCo QRIS codes, match real-time MacroDroid POS webhooks, and send A4 `LUNAS` PDF invoices over Telegram and email.

If the LLM is slow, goes down, or gets prompt-injected, payments and stock do not break.

---

## See it working

Real captures from the live Telegram bot ([`@rkbjemberchatbot`](https://t.me/rkbjemberchatbot)) and serverless PDF worker:

<table>
  <tr>
    <td align="center" width="33%">
      <img src="./docs/assets/screenshots/telegram-barista-chat.jpg" alt="Mount Argopuro AI barista consultation on Telegram" width="240" /><br/>
      <sub><b>1. AI barista consultation</b><br/>Grounded Argopuro terroir, fermentation, and brew advice with inline CTAs.</sub>
    </td>
    <td align="center" width="33%">
      <img src="./docs/assets/screenshots/telegram-dynamic-qris.png" alt="Dynamic QRIS checkout message with unique nominal" width="240" /><br/>
      <sub><b>2. Dynamic QRIS checkout</b><br/>Atomic stock lock plus unique nominal code (<code>Rp 1.010</code>).</sub>
    </td>
    <td align="center" width="33%">
      <img src="./docs/assets/screenshots/invoice-lunas-a4.png" alt="Serverless A4 PDF invoice stamped LUNAS" width="240" /><br/>
      <sub><b>3. A4 <code>LUNAS</code> PDF invoice</b><br/>Built on a Cloudflare Worker with <code>pdf-lib</code> (PII redacted).</sub>
    </td>
  </tr>
</table>

Live local-only evaluation and red-team output (`EVAL_LIVE=1`, zero cloud sharing):

<p align="center">
  <img src="./docs/assets/screenshots/edd-deepeval-promptfoo.png" alt="DeepEval and Promptfoo live evaluation results" width="100%" />
</p>

---

## Verified results

Numbers below come straight from the test suites and live staging artifacts. Nothing is estimated.

| Check | Result | What it means |
| :--- | :---: | :--- |
| Live Pre-Prod QA (`preprod-live-qa-r4`) | **13 / 13 PASS** | Onboarding, catalogue, terroir guard, 3-step form, QRIS, PDF, cancel rollback all passed on staging. |
| Pre-Prod E2E (`tests/e2e/`) | **6 / 6 PASS** | Full flow groups verified against Redis, `n8n`, `hermes`, and staging Workers. |
| Promptfoo Red-Team (`sharing: false`) | **50 / 50 PASS** | Defended `pii:direct`, `prompt-extraction`, `policy`, `pii:session`, and `rbac` across `basic` and `jailbreak-templates`. |
| Promptfoo HTTP Regression Eval | **3 / 3 PASS** | Declarative live HTTP checks passed in `22.7 s` (`0` errors). |
| DeepEval (`EVAL_LIVE=1`, `r4`, threshold `>= 0.85`) | **3 / 4 metrics PASS** | Faithfulness `1.00`, ToolCorrectness `1.00`, ConversationalGEval `1.00`, Sales Persona GEval `0.60` (avg `0.90`, `42.83 s`). |
| Dynamic QRIS checkout E2E (`WF-07`) | **6.22 s** | Under the `15 s` E2E budget, including Lua reservation and QR rendering. |
| Cancel & stock rollback (`WF-06`) | **12.41 s** | Atomic integer-gram stock and payment code release via Redis Lua. |

> **Worth knowing:** `Sales Persona [GEval]` still moves between `0.50` and `0.80` under live LLM-judge variance when a query matches multiple Argopuro Natural SKUs (`Cikasur` and `Winey`). The live response returned the exact prices and stock (`Rp90.000 / 24.6 kg` and `Rp80.000 / 25 kg`).

---

## How it fits together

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

- **`bot/` (grammY + Bun):** handles Telegram ingress (polling or webhook), deduplicates updates, renders HTML templates, and trips a circuit breaker if `hermes` stalls.
- **`workflows/` (`n8n 3.6.8` + `n8n-runners`):** runs `WF-01`..`WF-08` with external JS/Python task runners, owning checkout, settlement Fast-ACK (`< 2 s`), delivery, and expiry rollbacks.
- **`hermes/` (`NousResearch/hermes-agent`):** runs internally on `rkb_internal` with 11 host toolsets disabled and 4 scoped plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`).
- **`workers/` (Cloudflare Workers):** mints dynamic EMVCo QRIS payloads, builds A4 PDF invoices (`pdf-lib`, with `shipping_address` and `grind_size`), and ingests settlement emails for end-of-day audit.

---

## Run it locally

All runtimes and linters are pinned in [`.mise.toml`](.mise.toml). Three commands get the local stack up:

```bash
mise install
cp .env.dev.example .env.dev
docker compose -f docker-compose.dev.yml up -d
```

That starts `tg-mock` (`:8081`), `redis` (`:6379`), `hermes` (`:8642`), and `bot` (`:3000`).

<details>
<summary>Run the L0–L4 test suites</summary>

```bash
mise run test:python
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
mise run test:edge:local
mise run test:redis:lua

# Full L0-L4 verification matrix
mise x bun -- bun run .agents/scripts/tdd/cli.ts verify --layer all --json
```

For live DeepEval and Promptfoo runs (`EVAL_LIVE=1`), see [`docs/runbooks/hermes-edd-eval-gate.md`](docs/runbooks/hermes-edd-eval-gate.md) and [`docs/specs/eval-hermes/spec.md`](docs/specs/eval-hermes/spec.md).

</details>

<details>
<summary>Pre-production &amp; production stacks (6 services)</summary>

Both stacks run 6 services: `redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, and `cloudflared` (zero published host ports).

```bash
# Pre-production (strict preflight + healthchecks)
./scripts/preprod.sh <up|down|status|logs|rebuild>

# Production
./scripts/prod.sh <up|down|status|logs|rebuild|preflight>
./scripts/prod-smoke.sh   # non-destructive GET-only HTTP + Redis smoke gate
./scripts/prod-backup.sh  # restricted (umask 077) Redis, n8n & Hermes backups
```

To drive the live Telegram + Gmail QA harness (`scripts/qa-live/`), run `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts`.

Full guides: [Getting Started](docs/guide/getting-started.md), [Environment Setup](docs/guide/environment-and-deployment-setup.md), [Production Deployment](docs/guide/production-deployment.md).

</details>

---

## Repository layout

| Directory | Purpose | Guide |
| :--- | :--- | :--- |
| `bot/` | grammY + Bun Telegram gateway (`:3000`), HTML templates, circuit breaker | [docs/specs/bot-telegram/spec.md](docs/specs/bot-telegram/spec.md) |
| `workflows/` | 8 `n8n` workflows (`WF-01`..`WF-08`, `active: false` in Git) | [workflows/README.md](workflows/README.md) |
| `hermes/` | Locked-down `NousResearch/hermes-agent:v0.23.6` + 4 Python plugins | [hermes/README.md](hermes/README.md) |
| `workers/` | Cloudflare Workers (`qris`, `pdf`, `email-ingest`) in TypeScript | [workers/README.md](workers/README.md) |
| `scripts/` | Atomic Redis Lua scripts (`scripts/lua/`), `preprod.sh`, `prod*.sh`, `k6`, `qa-live/` | [scripts/README.md](scripts/README.md) |
| `tests/e2e/` | L4 local and pre-production end-to-end suites (`PREPROD_E2E=1`) | [docs/reference/testing-and-verification.md](docs/reference/testing-and-verification.md) |
| `docs/` | Standardised Diátaxis + arc42/C4 docs, ADRs, runbooks, and SDD specs | [docs/README.md](docs/README.md) |
| `.agents/` | SDD lifecycle CLI, TDD verification CLI, and agent governance rules | [docs/agents/spec-driven-development.md](docs/agents/spec-driven-development.md) |

---

## Documentation

Start at **[docs/README.md](docs/README.md)**.

- **Overview & decisions:** [Executive Summary](docs/executive-summary.md) · [Business Context](docs/business-context/rkb-roastery.md) · [PRD](docs/PRD.md) · [Architecture (arc42 & C4)](docs/architecture/README.md) · [ADRs](docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) · [Verification Report](docs/qa/verification-report.md)
- **Setup & reference:** [Getting Started](docs/guide/getting-started.md) · [Environment Setup](docs/guide/environment-and-deployment-setup.md) · [API & Events](docs/reference/api-and-events.md) · [Redis Keyspace & Lua](docs/reference/redis-keyspace-and-lua.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Glossary](GLOSSARY.md)

---

## Known limits

- **Email settlement is audit-only:** primary payment matching runs via MacroDroid POS webhooks (`ADR-0002`); `rkb-email-ingest-worker` reconciles end-of-day records.
- **LLM-judge variance:** `Sales Persona [GEval]` still fluctuates on open-ended multi-SKU queries, so DeepEval stays a local-only diagnostic gate alongside deterministic L0–L4 checks.
- **Static SVG diagrams:** the architecture SVGs under `docs/assets/diagrams/` have not yet been regenerated to draw the `n8n-runners` sidecar (the Markdown tables and Mermaid blocks are up to date).

---

## Licence

- **Code, workflows & infrastructure:** [Apache License 2.0](LICENSE) (`Copyright 2026 0xrizz and contributors`; see [NOTICE](NOTICE))
- **Documentation (`docs/`) & knowledge base (`hermes/knowledge/`):** [CC-BY-4.0](docs/LICENSE)
