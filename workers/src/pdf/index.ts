import { compileInvoicePdf } from "./compile";
import { sanitizeWinAnsi, validateInvoiceRequest } from "./sanitize";
import type { PdfEnv, ProblemDetails } from "./types";

export { compileInvoicePdf } from "./compile";
export { sanitizeWinAnsi, validateInvoiceRequest, type ValidationResult } from "./sanitize";
export type {
  InvoiceGenerateRequest,
  InvoiceLineItem,
  PdfEnv,
  ProblemDetails,
} from "./types";

interface WorkersSubtleCrypto extends SubtleCrypto {
  timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
}

const MAX_INVOICE_BODY_BYTES = 64 * 1024;
const MAX_DRAIN_BYTES = 256 * 1024;
const TRACE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function resolveTraceId(request: Request): string {
  const header = request.headers.get("X-Trace-Id")?.trim();
  if (header && TRACE_ID_RE.test(header)) {
    return header;
  }
  return crypto.randomUUID();
}

function problemResponse(
  status: number,
  code: `RKB_${string}`,
  title: string,
  detail: string,
  traceId: string,
  extraHeaders?: Record<string, string>,
): Response {
  const body: ProblemDetails = {
    type: `https://rkb.internal/problems/${code.toLowerCase()}`,
    title,
    status,
    detail,
    code,
    traceId,
  };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/problem+json",
      "X-Trace-Id": traceId,
      ...extraHeaders,
    },
  });
}

function logPdfEvent(
  traceId: string,
  orderId: string | null,
  invoiceNumber: string | null,
  byteLength: number,
  status: number,
  startMs: number,
): void {
  const latencyMs = Math.round((performance.now() - startMs) * 100) / 100;
  console.log(
    JSON.stringify({
      event: "invoice_generate",
      traceId,
      orderId,
      invoiceNumber,
      byteLength,
      latencyMs,
      status,
    }),
  );
}

async function verifyBearerSecret(
  authHeader: string | null,
  expectedSecret: string | undefined,
): Promise<boolean> {
  const providedHeader = authHeader ?? "";
  const secret = expectedSecret ?? "";
  const expectedHeader = `Bearer ${secret}`;

  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", utf8Encoder.encode(providedHeader)),
    crypto.subtle.digest("SHA-256", utf8Encoder.encode(expectedHeader)),
  ]);

  const subtle = crypto.subtle as Partial<WorkersSubtleCrypto>;
  let digestsEqual: boolean;
  if (typeof subtle.timingSafeEqual === "function") {
    digestsEqual = subtle.timingSafeEqual(providedDigest, expectedDigest);
  } else {
    const a = new Uint8Array(providedDigest);
    const b = new Uint8Array(expectedDigest);
    let diff = a.byteLength ^ b.byteLength;
    for (let i = 0; i < a.byteLength; i++) {
      diff |= a[i]! ^ b[i]!;
    }
    digestsEqual = diff === 0;
  }

  return (
    providedHeader.startsWith("Bearer ") &&
    providedHeader.length > "Bearer ".length &&
    secret.length > 0 &&
    digestsEqual
  );
}

async function readStreamUpTo(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceeded = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        if (!exceeded) {
          exceeded = true;
          chunks.length = 0;
        }
        if (totalBytes > MAX_DRAIN_BYTES) {
          await reader.cancel("request_body_too_large").catch(() => {});
          return null;
        }
        continue;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (exceeded) {
    return null;
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function drainOrCancelBody(request: Request): Promise<void> {
  if (!request.body) return;
  const reader = request.body.getReader();
  let bytesRead = 0;
  try {
    while (bytesRead < MAX_DRAIN_BYTES) {
      const { done, value } = await reader.read();
      if (done) return;
      bytesRead += value?.byteLength ?? 0;
    }
    await reader.cancel();
  } catch {
    // Ignore stream cancellation errors on early rejection
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors
    }
  }
}

/** Handles HTTP requests for the stateless A4 PDF invoice Worker (`POST /invoice/generate`). */
export async function handleInvoiceRequest(request: Request, env: PdfEnv): Promise<Response> {
  const startMs = performance.now();
  const traceId = resolveTraceId(request);
  const url = new URL(request.url);

  if (url.pathname !== "/invoice/generate") {
    await drainOrCancelBody(request);
    logPdfEvent(traceId, null, null, 0, 404, startMs);
    return problemResponse(404, "RKB_NOT_FOUND", "Not Found", "Route not found", traceId, {
      Connection: "close",
    });
  }

  if (request.method !== "POST") {
    await drainOrCancelBody(request);
    logPdfEvent(traceId, null, null, 0, 405, startMs);
    return problemResponse(
      405,
      "RKB_METHOD_NOT_ALLOWED",
      "Method Not Allowed",
      "Only POST is supported on /invoice/generate",
      traceId,
      { Allow: "POST", Connection: "close" },
    );
  }

  let orderId: string | null = null;
  let invoiceNumber: string | null = null;

  try {
    const authorized = await verifyBearerSecret(
      request.headers.get("Authorization"),
      env.INVOICE_API_SECRET,
    );
    if (!authorized) {
      await drainOrCancelBody(request);
      logPdfEvent(traceId, null, null, 0, 401, startMs);
      return problemResponse(
        401,
        "RKB_UNAUTHORIZED",
        "Unauthorized",
        "Invalid or missing bearer token",
        traceId,
        { Connection: "close" },
      );
    }

    const contentLengthHeader = request.headers.get("Content-Length")?.trim();
    if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
      if (Number(contentLengthHeader) > MAX_INVOICE_BODY_BYTES) {
        await drainOrCancelBody(request);
        logPdfEvent(traceId, null, null, 0, 413, startMs);
        return problemResponse(
          413,
          "RKB_PAYLOAD_TOO_LARGE",
          "Payload Too Large",
          "Request body exceeds 64 KB limit",
          traceId,
        );
      }
    }

    const bodyBytes = await readStreamUpTo(request.body, MAX_INVOICE_BODY_BYTES);
    if (bodyBytes === null) {
      logPdfEvent(traceId, null, null, 0, 413, startMs);
      return problemResponse(
        413,
        "RKB_PAYLOAD_TOO_LARGE",
        "Payload Too Large",
        "Request body exceeds 64 KB limit",
        traceId,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(utf8Decoder.decode(bodyBytes));
    } catch {
      logPdfEvent(traceId, null, null, 0, 400, startMs);
      return problemResponse(
        400,
        "RKB_INVALID_PAYLOAD",
        "Bad Request",
        "Request body is not valid UTF-8 JSON",
        traceId,
      );
    }

    const validation = validateInvoiceRequest(rawJson);
    if (!validation.ok) {
      logPdfEvent(traceId, null, null, 0, 400, startMs);
      return problemResponse(
        400,
        validation.code,
        "Bad Request",
        validation.detail,
        traceId,
      );
    }

    orderId = validation.data.orderId;
    invoiceNumber = validation.data.invoiceNumber;

    const pdfBytes = await compileInvoicePdf(validation.data);
    logPdfEvent(traceId, orderId, invoiceNumber, pdfBytes.byteLength, 200, startMs);

    return new Response(pdfBytes, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(pdfBytes.byteLength),
        "X-Trace-Id": traceId,
      },
    });
  } catch {
    logPdfEvent(traceId, orderId, invoiceNumber, 0, 500, startMs);
    return problemResponse(
      500,
      "RKB_PDF_RENDER_ERROR",
      "Internal Server Error",
      "Unexpected PDF compilation failure",
      traceId,
    );
  }
}

export default {
  async fetch(request: Request, env: PdfEnv): Promise<Response> {
    return handleInvoiceRequest(request, env);
  },
};
