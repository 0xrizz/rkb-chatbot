import { describe, expect, test } from "bun:test";
import type { BotFullInfo, Update } from "grammy/types";
import { createRkbBot, registerBotCommands, registerWebhook } from "../src/bot";
import { loadBotConfig } from "../src/config";
import {
  type RedisStore,
  recordHermesOutcome,
  resolveOrderNominal,
  rotateIdleSessionEpoch,
} from "../src/redis";

const TEST_BOT_INFO: BotFullInfo = {
  id: 123456,
  is_bot: true,
  first_name: "RKB Test Bot",
  username: "rkb_test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_guest_queries: false,
  needs_inline_query_location: false,
  has_topics_enabled: false,
  has_topic_sidebar: false,
  supports_join_request_queries: false,
};

function makeInMemoryRedis(seed: { kv?: Record<string, string>; hashes?: Record<string, Record<string, string>> } = {}) {
  const kv = new Map<string, string>(Object.entries(seed.kv ?? {}));
  const hashes = new Map<string, Map<string, string>>(
    Object.entries(seed.hashes ?? {}).map(([k, v]) => [k, new Map(Object.entries(v))]),
  );
  const ttls = new Map<string, number>();
  const expireCalls: Array<{ key: string; ttlSeconds: number }> = [];

  const store: RedisStore = {
    async get(key) {
      return kv.get(key) ?? null;
    },
    async setNxEx(key, value, ttl) {
      if (kv.has(key)) return null;
      kv.set(key, value);
      ttls.set(key, ttl);
      return "OK";
    },
    async setEx(key, ttl, value) {
      kv.set(key, value);
      ttls.set(key, ttl);
      return "OK";
    },
    async set(key, value) {
      kv.set(key, value);
      return "OK";
    },
    async hget(key, field) {
      return hashes.get(key)?.get(field) ?? null;
    },
    async incr(key) {
      const next = Number(kv.get(key) ?? "0") + 1;
      kv.set(key, String(next));
      return next;
    },
    async del(key) {
      ttls.delete(key);
      return kv.delete(key) ? 1 : 0;
    },
    async expire(key, ttlSeconds) {
      expireCalls.push({ key, ttlSeconds });
      if (!kv.has(key)) return 0;
      ttls.set(key, ttlSeconds);
      return 1;
    },
  };

  return { store, kv, hashes, ttls, expireCalls };
}

function makeConfig(overrides: Record<string, string | undefined> = {}) {
  return loadBotConfig({
    TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
    TELEGRAM_WEBHOOK_SECRET: "super-secret-token",
    TELEGRAM_WEBHOOK_URL: "https://bot.example.com/webhook/tg",
    HERMES_BASE_URL: "http://hermes:8642",
    N8N_BASE_URL: "http://n8n:5678",
    INTERNAL_WEBHOOK_SECRET: "internal-sec",
    SETTLEMENT_SECRET: "settle-sec",
    ADMIN_CHAT_ID: "999001",
    HERMES_TIMEOUT_MS: "1000", // Should be floored to >= 5500
    ...overrides,
  });
}

function makeTextUpdate(updateId: number, chatId: number, text: string): Update {
  const isCommand = text.startsWith("/");
  const cmdLen = isCommand ? (text.includes(" ") ? text.indexOf(" ") : text.length) : 0;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1700000000,
      chat: { id: chatId, type: "private", first_name: "User" },
      from: { id: chatId, is_bot: false, first_name: "User" },
      text,
      ...(isCommand ? { entities: [{ offset: 0, length: cmdLen, type: "bot_command" }] } : {}),
    },
  };
}

function makeCallbackUpdate(updateId: number, chatId: number, data: string): Update {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: chatId, is_bot: false, first_name: "User" },
      chat_instance: "inst-1",
      data,
      message: {
        message_id: updateId - 1,
        date: 1700000000,
        chat: { id: chatId, type: "private", first_name: "User" },
        text: "prev",
      },
    },
  };
}

describe("Bot registration & routing", () => {
  test("registerBotCommands scopes public commands and adds settle for ADMIN_CHAT_ID; registerWebhook sets allowed_updates", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      tgCalls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });

    await registerBotCommands(bot, config.adminChatIds);
    await registerWebhook(bot, config);

    const setMyCommands = tgCalls.filter((c) => c.method === "setMyCommands");
    expect(setMyCommands.length).toBe(2);
    const defaultCmds = (setMyCommands[0].body.commands as Array<{ command: string }>).map((c) => c.command);
    expect(defaultCmds).toEqual(["start", "menu", "order", "status", "batal", "reset_preferensi"]);

    expect(setMyCommands[1].body.scope).toEqual({ type: "chat", chat_id: 999001 });
    const adminCmds = (setMyCommands[1].body.commands as Array<{ command: string }>).map((c) => c.command);
    expect(adminCmds).toContain("settle");

    const setWebhook = tgCalls.find((c) => c.method === "setWebhook");
    expect(setWebhook).toBeDefined();
    expect(setWebhook!.body.url).toBe("https://bot.example.com/webhook/tg");
    expect(setWebhook!.body.allowed_updates).toEqual(["message", "callback_query"]);
    expect(setWebhook!.body.secret_token).toBe("super-secret-token");
  });

  test("registerBotCommands warns and continues when an admin chat_id returns 400 chat not found", async () => {
    const config = makeConfig({ ADMIN_CHAT_ID: "999001,999002" });
    const { store } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      tgCalls.push({ method, body });

      const scope = body.scope as { type?: string; chat_id?: number } | undefined;
      if (method === "setMyCommands" && scope?.chat_id === 999001) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: chat not found" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });

    const warnCalls: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
    try {
      await expect(registerBotCommands(bot, [999001, 999002])).resolves.toBeUndefined();
    } finally {
      console.warn = origWarn;
    }

    expect(warnCalls.length).toBe(1);
    expect(warnCalls[0][0]).toBe("registerBotCommands skipped admin chat scope");
    const warnMeta = warnCalls[0][1] as { chatId: number; error: string };
    expect(warnMeta.chatId).toBe(999001);
    expect(warnMeta.error).toContain("Bad Request: chat not found");
    expect(warnMeta.error).not.toContain("TEST_TOKEN");

    const setMyCommands = tgCalls.filter((c) => c.method === "setMyCommands");
    expect(setMyCommands.length).toBe(3);
    expect(setMyCommands[2].body.scope).toEqual({ type: "chat", chat_id: 999002 });
    const adminCmds = (setMyCommands[2].body.commands as Array<{ command: string }>).map((c) => c.command);
    expect(adminCmds).toContain("settle");
  });

  test("registerBotCommands rejects fast when PUBLIC_COMMANDS returns 401 Unauthorized", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      tgCalls.push({ method, body });

      return new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });

    await expect(registerBotCommands(bot, [999001])).rejects.toThrow("Unauthorized");
    expect(tgCalls.length).toBe(1);
    expect(tgCalls[0].method).toBe("setMyCommands");
    expect(tgCalls[0].body.scope).toBeUndefined();
  });

  test("/menu and callback 'menu' read cache:katalog_kopi and emit active SKUs with <= 64-byte order buttons", async () => {
    const config = makeConfig();
    const catalog = {
      items: [
        { sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur", harga_100g: 35000, status_aktif: true },
        { sku: "RKB-OLD-INACT", nama_produk: "Old Inactive", harga_100g: 30000, status_aktif: false },
      ],
    };
    const { store } = makeInMemoryRedis({ kv: { "cache:katalog_kopi": JSON.stringify(catalog) } });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch: tgFetch });

    await bot.handleUpdate(makeTextUpdate(1, 42, "/menu"));
    await bot.handleUpdate(makeCallbackUpdate(2, 42, "menu"));

    const sent = tgCalls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
    expect(sent.length).toBe(2);
    expect(tgCalls.some((c) => c.method === "editMessageText")).toBe(true);
    for (const msg of sent) {
      expect(String(msg.body.text)).toContain("Argopuro Cikasur");
      expect(String(msg.body.text)).not.toContain("Old Inactive");
      const kb = (msg.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
      for (const btn of kb.flat()) {
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }
      expect(kb.flat().some((b) => b.callback_data === "order:RKB-ARG-CIKAS:0.1")).toBe(true);
    }
    expect(tgCalls.some((c) => c.method === "answerCallbackQuery")).toBe(true);
  });

  test("order:<SKU>:<qty> saves draft:{chatId} with grind_size null, does not call WF-07, and renders grind: buttons", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      downstreamCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true, order_id: body.order_id, nominal_unik: 35012 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    await bot.handleUpdate(makeCallbackUpdate(11, 42, "order:RKB-ARG-CIKAS:0.2"));

    expect(downstreamCalls.length).toBe(0);
    const savedDraft = JSON.parse(kv.get("draft:42") ?? "null");
    expect(savedDraft).toMatchObject({
      sku: "RKB-ARG-CIKAS",
      qty_kg: 0.2,
      grind_size: null,
      brewing_method_confirmed: false,
    });
    const rendered = tgCalls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
    expect(rendered.length).toBe(1);
    const kb = (rendered[0].body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(kb.flat().some((b) => b.callback_data.startsWith("grind:"))).toBe(true);
  });

  test("/order without grind_size saves draft with qty_kg and renders grind: buttons; /order with whole gates on buyer info before WF-07", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      downstreamCalls.push({ url, headers, body });
      return new Response(JSON.stringify({ ok: true, order_id: body.order_id, nominal_unik: 35012 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    await bot.handleUpdate(makeTextUpdate(10, 42, "/order RKB-ARG-CIKAS 0.5"));

    expect(downstreamCalls.length).toBe(0);
    const savedDraft = JSON.parse(kv.get("draft:42") ?? "null");
    expect(savedDraft).toMatchObject({
      sku: "RKB-ARG-CIKAS",
      qty_kg: 0.5,
      grind_size: null,
      brewing_method_confirmed: false,
    });
    const sent = tgCalls.filter((c) => c.method === "sendMessage");
    expect(sent.length).toBe(1);
    expect(String(sent[0].body.text)).toContain("0.5 kg");
    const kb = (sent[0].body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(kb.flat().some((b) => b.callback_data.startsWith("grind:"))).toBe(true);

    // /order with whole does NOT call WF-07 without buyer info; sets checkout_step: "awaiting_name"
    await bot.handleUpdate(makeTextUpdate(11, 42, "/order RKB-ARG-CIKAS 0.2 whole"));
    expect(downstreamCalls.length).toBe(0);
    const wholeDraft = JSON.parse(kv.get("draft:42") ?? "null");
    expect(wholeDraft).toMatchObject({
      sku: "RKB-ARG-CIKAS",
      qty_kg: 0.2,
      grind_size: "Whole Bean",
      checkout_step: "awaiting_name",
    });
  });

  test("sequential /order whole FSM collects name -> email (rejecting invalid/oversized) -> address -> checkout:confirm without calling Hermes", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      downstreamCalls.push({ url, headers, body });
      return new Response(JSON.stringify({ ok: true, order_id: body.order_id, nominal_unik: 35012 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    // 1. /order ... whole -> awaiting_name, 0 WF-07 calls
    await bot.handleUpdate(makeTextUpdate(100, 42, "/order RKB-ARG-CIKAS 0.5 whole"));
    expect(downstreamCalls.length).toBe(0);
    expect(JSON.parse(kv.get("draft:42") ?? "{}").checkout_step).toBe("awaiting_name");

    // Oversized name (> 100 chars) rejected without mutating draft or calling Hermes
    await bot.handleUpdate(makeTextUpdate(101, 42, "A".repeat(101)));
    expect(downstreamCalls.length).toBe(0);
    expect(JSON.parse(kv.get("draft:42") ?? "{}").checkout_step).toBe("awaiting_name");
    expect(JSON.parse(kv.get("draft:42") ?? "{}").customer_name).toBeUndefined();

    // 2. Valid name -> awaiting_email
    await bot.handleUpdate(makeTextUpdate(102, 42, "Siti Aminah"));
    expect(downstreamCalls.length).toBe(0);
    expect(JSON.parse(kv.get("draft:42") ?? "{}")).toMatchObject({
      customer_name: "Siti Aminah",
      checkout_step: "awaiting_email",
    });

    // Invalid email ("not-an-email") and oversized email (> 254) rejected without mutating draft or calling Hermes
    await bot.handleUpdate(makeTextUpdate(103, 42, "not-an-email"));
    await bot.handleUpdate(makeTextUpdate(104, 42, `${"a".repeat(245)}@example.com`));
    expect(downstreamCalls.length).toBe(0);
    expect(JSON.parse(kv.get("draft:42") ?? "{}").checkout_step).toBe("awaiting_email");
    expect(JSON.parse(kv.get("draft:42") ?? "{}").customer_email).toBeUndefined();

    // 3. Valid email -> awaiting_address
    await bot.handleUpdate(makeTextUpdate(105, 42, "siti@kopibanjarsengon.id"));
    expect(downstreamCalls.length).toBe(0);
    expect(JSON.parse(kv.get("draft:42") ?? "{}")).toMatchObject({
      customer_email: "siti@kopibanjarsengon.id",
      checkout_step: "awaiting_address",
    });

    // Oversized address (> 500) rejected
    await bot.handleUpdate(makeTextUpdate(106, 42, "Jl. ".repeat(150)));
    expect(JSON.parse(kv.get("draft:42") ?? "{}").checkout_step).toBe("awaiting_address");

    // 4. Valid address -> awaiting_confirm + renderOrderSummary with checkout:confirm
    await bot.handleUpdate(makeTextUpdate(107, 42, "Jl. Argopuro No. 88, Jember"));
    expect(downstreamCalls.length).toBe(0);
    expect(JSON.parse(kv.get("draft:42") ?? "{}")).toMatchObject({
      shipping_address: "Jl. Argopuro No. 88, Jember",
      checkout_step: "awaiting_confirm",
    });
    const lastSent = tgCalls.filter((c) => c.method === "sendMessage").pop();
    const kb = (lastSent?.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(kb.flat().map((b) => b.callback_data)).toContain("checkout:confirm");

    // 5. checkout:confirm -> sends customer_name, customer_email, shipping_address to WF-07
    await bot.handleUpdate(makeCallbackUpdate(108, 42, "checkout:confirm"));
    expect(downstreamCalls.length).toBe(1);
    expect(downstreamCalls[0].url).toBe("http://n8n:5678/webhook/checkout");
    expect(downstreamCalls[0].body.customer_name).toBe("Siti Aminah");
    expect(downstreamCalls[0].body.customer_email).toBe("siti@kopibanjarsengon.id");
    expect(downstreamCalls[0].body.shipping_address).toBe("Jl. Argopuro No. 88, Jember");
  });

  test("reorder:<orderId> with Whole Bean gates on buyer info instead of calling submitCheckout directly", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "order:ORD-WB:meta": JSON.stringify({
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: 0.5, grind_size: "Whole Bean" }],
        }),
      },
    });
    const downstreamCalls: Array<Record<string, unknown>> = [];
    const tgFetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }))) as unknown as typeof fetch;
    const downstreamFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      downstreamCalls.push(init?.body ? JSON.parse(String(init.body)) : {});
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeCallbackUpdate(109, 42, "reorder:ORD-WB"));

    expect(downstreamCalls.length).toBe(0);
    const saved = JSON.parse(kv.get("draft:42") ?? "null");
    expect(saved).toMatchObject({
      sku: "RKB-ARG-CIKAS",
      qty_kg: 0.5,
      grind_size: "Whole Bean",
      checkout_step: "awaiting_name",
    });
  });

  test("reorder:<orderId> on legacy order:ORD-1:meta without grind_size seeds draft:{chatId} and renders renderOrderSummary", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "order:ORD-1:meta": JSON.stringify({ items: [{ sku: "RKB-ARG-CIKAS", qty_kg: 0.2 }] }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      downstreamCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true, order_id: body.order_id, nominal_unik: 35012 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    await bot.handleUpdate(makeCallbackUpdate(12, 42, "reorder:ORD-1"));

    expect(downstreamCalls.length).toBe(0);
    const savedDraft = JSON.parse(kv.get("draft:42") ?? "null");
    expect(savedDraft).toMatchObject({
      sku: "RKB-ARG-CIKAS",
      qty_kg: 0.2,
      grind_size: null,
      brewing_method_confirmed: false,
    });
    const rendered = tgCalls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
    expect(rendered.length).toBe(1);
    const kb = (rendered[0].body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(kb.flat().some((b) => b.callback_data.startsWith("grind:"))).toBe(true);
  });

  test("checkout:confirm forwards draft.qty_kg, grind_size, and buyer metadata to WF-07 /webhook/checkout", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis({
      kv: {
        "draft:42": JSON.stringify({
          sku: "RKB-ARG-CIKAS",
          tier: "200g",
          qty_kg: 0.5,
          grind_size: "Giling Sedang",
          brewing_method_confirmed: true,
          customer_name: "Budi Santoso",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro No. 12, Jember",
          confirmed: false,
        }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      downstreamCalls.push({ url, headers, body });
      return new Response(JSON.stringify({ ok: true, order_id: body.order_id, nominal_unik: 35012 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    await bot.handleUpdate(makeCallbackUpdate(13, 42, "checkout:confirm"));

    expect(downstreamCalls.length).toBe(1);
    expect(downstreamCalls[0].url).toBe("http://n8n:5678/webhook/checkout");
    expect(downstreamCalls[0].headers["X-Internal-Secret"]).toBe("internal-sec");
    expect(downstreamCalls[0].body.customer_name).toBe("Budi Santoso");
    expect(downstreamCalls[0].body.customer_email).toBe("budi@example.com");
    expect(downstreamCalls[0].body.shipping_address).toBe("Jl. Argopuro No. 12, Jember");
    expect(downstreamCalls[0].body.items).toEqual([
      { sku: "RKB-ARG-CIKAS", qty_kg: "0.5", grind_size: "Giling Sedang" },
    ]);
    expect(await store.get("draft:42")).toBeNull();
    expect(tgCalls.filter((c) => c.method === "sendMessage").length).toBe(0);
  });

  test("checkout:confirm sends busy fallback and preserves draft when WF-07 returns 500", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "draft:42": JSON.stringify({
          sku: "RKB-ARG-CIKAS",
          tier: "200g",
          qty_kg: 0.5,
          grind_size: "Giling Sedang",
          brewing_method_confirmed: true,
          customer_name: "Budi Santoso",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro No. 12, Jember",
          confirmed: false,
        }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;
    const downstreamFetch = (async () =>
      new Response(JSON.stringify({ ok: false }), { status: 500 })) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeCallbackUpdate(14, 42, "checkout:confirm"));

    expect(kv.has("draft:42")).toBe(true);
    expect(
      tgCalls.some((c) => c.method === "sendMessage" && String(c.body.text).includes("checkout sedang sibuk")),
    ).toBe(true);
  });

  test("/status and callback 'status' read session:{chat_id} and order:{id}:status/meta", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis({
      hashes: { "session:42": { order_id: "ORD-77" } },
      kv: {
        "order:ORD-77:status": "AWAITING_PAYMENT",
        "order:ORD-77:meta": JSON.stringify({ nominal_unik: 35077 }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch: tgFetch });

    await bot.handleUpdate(makeTextUpdate(20, 42, "/status"));
    await bot.handleUpdate(makeCallbackUpdate(21, 42, "status"));

    const sent = tgCalls.filter((c) => c.method === "sendMessage");
    expect(sent.length).toBe(2);
    for (const msg of sent) {
      expect(String(msg.body.text)).toContain("ORD-77");
      expect(String(msg.body.text)).toContain("AWAITING_PAYMENT");
    }
  });

  test("/batal and cancel:ORD-1 POST to WF-06 /webhook/cancel-order with X-Internal-Secret", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis({ hashes: { "session:42": { order_id: "ORD-88" } } });
    const downstreamCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const tgFetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }))) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      downstreamCalls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    await bot.handleUpdate(makeTextUpdate(30, 42, "/batal"));
    await bot.handleUpdate(makeCallbackUpdate(31, 42, "cancel:ORD-1"));

    expect(downstreamCalls.length).toBe(2);
    expect(downstreamCalls[0].url).toBe("http://n8n:5678/webhook/cancel-order");
    expect(downstreamCalls[0].headers["X-Internal-Secret"]).toBe("internal-sec");
    expect(downstreamCalls[0].body).toMatchObject({
      order_id: "ORD-88",
      chat_id: 42,
      target_status: "CANCELLED",
      reason: "user_cancelled",
    });

    expect(downstreamCalls[1].body).toMatchObject({
      order_id: "ORD-1",
      chat_id: 42,
      target_status: "CANCELLED",
      reason: "user_cancelled",
      callback_query_id: "cb-31",
    });
  });

  test("/settle ORD-1 invokes WF-04 with X-Settlement-Secret ONLY for ADMIN_CHAT_ID", async () => {
    const config = makeConfig({ ADMIN_CHAT_ID: "999001" });
    const { store } = makeInMemoryRedis({
      kv: { "order:ORD-1:meta": JSON.stringify({ nominal_unik: 35123 }) },
    });
    const downstreamCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      downstreamCalls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      return new Response(JSON.stringify({ ok: true, status: "PAID" }), { status: 200 });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    // Non-admin denied
    await bot.handleUpdate(makeTextUpdate(40, 42, "/settle ORD-1"));
    expect(downstreamCalls.length).toBe(0);
    expect(String(tgCalls[0].body.text).toLowerCase()).toContain("admin");

    // Admin allowed
    await bot.handleUpdate(makeTextUpdate(41, 999001, "/settle ORD-1"));
    expect(downstreamCalls.length).toBe(1);
    expect(downstreamCalls[0].url).toBe("http://n8n:5678/webhook/settlement-matching");
    expect(downstreamCalls[0].headers["X-Settlement-Secret"]).toBe("settle-sec");
    expect(downstreamCalls[0].body).toMatchObject({
      settlement_ref_id: "tg-settle-ORD-1",
      amount_paid: 35123,
      sender_domain: "telegram.admin",
    });
  });

  test("free-text calls Hermes with >= 5500ms timeout, handles 422 EMIT_INLINE_KEYBOARD, and trips circuit breaker after 3 failures", async () => {
    const config = makeConfig();
    expect(config.hermesTimeoutMs).toBeGreaterThanOrEqual(5500);

    const { store, kv } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let hermesCalls = 0;
    let mode: "422_brew" | "fail" = "422_brew";

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      hermesCalls++;
      expect(init?.signal).toBeDefined();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      expect(body.user).toBe("42");
      expect(body.chat_id).toBeUndefined();
      if (mode === "422_brew") {
        return new Response(
          JSON.stringify({
            error: "RKB_VALIDATION_FAILED",
            directive: "EMIT_INLINE_KEYBOARD",
            message: "Pilih ukuran kopi Argopuro:",
          }),
          { status: 422, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("upstream error", { status: 500 });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    // 1. 422 EMIT_INLINE_KEYBOARD emits brew/order buttons and does NOT trip breaker
    await bot.handleUpdate(makeTextUpdate(50, 42, "mau seduh v60"));
    expect(hermesCalls).toBe(1);
    expect(kv.get("cb:state:hermes")).toBeUndefined();
    const firstMsg = tgCalls.filter((c) => c.method === "sendMessage")[0];
    const kb = (firstMsg.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(kb.flat().some((b) => b.callback_data.startsWith("order:"))).toBe(true);

    // 2. 3 consecutive 500 failures trip cb:state:hermes to OPEN
    mode = "fail";
    await bot.handleUpdate(makeTextUpdate(51, 42, "halo 1"));
    await bot.handleUpdate(makeTextUpdate(52, 42, "halo 2"));
    await bot.handleUpdate(makeTextUpdate(53, 42, "halo 3"));
    expect(hermesCalls).toBe(4);
    expect(kv.get("cb:state:hermes")).toBe("OPEN");

    // 3. Subsequent message while OPEN uses Tier-3 fallback without calling Hermes
    await bot.handleUpdate(makeTextUpdate(54, 42, "halo 4"));
    expect(hermesCalls).toBe(4);
    const fallbackMsg = tgCalls[tgCalls.length - 1];
    const fallbackKb = (fallbackMsg.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
      .inline_keyboard;
    expect(fallbackKb.flat().map((b) => b.callback_data)).toContain("menu");
  });

  test("recordHermesOutcome(TRANSIENT_FAILURE, false) increments cb:failures:hermes and calls expire with 300s TTL", async () => {
    const { store, kv, ttls, expireCalls } = makeInMemoryRedis();

    await recordHermesOutcome(store, "TRANSIENT_FAILURE", false);

    expect(kv.get("cb:failures:hermes")).toBe("1");
    expect(expireCalls).toContainEqual({ key: "cb:failures:hermes", ttlSeconds: 300 });
    expect(ttls.get("cb:failures:hermes")).toBe(300);
  });

  test("rotateIdleSessionEpoch increments rkb:epoch:{chatId} from 1 to 2 when rkb:last_active:{chatId} is 90000s old", async () => {
    const nowMs = 1_700_100_000_000;
    const { store, kv, ttls } = makeInMemoryRedis({
      kv: {
        "rkb:epoch:42": "1",
        "rkb:last_active:42": String(nowMs - 90_000 * 1000),
      },
    });

    const epoch = await rotateIdleSessionEpoch(store, 42, nowMs);

    expect(epoch).toBe(2);
    expect(kv.get("rkb:epoch:42")).toBe("2");
    expect(kv.get("rkb:last_active:42")).toBe(String(nowMs));
    expect(ttls.get("rkb:last_active:42")).toBe(604_800);
  });

  test("rotateIdleSessionEpoch preserves rkb:epoch:{chatId} = 1 when rkb:last_active:{chatId} is 3600s old", async () => {
    const nowMs = 1_700_100_000_000;
    const { store, kv, ttls } = makeInMemoryRedis({
      kv: {
        "rkb:epoch:42": "1",
        "rkb:last_active:42": String(nowMs - 3_600 * 1000),
      },
    });

    const epoch = await rotateIdleSessionEpoch(store, 42, nowMs);

    expect(epoch).toBe(1);
    expect(kv.get("rkb:epoch:42")).toBe("1");
    expect(kv.get("rkb:last_active:42")).toBe(String(nowMs));
    expect(ttls.get("rkb:last_active:42")).toBe(604_800);
  });

  test("rotateIdleSessionEpoch does not increment rkb:epoch:{chatId} when rkb:last_active:{chatId} is null or non-numeric", async () => {
    const nowMs = 1_700_100_000_000;

    const absent = makeInMemoryRedis();
    const epochAbsent = await rotateIdleSessionEpoch(absent.store, 99, nowMs);
    expect(epochAbsent).toBe(0);
    expect(absent.kv.get("rkb:epoch:99")).toBeUndefined();
    expect(absent.kv.get("rkb:last_active:99")).toBe(String(nowMs));
    expect(absent.ttls.get("rkb:last_active:99")).toBe(604_800);

    const invalid = makeInMemoryRedis({
      kv: { "rkb:last_active:99": "not-a-number" },
    });
    const epochInvalid = await rotateIdleSessionEpoch(invalid.store, 99, nowMs);
    expect(epochInvalid).toBe(0);
    expect(invalid.kv.get("rkb:epoch:99")).toBeUndefined();
    expect(invalid.kv.get("rkb:last_active:99")).toBe(String(nowMs));
    expect(invalid.ttls.get("rkb:last_active:99")).toBe(604_800);
  });

  test("detail:RKB-ARG-CIKAS dispatches editMessageText before delayed answerCallbackQuery settles and warns on 400 query is too old", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis();
    const events: string[] = [];
    const warnCalls: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };

    try {
      const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        events.push(`${method}:start`);
        if (method === "answerCallbackQuery") {
          await new Promise((r) => setTimeout(r, 30));
          events.push("answerCallbackQuery:settled");
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: "Bad Request: query is too old and response timeout expired or query ID is invalid",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        events.push(`${method}:sent`);
        return new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 1, date: 0, chat: { id: 42, type: "private" }, text: body.text ?? "" },
          }),
        );
      }) as unknown as typeof fetch;

      const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch });
      await bot.handleUpdate(makeCallbackUpdate(200, 42, "detail:RKB-ARG-CIKAS"));
      await new Promise((r) => setTimeout(r, 50));

      expect(events.indexOf("editMessageText:sent")).toBeGreaterThan(-1);
      expect(events.indexOf("answerCallbackQuery:settled")).toBeGreaterThan(-1);
      expect(events.indexOf("editMessageText:sent")).toBeLessThan(events.indexOf("answerCallbackQuery:settled"));
      expect(warnCalls.some((args) => String(args[0]).includes("Ignoring stale callback_query_id"))).toBe(true);
    } finally {
      console.warn = origWarn;
    }
  });

  test("checkout:confirm on WF-07 HTTP 200 clears draft, forwards callback_query_id, and edits message with instant ack", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis({
      kv: {
        "draft:42": JSON.stringify({
          sku: "RKB-ARG-CIKAS",
          tier: "200g",
          qty_kg: 0.2,
          grind_size: "Giling Sedang",
          brewing_method_confirmed: true,
          customer_name: "Siti Aminah",
          customer_email: "siti@example.com",
          shipping_address: "Jl. Kalimantan No. 5, Jember",
          confirmed: false,
        }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      downstreamCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true, order_id: body.order_id }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeCallbackUpdate(201, 42, "checkout:confirm"));

    expect(downstreamCalls.length).toBe(1);
    expect(downstreamCalls[0].body.callback_query_id).toBe("cb-201");
    expect(await store.get("draft:42")).toBeNull();
    const editCalls = tgCalls.filter((c) => c.method === "editMessageText");
    expect(editCalls.some((c) => c.body.text === "⏳ Reservasi stok berhasil, menyiapkan QRIS...")).toBe(true);
  });

  test("resolveOrderNominal reads total_tagihan_idr, falls back to nominal_unik, and rejects invalid nominals", async () => {
    const { store } = makeInMemoryRedis({
      kv: {
        "order:ORD-WF07:meta": JSON.stringify({ total_tagihan_idr: 45123 }),
        "order:ORD-LEGACY:meta": JSON.stringify({ nominal_unik: 35012 }),
        "order:ORD-BOTH:meta": JSON.stringify({ total_tagihan_idr: 55123, nominal_unik: 55000 }),
        "order:ORD-ZERO:meta": JSON.stringify({ total_tagihan_idr: 0 }),
        "order:ORD-NEG:meta": JSON.stringify({ total_tagihan_idr: -500 }),
        "order:ORD-STR:meta": JSON.stringify({ total_tagihan_idr: "35012" }),
        "order:ORD-BADJSON:meta": "{not-json",
      },
    });

    expect(await resolveOrderNominal(store, "ORD-WF07")).toBe(45123);
    expect(await resolveOrderNominal(store, "ORD-LEGACY")).toBe(35012);
    expect(await resolveOrderNominal(store, "ORD-BOTH")).toBe(55123);
    expect(await resolveOrderNominal(store, "ORD-ZERO")).toBeNull();
    expect(await resolveOrderNominal(store, "ORD-NEG")).toBeNull();
    expect(await resolveOrderNominal(store, "ORD-STR")).toBeNull();
    expect(await resolveOrderNominal(store, "ORD-BADJSON")).toBeNull();
    expect(await resolveOrderNominal(store, "ORD-MISSING")).toBeNull();
  });

  test("/settle resolves total_tagihan_idr, rejects non-admin, and logs redacted failures without leaking secrets", async () => {
    const config = makeConfig({ API_SERVER_KEY: "api-key-secret" });
    const { store } = makeInMemoryRedis({
      kv: {
        "order:ORD-WF07:meta": JSON.stringify({ total_tagihan_idr: 45123 }),
        "order:ORD-FAIL:meta": JSON.stringify({ total_tagihan_idr: 45124 }),
        "order:ORD-ACTIVE:status": "PENDING_PAYMENT",
        "draft:42": JSON.stringify({
          sku: "RKB-ARG-CIKAS",
          tier: "200g",
          qty_kg: 0.2,
          grind_size: "Giling Sedang",
          brewing_method_confirmed: true,
          customer_name: "Siti Aminah",
          customer_email: "siti@example.com",
          shipping_address: "Jl. Kalimantan No. 5, Jember",
          confirmed: false,
        }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const infoLogs: unknown[][] = [];
    const errorLogs: unknown[][] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => {
      infoLogs.push(args);
    };
    console.error = (...args: unknown[]) => {
      errorLogs.push(args);
    };

    try {
      const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        tgCalls.push({ method: url.split("/").pop() ?? "", body: init?.body ? JSON.parse(String(init.body)) : {} });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }));
      }) as unknown as typeof fetch;

      let failDownstream = false;
      const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        downstreamCalls.push({ url, body });
        if (failDownstream) {
          return new Response(
            `upstream failed with secret=${config.settlementSecret} token=${config.telegramBotToken} internal=${config.internalWebhookSecret} key=${config.apiServerKey}`,
            { status: 502 },
          );
        }
        return new Response(JSON.stringify({ ok: true, outcome: "paid" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

      // Non-admin (7227123826) is rejected before resolving or invoking WF-04
      await bot.handleUpdate(makeTextUpdate(300, 7227123826, "/settle ORD-WF07"));
      expect(downstreamCalls.length).toBe(0);
      expect(tgCalls.some((c) => String(c.body.text).includes("khusus admin"))).toBe(true);

      // Admin (999001) succeeds with total_tagihan_idr and logs settle_attempted
      await bot.handleUpdate(makeTextUpdate(301, 999001, "/settle ORD-WF07"));
      expect(downstreamCalls.length).toBe(1);
      expect(downstreamCalls[0].body.amount_paid).toBe(45123);
      expect(JSON.stringify(infoLogs)).toContain("settle_attempted");

      // Failure paths emit redacted settle_failed, cancel_failed, checkout_failed
      failDownstream = true;
      await bot.handleUpdate(makeTextUpdate(302, 999001, "/settle ORD-FAIL"));
      await bot.handleUpdate(makeTextUpdate(303, 42, "/batal ORD-ACTIVE"));
      await bot.handleUpdate(makeCallbackUpdate(304, 42, "checkout:confirm"));

      const serializedErrors = JSON.stringify(errorLogs);
      expect(serializedErrors).toContain("settle_failed");
      expect(serializedErrors).toContain("cancel_failed");
      expect(serializedErrors).toContain("checkout_failed");
      expect(serializedErrors).not.toContain(config.settlementSecret);
      expect(serializedErrors).not.toContain(config.telegramBotToken);
      expect(serializedErrors).not.toContain(config.internalWebhookSecret);
      expect(serializedErrors).not.toContain(config.apiServerKey);
      expect(serializedErrors).toContain("[REDACTED]");
    } finally {
      console.log = origLog;
      console.error = origError;
    }
  });
});
