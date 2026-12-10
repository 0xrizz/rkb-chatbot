import { expect, test } from "bun:test";
import {
  renderAdminHandoffCard,
  renderBrewGuide,
  renderCatalogMenu,
  renderOrderSummary,
  renderProductDetail,
} from "../src/templates";

test("renderCatalogMenu and renderBrewGuide emit zero em dashes", () => {
  const catalog = renderCatalogMenu([
    { sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur", harga_100g_idr: 85000, stockKg: 2.5 },
  ]);
  expect(catalog.html).not.toContain("—");
  expect(catalog.html).toContain("<b>Argopuro Cikasur</b> (<code>RKB-ARG-CIKAS</code>)");
  expect(catalog.html).toContain("Rp 85.000/100g");
  expect(catalog.html).toContain("(Stok: 2.5 kg)");

  const catalogCallbacks = catalog.keyboard.inline_keyboard
    .flat()
    .map((b) => ("callback_data" in b ? b.callback_data : ""))
    .filter(Boolean);
  expect(catalogCallbacks).toEqual([
    "detail:RKB-ARG-CIKAS",
    "order:RKB-ARG-CIKAS:0.1",
    "order:RKB-ARG-CIKAS:0.2",
    "order:RKB-ARG-CIKAS:1",
  ]);

  const guide = renderBrewGuide({ sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur <Test>" });
  expect(guide.html).not.toContain("—");
  expect(guide.html).toContain("<b>Panduan Seduh: Argopuro Cikasur &lt;Test&gt;</b> (<code>RKB-ARG-CIKAS</code>)");

  const guideCallbacks = guide.keyboard.inline_keyboard
    .flat()
    .map((b) => ("callback_data" in b ? b.callback_data : ""))
    .filter(Boolean);
  expect(guideCallbacks).toEqual(["detail:RKB-ARG-CIKAS", "order:RKB-ARG-CIKAS:0.1", "menu"]);
});

test("all other template renderers emit zero em dashes and escape HTML", () => {
  const detail = renderProductDetail({
    sku: "RKB-ARG-CIKAS",
    nama_produk: "Argopuro <Cikasur>",
    harga_100g_idr: 85000,
    stockKg: 3,
    origin: "Argopuro",
    process: "Natural",
    notes: "Berry & Cacao",
  });
  expect(detail.html).not.toContain("—");
  expect(detail.html).toContain("Argopuro &lt;Cikasur&gt;");

  const summary = renderOrderSummary({
    sku: "RKB-ARG-CIKAS",
    tier: "100g",
    qty_kg: 0.1,
    grind_size: "Giling Sedang",
    brewing_method_confirmed: true,
    customer_name: "Budi",
    customer_email: "budi@example.com",
    shipping_address: "Jl. Kopi No. 1",
    confirmed: false,
  });
  expect(summary.html).not.toContain("—");

  const handoff = renderAdminHandoffCard(12345, {
    reason: "Custom inquiry",
    summary: "Customer <wants> bulk order",
    priority: "high",
    ticket_id: "HND-001",
  });
  expect(handoff).not.toContain("—");
  expect(handoff).toContain("Customer &lt;wants&gt; bulk order");
});
