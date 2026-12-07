import type { InvoiceGenerateRequest, InvoiceLineItem } from "./types";

const WINANSI_PUNCTUATION_MAP: Record<string, string> = {
  "\u20AC": "EUR",
  "\u201A": ",",
  "\u0192": "f",
  "\u201E": '"',
  "\u2026": "...",
  "\u2020": "+",
  "\u2021": "++",
  "\u02C6": "^",
  "\u2030": "o/oo",
  "\u0160": "S",
  "\u2039": "<",
  "\u0152": "OE",
  "\u017D": "Z",
  "\u2018": "'",
  "\u2019": "'",
  "\u201C": '"',
  "\u201D": '"',
  "\u2022": "*",
  "\u2013": "-",
  "\u2014": "-",
  "\u02DC": "~",
  "\u2122": "(TM)",
  "\u0161": "s",
  "\u203A": ">",
  "\u0153": "oe",
  "\u017E": "z",
  "\u0178": "Y",
  "\u00A0": " ",
};

const ALLOWED_ROOT_KEYS = new Set<string>([
  "invoiceNumber",
  "orderId",
  "paymentTimestamp",
  "paymentMethod",
  "settlementRefId",
  "customerName",
  "telegramHandleOrId",
  "customerEmail",
  "shipping_address",
  "items",
  "subtotalIdr",
  "uniqueCode",
  "grandTotalIdr",
  "settled",
]);

const ALLOWED_ITEM_KEYS = new Set<string>([
  "sku",
  "description",
  "qty",
  "unitPriceIdr",
  "subtotalIdr",
  "grind_size",
]);

const RFC3339_DATETIME_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const EMAIL_LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DOMAIN_TLD_RE = /^[A-Za-z]{2,63}$/;

export type ValidationResult =
  | { readonly ok: true; readonly data: InvoiceGenerateRequest }
  | { readonly ok: false; readonly code: "RKB_INVALID_PAYLOAD"; readonly detail: string };

/**
 * Normalizes and filters arbitrary UTF-8 input into WinAnsi-safe text for pdf-lib Standard 14 fonts.
 */
export function sanitizeWinAnsi(input: string): string {
  if (typeof input !== "string") return "-";

  let replaced = "";
  for (const ch of input) {
    if (ch === "\r" || ch === "\n" || ch === "\t") {
      replaced += " ";
    } else {
      replaced += WINANSI_PUNCTUATION_MAP[ch] ?? ch;
    }
  }

  const normalized = replaced.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");

  let clean = "";
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    const isAsciiPrintable = code >= 0x20 && code <= 0x7e;
    const isLatin1Supplement = code >= 0xa0 && code <= 0xff;
    if (isAsciiPrintable || isLatin1Supplement) {
      clean += ch;
    }
  }

  return clean.replace(/\s+/g, " ").trim() || "-";
}

function invalidPayload(detail: string): ValidationResult {
  return { ok: false, code: "RKB_INVALID_PAYLOAD", detail };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findUnknownKey(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return null;
}

function isBoundedString(value: unknown, minLength: number, maxLength: number): value is string {
  return typeof value === "string" && value.length >= minLength && value.length <= maxLength;
}

function isSafeInt(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isValidIsoDateTime(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 20 || value.length > 64) {
    return false;
  }
  const match = RFC3339_DATETIME_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function hasControlOrWhitespace(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || /\s/.test(ch)) {
      return true;
    }
  }
  return false;
}

function isValidEmailAddress(email: string): boolean {
  if (email.length < 3 || email.length > 254) return false;
  if (hasControlOrWhitespace(email)) return false;

  const atIndex = email.indexOf("@");
  if (atIndex <= 0 || atIndex !== email.lastIndexOf("@")) return false;

  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (local.length < 1 || local.length > 64) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!EMAIL_LOCAL_RE.test(local)) return false;

  if (domain.length < 3 || domain.length > 253 || !domain.includes(".")) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }
  return DOMAIN_TLD_RE.test(labels[labels.length - 1]!);
}

function validateLineItem(rawItem: unknown, index: number): InvoiceLineItem | string {
  if (!isPlainObject(rawItem)) {
    return `items[${index}] must be an object`;
  }
  const unknownItemKey = findUnknownKey(rawItem, ALLOWED_ITEM_KEYS);
  if (unknownItemKey !== null) {
    return `items[${index}] contains unknown property '${unknownItemKey}'`;
  }
  if (!isBoundedString(rawItem.sku, 1, 64)) {
    return `items[${index}].sku must be a string of length 1..64`;
  }
  if (!isBoundedString(rawItem.description, 1, 200)) {
    return `items[${index}].description must be a string of length 1..200`;
  }
  if (!isSafeInt(rawItem.qty, 1)) {
    return `items[${index}].qty must be an integer >= 1`;
  }
  if (!isSafeInt(rawItem.unitPriceIdr, 0)) {
    return `items[${index}].unitPriceIdr must be a non-negative integer`;
  }
  if (!isSafeInt(rawItem.subtotalIdr, 0)) {
    return `items[${index}].subtotalIdr must be a non-negative integer`;
  }
  if (rawItem.grind_size !== undefined && rawItem.grind_size !== null) {
    if (!isBoundedString(rawItem.grind_size, 1, 32)) {
      return `items[${index}].grind_size must be a string of length 1..32 or null`;
    }
  }

  return {
    sku: rawItem.sku,
    description: rawItem.description,
    qty: rawItem.qty,
    unitPriceIdr: rawItem.unitPriceIdr,
    subtotalIdr: rawItem.subtotalIdr,
    ...(rawItem.grind_size !== undefined
      ? { grind_size: rawItem.grind_size as string | null }
      : {}),
  };
}

/**
 * Validates an incoming InvoiceGenerateRequest against TECH-010 §3.4 and Q2 arithmetic/email rules.
 */
export function validateInvoiceRequest(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return invalidPayload("Request body must be a JSON object");
  }

  const unknownKey = findUnknownKey(raw, ALLOWED_ROOT_KEYS);
  if (unknownKey !== null) {
    return invalidPayload(`Unknown request property '${unknownKey}'`);
  }

  if (!isBoundedString(raw.invoiceNumber, 1, 64)) {
    return invalidPayload("invoiceNumber must be a string of length 1..64");
  }
  if (!isBoundedString(raw.orderId, 1, 64)) {
    return invalidPayload("orderId must be a string of length 1..64");
  }
  if (!isValidIsoDateTime(raw.paymentTimestamp)) {
    return invalidPayload("paymentTimestamp must be a valid RFC 3339 date-time string");
  }
  if (raw.paymentMethod !== "Dynamic QRIS") {
    return invalidPayload("paymentMethod must be 'Dynamic QRIS'");
  }
  if (!isBoundedString(raw.settlementRefId, 1, 128)) {
    return invalidPayload("settlementRefId must be a string of length 1..128");
  }
  if (!isBoundedString(raw.customerName, 1, 120)) {
    return invalidPayload("customerName must be a string of length 1..120");
  }
  if (!isBoundedString(raw.telegramHandleOrId, 1, 64)) {
    return invalidPayload("telegramHandleOrId must be a string of length 1..64");
  }

  let customerEmail: string | null | undefined;
  if ("customerEmail" in raw && raw.customerEmail !== undefined) {
    if (raw.customerEmail === null) {
      customerEmail = null;
    } else if (typeof raw.customerEmail === "string" && isValidEmailAddress(raw.customerEmail)) {
      customerEmail = raw.customerEmail;
    } else {
      return invalidPayload("customerEmail must be null or a valid email address");
    }
  }

  let shippingAddress: string | null | undefined;
  if ("shipping_address" in raw && raw.shipping_address !== undefined) {
    if (raw.shipping_address === null) {
      shippingAddress = null;
    } else if (isBoundedString(raw.shipping_address, 0, 512)) {
      shippingAddress = raw.shipping_address;
    } else {
      return invalidPayload("shipping_address must be null or a string of length <= 512");
    }
  }

  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > 100) {
    return invalidPayload("items must be an array with 1..100 elements");
  }

  const items: InvoiceLineItem[] = [];
  let computedSubtotal = 0;
  for (let i = 0; i < raw.items.length; i++) {
    const validated = validateLineItem(raw.items[i], i);
    if (typeof validated === "string") {
      return invalidPayload(validated);
    }
    computedSubtotal += validated.subtotalIdr;
    if (!Number.isSafeInteger(computedSubtotal)) {
      return invalidPayload("Line item subtotal sum exceeds safe integer bounds");
    }
    items.push(validated);
  }

  if (!isSafeInt(raw.subtotalIdr, 0)) {
    return invalidPayload("subtotalIdr must be a non-negative integer");
  }
  if (!isSafeInt(raw.uniqueCode, 10, 999)) {
    return invalidPayload("uniqueCode must be an integer between 10 and 999");
  }
  if (!isSafeInt(raw.grandTotalIdr, 0)) {
    return invalidPayload("grandTotalIdr must be a non-negative integer");
  }
  if (typeof raw.settled !== "boolean") {
    return invalidPayload("settled must be a boolean");
  }

  if (raw.subtotalIdr !== computedSubtotal) {
    return invalidPayload("subtotalIdr must equal the sum of item subtotals");
  }
  if (raw.grandTotalIdr !== raw.subtotalIdr + raw.uniqueCode) {
    return invalidPayload("grandTotalIdr must equal subtotalIdr + uniqueCode");
  }

  return {
    ok: true,
    data: {
      invoiceNumber: raw.invoiceNumber,
      orderId: raw.orderId,
      paymentTimestamp: raw.paymentTimestamp,
      paymentMethod: "Dynamic QRIS",
      settlementRefId: raw.settlementRefId,
      customerName: raw.customerName,
      telegramHandleOrId: raw.telegramHandleOrId,
      ...(customerEmail !== undefined ? { customerEmail } : {}),
      ...(shippingAddress !== undefined ? { shipping_address: shippingAddress } : {}),
      items,
      subtotalIdr: raw.subtotalIdr,
      uniqueCode: raw.uniqueCode,
      grandTotalIdr: raw.grandTotalIdr,
      settled: raw.settled,
    },
  };
}
