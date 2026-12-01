import { computeCrc16CcittFalse } from "./crc16";

export type QrisValidationErrorCode =
  | "RKB_INVALID_QRIS_CRC"
  | "RKB_INVALID_CURRENCY"
  | "RKB_INVALID_AMOUNT"
  | "RKB_MALFORMED_TLV";

interface TlvRecord {
  readonly tag: string;
  readonly value: string;
}

const MIN_QRIS_LENGTH = 20;
const MAX_QRIS_LENGTH = 1024;
const MAX_IDR_DIGITS = 13;
const TWO_DIGIT_PATTERN = /^\d{2}$/;
const HEX4_PATTERN = /^[0-9A-Fa-f]{4}$/;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;

/** Typed validation error raised for EMVCo TLV, currency, amount, or CRC failures. */
export class QrisValidationError extends Error {
  readonly code: QrisValidationErrorCode;

  constructor(code: QrisValidationErrorCode, message: string) {
    super(message);
    this.name = "QrisValidationError";
    this.code = code;
  }
}

function parseTopLevelTlv(payload: string): TlvRecord[] {
  const records: TlvRecord[] = [];
  const seen = new Set<string>();
  let offset = 0;

  while (offset < payload.length) {
    if (offset + 4 > payload.length) {
      throw new QrisValidationError("RKB_MALFORMED_TLV", "Truncated TLV header");
    }

    const tag = payload.slice(offset, offset + 2);
    const lenStr = payload.slice(offset + 2, offset + 4);
    if (!TWO_DIGIT_PATTERN.test(tag) || !TWO_DIGIT_PATTERN.test(lenStr)) {
      throw new QrisValidationError("RKB_MALFORMED_TLV", "Invalid TLV tag or length");
    }

    const len = Number(lenStr);
    if (offset + 4 + len > payload.length) {
      throw new QrisValidationError("RKB_MALFORMED_TLV", `TLV length overflow for tag ${tag}`);
    }

    if (seen.has(tag)) {
      throw new QrisValidationError("RKB_MALFORMED_TLV", `Duplicate root TLV tag ${tag}`);
    }

    seen.add(tag);
    records.push({ tag, value: payload.slice(offset + 4, offset + 4 + len) });
    offset += 4 + len;
  }

  return records;
}

function validateAndVerifyStaticRecords(staticQris: string): Map<string, string> {
  if (
    typeof staticQris !== "string" ||
    staticQris.length < MIN_QRIS_LENGTH ||
    staticQris.length > MAX_QRIS_LENGTH
  ) {
    throw new QrisValidationError(
      "RKB_MALFORMED_TLV",
      "Static QRIS payload must be a string between 20 and 1024 characters",
    );
  }

  const records = parseTopLevelTlv(staticQris);
  const byTag = new Map<string, string>(records.map((r) => [r.tag, r.value]));

  if (byTag.get("00") !== "01") {
    throw new QrisValidationError("RKB_MALFORMED_TLV", "Root Tag 00 must equal '01'");
  }

  const lastRecord = records[records.length - 1];
  if (
    staticQris.slice(-8, -4) !== "6304" ||
    lastRecord?.tag !== "63" ||
    lastRecord.value.length !== 4
  ) {
    throw new QrisValidationError("RKB_MALFORMED_TLV", "Missing or misplaced trailing Tag 6304");
  }

  const expectedCrc = computeCrc16CcittFalse(staticQris.slice(0, -4));
  if (!HEX4_PATTERN.test(lastRecord.value) || lastRecord.value.toUpperCase() !== expectedCrc) {
    throw new QrisValidationError("RKB_INVALID_QRIS_CRC", "Incoming Tag 63 CRC mismatch");
  }

  const initiationMethod = byTag.get("01");
  if (initiationMethod !== "11" && initiationMethod !== "12") {
    throw new QrisValidationError(
      "RKB_MALFORMED_TLV",
      "Root Tag 01 initiation method must be '11' or '12'",
    );
  }

  if (byTag.get("53") !== "360") {
    throw new QrisValidationError("RKB_INVALID_CURRENCY", "Transaction currency Tag 53 must be '360'");
  }

  return byTag;
}

function validateIdrAmount(totalTagihanIdr: number): string {
  if (typeof totalTagihanIdr !== "number" || !Number.isSafeInteger(totalTagihanIdr)) {
    throw new QrisValidationError(
      "RKB_INVALID_AMOUNT",
      "totalTagihanIdr must be a safe positive integer",
    );
  }

  const amountStr = String(totalTagihanIdr);
  if (!POSITIVE_INT_PATTERN.test(amountStr) || amountStr.length > MAX_IDR_DIGITS) {
    throw new QrisValidationError(
      "RKB_INVALID_AMOUNT",
      "totalTagihanIdr must match ^[1-9][0-9]*$ with at most 13 digits",
    );
  }

  return amountStr;
}

/**
 * Validates an incoming static EMVCo QRIS string and mutates it into a dynamic
 * IDR payload (Tag 01='12', Tag 54=integer IDR, recomputed Tag 63 CRC-16/CCITT-FALSE).
 */
export function mutateStaticQrisToDynamic(staticQris: string, totalTagihanIdr: number): string {
  const byTag = validateAndVerifyStaticRecords(staticQris);
  const amountStr = validateIdrAmount(totalTagihanIdr);

  byTag.set("01", "12");
  byTag.set("54", amountStr);
  byTag.delete("63");

  const sortedBody = [...byTag.entries()]
    .sort(([tagA], [tagB]) => Number(tagA) - Number(tagB))
    .map(([tag, value]) => {
      if (value.length > 99) {
        throw new QrisValidationError("RKB_MALFORMED_TLV", `TLV value exceeds 99 chars for tag ${tag}`);
      }
      return `${tag}${String(value.length).padStart(2, "0")}${value}`;
    })
    .join("");

  const bodyWith6304 = `${sortedBody}6304`;
  return `${bodyWith6304}${computeCrc16CcittFalse(bodyWith6304)}`;
}
