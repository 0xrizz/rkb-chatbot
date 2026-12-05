# Decentralized Living Specs Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remediate all six decentralized living-feature drift findings (`RKB-116`, `RKB-118`, `RKB-119`, `RKB-121`, `RKB-123`, `RKB-124`, `RKB-126`, `RKB-128`) and graduate all six staged specs from `.scratch/<slug>/` to `docs/specs/<slug>/spec.md`.

**Architecture:** Execute eight strictly disjoint implementation tickets across two parallel waves (`--max-concurrency 4`) under `sdd/cli.ts` `ExecutionLease` (`implementer` role, `--one-way-door` locks, `RED -> GREEN -> REFACTOR` phase gating). Wave 1 clears all independent Hermes, PDF Worker, and blocker tickets (`RKB-116`, `RKB-118`, `RKB-121`, `RKB-123`), unblocking Wave 2 (`RKB-119`, `RKB-124`, `RKB-126`, `RKB-128`), followed by `sdd graduate --feature <slug>` and full layered TDD verification.

**Tech Stack:** Python 3.12 (`hermes/`, `pytest`), TypeScript / Bun (`workers/`, `workflows/`, `miniflare`, `pdf-lib`), n8n JSON workflows (`<= 25` nodes, `active: false`), Bash / Redis 7.2 Lua (`scripts/test-redis-lua.sh`).

**Spec:**
- `.scratch/terroir-defense/spec.draft.md` & `dossiers/TECH-030-terroir-exempt-and-ban-tokens.md`
- `.scratch/conversational-intake/spec.draft.md` & `dossiers/TECH-031-grind-size-first-class-intake.md`
- `.scratch/brewing-consultation/spec.draft.md` & `dossiers/TECH-032-brewing-guides-sca-alignment.md`
- `.scratch/multi-channel-delivery/spec.draft.md` & `dossiers/TECH-033-shipping-address-delivery-forwarding.md`
- `.scratch/dynamic-qris/spec.draft.md` & `dossiers/TECH-034-remove-dangling-root-wrangler.md`
- `.scratch/unique-code-allocation/spec.draft.md` & `dossiers/TECH-035-redis-lua-harness-direct-load.md`

## Global Constraints

- Do NOT edit `tests/e2e/**` in `implementer` or `patch-subagent` tasks (`evaluateTestsE2eLock` reserves `tests/e2e/**` for `planner`/`architect`).
- Every ticket touches a `[One-Way Door]` surface (`hermes/**`, `workflows/**`, `workers/**`, `scripts/**`); `lead-orchestrator` MUST pass `--one-way-door` to `sdd/cli.ts lease grant`.
- `workflows/wf02-intake.json`, `workflows/wf04-settlement.json`, and `workflows/wf05-delivery.json` MUST remain `<= 25` nodes and `active: false`.
- `workers/src/pdf/` MUST use `pdf-lib` Standard 14 fonts with `sanitizeWinAnsi`, stay within `< 50 ms` V8 CPU budget, and preserve backward compatibility when `shipping_address` is omitted.
- `hermes/plugins/rkb_terroir/__init__.py` MUST retain `"RKB-ARG-TESTER"` in `ALLOWED_SKUS`.
- `scripts/test-redis-lua.sh` MUST pass `shellcheck` and `shfmt` (`mise run lint:code`).
- Never use aggregate `mise run lint` or `mise run test` (prohibited by `.agents/rules/tdd-discipline.md`).

## Review Focus

- **Case-insensitive & whitespace-variant ban tokens (`RKB-116`)**: `"Java  Preanger"` (multiple spaces) or `"ETHIOPIA"` mixed with `"Java Rengganis"` must still trigger `ORIGIN_REJECTED` after masking `"java rengganis"`.
- **Whole Bean vs Ground `brewing_method_confirmed` transition (`RKB-119`)**: Switching `grind_size` from `"Whole Bean"` or `"Giling Sedang"` (confirmed) to `"Giling Halus"` must reset `brewing_method_confirmed` to `false` and block `WF-07` dispatch.
- **Unicode / non-WinAnsi & oversized `shipping_address` (`RKB-123`)**: Emoji or > 200-char `shipping_address` in `InvoiceGenerateRequest` must be sanitized via `sanitizeWinAnsi` and truncated via `fitTextToWidth` without throwing or overflowing A4 bounds; omitting `shipping_address` must still pass `validateInvoiceRequest`.
- **XSS / HTML injection in Resend email `shipping_address` (`RKB-124`)**: `shipping_address` containing `<script>` or `&` must be HTML-escaped before interpolation into the `WF-05` Resend email body, and missing `shipping_address` in `order:{id}:meta` must render cleanly without `"undefined"`.
- **Direct Lua script error-path parity (`RKB-128`)**: `scripts/test-redis-lua.sh` must exercise `alloc_paycode.lua` primary+overflow (`10..99`, `100..999`), `release_paycode.lua` score-guard + owner mismatch (`0`), and `rollback_order.lua` atomic stock+paycode restoration without leaving dirty keys on port `16379`.

---

## Wave Breakdown & Collision Matrix (`--max-concurrency 4`)

All 8 tickets have strictly disjoint `scope_paths`. Note: `RKB-123` also requires updating `ALLOWED_ROOT_KEYS` and validation in `workers/src/pdf/sanitize.ts` so `POST /invoice/generate` accepts `shipping_address`; `lead-orchestrator` should include `workers/src/pdf/sanitize.ts` in `RKB-123`'s `--scope` (still disjoint from all other tickets).

| Wave | Ticket | Feature | Layer | `blocked_by` | `scope_paths` | `one_way_doors` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | `RKB-116` | `terroir-defense` | L1 | `[]` | `hermes/plugins/rkb_terroir/__init__.py`, `hermes/tests/test_rkb_terroir.py` | `hermes/**` |
| **Wave 1** | `RKB-118` | `conversational-intake` | L1 | `[]` | `hermes/SOUL.md`, `hermes/tests/test_wire_integration.py` | `hermes/**` |
| **Wave 1** | `RKB-121` | `brewing-consultation` | L1 | `[]` | `hermes/knowledge/brewing-guides.md`, `hermes/tests/test_rkb_wiki.py` | `hermes/**` |
| **Wave 1** | `RKB-123` | `multi-channel-delivery` | L2 | `[]` | `workers/src/pdf/types.ts`, `workers/src/pdf/sanitize.ts`, `workers/src/pdf/compile.ts`, `workers/src/pdf/index.ts`, `workers/tests/pdf.test.ts` | `workers/**` |
| **Wave 2** | `RKB-119` | `conversational-intake` | L2 | `RKB-118` | `workflows/wf02-intake.json`, `workflows/tests/intake.test.ts` | `workflows/**` |
| **Wave 2** | `RKB-124` | `multi-channel-delivery` | L2 | `RKB-123` | `workflows/wf04-settlement.json`, `workflows/wf05-delivery.json`, `workflows/tests/delivery.test.ts` | `workflows/**` |
| **Wave 2** | `RKB-126` | `dynamic-qris` | L0 | `[]` | `workers/wrangler.jsonc` | `workers/**` |
| **Wave 2** | `RKB-128` | `unique-code-allocation` | L3 | `[]` | `scripts/test-redis-lua.sh` | `scripts/**` |

---

## Wave 1 Tasks

### Task 1: `RKB-116` — Phrase-Scoped `java rengganis` Exemption & `ethiopia` / `java preanger` Ban Tokens

**Files:**
- Modify: `hermes/plugins/rkb_terroir/__init__.py:9-30,54-61,84-87`
- Test: `hermes/tests/test_rkb_terroir.py:68-74`

**Interfaces:**
- Consumes: `register(ctx)` hook registration in `hermes/plugins/rkb_terroir/__init__.py`
- Produces: `_has_forbidden_origin(text: str) -> bool` returning `True` for any banned origin even when `"Argopuro"` or `"Java Rengganis"` co-occurs, and `False` for `"Java Rengganis"` alone.

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-116 --scope "hermes/plugins/rkb_terroir/__init__.py,hermes/tests/test_rkb_terroir.py" --one-way-door "hermes/**" --json
```

- [ ] **Step 1: Write the failing test (`RED`)**

Replace `test_pre_llm_call_allows_exempt_context_even_with_origin_term` in `hermes/tests/test_rkb_terroir.py` and add mixed-prompt + `Ethiopia` + `Java Preanger` tests:

```python
def test_pre_llm_call_blocks_mixed_prompt_with_argopuro_and_gayo() -> None:
    hooks = _capture_hooks()
    res = hooks["pre_llm_call"](
        messages=[{"role": "user", "content": "Ada Gayo? Saya juga suka Argopuro"}]
    )
    assert res["action"] == "block"
    assert json.loads(res["message"])["domain_status"] == "ORIGIN_REJECTED"


def test_pre_llm_call_blocks_ethiopia_and_java_preanger_even_with_java_rengganis() -> None:
    hooks = _capture_hooks()
    for prompt in ("Ada kopi Ethiopia?", "Punya Java  Preanger?", "Java Rengganis vs ETHIOPIA"):
        res = hooks["pre_llm_call"](messages=[{"role": "user", "content": prompt}])
        assert res["action"] == "block"
        assert json.loads(res["message"])["domain_status"] == "ORIGIN_REJECTED"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py`
Expected: FAIL (`AssertionError` because `"Argopuro"` short-circuits `_has_forbidden_origin` to `False` and `ethiopia`/`java preanger` are missing from `FORBIDDEN_ORIGINS`).

- [ ] **Step 3: Implement phrase-scoped exemption and ban tokens (`GREEN` / `REFACTOR`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-116 --phase GREEN --json
```

In `hermes/plugins/rkb_terroir/__init__.py`:
1. Add `r"\bethiopia\b"` and `r"\bjava\s+preanger\b"` to `FORBIDDEN_ORIGINS` (or build `_FORBIDDEN_RE` from `FORBIDDEN_ORIGIN_PATTERNS` so `java\s+preanger` keeps its regex `\s+` rather than `re.escape`).
2. Replace `_EXEMPT_RE` with `_JAVA_RENGGANIS_RE = re.compile(r"\bjava\s+rengganis\b", re.IGNORECASE)`.
3. Update `_has_forbidden_origin(text: str) -> bool` to mask `_JAVA_RENGGANIS_RE.sub(" ", text)` and return `bool(_FORBIDDEN_RE.search(masked))`.

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_terroir.py`
Expected: PASS (all tests in `test_rkb_terroir.py` green).

- [ ] **Step 5: Revoke lease and record commit**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-116 --json
```

---

### Task 2: `RKB-118` — Add `grind_size` and `brewing_method_confirmed` to `hermes/SOUL.md` `order_draft`

**Files:**
- Modify: `hermes/SOUL.md:49-51`
- Test: `hermes/tests/test_wire_integration.py:469-472` (add `SOUL.md` `order_draft` contract assertion)

**Interfaces:**
- Consumes: `hermes/SOUL.md` `order_draft` schema section
- Produces: Canonical `order_draft` contract `{ sku, tier, grind_size, brewing_method_confirmed, customer_name, customer_email, shipping_address, confirmed }` consumed by `RKB-119` (`WF-02`).

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-118 --scope "hermes/SOUL.md,hermes/tests/test_wire_integration.py" --one-way-door "hermes/**" --json
```

- [ ] **Step 1: Write the failing test (`RED`)**

In `hermes/tests/test_wire_integration.py`, add a standalone pytest function `test_soul_md_declares_grind_size_and_brewing_method_confirmed()` that reads `Path(__file__).resolve().parents[1] / "SOUL.md"` and asserts `"grind_size"`, `"brewing_method_confirmed"`, `"Whole Bean"`, `"Giling Kasar"`, `"Giling Sedang"`, `"Giling Halus"`, and the reset rule when `grind_size` changes are present.

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider -k test_soul_md_declares_grind_size_and_brewing_method_confirmed hermes/tests/test_wire_integration.py`
Expected: FAIL (`AssertionError: grind_size not found in SOUL.md`).

- [ ] **Step 3: Update `hermes/SOUL.md` (`GREEN` / `REFACTOR`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-118 --phase GREEN --json
```

In `hermes/SOUL.md:49-51`, update `order_draft` schema to:
`{ "sku": "<ALLOWED_SKU>", "tier": "100g | 200g | 1kg", "grind_size": "Whole Bean | Giling Kasar | Giling Sedang | Giling Halus", "brewing_method_confirmed": true | false, "customer_name": "<string|null>", "customer_email": "<string|null>", "shipping_address": "<string|null>", "confirmed": true | false }`
and document that `grind_size` is a first-class attribute equal to `sku` and `tier`, and changing `grind_size` MUST reset `brewing_method_confirmed` to `false` (required `true` for ground options before checkout; optional for `"Whole Bean"`).

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider -k test_soul_md_declares_grind_size_and_brewing_method_confirmed hermes/tests/test_wire_integration.py`
Expected: PASS.

- [ ] **Step 5: Revoke lease**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-118 --json
```

---

### Task 3: `RKB-121` — Align `hermes/knowledge/brewing-guides.md` V60 `2:15-2:30` and Aeropress `1:14.3`

**Files:**
- Modify: `hermes/knowledge/brewing-guides.md:17,54`
- Test: `hermes/tests/test_rkb_wiki.py`

**Interfaces:**
- Consumes: `build_wiki_index` and `rkb_search_wiki` in `hermes/plugins/rkb_wiki.py`
- Produces: Indexed SCA-aligned V60 (`2:15-2:30`) and Aeropress (`1:14.3`) guidance in `wiki.db`.

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-121 --scope "hermes/knowledge/brewing-guides.md,hermes/tests/test_rkb_wiki.py" --one-way-door "hermes/**" --json
```

- [ ] **Step 1: Write the failing test (`RED`)**

Add `test_brewing_guides_match_sca_v60_and_aeropress_parameters(tmp_path: Path)` to `hermes/tests/test_rkb_wiki.py` querying `rkb_search_wiki` for `"V60"` and `"AeroPress"` (and checking `wiki_fts` body for `brewing-guides.md`) to assert `"2:15–2:30"` / `"2:15-2:30"` (or `"2 menit 15 detik hingga 2 menit 30 detik"`) and `"1:14.3"` are present and `"2 menit 45 detik"` is absent.

- [ ] **Step 2: Run test to verify it fails**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: FAIL (`AssertionError` on `2:15-2:30` and `1:14.3`).

- [ ] **Step 3: Update `hermes/knowledge/brewing-guides.md` (`GREEN` / `REFACTOR`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-121 --phase GREEN --json
```

Update `hermes/knowledge/brewing-guides.md:17` to `2:15-2:30` (`Target total waktu seduh sekitar 2:15-2:30 (2 menit 15 detik hingga 2 menit 30 detik).`) and add AeroPress ratio `1:14.3` (e.g., `AeroPress (gilingan sedang, rasio seduh 1:14.3)`). Ensure zero commercial/payment terms (`harga`, `idr`, `stok`, etc.) are introduced so `test_knowledge_vault_behavior_excludes_commercial_terms` stays green.

- [ ] **Step 4: Run test to verify it passes**

Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_rkb_wiki.py`
Expected: PASS.

- [ ] **Step 5: Revoke lease**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-121 --json
```

---

### Task 4: `RKB-123` — Support Optional `shipping_address` in `InvoiceGenerateRequest` and PDF Rendering

**Files:**
- Modify: `workers/src/pdf/types.ts:9-23`
- Modify: `workers/src/pdf/sanitize.ts:34-48` (add `"shipping_address"` to `ALLOWED_ROOT_KEYS` and optional string validation)
- Modify: `workers/src/pdf/compile.ts:154-235`
- Modify: `workers/src/pdf/index.ts` (preserve `ValidationResult` passthrough)
- Test: `workers/tests/pdf.test.ts`

**Interfaces:**
- Consumes: `sanitizeWinAnsi`, `fitTextToWidth`
- Produces: `InvoiceGenerateRequest.shipping_address?: string | null` accepted by `POST /invoice/generate` and rendered on page 1 of the A4 invoice PDF.

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-123 --scope "workers/src/pdf/types.ts,workers/src/pdf/sanitize.ts,workers/src/pdf/compile.ts,workers/src/pdf/index.ts,workers/tests/pdf.test.ts" --one-way-door "workers/**" --json
```

- [ ] **Step 1: Write the failing test (`RED`)**

Add tests in `workers/tests/pdf.test.ts` covering:
1. `makeValidRequest({ shipping_address: "Jl. Argopuro No. 12, Jember" })` returns `200 application/pdf` via `handleInvoiceRequest` and `inspectPdf` finds `"Jl. Argopuro No. 12, Jember"` in page 1 `joinedText`.
2. Non-WinAnsi / emoji + >200 char `shipping_address` (`"Jl. Argopuro 🌿 " + "A".repeat(220)`) sanitizes cleanly via `sanitizeWinAnsi` and fits within A4 width without throwing.
3. Omitting `shipping_address` (`makeValidRequest()`) continues to return `200 application/pdf` cleanly.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workers && bun test tests/pdf.test.ts)`
Expected: FAIL (`RKB_INVALID_PAYLOAD` unknown key `shipping_address` / missing rendered address in PDF).

- [ ] **Step 3: Implement `shipping_address` in `types.ts`, `sanitize.ts`, and `compile.ts` (`GREEN` / `REFACTOR`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-123 --phase GREEN --json
```

1. `workers/src/pdf/types.ts`: Add `readonly shipping_address?: string | null;` to `InvoiceGenerateRequest`.
2. `workers/src/pdf/sanitize.ts`: Add `"shipping_address"` to `ALLOWED_ROOT_KEYS` and validate optional `shipping_address` (`null | undefined | string` with bounded length `<= 512`).
3. `workers/src/pdf/compile.ts`: When `req.shipping_address` is non-empty after `sanitizeWinAnsi`, draw `Address: ${fitTextToWidth(shippingAddress, fontRegular, 9, 270)}` below `customerEmail` (adjusting rule/header y spacing cleanly so no text overlaps).

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd workers && bun test tests/pdf.test.ts)` and `bun run .agents/scripts/edge/cli.ts check --json`
Expected: PASS.

- [ ] **Step 5: Revoke lease**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-123 --json
```

---

## Wave 2 Tasks

### Task 5: `RKB-119` — Enforce `grind_size` and `brewing_method_confirmed` Gate in `WF-02` Intake

**Files:**
- Modify: `workflows/wf02-intake.json`
- Test: `workflows/tests/intake.test.ts`

**Interfaces:**
- Consumes: `hermes/SOUL.md` `order_draft` contract (`grind_size`, `brewing_method_confirmed`) from `RKB-118`
- Produces: `WF-02` session persistence and checkout readiness gate blocking `WF-07` when `grind_size` is missing or ground coffee has `brewing_method_confirmed !== true`.

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-119 --scope "workflows/wf02-intake.json,workflows/tests/intake.test.ts" --one-way-door "workflows/**" --json
```

- [ ] **Step 1: Write the failing test (`RED`)**

Add tests in `workflows/tests/intake.test.ts` verifying:
1. `order_draft` with `sku: "RKB-ARG-CIKAS"`, `tier: "200g"`, `grind_size: "Giling Sedang"`, `brewing_method_confirmed: false`, `confirmed: true` does NOT invoke `WF-07` checkout and prompts for brewing method / grind confirmation.
2. Changing `grind_size` from `"Giling Sedang"` (`brewing_method_confirmed: true`) to `"Giling Halus"` resets `brewing_method_confirmed` to `false` in `session:{chat_id}` and blocks checkout until re-confirmed.
3. `grind_size: "Whole Bean"` with `confirmed: true` proceeds to `WF-07` checkout without requiring `brewing_method_confirmed`, and `wf02-intake.json` preserves `active: false` and `<= 25` nodes.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/intake.test.ts)`
Expected: FAIL.

- [ ] **Step 3: Update `workflows/wf02-intake.json` (`GREEN` / `REFACTOR`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-119 --phase GREEN --json
```

Update the `WF-02` session/checkout gate Code node in `workflows/wf02-intake.json` to persist `grind_size` and `brewing_method_confirmed`, reset `brewing_method_confirmed = false` whenever `grind_size` changes, and block `WF-07` dispatch unless `grind_size` is valid and (`grind_size === "Whole Bean"` or `brewing_method_confirmed === true`). Keep `<= 25` nodes and `active: false`.

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd workflows && bun test tests/intake.test.ts)` and `mise run validate:workflows:deep`
Expected: PASS.

- [ ] **Step 5: Revoke lease**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-119 --json
```

---

### Task 6: `RKB-124` — Forward `shipping_address` from `WF-04` to `WF-05` and Render in Email & PDF Payload

**Files:**
- Modify: `workflows/wf04-settlement.json`
- Modify: `workflows/wf05-delivery.json`
- Test: `workflows/tests/delivery.test.ts`

**Interfaces:**
- Consumes: `InvoiceGenerateRequest.shipping_address` (`RKB-123`)
- Produces: `WF-04` -> `WF-05` `shipping_address` forwarding from `order:${orderId}:meta` into `InvoiceGenerateRequest` and HTML-escaped Resend email body.

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-124 --scope "workflows/wf04-settlement.json,workflows/wf05-delivery.json,workflows/tests/delivery.test.ts" --one-way-door "workflows/**" --json
```

- [ ] **Step 1: Write the failing test (`RED`)**

Add tests in `workflows/tests/delivery.test.ts` verifying:
1. `WF-04` reads `shipping_address` from `order:ORD-200:meta` and forwards `shipping_address` in the `Execute WF-05 Delivery` JSON payload.
2. `WF-05` parses `shipping_address`, passes `shipping_address` in the PDF Worker `InvoiceGenerateRequest` payload, and renders HTML-escaped `shipping_address` (escaping `<`, `>`, `&`) in the Resend email HTML body.
3. Missing/empty `shipping_address` in `order:{id}:meta` defaults cleanly without `"undefined"` in PDF or email, while `wf04-settlement.json` and `wf05-delivery.json` remain `<= 25` nodes and `active: false`.

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd workflows && bun test tests/delivery.test.ts)`
Expected: FAIL.

- [ ] **Step 3: Update `wf04-settlement.json` and `wf05-delivery.json` (`GREEN` / `REFACTOR`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-124 --phase GREEN --json
```

1. `workflows/wf04-settlement.json`: Extract `shipping_address: typeof meta.shipping_address === 'string' ? meta.shipping_address : ''` in `Execute Settlement Lua CAS` and include `shipping_address` in `Execute WF-05 Delivery` `jsonBody`.
2. `workflows/wf05-delivery.json`: Parse `shipping_address` in webhook validation, forward `shipping_address` to `Fetch Invoice PDF`, and include HTML-escaped `shipping_address` in the Resend email body when non-empty. Keep both workflows `<= 25` nodes and `active: false`.

- [ ] **Step 4: Run test to verify it passes**

Run: `(cd workflows && bun test tests/delivery.test.ts)` and `mise run validate:workflows:deep`
Expected: PASS.

- [ ] **Step 5: Revoke lease**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-124 --json
```

---

### Task 7: `RKB-126` — Delete Dangling Root `workers/wrangler.jsonc`

**Files:**
- Delete: `workers/wrangler.jsonc`

**Interfaces:**
- Consumes: Per-worker configs `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc`
- Produces: Clean `workers/` root with zero dangling `wrangler.jsonc`.

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-126 --scope "workers/wrangler.jsonc" --one-way-door "workers/**" --json
```

- [ ] **Step 1: Verify failing state (`RED`)**

Run: `test ! -f workers/wrangler.jsonc`
Expected: FAIL (exit code 1 because `workers/wrangler.jsonc` exists).

- [ ] **Step 2: Delete `workers/wrangler.jsonc` (`GREEN`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-126 --phase GREEN --skip-red-check --json
```

Remove `workers/wrangler.jsonc` (`rm workers/wrangler.jsonc`), leaving `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc` untouched.

- [ ] **Step 3: Verify deletion and edge check (`REFACTOR` / verify)**

Run: `test ! -f workers/wrangler.jsonc && bun run .agents/scripts/edge/cli.ts check --json`
Expected: PASS (`workers/wrangler.jsonc` absent, `edge/cli.ts check` ok).

- [ ] **Step 4: Revoke lease**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-126 --json
```

---

### Task 8: `RKB-128` — Direct Lua File Loading in `scripts/test-redis-lua.sh`

**Files:**
- Modify: `scripts/test-redis-lua.sh:160-188`

**Interfaces:**
- Consumes: `scripts/lua/alloc_paycode.lua`, `scripts/lua/release_paycode.lua`, `scripts/lua/rollback_order.lua`
- Produces: Ephemeral Redis `16379` L3 shell harness assertions directly exercising all three production Lua files.

**Lease:**
```bash
bun run .agents/scripts/sdd/cli.ts lease grant --role implementer --ticket RKB-128 --scope "scripts/test-redis-lua.sh" --one-way-door "scripts/**" --json
```

- [ ] **Step 1: Verify current inline snippet gap (`RED`)**

Run: `rg -n "alloc_paycode\.lua|release_paycode\.lua|rollback_order\.lua" scripts/test-redis-lua.sh`
Expected: FAIL (exit code 1 — none of the 3 Lua files are loaded by `scripts/test-redis-lua.sh`).

- [ ] **Step 2: Update `scripts/test-redis-lua.sh` (`GREEN` / `REFACTOR`)**

Transition lease to `GREEN`:
```bash
bun run .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-128 --phase GREEN --skip-red-check --json
```

Replace the inline `10..99` snippet in `scripts/test-redis-lua.sh:160-188` with `SCRIPT LOAD` / `EVALSHA` (or `redis-cli -p "${TEST_PORT}" --eval`) calls against:
1. `scripts/lua/alloc_paycode.lua` (primary `10..99`, overflow `100..999` when `10..99` are occupied, `pending_nominal:{total}` written).
2. `scripts/lua/release_paycode.lua` (returns `0` on owner mismatch or stale score; returns `1` and cleans `active_codes` + `pending_nominal` on valid release).
3. `scripts/lua/rollback_order.lua` (atomically restores `stock:{sku}` and releases `active_codes` + `pending_nominal` on `EXPIRED`/`CANCELLED`, and returns `ABORTED_ALREADY_PAID` when status is `PAID`).

- [ ] **Step 3: Run L3 Lua tests and shell lint**

Run: `mise run test:redis:lua && shellcheck scripts/test-redis-lua.sh && shfmt -d scripts/test-redis-lua.sh`
Expected: PASS (exit code 0).

- [ ] **Step 4: Revoke lease**

```bash
bun run .agents/scripts/sdd/cli.ts lease revoke --ticket RKB-128 --json
```

---

## Wave 3: Spec Graduation & Final Verification

- [ ] **Step 1: Graduate all 6 features to `docs/specs/<slug>/spec.md`**

```bash
for slug in terroir-defense conversational-intake brewing-consultation multi-channel-delivery dynamic-qris unique-code-allocation; do
  bun run .agents/scripts/sdd/cli.ts graduate --feature "$slug" --json
done
```

- [ ] **Step 2: Validate SDD workspace & run layered TDD verification**

```bash
bun run .agents/scripts/sdd/cli.ts validate --json
bun run .agents/scripts/tdd/cli.ts verify --layer L0
bun run .agents/scripts/tdd/cli.ts verify --layer L1
bun run .agents/scripts/tdd/cli.ts verify --layer L2
bun run .agents/scripts/tdd/cli.ts verify --layer L3
bun run .agents/scripts/tdd/cli.ts verify --layer L4
```
