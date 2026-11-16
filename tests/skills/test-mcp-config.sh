#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

MCP_CONFIG=".agents/mcp_config.json"
MCP_DOC=".agents/mcp-profiles.md"

echo "=== Verifying MCP Configuration and Stratification ==="

if [[ ! -f "$MCP_CONFIG" ]]; then
  echo "FAIL: $MCP_CONFIG does not exist"; exit 1;
fi

if [[ ! -f "$MCP_DOC" ]]; then
  echo "FAIL: $MCP_DOC does not exist"; exit 1;
fi

# Verify JSON validity using jq
jq . "$MCP_CONFIG" > /dev/null || { echo "FAIL: $MCP_CONFIG is not valid JSON"; exit 1; }

# Verify Profile A servers present
jq -e '.mcpServers["cloudflare-api"]' "$MCP_CONFIG" > /dev/null || { echo "FAIL: Missing cloudflare-api in Profile A"; exit 1; }
jq -e '.mcpServers["cloudflare-docs"]' "$MCP_CONFIG" > /dev/null || { echo "FAIL: Missing cloudflare-docs in Profile A"; exit 1; }
jq -e '.mcpServers["google-sheets-mcp"]' "$MCP_CONFIG" > /dev/null || { echo "FAIL: Missing google-sheets-mcp in Profile A"; exit 1; }
jq -e '.mcpServers["czlonkowski/n8n-mcp"]' "$MCP_CONFIG" > /dev/null || { echo "FAIL: Missing n8n-mcp in Profile A"; exit 1; }

# Verify Profile B documentation
grep -q "@mcp/server-docker" "$MCP_DOC" || { echo "FAIL: Missing docker-mcp in Profile B doc"; exit 1; }
grep -q "redis/mcp-redis" "$MCP_DOC" || { echo "FAIL: Missing redis-mcp in Profile B doc"; exit 1; }
grep -q "timoncool/telegram-api-mcp" "$MCP_DOC" || { echo "FAIL: Missing telegram-mcp in Profile B doc"; exit 1; }

# Agent-style rule check
if grep -P "[\x{2013}\x{2014}]" "$MCP_DOC"; then
  echo "FAIL: Found forbidden en/em dash in $MCP_DOC"; exit 1;
fi

echo "PASS: MCP Configuration and Stratification verified successfully"
