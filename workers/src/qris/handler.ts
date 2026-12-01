import { mutateStaticQrisToDynamic, QrisValidationError } from "./tlv";

export interface QrisEnv {
  SETTLEMENT_SECRET: string;
}

type ProblemCode =
  | "RKB_UNAUTHORIZED"
  | "RKB_INVALID_QRIS_CRC"
  | "RKB_INVALID_CURRENCY"
  | "RKB_INVALID_AMOUNT"
  | "RKB_MALFORMED_TLV"
  | "RKB_NOT_FOUND"
  | "RKB_METHOD_NOT_ALLOWED"
  | "RKB_INTERNAL_ERROR";

interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly code: ProblemCode;
  readonly traceId: string;
}

interface WorkersSubtleCrypto extends SubtleCrypto {
  timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
}

const QRIS_TTL_SECONDS = 1800;
const MAX_QRIS_BODY_BYTES = 16 * 1024;
const ALLOWED_REQUEST_KEYS = new Set(["staticQris", "totalTagihanIdr", "orderId"]);
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function problemResponse(
  status: number,
  code: ProblemCode,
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
      ...extraHeaders,
    },
  });
}

function logQrisEvent(
  traceId: string,
  orderId: string | null,
  status: number,
  startMs: number,
): void {
  const latencyMs = Math.round((performance.now() - startMs) * 100) / 100;
  console.log(JSON.stringify({ event: "qris_generate", traceId, orderId, status, latencyMs }));
}

async function verifySettlementSecret(
  providedHeader: string | null,
  expectedSecret: string | undefined,
): Promise<boolean> {
  const provided = providedHeader ?? "";
  const expected = expectedSecret ?? "";

  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", utf8Encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", utf8Encoder.encode(expected)),
  ]);

  const subtle = crypto.subtle as WorkersSubtleCrypto;
  const digestsEqual = subtle.timingSafeEqual(providedDigest, expectedDigest);
  return provided.length > 0 && expected.length > 0 && digestsEqual;
}

function parseGenerateBody(raw: unknown): {
  staticQris: string;
  totalTagihanIdr: number;
  orderId: string | null;
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new QrisValidationError("RKB_MALFORMED_TLV", "Request body must be a JSON object");
  }

  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      throw new QrisValidationError("RKB_MALFORMED_TLV", `Unknown request property '${key}'`);
    }
  }

  if (typeof record.staticQris !== "string") {
    throw new QrisValidationError("RKB_MALFORMED_TLV", "staticQris must be a string");
  }

  if (!("totalTagihanIdr" in record)) {
    throw new QrisValidationError("RKB_MALFORMED_TLV", "totalTagihanIdr is required");
  }

  let orderId: string | null = null;
  if ("orderId" in record && record.orderId !== undefined) {
    if (typeof record.orderId !== "string" || record.orderId.length === 0) {
      throw new QrisValidationError("RKB_MALFORMED_TLV", "orderId must be a non-empty string");
    }
    orderId = record.orderId;
  }

  return {
    staticQris: record.staticQris,
    totalTagihanIdr: record.totalTagihanIdr as number,
    orderId,
  };
}

async function readStreamUpTo(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("request_body_too_large").catch(() => {});
        return null;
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
  return combined;
}

async function drainOrCancelBody(request: Request): Promise<void> {
  if (!request.body) return;
  const reader = request.body.getReader();
  let bytesRead = 0;
  try {
    while (bytesRead < 65536) {
      const { done, value } = await reader.read();
      if (done) return;
      bytesRead += value?.byteLength ?? 0;
    }
    await reader.cancel();
  } catch {
    // Ignore stream cancellation errors on early rejection
  }
}

/** Handles HTTP requests for the dynamic EMVCo QRIS Worker (`POST /qris/generate`). */
export async function handleQrisRequest(request: Request, env: QrisEnv): Promise<Response> {
  const startMs = performance.now();
  const traceId = crypto.randomUUID();
  const url = new URL(request.url);

  if (url.pathname !== "/qris/generate") {
    await drainOrCancelBody(request);
    logQrisEvent(traceId, null, 404, startMs);
    return problemResponse(404, "RKB_NOT_FOUND", "Not Found", "Route not found", traceId, {
      Connection: "close",
    });
  }

  if (request.method !== "POST") {
    await drainOrCancelBody(request);
    logQrisEvent(traceId, null, 405, startMs);
    return problemResponse(
      405,
      "RKB_METHOD_NOT_ALLOWED",
      "Method Not Allowed",
      "Only POST is supported on /qris/generate",
      traceId,
      { Allow: "POST", Connection: "close" },
    );
  }

  let orderId: string | null = null;
  try {
    const authorized = await verifySettlementSecret(
      request.headers.get("X-Settlement-Secret"),
      env.SETTLEMENT_SECRET,
    );
    if (!authorized) {
      await drainOrCancelBody(request);
      logQrisEvent(traceId, null, 401, startMs);
      return problemResponse(
        401,
        "RKB_UNAUTHORIZED",
        "Unauthorized",
        "Invalid or missing settlement secret",
        traceId,
        { Connection: "close" },
      );
    }

    const bodyBytes = await readStreamUpTo(request.body, MAX_QRIS_BODY_BYTES);
    if (bodyBytes === null) {
      throw new QrisValidationError("RKB_MALFORMED_TLV", "Request body exceeds 16 KB limit");
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(utf8Decoder.decode(bodyBytes));
    } catch {
      throw new QrisValidationError("RKB_MALFORMED_TLV", "Request body is not valid JSON");
    }

    const parsed = parseGenerateBody(rawJson);
    orderId = parsed.orderId;

    const payload = mutateStaticQrisToDynamic(parsed.staticQris, parsed.totalTagihanIdr);
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + QRIS_TTL_SECONDS;

    logQrisEvent(traceId, orderId, 200, startMs);
    return Response.json(
      {
        payload,
        ttlSeconds: QRIS_TTL_SECONDS,
        issuedAt,
        expiresAt,
      },
      { status: 200 },
    );
  } catch (err) {
    if (err instanceof QrisValidationError) {
      logQrisEvent(traceId, orderId, 400, startMs);
      return problemResponse(400, err.code, "Bad Request", err.message, traceId);
    }

    logQrisEvent(traceId, orderId, 500, startMs);
    return problemResponse(
      500,
      "RKB_INTERNAL_ERROR",
      "Internal Server Error",
      "Unexpected QRIS processing error",
      traceId,
    );
  }
}
