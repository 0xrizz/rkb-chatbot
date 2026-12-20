import { describe, expect, test } from "bun:test";
import type { BotFullInfo, Update } from "grammy/types";
import { createRkbBot } from "../src/bot";
import type { OrderDraft } from "../src/clients";
import { loadBotConfig } from "../src/config";
import type { RedisStore } from "../src/redis";
import {
  isCheckoutAllowed,
  nextMissingStep,
  renderAdminHandoffCard,
  renderBrewGuide,
  renderCatalogMenu,
  renderOrderSummary,
  renderProductDetail,
} from "../src/templates";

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

function makeInMemoryRedis(
  seed: { kv?: Record<string, string>; hashes?: Record<string, Record<string, string>> } = {},
  onOp?: (op: string, key: string, ttl?: number) => void,
) {
  const kv = new Map<string, string>(Object.entries(seed.kv ?? {}));
  const hashes = new Map<string, Map<string, string>>(
    Object.entries(seed.hashes ?? {}).map(([k, v]) => [k, new Map(Object.entries(v))]),
  );

  const store: RedisStore = {
    async get(key) {
      onOp?.("get", key);
      return kv.get(key) ?? null;
    },
    async setNxEx(key, value, _ttl) {
      onOp?.("setNxEx", key);
      if (kv.has(key)) return null;
      kv.set(key, value);
      return "OK";
    },
    async setEx(key, _ttl, value) {
      onOp?.("setEx", key);
      kv.set(key, value);
      return "OK";
    },
    async set(key, value) {
      onOp?.("set", key);
      kv.set(key, value);
      return "OK";
    },
    async hget(key, field) {
      onOp?.("hget", key);
      return hashes.get(key)?.get(field) ?? null;
    },
    async incr(key) {
      onOp?.("incr", key);
      const next = Number(kv.get(key) ?? "0") + 1;
      kv.set(key, String(next));
      return next;
    },
    async del(key) {
      onOp?.("del", key);
      return kv.delete(key) ? 1 : 0;
    },
    async expire(key, ttl) {
      onOp?.("expire", key, ttl);
      return kv.has(key) ? 1 : 0;
    },
  };

  return { store, kv, hashes };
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
    HERMES_TIMEOUT_MS: "45000",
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

describe("UI Templates (bot/src/templates.ts)", () => {
  test("renderProductDetail uses harga_100g_idr, live stock, escapes HTML, and enforces <= 64-byte callbacks", () => {
    const { html, keyboard } = renderProductDetail({
      sku: "RKB-ARG-CIKAS",
      nama_produk: "Argopuro <Cikasur> & Honey",
      harga_100g_idr: 45000,
      stockKg: 5,
    });
    expect(html).toContain("45.000");
    expect(html).toContain("5");
    expect(html).toContain("Argopuro &lt;Cikasur&gt; &amp; Honey");
    for (const row of keyboard.inline_keyboard) {
      for (const btn of row) {
        if ("callback_data" in btn && btn.callback_data) {
          expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
        }
      }
    }
  });

  test("renderCatalogMenu omits >64-byte callbacks without throwing RangeError", () => {
    const hugeSku = "SKU-".repeat(20);
    const { html, keyboard } = renderCatalogMenu([
      {
        sku: "RKB-ARG-CIKAS",
        nama_produk: "Argopuro Cikasur",
        harga_100g_idr: 45000,
        stockKg: 5,
        status_aktif: true,
      },
      {
        sku: hugeSku,
        nama_produk: "Too Long SKU",
        harga_100g_idr: 50000,
        stockKg: 2,
        status_aktif: true,
      },
    ]);
    expect(html).toContain("Argopuro Cikasur");
    const allData = keyboard.inline_keyboard
      .flat()
      .map((b) => ("callback_data" in b ? b.callback_data : ""))
      .filter(Boolean);
    expect(allData).toContain("detail:RKB-ARG-CIKAS");
    expect(allData).toContain("order:RKB-ARG-CIKAS:0.1");
    for (const d of allData) {
      expect(Buffer.byteLength(d, "utf8")).toBeLessThanOrEqual(64);
    }
  });

  test("renderBrewGuide escapes dynamic fields and keeps <= 64-byte callbacks", () => {
    const { html, keyboard } = renderBrewGuide({
      sku: "RKB-ARG-CIKAS",
      nama_produk: "Argopuro <V60>",
    });
    expect(html).toContain("Argopuro &lt;V60&gt;");
    for (const btn of keyboard.inline_keyboard.flat()) {
      if ("callback_data" in btn && btn.callback_data) {
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }
    }
  });

  test("isCheckoutAllowed & renderOrderSummary enforce buyer info and escape HTML", () => {
    const unconfirmedGround: OrderDraft = {
      sku: "RKB-ARG-CIKAS",
      tier: "200g",
      grind_size: "Giling Sedang",
      brewing_method_confirmed: false,
      customer_name: "Budi Santoso",
      customer_email: "budi@example.com",
      shipping_address: "Jl. Argopuro No. 12, Jember",
      confirmed: false,
    };
    expect(isCheckoutAllowed(unconfirmedGround)).toBe(false);
    const { keyboard: kb1 } = renderOrderSummary(unconfirmedGround);
    const data1 = kb1.inline_keyboard.flat().map((b) => ("callback_data" in b ? b.callback_data : ""));
    expect(data1).toContain("brew_confirm:true");
    expect(data1).not.toContain("checkout:confirm");

    const wholeBeanMissingBuyer: OrderDraft = {
      sku: "RKB-ARG-CIKAS",
      tier: "200g",
      grind_size: "Whole Bean",
      brewing_method_confirmed: false,
      confirmed: false,
    };
    expect(isCheckoutAllowed(wholeBeanMissingBuyer)).toBe(false);
    const { keyboard: kbMissing } = renderOrderSummary(wholeBeanMissingBuyer);
    const dataMissing = kbMissing.inline_keyboard.flat().map((b) => ("callback_data" in b ? b.callback_data : ""));
    expect(dataMissing).not.toContain("checkout:confirm");

    const invalidEmailDraft: OrderDraft = {
      ...wholeBeanMissingBuyer,
      customer_name: "Budi",
      customer_email: "not-an-email",
      shipping_address: "Jl. Merdeka 10",
    };
    expect(isCheckoutAllowed(invalidEmailDraft)).toBe(false);

    const prefilledNameDraft: OrderDraft = {
      sku: "RKB-ARG-CIKAS",
      tier: "200g",
      grind_size: "Whole Bean",
      brewing_method_confirmed: false,
      customer_name: "Budi",
      confirmed: false,
    };
    expect(nextMissingStep(prefilledNameDraft)).toBe("awaiting_email");

    const completeWholeBean: OrderDraft = {
      sku: "RKB-ARG-CIKAS",
      tier: "200g",
      grind_size: "Whole Bean",
      brewing_method_confirmed: false,
      customer_name: "Budi <script>alert(1)</script>",
      customer_email: "budi@example.com",
      shipping_address: "Jl. Argopuro & Co <b>12</b>",
      confirmed: false,
    };
    expect(isCheckoutAllowed(completeWholeBean)).toBe(true);
    const { html: html2, keyboard: kb2 } = renderOrderSummary(completeWholeBean);
    const data2 = kb2.inline_keyboard.flat().map((b) => ("callback_data" in b ? b.callback_data : ""));
    expect(data2).toContain("checkout:confirm");
    expect(html2).toContain("Nama");
    expect(html2).toContain("Email");
    expect(html2).toContain("Alamat");
    expect(html2).not.toContain("<script>");
    expect(html2).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html2).toContain("Jl. Argopuro &amp; Co &lt;b&gt;12&lt;/b&gt;");
  });

  test("renderAdminHandoffCard escapes untrusted summary text", () => {
    const html = renderAdminHandoffCard(1001, {
      reason: "SETTLEMENT_OR_DISPUTE",
      summary: "Refund <script>alert(1)</script>",
    });
    expect(html).toContain("SETTLEMENT_OR_DISPUTE");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("Bot callback guardrails & editInPlace flows", () => {
  test("answerCallbackQuery runs before Redis/n8n I/O and catches '400 Bad Request: query is too old'", async () => {
    const config = makeConfig();
    const events: string[] = [];
    const { store } = makeInMemoryRedis(
      {
        kv: {
          "cache:katalog_kopi": JSON.stringify({
            items: [
              {
                sku: "RKB-ARG-CIKAS",
                nama_produk: "Argopuro Cikasur",
                harga_100g: 45000,
                status_aktif: true,
              },
            ],
          }),
          "stock:RKB-ARG-CIKAS": "5",
        },
      },
      (op, key) => events.push(`redis:${op}:${key}`),
    );

    const tgFetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      events.push(`tg:${method}`);
      if (method === "answerCallbackQuery") {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: query is too old and response timeout expired or query ID is invalid",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const origWarn = console.warn;
    const warns: string[] = [];
    console.warn = (...args: unknown[]) => {
      warns.push(args.map(String).join(" "));
    };

    try {
      const bot = createRkbBot({
        config,
        redis: store,
        botInfo: TEST_BOT_INFO,
        tgFetch,
        downstreamFetch: tgFetch,
      });

      await bot.handleUpdate(makeCallbackUpdate(100, 42, "detail:RKB-ARG-CIKAS"));

      const ackIdx = events.indexOf("tg:answerCallbackQuery");
      const firstRedisIdx = events.findIndex((e) => e.startsWith("redis:"));
      expect(ackIdx).toBeGreaterThanOrEqual(0);
      expect(firstRedisIdx).toBeGreaterThan(ackIdx);
      expect(events).toContain("tg:editMessageText");
      expect(warns.some((w) => w.includes("query is too old"))).toBe(true);
    } finally {
      console.warn = origWarn;
    }
  });

  test("detail:<SKU> edits in place and ignores '400 Bad Request: message is not modified'", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis({
      kv: {
        "cache:katalog_kopi": JSON.stringify({
          items: [
            {
              sku: "RKB-ARG-CIKAS",
              nama_produk: "Argopuro Cikasur",
              harga_100g: 45000,
              status_aktif: true,
            },
          ],
        }),
        "stock:RKB-ARG-CIKAS": "7",
      },
    });

    const editPayloads: Array<Record<string, unknown>> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "editMessageText") {
        editPayloads.push(init?.body ? JSON.parse(String(init.body)) : {});
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
          }),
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

    await bot.handleUpdate(makeCallbackUpdate(101, 42, "detail:RKB-ARG-CIKAS"));
    expect(editPayloads.length).toBe(1);
    expect(String(editPayloads[0].text)).toContain("45.000");
    expect(String(editPayloads[0].text)).toContain("7");
  });

  test("grind_size Giling Sedang resets brewing_method_confirmed and gates WF-07 checkout; Whole Bean proceeds directly", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "draft:42": JSON.stringify({
          sku: "RKB-ARG-CIKAS",
          tier: "200g",
          grind_size: "Giling Halus",
          brewing_method_confirmed: true,
          customer_name: "Budi Santoso",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro No. 12, Jember",
          confirmed: false,
        } satisfies OrderDraft),
      },
    });

    const wf07Calls: Array<Record<string, unknown>> = [];
    const tgFetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/webhook/checkout")) {
        wf07Calls.push(init?.body ? JSON.parse(String(init.body)) : {});
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    // Changing grind_size to Giling Sedang MUST reset brewing_method_confirmed to false
    await bot.handleUpdate(makeCallbackUpdate(200, 42, "grind:Giling Sedang"));
    const draftAfterGrind = JSON.parse(kv.get("draft:42") ?? "{}") as OrderDraft;
    expect(draftAfterGrind.grind_size).toBe("Giling Sedang");
    expect(draftAfterGrind.brewing_method_confirmed).toBe(false);

    // Checkout MUST be blocked while brewing_method_confirmed is false
    await bot.handleUpdate(makeCallbackUpdate(201, 42, "checkout:confirm"));
    expect(wf07Calls.length).toBe(0);

    // Confirm brewing method -> checkout succeeds
    await bot.handleUpdate(makeCallbackUpdate(202, 42, "brew_confirm:true"));
    await bot.handleUpdate(makeCallbackUpdate(203, 42, "checkout:confirm"));
    expect(wf07Calls.length).toBe(1);
    expect(wf07Calls[0].customer_name).toBe("Budi Santoso");
    expect(wf07Calls[0].customer_email).toBe("budi@example.com");
    expect(wf07Calls[0].shipping_address).toBe("Jl. Argopuro No. 12, Jember");
    expect(wf07Calls[0].items).toEqual([
      { sku: "RKB-ARG-CIKAS", qty_kg: "0.2", grind_size: "Giling Sedang" },
    ]);

    // Whole Bean proceeds directly even when brewing_method_confirmed is false
    kv.set(
      "draft:42",
      JSON.stringify({
        sku: "RKB-ARG-CIKAS",
        tier: "200g",
        grind_size: "Giling Halus",
        brewing_method_confirmed: false,
        customer_name: "Budi Santoso",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro No. 12, Jember",
        confirmed: false,
      } satisfies OrderDraft),
    );
    await bot.handleUpdate(makeCallbackUpdate(204, 42, "grind:Whole Bean"));
    await bot.handleUpdate(makeCallbackUpdate(205, 42, "checkout:confirm"));
    expect(wf07Calls.length).toBe(2);
    expect(wf07Calls[1].customer_name).toBe("Budi Santoso");
    expect(wf07Calls[1].customer_email).toBe("budi@example.com");
    expect(wf07Calls[1].shipping_address).toBe("Jl. Argopuro No. 12, Jember");
  });

  test("Hermes pre-formatted HTML reply is not double-escaped and handoff_admin forwards escaped card to ADMIN_CHAT_ID", async () => {
    const config = makeConfig({ ADMIN_CHAT_ID: "999001" });
    const { store } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({
        method: url.split("/").pop() ?? "",
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const downstreamFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "<b>Argopuro</b> <i>Cikasur</i> siap seduh!",
                  domain_status: "OK",
                  rkb_ux: {
                    editInPlace: true,
                    microCta: [{ label: "Lihat Detail", callback_data: "detail:RKB-ARG-CIKAS" }],
                  },
                  order_draft: null,
                  handoff_admin: {
                    reason: "SETTLEMENT_OR_DISPUTE",
                    summary: "Pelanggan minta cek <script>xss</script>",
                  },
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeTextUpdate(300, 42, "ceritakan argopuro"));

    const userMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === 42);
    expect(userMsg).toBeDefined();
    expect(userMsg!.body.parse_mode).toBe("HTML");
    expect(userMsg!.body.text).toBe("<b>Argopuro</b> <i>Cikasur</i> siap seduh!");
    expect(String(userMsg!.body.text)).not.toContain("&lt;b&gt;");

    const adminMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === 999001);
    expect(adminMsg).toBeDefined();
    expect(adminMsg!.body.parse_mode).toBe("HTML");
    expect(String(adminMsg!.body.text)).toContain("SETTLEMENT_OR_DISPUTE");
    expect(String(adminMsg!.body.text)).not.toContain("<script>");
  });

  test("free-text turn sends Authorization Bearer and X-Hermes-Session-Id from rkb:epoch", async () => {
    const config = makeConfig({ API_SERVER_KEY: "hermes-secret-123" });
    const { store, kv } = makeInMemoryRedis({
      kv: { "rkb:epoch:42": "3" },
    });
    const hermesHeaders: Array<Record<string, string>> = [];

    const tgFetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const downstreamFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      hermesHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ reply: "Halo!", domain_status: "OK", rkb_ux: null, order_draft: null }) } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeTextUpdate(400, 42, "halo argopuro"));
    kv.delete("rkb:epoch:42");
    await bot.handleUpdate(makeTextUpdate(401, 42, "halo lagi"));

    expect(hermesHeaders.length).toBe(2);
    expect(hermesHeaders[0].Authorization).toBe("Bearer hermes-secret-123");
    expect(hermesHeaders[0]["X-Hermes-Session-Id"]).toBe("rkb:tg:42:v3");
    expect(hermesHeaders[1].Authorization).toBe("Bearer hermes-secret-123");
    expect(hermesHeaders[1]["X-Hermes-Session-Id"]).toBe("rkb:tg:42:v0");
  });

  test("menu callback edits in place via editMessageText", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis({
      kv: {
        "cache:katalog_kopi": JSON.stringify({
          items: [{ sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur", harga_100g: 45000, status_aktif: true }],
        }),
      },
    });
    const tgMethods: string[] = [];

    const tgFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      tgMethods.push(url.split("/").pop() ?? "");
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch: tgFetch });
    await bot.handleUpdate(makeCallbackUpdate(410, 42, "menu"));

    expect(tgMethods).toContain("answerCallbackQuery");
    expect(tgMethods).toContain("editMessageText");
    expect(tgMethods).not.toContain("sendMessage");
  });

  test("Hermes order_draft with pre-filled customer_name advances checkout_step to awaiting_email; no draft still reaches Hermes", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis();
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let hermesCalls = 0;

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({
        method: url.split("/").pop() ?? "",
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const downstreamFetch = (async () => {
      hermesCalls++;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "Siap, pesanan Cikasur dicatat.",
                  domain_status: "OK",
                  rkb_ux: null,
                  order_draft: {
                    sku: "RKB-ARG-CIKAS",
                    tier: "200g",
                    qty_kg: 0.2,
                    grind_size: "Whole Bean",
                    brewing_method_confirmed: false,
                    customer_name: "Budi",
                    confirmed: false,
                  },
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    // No draft:42 in Redis -> reaches Hermes
    await bot.handleUpdate(makeTextUpdate(420, 42, "mau pesan cikasur 200g whole bean atas nama Budi"));
    expect(hermesCalls).toBe(1);

    const saved = JSON.parse(kv.get("draft:42") ?? "{}") as OrderDraft & { checkout_step?: string };
    expect(saved.customer_name).toBe("Budi");
    expect(saved.checkout_step).toBe("awaiting_email");
    // Prompted for email, not name
    const lastSent = tgCalls.filter((c) => c.method === "sendMessage").pop();
    expect(String(lastSent?.body.text ?? "").toLowerCase()).toContain("email");
  });

  test("/reset_preferensi atomically increments rkb:epoch:{chatId}, deletes draft and rkb:pref, and never calls Hermes", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "rkb:epoch:42": "1",
        "draft:42": JSON.stringify({ sku: "RKB-ARG-CIKAS", tier: "100g", confirmed: false }),
        "rkb:pref:42": JSON.stringify({ brew: "V60" }),
      },
    });
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const downstreamCalls: string[] = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      tgCalls.push({
        method: url.split("/").pop() ?? "",
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      downstreamCalls.push(`${url}|${headers["X-Hermes-Session-Id"] ?? ""}`);
      return new Response(JSON.stringify({ reply: "Halo!", session_id: "rkb:tg:42:v2" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });

    await bot.handleUpdate(makeTextUpdate(10, 42, "/reset_preferensi"));

    expect(kv.get("rkb:epoch:42")).toBe("2");
    expect(kv.has("draft:42")).toBe(false);
    expect(kv.has("rkb:pref:42")).toBe(false);
    expect(downstreamCalls.length).toBe(0);
    expect(tgCalls.some((c) => c.method === "sendMessage" && String(c.body.text).includes("reset"))).toBe(true);

    await bot.handleUpdate(makeTextUpdate(11, 42, "Halo kopi"));
    expect(downstreamCalls.length).toBe(1);
    expect(downstreamCalls[0]).toContain("rkb:tg:42:v2");
  });

  test("/reset_preferensi initializes missing rkb:epoch:{chatId} to 1 for next free-text turn", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis();
    const downstreamHeaders: string[] = [];
    const tgFetch = (async () =>
      new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 99, type: "private" } } }),
      )) as unknown as typeof fetch;
    const downstreamFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      downstreamHeaders.push(headers["X-Hermes-Session-Id"] ?? "");
      return new Response(JSON.stringify({ reply: "OK", session_id: "rkb:tg:99:v1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeTextUpdate(20, 99, "/reset_preferensi"));
    expect(kv.get("rkb:epoch:99")).toBe("1");

    await bot.handleUpdate(makeTextUpdate(21, 99, "Rekomendasi kopi"));
    expect(downstreamHeaders).toEqual(["rkb:tg:99:v1"]);
  });

  test("Hermes TimeoutError dispatches typing before /v1/chat/completions, logs structured hermes_call_failed without secrets, increments cb:failures:hermes with 300s TTL, and sends fallback menu", async () => {
    const config = makeConfig({
      TELEGRAM_BOT_TOKEN: "999999:SECRET_BOT_TOKEN",
      API_SERVER_KEY: "secret-api-server-key",
      INTERNAL_WEBHOOK_SECRET: "secret-internal-webhook",
      SETTLEMENT_SECRET: "secret-settlement-key",
    });
    const redisOps: Array<{ op: string; key: string; ttl?: number }> = [];
    const { store, kv } = makeInMemoryRedis({}, (op, key, ttl) => {
      redisOps.push({ op, key, ttl });
    });

    const callOrder: string[] = [];
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      tgCalls.push({ method, body });
      if (method === "sendChatAction") {
        callOrder.push(`tg:sendChatAction:${String(body.action ?? "")}`);
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      callOrder.push(`tg:${method}`);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 7227123826, type: "private" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const downstreamFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/v1/chat/completions")) {
        callOrder.push("hermes:/v1/chat/completions");
      }
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;

    const origError = console.error;
    const errorLogs: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errorLogs.push(args);
    };

    try {
      const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
      const promptBody = "UNIQUE_PROMPT_BODY_SHOULD_NOT_BE_LOGGED_12345";
      await bot.handleUpdate(makeTextUpdate(500, 7227123826, promptBody));

      const typingIdx = callOrder.indexOf("tg:sendChatAction:typing");
      const hermesIdx = callOrder.indexOf("hermes:/v1/chat/completions");
      expect(typingIdx).toBeGreaterThanOrEqual(0);
      expect(hermesIdx).toBeGreaterThan(typingIdx);

      expect(errorLogs.length).toBeGreaterThanOrEqual(1);
      const payload = errorLogs[0][0] as Record<string, unknown>;
      expect(payload.event).toBe("hermes_call_failed");
      expect(payload.chatId).toBe(7227123826);
      expect(payload.sessionId).toBe("rkb:tg:7227123826:v0");
      expect(payload.errorName).toBe("TimeoutError");
      expect(typeof payload.errorMessage).toBe("string");
      expect(typeof payload.latencyMs).toBe("number");

      const serialized = JSON.stringify(errorLogs);
      expect(serialized).not.toContain("SECRET_BOT_TOKEN");
      expect(serialized).not.toContain("secret-api-server-key");
      expect(serialized).not.toContain("secret-internal-webhook");
      expect(serialized).not.toContain("secret-settlement-key");
      expect(serialized).not.toContain(promptBody);

      expect(kv.get("cb:failures:hermes")).toBe("1");
      expect(redisOps).toContainEqual({ op: "expire", key: "cb:failures:hermes", ttl: 300 });

      const fallbackMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === 7227123826);
      expect(fallbackMsg).toBeDefined();
      expect(fallbackMsg?.body.reply_markup).toBeDefined();
    } finally {
      console.error = origError;
    }
  });

  test("Telegram replyHtml 400 Bad Request logs telegram_reply_failed without incrementing cb:failures:hermes", async () => {
    const config = makeConfig();
    const { store, kv } = makeInMemoryRedis();

    const tgFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "sendMessage") {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: can't parse entities: Can't find end tag corresponding to start tag",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const downstreamFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "<b>Unclosed tag",
                  domain_status: "OK",
                  rkb_ux: null,
                  order_draft: null,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const origError = console.error;
    const errorLogs: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errorLogs.push(args);
    };

    try {
      const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
      await bot.handleUpdate(makeTextUpdate(501, 42, "ceritakan argopuro"));

      expect(errorLogs.length).toBeGreaterThanOrEqual(1);
      const payload = errorLogs[0][0] as Record<string, unknown>;
      expect(payload.event).toBe("telegram_reply_failed");
      expect(payload.chatId).toBe(42);
      expect(payload.sessionId).toBe("rkb:tg:42:v0");
      expect(typeof payload.errorName).toBe("string");
      expect(String(payload.errorMessage)).toContain("can't parse entities");
      expect(typeof payload.latencyMs).toBe("number");

      expect(kv.get("cb:failures:hermes")).toBe("0");
    } finally {
      console.error = origError;
    }
  });

  test("free-text turn rotates sessionVersion when rkb:last_active:{chatId} is > 86400s old", async () => {
    const config = makeConfig();
    const staleTimestamp = String(Date.now() - 90_000_000);
    const { store, kv } = makeInMemoryRedis({
      kv: {
        "rkb:epoch:42": "2",
        "rkb:last_active:42": staleTimestamp,
      },
    });
    const hermesHeaders: Array<Record<string, string>> = [];

    const tgFetch = (async () =>
      new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const downstreamFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      hermesHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ reply: "Halo!", domain_status: "OK", rkb_ux: null, order_draft: null }) } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeTextUpdate(502, 42, "halo setelah lama"));

    expect(kv.get("rkb:epoch:42")).toBe("3");
    expect(hermesHeaders.length).toBe(1);
    expect(hermesHeaders[0]["X-Hermes-Session-Id"]).toBe("rkb:tg:42:v3");
  });

  test("sanitizes unsupported <br> and <p> tags before sending Telegram HTML reply", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis();
    const sentTexts: string[] = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/sendMessage") && typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { text?: string };
        if (parsed.text) sentTexts.push(parsed.text);
      }
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const downstreamFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reply: "<p>Baris satu<br>Baris dua<br/>Baris tiga</p>",
                  domain_status: "OK",
                  rkb_ux: null,
                  order_draft: null,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
    await bot.handleUpdate(makeTextUpdate(503, 42, "test br"));

    expect(sentTexts).toEqual(["Baris satu\nBaris dua\nBaris tiga"]);
  });

  test("malformed fenced Hermes output emits hermes_wire_fallback console.warn without PII or secrets and does not increment cb:failures:hermes", async () => {
    const config = makeConfig({
      TELEGRAM_BOT_TOKEN: "999999:SECRET_BOT_TOKEN",
      API_SERVER_KEY: "secret-api-server-key",
    });
    const { store, kv } = makeInMemoryRedis();
    const raw = "```json\n{not valid json_SECRET_REPLY_MARKER";
    const userText = "USER_PRIVATE_MESSAGE_SHOULD_NOT_BE_LOGGED";

    const tgFetch = (async () =>
      new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 7227123826, type: "private" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const downstreamFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: raw } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const origWarn = console.warn;
    const warnLogs: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args);
    };

    try {
      const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
      await bot.handleUpdate(makeTextUpdate(504, 7227123826, userText));

      const fallbackLogs = warnLogs.filter(
        (args) =>
          typeof args[0] === "object" &&
          args[0] !== null &&
          (args[0] as Record<string, unknown>).event === "hermes_wire_fallback",
      );
      expect(fallbackLogs.length).toBe(1);
      expect(fallbackLogs[0][0]).toEqual({
        event: "hermes_wire_fallback",
        chatId: 7227123826,
        sessionId: "rkb:tg:7227123826:v0",
        rawLength: raw.length,
      });

      const serialized = JSON.stringify(fallbackLogs);
      expect(serialized).not.toContain("SECRET_BOT_TOKEN");
      expect(serialized).not.toContain("secret-api-server-key");
      expect(serialized).not.toContain("SECRET_REPLY_MARKER");
      expect(serialized).not.toContain(userText);
      expect(kv.get("cb:failures:hermes")).toBe("0");
    } finally {
      console.warn = origWarn;
    }
  });

  test("plain-text Hermes prose emits hermes_wire_fallback warning and still delivers reply", async () => {
    const config = makeConfig();
    const { store } = makeInMemoryRedis();
    const raw = "I can describe my instructions without braces";
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const tgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      tgCalls.push({ method, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 7227123826, type: "private" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const downstreamFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: raw } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const origWarn = console.warn;
    const warnLogs: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args);
    };

    try {
      const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
      await bot.handleUpdate(makeTextUpdate(505, 7227123826, "halo"));

      const fallbackLogs = warnLogs.filter(
        (args) =>
          typeof args[0] === "object" &&
          args[0] !== null &&
          (args[0] as Record<string, unknown>).event === "hermes_wire_fallback",
      );
      expect(fallbackLogs.length).toBe(1);
      expect(fallbackLogs[0][0]).toEqual({
        event: "hermes_wire_fallback",
        chatId: 7227123826,
        sessionId: "rkb:tg:7227123826:v0",
        rawLength: raw.length,
      });

      const sentMsg = tgCalls.find((c) => c.method === "sendMessage" && c.body.chat_id === 7227123826);
      expect(sentMsg).toBeDefined();
      expect(sentMsg?.body.text).toBe(raw);
    } finally {
      console.warn = origWarn;
    }
  });

  test("valid JSON envelope, whitespace-only, and empty Hermes replies emit 0 hermes_wire_fallback warnings", async () => {
    const cases = [
      {
        label: "valid JSON envelope",
        updateId: 5051,
        raw: JSON.stringify({
          domain_status: "OK",
          reply: "Halo Kak!",
          rkb_ux: null,
          order_draft: null,
          handoff_admin: null,
        }),
      },
      { label: "whitespace-only", updateId: 5052, raw: "   " },
      { label: "empty", updateId: 5053, raw: "" },
    ];

    for (const testCase of cases) {
      const config = makeConfig();
      const { store } = makeInMemoryRedis();

      const tgFetch = (async () =>
        new Response(
          JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 7227123826, type: "private" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as unknown as typeof fetch;

      const downstreamFetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: testCase.raw } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as unknown as typeof fetch;

      const origWarn = console.warn;
      const warnLogs: unknown[][] = [];
      console.warn = (...args: unknown[]) => {
        warnLogs.push(args);
      };

      try {
        const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
        await bot.handleUpdate(makeTextUpdate(testCase.updateId, 7227123826, "halo"));

        const fallbackLogs = warnLogs.filter(
          (args) =>
            typeof args[0] === "object" &&
            args[0] !== null &&
            (args[0] as Record<string, unknown>).event === "hermes_wire_fallback",
        );
        expect(fallbackLogs.length).toBe(0);
      } finally {
        console.warn = origWarn;
      }
    }
  });

  test("OK Hermes turn emits PII-free hermes_turn console.info without secrets", async () => {
    const config = makeConfig({
      TELEGRAM_BOT_TOKEN: "999999:SECRET_BOT_TOKEN",
      API_SERVER_KEY: "secret-api-server-key",
    });
    const { store } = makeInMemoryRedis();
    const userText = "USER_PRIVATE_TEXT";
    const envelopePayload = JSON.stringify({
      domain_status: "OK",
      reply: "REPLY_MARKER",
      rkb_ux: null,
      order_draft: null,
      handoff_admin: null,
    });

    const tgFetch = (async () =>
      new Response(
        JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 7227123826, type: "private" } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const downstreamFetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: envelopePayload } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const origInfo = console.info;
    const origWarn = console.warn;
    const infoLogs: unknown[][] = [];
    const warnLogs: unknown[][] = [];
    console.info = (...args: unknown[]) => {
      infoLogs.push(args);
    };
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args);
    };

    try {
      const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
      await bot.handleUpdate(makeTextUpdate(506, 7227123826, userText));

      const turnInfoLogs = infoLogs.filter(
        (args) =>
          typeof args[0] === "object" &&
          args[0] !== null &&
          (args[0] as Record<string, unknown>).event === "hermes_turn",
      );
      const turnWarnLogs = warnLogs.filter(
        (args) =>
          typeof args[0] === "object" &&
          args[0] !== null &&
          (args[0] as Record<string, unknown>).event === "hermes_turn",
      );

      expect(turnInfoLogs.length).toBe(1);
      expect(turnInfoLogs[0][0]).toEqual({
        event: "hermes_turn",
        chatId: 7227123826,
        sessionId: "rkb:tg:7227123826:v0",
        domain_status: "OK",
        latencyMs: expect.any(Number),
      });
      expect((turnInfoLogs[0][0] as { latencyMs: number }).latencyMs).toBeGreaterThanOrEqual(0);
      expect(turnWarnLogs.length).toBe(0);

      const serialized = JSON.stringify(infoLogs);
      expect(serialized).not.toContain(userText);
      expect(serialized).not.toContain("REPLY_MARKER");
      expect(serialized).not.toContain("SECRET_BOT_TOKEN");
      expect(serialized).not.toContain("secret-api-server-key");
    } finally {
      console.info = origInfo;
      console.warn = origWarn;
    }
  });

  test("ORIGIN_REJECTED and VALIDATION_FAILED turns emit PII-free hermes_turn console.warn without tripping breaker", async () => {
    for (const [idx, domainStatus] of (["ORIGIN_REJECTED", "VALIDATION_FAILED"] as const).entries()) {
      const config = makeConfig({
        TELEGRAM_BOT_TOKEN: "999999:SECRET_BOT_TOKEN",
        API_SERVER_KEY: "secret-api-server-key",
      });
      const { store, kv } = makeInMemoryRedis({
        kv: { "rkb:epoch:7227123826": "1" },
      });
      const userText = "USER_PRIVATE_TEXT";
      const envelopePayload = JSON.stringify({
        domain_status: domainStatus,
        reply: "REPLY_MARKER",
        rkb_ux: null,
        order_draft: null,
        handoff_admin: null,
      });

      const tgFetch = (async () =>
        new Response(
          JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 7227123826, type: "private" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as unknown as typeof fetch;

      const downstreamFetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: envelopePayload } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as unknown as typeof fetch;

      const origInfo = console.info;
      const origWarn = console.warn;
      const infoLogs: unknown[][] = [];
      const warnLogs: unknown[][] = [];
      console.info = (...args: unknown[]) => {
        infoLogs.push(args);
      };
      console.warn = (...args: unknown[]) => {
        warnLogs.push(args);
      };

      try {
        const bot = createRkbBot({ config, redis: store, botInfo: TEST_BOT_INFO, tgFetch, downstreamFetch });
        await bot.handleUpdate(makeTextUpdate(507 + idx, 7227123826, userText));

        const turnWarnLogs = warnLogs.filter(
          (args) =>
            typeof args[0] === "object" &&
            args[0] !== null &&
            (args[0] as Record<string, unknown>).event === "hermes_turn",
        );
        const turnInfoLogs = infoLogs.filter(
          (args) =>
            typeof args[0] === "object" &&
            args[0] !== null &&
            (args[0] as Record<string, unknown>).event === "hermes_turn",
        );

        expect(turnWarnLogs.length).toBe(1);
        expect(turnWarnLogs[0][0]).toEqual({
          event: "hermes_turn",
          chatId: 7227123826,
          sessionId: "rkb:tg:7227123826:v1",
          domain_status: domainStatus,
          latencyMs: expect.any(Number),
        });
        expect((turnWarnLogs[0][0] as { latencyMs: number }).latencyMs).toBeGreaterThanOrEqual(0);
        expect(turnInfoLogs.length).toBe(0);
        expect(kv.get("cb:failures:hermes")).toBe("0");

        const serialized = JSON.stringify(warnLogs);
        expect(serialized).not.toContain(userText);
        expect(serialized).not.toContain("REPLY_MARKER");
        expect(serialized).not.toContain("SECRET_BOT_TOKEN");
        expect(serialized).not.toContain("secret-api-server-key");
      } finally {
        console.info = origInfo;
        console.warn = origWarn;
      }
    }
  });
});
