import { MAX_EMAIL_BYTES, parseSettlementEmail, type SettlementWebhookPayload } from "./parser";

export interface EmailIngestEnv {
  readonly ALLOWED_SENDER_DOMAINS: string;
  readonly SETTLEMENT_WEBHOOK_URL: string;
  readonly SETTLEMENT_SECRET: string;
}

export interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  readonly canBeForwarded: boolean;
  setReject(reason: string): void;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
  reply(message: unknown): Promise<unknown>;
}

export interface EmailExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

function parseAllowedDomains(rawDomains: string | undefined): Set<string> {
  return new Set(
    (rawDomains ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0),
  );
}

function extractEnvelopeDomain(envelopeFrom: string): string | null {
  if (typeof envelopeFrom !== "string") return null;
  const trimmed = envelopeFrom.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) {
    return null;
  }
  const domain = trimmed.slice(atIndex + 1).trim().toLowerCase();
  if (!domain || /[\s<>]/.test(domain)) {
    return null;
  }
  return domain;
}

async function cancelUnreadStream(raw: ReadableStream<Uint8Array> | undefined): Promise<void> {
  if (!raw || raw.locked || typeof raw.cancel !== "function") {
    return;
  }
  try {
    await raw.cancel("silent_drop");
  } catch {
    // Ignore stream cancellation errors on silent drop
  }
}

function logDrop(
  traceId: string,
  reason: string,
  senderDomain: string,
  extra: Record<string, string | number> = {},
): void {
  console.log(
    JSON.stringify({
      event: "email_ingest_dropped",
      traceId,
      reason,
      sender_domain: senderDomain,
      ...extra,
    }),
  );
}

async function dispatchSettlementWebhook(
  env: EmailIngestEnv,
  payload: SettlementWebhookPayload,
  traceId: string,
): Promise<void> {
  try {
    const response = await fetch(env.SETTLEMENT_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Settlement-Secret": env.SETTLEMENT_SECRET,
      },
      body: JSON.stringify(payload),
    });
    console.log(
      JSON.stringify({
        event: "email_ingest_dispatched",
        traceId,
        settlement_ref_id: payload.settlement_ref_id,
        amount_paid: payload.amount_paid,
        sender_domain: payload.sender_domain,
        webhook_status: response.status,
      }),
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "email_ingest_webhook_error",
        traceId,
        settlement_ref_id: payload.settlement_ref_id,
        amount_paid: payload.amount_paid,
        sender_domain: payload.sender_domain,
        error: err instanceof Error ? err.message : "webhook_fetch_failed",
      }),
    );
  }
}

/**
 * Handles Cloudflare Email Routing inbound settlement messages using SMTP envelope
 * allowlisting, pre-buffer size checks, bounded `postal-mime` parsing, and silent drops.
 */
export async function handleSettlementEmail(
  message: ForwardableEmailMessage,
  env: EmailIngestEnv,
  ctx: EmailExecutionContext,
): Promise<void> {
  const traceId = crypto.randomUUID();
  const senderDomain = extractEnvelopeDomain(message.from);
  const allowedDomains = parseAllowedDomains(env.ALLOWED_SENDER_DOMAINS);

  if (!senderDomain || !allowedDomains.has(senderDomain)) {
    await cancelUnreadStream(message.raw);
    logDrop(traceId, "unauthorized_sender_domain", senderDomain ?? "malformed");
    return;
  }

  if (
    !Number.isFinite(message.rawSize) ||
    message.rawSize <= 0 ||
    message.rawSize > MAX_EMAIL_BYTES
  ) {
    await cancelUnreadStream(message.raw);
    logDrop(traceId, "invalid_raw_size", senderDomain, { raw_size: message.rawSize });
    return;
  }

  let rawBuffer: ArrayBuffer;
  try {
    rawBuffer = await new Response(message.raw).arrayBuffer();
  } catch (err) {
    logDrop(traceId, "raw_stream_read_error", senderDomain, {
      error: err instanceof Error ? err.message : "stream_error",
    });
    return;
  }

  if (rawBuffer.byteLength <= 0 || rawBuffer.byteLength > MAX_EMAIL_BYTES) {
    logDrop(traceId, "actual_size_out_of_bounds", senderDomain, {
      byte_length: rawBuffer.byteLength,
    });
    return;
  }

  const payload = await parseSettlementEmail(rawBuffer, senderDomain);
  if (!payload) {
    return;
  }

  ctx.waitUntil(dispatchSettlementWebhook(env, payload, traceId));
}

export default {
  async email(
    message: ForwardableEmailMessage,
    env: EmailIngestEnv,
    ctx: EmailExecutionContext,
  ): Promise<void> {
    await handleSettlementEmail(message, env, ctx);
  },
};
