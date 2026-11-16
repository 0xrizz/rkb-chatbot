#!/usr/bin/env bash
set -euo pipefail

echo "================================================================="
echo "Running Master Integration Verification for Matt Pocock Skills Setup"
echo "================================================================="

# 1. Run all task verifiers
./docs/superpowers/plans/verify-task-1.sh
./docs/superpowers/plans/verify-task-2.sh
./docs/superpowers/plans/verify-task-3.sh
./docs/superpowers/plans/verify-agent-skills.sh

# 2. Verify git status has no uncommitted leftovers
if [[ -n $(git status --porcelain) ]]; then
    echo "FAIL: Working tree has uncommitted modifications:"
    git status --short
    exit 1
fi

# 3. Verify no lingering temporary or scratch files
test ! -d ".scratch" || [ -z "$(ls -A .scratch 2>/dev/null)" ] || (echo "FAIL: .scratch directory contains uncommitted files" && exit 1)

echo "================================================================="
echo "ALL CHECKS PASSED: Repository is fully configured for engineering skills."
echo "================================================================="
