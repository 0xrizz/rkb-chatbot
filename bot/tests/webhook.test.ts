import { describe, expect, test } from "bun:test";
import type { BotFullInfo } from "grammy/types";
import { createRkbBot } from "../src/bot";
import { loadBotConfig } from "../src/config";
import type { RedisStore } from "../src/redis";
import { createWebhookHandler, resolveBotMode } from "../src/server";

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

function makeConfig(overrides: Record<string, string | undefined> = {}) {
  return loadBotConfig({
    TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
    TELEGRAM_WEBHOOK_SECRET: "super-secret-token",
    TELEGRAM_WEBHOOK_URL: "https://bot.example.com/webhook/tg",
    ADMIN_CHAT_ID: "999001",
    INTERNAL_WEBHOOK_SECRET: "internal-sec",
    SETTLEMENT_SECRET: "settle-sec",
    ...overrides,
  });
}

function makeMockRedis(opts: { setNxExResult?: string | null; throwOnSetNxEx?: boolean } = {}) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const store: RedisStore = {
    async get() {
      return null;
    },
    async setNxEx(key, value, ttl) {
      calls.push({ op: "setNxEx", args: [key, value, ttl] });
      if (opts.throwOnSetNxEx) {
        throw new Error("Redis connection refused");
      }
      return opts.setNxExResult !== undefined ? opts.setNxExResult : "OK";
    },
    async setEx() {
      return "OK";
    },
    async set() {
      return "OK";
    },
    async hget() {
      return null;
    },
    async incr() {
      return 1;
    },
    async del() {
      return 1;
    },
    async expire() {
      return 1;
    },
  };
  return { store, calls };
}

describe("POST /webhook/tg", () => {
  test("rejects missing, empty, or mismatched X-Telegram-Bot-Api-Secret-Token with 401 before Redis or Telegram", async () => {
    const config = makeConfig();
    const { store, calls: redisCalls } = makeMockRedis();
    let tgCalls = 0;
    const tgFetch = (async () => {
      tgCalls++;
      return new Response(JSON.stringify({ ok: true, result: true }));
    }) as unknown as typeof fetch;

    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });
    const handler = createWebhookHandler({ bot, redis: store, config });

    const body = JSON.stringify({ update_id: 1001, message: { message_id: 1, date: 0, chat: { id: 42, type: "private" }, text: "/start" } });

    for (const secretHeader of [null, "", "wrong", "super-secret-token-extra"]) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (secretHeader !== null) {
        headers["X-Telegram-Bot-Api-Secret-Token"] = secretHeader;
      }
      const res = await handler(
        new Request("http://localhost:3000/webhook/tg", { method: "POST", headers, body }),
      );
      expect(res.status).toBe(401);
    }

    // Also reject when configured TELEGRAM_WEBHOOK_SECRET is empty
    const emptySecretConfig = makeConfig({ TELEGRAM_WEBHOOK_SECRET: "" });
    const emptyHandler = createWebhookHandler({ bot, redis: store, config: emptySecretConfig });
    const emptyRes = await emptyHandler(
      new Request("http://localhost:3000/webhook/tg", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "" },
        body,
      }),
    );
    expect(emptyRes.status).toBe(401);

    expect(redisCalls.length).toBe(0);
    expect(tgCalls).toBe(0);
  });

  test("valid secret + fresh /start acquires idemp:tg:{update_id}, returns fast 200, and replies with menu keyboard", async () => {
    const config = makeConfig();
    const { store, calls: redisCalls } = makeMockRedis({ setNxExResult: "OK" });
    const tgRequests: Array<{ url: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      tgRequests.push({ url, body: parsed });
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 77, date: 1, chat: { id: 42, type: "private" }, text: "ok" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });

    const pending: Promise<void>[] = [];
    const handler = createWebhookHandler({
      bot,
      redis: store,
      config,
      onDispatch: (p) => pending.push(p),
    });

    const update = {
      update_id: 9001,
      message: {
        message_id: 1,
        date: 1700000000,
        chat: { id: 42, type: "private" },
        from: { id: 42, is_bot: false, first_name: "Riz" },
        text: "/start",
        entities: [{ offset: 0, length: 6, type: "bot_command" }],
      },
    };

    const t0 = performance.now();
    const res = await handler(
      new Request("http://localhost:3000/webhook/tg", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "super-secret-token",
        },
        body: JSON.stringify(update),
      }),
    );
    const elapsedMs = performance.now() - t0;

    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(50);
    expect(await res.json()).toEqual({ ok: true, status: "accepted", update_id: 9001 });
    expect(redisCalls).toEqual([{ op: "setNxEx", args: ["idemp:tg:9001", "1", 900] }]);

    await Promise.all(pending);
    expect(tgRequests.length).toBeGreaterThanOrEqual(1);
    const sendMsg = tgRequests.find((r) => r.url.endsWith("/sendMessage"));
    expect(sendMsg).toBeDefined();
    expect(sendMsg!.body.parse_mode).toBe("HTML");
    const keyboard = (sendMsg!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
      .inline_keyboard;
    const flatCallbacks = keyboard.flat().map((b) => b.callback_data);
    expect(flatCallbacks).toContain("menu");
    expect(flatCallbacks).toContain("order:RKB-ARG-CIKAS:0.1");
    expect(flatCallbacks).toContain("status");
  });

  test("duplicate update_id returns 200 duplicate without calling bot.handleUpdate", async () => {
    const config = makeConfig();
    const { store } = makeMockRedis({ setNxExResult: null });
    let dispatched = 0;
    const tgFetch = (async () => new Response(JSON.stringify({ ok: true, result: true }))) as unknown as typeof fetch;

    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });
    const handler = createWebhookHandler({
      bot,
      redis: store,
      config,
      onDispatch: () => {
        dispatched++;
      },
    });

    const res = await handler(
      new Request("http://localhost:3000/webhook/tg", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "super-secret-token",
        },
        body: JSON.stringify({
          update_id: 9002,
          message: { message_id: 1, date: 0, chat: { id: 42, type: "private" }, text: "/start" },
        }),
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, status: "duplicate", update_id: 9002 });
    expect(dispatched).toBe(0);
  });

  test("returns 503 when Redis idempotency check fails", async () => {
    const config = makeConfig();
    const { store } = makeMockRedis({ throwOnSetNxEx: true });
    const tgFetch = (async () => new Response(JSON.stringify({ ok: true, result: true }))) as unknown as typeof fetch;

    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });
    const handler = createWebhookHandler({ bot, redis: store, config });

    const res = await handler(
      new Request("http://localhost:3000/webhook/tg", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "super-secret-token",
        },
        body: JSON.stringify({
          update_id: 9003,
          message: { message_id: 1, date: 0, chat: { id: 42, type: "private" }, text: "/start" },
        }),
      }),
    );

    expect(res.status).toBe(503);
  });
});

describe("resolveBotMode", () => {
  test("defaults to webhook when TELEGRAM_WEBHOOK_URL is non-empty and polling when empty", () => {
    expect(resolveBotMode(undefined, "https://bot.example.com/webhook/tg")).toBe("webhook");
    expect(resolveBotMode("", "https://bot.example.com/webhook/tg")).toBe("webhook");
    expect(resolveBotMode("   ", "https://bot.example.com/webhook/tg")).toBe("webhook");
    expect(resolveBotMode(undefined, "")).toBe("polling");
    expect(resolveBotMode(undefined, "   ")).toBe("polling");
    expect(resolveBotMode("", "")).toBe("polling");
  });

  test("respects explicit polling or webhook case-insensitively and trimmed", () => {
    expect(resolveBotMode("polling", "https://bot.example.com/webhook/tg")).toBe("polling");
    expect(resolveBotMode("  POLLING ", "https://bot.example.com/webhook/tg")).toBe("polling");
    expect(resolveBotMode("webhook", "")).toBe("webhook");
    expect(resolveBotMode(" WeBhOoK ", "")).toBe("webhook");
  });

  test("throws on invalid mode", () => {
    expect(() => resolveBotMode("long-polling", "")).toThrow();
    expect(() => resolveBotMode("grpc", "https://bot.example.com/webhook/tg")).toThrow();
  });
});

describe("GET /health", () => {
  test("returns 200 with ok, service, and mode for both polling and webhook", async () => {
    const config = makeConfig();
    const { store } = makeMockRedis();
    const tgFetch = (async () => new Response(JSON.stringify({ ok: true, result: true }))) as unknown as typeof fetch;
    const bot = createRkbBot({
      config,
      redis: store,
      botInfo: TEST_BOT_INFO,
      tgFetch,
      downstreamFetch: tgFetch,
    });

    for (const mode of ["polling", "webhook"] as const) {
      const handler = createWebhookHandler({ bot, redis: store, config, mode });
      const res = await handler(new Request("http://localhost:3000/health", { method: "GET" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, service: "rkb-bot", mode });
    }
  });
});
