#!/usr/bin/env bash
set -euo pipefail

echo "Running Verification for Task 2: Glossary and ADR..."

test -f "GLOSSARY.md" || (echo "FAIL: GLOSSARY.md missing" && exit 1)
test -d "docs/adr" || (echo "FAIL: docs/adr directory missing" && exit 1)
test -f "docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md" || (echo "FAIL: ADR 0001 missing" && exit 1)

# Check critical glossary terms
for term in "Java Rengganis" "Artaloka Jember" "SIAF" "Tapai Moka" "Zero-Write Ephemeral Buffering" "Redlock" "Dynamic QRIS"; do
    grep -q "$term" GLOSSARY.md || (echo "FAIL: Glossary missing term $term" && exit 1)
done

# Check ADR format
grep -q "# 1. Supervised Two-Tier State Machine and Pola A Ingress Architecture" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR title format invalid" && exit 1)
grep -q "## Status" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR status missing" && exit 1)
grep -q "Accepted" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR status not Accepted" && exit 1)
grep -q "## Context" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR Context missing" && exit 1)
grep -q "## Decision" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR Decision missing" && exit 1)
grep -q "## Consequences" docs/adr/0001-supervised-two-tier-state-and-pola-a-ingress.md || (echo "FAIL: ADR Consequences missing" && exit 1)

echo "PASS: Task 2 verified successfully."
