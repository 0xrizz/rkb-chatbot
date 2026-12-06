import type { QaEnvConfig } from "./env";
import { QaError, type FetchLike } from "./wf04-client";

export interface GmailPollOptions {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly runStartEpoch?: number;
  readonly orderId?: string;
}

interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { attachmentId?: string };
  parts?: GmailPart[];
}

function matchesOrderId(
  orderId: string | undefined,
  filename: string,
  subject?: string,
  snippet?: string,
): boolean {
  if (!orderId) return true;
  return (
    filename.includes(orderId) ||
    (typeof subject === "string" && subject.includes(orderId)) ||
    (typeof snippet === "string" && snippet.includes(orderId))
  );
}

function findPdfAttachmentId(
  part: GmailPart | undefined,
  opts?: { orderId?: string; subject?: string; snippet?: string },
): string | null {
  if (!part) return null;
  if (
    part.mimeType === "application/pdf" &&
    typeof part.filename === "string" &&
    /^invoice-.*\.pdf$/i.test(part.filename) &&
    typeof part.body?.attachmentId === "string" &&
    matchesOrderId(opts?.orderId, part.filename, opts?.subject, opts?.snippet)
  ) {
    return part.body.attachmentId;
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      const found = findPdfAttachmentId(child, opts);
      if (found) return found;
    }
  }
  return null;
}

function decodeBase64Url(input: string): Buffer {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Minimal Gmail REST API v1 client using OAuth2 refresh tokens and standard fetch().
 */
export class GmailQaClient {
  constructor(
    private readonly config: QaEnvConfig,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  async refreshAccessToken(): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.config.gmailClientId,
      client_secret: this.config.gmailClientSecret,
      refresh_token: this.config.gmailRefreshToken,
      grant_type: "refresh_token",
    });

    const res = await this.fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      throw new QaError("QA_GMAIL_AUTH_FAILED", "Gmail OAuth2 token refresh failed; re-run auth-setup.ts");
    }

    const data = (await res.json()) as { access_token?: unknown };
    if (typeof data.access_token !== "string" || !data.access_token) {
      throw new QaError("QA_GMAIL_AUTH_FAILED", "Gmail OAuth2 token refresh failed; re-run auth-setup.ts");
    }
    return data.access_token;
  }

  async pollPdfAttachment(opts?: GmailPollOptions): Promise<Buffer> {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const pollIntervalMs = opts?.pollIntervalMs ?? 2_000;
    const runStartEpoch = opts?.runStartEpoch ?? Math.floor(Date.now() / 1000) - 60;
    const token = await this.refreshAccessToken();
    const authHeaders = { Authorization: `Bearer ${token}` };
    const query = encodeURIComponent(`from:${this.config.gmailFromFilter} after:${runStartEpoch}`);
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=5`;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const listRes = await this.fetchFn(listUrl, {
        headers: authHeaders,
        signal: AbortSignal.timeout(10_000),
      });

      if (listRes.ok) {
        const listData = (await listRes.json()) as { messages?: Array<{ id?: string }> };
        for (const item of listData.messages ?? []) {
          if (!item.id) continue;
          const msgUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}`;
          const msgRes = await this.fetchFn(msgUrl, {
            headers: authHeaders,
            signal: AbortSignal.timeout(10_000),
          });
          if (!msgRes.ok) continue;

          const msgData = (await msgRes.json()) as { snippet?: string; payload?: GmailPart };
          const subject = msgData.payload?.headers?.find(
            (h) => h.name?.toLowerCase() === "subject",
          )?.value;
          const attachmentId = findPdfAttachmentId(msgData.payload, {
            orderId: opts?.orderId,
            subject,
            snippet: msgData.snippet,
          });
          if (!attachmentId) continue;

          const attUrl = `${msgUrl}/attachments/${encodeURIComponent(attachmentId)}`;
          const attRes = await this.fetchFn(attUrl, {
            headers: authHeaders,
            signal: AbortSignal.timeout(10_000),
          });
          if (!attRes.ok) {
            continue;
          }

          const attData = (await attRes.json()) as { data?: unknown };
          if (typeof attData.data !== "string") {
            continue;
          }

          const pdfBuf = decodeBase64Url(attData.data);
          if (pdfBuf.subarray(0, 5).toString("utf8") !== "%PDF-") {
            continue;
          }
          return pdfBuf;
        }
      }

      if (Date.now() + pollIntervalMs > deadline) {
        break;
      }
      await sleep(pollIntervalMs);
    }

    throw new QaError("QA_PDF_INVALID", `Timed out after ${timeoutMs}ms waiting for Gmail PDF attachment`);
  }
}
