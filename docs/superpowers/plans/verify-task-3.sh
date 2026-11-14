#!/usr/bin/env bash
set -euo pipefail

echo "Running Verification for Task 3: Template Catalog..."

test -d "docs/templates" || (echo "FAIL: docs/templates missing" && exit 1)

# Ensure legacy docs/template is migrated/removed
test ! -d "docs/template" || (echo "FAIL: legacy docs/template directory still exists" && exit 1)

templates=(
    "RFC.template.md"
    "spec.draft.template.md"
    "spec.template.md"
    "ticket.template.md"
    "dossier-rsh.template.md"
    "dossier-tech.template.md"
)

for tmpl in "${templates[@]}"; do
    path="docs/templates/$tmpl"
    test -f "$path" || (echo "FAIL: Missing template $tmpl" && exit 1)
    
    # Assert YAML frontmatter exists (starts with --- on line 1)
    head -n 1 "$path" | grep -q "^---" || (echo "FAIL: $tmpl missing starting frontmatter delimiter" && exit 1)
    # Assert closing frontmatter delimiter exists
    grep -n "^---" "$path" | sed -n '2p' | grep -q "^[0-9]" || (echo "FAIL: $tmpl missing closing frontmatter delimiter" && exit 1)
done

# Check ticket template contains Context Pointers and Status
grep -q "Context Pointers" docs/templates/ticket.template.md || (echo "FAIL: ticket template missing Context Pointers" && exit 1)
grep -q "status: ready-for-agent" docs/templates/ticket.template.md || (echo "FAIL: ticket template missing status" && exit 1)

# Check living spec vs draft spec
grep -q "status: draft" docs/templates/spec.draft.template.md || (echo "FAIL: draft spec status invalid" && exit 1)
grep -q "status: living" docs/templates/spec.template.md || (echo "FAIL: living spec status invalid" && exit 1)

echo "PASS: Task 3 verified successfully."
