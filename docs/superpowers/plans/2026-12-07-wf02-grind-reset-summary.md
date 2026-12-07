# WF-02 Per-Order Grind Reset, Grind Size Summary Label & qa-live Assertion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reset `grind_size` and `brewing_method_confirmed` in `session:{chat_id}` at every new-order entrypoint in `WF-02`, display `Grind Size: <b>...</b>` consistently across `WF-02` intake prompts and order summaries, sync `WF-02` to preprod n8n, and assert `Grind Size:` in `Konfirmasi Pesanan` during `qa-live` `UF2-05` and `UF2-06`.

**Architecture:**
- **Wave 1 (`TKT-029`):** Update `Route Deterministic Command` (`wf02-route-deterministic`) and `Evaluate Hermes Response` (`wf02-eval-hermes`) inside `workflows/wf02-intake.json` without adding nodes (`25/25` budget, `active: false`). Reset `grind_size` / `brewing_method_confirmed` on `/order` (without explicit grind), `order:` callback, and Hermes `order_draft` handoff (without explicit grind); preserve `grind_size` on `checkout:edit` (`Ubah Data`); render `Grind Size:` (never `"Gilingan"`) in `stepPrompt('awaiting_confirm')`, `stepPrompt('awaiting_name')`, and `stepPrompt('awaiting_grind')`.
- **Preprod Sync Gate:** Import & publish `workflows/wf02-intake.json` (`dNWljVFUdEI4BpwE`) to `rkb-n8n-preprod` and restart `rkb-n8n-preprod` so live preprod n8n runs the updated workflow before Wave 2 live QA.
- **Wave 2 (`TKT-030`, `blocked_by: ["TKT-029"]`):** Update `scripts/qa-live/src/runner.ts` (`UF2-05` & `UF2-06`) to assert `Grind Size:` in the `Konfirmasi Pesanan` summary returned by `driveWf02Intake`, throwing `QaError("QA_TG_TIMEOUT", ...)` if omitted.

**Tech Stack:** n8n Code nodes (Node.js / Redis RESP over `node:net`), Bun (`bun:test`, TypeScript), Docker (`rkb-n8n-preprod`), `sdd/cli.ts`, `tdd/cli.ts`.

**Spec:** `.scratch/bot-telegram/dossiers/TECH-046-grind-size-checkout-e2e-enforcement.md` (§2.4 & §2.5), `.scratch/bot-telegram/issues/RKB-014-wf02-reset-grind-per-order-and-summary-label.md`, `.scratch/bot-telegram/tickets/TKT-029-wf02-reset-grind-per-order-and-summary-label.md`, `.scratch/bot-telegram/tickets/TKT-030-qa-live-assert-grind-size-summary.md`.

## Global Constraints

- `workflows/wf02-intake.json` MUST remain `<= 25` nodes (`25/25`) and `active: false` in git.
- `TKT-029` requires `approved_one_way_doors: ["workflows/**"]` on its `ExecutionLease`.
- Never use `"Gilingan"` in `WF-02` `stepPrompt` (`awaiting_confirm`, `awaiting_name`, `awaiting_grind`) — strictly `"Grind Size"`.
- **SDD `tdd_phase` Policy Note:** `.agents/scripts/sdd/cli.ts` `PROJECT_TEST_GLOBS` omits `workflows/**/*.test.ts` and `scripts/**/*.test.ts` (so `GREEN` phase does not lock them, and `RED` telemetry check only recognizes `PROJECT_TEST_GLOBS`). Therefore, for both `TKT-029` and `TKT-030`:
  1. Write failing tests while `tdd_phase` is `NONE`.
  2. Run the test suite and observe the `RED` failure.
  3. Transition `RED --skip-red-check -> GREEN --skip-red-check -> REFACTOR`.

## Review Focus

- `checkout:edit` (`Ubah Data`) resetting `grind_size`: MUST preserve `grind_size` & `brewing_method_confirmed` and pass `validGrind` into `stepPrompt('awaiting_name', ...)` so `Data Pemesan (1/3)` still displays `Grind Size: <b>...</b>`.
- `/order <SKU> <qty> <grind_size>` with explicit grind arg (e.g. `whole`): MUST NOT be wiped by the new-order reset branch; only reset when `!parsedGrind`.
- Hermes `order_draft` with explicit `grind_size` (e.g. `Giling Halus` or `Whole Bean`) vs omitted `grind_size`: MUST reset stale `grind_size` when `order_draft` omits `grind_size`, while preserving explicit `order_draft.grind_size`.
- `awaiting_name` / `awaiting_email` / `awaiting_address` / `awaiting_confirm` inline transitions in `Route Deterministic Command`: all `stepPrompt('awaiting_confirm', ...)` call sites MUST pass `{ validGrind, brewConfirmed }` (not `null`), otherwise `Grind Size: <b>-</b>` appears instead of the selected grind.
- `scripts/qa-live` `UF2-05` / `UF2-06`: `QaError("QA_TG_TIMEOUT", ...)` must trigger on missing `Grind Size:` without relaxing to `"Gilingan"`, and `UF6-01` must remain unaffected.

---

## Wave 1 — `TKT-029`: WF-02 Per-Order `grind_size` Reset & `Grind Size:` Summary Label

### Task 1 (`TKT-029`): Reset `grind_size` Per New Order, Preserve on `checkout:edit`, and Render `Grind Size:` in `WF-02`

**Files:**
- Modify: `workflows/wf02-intake.json` (`wf02-route-deterministic` & `wf02-eval-hermes` `parameters.jsCode`)
- Test: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `session:{chat_id}` Redis hash fields (`grind_size`, `brewing_method_confirmed`, `customer_name`, `customer_email`, `shipping_address`, `pending_checkout_sku`, `pending_checkout_tier`).
- Produces: Deterministic `stepPrompt(step, sku, tier, name, email, addr, catalogMeta, grindState)` outputs containing `Grind Size: <b>${escapeHtml(validGrind || '-')}</b>` and zero `"Gilingan"` occurrences in `awaiting_confirm`, `awaiting_name`, and `awaiting_grind`.

- [ ] **Step 1: Grant `TKT-029` lease (while `tdd_phase` is `NONE`) and write failing tests in `workflows/tests/intake.test.ts`**

Add a `describe("TKT-029: WF-02 per-order grind_size reset & Grind Size summary label", ...)` block in `workflows/tests/intake.test.ts` covering:
1. **New order without explicit grind resets prior `grind_size`:** Seed `session:{chatId}` with `grind_size: "Giling Sedang"`, `brewing_method_confirmed: "true"`, `customer_name: "Budi"`, `customer_email: "budi@example.com"`, `shipping_address: "Jl. Argopuro 12, Jember"`.
   - `/order RKB-ARG-CIKAS 100g` -> `checkout_step === "awaiting_grind"`, `grind_size === ""`, `brewing_method_confirmed === "false"`.
   - Re-seed `grind_size: "Giling Sedang"`, `brewing_method_confirmed: "true"`, send callback `order:RKB-ARG-CIKAS:100g` -> `checkout_step === "awaiting_grind"`, `grind_size === ""`, `brewing_method_confirmed === "false"`.
   - Re-seed `grind_size: "Giling Sedang"`, `brewing_method_confirmed: "true"`, run Hermes `order_draft: { sku: "RKB-ARG-CIKAS", tier: "200g", confirmed: true }` (no `grind_size` field) -> does NOT advance to `awaiting_confirm`, resets `grind_size === ""` and `brewing_method_confirmed === "false"`, and prompts for grind size.
2. **`checkout:edit` preserves `grind_size` & explicit `/order <SKU> <qty> <grind>` applies it:**
   - Seed `grind_size: "Giling Sedang"`, `brewing_method_confirmed: "true"`, `pending_checkout_sku: "RKB-ARG-CIKAS"`, `pending_checkout_tier: "200g"`; send `callback_data: "checkout:edit"` -> `grind_size` remains `"Giling Sedang"`, `brewing_method_confirmed` remains `"true"`, `checkout_step === "awaiting_name"`, and reply text contains `"Grind Size: <b>Giling Sedang</b>"`.
   - Send `/order RKB-ARG-CIKAS 100g whole` -> `grind_size === "Whole Bean"`, `brewing_method_confirmed === "true"`, `checkout_step === "awaiting_name"`.
3. **`Grind Size:` label & no `"Gilingan"` in `stepPrompt`:**
   - Complete `awaiting_name` -> `awaiting_email` -> `awaiting_address` -> `awaiting_confirm` with `grind_size: "Giling Sedang"`, `brewing_method_confirmed: "true"` -> `<b>Konfirmasi Pesanan</b>` contains `"Grind Size: <b>Giling Sedang</b>"` directly below `Kemasan:` and does NOT contain `"Gilingan"`.
   - `awaiting_grind` (both initial 4-button prompt and `Konfirmasi Metode Seduh`) does NOT contain `"Gilingan"` and uses `"Grind Size"`.

- [ ] **Step 2: Run `workflows/tests/intake.test.ts` to verify RED failure**

Run: `bun test workflows/tests/intake.test.ts`
Expected: FAIL on the new `TKT-029` assertions (`grind_size` not reset on `/order`/`order:`/`order_draft`, `"Grind Size:"` missing in `awaiting_name`/`awaiting_confirm`, `"Gilingan"` still present in `awaiting_grind`).

- [ ] **Step 3: Transition lease `NONE -> RED --skip-red-check -> GREEN --skip-red-check`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-029 --phase RED --skip-red-check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-029 --phase GREEN --skip-red-check --json
```

- [ ] **Step 4: Update `workflows/wf02-intake.json` (`wf02-route-deterministic` & `wf02-eval-hermes`)**

In `wf02-route-deterministic` (`Route Deterministic Command`):
1. `stepPrompt(step, sku, tier, name, email, addr, catalogMeta = null, grindState = null)`:
   - `awaiting_grind` (`!brewConfirmed` with ground `validGrind`): replace `Gilingan:` with `Grind Size:`, replace `Ganti Gilingan` with `Ganti Grind Size`, and replace `ukuran gilingan` phrasing with `Grind Size` (no `"Gilingan"`).
   - `awaiting_grind` (initial 4-button prompt): replace `<b>Pilih Ukuran Gilingan</b>` with `<b>Pilih Grind Size</b>` and `ukuran gilingan kopi` with `Grind Size kopi` (no `"Gilingan"`).
   - `awaiting_name`: include `\nGrind Size: <b>${escapeHtml(grindState?.validGrind || '-')}</b>` after `Pesanan: ...`.
   - `awaiting_confirm`: include `\nGrind Size: <b>${escapeHtml(grindState?.validGrind || '-')}</b>` directly below `Kemasan: <b>${escapeHtml(tier)}</b>`.
2. `checkout:edit`: include `'grind_size'` in `HMGET`, preserve `grind_size` & `brewing_method_confirmed` in Redis, and pass `{ validGrind: normGrind(vals[2]) }` to `stepPrompt('awaiting_name', ...)`.
3. `order:` callback: when `hasValidChatId`, reset `HSET session:{chatId} grind_size '' brewing_method_confirmed 'false'` before calling `evaluateCustomerGate`.
4. `/order` command: when `!parsedGrind && hasValidChatId`, reset `HSET session:{chatId} grind_size '' brewing_method_confirmed 'false'` before calling `evaluateCustomerGate`.
5. `awaiting_name`, `awaiting_email`, `awaiting_address`, and `awaiting_confirm` fallback `stepPrompt(...)` calls: pass `{ validGrind, brewConfirmed }` as the 8th argument so `awaiting_confirm` always renders `Grind Size: <b>${escapeHtml(validGrind)}</b>`.

In `wf02-eval-hermes` (`Evaluate Hermes Response`):
1. When `draft.confirmed === true` and `!hasDraftGrindField` (Hermes `order_draft` omits `grind_size`): reset `HSET session:{ctx.chat_id} grind_size '' brewing_method_confirmed 'false' checkout_step ''` and return `actionRequired: 'EMIT_INLINE_KEYBOARD'` asking the customer to select `Grind Size` (do NOT reuse `prevGrind`).
2. When `draft.confirmed === true` with valid `effectiveGrind` reaching `awaiting_confirm` (`rawReply`): include `\nGrind Size: <b>${esc(effectiveGrind || '-')}</b>` right below `Kemasan: <b>${esc(tierNorm)}</b>`.

Verify `wf02.nodes.length === 25` and `wf02.active === false`.

- [ ] **Step 5: Run tests & deep workflow validation, then transition to `REFACTOR`**

```bash
bun test workflows/tests/intake.test.ts
mise run validate:workflows:deep
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-029 --phase REFACTOR --json
```
Expected: All `workflows/tests/intake.test.ts` tests PASS; `validate:workflows:deep` PASS; `wf02-intake.json` has `25/25` nodes and `active: false`.

- [ ] **Step 6: Commit `TKT-029`**

```bash
git add workflows/wf02-intake.json workflows/tests/intake.test.ts
git commit -m "fix(wf02): reset grind_size per order and display Grind Size label"
```

---

## Preprod n8n Sync Gate (Required Before Wave 2 Live QA)

- [ ] **Step 1: Import & publish `workflows/wf02-intake.json` (`dNWljVFUdEI4BpwE`) to `rkb-n8n-preprod` and restart container**

```bash
docker cp workflows/wf02-intake.json rkb-n8n-preprod:/tmp/wf02-intake.json
docker exec rkb-n8n-preprod n8n import:workflow --input=/tmp/wf02-intake.json
docker exec rkb-n8n-preprod n8n publish:workflow --id=dNWljVFUdEI4BpwE
docker restart rkb-n8n-preprod
```
Expected: `rkb-n8n-preprod` restarts healthy and serves the updated `dNWljVFUdEI4BpwE` `WF-02` workflow.

---

## Wave 2 (`blocked_by: ["TKT-029"]`) — `TKT-030`: Assert `Grind Size:` in `Konfirmasi Pesanan` During `qa-live` `UF2-05` & `UF2-06`

### Task 2 (`TKT-030`): Assert `Grind Size:` Label in `UF2-05` & `UF2-06`

**Files:**
- Modify: `scripts/qa-live/src/runner.ts`
- Modify: `scripts/qa-live/tests/runner.test.ts`

**Interfaces:**
- Consumes: `TelegramMessage` returned by `driveWf02Intake(initialReply, opts)` in `UF2-05` and `UF2-06`.
- Produces: Fail-fast `QaError("QA_TG_TIMEOUT", ...)` when `summaryMsg.text` in `UF2-05` or `UF2-06` omits `Grind Size:`.

- [ ] **Step 1: Grant `TKT-030` lease (while `tdd_phase` is `NONE`) and write failing tests in `scripts/qa-live/tests/runner.test.ts`**

1. Update `makeHappyDeps()` and existing `UF2-05` happy-path mocks in `scripts/qa-live/tests/runner.test.ts` so `Konfirmasi Pesanan` / `Ringkasan Pesanan` mock replies include `Grind Size: Giling Sedang`.
2. Add tests:
   - `"UF2-05 fails with QA_TG_TIMEOUT if Konfirmasi Pesanan omits Grind Size:"` — mock `Konfirmasi Pesanan` without `Grind Size:` during `UF2-05`; assert `uf2_05?.status === "FAIL"`, `uf2_05?.error` contains `"Grind Size:"`, and `report.overallStatus === "FAIL"`.
   - `"UF2-06 fails with QA_TG_TIMEOUT if Konfirmasi Pesanan omits Grind Size:"` — pass `UF2-05` with `Grind Size: Giling Sedang`, then return `Konfirmasi Pesanan` without `Grind Size:` after `Ubah Data` in `UF2-06`; assert `uf2_06?.status === "FAIL"`, `uf2_06?.error` contains `"Grind Size:"`, and `report.overallStatus === "FAIL"`.

- [ ] **Step 2: Run `(cd scripts/qa-live && bun test)` to verify RED failure**

Run: `(cd scripts/qa-live && bun test)`
Expected: FAIL on the two new `Grind Size:` omission tests (`UF2-05` and `UF2-06` unexpectedly pass).

- [ ] **Step 3: Transition lease `NONE -> RED --skip-red-check -> GREEN --skip-red-check`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-030 --phase RED --skip-red-check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-030 --phase GREEN --skip-red-check --json
```

- [ ] **Step 4: Update `scripts/qa-live/src/runner.ts`**

1. In `driveWf02Intake`, also recognize `pilih grind size|grind size` in the text-fallback `awaiting_grind` branch (alongside button matching).
2. In `UF2-05` (`runStep("UF2-05", ...)`) and `UF2-06` (`runStep("UF2-06", ...)`), after `summaryMsg = await driveWf02Intake(...)`, strictly assert:
   ```ts
   if (!/Grind Size:/i.test(summaryMsg.text)) {
     throw new QaError(
       "QA_TG_TIMEOUT",
       `${stepId}: expected Konfirmasi Pesanan to contain "Grind Size:"`,
     );
   }
   ```
   (Using `UF2-05` / `UF2-06` step labels; never relaxing to `"Gilingan"`.)

- [ ] **Step 5: Run `scripts/qa-live` tests & typecheck, then transition to `REFACTOR`**

```bash
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-030 --phase REFACTOR --json
```
Expected: All `scripts/qa-live` tests PASS and `tsc --noEmit` exits `0`.

- [ ] **Step 6: Commit `TKT-030`**

```bash
git add scripts/qa-live/src/runner.ts scripts/qa-live/tests/runner.test.ts
git commit -m "test(qa-live): assert Grind Size label in UF2-05 and UF2-06"
```

---

## Full Verification Gate

Run all verification commands after Wave 1, Preprod n8n Sync Gate, and Wave 2 are complete:

- [ ] **Step 1: Offline unit/contract & workflow deep checks**

```bash
bun test workflows/tests/intake.test.ts
mise run validate:workflows:deep
(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)
```

- [ ] **Step 2: Preprod E2E & live QA suite**

```bash
PREPROD_E2E=1 bun test tests/e2e/
QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts
```

- [ ] **Step 3: SDD validation**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json
```
Expected: All checks exit `0` with `"ok": true`.
