# Settlement Matching Fix & Production Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix `/settle` order nominal resolution (`total_tagihan_idr` vs `nominal_unik`), add redacted structured failure logging in `bot/`, prevent `n8n` V8 heap OOM & enable error execution retention in `docker-compose.prod.yml`, bypass Cloudflare Browser Integrity Check (`1010`) on `/webhook/settlement-matching`, and deploy + verify live on AWS EC2.

**Architecture:** The `bot/` gateway (`bot/src/redis.ts` + `bot/src/bot.ts`) resolves order amounts from Redis `order:{orderId}:meta` and dispatches `POST /webhook/settlement-matching` to `n8n` with `X-Settlement-Secret`. External settlement webhooks from MacroDroid/email workers transit Cloudflare (`rkb-chatbot-hobby.my.id`) to `n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching`, where a scoped `http_config_settings` rule disables `bic` while `n8n` retains `EXECUTIONS_DATA_SAVE_ON_ERROR=all` and a 1024 MB V8 heap ceiling.

**Tech Stack:** Bun + TypeScript (`grammY`), Docker Compose (`n8nio/n8n:1.85.4`), Cloudflare Rulesets API (`http_config_settings`), AWS EC2 SSM (`ap-southeast-2`, `i-024792a0b76ebe9c2`).

**Spec:** Production Audit + User Grilling Requirements (2026-12-15):
- `bot/src/redis.ts:116-128` (`resolveOrderNominal`) vs `workflows/wf07-checkout.json` (`total_tagihan_idr`)
- `bot/src/bot.ts:421-443,652-683,696-729` (structured observability for `/settle`, `/batal`, checkout)
- `docker-compose.prod.yml:82-149` (`n8n` `NODE_OPTIONS` and `EXECUTIONS_DATA_SAVE_ON_ERROR`)
- Cloudflare Zone `f3c5eacc38bfa54456fa366ba93eb793` (`rkb-chatbot-hobby.my.id`) `http_config_settings`
- AWS EC2 `i-024792a0b76ebe9c2` (`/opt/rkb/app` in `ap-southeast-2`)

## Global Constraints

- Keep `ADMIN_CHAT_ID=6108970482` only in `.env.prod`; `7227123826` remains a non-admin customer test account.
- Keep `rkb-email-ingest-worker` strict (`ALLOWED_SENDER_DOMAINS=shopee.co.id,shopeepay.co.id,airpay.co.id`); MacroDroid is the primary real-time settlement path.
- Never log `TELEGRAM_BOT_TOKEN`, `SETTLEMENT_SECRET`, `INTERNAL_WEBHOOK_SECRET`, `API_SERVER_KEY`, or raw prompt/secret payloads in structured logs.
- Use granular verification commands (`(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`, `mise run lint:containers`, `mise run lint:code`); never run aggregate `mise run lint` or `mise run test`.
- Do not modify `tests/e2e/**` inside `implementer` or `patch-subagent` leases.

## Review Focus

- **Zero, negative, or non-finite nominal values in `order:{orderId}:meta`:** `resolveOrderNominal` must return `null` for `0`, `-100`, `NaN`, `Infinity`, or non-numeric strings rather than forwarding invalid amounts to `WF-04`. (Pinned in Task 1)
- **Precedence and backward compatibility (`total_tagihan_idr` vs `nominal_unik`):** `resolveOrderNominal` must prefer valid `total_tagihan_idr` and fall back to valid `nominal_unik` for legacy orders. (Pinned in Task 1)
- **Downstream webhook failure observability without secret leakage:** Non-OK responses or thrown errors from `WF-04` (`/settle`), `WF-06` (`/batal`), and `WF-07` (checkout) must emit structured JSON logs with `event`, `chatId`, `orderId`, `status`, and redacted error context, containing zero configured secrets. (Pinned in Task 1)
- **Admin-only `/settle` authorization boundary:** Non-admin `chatId` (e.g. `7227123826`) must be rejected before `resolveOrderNominal` or `invokeWf04Settle` is invoked. (Pinned in Task 1 & Task 4)
- **Scoped Cloudflare `bic` bypass:** Disabling `bic` (`Browser Integrity Check`) must match only `http.host eq "n8n.rkb-chatbot-hobby.my.id" and http.request.uri.path eq "/webhook/settlement-matching"`, leaving zone-wide `browser_check = "on"` intact and `X-Settlement-Secret` auth enforced by `n8n`. (Pinned in Task 3 & Task 4)

---

### Task 1: Fix `resolveOrderNominal` and Add Structured Observability in `bot/`

**Files:**
- Modify: `bot/src/redis.ts:116-128`
- Modify: `bot/src/bot.ts:420-443,652-729`
- Test: `bot/tests/routing.test.ts` (and/or `bot/tests/bot.test.ts`)

**Interfaces:**
- Consumes: `RedisStore` (`bot/src/redis.ts`), `invokeWf04Settle`, `invokeWf06Cancel`, `invokeWf07Checkout` (`bot/src/clients.ts`), `extractErrorMeta` (`bot/src/bot.ts:94-106`)
- Produces: `resolveOrderNominal(redis: RedisStore, orderId: string): Promise<number | null>` (`bot/src/redis.ts`), structured `console.log` / `console.error` events (`settle_attempted`, `settle_failed`, `cancel_failed`, `checkout_failed`) in `bot/src/bot.ts`

- [ ] **Step 1: Write failing unit tests in `bot/tests/routing.test.ts`**

Add unit tests covering:
1. `resolveOrderNominal` returns `total_tagihan_idr` when present, falls back to `nominal_unik` when `total_tagihan_idr` is absent, prefers `total_tagihan_idr` when both exist, and returns `null` for `0`, `-500`, `NaN`, `"35012"`, malformed JSON, or missing key.
2. `/settle ORD-WF07` succeeds end-to-end when `order:ORD-WF07:meta` only contains `{ total_tagihan_idr: 45123 }`, invoking `WF-04` with `amount_paid: 45123` and emitting a structured `settle_attempted` log.
3. `/settle`, `/batal`, and checkout failures (`!res.ok`) emit structured `console.error` logs (`settle_failed`, `cancel_failed`, `checkout_failed`) containing `status` and `orderId`/`chatId`, while `JSON.stringify(errorLogs)` contains zero secrets (`TELEGRAM_BOT_TOKEN`, `SETTLEMENT_SECRET`, `INTERNAL_WEBHOOK_SECRET`, `API_SERVER_KEY`).

- [ ] **Step 2: Run bot tests to verify the new tests fail**

Run: `(cd bot && bun test tests/routing.test.ts)`
Expected: FAIL because `resolveOrderNominal` currently ignores `total_tagihan_idr` and does not validate positive finite numbers, and `bot/src/bot.ts` does not emit the structured logs.

- [ ] **Step 3: Implement `resolveOrderNominal` fix in `bot/src/redis.ts`**

Update `resolveOrderNominal(redis: RedisStore, orderId: string): Promise<number | null>` at `bot/src/redis.ts:116-128` to parse `order:{orderId}:meta` and validate a positive finite number helper (`typeof v === "number" && Number.isFinite(v) && v > 0`), checking `meta.total_tagihan_idr` first and falling back to `meta.nominal_unik`.

- [ ] **Step 4: Add secret-safe structured logging in `bot/src/bot.ts`**

Add a small secret-redaction helper `redactText(text: string, config: BotConfig): string` in `bot/src/bot.ts` (replacing any non-empty `config.telegramBotToken`, `config.settlementSecret`, `config.internalWebhookSecret`, `config.apiServerKey` with `"[REDACTED]"` and truncating to 240 chars) and emit:
- In `/settle` (`bot/src/bot.ts:696-729`):
  - `console.log({ event: "settle_attempted", chatId, orderId, nominal, status: res.status, ok: res.ok })`
  - When `!res.ok`: read `const bodySnippet = redactText(await res.text().catch(() => ""), config);` and call `console.error({ event: "settle_failed", chatId, orderId, nominal, status: res.status, bodySnippet })`.
- In `handleCancel` (`bot/src/bot.ts:652-683`):
  - When `!res.ok`: `console.error({ event: "cancel_failed", chatId, orderId: snap.orderId, status: res.status, bodySnippet: redactText(await res.text().catch(() => ""), config) })`.
- In `submitCheckout` (`bot/src/bot.ts:408-447`):
  - When `!res.ok`: `console.error({ event: "checkout_failed", chatId, orderId, status: res.status, bodySnippet: redactText(await res.text().catch(() => ""), config) })`.

- [ ] **Step 5: Run full `bot/` test suite and TypeScript typecheck**

Run: `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)`
Expected: All tests PASS, 0 TypeScript errors.

- [ ] **Step 6: Commit `bot/` changes**

```bash
git add bot/src/redis.ts bot/src/bot.ts bot/tests/routing.test.ts
git commit -m "fix(bot): resolve total_tagihan_idr in /settle and add redacted failure logs"
```

---

### Task 2: Harden `n8n` Heap Limit & Error Execution Retention in `docker-compose.prod.yml`

**Files:**
- Modify: `docker-compose.prod.yml:97-102`

**Interfaces:**
- Produces: `rkb-n8n-prod` container environment with `NODE_OPTIONS=--dns-result-order=ipv4first --max-old-space-size=1024` and `EXECUTIONS_DATA_SAVE_ON_ERROR=all`.

- [ ] **Step 1: Update `n8n` environment in `docker-compose.prod.yml`**

At `docker-compose.prod.yml:97-102`, update:
- `- NODE_OPTIONS=--dns-result-order=ipv4first --max-old-space-size=1024`
- Add `- EXECUTIONS_DATA_SAVE_ON_ERROR=all` right after `EXECUTIONS_DATA_SAVE_ON_SUCCESS=${EXECUTIONS_DATA_SAVE_ON_SUCCESS:-none}`.

- [ ] **Step 2: Validate Compose syntax and repository lint gates**

Run: `mise run lint:containers && mise run lint:code`
Also run: `docker compose -f docker-compose.prod.yml config --quiet` (if `.env.prod` is absent locally, pass dummy env vars or verify YAML syntax via `yamllint` / `lint:containers`).
Expected: Exit code 0, zero lint or compose schema errors.

- [ ] **Step 3: Commit `docker-compose.prod.yml` change**

```bash
git add docker-compose.prod.yml
git commit -m "fix(prod): raise n8n max-old-space-size to 1024MB and retain failed executions"
```

---

### Task 3: Add Scoped Cloudflare Configuration Rule Bypassing `bic` on `/webhook/settlement-matching`

**Files:**
- Live Cloudflare Zone: `rkb-chatbot-hobby.my.id` (`zone_id: f3c5eacc38bfa54456fa366ba93eb793`)

**Interfaces:**
- Uses: `cloudflare_cloudflare` MCP (`search` + `execute`)
- Produces: Active `http_config_settings` ruleset rule disabling `bic` when `http.host eq "n8n.rkb-chatbot-hobby.my.id" and http.request.uri.path eq "/webhook/settlement-matching"`.

- [ ] **Step 1: Inspect existing `http_config_settings` ruleset on zone `f3c5eacc38bfa54456fa366ba93eb793`**

Use `cloudflare_cloudflare` MCP (`GET /zones/f3c5eacc38bfa54456fa366ba93eb793/rulesets/phases/http_config_settings/entrypoint`) to check whether an entrypoint ruleset already exists and list any current rules so none are overwritten.

- [ ] **Step 2: Create or update the `http_config_settings` ruleset rule**

Use `cloudflare_cloudflare` MCP (`PUT /zones/f3c5eacc38bfa54456fa366ba93eb793/rulesets/phases/http_config_settings/entrypoint` or `POST .../rules`) preserving any existing rules and adding:
- `description`: `"Bypass Browser Integrity Check for n8n settlement webhook"`
- `expression`: `http.host eq "n8n.rkb-chatbot-hobby.my.id" and http.request.uri.path eq "/webhook/settlement-matching"`
- `action`: `"set_config"`
- `action_parameters`: `{ "bic": false }`
- `enabled`: `true`

- [ ] **Step 3: Verify rule persistence via `GET` entrypoint**

Re-read `GET /zones/f3c5eacc38bfa54456fa366ba93eb793/rulesets/phases/http_config_settings/entrypoint` and confirm `enabled: true`, `action_parameters.bic === false`, and exact host/path expression.

---

### Task 4: Deploy to AWS EC2 (`i-024792a0b76ebe9c2`) and Run Live Verification Probes

**Files:**
- Remote EC2 host: `i-024792a0b76ebe9c2` (`ap-southeast-2`, `/opt/rkb/app`)

**Interfaces:**
- Uses: `aws-core_aws-mcp` (`aws___run_script` / SSM `SendCommand`), `./scripts/prod.sh`, `./scripts/prod-smoke.sh`

- [ ] **Step 1: Push or sync committed changes to `/opt/rkb/app` on `i-024792a0b76ebe9c2`**

Push local commits (`git push`) and pull on EC2 via SSM `SendCommand` (`cd /opt/rkb/app && git pull --ff-only`), or verify `git status` is clean and matches the commit SHA.

- [ ] **Step 2: Rebuild `bot` and `n8n` containers and run smoke gate**

Via SSM `SendCommand` in `/opt/rkb/app`:
```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build bot n8n
./scripts/prod.sh status
./scripts/prod-smoke.sh
```
Expected: Both `rkb-bot-prod` and `rkb-n8n-prod` report `healthy`, and `./scripts/prod-smoke.sh` prints `OPS_SMOKE_OK: all production smoke checks passed`.

- [ ] **Step 3: Verify `rkb-n8n-prod` runtime environment**

Via SSM `SendCommand`:
```bash
docker inspect rkb-n8n-prod --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^(NODE_OPTIONS|EXECUTIONS_DATA_SAVE_ON_ERROR)='
```
Expected:
- `NODE_OPTIONS=--dns-result-order=ipv4first --max-old-space-size=1024`
- `EXECUTIONS_DATA_SAVE_ON_ERROR=all`

- [ ] **Step 4: Run non-destructive live settlement webhook probe with non-browser `User-Agent`**

Via SSM `SendCommand` (or local `curl` / Python `urllib` reading `SETTLEMENT_SECRET` from `/opt/rkb/app/.env.prod` inside the SSM script without printing the secret):
Send `POST https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` with `User-Agent: Python-urllib/3.12` (and a second probe with `User-Agent: Dalvik/2.1.0`), header `X-Settlement-Secret`, and JSON body `{"settlement_ref_id":"probe-live-verify","amount_paid":99999997,"sender_domain":"macrodroid.probe"}`.
Expected: `HTTP 200` containing `RKB_SETTLEMENT_SILENT_DROP` (no `HTTP 403` / Cloudflare `1010`).

- [ ] **Step 5: Verify `rkb-bot-prod` health and `ADMIN_CHAT_ID` isolation**

Confirm `https://bot.rkb-chatbot-hobby.my.id/health` returns `HTTP 200` and `ADMIN_CHAT_ID` in `.env.prod` remains `6108970482` (without printing secrets).
