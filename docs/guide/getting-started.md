# Getting Started (Local Development)

Run `rkb-chatbot` locally using `mise`, `docker-compose.dev.yml` (`tg-mock`, `redis`, `hermes`, `bot`), and the L0–L4 test suites.

---

## 1. Prerequisites

- **Linux / macOS** with Docker Engine and Docker Compose v2.
- **[`mise`](https://mise.jdx.dev/)** installed and activated in your shell.

---

## 2. Install the Pinned Toolchain

All runtimes and CLI tools are pinned in [`.mise.toml`](../../.mise.toml):

```bash
mise install
mise doctor
```

This installs `bun 1.4.4`, `python 3.15.3`, `uv 0.6.2`, `redis 7.2.4`, `cloudflared 2026.11.0`, `biome`, `ruff`, `shellcheck`, `shfmt`, and `k6`.

---

## 3. Configure `.env.dev`

Copy the development template (never commit `.env.dev`):

```bash
cp .env.dev.example .env.dev
```

To test `hermes` against a local LLM proxy, start `9router` on port `20128` and set `ROUTER_API_KEY` and `ROUTER_MODEL` in `.env.dev`. Unit tests mock the LLM router, so you do not need `9router` for the test suites.

---

## 4. Start Local Services (`docker-compose.dev.yml`)

Start `tg-mock` (`127.0.0.1:8081`), `redis` (`127.0.0.1:6379`, `--maxmemory-policy noeviction`), `hermes` (`rkb-hermes-dev` on `rkb_internal:8642`), and `bot` (`rkb-bot-dev` on `rkb_internal:3000`):

```bash
docker compose -f docker-compose.dev.yml up -d
```

Check container health:

```bash
docker compose -f docker-compose.dev.yml ps
redis-cli -p 6379 ping
curl -s http://127.0.0.1:8081/health
docker exec rkb-bot-dev bun -e "fetch('http://127.0.0.1:3000/health').then((r) => r.json()).then(console.log)"
```

---

## 5. Run Verification Suites

Run each layer independently:

```bash
# L0: Static code lint & SDD integrity check
mise run lint:code
mise run validate:sdd

# L1: Hermes Python unit & wire tests (12 suites + 4 eval suites)
mise run test:python

# L1: Telegram gateway (bot/) unit tests & typecheck
(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)

# L1: Automated live QA harness unit tests & typecheck
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)

# L2: Workflow contract tests
mise run test:contracts

# L3: Atomic Redis Lua tests (ephemeral Redis on port 16379) & Miniflare Workers
mise run test:redis:lua
mise run test:edge:local

# L4: Local end-to-end flow (QRIS -> PDF + Redis Lua)
mise run test:e2e
```

---

## Next Steps

- Deploy **Pre-Production** (`docker-compose.preprod.yml` + `bot` + `n8n` + `cloudflared` + Cloudflare Workers): [`environment-and-deployment-setup.md`](environment-and-deployment-setup.md).
- Configure Android POS QRIS settlement forwarding: [`macrodroid-settlement.md`](macrodroid-settlement.md).
- Inspect API contracts and Redis Lua keys: [`docs/reference/`](../reference/api-and-events.md).
