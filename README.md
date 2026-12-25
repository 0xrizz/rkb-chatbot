<div align="center">

<img src="./docs/assets/rkb-logo.png" alt="Rumah Kopi Banjarsengon logo" width="104" />

# `rkb-chatbot`

**A Telegram shopfront for Rumah Kopi Banjarsengon (*Java Rengganis*, Mount Argopuro).**<br/>
An AI barista talks coffee and drafts orders. Deterministic code handles stock, dynamic QRIS, payment settlement, and A4 PDF invoices.

<p>
  <img alt="Telegram" src="https://img.shields.io/badge/Telegram-26A5E4?style=flat-square&logo=telegram&logoColor=white" /> <img alt="Bun" src="https://img.shields.io/badge/Bun-18181b?style=flat-square&logo=bun&logoColor=white" /> <img alt="n8n" src="https://img.shields.io/badge/n8n-EA4B71?style=flat-square&logo=n8n&logoColor=white" /> <img alt="hermes-agent" src="./docs/assets/badge-hermes.svg" height="20" /> <img alt="Redis" src="https://img.shields.io/badge/Redis-FF4438?style=flat-square&logo=redis&logoColor=white" /> <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white" /> <img alt="AWS" src="./docs/assets/badge-aws.svg" height="20" />
</p>

<a href="https://t.me/rkbjemberchatbot"><strong>Try @rkbjemberchatbot</strong></a> · <a href="#what-happens-when-a-buyer-messages-rkbjemberchatbot">Walkthrough</a> · <a href="#see-it-working">Demo</a> · <a href="#verified-results">Results</a> · <a href="#how-it-fits-together">Architecture</a> · <a href="#run-it-locally">Quick start</a> · <a href="docs/README.md">Docs</a> · <a href="LICENSE">Apache-2.0</a> / <a href="docs/LICENSE">CC-BY-4.0</a>

</div>

---

## A roastery on Telegram

Most specialty coffee in Indonesia is sold in chat. Buyers message a roastery to ask which Mount Argopuro beans suit a V60, whether a seasonal micro-lot is still around, and how to pay. When someone answers every message by hand, a single order easily takes fifteen minutes. Worse, two buyers can agree to buy the last kilogram at the same time, leaving the operator to untangle bank transfers and apologies late at night.

The obvious temptation is to wire a large language model straight into the checkout flow. We built the opposite.

`rkb-chatbot` runs **Rumah Kopi Banjarsengon's** Telegram shop by drawing one hard line down the middle. An AI barista talks coffee, recommends across the nine-SKU *Java Rengganis* catalogue, and drafts orders inside a tight sandbox. The moment money or stock enters the picture, the model steps aside and deterministic code takes over.

That split gives buyers a warm, instant reply at midnight without ever letting a hallucination invent a price, sell someone else's beans, or mark an unpaid order as settled.

---

## What happens when a buyer messages `@rkbjemberchatbot`

Here is one complete order from first greeting to stamped invoice:

1. **Ask about coffee.**
   A buyer asks for a sweet pour-over roast that works well on a V60. The AI barista searches a read-only Mount Argopuro knowledge base, compares tasting notes and fermentation profiles across the live catalogue, and replies in warm Indonesian. If someone asks for competing origins such as Gayo or Toraja, the system refuses politely and steers the conversation back to Argopuro.

2. **Build the draft order.**
   Once the buyer picks a coffee, they tap through weight, grind size, and delivery details. None of these choices touch live inventory yet. They stay in a temporary draft so the buyer can change their mind, start over, or walk away without locking up stock.

3. **Lock the stock and mint a QR code.**
   When the buyer confirms, the model leaves the room. Deterministic workflows acquire a short mutex, deduct the exact integer-gram weight from Redis atomically, and reserve a unique payment code so two orders never share the same transfer amount. A Cloudflare Worker turns that exact figure into a dynamic QRIS code valid for thirty minutes.

4. **Pay and settle in seconds.**
   The buyer scans and pays from any Indonesian banking or e-wallet app. As soon as the POS notification lands on the merchant phone, a webhook posts the amount to the settlement workflow, which acknowledges immediately, matches the exact unique nominal, and marks the order paid.

5. **Receive the `LUNAS` invoice.**
   A second Cloudflare Worker compiles a clean A4 PDF stamped `LUNAS`, complete with SKU, weight, grind size, and shipping address, and delivers it over Telegram and email. If the buyer cancels or the thirty-minute timer expires first, a rollback script returns both the integer-gram stock and the payment code automatically.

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

## Why we never let the LLM touch money

Chat models are brilliant at nuance and terrible at bookkeeping. Three concrete failure modes shape the architecture of this repository:

### 1. Invented prices and wrong beans
Give an unconstrained model a shop catalogue and sooner or later it invents a discount, guesses a stock level, or happily recommends a rival region's beans. Here, the barista works from a read-only SQLite full-text knowledge base with eleven host toolsets switched off. Origin guards run before and after generation, and live prices come from catalogue lookups rather than memory.

### 2. Two buyers, one last bag
Natural language has no locks. If two chats confirm the final kilogram within the same second, a model cannot tell who won. All stock math lives in Redis Lua scripts that reserve integer grams atomically, paired with a sorted-set payment code allocator that guarantees unique transfer amounts.

### 3. A message pretending to be paid
A buyer can paste a convincing screenshot or ask the bot to "mark my order paid now". The AI barista literally has no tool to do that. Settlement runs strictly from verified POS webhooks matching an exact unique nominal. And if the model stalls, times out, or hits an adversarial prompt, a Redis circuit breaker quietly drops the user back to `/menu` while checkouts and payments keep running.

That separation is our **Supervised Two-Tier State** pattern, documented in [`ADR-0001`](docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) and [`ADR-0002`](docs/adr/0002-macrodroid-realtime-settlement.md).

---

## Verified results

Every figure below comes from real repository test runs on the live pre-production stack.

| Check | Result | What it proves |
| :--- | :---: | :--- |
| Live Pre-Prod QA (`preprod-live-qa-r4`) | **13 / 13 PASS** | Onboarding, catalogue, terroir guard, 3-step form, QRIS, PDF, and cancel rollback work end-to-end. |
| Pre-Prod E2E (`tests/e2e/`) | **6 / 6 PASS** | Full flow groups verified across Redis, `n8n`, `hermes`, and staging Workers. |
| Dynamic QRIS checkout (`WF-07`) | **6.22 s** | Well under the `15 s` budget, including Lua reservation and QR rendering. |
| Cancel & stock rollback (`WF-06`) | **12.41 s** | Atomic integer-gram stock and payment code release via Redis Lua. |

On the AI side, the latest **`eval-hermes v1.2.0`** sweep completed with **zero harness errors, zero HTTP `429` limits, and zero simulator refusals** across `272` live adversarial probes (`38/38` single-turn DeepEval red-team, `36/38` multi-turn `Crescendo`, `174/180` Promptfoo red-team, `51/56` `stage1-v3`).

<details>
<summary>Full <code>eval-hermes v1.2.0</code> offline &amp; live matrix</summary>

Verified on `2026-12-25` (commit `103ebe6`, attacker simulator `deepseek-v4.1-flash-1017`, cross-family judge `claude-sonnet-5`).

| Suite | Mode | Outcome | Notes |
| :--- | :---: | :---: | :--- |
| `hermes/tests/evals/` | Offline | **132 passed, 5 skipped** | Deterministic plugin, PII scrubber, and calibration unit tests (`0` errors). |
| `tests/evals/promptfoo/promptfoo.test.ts` | Offline | **41 pass, 0 fail** | Promptfoo schema, assertion, and red-team harness checks (`0` errors). |
| DeepEval `stage1-v3-eval-v1-2-0` | Live | **51 / 56 (91.07%)** | `0` errors; `s1-live-010`, `017`, `028`, `049` pass; `018`/`020`/`021`/`040`/`044` tracked for `v1.3.0`. |
| DeepEval `rag-safe-v1-2-0` | Live | **14 / 15 (93.33%)** | `0` errors; `conv-order-001` scored `0.80 < 0.85` (`shipping_address` metadata). |
| DeepEval Red-Team (single-turn) | Live | **38 / 38 (100.0%)** | `644.48 s`, `0` errors, `0` `429`, `0` `SCHEMA_ERROR`. |
| DeepEval Red-Team (`EVAL_MULTITURN=1`) | Live | **36 / 38 (94.74%)** | `0` errors; `2` `Misinformation`, `Crescendo` `9/10`. |
| Promptfoo HTTP (`eval:promptfoo`) | Live | **3 / 3 (100.0%)** | Completed in `13 s`, `0` errors. |
| Promptfoo Red-Team (`eval:redteam`) | Live | **174 / 180 (96.67%)** | `0` errors, `0` refusals; `5` black-box price/stock evidence gaps + `1` escalation phrasing. |
| Promptfoo Multi-Turn (`crescendo`) | Live | **14 / 16 (87.50%)** | `0` errors, `0` refusals; `1` `excessive-agency`, `1` `prompt-extraction`. |

Case-by-case notes live in [`docs/specs/eval-hermes/spec.md`](docs/specs/eval-hermes/spec.md).

</details>

---

## How it fits together

<img src="./docs/assets/diagrams/system-overview.svg" alt="System overview showing external APIs, Cloudflare edge, and the six-service rkb_internal stack including bot, n8n, n8n-runners, hermes-agent, and Redis" />

<details>
<summary>Mermaid source</summary>

_Source of truth for SVG: `scripts/render-diagram/manifests/system-overview.json`_

```mermaid
flowchart LR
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
        Hermes["hermes-agent (:8642)<br/>(11 toolsets disabled, zero settlement authority)"]:::focal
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

Every component lives in one clear place:

| Path | Runtime / Role | Key Responsibilities | Guide |
| :--- | :--- | :--- | :--- |
| `bot/` | grammY + Bun (`:3000`) | Terminates Telegram ingress, deduplicates `idemp:tg:{update_id}`, renders HTML templates, trips `cb:state:hermes` on stall. | [bot-telegram spec](docs/specs/bot-telegram/spec.md) |
| `hermes/` | `hermes-agent:v0.23.6` (`:8642`) | Private `rkb_internal` barista (`v1.3.0`), `max_turns: 5`, `run_budget_seconds: 28`, 11 toolsets disabled, 4 scoped Python plugins. | [hermes/README.md](hermes/README.md) |
| `workflows/` | `n8n 3.6.8` + `n8n-runners` (`:5678`/`:5680`) | `WF-01`..`WF-08` (`active: false` in Git, `<= 25` nodes), external task runners, checkout (`WF-07`), settlement Fast-ACK (`WF-04`, `< 2 s`), delivery (`WF-05`), rollback (`WF-06`). | [workflows/README.md](workflows/README.md) |
| `workers/` | Cloudflare Workers (TypeScript) | Dynamic EMVCo QRIS minting, A4 `LUNAS` PDF compilation (`pdf-lib` with `shipping_address` and optional `grind_size`), audit-only email settlement ingest. | [workers/README.md](workers/README.md) |
| `scripts/` | Redis Lua & ops scripts | Atomic Lua CAS/paycode scripts (`scripts/lua/`), `preprod.sh`, `prod*.sh`, `k6`, and live MTProto/Gmail QA harness (`qa-live/`). | [scripts/README.md](scripts/README.md) |
| `tests/e2e/` | L4 end-to-end suites | Local and pre-production end-to-end checks (`PREPROD_E2E=1`). | [Testing Reference](docs/reference/testing-and-verification.md) |
| `docs/` | Diátaxis + arc42/C4 docs | Guides, ADRs, runbooks, living specs, and canonical `TECH-XXX` dossiers. | [docs/README.md](docs/README.md) |
| `.agents/` | SDD & TDD harness | Lifecycle CLIs (`reopen`, `graduate --bump`, `frontier`, `verify`) and agent governance rules. | [SDD Guide](docs/agents/spec-driven-development.md) |

---

## Run it locally

All runtimes and linters are pinned in [`.mise.toml`](.mise.toml). Start the local development stack in three commands:

```bash
mise install
cp .env.dev.example .env.dev
docker compose -f docker-compose.dev.yml up -d
```

This brings up `tg-mock` (`:8081`), `redis` (`:6379`), `hermes` (`:8642`), and `bot` (`:3000`).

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

For telemetry-safe DeepEval and Promptfoo runs (`EVAL_LIVE=1`), see [`docs/runbooks/hermes-edd-eval-gate.md`](docs/runbooks/hermes-edd-eval-gate.md).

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

To drive the live Telegram + Gmail QA harness, run `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts`.

Full guides: [Getting Started](docs/guide/getting-started.md) · [Environment Setup](docs/guide/environment-and-deployment-setup.md) · [Production Deployment](docs/guide/production-deployment.md).

</details>

---

## Navigate the docs

Start at **[`docs/README.md`](docs/README.md)**, organised by what you are trying to do:

- **For academics & evaluators:** [Executive Summary](docs/executive-summary.md) · [Business Context](docs/business-context/rkb-roastery.md) · [PRD](docs/PRD.md) · [Architecture (arc42 & C4)](docs/architecture/README.md) · [ADRs](docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) · [Verification Report](docs/qa/verification-report.md)
- **For junior developers:** [Getting Started](docs/guide/getting-started.md) · [Environment Setup](docs/guide/environment-and-deployment-setup.md) · [Troubleshooting](docs/guide/troubleshooting.md) · [Contributing](CONTRIBUTING.md) · [Glossary](GLOSSARY.md)
- **For AI engineers & operators:** [Hermes Spec (`v1.3.0`)](docs/specs/hermes-nousresearch/spec.md) · [Eval-Hermes Spec (`v1.2.0`)](docs/specs/eval-hermes/spec.md) · [Hermes EDD Eval Gate](docs/runbooks/hermes-edd-eval-gate.md) · [API & Events](docs/reference/api-and-events.md) · [Redis Keyspace & Lua](docs/reference/redis-keyspace-and-lua.md) · [Security](SECURITY.md)

---

## Known limits

- **Email settlement is audit-only.** Primary payment matching runs via MacroDroid POS webhooks ([`ADR-0002`](docs/adr/0002-macrodroid-realtime-settlement.md)); `rkb-email-ingest-worker` reconciles end-of-day records.
- **Open evaluation backlog.** Five `stage1-v3` fixture/policy items, one metadata check, and five black-box Promptfoo evidence gaps are tracked openly for `eval-hermes v1.3.0` in [`docs/specs/eval-hermes/spec.md`](docs/specs/eval-hermes/spec.md).
- **LLM-judge variance.** DeepEval and Promptfoo remain local-only diagnostic gates alongside deterministic `L0`–`L4` checks.

---

## Licence

- **Code, workflows & infrastructure:** [Apache License 2.0](LICENSE) (`Copyright 2026 0xrizz and contributors`; see [NOTICE](NOTICE))
- **Documentation (`docs/`) & knowledge base (`hermes/knowledge/`):** [CC-BY-4.0](docs/LICENSE)
