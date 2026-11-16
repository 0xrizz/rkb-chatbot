# Model Context Protocol Profiles and Environment Stratification

This document defines the Model Context Protocol (MCP) server profiles for the Rumah Kopi Banjarsengon (RKB Roastery) conversational chatbot architecture.

## Overview and Stratification Architecture

The project stratifies MCP server availability across two distinct operating environments:

1. **Profile A (Local Workstation)**: Configured for developer machines executing tasks in local IDEs or command line harnesses without local Docker CE daemons.
2. **Profile B (Remote / VPS Staging)**: Configured for staging and production diagnostic agents operating on the Ubuntu 24.04 LTS VPS host.

| Profile Identifier | Target Environment | Active MCP Servers |
| :--- | :--- | :--- |
| Profile A (Local Workstation) | Developer machine (No Docker CE) | cloudflare-api, cloudflare-docs, google-sheets-mcp, czlonkowski/n8n-mcp |
| Profile B (Remote / VPS Staging) | Ubuntu 24.04 LTS VPS Host | @mcp/server-docker, redis/mcp-redis, timoncool/telegram-api-mcp |

---

## Profile A: Local Workstation

### Purpose and Scope

Profile A operates on local developer workstations. It enables autonomous coding agents to build, inspect, and test serverless edge workers, spreadsheet integration schemas, and n8n workflow configurations without requiring a local Docker daemon or direct access to production databases.

### Active Server Specifications

- **`cloudflare-api`**:
  - **Package**: `@cloudflare/mcp-server-cloudflare`
  - **Runtime**: Node.js via `npx`
  - **Role**: Scaffolds, configures, and inspects Cloudflare Workers and bindings.
  - **Required Environment**: `CLOUDFLARE_API_TOKEN`
- **`cloudflare-docs`**:
  - **Package**: `@cloudflare/mcp-server-cloudflare-docs`
  - **Runtime**: Node.js via `npx`
  - **Role**: Provides authoritative Cloudflare documentation directly to the agent context.
- **`google-sheets-mcp`**:
  - **Package**: `google-sheets-mcp`
  - **Runtime**: Python via `uvx`
  - **Role**: Inspects Google Sheets headers and fixture data using local service account credentials.
  - **Required Environment**: `GOOGLE_APPLICATION_CREDENTIALS` (defaults to `./secrets/service-account.json`)
- **`czlonkowski/n8n-mcp`**:
  - **Package**: `@czlonkowski/n8n-mcp`
  - **Runtime**: Node.js via `npx`
  - **Role**: Lints, validates, and packages n8n workflow nodes locally.

### Local Configuration File

The repository defines Profile A in `.agents/mcp_config.json`:

```json
{
  "$schema": "https://json.schemastore.org/mcp-configuration.json",
  "mcpServers": {
    "cloudflare-api": {
      "command": "npx",
      "args": ["-y", "@cloudflare/mcp-server-cloudflare"],
      "env": {
        "CLOUDFLARE_API_TOKEN": "${CLOUDFLARE_API_TOKEN}"
      }
    },
    "cloudflare-docs": {
      "command": "npx",
      "args": ["-y", "@cloudflare/mcp-server-cloudflare-docs"]
    },
    "google-sheets-mcp": {
      "command": "uvx",
      "args": ["google-sheets-mcp"],
      "env": {
        "GOOGLE_APPLICATION_CREDENTIALS": "${GOOGLE_APPLICATION_CREDENTIALS:-./secrets/service-account.json}"
      }
    },
    "czlonkowski/n8n-mcp": {
      "command": "npx",
      "args": ["-y", "@czlonkowski/n8n-mcp"]
    }
  }
}
```

### Local Setup Instructions

1. Ensure `mise` runtimes exist on the workstation (Node.js, Python, uv).
2. Export your Cloudflare API token:
   ```bash
   export CLOUDFLARE_API_TOKEN="<your-cloudflare-api-token>"
   ```
3. Place a valid Google Cloud service account JSON file at `./secrets/service-account.json` or export `GOOGLE_APPLICATION_CREDENTIALS` pointing to your service account key.
4. Launch the local agent harness. The agent discovers `.agents/mcp_config.json` automatically.

---

## Profile B: Remote / VPS Staging

### Purpose and Scope

Profile B activates when autonomous or operator-assisted agents run directly on the Ubuntu 24.04 LTS VPS staging host. These servers provide deep runtime introspection across containerized services, in-memory Redis caches, and Telegram Bot webhook pipelines.

### Active Server Specifications

- **`@mcp/server-docker`**:
  - **Package**: `@mcp/server-docker` (or `@modelcontextprotocol/server-docker`)
  - **Runtime**: Node.js via `npx`
  - **Role**: Inspects Docker container lifecycle states, logs, and bridge network configurations on the VPS Docker engine.
  - **Access Requirements**: Unix socket access at `/var/run/docker.sock` or TCP socket access.
- **`redis/mcp-redis`**:
  - **Package**: `redis/mcp-redis`
  - **Runtime**: Python via `uvx` or Docker container
  - **Role**: Inspects active Redis keys, monitors TTL expirations, audits memory allocation policies, and assists in debugging Lua concurrency scripts.
  - **Required Environment**: `REDIS_URL` (for example, `redis://127.0.0.1:6379/0`)
- **`timoncool/telegram-api-mcp`**:
  - **Package**: `timoncool/telegram-api-mcp`
  - **Runtime**: Node.js via `npx`
  - **Role**: Tests Telegram Bot API endpoints, validates webhook delivery status, verifies keyboard callbacks, and monitors bot rate limits.
  - **Required Environment**: `TELEGRAM_BOT_TOKEN`

### VPS Configuration File

On the staging host, deploy the following configuration to `~/.config/mcp/config.json` or target agent workspace configuration:

```json
{
  "$schema": "https://json.schemastore.org/mcp-configuration.json",
  "mcpServers": {
    "docker": {
      "command": "npx",
      "args": ["-y", "@mcp/server-docker"],
      "env": {
        "DOCKER_HOST": "unix:///var/run/docker.sock"
      }
    },
    "redis": {
      "command": "uvx",
      "args": ["mcp-server-redis", "--redis-url", "redis://127.0.0.1:6379/0"],
      "env": {
        "REDIS_URL": "redis://127.0.0.1:6379/0"
      }
    },
    "telegram": {
      "command": "npx",
      "args": ["-y", "timoncool/telegram-api-mcp"],
      "env": {
        "TELEGRAM_BOT_TOKEN": "${TELEGRAM_BOT_TOKEN}"
      }
    }
  }
}
```

### Remote Setup and Security Hardening

1. **Host Permissions**:
   The executing user must belong to the `docker` group to communicate with `/var/run/docker.sock` without root privilege escalation:
   ```bash
   sudo usermod -aG docker "$USER"
   ```
2. **Network Isolation**:
   Profile B servers must connect only to local host loopback interfaces (`127.0.0.1`) or private Docker network bridges. Do not expose Redis or Docker daemon ports to public network interfaces.
3. **Secret Protection**:
   Store `TELEGRAM_BOT_TOKEN` in `/etc/environment` or pass it through an isolated `.env` file with restrictive `0600` permissions. Never commit raw bot tokens to git repositories.
4. **Read-Only Scoping**:
   Configure Redis users with read-only ACL rules when agents perform diagnostic audits to avoid accidental key deletions during inspection.

---

## Verification and Diagnostics

To verify Profile A configuration and profile stratification documentation locally, run:

```bash
bash tests/skills/test-mcp-config.sh
```

The test script validates JSON structure, confirms Profile A server registrations, and verifies Profile B documentation consistency.
