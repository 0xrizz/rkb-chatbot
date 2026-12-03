import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, type Context, InlineKeyboard } from "grammy";
import type { BotCommand, UserFromGetMe } from "grammy/types";
import {
  callHermesChat,
  invokeWf04Settle,
  invokeWf06Cancel,
  invokeWf07Checkout,
} from "./clients";
import type { BotConfig } from "./config";
import { assertCallbackData, chunkTelegramHtml, escapeTelegramHtml } from "./html";
import {
  type CheckoutItem,
  checkHermesBreaker,
  loadActiveCatalog,
  type RedisStore,
  readOrderStatus,
  recordHermesOutcome,
  resolveOrderNominal,
  resolveReorderItems,
} from "./redis";

export interface RkbBotDeps {
  config: BotConfig;
  redis: RedisStore;
  botInfo?: UserFromGetMe;
  tgFetch?: typeof fetch;
  downstreamFetch?: typeof fetch;
}

const PUBLIC_COMMANDS: BotCommand[] = [
  { command: "start", description: "Mulai & lihat menu utama" },
  { command: "menu", description: "Lihat katalog kopi Argopuro" },
  { command: "order", description: "Pesan kopi (/order <sku> <qty_kg>)" },
  { command: "status", description: "Cek status pesanan terakhir" },
  { command: "batal", description: "Batalkan pesanan aktif" },
];

function buildWelcomeKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("☕ Lihat Menu", assertCallbackData("menu"))
    .row()
    .text("🛒 Pesan Cikasur 100g", assertCallbackData("order:RKB-ARG-CIKAS:0.1"))
    .text("📦 Cek Status", assertCallbackData("status"));
}

function normalizeQtyKg(raw: string): number | null {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "100g") return 0.1;
  if (cleaned === "200g") return 0.2;
  if (cleaned === "1kg") return 1;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function generateOrderId(): string {
  const rand = Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, "0");
  return `ORD-${Date.now()}-${rand}`;
}

async function replyHtml(
  ctx: Context,
  html: string,
  replyMarkup?: InlineKeyboard,
): Promise<void> {
  const chunks = chunkTelegramHtml(html, 4096);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await ctx.reply(chunks[i], {
      parse_mode: "HTML",
      ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }
}

export function createRkbBot(deps: RkbBotDeps): Bot {
  const { config, redis, botInfo, tgFetch } = deps;
  const downstreamFetch = deps.downstreamFetch ?? fetch;

  const bot = new Bot(config.telegramBotToken, {
    ...(botInfo ? { botInfo } : {}),
    client: {
      apiRoot: config.telegramApiBase,
      ...(tgFetch ? { fetch: tgFetch } : {}),
    },
  });

  bot.api.config.use(
    autoRetry({
      maxRetryAttempts: 3,
      maxDelaySeconds: 60,
    }),
  );

  bot.command("start", async (ctx) => {
    const html =
      "<b>Selamat datang di Rumah Kopi Banjarsengon!</b>\n" +
      "Kami menyediakan kopi Arabika &amp; Robusta pilihan lereng Gunung Argopuro.\n\n" +
      "Silakan pilih menu di bawah ini:";
    await replyHtml(ctx, html, buildWelcomeKeyboard());
  });

  const handleMenu = async (ctx: Context) => {
    const items = await loadActiveCatalog(redis);
    const kb = new InlineKeyboard();

    if (items.length === 0) {
      kb.text("Pesan RKB-ARG-CIKAS 100g", assertCallbackData("order:RKB-ARG-CIKAS:0.1"))
        .text("200g", assertCallbackData("order:RKB-ARG-CIKAS:0.2"))
        .row()
        .text("📦 Cek Status", assertCallbackData("status"));
      await replyHtml(
        ctx,
        "<b>Katalog Kopi Argopuro</b>\n• <b>Argopuro Cikasur</b> (<code>RKB-ARG-CIKAS</code>)",
        kb,
      );
      return;
    }

    const lines = ["<b>Katalog Kopi Argopuro</b>"];
    for (const item of items) {
      const name = escapeTelegramHtml(item.nama_produk);
      const sku = escapeTelegramHtml(item.sku);
      const price = item.harga_100g ? ` — Rp${item.harga_100g.toLocaleString("id-ID")}/100g` : "";
      lines.push(`• <b>${name}</b> (<code>${sku}</code>)${price}`);
      kb.text(`${item.sku} 100g`, assertCallbackData(`order:${item.sku}:0.1`))
        .text("200g", assertCallbackData(`order:${item.sku}:0.2`))
        .text("1kg", assertCallbackData(`order:${item.sku}:1`))
        .row();
    }
    await replyHtml(ctx, lines.join("\n"), kb);
  };

  bot.command("menu", handleMenu);
  bot.callbackQuery("menu", async (ctx) => {
    await handleMenu(ctx);
    await ctx.answerCallbackQuery();
  });

  const submitCheckout = async (
    ctx: Context,
    items: CheckoutItem[],
    callbackQueryId?: string,
  ) => {
    const chatId = ctx.chat?.id;
    if (!chatId || items.length === 0) {
      await replyHtml(ctx, "Format pesanan tidak valid. Gunakan <code>/order SKU 0.2</code>.");
      return;
    }

    const orderId = generateOrderId();
    const res = await invokeWf07Checkout(
      config,
      {
        order_id: orderId,
        chat_id: chatId,
        items,
        ...(callbackQueryId ? { callback_query_id: callbackQueryId } : {}),
      },
      downstreamFetch,
    );

    if (!res.ok) {
      if (res.status !== 422) {
        await replyHtml(
          ctx,
          "Maaf, sistem checkout sedang sibuk. Silakan coba lagi sebentar lagi.",
        );
      }
      return;
    }

    const summary = items
      .map((i) => `${escapeTelegramHtml(i.sku)} (${i.qty_kg} kg)`)
      .join(", ");
    await replyHtml(
      ctx,
      `<b>Pesanan diterima!</b>\nID: <code>${escapeTelegramHtml(orderId)}</code>\nItem: ${summary}`,
    );
  };

  bot.command("order", async (ctx) => {
    const rawArgs = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
    if (rawArgs.length < 2) {
      await replyHtml(ctx, "Gunakan format: <code>/order &lt;SKU&gt; &lt;qty_kg&gt;</code>");
      return;
    }
    const [sku, rawQty] = rawArgs;
    const qtyKg = normalizeQtyKg(rawQty);
    if (!qtyKg) {
      await replyHtml(ctx, "Jumlah berat tidak valid. Contoh: <code>0.1</code>, <code>0.2</code>, <code>1</code>.");
      return;
    }
    await submitCheckout(ctx, [{ sku: sku.toUpperCase(), qty_kg: qtyKg }]);
  });

  bot.callbackQuery(/^order:([^:]+):([^:]+)$/, async (ctx) => {
    const sku = ctx.match[1];
    const qtyKg = normalizeQtyKg(ctx.match[2]);
    if (!qtyKg) {
      await ctx.answerCallbackQuery({ text: "Ukuran tidak valid" });
      return;
    }
    await submitCheckout(ctx, [{ sku, qty_kg: qtyKg }], ctx.callbackQuery.id);
    await ctx.answerCallbackQuery();
  });

  bot.callbackQuery(/^reorder:([^:]+)$/, async (ctx) => {
    const prevOrderId = ctx.match[1];
    const items = await resolveReorderItems(redis, prevOrderId);
    if (items.length === 0) {
      await replyHtml(ctx, "Data pesanan sebelumnya tidak ditemukan. Silakan pilih dari /menu.");
      await ctx.answerCallbackQuery();
      return;
    }
    await submitCheckout(ctx, items, ctx.callbackQuery.id);
    await ctx.answerCallbackQuery();
  });

  const handleStatus = async (ctx: Context) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const snap = await readOrderStatus(redis, chatId);
    if (!snap.orderId) {
      await replyHtml(
        ctx,
        "Belum ada pesanan aktif untuk chat ini. Ketik /menu untuk memesan.",
      );
      return;
    }
    const statusText = escapeTelegramHtml(snap.status ?? "UNKNOWN");
    const orderText = escapeTelegramHtml(snap.orderId);
    await replyHtml(
      ctx,
      `<b>Status Pesanan</b>\nID: <code>${orderText}</code>\nStatus: <b>${statusText}</b>`,
    );
  };

  bot.command("status", handleStatus);
  bot.callbackQuery("status", async (ctx) => {
    await handleStatus(ctx);
    await ctx.answerCallbackQuery();
  });

  const handleCancel = async (
    ctx: Context,
    explicitOrderId?: string,
    callbackQueryId?: string,
  ) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const snap = await readOrderStatus(redis, chatId, explicitOrderId);
    if (!snap.orderId) {
      await replyHtml(ctx, "Tidak ada pesanan aktif yang dapat dibatalkan.");
      return;
    }
    const res = await invokeWf06Cancel(
      config,
      {
        order_id: snap.orderId,
        chat_id: chatId,
        target_status: "CANCELLED",
        reason: "user_cancelled",
        ...(callbackQueryId ? { callback_query_id: callbackQueryId } : {}),
      },
      downstreamFetch,
    );
    if (!res.ok) {
      await replyHtml(ctx, "Gagal membatalkan pesanan. Silakan coba lagi.");
      return;
    }
    await replyHtml(
      ctx,
      `Pesanan <code>${escapeTelegramHtml(snap.orderId)}</code> telah diajukan untuk dibatalkan.`,
    );
  };

  bot.command("batal", async (ctx) => {
    const explicitOrderId = (ctx.match ?? "").trim() || undefined;
    await handleCancel(ctx, explicitOrderId);
  });

  bot.callbackQuery(/^cancel:([^:]+)$/, async (ctx) => {
    const orderId = ctx.match[1];
    await handleCancel(ctx, orderId, ctx.callbackQuery.id);
    await ctx.answerCallbackQuery();
  });

  bot.command("settle", async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId || !config.adminChatIds.includes(chatId)) {
      await replyHtml(ctx, "Perintah ini khusus admin.");
      return;
    }
    const orderId = (ctx.match ?? "").trim();
    if (!orderId) {
      await replyHtml(ctx, "Gunakan format: <code>/settle &lt;order_id&gt;</code>");
      return;
    }
    const nominal = await resolveOrderNominal(redis, orderId);
    if (nominal === null) {
      await replyHtml(ctx, `Nominal unik untuk <code>${escapeTelegramHtml(orderId)}</code> tidak ditemukan.`);
      return;
    }
    const res = await invokeWf04Settle(
      config,
      {
        settlement_ref_id: `tg-settle-${orderId}`,
        amount_paid: nominal,
        sender_domain: "telegram.admin",
      },
      downstreamFetch,
    );
    if (!res.ok) {
      await replyHtml(ctx, "Gagal memproses settlement.");
      return;
    }
    await replyHtml(
      ctx,
      `Settlement untuk <code>${escapeTelegramHtml(orderId)}</code> (Rp${nominal.toLocaleString("id-ID")}) diproses.`,
    );
  });

  bot.on("message:text", async (ctx) => {
    const chatId = ctx.chat.id;
    const text = ctx.message.text;
    const breaker = await checkHermesBreaker(redis);

    if (!breaker.allowed) {
      await replyHtml(
        ctx,
        "Asisten AI sedang istirahat sejenak. Anda tetap bisa memesan kopi Argopuro langsung lewat menu di bawah:",
        buildWelcomeKeyboard(),
      );
      return;
    }

    try {
      const result = await callHermesChat(config, { chatId, message: text }, downstreamFetch);

      if (result.status === 422) {
        await recordHermesOutcome(redis, "DOMAIN_REJECTED", breaker.isProbe);
        const msg = escapeTelegramHtml(
          result.message ?? "Silakan pilih varian kopi Argopuro berikut:",
        );
        if (result.directive === "EMIT_INLINE_KEYBOARD") {
          const kb = new InlineKeyboard()
            .text("Cikasur 100g", assertCallbackData("order:RKB-ARG-CIKAS:0.1"))
            .text("Cikasur 200g", assertCallbackData("order:RKB-ARG-CIKAS:0.2"))
            .row()
            .text("☕ Menu Lengkap", assertCallbackData("menu"));
          await replyHtml(ctx, msg, kb);
          return;
        }
        await replyHtml(ctx, msg, new InlineKeyboard().text("☕ Menu", assertCallbackData("menu")));
        return;
      }

      if (!result.ok) {
        await recordHermesOutcome(redis, "TRANSIENT_FAILURE", breaker.isProbe);
        await replyHtml(
          ctx,
          "Maaf, layanan konsultasi sedang gangguan. Silakan gunakan tombol menu:",
          buildWelcomeKeyboard(),
        );
        return;
      }

      await recordHermesOutcome(redis, "SUCCESS", breaker.isProbe);
      await replyHtml(ctx, escapeTelegramHtml(result.reply ?? ""));
    } catch {
      await recordHermesOutcome(redis, "TRANSIENT_FAILURE", breaker.isProbe);
      await replyHtml(
        ctx,
        "Maaf, layanan konsultasi tidak merespons. Silakan gunakan tombol menu:",
        buildWelcomeKeyboard(),
      );
    }
  });

  return bot;
}

export async function registerBotCommands(
  bot: Bot,
  adminChatIds: readonly number[],
): Promise<void> {
  await bot.api.setMyCommands(PUBLIC_COMMANDS);
  const adminCommands: BotCommand[] = [
    ...PUBLIC_COMMANDS,
    { command: "settle", description: "Settle pembayaran manual (Admin)" },
  ];
  for (const chatId of adminChatIds) {
    await bot.api.setMyCommands(adminCommands, {
      scope: { type: "chat", chat_id: chatId },
    });
  }
}

export async function registerWebhook(bot: Bot, config: BotConfig): Promise<void> {
  if (!config.telegramWebhookUrl) {
    throw new Error("TELEGRAM_WEBHOOK_URL is required to register webhook");
  }
  await bot.api.setWebhook(config.telegramWebhookUrl, {
    allowed_updates: ["message", "callback_query"],
    secret_token: config.telegramWebhookSecret,
  });
}
