#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "Three-Tier Multi-Provider Circuit Breaker" "$RFC" || { echo "FAIL: Circuit Breaker missing in Section 5"; exit 1; }
grep -q "ROUTER_BASE_URL" "$RFC" || { echo "FAIL: ROUTER_BASE_URL missing in Section 5"; exit 1; }
grep -q "9router" "$RFC" || { echo "FAIL: 9router missing in Section 5"; exit 1; }
grep -q "router.classai.id" "$RFC" || { echo "FAIL: router.classai.id missing in Section 5"; exit 1; }
grep -q "Telegram Inline Keyboards" "$RFC" || { echo "FAIL: Telegram Keyboards fallback missing in Section 5"; exit 1; }
echo "PASS: Task 4 verification passed"
