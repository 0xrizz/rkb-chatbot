import type { BotConfig } from "./config";
import type { CheckoutItem } from "./redis";

export type DomainStatus = "OK" | "ORIGIN_REJECTED" | "VALIDATION_FAILED";
export type CanonicalTier = "100g" | "200g" | "1kg";
export type GrindSize = "Whole Bean" | "Giling Kasar" | "Giling Sedang" | "Giling Halus";
export type CheckoutStep =
  | "awaiting_grind"
  | "awaiting_name"
  | "awaiting_email"
  | "awaiting_address"
  | "awaiting_confirm";

export interface MicroCta {
  readonly label: string;
  readonly callback_data: string;
}

export interface RkbUxPayload {
  readonly editInPlace: boolean;
  readonly microCta: readonly MicroCta[];
}

export interface OrderDraft {
  readonly sku: string;
  readonly tier: CanonicalTier;
  readonly qty_kg?: number | null;
  readonly grind_size?: GrindSize | null;
  readonly brewing_method_confirmed: boolean;
  readonly customer_name?: string | null;
  readonly customer_email?: string | null;
  readonly shipping_address?: string | null;
  readonly checkout_step?: CheckoutStep;
  readonly confirmed: boolean;
}

export interface HandoffAdminPayload {
  readonly reason: string;
  readonly summary: string;
  readonly ticket_id?: string | null;
  readonly priority?: "normal" | "high" | "urgent";
}

export interface HermesWireEnvelope {
  readonly reply: string;
  readonly domain_status: DomainStatus;
  readonly rkb_ux: RkbUxPayload | null;
  readonly order_draft: OrderDraft | null;
  readonly handoff_admin?: HandoffAdminPayload | null;
}

export interface CallHermesInput {
  chatId: number;
  sessionVersion: number;
  text: string;
}

const VALID_DOMAIN_STATUSES = new Set<DomainStatus>([
  "OK",
  "ORIGIN_REJECTED",
  "VALIDATION_FAILED",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRkbUx(value: unknown): RkbUxPayload | null {
  if (!isPlainObject(value) || !Array.isArray(value.microCta)) {
    return null;
  }
  const microCta: MicroCta[] = [];
  for (const item of value.microCta) {
    if (isPlainObject(item) && typeof item.label === "string" && typeof item.callback_data === "string") {
      microCta.push({ label: item.label, callback_data: item.callback_data });
    }
  }
  return {
    editInPlace: Boolean(value.editInPlace),
    microCta,
  };
}

function parseOrderDraft(value: unknown): OrderDraft | null {
  if (!isPlainObject(value) || typeof value.sku !== "string" || typeof value.tier !== "string") {
    return null;
  }
  return value as unknown as OrderDraft;
}

function parseHandoffAdmin(value: unknown): HandoffAdminPayload | null {
  if (!isPlainObject(value) || typeof value.reason !== "string" || typeof value.summary !== "string") {
    return null;
  }
  return value as unknown as HandoffAdminPayload;
}

/**
 * Parse Hermes `choices[0].message.content` into a `HermesWireEnvelope` while
 * preserving pre-formatted Telegram HTML verbatim and falling back safely on plain text.
 */
export function parseHermesWireEnvelope(rawContent: string): HermesWireEnvelope {
  const fallback: HermesWireEnvelope = {
    reply: rawContent,
    domain_status: "OK",
    rkb_ux: null,
    order_draft: null,
    handoff_admin: null,
  };

  const trimmed = rawContent.trim();
  const unwrapped = trimmed.startsWith("```")
    ? trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/\s*```$/, "")
    : trimmed;

  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped);
  } catch {
    const firstBrace = unwrapped.indexOf("{");
    const lastBrace = unwrapped.lastIndexOf("}");
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      return fallback;
    }
    try {
      parsed = JSON.parse(unwrapped.slice(firstBrace, lastBrace + 1));
    } catch {
      return fallback;
    }
  }

  if (!isPlainObject(parsed)) {
    return fallback;
  }

  if (typeof parsed.reply !== "string") {
    return fallback;
  }

  const rawStatus = parsed.domain_status;
  const domainStatus: DomainStatus =
    typeof rawStatus === "string" && VALID_DOMAIN_STATUSES.has(rawStatus as DomainStatus)
      ? (rawStatus as DomainStatus)
      : "OK";

  return {
    reply: parsed.reply,
    domain_status: domainStatus,
    rkb_ux: parseRkbUx(parsed.rkb_ux),
    order_draft: parseOrderDraft(parsed.order_draft),
    handoff_admin: parseHandoffAdmin(parsed.handoff_admin),
  };
}

/**
 * Call Hermes `:8642` `/v1/chat/completions` with Bearer auth and session header.
 */
export async function callHermes(
  config: BotConfig,
  input: CallHermesInput,
  fetchFn: typeof fetch = fetch,
): Promise<HermesWireEnvelope> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Hermes-Session-Id": `rkb:tg:${input.chatId}:v${input.sessionVersion}`,
  };
  if (config.apiServerKey) {
    headers.Authorization = `Bearer ${config.apiServerKey}`;
  }

  const res = await fetchFn(`${config.hermesBaseUrl}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      user: String(input.chatId),
      messages: [{ role: "user", content: input.text }],
    }),
    signal: AbortSignal.timeout(config.hermesTimeoutMs),
  });

  if (!res.ok) {
    throw new Error(`Hermes :8642 returned HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    reply?: string;
    choices?: Array<{ message?: { content?: string } }>;
  };
  const rawContent = data.choices?.[0]?.message?.content ?? data.reply ?? "";
  return parseHermesWireEnvelope(rawContent);
}

export interface HermesChatParams {
  chatId: number;
  message: string;
  sessionVersion?: number;
}

export interface HermesChatResult {
  ok: boolean;
  status: number;
  reply?: string;
  error?: string;
  directive?: string;
  message?: string;
}

export async function callHermesChat(
  config: BotConfig,
  params: HermesChatParams,
  fetchFn: typeof fetch = fetch,
): Promise<HermesChatResult> {
  const sessionVersion = params.sessionVersion ?? 0;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Hermes-Session-Id": `rkb:tg:${params.chatId}:v${sessionVersion}`,
  };
  if (config.apiServerKey) {
    headers.Authorization = `Bearer ${config.apiServerKey}`;
  }

  const res = await fetchFn(`${config.hermesBaseUrl}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      user: String(params.chatId),
      messages: [{ role: "user", content: params.message }],
    }),
    signal: AbortSignal.timeout(config.hermesTimeoutMs),
  });

  if (res.status === 422) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      directive?: string;
      message?: string;
    };
    return {
      ok: false,
      status: 422,
      error: body.error,
      directive: body.directive,
      message: body.message,
    };
  }

  if (!res.ok) {
    return { ok: false, status: res.status };
  }

  const data = (await res.json()) as {
    reply?: string;
    choices?: Array<{ message?: { content?: string } }>;
  };
  const reply = data.reply ?? data.choices?.[0]?.message?.content ?? "";
  return { ok: true, status: res.status, reply };
}

export interface Wf07CheckoutPayload {
  order_id: string;
  chat_id: number;
  customer_name: string;
  customer_email: string;
  shipping_address: string;
  items: CheckoutItem[];
  callback_query_id?: string;
}

export async function invokeWf07Checkout(
  config: BotConfig,
  payload: Wf07CheckoutPayload,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  return await fetchFn(`${config.n8nBaseUrl}/webhook/checkout`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Internal-Secret": config.internalWebhookSecret,
    },
    body: JSON.stringify({
      ...payload,
      items: payload.items.map((it) => ({
        sku: it.sku,
        qty_kg: String(it.qty_kg),
        ...(it.grind_size ? { grind_size: it.grind_size } : {}),
      })),
    }),
    signal: AbortSignal.timeout(10000),
  });
}

export interface Wf06CancelPayload {
  order_id: string;
  chat_id: number;
  target_status: "CANCELLED";
  reason: string;
  callback_query_id?: string;
}

export async function invokeWf06Cancel(
  config: BotConfig,
  payload: Wf06CancelPayload,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  return await fetchFn(`${config.n8nBaseUrl}/webhook/cancel-order`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Internal-Secret": config.internalWebhookSecret,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
}

export interface Wf04SettlePayload {
  settlement_ref_id: string;
  amount_paid: number;
  sender_domain: string;
}

export async function invokeWf04Settle(
  config: BotConfig,
  payload: Wf04SettlePayload,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  return await fetchFn(`${config.n8nBaseUrl}/webhook/settlement-matching`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Settlement-Secret": config.settlementSecret,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
}
