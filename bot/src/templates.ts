import { InlineKeyboard } from "grammy";
import type { CheckoutStep, GrindSize, HandoffAdminPayload, OrderDraft } from "./clients";
import { escapeTelegramHtml, safeCallbackData } from "./html";

export interface CatalogMenuEntry {
  sku: string;
  nama_produk: string;
  harga_100g_idr?: number;
  harga_100g?: number;
  harga_200g?: number;
  harga_1kg?: number;
  stockKg?: number | null;
  status_aktif?: boolean;
}

export interface ProductDetailInput {
  sku: string;
  nama_produk: string;
  harga_100g_idr?: number;
  harga_100g?: number;
  stockKg?: number | null;
  origin?: string;
  process?: string;
  notes?: string;
}

export interface BrewGuideInput {
  sku: string;
  nama_produk: string;
  method?: string;
  ratio?: string;
  tempC?: number;
  grindSuggestion?: string;
}

export interface RenderedCard {
  html: string;
  keyboard: InlineKeyboard;
}

const GRIND_OPTIONS: readonly GrindSize[] = [
  "Whole Bean",
  "Giling Kasar",
  "Giling Sedang",
  "Giling Halus",
];

function pushSafeButton(kb: InlineKeyboard, label: string, rawData: string): boolean {
  const valid = safeCallbackData(rawData);
  if (!valid) return false;
  kb.text(label, valid);
  return true;
}

function formatIdr(amount: number): string {
  return `Rp ${amount.toLocaleString("id-ID")}`;
}

export function renderCatalogMenu(items: readonly CatalogMenuEntry[]): RenderedCard {
  const kb = new InlineKeyboard();

  if (items.length === 0) {
    pushSafeButton(kb, "Pesan RKB-ARG-CIKAS 100g", "order:RKB-ARG-CIKAS:0.1");
    pushSafeButton(kb, "200g", "order:RKB-ARG-CIKAS:0.2");
    kb.row();
    pushSafeButton(kb, "🔍 Detail Cikasur", "detail:RKB-ARG-CIKAS");
    pushSafeButton(kb, "📦 Cek Status", "status");
    return {
      html: "<b>Katalog Kopi Argopuro</b>\n• <b>Argopuro Cikasur</b> (<code>RKB-ARG-CIKAS</code>)",
      keyboard: kb,
    };
  }

  const lines = ["<b>Katalog Kopi Argopuro</b>"];
  for (const item of items) {
    const name = escapeTelegramHtml(item.nama_produk);
    const sku = escapeTelegramHtml(item.sku);
    const priceVal = item.harga_100g_idr ?? item.harga_100g;
    const price = priceVal ? ` — ${formatIdr(priceVal)}/100g` : "";
    const stock =
      typeof item.stockKg === "number" && Number.isFinite(item.stockKg)
        ? ` (Stok: ${item.stockKg} kg)`
        : "";
    lines.push(`• <b>${name}</b> (<code>${sku}</code>)${price}${stock}`);

    let rowHasButton = false;
    rowHasButton = pushSafeButton(kb, `Detail ${item.sku}`, `detail:${item.sku}`) || rowHasButton;
    rowHasButton = pushSafeButton(kb, "100g", `order:${item.sku}:0.1`) || rowHasButton;
    rowHasButton = pushSafeButton(kb, "200g", `order:${item.sku}:0.2`) || rowHasButton;
    rowHasButton = pushSafeButton(kb, "1kg", `order:${item.sku}:1`) || rowHasButton;
    if (rowHasButton) {
      kb.row();
    }
  }

  return {
    html: lines.join("\n"),
    keyboard: kb,
  };
}

export function renderProductDetail(item: ProductDetailInput): RenderedCard {
  const name = escapeTelegramHtml(item.nama_produk);
  const sku = escapeTelegramHtml(item.sku);
  const priceVal = item.harga_100g_idr ?? item.harga_100g;
  const stockText =
    typeof item.stockKg === "number" && Number.isFinite(item.stockKg)
      ? `${item.stockKg} kg`
      : "Tersedia";

  const lines = [
    `<b>${name}</b> (<code>${sku}</code>)`,
    ...(priceVal ? [`Harga 100g: <b>${formatIdr(priceVal)}</b>`] : []),
    `Stok: <b>${escapeTelegramHtml(stockText)}</b>`,
    ...(item.origin ? [`Asal: ${escapeTelegramHtml(item.origin)}`] : []),
    ...(item.process ? [`Proses: ${escapeTelegramHtml(item.process)}`] : []),
    ...(item.notes ? [`Profil Rasa: ${escapeTelegramHtml(item.notes)}`] : []),
  ];

  const kb = new InlineKeyboard();
  const b1 = pushSafeButton(kb, "🛒 100g", `order:${item.sku}:0.1`);
  const b2 = pushSafeButton(kb, "200g", `order:${item.sku}:0.2`);
  const b3 = pushSafeButton(kb, "1kg", `order:${item.sku}:1`);
  if (b1 || b2 || b3) {
    kb.row();
  }
  pushSafeButton(kb, "☕ Panduan Seduh", `brew:${item.sku}`);
  pushSafeButton(kb, "⬅️ Menu", "menu");

  return {
    html: lines.join("\n"),
    keyboard: kb,
  };
}

export function renderBrewGuide(input: BrewGuideInput): RenderedCard {
  const name = escapeTelegramHtml(input.nama_produk);
  const sku = escapeTelegramHtml(input.sku);
  const method = escapeTelegramHtml(input.method ?? "V60 Pour Over");
  const ratio = escapeTelegramHtml(input.ratio ?? "1:15 (15g kopi : 225ml air)");
  const tempC = Number.isFinite(input.tempC) ? input.tempC : 92;
  const grind = escapeTelegramHtml(input.grindSuggestion ?? "Giling Sedang (Medium)");

  const html = [
    `<b>Panduan Seduh — ${name}</b> (<code>${sku}</code>)`,
    `• Metode: <b>${method}</b>`,
    `• Rasio: ${ratio}`,
    `• Suhu Air: ${tempC}°C`,
    `• Rekomendasi Gilingan: ${grind}`,
  ].join("\n");

  const kb = new InlineKeyboard();
  pushSafeButton(kb, "🔍 Detail Produk", `detail:${input.sku}`);
  pushSafeButton(kb, "🛒 Pesan 100g", `order:${input.sku}:0.1`);
  kb.row();
  pushSafeButton(kb, "⬅️ Menu", "menu");

  return { html, keyboard: kb };
}

const CUSTOMER_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidCustomerName(val?: string | null): boolean {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return trimmed.length >= 2 && trimmed.length <= 100;
}

export function isValidCustomerEmail(val?: string | null): boolean {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return trimmed.length <= 254 && CUSTOMER_EMAIL_RE.test(trimmed);
}

export function isValidShippingAddress(val?: string | null): boolean {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return trimmed.length >= 5 && trimmed.length <= 500;
}

export function nextMissingStep(draft: OrderDraft | null): CheckoutStep {
  if (!draft || !draft.grind_size) return "awaiting_grind";
  if (draft.grind_size !== "Whole Bean" && !draft.brewing_method_confirmed) {
    return "awaiting_grind";
  }
  if (!isValidCustomerName(draft.customer_name)) return "awaiting_name";
  if (!isValidCustomerEmail(draft.customer_email)) return "awaiting_email";
  if (!isValidShippingAddress(draft.shipping_address)) return "awaiting_address";
  return "awaiting_confirm";
}

export function isCheckoutAllowed(draft: OrderDraft | null): boolean {
  if (!draft || !draft.grind_size) return false;
  if (draft.grind_size !== "Whole Bean" && draft.brewing_method_confirmed !== true) {
    return false;
  }
  return (
    isValidCustomerName(draft.customer_name) &&
    isValidCustomerEmail(draft.customer_email) &&
    isValidShippingAddress(draft.shipping_address)
  );
}

export function renderOrderSummary(draft: OrderDraft): RenderedCard {
  const sku = escapeTelegramHtml(draft.sku);
  const qtyLabel = escapeTelegramHtml(draft.qty_kg ? `${draft.qty_kg} kg` : draft.tier);
  const grind = escapeTelegramHtml(draft.grind_size ?? "Belum dipilih");
  const brewConfirmed = draft.brewing_method_confirmed ? "Sudah dikonfirmasi" : "Belum dikonfirmasi";

  const lines = [
    "<b>Ringkasan Draft Pesanan</b>",
    `• Produk: <code>${sku}</code> (${qtyLabel})`,
    `• Gilingan: <b>${grind}</b>`,
  ];

  if (draft.grind_size && draft.grind_size !== "Whole Bean") {
    lines.push(`• Metode Seduh: <b>${brewConfirmed}</b>`);
  }
  if (draft.customer_name) {
    lines.push(`• Nama: <b>${escapeTelegramHtml(draft.customer_name)}</b>`);
  }
  if (draft.customer_email) {
    lines.push(`• Email: <code>${escapeTelegramHtml(draft.customer_email)}</code>`);
  }
  if (draft.shipping_address) {
    lines.push(`• Alamat: ${escapeTelegramHtml(draft.shipping_address)}`);
  }

  const kb = new InlineKeyboard();
  for (let i = 0; i < GRIND_OPTIONS.length; i++) {
    const opt = GRIND_OPTIONS[i];
    const prefix = draft.grind_size === opt ? "✓ " : "";
    pushSafeButton(kb, `${prefix}${opt}`, `grind:${opt}`);
    if (i % 2 === 1) kb.row();
  }

  if (draft.grind_size && draft.grind_size !== "Whole Bean" && !draft.brewing_method_confirmed) {
    pushSafeButton(kb, "✅ Konfirmasi Metode Seduh", "brew_confirm:true");
    kb.row();
  }

  if (isCheckoutAllowed(draft)) {
    pushSafeButton(kb, "🛒 Konfirmasi Checkout", "checkout:confirm");
  }
  pushSafeButton(kb, "⬅️ Menu", "menu");

  return {
    html: lines.join("\n"),
    keyboard: kb,
  };
}

export function renderAdminHandoffCard(chatId: number, handoff: HandoffAdminPayload): string {
  const reason = escapeTelegramHtml(handoff.reason);
  const summary = escapeTelegramHtml(handoff.summary);
  const lines = [
    "<b>🚨 Admin Handoff</b>",
    `• Chat ID: <code>${chatId}</code>`,
    `• Alasan: <b>${reason}</b>`,
    ...(handoff.priority ? [`• Prioritas: <b>${escapeTelegramHtml(handoff.priority)}</b>`] : []),
    ...(handoff.ticket_id ? [`• Tiket: <code>${escapeTelegramHtml(handoff.ticket_id)}</code>`] : []),
    `• Ringkasan: ${summary}`,
  ];
  return lines.join("\n");
}
