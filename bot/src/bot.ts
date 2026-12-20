import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, type Context, InlineKeyboard } from "grammy";
import type { BotCommand, BotFullInfo } from "grammy/types";
import {
  type CanonicalTier,
  callHermesChat,
  type GrindSize,
  invokeWf04Settle,
  invokeWf06Cancel,
  invokeWf07Checkout,
  type OrderDraft,
  parseHermesWireEnvelope,
} from "./clients";
import type { BotConfig } from "./config";
import {
  assertCallbackData,
  chunkTelegramHtml,
  escapeTelegramHtml,
  safeCallbackData,
} from "./html";
import {
  type CheckoutItem,
  checkHermesBreaker,
  loadActiveCatalog,
  type RedisStore,
  readOrderStatus,
  recordHermesOutcome,
  resolveOrderNominal,
  resolveReorderItems,
  rotateIdleSessionEpoch,
} from "./redis";
import {
  isCheckoutAllowed,
  isValidCustomerEmail,
  isValidCustomerName,
  isValidShippingAddress,
  nextMissingStep,
  renderAdminHandoffCard,
  renderBrewGuide,
  renderCatalogMenu,
  renderOrderSummary,
  renderProductDetail,
} from "./templates";

export interface RkbBotDeps {
  config: BotConfig;
  redis: RedisStore;
  botInfo?: BotFullInfo;
  tgFetch?: typeof fetch;
  downstreamFetch?: typeof fetch;
}

const PUBLIC_COMMANDS: BotCommand[] = [
  { command: "start", description: "Mulai & lihat menu utama" },
  { command: "menu", description: "Lihat katalog kopi Argopuro" },
  { command: "order", description: "Pesan kopi (/order <sku> <qty_kg>)" },
  { command: "status", description: "Cek status pesanan terakhir" },
  { command: "batal", description: "Batalkan pesanan aktif" },
  { command: "reset_preferensi", description: "Reset preferensi seduh & sesi AI" },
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

function extractTelegramErrorText(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const record = err as { message?: unknown; description?: unknown };
    return `${String(record.message ?? "")} ${String(record.description ?? "")}`.trim();
  }
  return String(err);
}

function redactText(text: string, config: BotConfig): string {
  let out = text;
  for (const secret of [
    config.telegramBotToken,
    config.settlementSecret,
    config.internalWebhookSecret,
    config.apiServerKey,
  ]) {
    if (secret) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out.length > 240 ? `${out.slice(0, 240)}...` : out;
}

function extractErrorMeta(err: unknown): { errorName: string; errorMessage: string } {
  if (err instanceof Error) {
    return { errorName: err.name || "Error", errorMessage: err.message };
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as { name?: unknown };
    return {
      errorName: typeof rec.name === "string" && rec.name ? rec.name : "Error",
      errorMessage: extractTelegramErrorText(err),
    };
  }
  return { errorName: "Error", errorMessage: String(err) };
}

async function safeAnswerCallbackQuery(
  ctx: Context,
  options?: { text?: string; show_alert?: boolean },
): Promise<void> {
  try {
    await ctx.answerCallbackQuery(options);
  } catch (err) {
    const text = extractTelegramErrorText(err);
    if (text.includes("query is too old")) {
      console.warn("Ignoring stale callback_query_id (query is too old):", ctx.callbackQuery?.id);
      return;
    }
    throw err;
  }
}

function sanitizeTelegramHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*/gi, "\n")
    .replace(/<p[^>]*>/gi, "")
    .trim();
}

async function replyHtml(
  ctx: Context,
  html: string,
  replyMarkup?: InlineKeyboard,
): Promise<void> {
  const chunks = chunkTelegramHtml(sanitizeTelegramHtml(html), 4096);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    try {
      await ctx.reply(chunks[i], {
        parse_mode: "HTML",
        ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (err) {
      if (extractTelegramErrorText(err).includes("can't parse entities")) {
        let plain = chunks[i];
        let prev: string;
        do {
          prev = plain;
          plain = plain.replace(/<[^>]+>/g, "");
        } while (plain !== prev);
        await ctx.reply(plain, {
          ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        continue;
      }
      throw err;
    }
  }
}

async function safeEditOrReply(
  ctx: Context,
  html: string,
  replyMarkup?: InlineKeyboard,
): Promise<void> {
  if (!ctx.callbackQuery?.message) {
    await replyHtml(ctx, html, replyMarkup);
    return;
  }

  const chunks = chunkTelegramHtml(html, 4096);
  try {
    await ctx.editMessageText(chunks[0], {
      parse_mode: "HTML",
      ...(chunks.length === 1 && replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (err) {
    const text = extractTelegramErrorText(err);
    if (text.includes("message is not modified")) {
      return;
    }
    await replyHtml(ctx, html, replyMarkup);
    return;
  }

  for (let i = 1; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await ctx.reply(chunks[i], {
      parse_mode: "HTML",
      ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }
}

function tierToQtyKg(tier: CanonicalTier): number {
  if (tier === "100g") return 0.1;
  if (tier === "200g") return 0.2;
  return 1;
}

function qtyKgToTier(qtyKg: number): CanonicalTier {
  if (qtyKg === 0.1) return "100g";
  if (qtyKg === 0.2) return "200g";
  if (qtyKg === 1) return "1kg";
  return "100g";
}

const GRIND_ARG_ALIASES: Record<string, GrindSize> = {
  whole: "Whole Bean",
  "whole bean": "Whole Bean",
  kasar: "Giling Kasar",
  "giling kasar": "Giling Kasar",
  sedang: "Giling Sedang",
  "giling sedang": "Giling Sedang",
  halus: "Giling Halus",
  "giling halus": "Giling Halus",
};

function parseGrindSizeArg(raw?: string): GrindSize | null {
  if (!raw) return null;
  return GRIND_ARG_ALIASES[raw.trim().toLowerCase()] ?? null;
}

const VALID_GRIND_SIZES = new Set<GrindSize>([
  "Whole Bean",
  "Giling Kasar",
  "Giling Sedang",
  "Giling Halus",
]);

async function loadStoredOrderDraft(redis: RedisStore, chatId: number): Promise<OrderDraft | null> {
  const raw = await redis.get(`draft:${chatId}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as OrderDraft;
    if (parsed && typeof parsed.sku === "string" && typeof parsed.tier === "string") {
      return parsed;
    }
  } catch {
    // Fall through to null
  }
  return null;
}

async function loadOrderDraft(redis: RedisStore, chatId: number): Promise<OrderDraft> {
  const stored = await loadStoredOrderDraft(redis, chatId);
  if (stored) return stored;
  return {
    sku: "RKB-ARG-CIKAS",
    tier: "100g",
    grind_size: null,
    brewing_method_confirmed: false,
    confirmed: false,
  };
}

async function saveOrderDraft(redis: RedisStore, chatId: number, draft: OrderDraft): Promise<void> {
  await redis.setEx(`draft:${chatId}`, 3600, JSON.stringify(draft));
}

async function clearOrderDraft(redis: RedisStore, chatId: number): Promise<void> {
  await redis.del(`draft:${chatId}`);
}

async function promptForCheckoutStep(
  ctx: Context,
  draft: OrderDraft,
  editInPlace: boolean,
): Promise<void> {
  const step = draft.checkout_step ?? nextMissingStep(draft);
  let promptHtml: string | null = null;
  if (step === "awaiting_name") {
    promptHtml =
      "Silakan masukkan <b>nama lengkap</b> penerima pesanan (2–100 karakter, ketik /cancel untuk membatalkan):";
  } else if (step === "awaiting_email") {
    promptHtml =
      "Silakan masukkan <b>alamat email</b> untuk pengiriman invoice (contoh: nama@domain.com, ketik /cancel untuk membatalkan):";
  } else if (step === "awaiting_address") {
    promptHtml =
      "Silakan masukkan <b>alamat pengiriman lengkap</b> (5–500 karakter, ketik /cancel untuk membatalkan):";
  }

  if (promptHtml) {
    if (editInPlace) {
      await safeEditOrReply(ctx, promptHtml);
    } else {
      await replyHtml(ctx, promptHtml);
    }
    return;
  }

  const { html, keyboard } = renderOrderSummary(draft);
  if (editInPlace) {
    await safeEditOrReply(ctx, html, keyboard);
  } else {
    await replyHtml(ctx, html, keyboard);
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

  const handleMenu = async (ctx: Context, editInPlace = false) => {
    const items = await loadActiveCatalog(redis);
    const { html, keyboard } = renderCatalogMenu(items);
    if (editInPlace) {
      await safeEditOrReply(ctx, html, keyboard);
    } else {
      await replyHtml(ctx, html, keyboard);
    }
  };

  bot.command("menu", (ctx) => handleMenu(ctx, false));
  bot.callbackQuery("menu", async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    await handleMenu(ctx, true);
  });

  bot.callbackQuery(/^detail:([^:]+)$/, async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const sku = ctx.match[1];
    const [items, rawStock] = await Promise.all([
      loadActiveCatalog(redis),
      redis.get(`stock:${sku}`),
    ]);
    const item = items.find((i) => i.sku === sku);
    const parsedStock = rawStock !== null ? Number(rawStock) : null;
    const stockKg = parsedStock !== null && Number.isFinite(parsedStock) ? parsedStock : null;
    const { html, keyboard } = renderProductDetail({
      sku,
      nama_produk: item?.nama_produk ?? sku,
      harga_100g: item?.harga_100g,
      stockKg,
    });
    await safeEditOrReply(ctx, html, keyboard);
  });

  bot.callbackQuery(/^brew:([^:]+)$/, async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const sku = ctx.match[1];
    const items = await loadActiveCatalog(redis);
    const item = items.find((i) => i.sku === sku);
    const { html, keyboard } = renderBrewGuide({
      sku,
      nama_produk: item?.nama_produk ?? sku,
    });
    await safeEditOrReply(ctx, html, keyboard);
  });

  bot.callbackQuery(/^grind:(.+)$/, async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const rawGrind = ctx.match[1] as GrindSize;
    if (!VALID_GRIND_SIZES.has(rawGrind)) return;

    const current = await loadOrderDraft(redis, chatId);
    const updatedBase: OrderDraft = {
      ...current,
      grind_size: rawGrind,
      brewing_method_confirmed: false,
    };
    const updated: OrderDraft = {
      ...updatedBase,
      checkout_step: nextMissingStep(updatedBase),
    };
    await saveOrderDraft(redis, chatId, updated);
    await promptForCheckoutStep(ctx, updated, true);
  });

  bot.callbackQuery("brew_confirm:true", async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const current = await loadOrderDraft(redis, chatId);
    const updatedBase: OrderDraft = {
      ...current,
      brewing_method_confirmed: true,
    };
    const updated: OrderDraft = {
      ...updatedBase,
      checkout_step: nextMissingStep(updatedBase),
    };
    await saveOrderDraft(redis, chatId, updated);
    await promptForCheckoutStep(ctx, updated, true);
  });

  const submitCheckout = async (
    ctx: Context,
    items: CheckoutItem[],
    buyer: { customer_name: string; customer_email: string; shipping_address: string },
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
        customer_name: buyer.customer_name.trim(),
        customer_email: buyer.customer_email.trim(),
        shipping_address: buyer.shipping_address.trim(),
        items,
        ...(callbackQueryId ? { callback_query_id: callbackQueryId } : {}),
      },
      downstreamFetch,
    );

    if (!res.ok) {
      const bodySnippet = redactText(await res.text().catch(() => ""), config);
      console.error({
        event: "checkout_failed",
        chatId,
        orderId,
        status: res.status,
        bodySnippet,
      });
      if (res.status !== 422) {
        await replyHtml(
          ctx,
          "Maaf, sistem checkout sedang sibuk. Silakan coba lagi sebentar lagi.",
        );
      }
      return;
    }

    await clearOrderDraft(redis, chatId);
    await safeEditOrReply(ctx, "⏳ Reservasi stok berhasil, menyiapkan QRIS...");
  };

  bot.command("order", async (ctx) => {
    const rawArgs = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
    if (rawArgs.length < 2) {
      await replyHtml(ctx, "Gunakan format: <code>/order &lt;SKU&gt; &lt;qty_kg&gt;</code>");
      return;
    }
    const [sku, rawQty, ...grindParts] = rawArgs;
    const qtyKg = normalizeQtyKg(rawQty);
    if (!qtyKg) {
      await replyHtml(ctx, "Jumlah berat tidak valid. Contoh: <code>0.1</code>, <code>0.2</code>, <code>1</code>.");
      return;
    }
    const normalizedSku = sku.toUpperCase();
    const parsedGrind = parseGrindSizeArg(grindParts.join(" "));
    const chatId = ctx.chat?.id;
    const baseDraft: OrderDraft = {
      sku: normalizedSku,
      tier: qtyKgToTier(qtyKg),
      qty_kg: qtyKg,
      grind_size: parsedGrind ?? null,
      brewing_method_confirmed: false,
      confirmed: false,
    };
    const draft: OrderDraft = {
      ...baseDraft,
      checkout_step: nextMissingStep(baseDraft),
    };
    if (isCheckoutAllowed(draft) && draft.customer_name && draft.customer_email && draft.shipping_address) {
      await submitCheckout(
        ctx,
        [{ sku: normalizedSku, qty_kg: qtyKg, grind_size: draft.grind_size ?? null }],
        {
          customer_name: draft.customer_name,
          customer_email: draft.customer_email,
          shipping_address: draft.shipping_address,
        },
      );
      return;
    }
    if (chatId) {
      await saveOrderDraft(redis, chatId, draft);
    }
    await promptForCheckoutStep(ctx, draft, false);
  });

  bot.callbackQuery(/^order:([^:]+):([^:]+)$/, async (ctx) => {
    const sku = ctx.match[1];
    const qtyKg = normalizeQtyKg(ctx.match[2]);
    if (!qtyKg) {
      void safeAnswerCallbackQuery(ctx, { text: "Ukuran tidak valid" }).catch((err) =>
        console.warn("safeAnswerCallbackQuery failed:", err),
      );
      return;
    }
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const chatId = ctx.chat?.id;
    const baseDraft: OrderDraft = {
      sku,
      tier: qtyKgToTier(qtyKg),
      qty_kg: qtyKg,
      grind_size: null,
      brewing_method_confirmed: false,
      confirmed: false,
    };
    const draft: OrderDraft = {
      ...baseDraft,
      checkout_step: nextMissingStep(baseDraft),
    };
    if (chatId) {
      await saveOrderDraft(redis, chatId, draft);
    }
    await promptForCheckoutStep(ctx, draft, true);
  });

  bot.callbackQuery("checkout:confirm", async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const draft = await loadOrderDraft(redis, chatId);
    if (!isCheckoutAllowed(draft)) {
      const updated: OrderDraft = {
        ...draft,
        checkout_step: nextMissingStep(draft),
      };
      await saveOrderDraft(redis, chatId, updated);
      await promptForCheckoutStep(ctx, updated, true);
      return;
    }
    await submitCheckout(
      ctx,
      [{ sku: draft.sku, qty_kg: draft.qty_kg ?? tierToQtyKg(draft.tier), grind_size: draft.grind_size ?? null }],
      {
        customer_name: draft.customer_name as string,
        customer_email: draft.customer_email as string,
        shipping_address: draft.shipping_address as string,
      },
      ctx.callbackQuery.id,
    );
  });

  bot.command("cancel", async (ctx) => {
    const chatId = ctx.chat?.id;
    if (chatId) {
      await clearOrderDraft(redis, chatId);
    }
    await replyHtml(ctx, "Draft pesanan dibatalkan.");
  });

  bot.callbackQuery("checkout:cancel", async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const chatId = ctx.chat?.id;
    if (chatId) {
      await clearOrderDraft(redis, chatId);
    }
    await safeEditOrReply(ctx, "Draft pesanan dibatalkan.");
  });

  bot.callbackQuery("checkout:edit", async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const current = await loadOrderDraft(redis, chatId);
    const resetBase: OrderDraft = {
      ...current,
      customer_name: null,
      customer_email: null,
      shipping_address: null,
      confirmed: false,
    };
    const updated: OrderDraft = {
      ...resetBase,
      checkout_step: nextMissingStep(resetBase),
    };
    await saveOrderDraft(redis, chatId, updated);
    await promptForCheckoutStep(ctx, updated, true);
  });

  bot.callbackQuery(/^reorder:([^:]+)$/, async (ctx) => {
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const prevOrderId = ctx.match[1];
    const items = await resolveReorderItems(redis, prevOrderId);
    if (items.length === 0) {
      await replyHtml(ctx, "Data pesanan sebelumnya tidak ditemukan. Silakan pilih dari /menu.");
      return;
    }
    const first = items[0];
    const chatId = ctx.chat?.id;
    const baseDraft: OrderDraft = {
      sku: first.sku,
      tier: qtyKgToTier(first.qty_kg),
      qty_kg: first.qty_kg,
      grind_size: first.grind_size ?? null,
      brewing_method_confirmed: false,
      confirmed: false,
    };
    const draft: OrderDraft = {
      ...baseDraft,
      checkout_step: nextMissingStep(baseDraft),
    };
    if (isCheckoutAllowed(draft) && draft.customer_name && draft.customer_email && draft.shipping_address) {
      await submitCheckout(
        ctx,
        items,
        {
          customer_name: draft.customer_name,
          customer_email: draft.customer_email,
          shipping_address: draft.shipping_address,
        },
        ctx.callbackQuery.id,
      );
      return;
    }
    if (chatId) {
      await saveOrderDraft(redis, chatId, draft);
    }
    await promptForCheckoutStep(ctx, draft, true);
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
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    await handleStatus(ctx);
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
      const bodySnippet = redactText(await res.text().catch(() => ""), config);
      console.error({
        event: "cancel_failed",
        chatId,
        orderId: snap.orderId,
        status: res.status,
        bodySnippet,
      });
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
    void safeAnswerCallbackQuery(ctx).catch((err) => console.warn("safeAnswerCallbackQuery failed:", err));
    const orderId = ctx.match[1];
    await handleCancel(ctx, orderId, ctx.callbackQuery.id);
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
    console.log({
      event: "settle_attempted",
      chatId,
      orderId,
      nominal,
      status: res.status,
      ok: res.ok,
    });
    if (!res.ok) {
      const bodySnippet = redactText(await res.text().catch(() => ""), config);
      console.error({
        event: "settle_failed",
        chatId,
        orderId,
        nominal,
        status: res.status,
        bodySnippet,
      });
      await replyHtml(ctx, "Gagal memproses settlement.");
      return;
    }
    await replyHtml(
      ctx,
      `Settlement untuk <code>${escapeTelegramHtml(orderId)}</code> (Rp${nominal.toLocaleString("id-ID")}) diproses.`,
    );
  });

  bot.command("reset_preferensi", async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    await redis.incr(`rkb:epoch:${chatId}`);
    await clearOrderDraft(redis, chatId);
    await redis.del(`rkb:pref:${chatId}`);
    await replyHtml(
      ctx,
      "Preferensi seduh dan sesi percakapan telah di-reset. Silakan mulai konsultasi baru atau ketik /menu.",
    );
  });

  bot.on("message:text", async (ctx) => {
    const chatId = ctx.chat.id;
    const text = ctx.message.text;

    const activeDraft = await loadStoredOrderDraft(redis, chatId);
    if (
      activeDraft &&
      (activeDraft.checkout_step === "awaiting_name" ||
        activeDraft.checkout_step === "awaiting_email" ||
        activeDraft.checkout_step === "awaiting_address")
    ) {
      const trimmed = text.trim();
      let updatedBase: OrderDraft | null = null;
      if (activeDraft.checkout_step === "awaiting_name") {
        if (!isValidCustomerName(trimmed)) {
          await replyHtml(
            ctx,
            "Nama tidak valid. Masukkan <b>nama lengkap</b> (2–100 karakter):",
          );
          return;
        }
        updatedBase = { ...activeDraft, customer_name: trimmed };
      } else if (activeDraft.checkout_step === "awaiting_email") {
        if (!isValidCustomerEmail(trimmed)) {
          await replyHtml(
            ctx,
            "Format email tidak valid. Masukkan <b>alamat email</b> yang benar (maks. 254 karakter):",
          );
          return;
        }
        updatedBase = { ...activeDraft, customer_email: trimmed };
      } else if (activeDraft.checkout_step === "awaiting_address") {
        if (!isValidShippingAddress(trimmed)) {
          await replyHtml(
            ctx,
            "Alamat terlalu pendek atau terlalu panjang. Masukkan <b>alamat pengiriman lengkap</b> (5–500 karakter):",
          );
          return;
        }
        updatedBase = { ...activeDraft, shipping_address: trimmed };
      }

      if (updatedBase) {
        const updated: OrderDraft = {
          ...updatedBase,
          checkout_step: nextMissingStep(updatedBase),
        };
        await saveOrderDraft(redis, chatId, updated);
        await promptForCheckoutStep(ctx, updated, false);
        return;
      }
    }

    const breaker = await checkHermesBreaker(redis);

    if (!breaker.allowed) {
      await replyHtml(
        ctx,
        "Asisten AI sedang istirahat sejenak. Anda tetap bisa memesan kopi Argopuro langsung lewat menu di bawah:",
        buildWelcomeKeyboard(),
      );
      return;
    }

    const sessionVersion = await rotateIdleSessionEpoch(redis, chatId);
    const sessionId = `rkb:tg:${chatId}:v${sessionVersion}`;
    const startedAt = Date.now();
    void ctx.replyWithChatAction("typing").catch(() => undefined);

    let result: Awaited<ReturnType<typeof callHermesChat>>;
    try {
      result = await callHermesChat(
        config,
        { chatId, message: text, sessionVersion },
        downstreamFetch,
      );
    } catch (err) {
      const { errorName, errorMessage } = extractErrorMeta(err);
      console.error({
        event: "hermes_call_failed",
        chatId,
        sessionId,
        errorName,
        errorMessage,
        latencyMs: Date.now() - startedAt,
      });
      await recordHermesOutcome(redis, "TRANSIENT_FAILURE", breaker.isProbe);
      await replyHtml(
        ctx,
        "Maaf, layanan konsultasi tidak merespons. Silakan gunakan tombol menu:",
        buildWelcomeKeyboard(),
      );
      return;
    }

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
      console.error({
        event: "hermes_call_failed",
        chatId,
        sessionId,
        errorName: "HermesHttpError",
        errorMessage: `HTTP ${result.status}`,
        latencyMs: Date.now() - startedAt,
      });
      await recordHermesOutcome(redis, "TRANSIENT_FAILURE", breaker.isProbe);
      await replyHtml(
        ctx,
        "Maaf, layanan konsultasi sedang gangguan. Silakan gunakan tombol menu:",
        buildWelcomeKeyboard(),
      );
      return;
    }

    await recordHermesOutcome(redis, "SUCCESS", breaker.isProbe);
    const rawReply = result.reply ?? "";
    const envelope = parseHermesWireEnvelope(rawReply);
    const turnLog = {
      event: "hermes_turn" as const,
      chatId,
      sessionId,
      domain_status: envelope.domain_status,
      latencyMs: Date.now() - startedAt,
    };
    if (envelope.domain_status === "OK") {
      console.info(turnLog);
    } else {
      console.warn(turnLog);
    }
    if (
      rawReply.trim() !== "" &&
      envelope.reply === rawReply &&
      envelope.rkb_ux === null &&
      envelope.order_draft === null &&
      envelope.handoff_admin === null
    ) {
      console.warn({
        event: "hermes_wire_fallback",
        chatId,
        sessionId,
        rawLength: rawReply.length,
      });
    }

    let draftWithStep: OrderDraft | null = null;
    if (envelope.order_draft) {
      draftWithStep = {
        ...envelope.order_draft,
        checkout_step: nextMissingStep(envelope.order_draft),
      };
      await saveOrderDraft(redis, chatId, draftWithStep);
    }

    let microKeyboard: InlineKeyboard | undefined;
    if (envelope.rkb_ux && envelope.rkb_ux.microCta.length > 0) {
      const kb = new InlineKeyboard();
      let added = 0;
      for (const cta of envelope.rkb_ux.microCta) {
        const valid = safeCallbackData(cta.callback_data);
        if (valid) {
          kb.text(cta.label, valid);
          added++;
          if (added % 2 === 0) kb.row();
        }
      }
      if (added > 0) {
        microKeyboard = kb;
      }
    }

    try {
      await replyHtml(ctx, envelope.reply, microKeyboard);

      if (
        draftWithStep &&
        (draftWithStep.checkout_step === "awaiting_name" ||
          draftWithStep.checkout_step === "awaiting_email" ||
          draftWithStep.checkout_step === "awaiting_address")
      ) {
        await promptForCheckoutStep(ctx, draftWithStep, false);
      }
    } catch (replyErr) {
      const { errorName, errorMessage } = extractErrorMeta(replyErr);
      console.error({
        event: "telegram_reply_failed",
        chatId,
        sessionId,
        errorName,
        errorMessage,
        latencyMs: Date.now() - startedAt,
      });
    }

    if (envelope.handoff_admin && config.adminChatIds.length > 0) {
      const cardHtml = renderAdminHandoffCard(chatId, envelope.handoff_admin);
      for (const adminChatId of config.adminChatIds) {
        try {
          await bot.api.sendMessage(adminChatId, cardHtml, { parse_mode: "HTML" });
        } catch (err) {
          console.warn(`Failed to send admin handoff card to ${adminChatId}:`, err);
        }
      }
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
    try {
      await bot.api.setMyCommands(adminCommands, {
        scope: { type: "chat", chat_id: chatId },
      });
    } catch (error) {
      console.warn("registerBotCommands skipped admin chat scope", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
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
