# Getting Started (Local Development)

This tutorial walks you through running `rkb-chatbot` locally using `mise`, `docker-compose.dev.yml` (`tg-mock`, `redis`, `hermes`), and the L0–L4 automated test suites.

---

## 1. Prerequisites

- **Linux / macOS** with Docker Engine + Docker Compose v2.
- **[`mise`](https://mise.jdx.dev/)** installed and activated in your shell.

---

## 2. Install the Pinned Toolchain

All language runtimes and CLI tools are pinned in [`.mise.toml`](../../.mise.toml):

```bash
mise install
mise doctor
```

This installs `bun 1.4.4`, `python 3.12.8`, `uv 0.6.2`, `redis 7.2.4`, `cloudflared 2026.11.0`, `biome`, `ruff`, `shellcheck`, `shfmt`, and `k6`.

---

## 3. Configure `.env.dev`

Copy the development template (do not commit `.env.dev`):

```bash
cp .env.dev.example .env.dev
```

If you want to test `hermes` against a local LLM proxy, start `9router` on port `20128` and set `ROUTER_API_KEY` and `ROUTER_MODEL` in `.env.dev`. (Unit tests mock the LLM router and do not require `9router`.)

---

## 4. Start Local Services (`docker-compose.dev.yml`)

Start `tg-mock` (`127.0.0.1:8081`), `redis` (`127.0.0.1:6379`, `--maxmemory-policy noeviction`), and `hermes` (`rkb_internal:8642`):

```bash
docker compose -f docker-compose.dev.yml up -d
```

Verify container health:

```bash
docker compose -f docker-compose.dev.yml ps
redis-cli -p 6379 ping
curl -s http://127.0.0.1:8081/health
```

---

## 5. Run Verification Suites

Run each layer independently:

```bash
# L0: Static code lint & SDD integrity check
mise run lint:code
mise run validate:sdd

# L1: Hermes Python unit & wire tests (6 suites)
mise run test:python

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

- To deploy **Pre-Production** (`docker-compose.preprod.yml` + `n8n` + `cloudflared` + Cloudflare Workers), follow [`environment-and-deployment-setup.md`](environment-and-deployment-setup.md).
- To configure Android POS QRIS settlement forwarding, follow [`macrodroid-settlement.md`](macrodroid-settlement.md).
- For API and Redis Lua details, see [`docs/reference/`](../reference/api-and-events.md).
