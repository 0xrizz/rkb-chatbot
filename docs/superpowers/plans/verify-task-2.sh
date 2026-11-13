#!/usr/bin/env bash
set -e
RFC="docs/RFC.md"

grep -q "lock:order:{order_id}" "$RFC" || { echo "FAIL: lock:order namespace missing in Section 3"; exit 1; }
grep -q "cache:katalog_kopi" "$RFC" || { echo "FAIL: cache:katalog_kopi namespace missing in Section 3"; exit 1; }
grep -q "active_codes:{subtotal_idr}" "$RFC" || { echo "FAIL: active_codes namespace missing in Section 3"; exit 1; }
grep -q "session:{telegram_chat_id}" "$RFC" || { echo "FAIL: session namespace missing in Section 3"; exit 1; }
grep -q "Redlock" "$RFC" || { echo "FAIL: Redlock algorithm missing in Section 3"; exit 1; }
grep -q "Zero-Write Ephemeral Buffering" "$RFC" || { echo "FAIL: Zero-Write Buffering missing in Section 3"; exit 1; }
echo "PASS: Task 2 verification passed"
