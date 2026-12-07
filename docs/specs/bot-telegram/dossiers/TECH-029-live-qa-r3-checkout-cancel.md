---
id: TECH-029
title: "Pre-Prod Live QA Round 2 Remediation: WF-02 -> WF-06 Task-Runner HTTP Transport, Mandatory Pre-Checkout Confirmation & QA Rotation"
category: technical-spec
status: accepted
domain: "preprod-live-qa-fixes"
date: "2026-12-05"
decision_makers:
  - "architect"
  - "human-operator"
governing_tickets:
  - "RKB-LIVE-009"
  - "RKB-LIVE-010"
  - "RKB-LIVE-011"
supersedes: []
---

# TECH-029: Pre-Prod Live QA Round 2 Remediation: `WF-02 -> WF-06` Task-Runner HTTP Transport, Mandatory Pre-Checkout Confirmation & QA Rotation

> **[One-Way Door] Explicit Approval:** This dossier governs protected `ONE_WAY_DOOR_GLOBS` (`workflows/**`) and authorizes Stage 4 `ExecutionLease` grants with `approved_one_way_doors: ["workflows/**"]` for `RKB-LIVE-111` and `RKB-LIVE-112`. (`RKB-LIVE-113` touches `docs/qa/**` only.)

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Brownfield remediation of 2 verified pre-prod live QA Round 2 findings (`docs/qa/field-review-e2e-live.md`, `HOLD`) plus QA documentation rotation:
    1. **`UF6-01` (`P1` Bug — `WF-02` -> `WF-06` Cancel Order Fails with `"Pembatalan Belum Berhasil"`):**
       - In `workflows/wf02-intake.json`, `Route Deterministic Command` (`wf02-route-deterministic`) calls `fetch(...)` with `AbortSignal.timeout(5000)` inside `isCancelCb` (`cancel:<order_id>`).
       - In `rkb-n8n-preprod` (`n8nio/n8n:latest`), Code nodes run inside `@n8n/task-runner`'s `node:vm` sandbox (`js-task-runner.js` `getNativeVariables()`), which does **not** expose `fetch` or `AbortSignal`. Calling `fetch(...)` throws `ReferenceError: fetch is not defined`, which is swallowed by `catch { cancelOk = false; }` and returns `deterministic_route: 'cancel_failed'` (`EXEC 3889`, `3893`, `3906`).
       - `Log Delivery Error` (`wf02-log-error`) also calls `fetch(...)` in `postTg()` for Telegram `editMessageText` / HTML parse fallback and is exposed to the same Task Runner limitation.
       - `WF-02` is currently at **25 nodes**, the exact hard cap (`<= 25` nodes per `n8n-workflow-governance.md`), so adding an `httpRequest` node is not permitted without exceeding the node budget.
    2. **`UF4-02` (UX Enhancement — Mandatory Pre-Checkout Confirmation Summary):**
       - Currently, `evaluateCustomerGate` (`wf02-route-deterministic`) and `Evaluate Hermes Response` (`wf02-eval-hermes`) only pause at `awaiting_confirm` for **new users** completing the 3-step form. **Returning users** with valid `customer_name`, `customer_email`, and `shipping_address` in `session:${chatId}` bypass `awaiting_confirm` and immediately emit `checkout_delegate` -> `WF-07`.
       - Additionally, `stepPrompt('awaiting_confirm', ...)` only shows `SKU`, `tier`, `Nama`, `Email`, `Alamat` (no product name or tier price from `cache:katalog_kopi`), and only offers 2 buttons (`Konfirmasi Pesanan`, `Ubah Data`) without a `Batal` action.
    3. **QA Documentation Rotation:**
       - Archive Round 2 `docs/qa/field-review-e2e-live.md` to `docs/qa/archive/field-review-e2e-live-r2.md`, create a fresh `docs/qa/field-review-e2e-live.md`, and update `docs/qa/qa-prompt-playbook-live.md` for the `UF4-02` confirmation step.
- **Explicit Non-Goals (with Rationale):**
  - **Adding a 26th node to `WF-02`:** Excluded — violates the `<= 25` node budget (`validate:workflows:deep`).
  - **Modifying `WF-06` (`workflows/wf06-expiry-rollback.json`) or `WF-07` (`workflows/wf07-checkout.json`):** Excluded — `WF-06` `/webhook/cancel-order` and `WF-07` checkout contracts are already verified and healthy.
  - **Allowlisting `node:http` in `docker-compose.preprod.yml`:** Excluded — `this.helpers.httpRequest` is n8n's native, built-in Code node HTTP client and requires zero container env changes.

## 2. Architecture Decisions (MADR 4.0)

| Decision ID | Surface | Decision | Rationale |
| :--- | :--- | :--- | :--- |
| **INV-LIVE-11** | `workflows/wf02-intake.json`, `workflows/tests/intake.test.ts` | Replace all `fetch(...)` and `AbortSignal.timeout(...)` calls in `wf02-route-deterministic` (`isCancelCb` -> `WF-06` `POST /webhook/cancel-order`) and `wf02-log-error` (`postTg`) with `this.helpers.httpRequest({ method: 'POST', url, headers, body, json: true, timeout: 5000, returnFullResponse: true, ignoreHttpStatusErrors: true })`. In `workflows/tests/intake.test.ts` `executeWorkflowGraph`, bind `this.helpers.httpRequest` for Code nodes and shadow `fetch = undefined` and `AbortSignal = undefined` inside Code node execution. | `this.helpers.httpRequest` works natively inside `@n8n/task-runner` `node:vm` without adding nodes (`WF-02` stays at `25` nodes) or modifying `NODE_FUNCTION_ALLOW_BUILTIN`. Shadowing `fetch`/`AbortSignal` in `intake.test.ts` ensures unit tests catch Task Runner VM incompatibilities locally. |
| **INV-LIVE-12** | `workflows/wf02-intake.json`, `workflows/tests/intake.test.ts` | Enforce a mandatory `awaiting_confirm` gate for **both new and returning users** across all checkout entry points (`order:<SKU>:<tier>`, `/order <SKU> <tier>`, and Hermes `order_draft` `confirmed: true`). Only `checkout:confirm` (or affirmative text `ya\|ok\|oke\|lanjut\|konfirmasi\|setuju` while `checkout_step === 'awaiting_confirm'`) emits `deterministic_route: 'checkout_delegate'` -> `WF-07`. | Guarantees every user reviews item details and shipping info before QRIS generation, while keeping `WF-07` dispatch isolated to explicit confirmation. |
| **INV-LIVE-13** | `workflows/wf02-intake.json` | Enrich `awaiting_confirm` summary via `cache:katalog_kopi` lookup (`nama_produk` with `sku` fallback; tier price from `harga_100g_idr` / `harga_200g_idr` / `harga_1kg_idr` formatted via `formatIdr`, omitted/fallback `-` if null or Redis unavailable) and render 3 inline buttons (`<= 64` bytes): `Konfirmasi & Bayar QRIS` (`checkout:confirm`, 16B), `Ubah Data Pengiriman` (`checkout:edit`, 13B), and `Batal` (`checkout:cancel`, 15B). `checkout:cancel` clears `pending_checkout_sku`, `pending_checkout_tier`, and `checkout_step` in `session:${chatId}` while preserving `customer_name`, `customer_email`, and `shipping_address`, and replies with a cancellation notice + `Lihat Menu Kopi` (`menu`) CTA. | Satisfies `UF4-02` summary & 3-action UX requirements within Telegram's 64-byte `callback_data` limit and preserves returning-user profile data on cancel. |
| **INV-LIVE-14** | `docs/qa/**` | Archive `docs/qa/field-review-e2e-live.md` -> `docs/qa/archive/field-review-e2e-live-r2.md`, initialize a clean `docs/qa/field-review-e2e-live.md` for Round 3, and update `docs/qa/qa-prompt-playbook-live.md` (`UF4-01`/`UF4-02`) to reference `Konfirmasi & Bayar QRIS`, `Ubah Data Pengiriman`, and `Batal`. | Keeps live QA tracking clean for Round 3 re-verification. |

## 3. State Machine & Wire Contracts

### 3.1 `CustomerCheckoutSession` (`session:${chatId}`, TTL `86400`s)

```text
Entry: order:<SKU>:<tier> | /order <SKU> <tier> | Hermes order_draft (confirmed: true)
  ├─ Profile incomplete (!nameOk || !emailOk || !addrOk)
  │    -> HSET pending_checkout_sku, pending_checkout_tier, checkout_step = awaiting_name|awaiting_email|awaiting_address
  │    -> Collect missing fields -> transition to checkout_step = 'awaiting_confirm'
  └─ Profile complete (nameOk && emailOk && addrOk)
       -> HSET pending_checkout_sku, pending_checkout_tier, checkout_step = 'awaiting_confirm'
       -> Render summary (nama_produk, sku, tier, tier_price, customer_name, customer_email, shipping_address)
          + [Konfirmasi & Bayar QRIS (checkout:confirm)]
          + [Ubah Data Pengiriman (checkout:edit)]
          + [Batal (checkout:cancel)]

Actions at awaiting_confirm:
  ├─ checkout:confirm OR text /^(ya|ok|oke|lanjut|konfirmasi|setuju)$/i
  │    -> HSET pending_checkout_sku '', pending_checkout_tier '', checkout_step ''
  │    -> Emit deterministic_route: 'checkout_delegate' -> Invoke WF-07 Checkout
  ├─ checkout:edit
  │    -> HSET customer_name '', customer_email '', shipping_address '', checkout_step 'awaiting_name'
  │    -> Keep pending_checkout_sku & pending_checkout_tier -> 3-step form -> awaiting_confirm
  └─ checkout:cancel
       -> HSET pending_checkout_sku '', pending_checkout_tier '', checkout_step ''
       -> Preserve customer_name, customer_email, shipping_address
       -> Reply cancellation notice + [Lihat Menu Kopi (menu)]
```

### 3.2 `this.helpers.httpRequest` Contract in `WF-02`

- **`wf02-route-deterministic` (`isCancelCb`):**
  - URL: `${baseUrl}/webhook/cancel-order` (`N8N_BASE_URL` fallback `http://127.0.0.1:5678`)
  - Headers: `{ 'Content-Type': 'application/json', 'x-internal-secret': internalSecret }`
  - Body: `{ order_id, chat_id, reason: 'user_cancelled', customer_name, callback_query_id }`
  - Options: `timeout: 5000`, `json: true`, `returnFullResponse: true`, `ignoreHttpStatusErrors: true`
  - Success predicate: `resStatus >= 200 && resStatus < 300` -> `deterministic_route: 'cancel_dispatched'`, else `cancel_failed`.
- **`wf02-log-error` (`postTg`):**
  - Uses `this.helpers.httpRequest` with `method: 'POST'`, `url: ${base}/bot${token}/${method}`, `headers: { 'Content-Type': 'application/json' }`, `body: bodyObj`, `json: true`, `timeout: 5000`, `returnFullResponse: true`, `ignoreHttpStatusErrors: true`.

## 4. Verification & Rollback

- **Workflow Verification:** `bun test workflows/tests/intake.test.ts && mise run validate:workflows:deep`
- **QA Doc Verification:** `test -f docs/qa/archive/field-review-e2e-live-r2.md && test -f docs/qa/field-review-e2e-live.md && grep -q "Konfirmasi & Bayar QRIS" docs/qa/qa-prompt-playbook-live.md`
- **Rollback:** `git restore -- workflows/wf02-intake.json workflows/tests/intake.test.ts docs/qa/` and re-import `workflows/wf02-intake.json` to n8n.
