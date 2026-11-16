#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

SKILL_PATH=".agents/skills/cognitive-coprocessor-patterns/SKILL.md"

echo "=== Verifying cognitive-coprocessor-patterns SKILL.md ==="

if [[ ! -f "$SKILL_PATH" ]]; then
  echo "FAIL: $SKILL_PATH does not exist"; exit 1;
fi

# Frontmatter checks
grep -q "^name: Cognitive Coprocessor Patterns" "$SKILL_PATH" || { echo "FAIL: Invalid or missing name"; exit 1; }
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
grep -q "POST /v1/chat/completions" "$SKILL_PATH" || { echo "FAIL: Missing OpenAI wire endpoint"; exit 1; }
grep -q "OriginRejectedException" "$SKILL_PATH" || { echo "FAIL: Missing Layer 3 exception"; exit 1; }
grep -q "brewing_method_confirmed" "$SKILL_PATH" || { echo "FAIL: Missing grinding gate field"; exit 1; }
grep -q "EMIT_INLINE_KEYBOARD" "$SKILL_PATH" || { echo "FAIL: Missing grinding gate action"; exit 1; }
grep -q "Zero Settlement Authority" "$SKILL_PATH" || { echo "FAIL: Missing zero settlement authority rule"; exit 1; }

# Agent-style rule check
if grep -P "[\x{2013}\x{2014}]" "$SKILL_PATH"; then
  echo "FAIL: Found forbidden en/em dash in $SKILL_PATH"; exit 1;
fi

echo "PASS: cognitive-coprocessor-patterns SKILL.md verified successfully"
