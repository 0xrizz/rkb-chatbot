#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

SKILL_PATH=".agents/skills/emvco-qris-mutator/SKILL.md"

echo "=== Verifying emvco-qris-mutator SKILL.md ==="

if [[ ! -f "$SKILL_PATH" ]]; then
  echo "FAIL: $SKILL_PATH does not exist"; exit 1;
fi

# Frontmatter checks
grep -q "^name: EMVCo QRIS Mutator" "$SKILL_PATH" || { echo "FAIL: Invalid or missing name"; exit 1; }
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
grep -q "0x1021" "$SKILL_PATH" || { echo "FAIL: Missing polynomial 0x1021"; exit 1; }
grep -q "0xFFFF" "$SKILL_PATH" || { echo "FAIL: Missing initial value 0xFFFF"; exit 1; }
grep -q "29B1" "$SKILL_PATH" || { echo "FAIL: Missing standard test vector check (29B1)"; exit 1; }
grep -q "Tag 01" "$SKILL_PATH" || { echo "FAIL: Missing Tag 01 mutation rule"; exit 1; }
grep -q "Tag 54" "$SKILL_PATH" || { echo "FAIL: Missing Tag 54 injection rule"; exit 1; }
grep -q "6304" "$SKILL_PATH" || { echo "FAIL: Missing Tag 63 checksum trailer rule"; exit 1; }

# Agent-style rule check
if grep -P "[\x{2013}\x{2014}]" "$SKILL_PATH"; then
  echo "FAIL: Found forbidden en/em dash in $SKILL_PATH"; exit 1;
fi

echo "PASS: emvco-qris-mutator SKILL.md verified successfully"
