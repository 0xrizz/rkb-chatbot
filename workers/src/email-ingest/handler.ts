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
  readonly canBeForwarded?: boolean;
  setReject(reason: string): void;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
  reply(message: unknown): Promise<unknown>;
}

export interface EmailExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface EmailIngestOptions {
  readonly retryDelaysMs?: readonly number[];
}

export interface EmailIngestEodAuditRecord {
  readonly mode: "eod_audit";
  readonly settlement_ref_id: string;
  readonly amount_paid: number;
  readonly sender_domain: string;
  readonly received_at_epoch: number;
}

export function buildEodAuditRecord(
  payload: SettlementWebhookPayload,
): EmailIngestEodAuditRecord {
  return {
    mode: "eod_audit",
    settlement_ref_id: payload.settlement_ref_id,
    amount_paid: payload.amount_paid,
    sender_domain: payload.sender_domain,
    received_at_epoch: payload.received_at_epoch,
  };
}

const DEFAULT_WEBHOOK_RETRY_DELAYS_MS: readonly number[] = [250, 500];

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

async function readStreamUpTo(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ buffer: ArrayBuffer; exceeded: boolean; bytesRead: number }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("max_email_bytes_exceeded").catch(() => {});
        return { buffer: new ArrayBuffer(0), exceeded: true, bytesRead: totalBytes };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { buffer: combined.buffer, exceeded: false, bytesRead: totalBytes };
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

export interface DispatchSettlementResult {
  readonly ok: boolean;
  readonly webhook_status: number | null;
  readonly attempts: number;
}

export async function dispatchSettlementWebhook(
  env: EmailIngestEnv,
  payload: SettlementWebhookPayload,
  traceId: string,
  options?: EmailIngestOptions,
): Promise<DispatchSettlementResult> {
  const retryDelays = options?.retryDelaysMs ?? DEFAULT_WEBHOOK_RETRY_DELAYS_MS;
  const maxAttempts = retryDelays.length + 1;
  const bodyJson = JSON.stringify(payload);
  let lastStatus: number | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let shouldRetry = false;
    try {
      const response = await fetch(env.SETTLEMENT_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Settlement-Secret": env.SETTLEMENT_SECRET,
        },
        body: bodyJson,
      });
      await response.body?.cancel().catch(() => {});
      lastStatus = response.status;

      const isServerError = response.status >= 500;
      shouldRetry = isServerError && attempt < maxAttempts - 1;

      if (isServerError) {
        console.error(
          JSON.stringify({
            event: "email_ingest_webhook_error",
            traceId,
            settlement_ref_id: payload.settlement_ref_id,
            amount_paid: payload.amount_paid,
            sender_domain: payload.sender_domain,
            webhook_status: response.status,
            attempt: attempt + 1,
            max_attempts: maxAttempts,
            retrying: shouldRetry,
          }),
        );
      } else {
        console.log(
          JSON.stringify({
            event: "email_ingest_dispatched",
            traceId,
            settlement_ref_id: payload.settlement_ref_id,
            amount_paid: payload.amount_paid,
            sender_domain: payload.sender_domain,
            webhook_status: response.status,
            attempt: attempt + 1,
          }),
        );
      }

      if (!shouldRetry) {
        return {
          ok: !isServerError && response.ok,
          webhook_status: response.status,
          attempts: attempt + 1,
        };
      }
    } catch (err) {
      shouldRetry = attempt < maxAttempts - 1;
      console.error(
        JSON.stringify({
          event: "email_ingest_webhook_error",
          traceId,
          settlement_ref_id: payload.settlement_ref_id,
          amount_paid: payload.amount_paid,
          sender_domain: payload.sender_domain,
          attempt: attempt + 1,
          max_attempts: maxAttempts,
          retrying: shouldRetry,
          error: err instanceof Error ? err.message : "webhook_fetch_failed",
        }),
      );
      if (!shouldRetry) {
        return {
          ok: false,
          webhook_status: lastStatus,
          attempts: attempt + 1,
        };
      }
    }

    const delayMs = retryDelays[attempt] ?? 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return {
    ok: false,
    webhook_status: lastStatus,
    attempts: maxAttempts,
  };
}

/**
 * Handles Cloudflare Email Routing inbound settlement messages using SMTP envelope
 * allowlisting, pre-buffer size checks, bounded `postal-mime` parsing, and silent drops.
 */
export async function handleSettlementEmail(
  message: ForwardableEmailMessage,
  env: EmailIngestEnv,
  _ctx: EmailExecutionContext,
  options?: EmailIngestOptions,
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

  let readResult: { buffer: ArrayBuffer; exceeded: boolean; bytesRead: number };
  try {
    readResult = await readStreamUpTo(message.raw, MAX_EMAIL_BYTES);
  } catch (err) {
    logDrop(traceId, "raw_stream_read_error", senderDomain, {
      error: err instanceof Error ? err.message : "stream_error",
    });
    return;
  }

  if (readResult.exceeded || readResult.buffer.byteLength <= 0 || readResult.buffer.byteLength > MAX_EMAIL_BYTES) {
    logDrop(traceId, "actual_size_out_of_bounds", senderDomain, {
      byte_length: readResult.bytesRead,
    });
    return;
  }

  const payload = await parseSettlementEmail(readResult.buffer, senderDomain);
  if (!payload) {
    return;
  }

  const dispatchOutcome = await dispatchSettlementWebhook(env, payload, traceId, options);

  console.log(
    JSON.stringify({
      event: "email_ingest_eod_audit",
      traceId,
      ...buildEodAuditRecord(payload),
      dispatch_ok: dispatchOutcome.ok,
      webhook_status: dispatchOutcome.webhook_status,
      dispatch_attempts: dispatchOutcome.attempts,
    }),
  );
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
