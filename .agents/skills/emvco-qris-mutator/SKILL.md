---
name: emvco-qris-mutator
description: "Use when parsing static EMVCo QRIS payloads, injecting dynamic Tag 01/54 amounts, verifying or recomputing Tag 63 CRC-16/CCITT-FALSE checksums, or enforcing 1800s QRIS TTLs."
---

# EMVCo QRIS Mutator

## Overview

This skill governs deterministic EMVCo QRIS Tag-Length-Value (TLV) mutation from static merchant strings into dynamic IDR payment payloads inside pure V8 Workers. Every mutation validates the incoming static payload's Tag `63` checksum before touching any tag, forces dynamic initiation (`010212`), injects or replaces an integer IDR amount in Tag `54`, preserves merchant identity tags verbatim, recomputes CRC-16/CCITT-FALSE, and attaches a strict `1800s` expiry window within `< 10 ms` V8 CPU time.

## Core Invariants

- **Pre-Mutation Integrity**: Never mutate a static QRIS string until its incoming Tag `63` CRC-16/CCITT-FALSE checksum is verified against all bytes preceding the 4-character checksum.
- **Bounds-Checked `TTLLVV` Parsing**: Every record must satisfy `offset + 4 <= payload.length` and `offset + 4 + len <= payload.length` with 2-digit decimal `TT` and `LL`. Reject truncated records, non-numeric lengths, duplicate top-level tags, or trailing garbage bytes.
- **Integer IDR Only**: Tag `54` accepts only positive integer IDR strings matching `^[1-9][0-9]*$` (max 13 digits). Reject `0`, negative numbers, decimals (`15000.5`), currency symbols, or thousand separators.
- **1800s TTL Enforcement**: Every generated dynamic payload expires at `expires_at = issued_at + 1800`. Settlement handlers must reject expired QRIS references.
- **Pure V8 `< 10 ms` CPU Budget**: Execute `/qris/generate` in `< 10 ms` V8 CPU time using pure string/bit operations with zero DOM, Node `Buffer`, or external crypto dependencies.

## Bounds-Checked `TTLLVV` Parsing & Tag `63` Pre-Check

Before mutating any tag:

1. Locate the trailing Tag `63` header (`6304`) at `payload.length - 8`.
2. Split `payload` into `bodyWith6304 = payload.slice(0, payload.length - 4)` and `incomingCrc = payload.slice(payload.length - 4)`.
3. Verify `crc16CcittFalse(bodyWith6304) === incomingCrc.toUpperCase()`. Reject immediately on mismatch.
4. Walk `TTLLVV` records from `offset = 0` to `payload.length`:
   - Check `offset + 4 <= payload.length`.
   - Parse `tag = payload.slice(offset, offset + 2)` (must match `/^\d{2}$/`).
   - Parse `lenStr = payload.slice(offset + 2, offset + 4)` (must match `/^\d{2}$/`).
   - Compute `len = Number(lenStr)` and verify `offset + 4 + len <= payload.length`.
   - Slice `value = payload.slice(offset + 4, offset + 4 + len)` and advance `offset += 4 + len`.

```ts
export interface TlvRecord {
  tag: string;
  value: string;
}

export function parseEmvcoTlv(payload: string): TlvRecord[] {
  const records: TlvRecord[] = [];
  const seen = new Set<string>();
  let offset = 0;

  while (offset < payload.length) {
    if (offset + 4 > payload.length) {
      throw new Error(`Truncated TLV header at offset ${offset}`);
    }
    const tag = payload.slice(offset, offset + 2);
    const lenStr = payload.slice(offset + 2, offset + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) {
      throw new Error(`Invalid TLV tag or length at offset ${offset}`);
    }
    const len = Number(lenStr);
    if (offset + 4 + len > payload.length) {
      throw new Error(`TLV length overflow for tag ${tag} at offset ${offset}`);
    }
    if (seen.has(tag)) {
      throw new Error(`Duplicate top-level TLV tag ${tag}`);
    }
    seen.add(tag);
    records.push({ tag, value: payload.slice(offset + 4, offset + 4 + len) });
    offset += 4 + len;
  }

  return records;
}
```

## Tag `01`/`54` Mutation, Immutable Ranges & Tag Sorting

After pre-mutation Tag `63` verification and `TTLLVV` parsing:

1. **Tag `01` (Point of Initiation Method)**: Require Tag `01` (`"11"` static or `"12"` dynamic) and force its value to `"12"` (`010212`). Reject payloads missing Tag `01` or carrying an unsupported initiation method.
2. **Tag `53` (Transaction Currency)**: Verify `53` equals `"360"` (IDR).
3. **Tag `54` (Transaction Amount)**: Validate `amountStr` against `^[1-9][0-9]*$` and `amountStr.length <= 13`. Replace any pre-existing Tag `54` or insert a new `{ tag: "54", value: amountStr }` record.
4. **Immutable Ranges**: Preserve Tags `26..51` (Merchant Account Information, including nested sub-TLVs), Tag `52` (MCC), and Tags `58..62` (Country, Merchant Name, City, Postal Code, Additional Data Field Template) verbatim without altering nested sub-TLV order or bytes.
5. **Ascending Numeric Tag Sort**: Filter out old Tag `63`, sort remaining records by `Number(a.tag) - Number(b.tag)`, and serialize each as `${tag}${String(value.length).padStart(2, "0")}${value}`.

## Checksum Recomputation (Tag `63`)

Append `"6304"` to the sorted serialized body and compute CRC-16/CCITT-FALSE over the entire string:

- **Polynomial**: `0x1021`
- **Initial Value**: `0xFFFF`
- **Reflection**: None (`RefIn = false`, `RefOut = false`)
- **Final XOR**: `0x0000`
- **Output**: Four uppercase hex characters, left-padded with `"0"` (e.g., `"0A3F"`).

```ts
export function crc16CcittFalse(payloadWith6304: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payloadWith6304.length; i++) {
    crc ^= payloadWith6304.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}
```

## `1800s` TTL & `/qris/generate` Contract

Every mutation returns the dynamic QRIS string alongside explicit expiry metadata:

```ts
export const QRIS_TTL_SECONDS = 1800;

export interface DynamicQrisResult {
  payload: string;
  ttlSeconds: number;
  issuedAt: number;
  expiresAt: number;
}

export function buildDynamicQris(
  staticPayload: string,
  amountIdr: number | string,
  issuedAt = Math.floor(Date.now() / 1000)
): DynamicQrisResult {
  if (staticPayload.length < 12 || staticPayload.slice(-8, -4) !== "6304") {
    throw new Error("Missing trailing Tag 6304 checksum header");
  }
  const bodyWith6304 = staticPayload.slice(0, -4);
  const incomingCrc = staticPayload.slice(-4).toUpperCase();
  if (crc16CcittFalse(bodyWith6304) !== incomingCrc) {
    throw new Error("Invalid incoming Tag 63 CRC");
  }

  const amountStr = typeof amountIdr === "number" ? String(amountIdr) : amountIdr.trim();
  if (!/^[1-9][0-9]*$/.test(amountStr) || amountStr.length > 13) {
    throw new Error(`Invalid IDR amount: ${amountStr}`);
  }

  const records = parseEmvcoTlv(staticPayload);
  const byTag = new Map<string, string>(records.map((r) => [r.tag, r.value]));
  if (byTag.get("01") !== "11" && byTag.get("01") !== "12") {
    throw new Error("Unsupported or missing Tag 01 initiation method");
  }
  if (byTag.get("53") !== "360") {
    throw new Error("Non-IDR currency in Tag 53");
  }

  byTag.set("01", "12");
  byTag.set("54", amountStr);
  byTag.delete("63");

  const sortedBody = [...byTag.entries()]
    .map(([tag, value]) => ({ tag, value }))
    .sort((a, b) => Number(a.tag) - Number(b.tag))
    .map(({ tag, value }) => `${tag}${String(value.length).padStart(2, "0")}${value}`)
    .join("");

  const nextBody = `${sortedBody}6304`;
  return {
    payload: `${nextBody}${crc16CcittFalse(nextBody)}`,
    ttlSeconds: QRIS_TTL_SECONDS,
    issuedAt,
    expiresAt: issuedAt + QRIS_TTL_SECONDS,
  };
}
```

Set `expiresAt = issuedAt + 1800` (Unix epoch seconds). Webhook and settlement verification handlers must reject any payment reference where `now > expiresAt`.

## Verification Checklist & Red Flags

- **No Regex Tag Extraction**: Never extract or replace Tag `54` or Tag `01` with regexes on the raw QRIS string; nested sub-TLVs inside `26..51` and `62` can contain `"54"` or `"01"` byte sequences. Always walk top-level `TTLLVV` records.
- **No Unchecked Static Templates**: Never skip pre-mutation Tag `63` verification, even for "trusted" merchant strings stored in environment variables.
- **No Floating-Point IDR**: Never pass `15000.00` or `Number.toFixed(2)` into Tag `54`; IDR dynamic QRIS in RKB requires integer strings (`^[1-9][0-9]*$`).
- **Golden Vector Gate**: Run `bun test` against `"123456789"` (`"29B1"`) and minimal IDR (`"5E33"`) after any mutator edit.

## Edge-Case Rejection Matrix

| Failure Condition | Detection Point | Required Action |
| :--- | :--- | :--- |
| Corrupted incoming static QRIS | `crc16CcittFalse(bodyWith6304) !== incomingCrc` | Reject before mutation (`400 Bad Request`) |
| Truncated header or value overflow | `offset + 4 > payload.length` or `offset + 4 + len > payload.length` | Throw parse error; reject payload |
| Non-numeric tag or length | `!/^\d{2}$/.test(tag)` or `!/^\d{2}$/.test(lenStr)` | Throw parse error; reject payload |
| Missing or unsupported Tag `01` | Tag `01` absent or value not `"11"`/`"12"` | Reject static template |
| Non-IDR currency | Tag `53 !== "360"` | Reject non-IDR template |
| Zero, negative, or decimal amount | `!/^[1-9][0-9]*$/.test(amountStr)` or `length > 13` | Reject amount before serialization |
| Duplicate Tag `54` in output | Pre-existing Tag `54` not replaced | Replace in-place; never append duplicate |
| Expired dynamic QRIS at settlement | `now > expiresAt` (`issued_at + 1800`) | Reject confirmation; flag for manual review |

## Deep Reference

Load `references/tlv-and-crc16-vectors.md` for the complete runnable TypeScript parser/mutator, TLV byte-layout tables, nested `26..51` and `62` preservation rules, golden CRC-16/CCITT-FALSE vectors (`"123456789"` -> `"29B1"`, minimal IDR -> `"5E33"`), and full failure matrix.
