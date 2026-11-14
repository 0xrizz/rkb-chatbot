#!/usr/bin/env bash
set -euo pipefail

echo "=========================================================="
echo "Master Verification Harness: rkb Standalone Developer CLI"
echo "=========================================================="

# 1. Verify binary exists and is executable
test -x "bin/rkb" || (echo "FAIL: bin/rkb not found or not executable" && exit 1)

# 2. Test --help
./bin/rkb --help | grep -q "Agent Developer CLI" || (echo "FAIL: help text invalid" && exit 1)

# 3. Test feature new in dry test
TEST_FEATURE="test-verification-slug"
./bin/rkb feature new "$TEST_FEATURE" --context="order-lifecycle" --json > /tmp/rkb-feat.json
grep -q '"success":true' /tmp/rkb-feat.json || (echo "FAIL: feature new failed" && exit 1)
test -f ".scratch/$TEST_FEATURE/spec.draft.md" || (echo "FAIL: spec.draft.md missing" && exit 1)

# 4. Test ticket new & frontier
./bin/rkb ticket new "$TEST_FEATURE" 1 "Test Ticket One" --status="ready-for-agent" --json > /tmp/rkb-t1.json
grep -q '"success":true' /tmp/rkb-t1.json || (echo "FAIL: ticket new failed" && exit 1)

./bin/rkb frontier "$TEST_FEATURE" --json > /tmp/rkb-front.json
grep -q '"ticket_id":"BOT-01-test-ticket-one"' /tmp/rkb-front.json || (echo "FAIL: frontier missing ticket" && exit 1)

# 5. Clean up test fixture
rm -rf ".scratch/$TEST_FEATURE" /tmp/rkb-*.json

# 6. Run all internal unit tests in tools/rkb-cli
(cd tools/rkb-cli && bun test)

echo "=========================================================="
echo "ALL CHECKS PASSED: rkb CLI is compiled, verified, and operational."
echo "=========================================================="
