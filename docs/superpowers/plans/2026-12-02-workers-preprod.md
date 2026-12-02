# Workers Pre-Prod Configuration & Email-Ingest EOD Decoupling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Configure isolated `env.preprod` environments for the QRIS and PDF Cloudflare Workers and decouple `email-ingest` from real-time `WF-04` invoicing per `ADR-0002`.

**Architecture:** Wave 1 executes three independent, parallelizable slices across disjoint `workers/src/qris/`, `workers/src/pdf/`, and `workers/src/email-ingest/` boundaries. `rkb-qris-worker-preprod` and `rkb-pdf-worker-preprod` inherit top-level `observability` under `wrangler@3.111.0` while binding `SETTLEMENT_SECRET` and `INVOICE_API_SECRET` strictly out-of-band via `wrangler secret put`. `email-ingest` retains `ALLOWED_SENDER_DOMAINS` parity (`shopee.co.id,shopeepay.co.id,airpay.co.id`) and records `EmailIngestEodAuditRecord` (`mode: "eod_audit"`) entries without calling `fetch` against `WF-04`.

**Tech Stack:** `wrangler@3.111.0`, `miniflare@3.20250214.0`, Bun (`bun test`), Cloudflare Workers (128 MB V8 isolate), `postal-mime@^2.4.0`, `pdf-lib@^1.17.1`

**Spec:**
- `.scratch/dynamic-qris/dossiers/TECH-014-qris-env-preprod.md` & `.scratch/dynamic-qris/tickets/RKB-17-qris-worker-env-preprod.md`
- `.scratch/pdf-compilation/dossiers/TECH-015-pdf-env-preprod.md` & `.scratch/pdf-compilation/tickets/RKB-18-pdf-worker-env-preprod.md`
- `.scratch/settlement-matching/dossiers/TECH-016-settlement-preprod-and-macrodroid.md` & `.scratch/settlement-matching/tickets/RKB-20-email-ingest-eod-decoupling.md`

---

## Global Constraints

- **`[One-Way Door]` Approved:** Changes touch `workers/**` (`ONE_WAY_DOOR_GLOBS`). Human approval is recorded for `workers/**`; each `ExecutionLease` MUST carry `approved_one_way_doors: ["workers/**"]`.
- **`ADR-0002` `email-ingest` EOD Decoupling:** `workers/src/email-ingest` MUST NOT trigger real-time `WF-04` invoicing (`fetch` against `WF-04` settlement-matching MUST NOT occur in `handleSettlementEmail`), and its `env.preprod` deployment remains deferred to future EOD audit reconciliation.
- **Zero Plaintext Secrets in `wrangler.jsonc`:** `SETTLEMENT_SECRET`, `QRIS_API_SECRET`, and `INVOICE_API_SECRET` MUST NEVER appear in `vars` or `env.preprod.vars`; secrets are provisioned out-of-band via `wrangler secret put --env preprod`.
- **Wrangler `3.111.0` Observability Inheritance:** `observability` is an inheritable top-level key in `wrangler@3.111.0`. Omit `observability` inside `env.preprod` so top-level `logs` (`head_sampling_rate: 1`) and `traces` (`head_sampling_rate: 0.1`) inherit cleanly.
- **V8 Isolate & Edge AST Budgets:** QRIS and `email-ingest` stay within `< 10 ms` V8 CPU; PDF stays within `< 50 ms` V8 CPU. All Worker code MUST pass `.agents/scripts/edge/cli.ts check --json`.
- **Silent-Drop Invariant (`email-ingest`):** Never call `message.setReject(...)` on untrusted senders or oversize/malformed MIME emails; silent-drop only to prevent backscatter.
- **Package & Evaluator Boundaries:** `workers/package.json` MUST remain free of agent tooling. Implementers MUST NOT edit `tests/e2e/**` (`evaluateTestsE2eLock`) or files outside their ticket's `scope_paths`.
- **Out-of-Scope Note:** Deleting the unused root `workers/wrangler.jsonc` (`TECH-014` `Q-02`) is outside `RKB-17` `scope_paths` and is not modified in Wave 1.

## Review Focus

1. **Secret Alias Drift (`QRIS_API_SECRET` vs `SETTLEMENT_SECRET`):** `workers/src/qris/wrangler.jsonc` must never declare `SETTLEMENT_SECRET` or `QRIS_API_SECRET` in `vars` or `env.preprod.vars` — pinned by `Task 1` config assertion in `workers/tests/qris.test.ts`.
2. **Observability Override in `env.preprod`:** Defining a partial `observability` block inside `env.preprod` in `wrangler@3.111.0` replaces the top-level object; omitting it preserves `logs` and `traces` — pinned by `Task 1` and `Task 2` `wrangler.jsonc` + `wrangler deploy --dry-run` checks.
3. **Live `WF-04` Double-Trigger from EOD Email:** If `handleSettlementEmail` retains `ctx.waitUntil(dispatchSettlementWebhook(...))`, a late Airpay EOD summary email fires `fetch` against `WF-04` — pinned by `Task 3` `expect(fetchSpy).not.toHaveBeenCalled()` on `shopee.co.id` and `airpay.co.id` fixtures.
4. **Shopee Domain Allowlist Gap:** `workers/src/email-ingest/wrangler.jsonc` currently lists only `shopeepay.co.id,airpay.co.id`, omitting `shopee.co.id` — pinned by `Task 3` `ALLOWED_SENDER_DOMAINS` parity test and `noreply@shopee.co.id` fixture.
5. **Backscatter via `message.setReject`:** Untrusted envelope senders or `> 512 KB` / `> 16`-level nested MIME payloads must silent-drop without `setReject` or `fetch` — pinned by `Task 3` silent-drop assertions.

---

## Wave 1 (Parallelizable — Disjoint `scope_paths`)

| Task | Ticket | `scope_paths` | TDD Layer |
| :--- | :--- | :--- | :--- |
| Task 1 | `RKB-17` | `workers/src/qris/wrangler.jsonc`, `workers/tests/qris.test.ts` | `L3` |
| Task 2 | `RKB-18` | `workers/src/pdf/wrangler.jsonc`, `workers/tests/pdf.test.ts` | `L3` |
| Task 3 | `RKB-20` | `workers/src/email-ingest/handler.ts`, `workers/src/email-ingest/wrangler.jsonc`, `workers/tests/email-ingest.test.ts` | `L1` |

---

### Task 1: QRIS Worker `env.preprod` Configuration & Contract Tests (`RKB-17`)

**Files:**
- Modify: `workers/src/qris/wrangler.jsonc:1-11`
- Test: `workers/tests/qris.test.ts`

**Interfaces:**
- Consumes: `QrisEnv` (`readonly SETTLEMENT_SECRET: string`) in `workers/src/qris/handler.ts`
- Produces: `workers/src/qris/wrangler.jsonc` `env.preprod` (`name: "rkb-qris-worker-preprod"`, `workers_dev: true`, inherited `observability`)

- [ ] **Step 1: Enter `RED` phase and write failing `env.preprod` config test**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-17 --phase RED --json
```

Add a `describe("QRIS wrangler.jsonc env.preprod contract (RKB-17)", ...)` block at the bottom of `workers/tests/qris.test.ts` reading `../src/qris/wrangler.jsonc` via `Bun.file(new URL("../src/qris/wrangler.jsonc", import.meta.url)).json()`:

```ts
describe("QRIS wrangler.jsonc env.preprod contract (RKB-17)", () => {
  it("defines env.preprod for rkb-qris-worker-preprod with workers_dev=true, inherited observability, and zero secrets in vars", async () => {
    const config = (await Bun.file(
      new URL("../src/qris/wrangler.jsonc", import.meta.url),
    ).json()) as {
      name: string;
      main: string;
      observability?: { enabled?: boolean; logs?: { enabled?: boolean }; traces?: { enabled?: boolean } };
      vars?: Record<string, unknown>;
      env?: {
        preprod?: {
          name?: string;
          workers_dev?: boolean;
          observability?: unknown;
          vars?: Record<string, unknown>;
        };
      };
    };

    expect(config.name).toBe("rkb-qris-worker");
    expect(config.main).toBe("index.ts");
    expect(config.observability?.enabled).toBe(true);
    expect(config.env?.preprod?.name).toBe("rkb-qris-worker-preprod");
    expect(config.env?.preprod?.workers_dev).toBe(true);
    expect(config.env?.preprod?.observability).toBeUndefined();
    expect(config.vars?.SETTLEMENT_SECRET).toBeUndefined();
    expect(config.vars?.QRIS_API_SECRET).toBeUndefined();
    expect(config.env?.preprod?.vars?.SETTLEMENT_SECRET).toBeUndefined();
    expect(config.env?.preprod?.vars?.QRIS_API_SECRET).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd workers && bun test tests/qris.test.ts)`
Expected: FAIL on `expect(config.env?.preprod?.name).toBe("rkb-qris-worker-preprod")` (received `undefined`).

- [ ] **Step 3: Enter `GREEN` phase and add `env.preprod` to `workers/src/qris/wrangler.jsonc`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-17 --phase GREEN --json
```

Update `workers/src/qris/wrangler.jsonc` to include `env.preprod` while keeping top-level `observability` unchanged:

```json
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "rkb-qris-worker",
  "main": "index.ts",
  "compatibility_date": "2026-01-01",
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.1 }
  },
  "env": {
    "preprod": {
      "name": "rkb-qris-worker-preprod",
      "workers_dev": true
    }
  }
}
```

- [ ] **Step 4: Run tests to verify they pass (`GREEN`)**

Run: `(cd workers && bun test tests/qris.test.ts)`
Expected: PASS (all existing Miniflare `200`/`401` QRIS tests and the new `env.preprod` contract test pass).

- [ ] **Step 5: Enter `REFACTOR` phase and run full verification suite**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-17 --phase REFACTOR --json
(cd workers && npx wrangler deploy --dry-run --env preprod --config src/qris/wrangler.jsonc)
mise run test:edge:local
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature dynamic-qris --json
```

Expected: All commands exit `0`; `wrangler deploy --dry-run` resolves `src/qris/index.ts` for `rkb-qris-worker-preprod`.

- [ ] **Step 6: Commit**

```bash
git add workers/src/qris/wrangler.jsonc workers/tests/qris.test.ts
git commit -m "feat(qris): add env.preprod wrangler config and contract test (RKB-17)"
```

---

### Task 2: PDF Worker `env.preprod` Configuration & Contract Tests (`RKB-18`)

**Files:**
- Modify: `workers/src/pdf/wrangler.jsonc:1-11`
- Test: `workers/tests/pdf.test.ts`

**Interfaces:**
- Consumes: `PdfEnv` (`readonly INVOICE_API_SECRET: string`) in `workers/src/pdf/types.ts`
- Produces: `workers/src/pdf/wrangler.jsonc` `env.preprod` (`name: "rkb-pdf-worker-preprod"`, `workers_dev: true`, inherited `observability`)

- [ ] **Step 1: Enter `RED` phase and write failing `env.preprod` config test**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-18 --phase RED --json
```

Add a `describe("PDF wrangler.jsonc env.preprod contract (RKB-18)", ...)` block at the bottom of `workers/tests/pdf.test.ts` reading `../src/pdf/wrangler.jsonc` via `Bun.file(new URL("../src/pdf/wrangler.jsonc", import.meta.url)).json()`:

```ts
describe("PDF wrangler.jsonc env.preprod contract (RKB-18)", () => {
  it("defines env.preprod for rkb-pdf-worker-preprod with workers_dev=true, inherited observability, and zero secrets in vars", async () => {
    const config = (await Bun.file(
      new URL("../src/pdf/wrangler.jsonc", import.meta.url),
    ).json()) as {
      name: string;
      main: string;
      observability?: { enabled?: boolean; logs?: { enabled?: boolean }; traces?: { enabled?: boolean } };
      vars?: Record<string, unknown>;
      env?: {
        preprod?: {
          name?: string;
          workers_dev?: boolean;
          observability?: unknown;
          vars?: Record<string, unknown>;
        };
      };
    };

    expect(config.name).toBe("rkb-pdf-worker");
    expect(config.main).toBe("index.ts");
    expect(config.observability?.enabled).toBe(true);
    expect(config.env?.preprod?.name).toBe("rkb-pdf-worker-preprod");
    expect(config.env?.preprod?.workers_dev).toBe(true);
    expect(config.env?.preprod?.observability).toBeUndefined();
    expect(config.vars?.INVOICE_API_SECRET).toBeUndefined();
    expect(config.env?.preprod?.vars?.INVOICE_API_SECRET).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd workers && bun test tests/pdf.test.ts)`
Expected: FAIL on `expect(config.env?.preprod?.name).toBe("rkb-pdf-worker-preprod")` (received `undefined`).

- [ ] **Step 3: Enter `GREEN` phase and add `env.preprod` to `workers/src/pdf/wrangler.jsonc`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-18 --phase GREEN --json
```

Update `workers/src/pdf/wrangler.jsonc` to include `env.preprod` while keeping top-level `observability` unchanged:

```json
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "rkb-pdf-worker",
  "main": "index.ts",
  "compatibility_date": "2026-01-01",
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.1 }
  },
  "env": {
    "preprod": {
      "name": "rkb-pdf-worker-preprod",
      "workers_dev": true
    }
  }
}
```

- [ ] **Step 4: Run tests to verify they pass (`GREEN`)**

Run: `(cd workers && bun test tests/pdf.test.ts)`
Expected: PASS (all existing Miniflare `200`/`401` PDF tests and the new `env.preprod` contract test pass).

- [ ] **Step 5: Enter `REFACTOR` phase and run full verification suite**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-18 --phase REFACTOR --json
(cd workers && npx wrangler deploy --dry-run --env preprod --config src/pdf/wrangler.jsonc)
mise run test:edge:local
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json
```

Expected: All commands exit `0`; `wrangler deploy --dry-run` resolves `src/pdf/index.ts` for `rkb-pdf-worker-preprod`.

- [ ] **Step 6: Commit**

```bash
git add workers/src/pdf/wrangler.jsonc workers/tests/pdf.test.ts
git commit -m "feat(pdf): add env.preprod wrangler config and contract test (RKB-18)"
```

---

### Task 3: Email-Ingest EOD Audit Decoupling & Allowlist Parity (`RKB-20`)

**Files:**
- Modify: `workers/src/email-ingest/wrangler.jsonc:11-13`
- Modify: `workers/src/email-ingest/handler.ts:1-267`
- Test: `workers/tests/email-ingest.test.ts:821-1067`

**Interfaces:**
- Consumes: `parseSettlementEmail`, `SettlementWebhookPayload`, `MAX_EMAIL_BYTES` from `workers/src/email-ingest/parser.ts`
- Produces: `EmailIngestEodAuditRecord` (`mode: "eod_audit"`, `settlement_ref_id`, `amount_paid`, `sender_domain`, `received_at_epoch`), `buildEodAuditRecord(payload: SettlementWebhookPayload): EmailIngestEodAuditRecord`, and decoupled `handleSettlementEmail(message, env, ctx)`

- [ ] **Step 1: Enter `RED` phase and update `workers/tests/email-ingest.test.ts` for EOD decoupling & allowlist parity**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-20 --phase RED --json
```

In `workers/tests/email-ingest.test.ts`:
1. Update the `describe("BC3 Email Ingest Worker & postal-mime Parser (RKB-10)", ...)` tests at lines `821-876` so that:
   - Processing a valid `shopeepay.co.id`, `airpay.co.id`, or `noreply@shopee.co.id` `.eml` fixture through `handleSettlementEmail` / `workerHandler.email` logs a structured JSON record with `event: "email_ingest_eod_audit"`, `mode: "eod_audit"`, `settlement_ref_id`, `amount_paid`, `sender_domain`, and `received_at_epoch`, and asserts `expect(fetchSpy).not.toHaveBeenCalled()` (zero real-time `WF-04` webhook calls).
2. Update the `wrangler.jsonc` check at lines `1045-1067` to assert `vars.ALLOWED_SENDER_DOMAINS === "shopee.co.id,shopeepay.co.id,airpay.co.id"`, `env?.preprod` is `undefined` (deferred per `ADR-0002`), and zero secrets exist in `vars`.
3. Retain all silent-drop tests (`spoof@evil.example`, `> 512 KB`, `> 16` MIME nesting, `> 32` parts) asserting zero `message.setReject` and zero `fetch`.

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd workers && bun test tests/email-ingest.test.ts)`
Expected: FAIL because `handleSettlementEmail` still calls `fetch` via `dispatchSettlementWebhook` and `wrangler.jsonc` lacks `shopee.co.id`.

- [ ] **Step 3: Enter `GREEN` phase and update `workers/src/email-ingest/wrangler.jsonc` and `workers/src/email-ingest/handler.ts`**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-20 --phase GREEN --json
```

1. Update `workers/src/email-ingest/wrangler.jsonc` line 12:
   `"ALLOWED_SENDER_DOMAINS": "shopee.co.id,shopeepay.co.id,airpay.co.id"` (do NOT add `env.preprod`).
2. In `workers/src/email-ingest/handler.ts`:
   - Export `EmailIngestEodAuditRecord`:
     ```ts
     export interface EmailIngestEodAuditRecord {
       readonly mode: "eod_audit";
       readonly settlement_ref_id: string;
       readonly amount_paid: number;
       readonly sender_domain: string;
       readonly received_at_epoch: number;
     }
     ```
   - Add `buildEodAuditRecord(payload: SettlementWebhookPayload): EmailIngestEodAuditRecord` returning `{ mode: "eod_audit", settlement_ref_id: payload.settlement_ref_id, amount_paid: payload.amount_paid, sender_domain: payload.sender_domain, received_at_epoch: payload.received_at_epoch }`.
   - Replace line 256 (`ctx.waitUntil(dispatchSettlementWebhook(env, payload, traceId, options));`) in `handleSettlementEmail` with structured EOD audit logging (`console.log(JSON.stringify({ event: "email_ingest_eod_audit", traceId, ...buildEodAuditRecord(payload) }))`) so `handleSettlementEmail` never triggers real-time `WF-04` invoicing. Keep `dispatchSettlementWebhook` exported if referenced by unit tests for future EOD reconciliation.

- [ ] **Step 4: Run tests to verify they pass (`GREEN`)**

Run: `(cd workers && bun test tests/email-ingest.test.ts)`
Expected: PASS (all EOD audit decoupling, `shopee.co.id` allowlist parity, silent-drop, and `EmailIngestEodAuditRecord` assertions pass with zero `WF-04` `fetch` calls).

- [ ] **Step 5: Enter `REFACTOR` phase and run full verification suite**

```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease RKB-20 --phase REFACTOR --json
mise run test:edge:local
mise x bun -- bun .agents/scripts/edge/cli.ts check --json
mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json
mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature settlement-matching --json
```

Expected: All commands exit `0`; `edge/cli.ts check` reports zero disallowed V8 APIs.

- [ ] **Step 6: Commit**

```bash
git add workers/src/email-ingest/handler.ts workers/src/email-ingest/wrangler.jsonc workers/tests/email-ingest.test.ts
git commit -m "feat(email-ingest): decouple from real-time WF-04 into eod_audit mode (RKB-20)"
```
