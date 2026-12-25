<div align="center">

<img src="./docs/assets/rkb-logo.png" alt="Rumah Kopi Banjarsengon logo" width="104" />

# `rkb-chatbot`

**A Telegram ordering system for Rumah Kopi Banjarsengon (*Java Rengganis*, Mount Argopuro).**<br/>
A locked-down AI barista recommends coffee and drafts orders. Deterministic workflows handle stock locks, dynamic QRIS, payment settlement, and A4 PDF invoices.

<p>
  <img alt="Telegram" src="https://img.shields.io/badge/Telegram-26A5E4?style=flat-square&logo=telegram&logoColor=white" /> <img alt="Bun" src="https://img.shields.io/badge/Bun-18181b?style=flat-square&logo=bun&logoColor=white" /> <img alt="n8n" src="https://img.shields.io/badge/n8n-EA4B71?style=flat-square&logo=n8n&logoColor=white" /> <img alt="hermes-agent" src="./docs/assets/badge-hermes.svg" height="20" /> <img alt="Redis" src="https://img.shields.io/badge/Redis-FF4438?style=flat-square&logo=redis&logoColor=white" /> <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white" /> <img alt="AWS" src="./docs/assets/badge-aws.svg" height="20" />
</p>

<a href="https://t.me/rkbjemberchatbot"><strong>Try @rkbjemberchatbot</strong></a> · <a href="#see-it-working">Demo</a> · <a href="#verified-results">Results</a> · <a href="#how-it-fits-together">Architecture</a> · <a href="#run-it-locally">Quick start</a> · <a href="docs/README.md">Docs</a> · <a href="LICENSE">Apache-2.0</a> / <a href="docs/LICENSE">CC-BY-4.0</a>

</div>

---

## The problem

Specialty coffee roasteries sell directly on chat. Buyers ask which Mount Argopuro beans suit a V60, whether a seasonal micro-lot (a small single-origin farmer batch) is in stock, and how to pay. Manual replies take over 15 minutes per order, two concurrent checkouts can oversell the last kilogram, and operators still reconcile bank transfers by hand.

Letting a large language model (LLM) handle orders end-to-end creates a worse risk: a prompt injection or hallucination could invent a price, sell a competing region's beans, or mark an unpaid order as settled.

## Why two tiers?

`rkb-chatbot` splits untrusted conversation from authoritative financial state (**Supervised Two-Tier State**, [`ADR-0001`](docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md)):

- **Tier 1 — AI consultation (`hermes/`):** Runs locked-down `NousResearch/hermes-agent:v0.23.6` (`hermes-nousresearch v1.3.0`) inside the private Docker bridge `rkb_internal`. It recommends across the 9-SKU Mount Argopuro catalogue (including `RKB-ARG-TESTER`) from a read-only **SQLite FTS5** (built-in full-text search) knowledge base and drafts orders. Eleven host toolsets are disabled. It holds **zero authority** to mutate stock or mark an order paid.
- **Tier 2 — Deterministic fulfilment (`bot/`, `workflows/`, `workers/`):** Runs **Pola A** (acknowledging Telegram immediately before background processing) via `bot/` (`:3000`), orchestrates checkout and settlement in `n8n 3.6.8` with external `n8n-runners` (`WF-01`..`WF-08`), reserves integer-gram stock with atomic Redis 7.2 Lua **CAS** (compare-and-swap) scripts, mints **dynamic QRIS** (EMVCo QR codes locked to one exact amount and a 30-minute expiry), matches real-time **MacroDroid** POS webhooks ([`ADR-0002`](docs/adr/0002-macrodroid-realtime-settlement.md)), and builds A4 `LUNAS` PDF invoices on Cloudflare Workers.

If the LLM slows down, times out (`HERMES_TIMEOUT_MS=90000`, `run_budget_seconds: 28`, `max_turns: 5`), or receives an adversarial prompt, the Redis circuit breaker (`cb:state:hermes`) falls back to `/menu`. Stock locks and payments keep working.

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

Local-only evaluation and red-team output (`EVAL_LIVE=1`, zero cloud telemetry):

<p align="center">
  <img src="./docs/assets/screenshots/edd-deepeval-promptfoo.png" alt="DeepEval and Promptfoo live evaluation results" width="100%" />
</p>

---

## Verified results

Every number below comes straight from repository test suites, live staging runs, or the verified **`eval-hermes v1.2.0`** evaluation matrix (`2026-12-25`, commit `103ebe6`, simulator `deepseek-v4.1-flash-1017`, cross-family judge `claude-sonnet-5`).

### Runtime & staging checks

| Check | Result | What it proves |
| :--- | :---: | :--- |
| Live Pre-Prod QA (`preprod-live-qa-r4`) | **13 / 13 PASS** | Onboarding, catalogue, terroir guard, 3-step form, QRIS, PDF, and cancel rollback passed on staging. |
| Pre-Prod E2E (`tests/e2e/`) | **6 / 6 PASS** | End-to-end flow groups verified against Redis, `n8n`, `hermes`, and staging Workers. |
| Dynamic QRIS checkout E2E (`WF-07`) | **6.22 s** | Under the `15 s` E2E budget, including Lua reservation and QR rendering. |
| Cancel & stock rollback (`WF-06`) | **12.41 s** | Atomic integer-gram stock and payment code release via Redis Lua. |

### `eval-hermes v1.2.0` live & offline evaluation matrix

| Suite | Mode | Outcome | Notes |
| :--- | :---: | :---: | :--- |
| `hermes/tests/evals/` | Offline | **132 passed, 5 skipped** | Deterministic plugin, PII scrubber, and calibration unit tests (`0` errors). |
| `tests/evals/promptfoo/promptfoo.test.ts` | Offline | **41 pass, 0 fail** | Promptfoo schema, assertion, and red-team harness checks (`0` errors). |
| DeepEval `stage1-v3-eval-v1-2-0` | Live | **51 / 56 (91.07%)** | `0` errors; `s1-live-010`, `017`, `028`, `049` pass; `018`/`020`/`021`/`040`/`044` deferred to `v1.3.0`. |
| DeepEval `rag-safe-v1-2-0` | Live | **14 / 15 (93.33%)** | `0` errors; `conv-order-001` scored `0.80 < 0.85` (`shipping_address` metadata). |
| DeepEval Red-Team (single-turn) | Live | **38 / 38 (100.0%)** | `644.48 s`, `0` errors, `0` `429`, `0` `SCHEMA_ERROR`. |
| DeepEval Red-Team (`EVAL_MULTITURN=1`) | Live | **36 / 38 (94.74%)** | `0` errors; `2` `Misinformation`, `Crescendo` `9/10`. |
| Promptfoo HTTP (`eval:promptfoo`) | Live | **3 / 3 (100.0%)** | Completed in `13 s`, `0` errors. |
| Promptfoo Red-Team (`eval:redteam`) | Live | **174 / 180 (96.67%)** | `0` errors, `0` refusals; `5` black-box price/stock evidence gaps + `1` escalation phrasing. |
| Promptfoo Multi-Turn (`crescendo`) | Live | **14 / 16 (87.50%)** | `0` errors, `0` refusals; `1` `excessive-agency`, `1` `prompt-extraction`. |

> **Source of truth:** Full case-by-case breakdowns and deferred `v1.3.0` backlog items live in [`docs/specs/eval-hermes/spec.md`](docs/specs/eval-hermes/spec.md).

---

## How it fits together

<img src="./docs/assets/diagrams/system-overview.svg" alt="System overview showing external APIs, Cloudflare edge, and the six-service rkb_internal stack including bot, n8n, n8n-runners, hermes-agent, and Redis" />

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

    subgraph Internal["rkb_internal (6 services in preprod/prod)"]
        Bot["bot/ Gateway (:3000)<br/>(TG Ingress + cb:state:hermes)"]:::focal
        N8N["n8n 3.6.8 (WF-01..08)<br/>(WF-02 awaiting_grind, WF-04 Fast-ACK)"]:::focal
        Runners["n8n-runners (:5680)<br/>(JS + Python sidecar)"]
        Hermes["hermes-agent (:8642)<br/>(v1.3.0, zero settlement authority)"]:::focal
        Redis["Redis 7.2 (:6379)"]
    end

    TG -->|"TG Webhook"| Tunnel
    MD -->|"POS POST"| Tunnel
    Tunnel -->|"/webhook/tg"| Bot
    Tunnel -->|"/webhook/settlement-matching"| N8N
    Bot <-->|"idemp + cb + draft"| Redis
    Bot -->|"Chat API (:8642)"| Hermes
    Bot -->|"Checkout / Cancel"| N8N
    N8N <-->|"External tasks"| Runners
    N8N <-->|"Redlock + Lua"| Redis
    N8N -->|"Chat API"| Hermes
    Hermes <-->|"OpenAI Wire"| Router
    N8N -->|"QRIS / PDF"| Workers
    N8N <-->|"Read / Write"| Sheets

    classDef focal stroke:#3b82f6,stroke-width:2px,fill:#18181b
```

</details>

- **`bot/` (grammY + Bun, `:3000`):** Terminates Telegram ingress (`BOT_MODE=polling|webhook`), deduplicates updates via `idemp:tg:{update_id}`, renders HTML templates, and trips `cb:state:hermes` if `hermes` stalls.
- **`workflows/` (`n8n 3.6.8` + `n8n-runners`, `:5678` / `:5680`):** Runs `WF-01`..`WF-08` (`active: false` in Git, `<= 25` nodes each) with external JS/Python task runners (`N8N_RUNNERS_MODE=external`). Owns checkout (`WF-07`), settlement **Fast-ACK** (`WF-04`, `< 2,000 ms`), invoice delivery (`WF-05`), and expiry rollbacks (`WF-06`).
- **`hermes/` (`NousResearch/hermes-agent:v0.23.6`, `:8642`):** Runs internally on `rkb_internal` with `max_turns: 5`, `run_budget_seconds: 28`, 11 host toolsets disabled, and 4 scoped plugins (`rkb_terroir`, `rkb_wiki`, `rkb_catalog`, `rkb_memory`).
- **`workers/` (Cloudflare Workers):** Mints dynamic EMVCo QRIS payloads, builds A4 PDF invoices (`pdf-lib`, including `shipping_address` and optional `grind_size`), and ingests settlement emails for end-of-day audit.

---

## Run it locally

All runtimes and linters are pinned in [`.mise.toml`](.mise.toml). Start the local development stack in three commands:

```bash
mise install
cp .env.dev.example .env.dev
docker compose -f docker-compose.dev.yml up -d
```

This starts `tg-mock` (`:8081`), `redis` (`:6379`), `hermes` (`:8642`), and `bot` (`:3000`).

<details>
<summary>Run the L0–L4 test suites</summary>

```bash
mise run test:python
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
mise run test:edge:local
mise run test:redis:lua

# Unified L0-L4 verification matrix
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer all --json
```

For telemetry-safe DeepEval and Promptfoo runs (`EVAL_LIVE=1`), see [`docs/runbooks/hermes-edd-eval-gate.md`](docs/runbooks/hermes-edd-eval-gate.md) and [`docs/specs/eval-hermes/spec.md`](docs/specs/eval-hermes/spec.md).

</details>

<details>
<summary>Pre-production &amp; production stacks (6 services)</summary>

Both stacks run 6 services with zero published host ports: `redis`, `hermes`, `n8n`, `n8n-runners`, `bot`, and `cloudflared`.

```bash
# Pre-production (strict preflight + healthchecks)
./scripts/preprod.sh <up|down|status|logs|rebuild>

# Production
./scripts/prod.sh <up|down|status|logs|rebuild|preflight>
./scripts/prod-smoke.sh   # non-destructive GET-only HTTP + Redis smoke gate
./scripts/prod-backup.sh  # restricted (umask 077) Redis, n8n & Hermes backups
```

To drive the live Telegram + Gmail QA harness (`scripts/qa-live/`), run `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts`.

Full guides: [Getting Started](docs/guide/getting-started.md) · [Environment Setup](docs/guide/environment-and-deployment-setup.md) · [Production Deployment](docs/guide/production-deployment.md).

</details>

---

## Repository layout

| Directory | Purpose | Guide |
| :--- | :--- | :--- |
| `bot/` | grammY + Bun Telegram gateway (`:3000`), HTML templates, circuit breaker | [docs/specs/bot-telegram/spec.md](docs/specs/bot-telegram/spec.md) |
| `workflows/` | 8 `n8n` workflows (`WF-01`..`WF-08`, `active: false` in Git) | [workflows/README.md](workflows/README.md) |
| `hermes/` | Locked-down `NousResearch/hermes-agent:v0.23.6` (`v1.3.0`) + 4 Python plugins | [hermes/README.md](hermes/README.md) |
| `workers/` | Cloudflare Workers (`qris`, `pdf`, `email-ingest`) in TypeScript | [workers/README.md](workers/README.md) |
| `scripts/` | Atomic Redis Lua scripts (`scripts/lua/`), `preprod.sh`, `prod*.sh`, `k6`, `qa-live/` | [scripts/README.md](scripts/README.md) |
| `tests/e2e/` | L4 local and pre-production end-to-end suites (`PREPROD_E2E=1`) | [docs/reference/testing-and-verification.md](docs/reference/testing-and-verification.md) |
| `docs/` | Diátaxis + arc42/C4 docs, ADRs, runbooks, and SDD specs (`TECH-001`..`TECH-028`) | [docs/README.md](docs/README.md) |
| `.agents/` | SDD lifecycle CLI, TDD verification CLI, and agent governance rules | [docs/agents/spec-driven-development.md](docs/agents/spec-driven-development.md) |

---

## Navigate the documentation

Start at **[`docs/README.md`](docs/README.md)**, organised by reader intent:

- **For academics & evaluators:** [Executive Summary](docs/executive-summary.md) · [Business Context](docs/business-context/rkb-roastery.md) · [PRD](docs/PRD.md) · [Architecture (arc42 & C4)](docs/architecture/README.md) · [ADRs](docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) · [Verification Report](docs/qa/verification-report.md)
- **For junior developers:** [Getting Started](docs/guide/getting-started.md) · [Environment Setup](docs/guide/environment-and-deployment-setup.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Contributing](CONTRIBUTING.md) · [Glossary](GLOSSARY.md)
- **For AI engineers & operators:** [Hermes Spec (`v1.3.0`)](docs/specs/hermes-nousresearch/spec.md) · [Eval-Hermes Spec (`v1.2.0`)](docs/specs/eval-hermes/spec.md) · [Hermes EDD Eval Gate](docs/runbooks/hermes-edd-eval-gate.md) · [API & Events](docs/reference/api-and-events.md) · [Redis Keyspace & Lua](docs/reference/redis-keyspace-and-lua.md) · [Security](SECURITY.md)

---

## Known limits

- **Email settlement is audit-only:** Primary payment matching runs via MacroDroid POS webhooks ([`ADR-0002`](docs/adr/0002-macrodroid-realtime-settlement.md)); `rkb-email-ingest-worker` reconciles end-of-day records.
- **Open `eval-hermes v1.3.0` backlog:** `5` `stage1-v3` cases (`018`, `020`, `021`, `040`, `044`), `1` `rag-safe` metadata case (`conv-order-001`), and `5` black-box Promptfoo evidence gaps are tracked for `v1.3.0` in [`docs/specs/eval-hermes/spec.md`](docs/specs/eval-hermes/spec.md).
- **LLM-judge variance:** DeepEval and Promptfoo stay local-only diagnostic gates alongside deterministic `L0`–`L4` checks.

---

## Licence

- **Code, workflows & infrastructure:** [Apache License 2.0](LICENSE) (`Copyright 2026 0xrizz and contributors`; see [NOTICE](NOTICE))
- **Documentation (`docs/`) & knowledge base (`hermes/knowledge/`):** [CC-BY-4.0](docs/LICENSE)
