---
id: TECH-047
title: "Optional grind_size PDF Sub-Line Rendering and Deploy-Ordered WF-05 Propagation"
feature_slug: "pdf-compilation"
status: accepted
author: "architect"
origin_issue: "RKB-012"
one_way_doors: ["workers/**", "workflows/**"]
related_dossiers: ["TECH-010", "TECH-015", "TECH-043", "TECH-046"]
created_at: "2026-12-06"
---

# TECH-047: Optional `grind_size` PDF Sub-Line Rendering and Deploy-Ordered `WF-05` Propagation

> **One-Way Door Notice (`[One-Way Door]`):** Modifies `workers/src/pdf/**` (`workers/**`, `TKT-025`) and `workflows/wf05-delivery.json` (`workflows/**`, `TKT-026`).
> **Strict Deploy-Order Gate:** `TKT-025` (`workers/src/pdf/` deployed to `rkb-pdf-worker-preprod` / `pdf-staging`) MUST be completed and verified **before** `TKT-026` (`WF-05`) is deployed/activated. Per `TECH-043`, `sanitize.ts` rejects unknown item keys with `400 RKB_INVALID_PAYLOAD` and `WF-05` fails fast in `1` attempt.

---

## 1. Architectural Decisions & Contracts

### 1.1 PDF Worker Schema (`workers/src/pdf/types.ts`, `workers/src/pdf/sanitize.ts`)

1. **`InvoiceLineItem` (`workers/src/pdf/types.ts`)**:
   ```ts
   export interface InvoiceLineItem {
     readonly sku: string;
     readonly description: string;
     readonly qty: number;
     readonly unitPriceIdr: number;
     readonly subtotalIdr: number;
     readonly grind_size?: string | null;
   }
   ```
   *(Matches the `shipping_address?: string | null` snake_case convention at `types.ts:18`.)*

2. **`ALLOWED_ITEM_KEYS` & `validateLineItem` (`workers/src/pdf/sanitize.ts:51-57, 180-211`)**:
   - Add `"grind_size"` to `ALLOWED_ITEM_KEYS`.
   - Validate `rawItem.grind_size`:
     - `undefined` or `null` -> valid, normalize to `null` (or omit) on returned `InvoiceLineItem`.
     - Otherwise MUST be a bounded string (`1..32` chars via `isBoundedString(rawItem.grind_size, 1, 32)`), else return `items[${index}].grind_size must be a string of length 1..32 or null`.
   - Empty string `""` is rejected (`400 RKB_INVALID_PAYLOAD`) or normalized by `WF-05` before sending (omitted when empty).

### 1.2 PDF Sub-Line Rendering (`workers/src/pdf/compile.ts`)

1. **No Inline Truncation**:
   - Keep `fitTextToWidth("${sku} - ${description}", fontRegular, 9.5, DESC_MAX_WIDTH_PT)` (`DESC_MAX_WIDTH_PT = 248`) untouched for the primary item line.
2. **Muted Sub-Line When `item.grind_size` Is Present**:
   - When `item.grind_size` is non-empty after `sanitizeWinAnsi(item.grind_size)`:
     - Render `fitTextToWidth(`Giling: ${grindText}`, fontRegular, 8, DESC_MAX_WIDTH_PT)` at `x: MARGIN_LEFT`, `y: y - 11`, `size: 8`, `font: fontRegular`, `color: INK_MUTED`.
     - Advance `y` by `ROW_HEIGHT_WITH_GRIND_PT = 30` (instead of `ROW_HEIGHT_PT = 22`).
     - Check pagination threshold `rowsOnPage >= MAX_ROWS_PER_PAGE || y < MIN_ITEM_Y` (`220`) and `y - FOOTER_CLEARANCE_Y < TOTALS_REQUIRED_HEIGHT` (`140`) before rendering each item and totals block so multi-page invoices never overlap `FOOTER_Y = 56`.
3. **WinAnsi & CPU Budget**:
   - `sanitizeWinAnsi` handles arbitrary UTF-8 cleanly; `< 50 ms` V8 CPU budget is preserved.

### 1.3 `WF-05` Delivery (`workflows/wf05-delivery.json`)

1. **`Init Context & Claim TG Lock`**:
   - Map `input.items` preserving optional `grind_size` **only** when non-empty:
     ```js
     const items = (Array.isArray(input.items) ? input.items : []).map((it) => {
       const rawGrind = typeof it?.grind_size === 'string' ? it.grind_size.trim() : '';
       return {
         sku: String(it?.sku || '').trim(),
         description: String(it?.description || '').trim(),
         qty: Number(it?.qty),
         unitPriceIdr: Number(it?.unitPriceIdr),
         subtotalIdr: Number(it?.subtotalIdr),
         ...(rawGrind ? { grind_size: rawGrind.slice(0, 32) } : {}),
       };
     });
     ```
   - Legacy `order:{orderId}:meta` items without `grind_size` omit the key cleanly and remain `200 OK`.
2. **Delivery Caption & Email Summary (`tgCaption`, `emailHtml`)**:
   - Build an `itemSummary` line from `items` (e.g., `items.map((it) => it.grind_size ? `${it.description} [${it.grind_size}]` : it.description).join(', ')`) and include it in `tgCaption` (escaped) and `emailHtml` (HTML-escaped) when non-empty.

---

## 2. Verification Matrix

- **`TKT-025` (`workers/src/pdf/`)**:
  - `bun test workers/tests/pdf.test.ts` (`L2`)
  - `.agents/scripts/edge/cli.ts check` (`L0`)
  - `npx wrangler deploy --dry-run --env preprod` (from `workers/src/pdf/`)
- **`TKT-026` (`workflows/wf05-delivery.json`)**:
  - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json` (`L2`)
  - `mise run validate:workflows:deep`
