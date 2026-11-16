#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

SKILL_PATH=".agents/skills/serverless-pdf-lib/SKILL.md"

echo "=== Verifying serverless-pdf-lib SKILL.md ==="

if [[ ! -f "$SKILL_PATH" ]]; then
  echo "FAIL: $SKILL_PATH does not exist"; exit 1;
fi

# Frontmatter checks
grep -q "^name: Serverless PDF Lib" "$SKILL_PATH" || { echo "FAIL: Invalid or missing name"; exit 1; }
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
grep -q "pdf-lib" "$SKILL_PATH" || { echo "FAIL: Missing pdf-lib requirement"; exit 1; }
grep -q "Standard 14" "$SKILL_PATH" || { echo "FAIL: Missing Standard 14 font rule"; exit 1; }
grep -q "595.28" "$SKILL_PATH" || { echo "FAIL: Missing A4 width coordinate (595.28)"; exit 1; }
grep -q "841.89" "$SKILL_PATH" || { echo "FAIL: Missing A4 height coordinate (841.89)"; exit 1; }
grep -q "LUNAS" "$SKILL_PATH" || { echo "FAIL: Missing watermark specification"; exit 1; }
grep -q "formatIdr" "$SKILL_PATH" || { echo "FAIL: Missing formatIdr helper"; exit 1; }

# Agent-style rule check
if grep -P "[\x{2013}\x{2014}]" "$SKILL_PATH"; then
  echo "FAIL: Found forbidden en/em dash in $SKILL_PATH"; exit 1;
fi

echo "PASS: serverless-pdf-lib SKILL.md verified successfully"
