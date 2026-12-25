---
id: TECH-012
title: "Expiry & Cancellation 4-Step Atomic Rollback, Dual-Column Sheets & Internal Cancel Webhook"
status: accepted
feature_slug: expiry-rollback
last_updated: 2026-12-25
supersedes: [TECH-006, TECH-019, TECH-020, TECH-025]
---

# TECH-012: Expiry & Cancellation 4-Step Atomic Rollback, Dual-Column Sheets & Internal Cancel Webhook

> **[One-Way Door]:** Governs `scripts/lua/**` and `workflows/wf06-expiry-rollback.json` (`ONE_WAY_DOOR_GLOBS`). Requires explicit `approved_one_way_doors` on Stage 4 `ExecutionLease`.
>
> **Note:** Consolidates `TECH-006`, `TECH-019` (status normalized from `draft` to `accepted`), `TECH-020`, and `TECH-025` (missing frontmatter added, dead staging-draft path ref removed).

## 1. Context, Scope & Non-Goals

- **Context & Degree of Constraint:**
  - Governs `WF-06` (`workflows/wf06-expiry-rollback.json`, `25` nodes `<= 25`, `active: false` in git) and `scripts/lua/rollback_order.lua`.
  - Provides a single idempotent, CAS-guarded atomic rollback pipeline triggered by:
    1. 60-second expiry cron (`*/1 * * * *`, `ZRANGEBYSCORE orders:pending_expiry -inf now LIMIT 0 50`, target `EXPIRED`),
    2. Telegram `cancel:{order_id}` inline callback (target `CANCELLED`), or
    3. Internal `POST /webhook/cancel-order` (target `CANCELLED`, reachable only on `rkb_internal`).
  - Pre-production `$env.*` parameterization and least-privilege Google Sheets `Pesanan_B2B` credential wiring (`rkb-google-sheets-sa`, `Editor` on `Pesanan_B2B` only; `Katalog_Kopi` remains `Viewer`).
- **Explicit Non-Goals (with Rationale):**
  - **Initial Stock Reservation (`PENDING_PAYMENT` commit):** Owned by `inventory-reservation`.
  - **Settlement Reconciliation (`PAID` transition):** Owned by `SettlementReconciliation` (`WF-04`); `WF-06` only guards against overwriting `PAID`.

```mermaid
flowchart TD
    subgraph TZ_PUBLIC["Trust Zone: Public / Telegram"]
        TG["Telegram Bot API ($env.TELEGRAM_API_BASE)"]
    end

    subgraph TZ_EDGE["Trust Zone: Edge Gateway (n8n WF-06, 25/25 nodes, active: false)"]
        CRON["60s Cron (*/1 * * * *)"]
        CB["cancel:{order_id} Callback (< 3000 ms ACK)"]
        WH["POST /webhook/cancel-order (rkb_internal only, X-Internal-Secret)"]
        LUA["wf06-atomic-rollback (rollback_order.lua)"]
    end

    subgraph TZ_INTERNAL["Trust Zone: rkb_internal (172.28.10.0/24)"]
        REDIS[("Redis 7.2 (noeviction + AOF)")]
    end

    subgraph TZ_EXTERNAL["Trust Zone: External SaaS"]
        GS["Google Sheets Pesanan_B2B (rkb-google-sheets-sa, Editor)"]
    end

    CRON -->|"ZRANGEBYSCORE orders:pending_expiry -inf now LIMIT 0 50"| REDIS
    CB -->|"answerCallbackQuery (timeout 2500)"| TG
    WH --> LUA
    CB --> LUA
    CRON --> LUA
    LUA -->|"lock:order + CAS + sorted lock:inventory + ZREM + DEL"| REDIS
    LUA -->|"committed == true"| GS
    GS -->|"status & status_pesanan = target_status (err isolated)"| TG
```

## 2. Architecture Decisions (MADR 4.0)

1. **Single 4-Step Atomic Lua Rollback (`scripts/lua/rollback_order.lua`):**
   - **Step 1 (CAS Guard):** Under `lock:order:{order_id}` (`PX 10000`), transition `order:{order_id}:status` to `EXPIRED` or `CANCELLED` **only** if current status is `PENDING_PAYMENT`. Otherwise abort with `ABORTED_ALREADY_PAID` (if `PAID`) or `ABORTED_ALREADY_TERMINAL` (prune from `orders:pending_expiry`, zero stock/code mutation).
   - **Step 2 (Stock Restoration):** Acquire `lock:inventory:{sku}` (`PX 5000`) in sorted SKU order (releasing both order and inventory locks in `finally`), validate all `stock:{sku}` keys before any mutation, restore in integer grams formatted as `"%.2f"`.
   - **Step 3 (Code & Index Release):** Score-guarded `ZREM active_codes:{subtotal_idr} {unique_code}`, owner-safe `DEL pending_nominal:{total_tagihan_idr}`, and `ZREM orders:pending_expiry {order_id}`.
   - **Step 4 (Telegram Re-Order UX):** `sendMessage` (`parse_mode: "HTML"`, `&` -> `<` -> `>` escaped) with inline button `[🔄 Pesan Ulang Sekarang]` (`callback_data: "reorder:{order_id}"`, `<= 64` UTF-8 bytes).
2. **Dual-Column `Pesanan_B2B` Alignment (`TECH-019`):**
   - `wf06-update-sheets` (`Update Pesanan_B2B`, `matchingColumns: ["order_id"]`) writes **both** `status` and `status_pesanan` to `={{ $json.target_status }}` (`"EXPIRED"` | `"CANCELLED"`), preventing split-brain with `WF-04`.
3. **Pre-Production `$env.*` Parameterization & Sheets Error Isolation (`TECH-020`):**
   - Resolve `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST` (`|| 'rkb-redis'`), `REDIS_PORT` (`|| 6379`), `INTERNAL_WEBHOOK_SECRET`, and `SETTLEMENT_SECRET` via `$env.*` (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`).
   - Bind `wf06-update-sheets` to `credentials.googleApi = { id: "rkb-google-sheets-sa", name: "RKB Google Sheets SA" }` (`Editor` on `PESANAN_B2B_DOC_ID` only; `KATALOG_KOPI_DOC_ID` remains `Viewer`).
   - Isolate Sheets failures (`wf06-sheets-error`): log structured error without re-running Lua CAS and without blocking the Telegram notice.
4. **Internal Cancel Webhook & Negative Group `chat_id` (`TECH-025`):**
   - `wf06-cancel-webhook` exposes `POST /webhook/cancel-order` strictly on `rkb_internal` (blocked from public `cloudflared` ingress).
   - `wf06-verify-cancel-secret` compares `x-internal-secret` against `$env.INTERNAL_WEBHOOK_SECRET || $env.SETTLEMENT_SECRET` using `crypto.timingSafeEqual`, returning `401` if invalid.
   - Normalizes `{ order_id, chat_id, target_status: "CANCELLED", reason: "user_cancelled", callback_query_id? }`.
   - `wf06-valid-chat-id` accepts negative group IDs via `Number.isSafeInteger($json.chat_id) && $json.chat_id !== 0` (matching `WF-01`, `WF-02`, `WF-05`).
5. **Callback Timeout & Stale Safety:**
   - `wf06-answer-cb` uses `timeout: 2500` (`< 3,000 ms`); `400 query is too old` is caught by `wf06-stale-cb-handler` as an idempotent no-op.

## 3. Interface & Schema Contracts

### 3.1 Boundary Interface Matrix

| Interface / Node | Direction | Protocol & Auth | Timeout / Budget | Idempotency / Lock Key |
| :--- | :--- | :--- | :--- | :--- |
| `wf06-schedule-trigger` | Internal | Cron (`*/1 * * * *`) | `< 5 s` batch (`LIMIT 0 50`) | `orders:pending_expiry` (`1800 s` TTL) |
| `wf06-exec-trigger` (`cancel:{id}`) | Inbound | `answerCallbackQuery` | `timeout: 2500` (`< 3,000 ms`) | `order:{order_id}:status` |
| `wf06-cancel-webhook` (`POST /cancel-order`) | Internal (`rkb_internal`) | HTTP + `x-internal-secret` (`timingSafeEqual`) | `< 3,000 ms` | `order:{order_id}:status` |
| `wf06-scan-zset` / `wf06-atomic-rollback` | Internal | Redis RESP3 (`$env.REDIS_HOST`:`$env.REDIS_PORT`) | `1500 ms` socket | `lock:order:{id}` (`PX 10000`), `lock:inventory:{sku}` (`PX 5000`) |
| `wf06-update-sheets` | Egress | Google Sheets v4 (`rkb-google-sheets-sa`) | `10 s` | `matchingColumns: ["order_id"]` |
| `wf06-send-tg` | Egress | HTTPS `$env.TELEGRAM_API_BASE/bot$env.TELEGRAM_BOT_TOKEN/sendMessage` | `8000 ms` | `order_id` + `target_status` |

### 3.2 Output & Update Contracts

```typescript
export type RollbackOutcome =
  | "EXPIRED"
  | "CANCELLED"
  | "ABORTED_ALREADY_PAID"
  | "ABORTED_ALREADY_TERMINAL";

export interface OrderRollbackResult {
  readonly orderId: string;
  readonly outcome: RollbackOutcome;
  readonly restoredItems?: readonly {
    readonly sku: string;
    readonly restoredKg: string;   // "^[0-9]+\\.[0-9]{2}$"
    readonly newBalanceKg: string;
  }[];
  readonly releasedCode?: number | null; // 10..999
  readonly notificationSent: boolean;
}

export interface PesananB2BExpiryUpdate {
  readonly order_id: string;
  readonly status: "EXPIRED" | "CANCELLED";
  readonly status_pesanan: "EXPIRED" | "CANCELLED";
}
```

## 4. Security & Failure Modes

| Failure Mode / Threat | Mitigation |
| :--- | :--- |
| Settlement vs. Expiry race at `t = 1800s` | `lock:order:{id}` (`PX 10000`) + Step 1 Lua CAS (`== "PENDING_PAYMENT"`) |
| Double stock restoration on retry | Lua CAS aborts non-`PENDING_PAYMENT` orders; `orders:pending_expiry` pruned |
| Forged `/webhook/cancel-order` | `rkb_internal` only + `crypto.timingSafeEqual` on `x-internal-secret` (`401`) |
| Forged `cancel:{order_id}` across chats | Verify `chat_id` ownership against `order:{id}:meta` |
| `Pesanan_B2B` update fails (`403`/`429`/`5xx`) | `wf06-sheets-error` logs audit without re-running Lua CAS or blocking TG notice |
| `WF-06` SA mutates `Katalog_Kopi` | Per-sheet IAM (`Editor` on `Pesanan_B2B` only, `Viewer` on `Katalog_Kopi`) |
| Stale `answerCallbackQuery` (`400 query is too old`) | `wf06-stale-cb-handler` treats as idempotent no-op |
| Hardcoded bot token / secrets | `$env.*` parameterization + `lint:security` + redacted JSON logs |

## 5. Normative Invariants & Verification Matrix (RFC 2119)

| Invariant ID | Normative Rule (RFC 2119) | Verification Seam & Layer |
| :--- | :--- | :--- |
| **INV-EXP-01** | All rollback triggers (60s cron, `cancel:{order_id}`, `POST /webhook/cancel-order`) MUST acquire `lock:order:{order_id}` (`PX 10000`) and pass Step 1 Lua CAS (`== "PENDING_PAYMENT"`), aborting with `ABORTED_ALREADY_PAID` / `ABORTED_ALREADY_TERMINAL` otherwise. | `L1` / `L3` (`workflows/tests/expiry.test.ts`, `mise run test:redis:lua`) |
| **INV-EXP-02** | `rollback_order.lua` MUST acquire sorted `lock:inventory:{sku}` (`PX 5000`), validate all `stock:{sku}` keys before mutation, restore integer grams (`"%.2f"`), score-guarded `ZREM active_codes:{subtotal_idr}`, owner-safe `DEL pending_nominal:{total}`, and `ZREM orders:pending_expiry`. | `L3` (`scripts/test-redis-lua.sh` on `16379`) |
| **INV-EXP-03** | `wf06-update-sheets` MUST bind `rkb-google-sheets-sa` (`Editor` on `PESANAN_B2B_DOC_ID` only, `Viewer` on `Katalog_Kopi`), update both `status` and `status_pesanan` to `$json.target_status`, and isolate Sheets errors without re-running Lua CAS or blocking Telegram notices. | `L0` / `L1` (`validate:workflows:deep`, `workflows/tests/expiry.test.ts`) |
| **INV-EXP-04** | `WF-06` MUST remain `<= 25` nodes (`25/25`), `active: false` in git, and resolve `TELEGRAM_API_BASE`, `TELEGRAM_BOT_TOKEN`, `PESANAN_B2B_DOC_ID`, `REDIS_HOST`, `REDIS_PORT`, `INTERNAL_WEBHOOK_SECRET`, and `SETTLEMENT_SECRET` via `$env.*`. | `L0` (`mise run validate:workflows:deep`, `lint:security`) |
| **INV-EXP-05** | `POST /webhook/cancel-order` MUST be blocked from public `cloudflared` ingress and authenticate `x-internal-secret` via `crypto.timingSafeEqual` (`401` on mismatch); `wf06-valid-chat-id` MUST accept `Number.isSafeInteger(x) && x !== 0` (including negative group IDs). | `L1` / `L2` (`workflows/tests/expiry.test.ts`) |
| **INV-EXP-06** | `WF-06` MUST ACK `answerCallbackQuery` in `< 3,000 ms` (`timeout: 2500`, stale `400` no-op) and send HTML-escaped notices with `reorder:{order_id}` (`<= 64` UTF-8 bytes). | `L2` (`workflows/tests/expiry.test.ts` + `tg-mock`) |
