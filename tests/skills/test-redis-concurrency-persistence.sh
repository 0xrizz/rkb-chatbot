#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

SKILL_PATH=".agents/skills/redis-concurrency-persistence/SKILL.md"

echo "=== Verifying redis-concurrency-persistence SKILL.md ==="

if [[ ! -f "$SKILL_PATH" ]]; then
  echo "FAIL: $SKILL_PATH does not exist"; exit 1;
fi

# Frontmatter checks
grep -q "^name: Redis Concurrency Persistence" "$SKILL_PATH" || { echo "FAIL: Invalid or missing name"; exit 1; }
DESC_LINE=$(grep "^description:" "$SKILL_PATH" | head -n 1)
DESC_VAL=$(echo "$DESC_LINE" | sed 's/^description:[[:space:]]*//')
if [[ ${#DESC_VAL} -gt 1024 ]]; then
  echo "FAIL: description exceeds 1024 characters (${#DESC_VAL} chars)"; exit 1;
fi

# Body size check
LINE_COUNT=$(wc -l < "$SKILL_PATH")
if [[ "$LINE_COUNT" -gt 500 ]]; then
  echo "FAIL: Exceeds 500 lines ($LINE_COUNT lines)"; exit 1;
fi

# Technical invariants
grep -q "noeviction" "$SKILL_PATH" || { echo "FAIL: Missing noeviction policy"; exit 1; }
grep -q "atomic_stock_decrement.lua" "$SKILL_PATH" || { echo "FAIL: Missing atomic_stock_decrement.lua"; exit 1; }
grep -q "ZREMRANGEBYSCORE" "$SKILL_PATH" || { echo "FAIL: Missing ZREMRANGEBYSCORE pruning"; exit 1; }
grep -q 'if not redis.call("ZSCORE"' "$SKILL_PATH" || { echo "FAIL: Missing RESP Nil Bulk boolean check fix"; exit 1; }
grep -q "queue:sheets_sync" "$SKILL_PATH" || { echo "FAIL: Missing write-behind queue name"; exit 1; }

# Agent-style rule check
if grep -P "[\x{2013}\x{2014}]" "$SKILL_PATH"; then
  echo "FAIL: Found forbidden en/em dash in $SKILL_PATH"; exit 1;
fi

echo "PASS: redis-concurrency-persistence SKILL.md verified successfully"
