#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

SKILL_PATH=".agents/skills/n8n-workflow-governance/SKILL.md"

echo "=== Verifying n8n-workflow-governance SKILL.md ==="

if [[ ! -f "$SKILL_PATH" ]]; then
  echo "FAIL: $SKILL_PATH does not exist"
  exit 1
fi

# Check YAML frontmatter presence
if ! head -n 1 "$SKILL_PATH" | grep -q "^---"; then
  echo "FAIL: Missing frontmatter start delimiter"
  exit 1
fi

# Check name field length <= 64 chars
NAME_LINE=$(grep "^name:" "$SKILL_PATH" | head -n 1)
NAME_VAL=$(echo "$NAME_LINE" | sed 's/^name:[[:space:]]*//')
if [[ ${#NAME_VAL} -gt 64 ]]; then
  echo "FAIL: name field exceeds 64 characters (${#NAME_VAL} chars)"
  exit 1
fi

# Check description field length <= 1024 chars
DESC_LINE=$(grep "^description:" "$SKILL_PATH" | head -n 1)
DESC_VAL=$(echo "$DESC_LINE" | sed 's/^description:[[:space:]]*//')
if [[ ${#DESC_VAL} -gt 1024 ]]; then
  echo "FAIL: description field exceeds 1024 characters (${#DESC_VAL} chars)"
  exit 1
fi

# Check line count <= 500 lines (progressive disclosure)
LINE_COUNT=$(wc -l < "$SKILL_PATH")
if [[ "$LINE_COUNT" -gt 500 ]]; then
  echo "FAIL: SKILL.md exceeds 500 lines ($LINE_COUNT lines)"
  exit 1
fi

# Check essential invariant contents
grep -q "responseMode: \"responseNode\"" "$SKILL_PATH" || { echo "FAIL: Missing responseMode requirement"; exit 1; }
grep -q "SET idemp:tg:{update_id} 1 NX EX 900" "$SKILL_PATH" || { echo "FAIL: Missing idempotency key contract"; exit 1; }
grep -q "EXECUTIONS_DATA_SAVE_ON_SUCCESS=none" "$SKILL_PATH" || { echo "FAIL: Missing execution pruning config"; exit 1; }
grep -q "commit_order_reservation" "$SKILL_PATH" || { echo "FAIL: Missing zero-write boundary rule"; exit 1; }

# Check agent-style RULE-B (no en or em dashes)
if grep -P "[\x{2013}\x{2014}]" "$SKILL_PATH"; then
  echo "FAIL: Found forbidden en/em dash in $SKILL_PATH"
  exit 1
fi

echo "PASS: n8n-workflow-governance SKILL.md verified successfully"
