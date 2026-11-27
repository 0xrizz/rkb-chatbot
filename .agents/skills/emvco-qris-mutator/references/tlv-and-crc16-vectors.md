# EMVCo QRIS TLV Layout and CRC-16/CCITT-FALSE Vectors

## TLV Record Byte Layout

Each EMVCo QRIS element follows a strict ASCII `TTLLVV` encoding:

| Field | Width | Format | Constraint |
| :--- | :--- | :--- | :--- |
| `TT` | 2 chars | Zero-padded decimal (`00`..`99`) | Unique top-level tag ID |
| `LL` | 2 chars | Zero-padded decimal (`01`..`99`) | Exact ASCII/UTF-8 byte length of `VV` |
| `VV` | `LL` bytes | Printable ASCII characters | Tag value; nested TLVs allowed in `26..51` and `62` |

## Tag Mutability Matrix

| Tag Range | Meaning | Mutation Rule |
| :--- | :--- | :--- |
| `00` | Payload Format Indicator | Preserve `"01"` (`000201`) |
| `01` | Point of Initiation Method | Force `"12"` (`010212` dynamic) |
| `26..51` | Merchant Account Information | Preserve verbatim (including nested sub-TLVs `00..99`) |
| `52` | Merchant Category Code | Preserve verbatim |
| `53` | Transaction Currency | Require and preserve `"360"` (IDR) |
| `54` | Transaction Amount | Inject/replace positive integer IDR (`^[1-9][0-9]*$`, max 13 chars) |
| `58..61` | Country, Merchant Name, City, Postal | Preserve verbatim |
| `62` | Additional Data Field Template | Preserve verbatim (including nested sub-TLVs `01..09`) |
| `63` | CRC-16/CCITT-FALSE Checksum | Verify before mutation; recompute `6304` + 4 uppercase hex chars |

## Complete Runnable TypeScript Parser & Mutator

```ts
export interface TlvRecord {
  tag: string;
  value: string;
}

export interface DynamicQrisResult {
  payload: string;
  ttlSeconds: 1800;
  issuedAt: number;
  expiresAt: number;
}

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

export function verifyTag63(payload: string): void {
  if (payload.length < 12) {
    throw new Error("QRIS payload too short");
  }
  const crcHeaderIndex = payload.length - 8;
  if (payload.slice(crcHeaderIndex, crcHeaderIndex + 4) !== "6304") {
    throw new Error("Missing trailing Tag 6304 checksum header");
  }
  const bodyWith6304 = payload.slice(0, payload.length - 4);
  const incomingCrc = payload.slice(payload.length - 4).toUpperCase();
  const expectedCrc = crc16CcittFalse(bodyWith6304);
  if (incomingCrc !== expectedCrc) {
    throw new Error(`Invalid incoming Tag 63 CRC: expected ${expectedCrc}, got ${incomingCrc}`);
  }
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

export function mutateStaticQrisToDynamic(
  staticPayload: string,
  amountIdr: number | string,
  issuedAt = Math.floor(Date.now() / 1000)
): DynamicQrisResult {
  verifyTag63(staticPayload);

  const amountStr = typeof amountIdr === "number" ? String(amountIdr) : amountIdr.trim();
  if (!/^[1-9][0-9]*$/.test(amountStr) || amountStr.length > 13) {
    throw new Error(`Invalid IDR amount "${amountStr}": must be a positive integer up to 13 digits`);
  }

  const records = parseEmvcoTlv(staticPayload);
  const byTag = new Map<string, string>(records.map((r) => [r.tag, r.value]));

  const initMethod = byTag.get("01");
  if (initMethod !== "11" && initMethod !== "12") {
    throw new Error(`Unsupported or missing Tag 01 initiation method: ${initMethod ?? "missing"}`);
  }
  if (byTag.get("53") !== "360") {
    throw new Error(`Unsupported or missing Tag 53 currency: ${byTag.get("53") ?? "missing"}`);
  }

  byTag.set("01", "12");
  byTag.set("54", amountStr);
  byTag.delete("63");

  const sortedBody = [...byTag.entries()]
    .map(([tag, value]) => ({ tag, value }))
    .sort((a, b) => Number(a.tag) - Number(b.tag))
    .map(({ tag, value }) => {
      if (value.length > 99) {
        throw new Error(`TLV value exceeds 99 bytes for tag ${tag}`);
      }
      return `${tag}${String(value.length).padStart(2, "0")}${value}`;
    })
    .join("");

  const bodyWith6304 = `${sortedBody}6304`;
  const crc = crc16CcittFalse(bodyWith6304);

  return {
    payload: `${bodyWith6304}${crc}`,
    ttlSeconds: 1800,
    issuedAt,
    expiresAt: issuedAt + 1800,
  };
}
```

## Golden CRC-16/CCITT-FALSE Test Vectors

| Input String | Expected CRC | Notes |
| :--- | :--- | :--- |
| `"123456789"` | `"29B1"` | Standard CRC-16/CCITT-FALSE check vector (`0x1021`, `0xFFFF`) |
| `"00020101021253033605405500005802ID5909TOKO DEMO6007JAKARTA6304"` | `"5E33"` | Minimal dynamic IDR payload prefix |

## Golden Static-to-Dynamic Mutation Fixture

Given a minimal static IDR payload:

```text
Static input:   00020101021153033605802ID5909TOKO DEMO6007JAKARTA630482A1
Amount (IDR):   50000
Dynamic output: 00020101021253033605405500005802ID5909TOKO DEMO6007JAKARTA63045E33
TTL metadata:   ttlSeconds = 1800, expiresAt = issuedAt + 1800
```

Notice how:
1. Tag `01` changed from `010211` to `010212`.
2. Tag `54` (`540550000`) was inserted between Tag `53` and Tag `58` in ascending numeric order.
3. Tags `58`, `59`, `60` remained byte-for-byte identical (and in full merchant payloads, nested TLVs in `26..51` and `62` remain untouched).
4. Tag `63` was recomputed over the mutated body + `6304` to yield `5E33`.

## Failure Matrix

| Input Case | Expected Error / Outcome |
| :--- | :--- |
| `staticPayload` with flipped CRC bit (`...63040000`) | Throws `Invalid incoming Tag 63 CRC` before mutation |
| `staticPayload` missing trailing `6304` | Throws `Missing trailing Tag 6304 checksum header` |
| Truncated record (`0002010102`) | Throws `TLV length overflow` or `Truncated TLV header` |
| Non-numeric length (`00AB01`) | Throws `Invalid TLV tag or length` |
| Duplicate top-level tag (`54...54...`) | Throws `Duplicate top-level TLV tag` |
| `amountIdr = 0` or `-500` or `15000.5` | Throws `Invalid IDR amount` |
| `amountIdr = "10000000000000"` (14 digits) | Throws `Invalid IDR amount` |
| Settlement webhook at `issuedAt + 1801` | Rejected as expired (`now > expiresAt`) |
