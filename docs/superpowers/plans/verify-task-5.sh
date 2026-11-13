#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "rkb_internal" "$RFC" || { echo "FAIL: rkb_internal bridge missing in Section 6"; exit 1; }
grep -q "hermes-agent" "$RFC" || { echo "FAIL: hermes-agent container missing in Section 6"; exit 1; }
grep -q "redis:" "$RFC" || { echo "FAIL: redis container missing in Section 6"; exit 1; }
grep -q "cloudflared" "$RFC" || { echo "FAIL: cloudflared missing in Section 6"; exit 1; }
grep -q "1,760 MB" "$RFC" || { echo "FAIL: VPS peak memory specification missing in Section 6"; exit 1; }
echo "PASS: Task 5 verification passed"
