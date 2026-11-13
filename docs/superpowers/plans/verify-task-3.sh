#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "Supervised Two-Tier State Architecture" "$RFC" || { echo "FAIL: Two-Tier State Architecture missing in Section 4"; exit 1; }
grep -q "Three-Layer Origin Defense" "$RFC" || { echo "FAIL: Three-Layer Origin Defense missing in Section 4"; exit 1; }
grep -q "brewing_method_confirmed" "$RFC" || { echo "FAIL: brewing_method_confirmed gate missing in Section 4"; exit 1; }
grep -q "ORIGIN_REJECTED" "$RFC" || { echo "FAIL: ORIGIN_REJECTED error code missing in Section 4"; exit 1; }
grep -q "commit_order_reservation" "$RFC" || { echo "FAIL: commit_order_reservation tool contract missing in Section 4"; exit 1; }
echo "PASS: Task 3 verification passed"
