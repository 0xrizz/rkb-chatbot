---
trigger: model_decision
description: "Load when configuring MCP servers, editing .agents/mcp_config.json or .mise.toml, or running sandboxed tool audits for rkb-chatbot."
---

# MCP Tooling and Sandbox Strategy

Rules governing reconciled MCP server profiles, offline dependency pinning (`INV-03`), and sandbox CLI execution for `rkb-chatbot`.

## 1. Profile A: Local Development Servers

Default synchronization maps `.products/rkb-chatbot/components/mcp/*.json` to `.agents/mcp_config.json` with six reconciled servers:

1. `cloudflare`: Remote Streamable HTTP OAuth at `https://mcp.cloudflare.com/mcp` with no `headers` field, consolidating prior separate Cloudflare servers.
2. `google-sheets-mcp`: Local `stdio` Python `mcp-google-sheets` locked read-only via `--include-tools get_sheet_data,list_spreadsheets,list_sheets` and `SERVICE_ACCOUNT_PATH` (`${SERVICE_ACCOUNT_PATH:-./secrets/service-account.json}`).
3. `n8n-mcp`: Local `stdio` Node binary at `.agents/node_modules/.bin/n8n-mcp` (`n8n-mcp@2.104.0`).
4. `graphify`: Local `stdio` Python `graphify-mcp` executed via pinned `uv tool` (`graphifyy`).
5. `context7`: Local `stdio` Node binary at `.agents/node_modules/.bin/context7-mcp` (`@upstash/context7-mcp@4.9.0`).
6. `sequential-thinking`: Local `stdio` Node binary at `.agents/node_modules/.bin/mcp-server-sequential-thinking` (`@modelcontextprotocol/server-sequential-thinking@2.2.0`).

## 2. Excluded Web MCP Servers

Do not configure `shadcn`, `sanity`, `drizzle-inspector`, or `sqlite-d1-local` in `rkb-chatbot`. The project has no frontend web UI, Drizzle ORM, or D1 database.

## 3. Profile B: VPS Runtime Servers

VPS deployments add or override three servers outside default Profile A synchronization: `docker`, `redis`, and `telegram` pinned at commit SHA `3654dccd3c9f1e65630b9f8461f973b7ffa375b8`.

## 4. Offline Pinning and Sandbox Enforcement (INV-03)

Zero `npx -y` and zero runtime `uvx` invocations are permitted in `.agents/mcp_config.json` or `.mise.toml`. Node binaries MUST resolve from `.agents/node_modules/.bin/`, and Python tools MUST resolve from pre-installed `uv tool` environments.

Untrusted commands and MCP or toolchain audits MUST run through `mise x bun -- .agents/scripts/sandbox/cli.ts` using subcommands `exec`, `smoke-test`, `audit-mcp`, and `audit-mise`.
