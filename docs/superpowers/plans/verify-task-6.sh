#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"
TEMPLATE="docs/templates/RFC.template.md"

grep -q "REQ-AGENT-01" "$RFC" || { echo "FAIL: REQ-AGENT-01 missing in Section 8"; exit 1; }
grep -q "REQ-AGENT-02" "$RFC" || { echo "FAIL: REQ-AGENT-02 missing in Section 8"; exit 1; }
grep -q "REQ-FAILOVER-01" "$RFC" || { echo "FAIL: REQ-FAILOVER-01 missing in Section 8"; exit 1; }
grep -q "REQ-ROUTER-01" "$RFC" || { echo "FAIL: REQ-ROUTER-01 missing in Section 8"; exit 1; }
grep -q "REQ-ORIGIN-01" "$RFC" || { echo "FAIL: REQ-ORIGIN-01 missing in Section 8"; exit 1; }
grep -q "REQ-EXPIRY-01" "$RFC" || { echo "FAIL: REQ-EXPIRY-01 missing in Section 8"; exit 1; }
python3 -c "
with open('$RFC') as f, open('$TEMPLATE') as t:
    rfc_content, tmpl_content = f.read(), t.read()
import re
t_headers = re.findall(r'^##\s+[0-9]+\.\s+.*$', tmpl_content, re.M)
r_headers = re.findall(r'^##\s+[0-9]+\.\s+.*$', rfc_content, re.M)
assert len(t_headers) == len(r_headers), f'Header count mismatch: {len(t_headers)} vs {len(r_headers)}'
" || { echo "FAIL: Section structure does not match RFC.template.md"; exit 1; }
echo "PASS: Task 6 verification passed"
