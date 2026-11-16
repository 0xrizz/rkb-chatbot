#!/usr/bin/env bash
# ==============================================================================
# verify-agent-skills.sh - Master Verification Harness for Agent Capabilities
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
cd "${REPO_ROOT}"

echo "================================================================================"
echo "          DEVELOPER AGENT HARNESS CAPABILITIES MASTER VERIFICATION               "
echo "================================================================================"

FAILED=0

run_check() {
  local name="$1"
  local cmd="$2"
  echo -n "[CHECK] ${name}... "
  if output=$(eval "${cmd}" 2>&1); then
    echo "PASS"
  else
    echo "FAIL"
    echo "${output}" | sed 's/^/  /'
    FAILED=$((FAILED + 1))
  fi
}

# 1. Run individual skill tests
run_check "n8n-workflow-governance test" "bash tests/skills/test-n8n-workflow-governance.sh"
run_check "telegram-bot-guardrails test" "bash tests/skills/test-telegram-bot-guardrails.sh"
run_check "emvco-qris-mutator test" "bash tests/skills/test-emvco-qris-mutator.sh"
run_check "serverless-pdf-lib test" "bash tests/skills/test-serverless-pdf-lib.sh"
run_check "redis-concurrency-persistence test" "bash tests/skills/test-redis-concurrency-persistence.sh"
run_check "cognitive-coprocessor-patterns test" "bash tests/skills/test-cognitive-coprocessor-patterns.sh"
run_check "MCP Profile A configuration test" "bash tests/skills/test-mcp-config.sh"

# 2. Comprehensive en/em dash check across all .agents/ files
run_check "agent-style RULE-B en/em dash audit in .agents/" \
  "! grep -rnP '[\x{2013}\x{2014}]' .agents/"

# 3. Progressive disclosure line length audit (< 500 lines)
run_check "Progressive disclosure line caps (< 500 lines per SKILL.md)" \
  "awk 'FNR==1 { if (NR>1 && prev>500) exit 1; prev=0 } { prev++ } END { if (prev>500) exit 1 }' .agents/skills/*/SKILL.md"

echo "================================================================================"
if [[ $FAILED -eq 0 ]]; then
  echo "SUCCESS: All 9 developer agent capabilities checks passed cleanly."
  exit 0
else
  echo "FAILURE: ${FAILED} check(s) failed."
  exit 1
fi
