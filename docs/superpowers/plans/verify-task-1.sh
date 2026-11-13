#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "Pola A (n8n Ingress & Gateway Master)" "$RFC" || { echo "FAIL: Pattern A missing in RFC Section 1"; exit 1; }
grep -q "Hermes Agent" "$RFC" || { echo "FAIL: Hermes Agent missing in RFC Section 1"; exit 1; }
grep -q "Cognitive Co-Processor" "$RFC" || { echo "FAIL: Cognitive Co-Processor designation missing"; exit 1; }
grep -q "User Story 5" "$RFC" || { echo "FAIL: User Story 5 missing in RFC Section 2"; exit 1; }
grep -q "User Story 6" "$RFC" || { echo "FAIL: User Story 6 missing in RFC Section 2"; exit 1; }
grep -q "Split-Brain Ingress" "$RFC" || { echo "FAIL: Split-Brain Ingress defect rationale missing"; exit 1; }
echo "PASS: Task 1 verification passed"
