# Pre-Prod Live QA Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore live catalog stock visibility, conversational and button-driven checkout with mandatory customer details collection, `order:meta` email/address persistence, and zero-token deterministic routing for `/menu`, `detail:`, `brew:`, `/batal`, and `cancel:` in `rkb-chatbot` pre-prod.

**Architecture:** Execute three scope-disjoint waves (`Wave 1: RKB-LIVE-101, RKB-LIVE-102, RKB-LIVE-103` -> `Wave 2: RKB-LIVE-104` -> `Wave 3: RKB-LIVE-105`) governed by `TECH-027`, followed by a pre-prod container rebuild (`rkb-hermes-preprod`), n8n workflow sync (`rkb-n8n-preprod`), and `PREPROD_E2E=1` verification. Hermes remains strictly read-only on Redis (`GET cache:katalog_kopi` + `MGET stock:<SKU>`) and emits structured `order_draft` intents, while `WF-02` enforces canonical tiers (`100g`, `200g`, `1kg`) and `session:${chatId}` customer profile completeness before delegating to `WF-07`.

**Tech Stack:** Python 3.12 (`hermes/plugins/rkb_catalog`, `rkb_wiki`, `pytest`), n8n workflow JSON (`workflows/wf02-intake.json`, `workflows/wf07-checkout.json`), Bun (`bun test`), Redis 7.2 (`rkb-redis-preprod`), Docker Compose (`docker-compose.preprod.yml`).

**Spec:** [.scratch/preprod-live-qa-fixes/spec.draft.md](file:///home/rizz/dev/rkb-chatbot/.scratch/preprod-live-qa-fixes/spec.draft.md) | **Dossier:** [.scratch/preprod-live-qa-fixes/dossiers/TECH-027-live-qa-fixes.md](file:///home/rizz/dev/rkb-chatbot/.scratch/preprod-live-qa-fixes/dossiers/TECH-027-live-qa-fixes.md)

## Global Constraints

- **[One-Way Door] Approval Notice:** `TECH-027` explicitly approves `approved_one_way_doors: ["hermes/**", "workflows/**"]` for `RKB-LIVE-101`..`RKB-LIVE-105`.
- Every workflow JSON in `workflows/` MUST keep `active: false` in git and `<= 25` nodes (`WF-02` is already at `25/25` nodes — zero new nodes allowed).
- `WF-03` (`workflows/wf03-refresh-catalog.json`), `WF-04`, `WF-05`, and Google Sheets (`Katalog_Kopi` read-only) MUST NOT be modified.
- `hermes/` holds zero Tier 2 settlement authority (never mutates `stock:<SKU>`, `order:*`, or ZSET payment codes).
- `tests/e2e/**` is protected by `evaluateTestsE2eLock`: `implementer` and `patch-subagent` MUST NOT edit `tests/e2e/rkb-preprod-e2e.test.ts`.
- Use granular verification commands (`pytest ...`, `bun test ...`, `mise run validate:workflows:deep`); aggregate `mise run lint` and `mise run test` are prohibited.

## Review Focus

- **Offline unit tests vs live Redis `MGET` fail-closed behavior:** Mock Redis clients in existing unit tests may implement `.get()` without `.mget()`. `rkb_lookup_catalog` MUST fail closed to `0` when `mget` is present and returns `None` for `stock:<SKU>`, while preserving cached `stok_tersedia_kg`/`stok` fallback only when the client lacks `mget` (exercised in Task 1).
- **Direct internal `POST /webhook/checkout` backward compatibility:** Automated E2E callers (`tests/e2e/rkb-preprod-e2e.test.ts`) call `POST /webhook/checkout` without `customer_email` or `shipping_address`. `WF-07` MUST persist provided values into `order:${orderId}:meta` and supply safe fallback defaults on direct webhook calls (exercised in Task 3).
- **Non-canonical tier injection (`std`, `500g`):** `WF-02` `parseQtyKg` currently defaults unknown tiers to `'0.25'`. Both `order:<SKU>:<tier>` callbacks and Hermes `order_draft` MUST reject tiers outside `{100g, 200g, 1kg}` with a canonical tier prompt instead of invoking `WF-07` (exercised in Task 4).
- **Forged `cancel:<order_id>` cross-chat cancellation:** `WF-02` MUST verify `from_id === chat_id` and that `order_id` belongs to `session:${chatId}` or `order:${orderId}:meta.chat_id === chatId` before calling `WF-06` (exercised in Task 5).
- **`WF-02` node budget & Telegram HTML/callback bounds:** `WF-02` has `25` nodes; `Route Deterministic Command` MUST handle `/menu`, `menu`, `detail:<SKU>`, `brew:<SKU>`, `/batal`, and `cancel:<order_id>` inside existing nodes with `<= 4096` char escaped HTML, `<= 40` char labels, and `<= 64` byte `callback_data` (exercised in Task 5).

---

## Wave Execution Sequence

1. **Wave 1 (Parallel, `blocked_by: []`):**
   - `RKB-LIVE-101` (`L1`): `hermes/plugins/rkb_catalog/__init__.py`, `hermes/tests/test_rkb_catalog.py`, `hermes/tests/test_wire_integration.py`
   - `RKB-LIVE-102` (`L1`): `hermes/SOUL.md`, `hermes/knowledge/telegram-ui-templates.md`, `hermes/tests/test_rkb_wiki.py`, `hermes/tests/test_lockdown_config.py`
   - `RKB-LIVE-103` (`L2`): `workflows/wf07-checkout.json`, `workflows/tests/checkout.test.ts`
2. **Wave 2 (`blocked_by: [RKB-LIVE-102, RKB-LIVE-103]`):**
   - `RKB-LIVE-104` (`L2`): `workflows/wf02-intake.json`, `workflows/tests/intake.test.ts`
3. **Wave 3 (`blocked_by: [RKB-LIVE-104]`):**
   - `RKB-LIVE-105` (`L2`): `workflows/wf02-intake.json`, `workflows/tests/intake.test.ts`
4. **Pre-Prod Rebuild, Sync & L4 Gate:**
   - Rebuild `rkb-hermes-preprod`, sync `WF-07` & `WF-02` into `rkb-n8n-preprod`, and run `PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts`.

---

### Task 1 (`RKB-LIVE-101`): `rkb_catalog` `stok_tersedia_kg` Schema Parity & Redis `MGET` Live Stock Overlay

**Files:**
- Modify: `hermes/plugins/rkb_catalog/__init__.py:106-143`
- Test: `hermes/tests/test_rkb_catalog.py`
- Test: `hermes/tests/test_wire_integration.py`

**Interfaces:**
- Consumes: `cache:katalog_kopi` JSON written by `WF-03` (`stok_tersedia_kg`, `status_aktif`, `sku`) and Redis `MGET stock:<SKU>` string balances.
- Produces: `rkb_lookup_catalog(args: dict[str, Any] | None = None) -> str` returning JSON `{"items": [...], "count": int}` with live `stok_tersedia_kg` overlaid from Redis.

- [ ] **Step 1 (`RED`): Transition lease and add failing tests in `hermes/tests/test_rkb_catalog.py` and `hermes/tests/test_wire_integration.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-101 --phase RED --json
```

Add tests asserting:
1. `test_lookup_catalog_reads_stok_tersedia_kg_and_mget_overlay`: `cache:katalog_kopi` has `RKB-ARG-CIKAS` with `stok_tersedia_kg: 25` and `RKB-ARG-TAPAI` with `stok_tersedia_kg: 15`; fake Redis `mget` returns `["24.60", None]`; result includes only `RKB-ARG-CIKAS` with `stok_tersedia_kg == 24.6` (`RKB-ARG-TAPAI` fails closed to `0` and is excluded).
2. `test_lookup_catalog_falls_back_to_stok_when_no_mget`: fake Redis without `mget` method reads `stok_tersedia_kg` or legacy `stok` cleanly.

- [ ] **Step 2 (`RED`): Run `pytest` to verify failure**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_catalog.py hermes/tests/test_wire_integration.py`
Expected: FAIL (`count == 0` because `_is_active_canonical` reads `item.get("stok", 0)` instead of `stok_tersedia_kg`).

- [ ] **Step 3 (`GREEN`): Transition lease and implement `_read_stock_kg` + single `MGET` overlay in `hermes/plugins/rkb_catalog/__init__.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-101 --phase GREEN --json
```

In `hermes/plugins/rkb_catalog/__init__.py`:
1. Add helper `_parse_stock_kg(item: dict[str, Any]) -> float`: reads `item.get("stok_tersedia_kg")` first, falling back to `item.get("stok", 0)` when `None`, rejecting `bool` and non-numeric values.
2. In `rkb_lookup_catalog`, if `callable(getattr(client, "mget", None))` and `items` is non-empty, perform one `client.mget([f"stock:{sku}" for sku in candidate_skus])` call; map missing (`None`) or invalid values to `0.0` (fail closed), and update `item["stok_tersedia_kg"]` to the live float.
3. Update `_is_active_canonical(item)` to check `_parse_stock_kg(item) > 0`.

- [ ] **Step 4 (`GREEN` / `REFACTOR`): Verify tests, `tdd audit`, `edge check`, and `sdd validate`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-101 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_catalog.py hermes/tests/test_wire_integration.py
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun run .agents/scripts/sdd/cli.ts validate --feature preprod-live-qa-fixes --json
```
Expected: All `pytest` assertions pass, `audit` & `edge check` & `sdd validate` exit `0`.

- [ ] **Step 5: Commit `RKB-LIVE-101`**

```bash
git add hermes/plugins/rkb_catalog/__init__.py hermes/tests/test_rkb_catalog.py hermes/tests/test_wire_integration.py
git commit -m "fix(hermes): read stok_tersedia_kg and fail-closed MGET overlay (RKB-LIVE-101)"
```

---

### Task 2 (`RKB-LIVE-102`): Hermes `SOUL.md` `order_draft` Wire Contract & Knowledge Telegram UI Templates

**Files:**
- Modify: `hermes/SOUL.md:29-47`
- Create: `hermes/knowledge/telegram-ui-templates.md`
- Test: `hermes/tests/test_rkb_wiki.py`
- Test: `hermes/tests/test_lockdown_config.py`

**Interfaces:**
- Consumes: `TECH-027` §3.4 `HermesWireResponse` (`order_draft` schema) and `rkb_wiki.build_wiki_index`.
- Produces: Lean `hermes/SOUL.md` `order_draft` + canonical tier (`100g|200g|1kg`) rules and `hermes/knowledge/telegram-ui-templates.md` indexed into `wiki.db`.

- [ ] **Step 1 (`RED`): Transition lease and add failing tests in `hermes/tests/test_rkb_wiki.py` and `hermes/tests/test_lockdown_config.py`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-102 --phase RED --json
```

Add tests asserting:
1. In `test_rkb_wiki.py`: `build_wiki_index` on `hermes/knowledge/` indexes `telegram-ui-templates.md`, and `rkb_search_wiki("telegram ui template")` returns snippets containing `100g`, `200g`, `1kg` and zero `std` tier callbacks.
2. In `test_lockdown_config.py`: `hermes/SOUL.md` documents `order_draft` (`sku`, `tier`, `customer_name`, `customer_email`, `shipping_address`, `confirmed`) and restricts `microCta` tiers to `100g|200g|1kg`.

- [ ] **Step 2 (`RED`): Run `pytest` to verify failure**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py hermes/tests/test_lockdown_config.py`
Expected: FAIL (`telegram-ui-templates.md` missing and `order_draft` absent in `SOUL.md`).

- [ ] **Step 3 (`GREEN`): Update `hermes/SOUL.md` and create `hermes/knowledge/telegram-ui-templates.md`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-102 --phase GREEN --json
```

1. In `hermes/SOUL.md` (§ Format Respons Wire), add optional `"order_draft"` (`null` or `{ "sku", "tier": "100g | 200g | 1kg", "customer_name", "customer_email", "shipping_address", "confirmed" }`) and explicitly forbid non-canonical tiers (`std`) in `microCta` and `order_draft`. Keep `SOUL.md` compact (no long HTML templates inline).
2. Create `hermes/knowledge/telegram-ui-templates.md` with reusable Telegram HTML (`<b>`, `<i>`, `<code>`) and `rkb_ux` `microCta` patterns for catalog cards, variant details, brew guides, and canonical `100g`/`200g`/`1kg` order buttons.

- [ ] **Step 4 (`GREEN` / `REFACTOR`): Verify tests, `tdd audit`, and `sdd validate`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-102 --phase REFACTOR --json
PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py hermes/tests/test_lockdown_config.py
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
bun run .agents/scripts/sdd/cli.ts validate --feature preprod-live-qa-fixes --json
```
Expected: All `pytest` assertions pass, `audit` & `sdd validate` exit `0`.

- [ ] **Step 5: Commit `RKB-LIVE-102`**

```bash
git add hermes/SOUL.md hermes/knowledge/telegram-ui-templates.md hermes/tests/test_rkb_wiki.py hermes/tests/test_lockdown_config.py
git commit -m "feat(hermes): add order_draft wire contract and FTS5 UI templates (RKB-LIVE-102)"
```

---

### Task 3 (`RKB-LIVE-103`): `WF-07` Checkout `customer_email` & `shipping_address` Persistence in `order:meta`

**Files:**
- Modify: `workflows/wf07-checkout.json:19-24,142-154`
- Test: `workflows/tests/checkout.test.ts`

**Interfaces:**
- Consumes: `WF-02` `Execute Workflow` input (`chat_id`, `order_id`, `customer_name`, `customer_email`, `shipping_address`, `trace_id`, `items`) or direct `POST /webhook/checkout`.
- Produces: `order:${orderId}:meta` JSON containing `customer_email` and `shipping_address` (with safe fallback defaults on direct internal webhook calls), verified by `WF-04` -> `WF-05`.

- [ ] **Step 1 (`RED`): Transition lease and add failing tests in `workflows/tests/checkout.test.ts`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-103 --phase RED --json
```

Add tests in `workflows/tests/checkout.test.ts` asserting:
1. `wf07-exec-trigger` declares `customer_email` and `shipping_address` string inputs.
2. `Alloc Paycode & Init Order` persists provided `customer_email` (`"budi@example.com"`) and `shipping_address` (`"Jl. Argopuro 12, Jember"`) into `order:${orderId}:meta`.
3. Direct `POST /webhook/checkout` omitting `customer_email` / `shipping_address` succeeds with safe fallback defaults (`customer_email: raw.customer_email || $env.PREPROD_FALLBACK_EMAIL || ""`, `shipping_address: raw.shipping_address || "Ambil di Roastery / Belum diisi"`).

- [ ] **Step 2 (`RED`): Run `checkout.test.ts` to verify failure**

Run: `bun test workflows/tests/checkout.test.ts`
Expected: FAIL (`customer_email` and `shipping_address` missing from `order:${orderId}:meta`).

- [ ] **Step 3 (`GREEN`): Update `workflows/wf07-checkout.json` (`wf07-exec-trigger` and `wf07-alloc-paycode`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-103 --phase GREEN --json
```

In `workflows/wf07-checkout.json`:
1. Add `{ "name": "customer_email", "type": "string" }` and `{ "name": "shipping_address", "type": "string" }` to `wf07-exec-trigger.parameters.workflowInputs.values`.
2. In `wf07-alloc-paycode` (`Alloc Paycode & Init Order`), read `customerEmail` and `shippingAddress` from `raw` with safe fallback defaults, and include `customer_email` and `shipping_address` in `metaPayload` written to `order:${orderId}:meta`. Keep `active: false` and node count `<= 25` (`22` nodes).

- [ ] **Step 4 (`GREEN` / `REFACTOR`): Verify `checkout.test.ts`, deep workflow validation, `edge check`, and `sdd validate`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-103 --phase REFACTOR --json
bun test workflows/tests/checkout.test.ts
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun run .agents/scripts/sdd/cli.ts validate --feature preprod-live-qa-fixes --json
```
Expected: `checkout.test.ts` passes, `validate:workflows:deep` passes (`<= 25` nodes), `edge check` & `sdd validate` exit `0`.

- [ ] **Step 5: Commit `RKB-LIVE-103`**

```bash
git add workflows/wf07-checkout.json workflows/tests/checkout.test.ts
git commit -m "fix(workflows): persist customer_email and shipping_address in WF-07 order:meta (RKB-LIVE-103)"
```

---

### Task 4 (`RKB-LIVE-104`): `WF-02` Pre-Checkout Customer Form Gate, Canonical Tier Parsing & `order_draft` Handoff

**Files:**
- Modify: `workflows/wf02-intake.json:247-260,629-640,753-785`
- Test: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `RKB-LIVE-102` (`order_draft` wire JSON), `RKB-LIVE-103` (`WF-07` `customer_email` & `shipping_address` inputs), and `session:${chatId}` Redis Hash.
- Produces: `WF-02` customer-data state gate (`awaiting_name` -> `awaiting_email` -> `awaiting_address` -> `awaiting_confirm`), strict canonical `parseQtyKg` (`100g|200g|1kg` only), and `Invoke WF-07 Checkout` forwarding `customer_email` and `shipping_address`.

- [ ] **Step 1 (`RED`): Transition lease and add failing tests in `workflows/tests/intake.test.ts`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-104 --phase RED --json
```

Add tests in `workflows/tests/intake.test.ts` asserting:
1. `order:RKB-ARG-CIKAS:std` is rejected with a canonical tier prompt (`100g`, `200g`, `1kg`) and does NOT invoke `WF-07`.
2. `order:RKB-ARG-CIKAS:100g` or confirmed Hermes `order_draft` when `session:${chatId}` lacks `customer_email` / `shipping_address` stores `pending_checkout_sku`, `pending_checkout_tier`, and `checkout_step` in `session:${chatId}` and prompts for the missing field without calling `WF-07`.
3. Submitting valid `customer_name`, `customer_email` (basic email validation), and `shipping_address` persists them in `session:${chatId}` (`EX 86400`) and invokes `WF-07` with `sku`, `qty_kg`, `customer_name`, `customer_email`, and `shipping_address`.

- [ ] **Step 2 (`RED`): Run `intake.test.ts` to verify failure**

Run: `bun test workflows/tests/intake.test.ts`
Expected: FAIL (`std` silently maps to `0.25`, and `order_draft` / customer form gate is not implemented).

- [ ] **Step 3 (`GREEN`): Update `workflows/wf02-intake.json` inside existing nodes (`<= 25` nodes)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-104 --phase GREEN --json
```

In `workflows/wf02-intake.json` (preserving exact `25` node count and `active: false`):
1. In `Route Deterministic Command`: replace `parseQtyKg` silent `'0.25'` fallback with strict canonical `{ '100g': '0.1', '200g': '0.2', '1kg': '1' }` lookup; reject invalid tiers with canonical inline keyboard buttons (`100g`, `200g`, `1kg`). Add `session:${chatId}` customer-data state machine (`checkout_step`: `awaiting_name | awaiting_email | awaiting_address | awaiting_confirm`) before setting `deterministic_route: 'checkout_delegate'`.
2. In `Evaluate Hermes Response`: parse `structured.order_draft` (`sku`, `tier`, `customer_name`, `customer_email`, `shipping_address`, `confirmed`) when `confirmed === true` and `tier` is canonical; route through the same `session:${chatId}` customer-data gate so `WF-07` is never called until all 3 fields are valid.
3. In `Invoke WF-07 Checkout`: add `customer_email` and `shipping_address` mappings to `workflowInputs.value`.

- [ ] **Step 4 (`GREEN` / `REFACTOR`): Verify `intake.test.ts`, deep workflow validation, `edge check`, and `sdd validate`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-104 --phase REFACTOR --json
bun test workflows/tests/intake.test.ts
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun run .agents/scripts/sdd/cli.ts validate --feature preprod-live-qa-fixes --json
```
Expected: `intake.test.ts` passes, `WF-02` has `25` nodes (`<= 25`), `edge check` & `sdd validate` exit `0`.

- [ ] **Step 5: Commit `RKB-LIVE-104`**

```bash
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "feat(workflows): add WF-02 customer form gate, strict tiers, and order_draft handoff (RKB-LIVE-104)"
```

---

### Task 5 (`RKB-LIVE-105`): `WF-02` Deterministic 0-Token Routing (`/menu`, `detail`, `brew`, `/batal` Gate & `cancel`)

**Files:**
- Modify: `workflows/wf02-intake.json:629-640`
- Test: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `cache:katalog_kopi`, `MGET stock:<SKU>`, `session:${chatId}`, `order:${orderId}:status`, `order:${orderId}:meta`, and `WF-06` (`/webhook/cancel-order`).
- Produces: 0-token deterministic `Route Deterministic Command` handlers for `/menu`, `menu`, `detail:<SKU>`, `brew:<SKU>`, `/batal`, and `cancel:<order_id>` within `WF-02`'s `25` node budget.

- [ ] **Step 1 (`RED`): Transition lease and add failing tests in `workflows/tests/intake.test.ts`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-105 --phase RED --json
```

Add tests in `workflows/tests/intake.test.ts` asserting:
1. `/menu` and `callback_data: "menu"` read `cache:katalog_kopi` + `MGET stock:<SKU>` and return escaped Telegram HTML + canonical buttons with `0` Hermes HTTP calls; missing `cache:katalog_kopi` returns a polite Indonesian retry notice without crashing.
2. `detail:<SKU>` and `brew:<SKU>` return deterministic escaped HTML and canonical buttons (`100g`/`200g`/`1kg`) with `0` Hermes HTTP calls.
3. `/batal` checks `session:${chatId}.order_id` and `order:${orderId}:status === "PENDING_PAYMENT"`, rendering order summary + `Ya, Batalkan` (`cancel:<order_id>`) and `Lanjut Bayar` buttons without calling `WF-06`.
4. `cancel:<order_id>` verifies `from_id === chat_id` and `order_id` ownership (`session:${chatId}` or `order:${orderId}:meta.chat_id === chatId`) before invoking `WF-06`, rejecting forged cross-chat `cancel:<order_id>` with `403 RKB_CALLBACK_UNAUTHORIZED`.

- [ ] **Step 2 (`RED`): Run `intake.test.ts` to verify failure**

Run: `bun test workflows/tests/intake.test.ts`
Expected: FAIL (`/menu`, `detail:`, `brew:`, `/batal`, `cancel:` fall through to `handled: false, deterministic_route: 'hermes'`).

- [ ] **Step 3 (`GREEN`): Implement 0-token deterministic routes in `Route Deterministic Command` (`workflows/wf02-intake.json`)**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-105 --phase GREEN --json
```

In `Route Deterministic Command` (`workflows/wf02-intake.json`), preserving `25` nodes and `active: false`:
1. Add `cancel:` to `isSensitiveCb` ownership check (`from_id === chat_id`) and verify `order_id` belongs to `session:${chatId}` or `order:${orderId}:meta.chat_id === chatId`.
2. Add deterministic handlers for `/menu` & `callbackData === 'menu'`, `detail:<SKU>`, `brew:<SKU>`, `/batal`, and `cancel:<order_id>` using `escapeHtml`, `clampSafe(..., 4096)`, `<= 40` char button labels, and `<= 64` byte `callback_data`.

- [ ] **Step 4 (`GREEN` / `REFACTOR`): Verify `intake.test.ts`, deep workflow validation, `edge check`, and `sdd validate`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-LIVE-105 --phase REFACTOR --json
bun test workflows/tests/intake.test.ts
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
bun run .agents/scripts/sdd/cli.ts validate --feature preprod-live-qa-fixes --json
```
Expected: `intake.test.ts` passes (`0` Hermes calls for all 6 routes), `WF-02` has `25` nodes (`<= 25`), `edge check` & `sdd validate` exit `0`.

- [ ] **Step 5: Commit `RKB-LIVE-105`**

```bash
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "feat(workflows): add deterministic 0-token routing and /batal gate in WF-02 (RKB-LIVE-105)"
```

---

### Task 6: Pre-Prod Container Rebuild (`rkb-hermes-preprod`), Workflow Sync (`rkb-n8n-preprod`) & `PREPROD_E2E=1` Gate

**Files:**
- Read/Run Only: `docker-compose.preprod.yml`, `tests/e2e/rkb-preprod-e2e.test.ts`

**Interfaces:**
- Consumes: Committed changes from `RKB-LIVE-101`..`RKB-LIVE-105`.
- Produces: Running `rkb-hermes-preprod` (rebuilt `wiki.db` + `rkb_catalog` + `SOUL.md`), synced `WF-07` & `WF-02` in `rkb-n8n-preprod`, and passing `PREPROD_E2E=1` L4 suite.

- [ ] **Step 1: Rebuild and restart `rkb-hermes-preprod`**

```bash
docker compose -f docker-compose.preprod.yml build hermes
docker compose -f docker-compose.preprod.yml up -d hermes
```
Verify `/opt/data/knowledge/wiki.db` and `rkb-hermes-preprod` healthcheck are green.

- [ ] **Step 2: Sync `WF-07` then `WF-02` into `rkb-n8n-preprod`**

Import `workflows/wf07-checkout.json` first, then `workflows/wf02-intake.json` into `rkb-n8n-preprod` (preserving active status and credential bindings in SQLite without duplicating workflow rows).

- [ ] **Step 3: Run L4 `PREPROD_E2E=1` verification**

```bash
PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts
```
Expected: All 6 E2E groups pass against `rkb-hermes-preprod` and `rkb-n8n-preprod`.
