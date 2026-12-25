# Documentation Hub (`docs/`)

Welcome to the documentation for **Rumah Kopi Banjarsengon (`rkb-chatbot`)**. This repository organises documentation using **Diátaxis** (Tutorials, How-To Guides, Reference, Explanation) and **arc42 / C4 Model** for software architecture, alongside Spec-Driven Development (`docs/specs/`) and Architecture Decision Records (`docs/adr/`).

---

## 1. For Stakeholders & Report Team

If you are reviewing system scope, architectural decisions, business alignment, or verification evidence:

| Document | Purpose |
| :--- | :--- |
| [**Executive Summary**](executive-summary.md) | Concise overview of the problem statement, 4 bounded contexts, SLA targets, security posture, and verified component inventory. |
| [**Business Context (`rkb-roastery.md`)**](business-context/rkb-roastery.md) | Single source of truth for Rumah Kopi Banjarsengon (*Java Rengganis*) terroir, varietals, and barista brand rules. |
| [**Product Requirements (`PRD.md`)**](PRD.md) | Accepted product specification (`RFC-RKB-BOT-2026-V1`), personas, user stories (`US-01`..`US-07`), and non-goals. |
| [**Architecture Overview (`arc42`)**](architecture/README.md) | Quality goals, constraints, context & scope, solution strategy, cross-cutting concepts, and technical risks. |
| [**C4 Context & Container Views**](architecture/c4-context-container.md) | System context (L1) and container topology (L2) across `bot/`, `n8n`, `hermes-agent`, `Redis 7.2`, and Cloudflare Workers. |
| [**C4 Component Views**](architecture/c4-components.md) | Internal components of `bot/`, `hermes/`, `workers/`, and `workflows/`. |
| [**Runtime Data Flows**](architecture/data-flows.md) | End-to-end sequence diagrams (Fast-Acknowledge ingress, QRIS checkout, `WF-04` Fast-ACK settlement, expiry rollback). |
| [**Deployment Topology**](architecture/deployment-topology.md) | Local Dev, Pre-Production & Production (6 services on `rkb_internal`, including `bot/` and `n8n-runners`), and Cloudflare Edge deployment views. |
| [**Architecture Decision Records**](adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) | Immutable log of key decisions: [`ADR-0001`](adr/0001-supervised-two-tier-state-and-pola-a-ingress.md) (Fast-Acknowledge Gateway & Two-Tier State), [`ADR-0002`](adr/0002-macrodroid-realtime-settlement.md) (MacroDroid), [`ADR-0003`](adr/0003-nousresearch-hermes-agent-cognitive-coprocessor.md) (Hermes Lockdown). |
| [**Verification Report**](qa/verification-report.md) | Summary of L0–L4 automated verification, `k6` SLA budgets, live Pre-Prod QA (`preprod-live-qa-r4`), and `eval-hermes v1.2.0`. |
| [**Live E2E Field Review**](qa/field-review-e2e-live.md) | Detailed per-flow sign-off checklist (`UF1-01`..`UF7-03`) from live staging execution. |

---

## 2. For Technical Collaborators

If you are setting up a local environment, integrating with APIs, operating Pre-Production, or contributing code:

### Tutorials & How-To Guides (`docs/guide/`)
- [**Getting Started**](guide/getting-started.md) — Zero-to-running local dev tutorial (`mise`, `docker-compose.dev.yml`, `tg-mock`, `pytest`, `bun test`).
- [**Environment & Deployment Setup**](guide/environment-and-deployment-setup.md) — External accounts, `.env.*` templates, `9router`, Telegram BotFather, Google Sheets, Cloudflare Workers, and Tunnel setup.
- [**Production Deployment**](guide/production-deployment.md) — Production host setup, `.env.prod`, `docker-compose.prod.yml`, `scripts/prod.sh`, and cutover verification.
- [**MacroDroid Settlement Setup**](guide/macrodroid-settlement.md) — Step-by-step Android POS notification forwarding to `WF-04`.
- [**Troubleshooting Guide**](guide/troubleshooting.md) — Symptom → Cause → Fix matrix for webhooks, Redis locks, QRIS CRC-16, and Hermes Terroir Defence.
- [**Runbook: Incident & Recovery**](guide/runbooks/incident-and-recovery.md) — Service restarts, Redis AOF/RDB inspection, stuck order rollback (`WF-06`), and `cloudflared` recovery.
- [**Runbook: Production Operations**](guide/runbooks/production-operations.md) — Production healthchecks, `scripts/prod-smoke.sh`, `scripts/prod-backup.sh`, and incident rollback.
- [**Runbook: EOD Reconciliation**](guide/runbooks/eod-reconciliation.md) — End-of-day MacroDroid vs `rkb-email-ingest-worker` reconciliation and manual settlement fallback.
- [**Runbook: n8n v3 External Runners Upgrade**](runbooks/n8n-upgrade-v3.md) — Two-hop upgrade to `n8nio/n8n:3.6.8` with external `n8n-runners` sidecar (`TECH-017`–`TECH-018`).
- [**Runbook: Hermes EDD Evaluation Gate**](runbooks/hermes-edd-eval-gate.md) — Local-only DeepEval calibration, RAG/trajectory evals, and Promptfoo red-teaming (`EVAL_LIVE=1`; spec: [`eval-hermes`](specs/eval-hermes/spec.md)).

### Technical Reference (`docs/reference/`)
- [**Configuration & Environment Matrix**](reference/configuration-env.md) — Complete environment variables, secrets, and `wrangler.jsonc` bindings across Dev, Pre-Prod, and Prod.
- [**API & Event Contracts**](reference/api-and-events.md) — Authoritative HTTP/webhook contracts for `bot:3000`, `WF-01`..`WF-08`, `hermes:8642`, and Cloudflare Workers.
- [**Redis Keyspace & Lua Scripts**](reference/redis-keyspace-and-lua.md) — Redis 7.2 key schemas, TTLs, and all 5 atomic Lua scripts under `scripts/lua/`.
- [**Testing & Verification Matrix**](reference/testing-and-verification.md) — L0–L4 TDD gates, `tdd/cli.ts verify`, `mise run` tasks, `k6`, `scripts/qa-live/`, and `tests/e2e/`.
- [**Ubiquitous Language Glossary**](../GLOSSARY.md) — Canonical domain terms, SKUs, and state machine definitions (arc42 Section 12).

### Living Feature Specifications (`docs/specs/`)
Per-feature living specs and `TECH-XXX` technical dossiers live under [`docs/specs/`](specs/):

- **Gateway, Consultation & QA:** [`bot-telegram`](specs/bot-telegram/spec.md), [`hermes-nousresearch`](specs/hermes-nousresearch/spec.md), [`eval-hermes`](specs/eval-hermes/spec.md), [`brewing-consultation`](specs/brewing-consultation/spec.md), [`catalog-discovery`](specs/catalog-discovery/spec.md), [`terroir-defense`](specs/terroir-defense/spec.md), [`automated-qa-bot`](specs/automated-qa-bot/spec.md)
- **Checkout, Settlement & Fulfilment:** [`inventory-reservation`](specs/inventory-reservation/spec.md), [`unique-code-allocation`](specs/unique-code-allocation/spec.md), [`dynamic-qris`](specs/dynamic-qris/spec.md), [`settlement-matching`](specs/settlement-matching/spec.md), [`pdf-compilation`](specs/pdf-compilation/spec.md), [`multi-channel-delivery`](specs/multi-channel-delivery/spec.md), [`expiry-rollback`](specs/expiry-rollback/spec.md)
- **Runtime & SLA:** [`preprod-runtime`](specs/preprod-runtime/spec.md), [`prod-runtime`](specs/prod-runtime/spec.md)

---

## 3. Internal & Historical Archives (Non-Canonical)

The following directories are preserved for SDD tooling, auditability, or historical context and should **not** be treated as current operational manuals:

- `docs/agents/` — Autonomous coding-agent SDD governance guides ([`spec-driven-development.md`](agents/spec-driven-development.md), [`domain.md`](agents/domain.md), [`issue-tracker.md`](agents/issue-tracker.md), [`triage-labels.md`](agents/triage-labels.md)).
- `docs/architecture/*-proposal.md` — Historical Phase 0/1 design proposals ([`domain-design-proposal.md`](architecture/domain-design-proposal.md), [`deployment-phases-proposal.md`](architecture/deployment-phases-proposal.md), [`local-dev-tools-proposal.md`](architecture/local-dev-tools-proposal.md)).
- `docs/qa/archive/` — Previous QA round reports (`r2`, `TKT-003`).
- `docs/superpowers/plans/` — Historical sprint implementation plans and verification scripts.
- `docs/archive/` — Gitignored graduated SDD ticket archives.
- `docs/roadmaps/` — Living roadmap manifests managed by `.agents/scripts/roadmap/cli.ts`.
