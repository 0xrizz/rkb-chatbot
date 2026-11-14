#!/usr/bin/env bash
set -euo pipefail

echo "Running Verification for Task 1: Agent Skills Configuration..."

# Assert AGENTS.md exists
test -f "AGENTS.md" || (echo "FAIL: AGENTS.md not found" && exit 1)

# Assert AGENTS.md contains ## Agent skills block and references
grep -q "## Agent skills" AGENTS.md || (echo "FAIL: ## Agent skills missing" && exit 1)
grep -q "docs/agents/issue-tracker.md" AGENTS.md || (echo "FAIL: issue-tracker ref missing" && exit 1)
grep -q "docs/agents/domain.md" AGENTS.md || (echo "FAIL: domain ref missing" && exit 1)
grep -q "docs/agents/triage-labels.md" AGENTS.md || (echo "FAIL: triage-labels ref missing" && exit 1)
grep -q "agent-style v0.9.0 active" AGENTS.md || (echo "FAIL: agent-style handshake missing" && exit 1)

# Assert docs/agents/ files exist
test -f "docs/agents/issue-tracker.md" || (echo "FAIL: issue-tracker.md missing" && exit 1)
test -f "docs/agents/domain.md" || (echo "FAIL: domain.md missing" && exit 1)
test -f "docs/agents/triage-labels.md" || (echo "FAIL: triage-labels.md missing" && exit 1)

# Assert issue tracker is local markdown
grep -q "# Issue tracker: Local Markdown" docs/agents/issue-tracker.md || (echo "FAIL: Not local markdown" && exit 1)
grep -q "\.scratch/<feature-slug>/" docs/agents/issue-tracker.md || (echo "FAIL: .scratch path missing" && exit 1)

# Assert triage labels contain all 5 canonical roles
for role in needs-triage needs-info ready-for-agent ready-for-human wontfix; do
    grep -q "\`$role\`" docs/agents/triage-labels.md || (echo "FAIL: Missing role $role" && exit 1)
done

echo "PASS: Task 1 verified successfully."
