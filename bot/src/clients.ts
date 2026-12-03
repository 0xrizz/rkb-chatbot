import type { BotConfig } from "./config";
import type { CheckoutItem } from "./redis";

export interface HermesChatParams {
  chatId: number;
  message: string;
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
  const res = await fetchFn(`${config.hermesBaseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
      items: payload.items.map((it) => ({ sku: it.sku, qty_kg: String(it.qty_kg) })),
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
