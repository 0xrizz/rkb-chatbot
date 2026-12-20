import PostalMime, { type Address } from "postal-mime";

export type SettlementAuditOutcome =
  | "paid"
  | "duplicate_ref"
  | "unmatched_nominal"
  | "expired_order"
  | "cancelled_order";

export interface SettlementWebhookPayload {
  readonly settlement_ref_id: string;
  readonly amount_paid: number;
  readonly sender_domain: string;
  readonly received_at_epoch: number;
  readonly outcome?: SettlementAuditOutcome;
}

export const MAX_EMAIL_BYTES = 512 * 1024;
export const MAX_NESTING_DEPTH = 16;
export const MAX_HEADERS_SIZE = 64 * 1024;
export const MAX_PART_COUNT = 32;
export const MAX_FORWARDED_ADDRESSES = 8;

const HTML_BLOCK_BREAK_RE =
  /<\/?(?:p|div|br|tr|li|h[1-6]|section|article|table|thead|tbody)[^<>]*>/gi;
const HTML_TAG_RE = /<[^<>]*>/g;
const CURRENCY_AMOUNT_RE = /\b(?:Rp\.?|IDR)\s*([0-9][0-9.,]*)/gi;
const LABELED_AMOUNT_RE =
  /(?:Nominal(?:\s+Diterima)?|Jumlah(?:\s+Pembayaran)?|Total(?:\s+Pembayaran)?|Amount)\s*[:-]\s*(?:(?:Rp\.?|IDR)\s*)?([0-9][0-9.,]*)/gi;
const BOUNDARY_PARAM_RE =
  /(?:^|[;\s])boundary[ \t]*=[ \t]*(?:"([^"\r\n]+)"|([^;\s"\r\n]+))/gi;
const utf8LossyDecoder = new TextDecoder("utf-8", { fatal: false });
const LABELED_REF_RE =
  /(?:Referensi\s+Transaksi|ID\s+Referensi|No\.?\s*Referensi|Reference(?:\s+ID)?|Transaction\s+ID|Ref\s*ID)\s*[:-]\s*([A-Za-z0-9][A-Za-z0-9._-]{2,63})/i;
const FALLBACK_REF_RE = /\b((?:SPAY|AIRPAY|QRIS|TRX|REF)-[A-Za-z0-9-]{3,60})\b/i;

function logParseDrop(
  reason: string,
  senderDomain: string,
  extra: Record<string, string | number> = {},
): void {
  console.error(
    JSON.stringify({
      event: "email_parse_dropped",
      reason,
      sender_domain: senderDomain,
      ...extra,
    }),
  );
}

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

function stripHtmlTags(html: string): string {
  return html
    .replace(HTML_BLOCK_BREAK_RE, "\n")
    .replace(HTML_TAG_RE, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITY_MAP[entity] ?? entity);
}

function countAddresses(lists: ReadonlyArray<Address[] | undefined>): number {
  let total = 0;
  for (const list of lists) {
    if (!list) continue;
    for (const entry of list) {
      if (entry.group) {
        total += entry.group.length > 0 ? entry.group.length : 1;
      } else {
        total += 1;
      }
    }
  }
  return total;
}

function parseIdrAmountToken(rawToken: string): number | null {
  const cleaned = rawToken.trim().replace(/[.,]+$/, "");
  if (!cleaned) return null;

  let normalized = cleaned;
  if (/^\d{1,3}(?:\.\d{3})+,00$/.test(normalized)) {
    normalized = normalized.slice(0, -3);
  } else if (/^\d{1,3}(?:,\d{3})+\.00$/.test(normalized)) {
    normalized = normalized.slice(0, -3);
  }

  let digits: string;
  if (/^\d+$/.test(normalized)) {
    digits = normalized;
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(normalized)) {
    digits = normalized.replaceAll(".", "");
  } else if (/^\d{1,3}(?:,\d{3})+$/.test(normalized)) {
    digits = normalized.replaceAll(",", "");
  } else {
    return null;
  }

  const parsed = Number(digits);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function extractAmountFromText(text: string): number | null {
  if (!text) return null;

  for (const regex of [LABELED_AMOUNT_RE, CURRENCY_AMOUNT_RE]) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null = regex.exec(text);
    while (match !== null) {
      const candidate = match[1];
      if (candidate) {
        const parsed = parseIdrAmountToken(candidate);
        if (parsed !== null) {
          return parsed;
        }
      }
      match = regex.exec(text);
    }
  }

  return null;
}

function extractRefFromText(text: string): string | null {
  if (!text) return null;

  const labeledMatch = LABELED_REF_RE.exec(text);
  if (labeledMatch?.[1]) {
    return labeledMatch[1].trim();
  }

  const fallbackMatch = FALLBACK_REF_RE.exec(text);
  if (fallbackMatch?.[1]) {
    return fallbackMatch[1].trim();
  }

  return null;
}

function countRawMimeParts(rawBuffer: ArrayBuffer): number {
  const rawText = utf8LossyDecoder.decode(rawBuffer);
  const boundaries = new Set<string>();
  BOUNDARY_PARAM_RE.lastIndex = 0;

  let match: RegExpExecArray | null = BOUNDARY_PARAM_RE.exec(rawText);
  while (match !== null) {
    const boundaryValue = match[1] ?? match[2] ?? "";
    if (boundaryValue.length > 0) {
      boundaries.add(boundaryValue);
    }
    match = BOUNDARY_PARAM_RE.exec(rawText);
  }

  if (boundaries.size === 0) {
    return 0;
  }

  let partCount = 0;
  let lineStart = 0;
  const len = rawText.length;

  while (lineStart < len) {
    let lineEnd = rawText.indexOf("\n", lineStart);
    if (lineEnd === -1) {
      lineEnd = len;
    }

    let trimEnd = lineEnd;
    while (trimEnd > lineStart) {
      const code = rawText.charCodeAt(trimEnd - 1);
      if (code === 0x0d || code === 0x20 || code === 0x09) {
        trimEnd -= 1;
      } else {
        break;
      }
    }

    if (
      trimEnd - lineStart > 2 &&
      rawText.charCodeAt(lineStart) === 0x2d &&
      rawText.charCodeAt(lineStart + 1) === 0x2d
    ) {
      const candidate = rawText.slice(lineStart + 2, trimEnd);
      const isClosing =
        candidate.length > 2 &&
        candidate.endsWith("--") &&
        boundaries.has(candidate.slice(0, -2));
      if (!isClosing && boundaries.has(candidate)) {
        partCount += 1;
      }
    }

    lineStart = lineEnd + 1;
  }

  return partCount;
}

/**
 * Parses a raw RFC 5322 email buffer using bounded `postal-mime` settings and
 * extracts QRIS settlement fields, returning `null` for silent drops.
 */
export async function parseSettlementEmail(
  rawBuffer: ArrayBuffer,
  senderDomain: string,
  receivedAtEpoch?: number,
): Promise<SettlementWebhookPayload | null> {
  const normalizedDomain = senderDomain.trim().toLowerCase();
  if (!normalizedDomain) {
    logParseDrop("missing_sender_domain", "unknown");
    return null;
  }

  if (!(rawBuffer instanceof ArrayBuffer) || rawBuffer.byteLength <= 0 || rawBuffer.byteLength > MAX_EMAIL_BYTES) {
    logParseDrop("invalid_buffer_size", normalizedDomain, {
      byte_length: rawBuffer instanceof ArrayBuffer ? rawBuffer.byteLength : -1,
    });
    return null;
  }

  const rawPartCount = countRawMimeParts(rawBuffer);
  if (rawPartCount > MAX_PART_COUNT) {
    logParseDrop("max_part_count_exceeded", normalizedDomain, { part_count: rawPartCount });
    return null;
  }

  let parsed: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    parsed = await PostalMime.parse(rawBuffer, {
      maxNestingDepth: MAX_NESTING_DEPTH,
      maxHeadersSize: MAX_HEADERS_SIZE,
    });
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "PARSE_ERROR";
    logParseDrop("postal_mime_error", normalizedDomain, { code });
    return null;
  }

  const partCount =
    (parsed.attachments?.length ?? 0) + (parsed.text ? 1 : 0) + (parsed.html ? 1 : 0);
  if (partCount > MAX_PART_COUNT) {
    logParseDrop("max_part_count_exceeded", normalizedDomain, { part_count: partCount });
    return null;
  }

  const forwardedAddressCount = countAddresses([
    parsed.to,
    parsed.cc,
    parsed.bcc,
    parsed.replyTo,
  ]);
  if (forwardedAddressCount > MAX_FORWARDED_ADDRESSES) {
    logParseDrop("max_forwarded_addresses_exceeded", normalizedDomain, {
      address_count: forwardedAddressCount,
    });
    return null;
  }

  const plainText = parsed.text ?? "";
  const htmlText = parsed.html ? stripHtmlTags(parsed.html) : "";

  const amountPaid =
    extractAmountFromText(plainText) ?? extractAmountFromText(htmlText);
  const settlementRefId =
    extractRefFromText(plainText) ??
    extractRefFromText(htmlText) ??
    extractRefFromText(parsed.subject ?? "");

  if (amountPaid === null || !settlementRefId) {
    logParseDrop("missing_settlement_fields", normalizedDomain);
    return null;
  }

  const epoch =
    typeof receivedAtEpoch === "number" &&
    Number.isSafeInteger(receivedAtEpoch) &&
    receivedAtEpoch > 0
      ? receivedAtEpoch
      : Math.floor(Date.now() / 1000);

  return {
    settlement_ref_id: settlementRefId,
    amount_paid: amountPaid,
    sender_domain: normalizedDomain,
    received_at_epoch: epoch,
  };
}
