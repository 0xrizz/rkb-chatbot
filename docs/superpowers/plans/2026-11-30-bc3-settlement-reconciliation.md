# BC3 Settlement Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and locally verify Bounded Context 3 (`SettlementReconciliation`) in full local development mode: atomic Redis 7.2 ZSET unique payment code allocation/release, pure-V8 Cloudflare Worker dynamic EMVCo QRIS generation, and dev-mode `postal-mime` email ingest plus n8n `wf04-settlement.json` reconciliation.

**Architecture:** Checkout allocates a collision-free unique code in `[10, 99]` then `[100, 999]` via Redis 7.2 Lua ZSET CAS (`1800s` epoch score) and indexes `pending_nominal:{total_tagihan_idr}` for O(1) lookup. A pure-V8 Cloudflare Worker (`POST /qris/generate`) mutates static EMVCo `TTLLVV` payloads to amount-locked dynamic QRIS with CRC-16/CCITT-FALSE, while the Email Ingest Worker (`postal-mime`, `<= 512 KB`) forwards parsed `.eml` fixtures to n8n `wf04-settlement.json` to transition `PENDING_PAYMENT -> PAID` atomically.

**Tech Stack:** Bun `1.4.4` (`bun test`), Redis `7.2.4` (`127.0.0.1:16379` / `6379`, Lua 5.1 + `cjson`), Cloudflare Workers (`wrangler 3.111.0`, `miniflare 3.20250214.0`, Web Crypto SHA-256 + `crypto.subtle.timingSafeEqual`, `postal-mime`), n8n Webhook v2+ (`workflows/wf04-settlement.json`).

**Spec:**
- `.scratch/unique-code-allocation/spec.draft.md`, `.scratch/unique-code-allocation/dossiers/TECH-007-unique-code-allocation.md`, `.scratch/unique-code-allocation/tickets/RKB-07-unique-code-allocation.md`
- `.scratch/dynamic-qris/spec.draft.md`, `.scratch/dynamic-qris/dossiers/TECH-008-dynamic-qris.md`, `.scratch/dynamic-qris/tickets/RKB-09-dynamic-qris.md`
- `.scratch/settlement-matching/spec.draft.md`, `.scratch/settlement-matching/dossiers/TECH-009-settlement-matching.md`, `.scratch/settlement-matching/tickets/RKB-10-settlement-matching.md`

## Global Constraints

- Development (`full local`) scope ONLY: Redis 7.2 on `127.0.0.1:16379` / `6379`, Cloudflare Workers tested locally via `bun test` + Miniflare `dispatchFetch`, synthetic `.eml` fixtures in `workers/tests/fixtures/**`, zero live Cloudflare or SMTP deploy steps.
- Redis `7.2.4` lacks per-field Hash TTLs: `active_codes:{subtotal_idr}` MUST be a `ZSET` with Unix epoch scores (`now + 1800`), never a `Hash`, and MUST NOT overload ZSET scores with order status (`order:{order_id}:status` is separate).
- Redis Lua pitfalls: wrap every `ARGV[n]` in `tonumber(...)` before arithmetic; Redis `ZSCORE` returns RESP2 Nil which maps to Lua boolean `false` (never `nil`).
- Pure V8 isolate boundary (`edge/cli.ts check`): zero `canvas`, `sharp`, `node:fs`, `puppeteer`, or `vitest` imports anywhere under `workers/**`.
- Constant-time auth: `X-Settlement-Secret` MUST be compared via SHA-256 digests + `crypto.subtle.timingSafeEqual` (no `===` or length short-circuits).
- Never use regex replacement on EMVCo QRIS strings; parse top-level `TTLLVV` sequentially and preserve `26..51`, `52`, `58..62` byte-for-byte.
- Email Worker MUST validate SMTP envelope `message.from` (never MIME `parsed.from`), enforce `0 < rawSize <= 524288` (`512 KB`), never call `message.setReject(...)`, and never destructure `ctx` before `ctx.waitUntil(...)`.
- n8n `workflows/wf04-settlement.json` MUST use Webhook v2+ (`responseMode: "responseNode"`), wire fallible nodes via `onError: "continueErrorOutput"` to `main[1]` (`maxTries <= 5`, `waitBetweenTries <= 5000`), and return `HTTP 200` on unmatched/duplicate/`EXPIRED` with `auto_refund: false`.
- `tests/e2e/**` is locked to `planner`/`architect`; implementers MUST NOT edit `tests/e2e/**`.
- Use scoped `bun test <file>` and `.agents/scripts/` CLIs only; never run aggregate `mise run test`.

## Review Focus

1. **Cross-subtotal `pending_nominal` collision (`RKB-07` / Task 1):** When `subtotal_idr` is not a multiple of `1,000` (e.g., `150500` holds `150510` and `150490` requests a code), `alloc_paycode.lua` MUST check `EXISTS pending_nominal:{subtotal + k} == 0` and skip colliding `k = 20` to allocate `21` (`150511`) without overwriting the existing index.
2. **Redis `NOSCRIPT` cache miss after restart (`RKB-07` / Task 1):** When `EVALSHA` fails with `-NOSCRIPT` after `SCRIPT FLUSH`, the caller MUST reload the Lua script once and succeed without double-allocating.
3. **Nested sub-TLV `"01"` / `"54"` preservation (`RKB-09` / Task 2):** When Tag `26..51` or `62` contains `"01"` or `"54"` substrings inside merchant sub-TLVs, `POST /qris/generate` MUST mutate only root Tag `01` and Tag `54` while preserving nested tags byte-for-byte.
4. **Oversized or non-integer QRIS payload rejection (`RKB-09` / Task 2):** When `staticQris.length > 1024` or `totalTagihanIdr` is `0`, negative, float, or `> 13` digits, `POST /qris/generate` MUST fail closed with HTTP `400` (`RKB_MALFORMED_TLV` / `RKB_INVALID_AMOUNT`) and leak zero secrets or stack traces.
5. **Forged MIME `From:` vs SMTP envelope `message.from` and `EXPIRED` order late settlement (`RKB-10` / Task 3):** Email Worker MUST reject spoofed SMTP envelope `message.from` even when MIME `From:` is an allowed domain (silent-drop, no `setReject`, no `fetch`), and `wf04-settlement.json` MUST return `HTTP 200` with `outcome: "expired_order"` and `auto_refund: false` without transitioning `EXPIRED -> PAID`.

---

### Task 1: Atomic Redis 7.2 ZSET Unique Code Allocator & Score-Guarded Release (`RKB-07`)

**Files:**
- Create: `scripts/lua/alloc_paycode.lua`
- Create: `scripts/lua/release_paycode.lua`
- Test: `workflows/tests/paycode.test.ts`

**Interfaces:**
- Consumes: Redis 7.2.4 on `127.0.0.1:16379` (started ephemerally or via `REDIS_TEST_URL`), `KEYS` / `ARGV` contract from `TECH-007`.
- Produces:
  - `scripts/lua/alloc_paycode.lua`: `KEYS[1] = active_codes:{subtotal_idr}`, `KEYS[2] = pending_nominal:` (prefix), `ARGV = [order_id, subtotal_idr, now, ttl]` -> returns `[uniqueCode, totalTagihanIdr, expiresAt]` or `{ err = "PAYMENT_CODE_EXHAUSTED" }`.
  - `scripts/lua/release_paycode.lua`: `KEYS[1] = active_codes:{subtotal_idr}`, `KEYS[2] = pending_nominal:{total_tagihan_idr}`, `ARGV = [unique_code, expected_expires_at, order_id]` -> returns `1` (released) or `0` (stale/noop).
  - `pending_nominal:{total_tagihan_idr}` JSON string (`PendingNominalRecord`: `{ order_id, subtotal_idr, unique_code, expires_at }`, `EX 1800`) consumed by Task 3 (`RKB-10`).

- [ ] **Step 1: Write the failing L3 tests in `workflows/tests/paycode.test.ts`**

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

// Helper signature connecting to ephemeral Redis 7.2 on 127.0.0.1:16379
// and executing Lua via EVALSHA with single-retry SCRIPT LOAD on NOSCRIPT.
async function evalLua(scriptPath: string, keys: string[], args: (string | number)[]): Promise<unknown>;

describe("RKB-07: Redis 7.2 ZSET Unique Code Allocator", () => {
  test("prunes expired leases, allocates [10, 99] then spills to [100, 999], and indexes pending_nominal", async () => {
    // Seed active_codes:150000 with codes 10..99 at score 2800 (now=1000, ttl=1800)
    const res = await evalLua("scripts/lua/alloc_paycode.lua", ["active_codes:150000", "pending_nominal:"], ["ORD-100", 150000, 1000, 1800]);
    expect(res).toEqual([100, 150100, 2800]);
    // Assert ZSCORE active_codes:150000 "100" === "2800"
    // Assert GET pending_nominal:150100 parses to { order_id: "ORD-100", subtotal_idr: 150000, unique_code: 100, expires_at: 2800 }
    // Assert TTL pending_nominal:150100 > 1790 && <= 1800
  });

  test("fails closed with PAYMENT_CODE_EXHAUSTED when all 990 slots [10, 999] are active", async () => {
    // Seed codes 10..999 with score 2800
    await expect(evalLua("scripts/lua/alloc_paycode.lua", ["active_codes:150000", "pending_nominal:"], ["ORD-991", 150000, 1000, 1800]))
      .rejects.toThrow("PAYMENT_CODE_EXHAUSTED");
  });

  test("score-guarded release removes matching lease and skips stale sweep", async () => {
    // Seed code "10" with score 4600 and pending_nominal:150010 owned by ORD-NEW
    const stale = await evalLua("scripts/lua/release_paycode.lua", ["active_codes:150000", "pending_nominal:150010"], ["10", 2800, "ORD-OLD"]);
    expect(stale).toBe(0);
    // Assert ZSCORE active_codes:150000 "10" === "4600" and pending_nominal:150010 still owned by ORD-NEW
    const valid = await evalLua("scripts/lua/release_paycode.lua", ["active_codes:150000", "pending_nominal:150010"], ["10", 4600, "ORD-NEW"]);
    expect(valid).toBe(1);
    // Assert ZSCORE === null and GET pending_nominal:150010 === null
  });

  test("skips cross-subtotal pending_nominal collision when subtotal is not a multiple of 1000", async () => {
    // Pre-allocate ORD-A with subtotal 150500 -> code 10, pending_nominal:150510
    // Allocate ORD-B with subtotal 150490 (fill 10..19 first): k=20 gives 150510 (collides) -> must skip to k=21 (150511)
    const res = await evalLua("scripts/lua/alloc_paycode.lua", ["active_codes:150490", "pending_nominal:"], ["ORD-B", 150490, 1000, 1800]);
    expect(res).toEqual([21, 150511, 2800]);
  });

  test("reloads script once on NOSCRIPT after SCRIPT FLUSH", async () => {
    // Run SCRIPT FLUSH on 16379, then invoke evalLua -> must succeed via single reload
    const res = await evalLua("scripts/lua/alloc_paycode.lua", ["active_codes:150000", "pending_nominal:"], ["ORD-FLUSH", 150000, 1000, 1800]);
    expect(res).toEqual([10, 150010, 2800]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workflows/tests/paycode.test.ts`
Expected: FAIL with ENOENT (`scripts/lua/alloc_paycode.lua` not found).

- [ ] **Step 3: Implement `scripts/lua/alloc_paycode.lua` and `scripts/lua/release_paycode.lua`**

- In `scripts/lua/alloc_paycode.lua`:
  - Parse `order_id = ARGV[1]`, `subtotal = tonumber(ARGV[2])`, `now = tonumber(ARGV[3])`, `ttl = tonumber(ARGV[4])`, `expires_at = now + ttl`.
  - Execute `redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)`.
  - Scan `k = 10..999` (sequentially `[10, 99]` then `[100, 999]`): check `local score = redis.call("ZSCORE", KEYS[1], tostring(k))` (`score == false or tonumber(score) <= now`) AND `redis.call("EXISTS", KEYS[2] .. tostring(subtotal + k)) == 0`.
  - On first free slot: `ZADD KEYS[1] expires_at tostring(k)`, `EXPIRE KEYS[1] ttl`, `SET (KEYS[2] .. total) cjson.encode({ order_id = order_id, subtotal_idr = subtotal, unique_code = k, expires_at = expires_at }) NX EX ttl`, return `{ k, total, expires_at }`.
  - If no slot is free: `return redis.error_reply("PAYMENT_CODE_EXHAUSTED")`.
- In `scripts/lua/release_paycode.lua`:
  - Parse `code = ARGV[1]`, `expected_expires_at = tonumber(ARGV[2])`, `order_id = ARGV[3]`.
  - Read `local score = redis.call("ZSCORE", KEYS[1], code)`.
  - Guard `if score ~= false and tonumber(score) <= expected_expires_at then`: `redis.call("ZREM", KEYS[1], code)`, read `KEYS[2]`, if non-false and `cjson.decode(val).order_id == order_id` then `redis.call("DEL", KEYS[2])`, return `1`. Otherwise return `0`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test workflows/tests/paycode.test.ts`
Expected: PASS (all 5 tests green against local Redis 7.2 on port `16379`).

- [ ] **Step 5: Commit**

```bash
git add scripts/lua/alloc_paycode.lua scripts/lua/release_paycode.lua workflows/tests/paycode.test.ts
git commit -m "feat(bc3): add atomic Redis 7.2 ZSET paycode allocator and score-guarded release"
```

---

### Task 2: Pure V8 Cloudflare Worker Dynamic EMVCo QRIS Generator (`RKB-09`)

**Files:**
- Create: `workers/src/qris/crc16.ts`
- Create: `workers/src/qris/tlv.ts`
- Create: `workers/src/qris/handler.ts`
- Create: `workers/src/qris/index.ts`
- Create: `workers/src/qris/wrangler.jsonc`
- Test: `workers/tests/qris.test.ts`

**Interfaces:**
- Consumes: `totalTagihanIdr` produced by Task 1 (`RKB-07`), `GenerateQrisRequest` (`{ staticQris: string; totalTagihanIdr: number; orderId?: string }`), `X-Settlement-Secret` header.
- Produces:
  - `computeCrc16CcittFalse(input: string): string` (4 uppercase hex chars, poly `0x1021`, init `0xFFFF`).
  - `mutateStaticQrisToDynamic(staticQris: string, totalTagihanIdr: number): string` (pure V8 `TTLLVV` parser/mutator).
  - `POST /qris/generate` Worker entrypoint returning `200` `GenerateQrisResponse` (`{ payload: string; ttlSeconds: 1800; issuedAt: number; expiresAt: number }`) or RFC 9457 error JSON (`401` `RKB_UNAUTHORIZED`, `400` `RKB_INVALID_QRIS_CRC` | `RKB_INVALID_CURRENCY` | `RKB_INVALID_AMOUNT` | `RKB_MALFORMED_TLV`).

- [ ] **Step 1: Write the failing Miniflare `dispatchFetch` & golden CRC tests in `workers/tests/qris.test.ts`**

```ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { computeCrc16CcittFalse } from "../src/qris/crc16";

describe("RKB-09: Pure V8 Dynamic EMVCo QRIS Generator", () => {
  test("computes golden CRC-16/CCITT-FALSE vectors", () => {
    expect(computeCrc16CcittFalse("123456789")).toBe("29B1");
  });

  test("POST /qris/generate mutates static QRIS, preserves nested sub-TLVs with '01'/'54', and sets ttlSeconds 1800", async () => {
    // Static QRIS includes Tag 26 sub-TLV containing "010211" and "54049999" with valid Tag 63 CRC
    const res = await mf.dispatchFetch("http://localhost/qris/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Settlement-Secret": TEST_SECRET },
      body: JSON.stringify({ staticQris: VALID_STATIC_QRIS, totalTagihanIdr: 150010, orderId: "ORD-100" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ttlSeconds).toBe(1800);
    expect(body.expiresAt).toBe(body.issuedAt + 1800);
    expect(body.payload).toContain("010212");
    expect(body.payload).toContain("5406150010");
    expect(body.payload).toContain(EXPECTED_TAG_26_VERBATIM);
    expect(computeCrc16CcittFalse(body.payload.slice(0, -4))).toBe(body.payload.slice(-4));
  });

  test("rejects missing or invalid X-Settlement-Secret with 401 RKB_UNAUTHORIZED", async () => {
    const res = await mf.dispatchFetch("http://localhost/qris/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Settlement-Secret": "wrong" },
      body: JSON.stringify({ staticQris: VALID_STATIC_QRIS, totalTagihanIdr: 150010 }),
    });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("RKB_UNAUTHORIZED");
  });

  test("rejects bad CRC, non-360 currency, non-integer/float/zero amount, truncated TLV, and > 1024 char payload with 400", async () => {
    // Assert RKB_INVALID_QRIS_CRC, RKB_INVALID_CURRENCY, RKB_INVALID_AMOUNT (0, -1, 150010.5), RKB_MALFORMED_TLV (truncated & > 1024 chars)
    // Assert error JSON omits TEST_SECRET and stack traces
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workers/tests/qris.test.ts`
Expected: FAIL with module resolution error (`../src/qris/crc16` not found).

- [ ] **Step 3: Implement `crc16.ts`, `tlv.ts`, `handler.ts`, `index.ts`, and `wrangler.jsonc` under `workers/src/qris/`**

- `workers/src/qris/crc16.ts`: `export function computeCrc16CcittFalse(input: string): string` using UTF-8 bytes, poly `0x1021`, init `0xFFFF`, returning 4 uppercase hex digits.
- `workers/src/qris/tlv.ts`: `export function mutateStaticQrisToDynamic(staticQris: string, totalTagihanIdr: number): string` — reject `staticQris.length > 1024` or truncated/duplicate root `TTLLVV` (`RKB_MALFORMED_TLV`), verify Tag `63` CRC (`RKB_INVALID_QRIS_CRC`), require Tag `01` in `{"11", "12"}` and Tag `53 === "360"` (`RKB_INVALID_CURRENCY`), validate integer IDR `^[1-9][0-9]*$` `<= 13` digits (`RKB_INVALID_AMOUNT`), set Tag `01="12"` and Tag `54`, sort root tags numerically ascending, append `"6304"` + `computeCrc16CcittFalse(...)`.
- `workers/src/qris/handler.ts`: `export async function handleQrisRequest(request: Request, env: QrisEnv): Promise<Response>` — SHA-256 + `crypto.subtle.timingSafeEqual` on `X-Settlement-Secret`, structured JSON log (`traceId`, `orderId`, `status`, `latencyMs` without secret), RFC 9457 error responses.
- `workers/src/qris/index.ts` & `workers/src/qris/wrangler.jsonc`: Worker `fetch` export and Wrangler config (`observability.enabled: true`, `observability.traces.enabled: true`).

- [ ] **Step 4: Run test and edge purity check to verify they pass**

Run: `bun test workers/tests/qris.test.ts && mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
Expected: PASS (`workers/tests/qris.test.ts` green and `edge/cli.ts check` reports zero banned imports).

- [ ] **Step 5: Commit**

```bash
git add workers/src/qris/ workers/tests/qris.test.ts
git commit -m "feat(bc3): add pure-V8 Cloudflare Worker dynamic EMVCo QRIS generator"
```

---

### Task 3: Dev-Mode Email Ingest Worker (`postal-mime`) & n8n Settlement Matching (`RKB-10`)

**Files:**
- Create: `workers/src/email-ingest/parser.ts`
- Create: `workers/src/email-ingest/handler.ts`
- Create: `workers/src/email-ingest/wrangler.jsonc`
- Create: `workers/tests/fixtures/shopeepay-settlement.eml`
- Create: `workers/tests/fixtures/airpay-settlement.eml`
- Create: `workers/tests/fixtures/oversized-513kb.eml`
- Create: `workers/tests/fixtures/deep-nested.eml`
- Create: `workflows/wf04-settlement.json`
- Test: `workers/tests/email-ingest.test.ts`

**Interfaces:**
- Consumes: `pending_nominal:{total_tagihan_idr}` and `active_codes:{subtotal_idr}` populated by Task 1 (`RKB-07`); `X-Settlement-Secret` contract shared with Task 2 (`RKB-09`).
- Produces:
  - `handleSettlementEmail(message: ForwardableEmailMessage, env: EmailIngestEnv, ctx: ExecutionContext): Promise<void>` in `workers/src/email-ingest/handler.ts`.
  - `parseSettlementEmail(rawBuffer: ArrayBuffer, senderDomain: string): Promise<SettlementWebhookPayload | null>` in `workers/src/email-ingest/parser.ts` using `PostalMime.parse(rawBuffer, { maxNestingDepth: 16, maxHeadersSize: 65536, maxPartCount: 32, maxForwardedAddresses: 8 })`.
  - `workflows/wf04-settlement.json`: n8n `settlement-matching` Webhook v2+ (`POST /webhook/settlement-matching`, `responseMode: "responseNode"`, `onError: "continueErrorOutput"` -> `main[1]`, `maxTries <= 5`, `waitBetweenTries <= 5000`) executing inline Redis Lua CAS (`idemp:settle:{ref}` `EX 86400`, `pending_nominal:{amount_paid}`, `PENDING_PAYMENT -> PAID`, score-guarded `ZREM`) to stay strictly within `RKB-10` `scope_paths`.

- [ ] **Step 1: Create synthetic `.eml` fixtures and write failing tests in `workers/tests/email-ingest.test.ts`**

```ts
import { describe, expect, spyOn, test } from "bun:test";
import { handleSettlementEmail } from "../src/email-ingest/handler";
import wf04 from "../../workflows/wf04-settlement.json";

describe("RKB-10: Dev-Mode Email Ingest & Settlement Matching", () => {
  test("parses synthetic ShopeePay/Airpay .eml fixtures and dispatches ctx.waitUntil POST with X-Settlement-Secret", async () => {
    // Load workers/tests/fixtures/shopeepay-settlement.eml & airpay-settlement.eml as ReadableStream
    // Spy on globalThis.fetch and assert URL, X-Settlement-Secret, amount_paid, and settlement_ref_id
    expect(setRejectSpy).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("silent-drops spoofed SMTP envelope message.from even when MIME From header is allowed", async () => {
    // message.from = "attacker@evil.example" while .eml MIME From: noreply@shopeepay.co.id
    await handleSettlementEmail(spoofedMessage, env, ctx);
    expect(setRejectSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("silent-drops > 512 KB and deeply nested MIME (> 16 levels) without setReject or fetch", async () => {
    // Load oversized-513kb.eml (rawSize > 524288) and deep-nested.eml
    expect(setRejectSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("wf04-settlement.json conforms to n8n Webhook v2+, continueErrorOutput, and settles PAID / silent-drops EXPIRED with HTTP 200", async () => {
    // Assert Webhook v2+ responseMode === "responseNode" and all fallible nodes have onError === "continueErrorOutput"
    // Execute settlement CAS Lua against local Redis 16379 for active_pending_payment (-> PAID, code released),
    // duplicate_settlement_ref_id (-> unchanged), unmatched_amount_paid (-> unchanged), and expired_order_status (-> EXPIRED, auto_refund: false)
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test workers/tests/email-ingest.test.ts`
Expected: FAIL with module resolution error (`../src/email-ingest/handler` not found).

- [ ] **Step 3: Implement `workers/src/email-ingest/**`, `workers/tests/fixtures/**`, and `workflows/wf04-settlement.json`**

- `workers/tests/fixtures/`: Create synthetic `shopeepay-settlement.eml`, `airpay-settlement.eml` (valid RFC 5322 MIME with IDR amount + reference ID), `oversized-513kb.eml`, and `deep-nested.eml` (> 16 nested `multipart/mixed` parts).
- `workers/src/email-ingest/parser.ts`: Bounded `PostalMime.parse` (`maxNestingDepth: 16`, `maxHeadersSize: 65536`, `maxPartCount: 32`, `maxForwardedAddresses: 8`) + pure-V8 text/HTML extractor for `amount_paid` and `settlement_ref_id`.
- `workers/src/email-ingest/handler.ts` & `wrangler.jsonc`: Check SMTP envelope `message.from` domain against `env.ALLOWED_SENDER_DOMAINS`, check `0 < message.rawSize <= 524288`, buffer `message.raw` once, parse, and call `ctx.waitUntil(fetch(env.SETTLEMENT_WEBHOOK_URL, ...))` with `X-Settlement-Secret`. Never call `message.setReject(...)`.
- `workflows/wf04-settlement.json`: Export valid n8n workflow (`WF-04`) with Webhook v2+ (`responseMode: "responseNode"`), constant-time `X-Settlement-Secret` check (`401`), Redis `SET idemp:settle:{ref} 1 NX EX 86400`, `GET pending_nominal:{amount_paid}`, inline Lua CAS (`PENDING_PAYMENT -> PAID` + score-guarded `ZREM` + `DEL pending_nominal`), Sheets `Pesanan_B2B` update (`onError: "continueErrorOutput"`, `maxTries <= 5`, `waitBetweenTries <= 5000`), and `HTTP 200` silent-drop audit branch (`auto_refund: false`).

- [ ] **Step 4: Run test and edge purity check to verify they pass**

Run: `bun test workers/tests/email-ingest.test.ts && mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
Expected: PASS (`workers/tests/email-ingest.test.ts` green and `edge/cli.ts check` reports zero banned imports).

- [ ] **Step 5: Commit**

```bash
git add workers/src/email-ingest/ workers/tests/email-ingest.test.ts workers/tests/fixtures/ workflows/wf04-settlement.json
git commit -m "feat(bc3): add dev-mode postal-mime email ingest worker and wf04 settlement workflow"
```

---

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-11-30-bc3-settlement-reconciliation.md`. Please review the plan. Which execution approach would you prefer?

- **Subagent-driven** — A fresh subagent implements each task under a `sdd/cli.ts` `ExecutionLease` using `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) and `subagent-driven-development`, with a fresh reviewer checking each slice before the next starts, plus a whole-branch review at the end.
- **Native** — I implement every task in this session, then `adversarial-reviewer` checks the whole branch via `.agents/scripts/exec/cli.ts review-package`. Cheapest and fastest; no independent per-task review until the end.

**For this plan I recommend Subagent-driven**, because Tasks 1–3 span distinct `ONE_WAY_DOOR_GLOBS` (`scripts/lua/**`, `workers/**`, `workflows/**`) with strict `scope_paths` isolation and an explicit `RKB-10` dependency on `RKB-07` and `RKB-09`. Does the plan capture what you want, and which approach should we use?
