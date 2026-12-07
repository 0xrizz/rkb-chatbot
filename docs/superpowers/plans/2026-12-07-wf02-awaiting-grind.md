# WF-02 `awaiting_grind` Intake Gate & `qa-live` Verification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce `awaiting_grind` before customer details (and reject empty/unconfirmed `grind_size` on checkout) in `WF-02` `Route Deterministic Command` (`TKT-027`), sync preprod n8n, and update `scripts/qa-live` (`driveWf02Intake` & `UF2-05`) to exercise and assert the `awaiting_grind` flow (`TKT-028`).

**Architecture:** All `WF-02` state-machine changes live inside the existing `Route Deterministic Command` Code node in `workflows/wf02-intake.json` (preserving the `25/25` node budget and `active: false` in git), leveraging `Send Telegram Message` which already forwards `$json.reply_markup`. After `TKT-027` passes L2 and deep workflow validation, `wf02-intake.json` is imported/published to `rkb-n8n-preprod` before `TKT-028` updates `driveWf02Intake` (8-turn budget, grind + brew confirmation handling, and `UF2-05` assertion) and runs live `qa-live` verification.

**Tech Stack:** n8n Code node (Node.js `net` RESP2 Redis client), Bun test runner (`bun test`), TypeScript (`tsc --noEmit`), GramJS (`scripts/qa-live`).

**Spec:**
- `.scratch/bot-telegram/dossiers/TECH-046-grind-size-checkout-e2e-enforcement.md` (§2.4 & §2.5)
- `.scratch/bot-telegram/issues/RKB-013-wf02-missing-awaiting-grind-gate.md`
- `.scratch/bot-telegram/tickets/TKT-027-wf02-awaiting-grind-intake-gate.md`
- `.scratch/bot-telegram/tickets/TKT-028-qa-live-wf02-awaiting-grind-flow.md`

## Global Constraints

- `workflows/wf02-intake.json` MUST remain `<= 25` nodes (currently `25/25`) and `"active": false` in git.
- `workflows/**` is a One-Way Door: `TKT-027` `ExecutionLease` requires `approved_one_way_doors: ["workflows/**"]`.
- `callback_data` MUST stay `<= 64` UTF-8 bytes (`grind:Whole Bean`, `grind:Giling Kasar`, `grind:Giling Sedang`, `grind:Giling Halus` are `<= 19` bytes; `brew_confirm:true` is `17` bytes).
- Sensitive callbacks (`grind:*`, `brew_confirm:true`, `checkout:*`, `order:*`, `cancel:*`, `optout*`, `reset*`) MUST enforce `fromId === chatId` and `Buffer.byteLength(callbackData, 'utf8') <= 64`.
- Canonical `GrindSize` enum: `'Whole Bean' | 'Giling Kasar' | 'Giling Sedang' | 'Giling Halus'`.
- Wave 1 (`TKT-027`) and Wave 2 (`TKT-028`, `blocked_by: ["TKT-027"]`) have completely disjoint `scope_paths`.
- Never modify `bot/**`, `workers/**`, `workflows/wf05-delivery.json`, or `tests/e2e/**`.

## Review Focus

1. **Empty `rawGrind` bypass at `checkout:confirm` / `awaiting_confirm`**: Previously `if (rawGrind && ...)` short-circuited to `false` when `rawGrind === ''`. Both `checkout:confirm` and `awaiting_confirm` MUST reject `!validGrind || (validGrind !== 'Whole Bean' && !brewConfirmed)` and route back to `awaiting_grind` with inline keyboard `reply_markup`.
2. **`brew_confirm:true` without prior `grind_size` in session**: If a user taps stale `brew_confirm:true` when `session:{chatId}.grind_size` is empty or invalid, `Route Deterministic Command` MUST NOT set `brewing_method_confirmed = 'true'`; it MUST re-prompt `awaiting_grind` with the 4 grind buttons.
3. **Changing `grind_size` resets `brewing_method_confirmed`**: Selecting a ground option (`Giling Kasar`, `Giling Sedang`, `Giling Halus`) via `grind:<opsi>` or free-text MUST set `brewing_method_confirmed = 'false'` even if it was previously `'true'`.
4. **Reusing valid `session:{chatId}.grind_size` or `/order <SKU> <qty> <grind_size>`**: If `session:{chatId}` already has `Whole Bean` (or ground + `brewing_method_confirmed === 'true'`), or `/order RKB-ARG-CIKAS 100g whole` is sent, `evaluateCustomerGate` skips `awaiting_grind` and advances straight to `awaiting_name` / `awaiting_confirm`.
5. **Legacy tests in `workflows/tests/intake.test.ts` & `scripts/qa-live/tests/runner.test.ts`**: Existing tests that call `/order` or `order:SKU:tier` without seeding `grind_size` in Redis (e.g. `intake.test.ts:2471`, `intake.test.ts:2850`) or assert a 6-turn limit (`runner.test.ts:266`) MUST be updated cleanly without weakening grind-gate assertions.

---

## Wave 1: `TKT-027` (`blocked_by: []`)

### Task 1: Enforce `awaiting_grind` Intake Gate and Empty-Grind Rejection in `WF-02`

**Files:**
- Modify: `workflows/wf02-intake.json` (`Route Deterministic Command` node `jsCode` only; `Send Telegram Message` already serializes `$json.reply_markup`)
- Test: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `session:{chatId}` Redis hash (`customer_name`, `customer_email`, `shipping_address`, `pending_checkout_sku`, `pending_checkout_tier`, `checkout_step`, `grind_size`, `brewing_method_confirmed`), `Send Telegram Message` `jsonBody` `$json.reply_markup` pass-through (`workflows/wf02-intake.json:454`).
- Produces: Deterministic `WF-02` replies with `checkout_step: "awaiting_grind"`, `reply_markup.inline_keyboard` for `grind:<opsi>` and `brew_confirm:true`, and strict `validGrind` gating before `delegateCheckout`.

- [ ] **Step 1: Activate `RED` lease phase and write failing tests in `workflows/tests/intake.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-027 --phase RED --json
```

Add a `describe("TKT-027: WF-02 awaiting_grind intake gate & empty-grind rejection", ...)` block in `workflows/tests/intake.test.ts` (after `RKB-119`) covering:
1. Clean session `/order RKB-ARG-CIKAS 100g` sets `checkout_step = "awaiting_grind"` and returns `reply_markup.inline_keyboard` with `grind:Whole Bean`, `grind:Giling Kasar`, `grind:Giling Sedang`, `grind:Giling Halus`.
2. `callback_data: "grind:Giling Sedang"` sets `grind_size = "Giling Sedang"`, `brewing_method_confirmed = "false"`, and replies with `reply_markup.inline_keyboard` containing `brew_confirm:true`; subsequent `callback_data: "brew_confirm:true"` sets `brewing_method_confirmed = "true"` and advances `checkout_step` to `"awaiting_name"`.
3. `callback_data: "grind:Whole Bean"` sets `grind_size = "Whole Bean"`, `brewing_method_confirmed = "true"`, and advances directly to `"awaiting_name"`.
4. Free-text fallback at `awaiting_grind`: `"whole bean"` (or `"kasar"` + `"ya"`), and `/order RKB-ARG-CIKAS 100g whole` trailing grind argument skip `awaiting_grind` and advance to `awaiting_name` (or `awaiting_confirm` when customer fields exist).
5. `brew_confirm:true` when `session:{chatId}.grind_size` is empty does NOT set `brewing_method_confirmed = "true"` and re-prompts `awaiting_grind` with the 4 grind buttons.
6. `checkout:confirm` and `awaiting_confirm` text `"ya"` when `customer_name`, `customer_email`, `shipping_address` exist but `grind_size` is empty MUST NOT invoke `WF-07` (`wf07Calls.length === 0`) and MUST transition to `checkout_step = "awaiting_grind"` with grind `inline_keyboard`.
7. Also update existing `intake.test.ts` customer-form-only tests (`line 2471` and `line 2850`) to either seed `grind_size: "Whole Bean"` in Redis or step through `grind:Whole Bean` so they test customer form without bypassing `awaiting_grind`.

- [ ] **Step 2: Run `intake.test.ts` to verify `RED` failure**

Run:
```bash
bun test workflows/tests/intake.test.ts
```
Expected: FAIL on the new `TKT-027` tests (current `WF-02` returns `awaiting_name` instead of `awaiting_grind` and allows empty-grind `checkout:confirm`).

- [ ] **Step 3: Activate `GREEN` lease phase and update `Route Deterministic Command` in `workflows/wf02-intake.json`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-027 --phase GREEN --json
```

Edit ONLY `Route Deterministic Command` (`nodes[name="Route Deterministic Command"].parameters.jsCode`) in `workflows/wf02-intake.json` (do NOT add/remove nodes; keep `25/25` nodes and `"active": false`):
1. **Expand `normGrind(raw)`** to support canonical values AND aliases (`whole` / `biji utuh` -> `'Whole Bean'`, `kasar` -> `'Giling Kasar'`, `sedang` -> `'Giling Sedang'`, `halus` -> `'Giling Halus'`).
2. **Add `grind:` and `brew_confirm:` to `isSensitiveCb`**:
   `const isGrindCb = callbackData.startsWith('grind:') || callbackData === 'brew_confirm:true';`
   Include `isGrindCb` in `isSensitiveCb` so `fromId === chatId` and `<= 64` bytes are enforced.
3. **Update `stepPrompt(step, sku, tier, name, email, addr, catalogMeta = null, grindState = null)`**:
   - Add `step === 'awaiting_grind'` branch:
     - When `!grindState?.validGrind`: return HTML prompt asking for grind size (mentioning free-text fallback) + `reply_markup.inline_keyboard` with `grind:Whole Bean`, `grind:Giling Kasar`, `grind:Giling Sedang`, `grind:Giling Halus` (2x2 grid).
     - When `grindState.validGrind && grindState.validGrind !== 'Whole Bean' && !grindState.brewConfirmed`: return HTML prompt for brewing method confirmation + `reply_markup.inline_keyboard` with `{ text: 'Konfirmasi Metode Seduh', callback_data: 'brew_confirm:true' }` and `{ text: 'Ganti Gilingan', callback_data: 'grind:reset' }` (or grind options).
4. **Update `evaluateCustomerGate(candidateSku, tierInfo, orderSpec)`**:
   - `HMGET` `customer_name`, `customer_email`, `shipping_address`, `grind_size`, `brewing_method_confirmed`.
   - Compute `validGrind = normGrind(rawGrind)`, `brewConfirmed = String(vals[4] || '').trim().toLowerCase() === 'true'`, `grindOk = Boolean(validGrind) && (validGrind === 'Whole Bean' || brewConfirmed)`.
   - `nextStep = !grindOk ? 'awaiting_grind' : (!nameOk ? 'awaiting_name' : (!emailOk ? 'awaiting_email' : (!addrOk ? 'awaiting_address' : 'awaiting_confirm')))`.
   - Pass `{ validGrind, brewConfirmed }` to `stepPrompt`.
5. **Add `callbackData.startsWith('grind:')` & `callbackData === 'brew_confirm:true'` handlers**:
   - `grind:reset`: clear `grind_size` and `brewing_method_confirmed` (`''`, `'false'`), set `checkout_step = 'awaiting_grind'`, return `stepPrompt('awaiting_grind', ...)`.
   - `grind:<opsi>`: normalize via `normGrind`; if `'Whole Bean'`, `HSET` `grind_size = 'Whole Bean'`, `brewing_method_confirmed = 'true'` and call `evaluateCustomerGate(...)`; if ground, `HSET` `grind_size = validGrind`, `brewing_method_confirmed = 'false'`, `checkout_step = 'awaiting_grind'`, and return `stepPrompt('awaiting_grind', ..., { validGrind, brewConfirmed: false })`.
   - `brew_confirm:true`: read `session:{chatId}` `grind_size`, `pending_checkout_sku`, `pending_checkout_tier`; if `!normGrind(rawGrind)`, return `evaluateCustomerGate` (re-prompting grind buttons); otherwise `HSET` `brewing_method_confirmed = 'true'` and call `evaluateCustomerGate(...)`.
6. **Update `orderCmdMatch` (`/order <SKU> <qty> [grind_size]`)**:
   - Parse `tokens.slice(2).join(' ')` via `normGrind`. If valid, `HSET session:{chatId} grind_size <parsedGrind> brewing_method_confirmed <parsedGrind === 'Whole Bean' ? 'true' : 'false'>` before `evaluateCustomerGate`.
7. **Add `step === 'awaiting_grind'` free-text fallback** in the `hasValidChatId && text && !text.startsWith('/') && !callbackData` block:
   - Try `normGrind(text)`: if valid, persist `grind_size` + `brewing_method_confirmed` (`'true'` for `'Whole Bean'`, `'false'` for ground) and advance via `evaluateCustomerGate` (or prompt `brew_confirm:true` if ground).
   - If `validGrind && validGrind !== 'Whole Bean' && !brewConfirmed` and `/^(ya|ok|oke|lanjut|konfirmasi|setuju)$/i.test(text)`, set `brewing_method_confirmed = 'true'` and advance via `evaluateCustomerGate`.
   - Otherwise re-prompt `stepPrompt('awaiting_grind', ..., { validGrind, brewConfirmed })`.
8. **Fix empty-grind bypass in `checkout:confirm` and `awaiting_confirm`**:
   - Replace `if (rawGrind && (!validGrind || (validGrind !== 'Whole Bean' && !brewConfirmed)))` with:
     `if (!validGrind || (validGrind !== 'Whole Bean' && !brewConfirmed))`
     and return `awaiting_grind` via `evaluateCustomerGate(pSku, tierInfo, ...)` (so `reply_markup` inline keyboard is included and `WF-07` is never called).
9. **Verify `Send Telegram Message` (`workflows/wf02-intake.json:454`)**: confirm `jsonBody` includes `...($json.reply_markup ? { reply_markup: $json.reply_markup } : {})` (already present; no node edit needed).

- [ ] **Step 4: Run `REFACTOR` and full Wave 1 verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-027 --phase REFACTOR --json
bun test workflows/tests/intake.test.ts
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json
```
Expected: All `intake.test.ts` tests PASS, `validate:workflows:deep` PASS (`25` nodes in `wf02-intake.json`, `active: false`), `L2` verification PASS (`exit_code: 0`).

- [ ] **Step 5: Commit `TKT-027`**

```bash
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "fix(wf02): enforce awaiting_grind gate and block empty-grind checkout (TKT-027)"
```

---

## Preprod n8n Sync Gate (Required Before `TKT-028` Live Verification)

- [ ] **Sync `workflows/wf02-intake.json` to `rkb-n8n-preprod` and restart**

Run against preprod container (`rkb-n8n-preprod`):
```bash
docker cp workflows/wf02-intake.json rkb-n8n-preprod:/tmp/wf02-intake.json
docker exec rkb-n8n-preprod n8n import:workflow --input=/tmp/wf02-intake.json
docker exec rkb-n8n-preprod n8n publish:workflow --id=WF-02-ID
docker restart rkb-n8n-preprod
```
*(Verify the exact `WF-02` workflow ID via `docker exec rkb-n8n-preprod n8n list:workflow` before running `publish:workflow`, and confirm `rkb-n8n-preprod` healthcheck passes after restart.)*

---

## Wave 2: `TKT-028` (`blocked_by: ["TKT-027"]`)

### Task 2: Update `qa-live` Runner to Exercise and Assert `WF-02` `awaiting_grind` Flow

**Files:**
- Modify: `scripts/qa-live/src/runner.ts:35-65, 138-145`
- Test: `scripts/qa-live/tests/runner.test.ts`

**Interfaces:**
- Consumes: `TelegramQaClient` (`sendAndWaitReply`, `clickButton`), `WF-02` `awaiting_grind` inline keyboard (`Whole Bean`, `Giling Kasar`, `Giling Sedang`, `Giling Halus`, `Konfirmasi Metode Seduh`).
- Produces: `driveWf02Intake` (8-turn budget, grind + brew confirmation handling) and `UF2-05` assertion verifying `awaiting_grind` was observed post-`/reset_preferensi`.

- [ ] **Step 1: Activate `RED` lease phase and update `scripts/qa-live/tests/runner.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-028 --phase RED --json
```

Update `scripts/qa-live/tests/runner.test.ts`:
1. In `makeHappyDeps()`: make the first `/order RKB-ARG-TESTER 100g` (`UF2-05`) return `{ id: msgSeq, text: "Pilih ukuran gilingan kopi:", buttons: ["Whole Bean", "Giling Kasar", "Giling Sedang", "Giling Halus"] }`; clicking a grind button (e.g. `"Giling Sedang"`) returns `{ id: msgSeq, text: "Konfirmasi Metode Seduh", buttons: ["Konfirmasi Metode Seduh"] }`; clicking `"Konfirmasi Metode Seduh"` returns `{ id: msgSeq, text: "Silakan masukkan nama Anda:" }`.
2. Add/update test verifying `UF2-05` observes `awaiting_grind`, clicks a grind button + `"Konfirmasi Metode Seduh"`, completes `1/3` -> `2/3` -> `3/3` -> `Konfirmasi & Bayar`, and passes within 8 turns.
3. Add test verifying `UF2-05` fails with `QA_TG_TIMEOUT` if `awaiting_grind` is skipped when `/reset_preferensi` was run (e.g., if `/order` jumps straight to `Konfirmasi Pesanan` without `awaiting_grind` when `UF2-05` expects it).
4. Update the fail-fast loop test (`line 323`) to assert `"exceeded 8 turns"`.

- [ ] **Step 2: Run `scripts/qa-live` tests to verify `RED` failure**

Run:
```bash
(cd scripts/qa-live && bun test)
```
Expected: FAIL (`driveWf02Intake` throws `Unexpected UF2 intake reply` on grind prompt and still has 6-turn limit).

- [ ] **Step 3: Activate `GREEN` lease phase and update `scripts/qa-live/src/runner.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-028 --phase GREEN --json
```

Update `scripts/qa-live/src/runner.ts`:
1. In `driveWf02Intake(initialReply, opts?: { requireGrindGate?: boolean })`:
   - Increase loop bound from `6` to `8` turns (and update error message to `"UF2 intake exceeded 8 turns"`).
   - Detect grind selection prompt (`grindBtn = reply.buttons?.find((b) => /giling sedang|giling kasar|giling halus|whole bean/i.test(b))` or `/(ukuran gilingan|pilih gilingan|awaiting_grind)/i.test(reply.text)`):
     - Mark `sawGrindGate = true`.
     - If `grindBtn`, call `deps.telegram.clickButton(reply.id, grindBtn)`; else send text fallback `"Giling Sedang"`.
   - Detect brew confirmation prompt (`brewBtn = reply.buttons?.find((b) => /konfirmasi metode seduh|lanjut/i.test(b))`):
     - Mark `sawGrindGate = true`.
     - Call `deps.telegram.clickButton(reply.id, brewBtn)`.
   - If `opts?.requireGrindGate && !sawGrindGate`, throw `new QaError("QA_TG_TIMEOUT", "UF2-05: expected awaiting_grind gate before Konfirmasi & Bayar")`.
2. In `UF2-05` (`runner.ts:143`): pass `{ requireGrindGate: true }` to `driveWf02Intake(initial, { requireGrindGate: true })`.

- [ ] **Step 4: Run `REFACTOR` and full Wave 2 + Live QA verification**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-028 --phase REFACTOR --json
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
QA_LIVE_RUN=1 bun --env-file=.env.qa.local run scripts/qa-live/run-qa.ts
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json
```
Expected: `runner.test.ts` PASS, `tsc --noEmit` exit `0`, live `QA_LIVE_RUN=1` passes `UF1-01..UF6-01` including `UF2-05` `awaiting_grind`, and `sdd validate --feature bot-telegram --json` returns `"valid": true`.

- [ ] **Step 5: Commit `TKT-028`**

```bash
git add scripts/qa-live/src/runner.ts scripts/qa-live/tests/runner.test.ts
git commit -m "test(qa-live): exercise and assert WF-02 awaiting_grind flow in UF2-05 (TKT-028)"
```
