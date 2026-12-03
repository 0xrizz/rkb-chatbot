# TECH-023: WF-03 Redis `stock:{sku}` NX Initialization from `Katalog_Kopi`

- **Issue:** `RKB-111`
- **Feature:** `catalog-discovery` (`.scratch/catalog-discovery/spec.draft.md`)
- **Status:** Accepted (Staging)

## 1. Decision

Extend `WF-03` (`workflows/wf03-refresh-catalog.json`) to initialize `stock:{sku}` in Redis using `SET stock:{sku} <stok_kg> NX` for every active SKU validated from `Katalog_Kopi`, without exceeding the 25-node budget (`<= 25`) or overwriting active order stock deductions.

## 2. Architecture & Contracts

- After `Validate Canonical 8 SKUs` succeeds, execute `SET stock:{sku} <stok_kg_fixed_2> NX` over `node:net` RESP2 TCP (`rkb-redis:6379`) for each active SKU (or inside a single `Seed Missing Stock NX` Code node / existing cache step, keeping total nodes `<= 25` and `active: false` in git).
- `NX` guarantees existing `stock:{sku}` balances (already decremented by `reserve_stock.lua` or restored by `rollback_order.lua`) are never clobbered on 4-minute catalog refreshes.
- `stok_kg` is formatted to 2 decimal places (`Number(item.stok_kg).toFixed(2)`) matching `reserve_stock.lua` integer-gram expectations.
