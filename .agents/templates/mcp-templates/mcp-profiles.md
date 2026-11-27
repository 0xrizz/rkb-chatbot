# MCP Server Profiles (rkb-chatbot)

Operational reference for Profile A (Local / Dev) and Profile B (VPS Ops) MCP servers, `INV-03` offline dependency pinning, and VPS hardening.

---

## 1. Profile A: Local / Dev (6 Servers)

Profile A runs in local development environments (`.agents/mcp_config.json`) using pre-installed local binaries and OAuth remote endpoints.

| Server | Transport / Binary | Version / Source | Required Env / Args |
| :--- | :--- | :--- | :--- |
| `cloudflare` | Streamable HTTP OAuth (`https://mcp.cloudflare.com/mcp`) | Remote Antigravity-compatible endpoint | OAuth browser flow (no `@cloudflare/mcp-server-cloudflare` or `mcp-remote`) |
| `google-sheets-mcp` | `mcp-google-sheets` (stdio) | Python CLI (`uv tool install`) | `--include-tools get_sheet_data,list_spreadsheets,list_sheets`; `SERVICE_ACCOUNT_PATH` |
| `n8n-mcp` | `.agents/node_modules/.bin/n8n-mcp` | `n8n-mcp@2.104.0` | `MCP_MODE=stdio`, `LOG_LEVEL=error`, `DISABLE_CONSOLE_OUTPUT=true`, `N8N_API_URL`, `N8N_API_KEY` |
| `graphify` | `graphify-mcp` (stdio) | Local Python MCP | Arg: `graphify-out/graph.json` |
| `context7` | `.agents/node_modules/.bin/context7-mcp` | `@upstash/context7-mcp@4.9.0` | `--transport stdio`; `CONTEXT7_API_KEY` |
| `sequential-thinking` | `.agents/node_modules/.bin/mcp-server-sequential-thinking` | `@modelcontextprotocol/server-sequential-thinking@2.2.0` | None |

### Read-Only Google Sheets Guardrail
`google-sheets-mcp` MUST run in read-only mode using `--include-tools get_sheet_data,list_spreadsheets,list_sheets` and a scoped service account credential at `SERVICE_ACCOUNT_PATH` (default `./secrets/service-account.json`).

---

## 2. Profile B: VPS Ops (3 Servers)

Profile B runs on operational VPS hosts (`.agents/mcp_config.vps.json`) for container, cache, and bot inspection.

| Server | Command | Package / Pin | Required Env |
| :--- | :--- | :--- | :--- |
| `docker` | `.agents/node_modules/.bin/mcp-server-docker` | `mcp-server-docker@1.0.0` | `DOCKER_HOST` |
| `redis` | `mcp-server-redis` | PyPI `mcp-server-redis==0.1.1` (`uv tool install`) | `REDIS_URL` |
| `telegram` | `.agents/node_modules/.bin/telegram-api-mcp` | `github:timoncool/telegram-api-mcp#3654dccd3c9f1e65630b9f8461f973b7ffa375b8` | `TELEGRAM_BOT_TOKEN` |

---

## 3. INV-03 Offline Pinning & Bootstrap

All Node.js MCP packages are declared in `.agents/package.json` (staged at `agents-package.json`) with zero `npx -y` or `uvx` runtime downloads:
- **Exact npm pins**: `n8n-mcp` (`2.104.0`), `@upstash/context7-mcp` (`4.9.0`), `@modelcontextprotocol/server-sequential-thinking` (`2.2.0`), `mcp-server-docker` (`1.0.0`).
- **Commit-SHA git pin**: `telegram-api-mcp` pinned to commit `3654dccd3c9f1e65630b9f8461f973b7ffa375b8`. During Wave 3 bootstrap, `scripts/sdd/bootstrap.ts` verifies or builds `dist/index.js` if untracked in the installed package.
- **Tooling devDependencies**: `@types/bun` (`1.4.5`) and `typescript` (`^5.8.0`).

---

## 4. VPS Hardening

- **Least-privilege environment**: Pass only server-specific variables (`DOCKER_HOST`, `REDIS_URL`, `TELEGRAM_BOT_TOKEN`, `SERVICE_ACCOUNT_PATH`) via env interpolation; never store plaintext secrets in `mcp_config*.json`.
- **Socket & network isolation**: Bind `DOCKER_HOST` to a restricted socket or SSH tunnel and scope `REDIS_URL` to loopback or private VPC interfaces.
- **Read-only defaults**: Keep `google-sheets-mcp` restricted to `get_sheet_data,list_spreadsheets,list_sheets` and avoid write-capable MCP tools on production VPS profiles unless explicitly authorized.
