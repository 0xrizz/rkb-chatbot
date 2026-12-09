import type { QaEnvConfig } from "./env";

export type QaErrorCode =
  | "QA_LIVE_GATE_DISABLED"
  | "QA_TG_FLOOD_WAIT"
  | "QA_TG_TIMEOUT"
  | "QA_QRIS_PARSE_FAILED"
  | "QA_WF04_REJECTED"
  | "QA_GMAIL_AUTH_FAILED"
  | "QA_PDF_INVALID"
  | "QA_ASSERTION_FAILED";

/**
 * Structured error for QA harness failures with deterministic error codes.
 */
export class QaError extends Error {
  readonly code: QaErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(code: QaErrorCode, message: string, retryAfterSeconds?: number) {
    super(`[${code}] ${message}`);
    this.name = "QaError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Parse unique QRIS nominal amount (Rp 1.010..1.099) from a bot caption.
 */
export function parseQrisAmountIdr(caption: string): number {
  const match = /Rp\s*1\.?0(\d{2})(?!\d|\.\d)/i.exec(caption);
  if (!match) {
    throw new QaError("QA_QRIS_PARSE_FAILED", "Could not find Rp 1.010..1.099 amount in QRIS caption");
  }
  const amount = 1000 + Number(match[1]);
  if (!Number.isInteger(amount) || amount < 1010 || amount > 1099) {
    throw new QaError("QA_QRIS_PARSE_FAILED", `Parsed QRIS amount ${amount} outside allowed 1010..1099 range`);
  }
  return amount;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Wf04SettlementResponse {
  readonly status?: string;
  readonly code: "RKB_SETTLEMENT_PAID" | "RKB_SETTLEMENT_SILENT_DROP";
  readonly outcome?: string;
  readonly order_id?: string;
}

/**
 * HTTP client for triggering WF-04 settlement-matching webhook.
 */
export class Wf04SettlementClient {
  constructor(
    private readonly config: QaEnvConfig,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  async triggerSettlement(amountIdr: number, refId: string): Promise<{ status: number; body: string }> {
    if (!Number.isInteger(amountIdr) || amountIdr < 1010 || amountIdr > 1099) {
      throw new QaError(
        "QA_QRIS_PARSE_FAILED",
        `Invalid settlement amount ${amountIdr}; expected integer in 1010..1099`,
      );
    }

    const url = `${this.config.n8nBaseUrl.replace(/\/+$/, "")}/webhook/settlement-matching`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-settlement-secret": this.config.settlementSecret,
      },
      body: JSON.stringify({
        amount_paid: amountIdr,
        settlement_ref_id: refId,
        timestamp: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const body = await res.text();
    if (!res.ok) {
      throw new QaError("QA_WF04_REJECTED", `WF-04 webhook returned HTTP ${res.status}`);
    }
    let parsed: Wf04SettlementResponse;
    try {
      parsed = JSON.parse(body) as Wf04SettlementResponse;
    } catch {
      throw new QaError("QA_WF04_REJECTED", "WF-04 webhook returned non-JSON response body");
    }
    if (!parsed || parsed.code !== "RKB_SETTLEMENT_PAID") {
      throw new QaError(
        "QA_WF04_REJECTED",
        `WF-04 webhook rejected settlement with code '${String(parsed?.code ?? "unknown")}'`,
      );
    }
    return { status: res.status, body };
  }
}
