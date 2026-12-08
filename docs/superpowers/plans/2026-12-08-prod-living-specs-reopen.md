# Production Living Specs Re-Open Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close all 6 re-opened production living-spec `TKT-001` tickets (`bot-telegram`, `hermes-nousresearch`, `catalog-discovery`, `pdf-compilation`, `settlement-matching`, `automated-qa-bot`) via two-phase TDD + live EC2/Cloudflare verification, then graduate only those 6 features to `docs/specs/<slug>/spec.md`.

**Architecture:** Phase A executes offline TDD (`RED -> GREEN -> REFACTOR`) across 6 completely disjoint `scope_paths` under `lead-orchestrator` + `implementer` `ExecutionLease`s, followed by `L0`/`L1`/`L2` verification and `adversarial-reviewer` sign-off. Phase B syncs `WF-03` to `rkb-n8n-prod` on EC2 (`15.134.61.50`), runs live production smoke checks (`HERMES_LIVE_DOCKER=1 HERMES_LIVE_ENV=prod`, `rkb-pdf-worker`/`rkb-email-ingest-worker`, `QA_LIVE_RUN=1`), resolves all 6 `TKT-001` tickets, and graduates the 6 features while keeping `.scratch/prod-runtime/` in staging and `docs/guide/` untouched.

**Tech Stack:** Bun (`bun test`, `tsc --noEmit`), Python (`uv run --project hermes pytest`), n8n JSON workflows (`workflows/`), Cloudflare Workers (`wrangler`), Docker Compose (`docker-compose.prod.yml`), GramJS/Gmail QA harness (`scripts/qa-live/`).

**Spec:**
- `.scratch/bot-telegram/{spec.draft.md,dossiers/TECH-051-prod-admin-command-scope-resilience.md,tickets/TKT-001.md}`
- `.scratch/hermes-nousresearch/{spec.draft.md,dossiers/TECH-052-prod-runtime-parity-and-smoke-gate.md,tickets/TKT-001.md}`
- `.scratch/catalog-discovery/{spec.draft.md,dossiers/TECH-053-catalog-prod-redis-credential.md,tickets/TKT-001.md}`
- `.scratch/pdf-compilation/{spec.draft.md,dossiers/TECH-054-pdf-prod-worker-custom-domain.md,tickets/TKT-001.md}`
- `.scratch/settlement-matching/{spec.draft.md,dossiers/TECH-055-settlement-prod-cutover.md,tickets/TKT-001.md}`
- `.scratch/automated-qa-bot/{spec.draft.md,dossiers/TECH-056-qa-live-prod-cutover.md,tickets/TKT-001.md}`

## Global Constraints

- Never run aggregate `mise run test` or `mise run lint`; use granular `mise run <task>`, scoped `bun test`, `pytest`, and `.agents/scripts/tdd/cli.ts verify --layer <L0|L1|L2>`.
- Never edit `tests/e2e/**` inside `implementer` or `patch-subagent` leases (`evaluateTestsE2eLock`).
- Never commit secrets (`INVOICE_API_SECRET`, `SETTLEMENT_SECRET`, `BOT_TOKEN`, `EXA_API_KEY`, `HERMES_API_SERVER_KEY`) into git, `wrangler.jsonc`, or `.macro` files.
- Retain `RKB-ARG-TESTER` in `WF-03` `ALLOWED_SKUS` and `qa-live` flows (Q2/Q5).
- Keep `.scratch/prod-runtime/` in staging (DO NOT graduate `prod-runtime` per Q4/Q8).
- Leave `docs/guide/` untouched (deferred per Q1).
- `bot/src/bot.ts` already contains the uncommitted `registerBotCommands` `try/catch` fix locally (`bot/src/bot.ts:680-691`); Phase A adds the regression tests in `bot/tests/routing.test.ts` and commits both cleanly.

## Review Focus

- `bot/src/bot.ts` must fail fast on `PUBLIC_COMMANDS` (`401 Unauthorized`) and never wrap `setMyCommands(PUBLIC_COMMANDS)` in `try/catch`; only per-`chatId` `adminChatIds` calls are isolated, with sanitized `error instanceof Error ? error.message : String(error)` logging.
- `hermes/tests/test_wire_integration.py` must keep `HERMES_LIVE_DOCKER` skipped by default in offline CI, preserve existing `preprod` (`gemini-combo`, `rkb-hermes-preprod`) assertions, and fail closed if `.env.prod` API key `< 16` chars.
- `workflows/wf03-refresh-catalog.json` must preserve `active: false`, `23 <= 25` nodes, `executionTimeout: 30`, `EX 300`, `RKB-ARG-TESTER`, and `continueErrorOutput` while changing only `wf03-set-cache.credentials.redis` to `{ "id": "rkb-redis-prod", "name": "RKB Redis Prod" }`.
- `workers/src/pdf/wrangler.jsonc` and `workers/tests/prod-wrangler-config.test.ts` must enforce top-level `workers_dev: false`, `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`), preserved `env.preprod` (`workers_dev: true`), and zero plaintext secrets.
- `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro` must replace both `Percobaan 1` and `Retry 1` `urlToOpen` values with `https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching` while keeping `m_stringValue: "GANTI_DENGAN_SETTLEMENT_SECRET"`.
- `scripts/qa-live/src/env.ts` must keep `TELEGRAM_BOT_USERNAME` overridable and `collectSecretValues()` redaction order intact while defaulting `DEFAULT_BOT_USERNAME` to `"rkbjemberchatbot"`.

---

## Wave & Scope Collision Matrix (Phase A)

All 6 `TKT-001` tickets have `blocked_by: []` and **100% disjoint `scope_paths`** (0 file overlaps):

| Wave | Feature Slug | Ticket | `scope_paths` | `one_way_doors` |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `bot-telegram` | `.scratch/bot-telegram/tickets/TKT-001.md` | `bot/src/bot.ts`, `bot/tests/routing.test.ts` | `[]` |
| 1 | `hermes-nousresearch` | `.scratch/hermes-nousresearch/tickets/TKT-001.md` | `hermes/tests/test_lockdown_config.py`, `hermes/tests/test_wire_integration.py` | `["hermes/**"]` |
| 1 | `catalog-discovery` | `.scratch/catalog-discovery/tickets/TKT-001.md` | `workflows/wf03-refresh-catalog.json`, `workflows/tests/catalog.test.ts` | `["workflows/**"]` |
| 1 | `pdf-compilation` | `.scratch/pdf-compilation/tickets/TKT-001.md` | `workers/src/pdf/wrangler.jsonc`, `workers/tests/prod-wrangler-config.test.ts` | `["workers/**"]` |
| 1 | `settlement-matching` | `.scratch/settlement-matching/tickets/TKT-001.md` | `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro`, `workers/tests/email-ingest.test.ts` | `["workers/**"]` |
| 1 | `automated-qa-bot` | `.scratch/automated-qa-bot/tickets/TKT-001.md` | `scripts/qa-live/src/env.ts`, `scripts/qa-live/.env.qa.example`, `.env.qa.example`, `scripts/qa-live/tests/env.test.ts`, `scripts/qa-live/tests/adapters.test.ts`, `scripts/qa-live/tests/runner.test.ts` | `["scripts/**"]` |

> **Lease Disambiguation Note for `lead-orchestrator`:** All 6 tickets share ID `TKT-001` across separate `.scratch/<slug>/tickets/TKT-001.md` files. If `sdd/cli.ts lease grant` keys `ticket_id` globally by `TKT-001`, grant/execute/revoke one lease per ticket or verify `--feature <slug>` support before parallel lease grants so `lease set-phase` and `lease revoke` never collide on `ticket_id: "TKT-001"`.

---

## Phase A: Repo TDD (`lead-orchestrator` + `implementer`)

### Task 1 (`bot-telegram` / `TKT-001`): Admin Command Scope Resilience & Routing Regression Tests

**Files:**
- Modify (already modified locally): `bot/src/bot.ts:671-692`
- Modify (Test): `bot/tests/routing.test.ts:114-156`

**Interfaces:**
- Consumes: `registerBotCommands(bot: Bot, adminChatIds: readonly number[]): Promise<void>` in `bot/src/bot.ts`
- Produces: L1 regression tests covering `400 Bad Request: chat not found` isolation + `console.warn` and `401 Unauthorized` fail-fast on `PUBLIC_COMMANDS`.

- [ ] **Step 1: Grant lease & enter `RED` phase**
  - `lead-orchestrator` grants lease for `bot-telegram/TKT-001` (`scope_paths`: `bot/src/bot.ts`, `bot/tests/routing.test.ts`) and sets `--phase RED`.
- [ ] **Step 2: Write failing regression tests in `bot/tests/routing.test.ts`**
  - Add two tests inside `describe("Bot registration & routing", ...)`:
    1. When `adminChatIds` is `[999001, 999002]` and `tgFetch` returns `400 Bad Request: chat not found` for `chat_id: 999001` while returning `200 OK` for `PUBLIC_COMMANDS` and `999002`, `registerBotCommands` resolves without throwing, calls `console.warn("registerBotCommands skipped admin chat scope", { chatId: 999001, error: ... })`, and still registers `adminCommands` (including `"settle"`) for `999002`.
    2. When `tgFetch` returns `401 Unauthorized` for `PUBLIC_COMMANDS`, `registerBotCommands(bot, [999001])` rejects fast and does not attempt admin scope registration.
- [ ] **Step 3: Run scoped test to record `RED` telemetry (or verify behavior against `bot/src/bot.ts`)**
  - Run: `(cd bot && bun test tests/routing.test.ts)`
  - Note: `bot/src/bot.ts:680-691` already has the local `try/catch` fix; verify whether a temporarily missing assertion or new edge assertion captures `RED` telemetry cleanly without weakening existing assertions.
- [ ] **Step 4: Transition to `GREEN` & `REFACTOR` phases**
  - Set `--phase GREEN` (verify `bot/src/bot.ts:671-692` satisfies both scenarios and never wraps `await bot.api.setMyCommands(PUBLIC_COMMANDS)` in `try/catch`, nor logs `BOT_TOKEN`).
  - Set `--phase REFACTOR` and run full verification:
    - `(cd bot && bun test tests/routing.test.ts && bunx tsc --noEmit -p tsconfig.json)`
    - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
    - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
    - `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature bot-telegram --json`
- [ ] **Step 5: Commit `bot/src/bot.ts` and `bot/tests/routing.test.ts`**
  - Commit both files cleanly and revoke lease.

---

### Task 2 (`hermes-nousresearch` / `TKT-001`): Production Compose/Env Parity & Live Prod Smoke Gate

**Files:**
- Modify: `hermes/tests/test_lockdown_config.py:331-380`
- Modify: `hermes/tests/test_wire_integration.py:428-716`

**Interfaces:**
- Consumes: `docker-compose.prod.yml`, `.env.prod.example`, `_load_yaml_subset`, `_parse_env_file`, `_measure_live_docker_rss_mib`
- Produces: Offline prod Compose/env parity tests + parameterized `HERMES_LIVE_DOCKER=1` / `HERMES_LIVE_ENV=prod` smoke gate (`rkb-hermes-prod`, `rkb-redis-prod`, `rkb-bot-prod`, `.env.prod`, `coding-china-auto`).

- [ ] **Step 1: Grant lease (`--one-way-door hermes/**`) & enter `RED` phase**
  - `lead-orchestrator` grants lease for `hermes-nousresearch/TKT-001` with `approved_one_way_doors: ["hermes/**"]` and sets `--phase RED`.
- [ ] **Step 2: Write failing prod parity & smoke gate tests (`RED`)**
  - In `hermes/tests/test_lockdown_config.py`: add assertions for `docker-compose.prod.yml` (`rkb-hermes-prod`, `rkb-bot-prod`, `rkb_internal`, `rkb_prod_egress`, `1024M`, zero `ports:`, `HERMES_API_TIMEOUT=15`, `rkb_prod_hermes_data:/opt/data/memory`) and `.env.prod.example` (`ROUTER_BASE_URL=https://router.classai.id/v1`, `ROUTER_MODEL=coding-china-auto`, `EXA_API_KEY`, `HERMES_API_SERVER_KEY >= 16` chars).
  - In `hermes/tests/test_wire_integration.py`: assert `HERMES_API_TIMEOUT=15` in `docker-compose.prod.yml` and add `test_live_prod_container_smoke_gate` (skipped unless `HERMES_LIVE_DOCKER == "1"` and `HERMES_LIVE_ENV == "prod"`).
  - Run: `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_wire_integration.py` (expect `RED` failure before helper/fixture completion).
- [ ] **Step 3: Implement minimal parity & parameterized smoke helpers (`GREEN`)**
  - Set `--phase GREEN`. Add `_load_prod_smoke_credentials()` (fail closed if key `< 16` chars, default model `coding-china-auto`) and parameterize live container probe helper for `preprod` (`rkb-hermes-preprod`, `gemini-combo`) vs `prod` (`rkb-hermes-prod`, `coding-china-auto`) without altering preprod behavior.
- [ ] **Step 4: Transition to `REFACTOR` & verify**
  - Set `--phase REFACTOR`; deduplicate shared preprod/prod probe logic.
  - Run:
    - `PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_lockdown_config.py hermes/tests/test_wire_integration.py`
    - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
    - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
    - `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature hermes-nousresearch --json`
- [ ] **Step 5: Commit & revoke lease**

---

### Task 3 (`catalog-discovery` / `TKT-001`): Migrate `WF-03` `wf03-set-cache` Redis Credential to `rkb-redis-prod`

**Files:**
- Modify: `workflows/wf03-refresh-catalog.json:250-255`
- Modify (Test): `workflows/tests/catalog.test.ts:664-679`

**Interfaces:**
- Consumes: `loadWf03()`, `getNodeById(wf, "wf03-set-cache")` in `workflows/tests/catalog.test.ts`
- Produces: `wf03-set-cache.credentials.redis = { "id": "rkb-redis-prod", "name": "RKB Redis Prod" }`

- [ ] **Step 1: Grant lease (`--one-way-door workflows/**`) & enter `RED` phase**
  - `lead-orchestrator` grants lease for `catalog-discovery/TKT-001` with `approved_one_way_doors: ["workflows/**"]` and sets `--phase RED`.
- [ ] **Step 2: Update `workflows/tests/catalog.test.ts:664-679` (`RED`)**
  - Update test description and `expect(redisNode.credentials?.redis).toEqual({ id: "rkb-redis-prod", name: "RKB Redis Prod" })`.
  - Run: `bun test workflows/tests/catalog.test.ts`
  - Expected: `FAIL` (currently `rkb-redis-preprod` / `RKB Redis Preprod`).
- [ ] **Step 3: Update `workflows/wf03-refresh-catalog.json:250-255` (`GREEN`)**
  - Set `--phase GREEN`. Change `wf03-set-cache.credentials.redis` to `{ "id": "rkb-redis-prod", "name": "RKB Redis Prod" }`. Preserve `active: false`, `executionTimeout: 30`, `retryOnFail: true`, `maxTries: 2`, `onError: "continueErrorOutput"`, `ttl: 300`, `23 <= 25` nodes, and `RKB-ARG-TESTER`.
  - Run: `bun test workflows/tests/catalog.test.ts` -> `PASS`.
- [ ] **Step 4: Transition to `REFACTOR` & verify**
  - Set `--phase REFACTOR`.
  - Run:
    - `bun test workflows/tests/catalog.test.ts`
    - `mise run lint:workflows`
    - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
    - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
    - `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature catalog-discovery --json`
- [ ] **Step 5: Commit & revoke lease**

---

### Task 4 (`pdf-compilation` / `TKT-001`): Verify `rkb-pdf-worker` Production Config & Custom Domain Parity

**Files:**
- Verify / Modify if needed: `workers/src/pdf/wrangler.jsonc:1-21`
- Modify (Test): `workers/tests/prod-wrangler-config.test.ts:34-71`

**Interfaces:**
- Consumes: `loadConfig("pdf")`, `readRawConfig("pdf")` in `workers/tests/prod-wrangler-config.test.ts`
- Produces: Explicit L1 assertions for top-level `name: "rkb-pdf-worker"` and `env.preprod.name: "rkb-pdf-worker-preprod"` alongside `workers_dev: false`, `pdf.rkb-chatbot-hobby.my.id` (`custom_domain: true`), and zero secrets.

- [ ] **Step 1: Grant lease (`--one-way-door workers/**`) & enter `RED` phase**
  - `lead-orchestrator` grants lease for `pdf-compilation/TKT-001` with `approved_one_way_doors: ["workers/**"]` and sets `--phase RED`.
- [ ] **Step 2: Add explicit `name` & `env.preprod.name` assertions in `workers/tests/prod-wrangler-config.test.ts` (`RED`)**
  - Assert `pdf.name === "rkb-pdf-worker"` and `pdf.env?.preprod?.name === "rkb-pdf-worker-preprod"` (verify `RED` failure if `WranglerConfig` interface/test lacks `name` typing or assertion).
  - Run: `(cd workers && bun test tests/prod-wrangler-config.test.ts)`
- [ ] **Step 3: Satisfy TypeScript/test contracts (`GREEN`)**
  - Set `--phase GREEN`. Ensure `WranglerConfig` in `workers/tests/prod-wrangler-config.test.ts` types `name?: string` and `workers/src/pdf/wrangler.jsonc` matches `TECH-054` (`name: "rkb-pdf-worker"`, `workers_dev: false`, `pdf.rkb-chatbot-hobby.my.id`, `env.preprod.name: "rkb-pdf-worker-preprod"`, `env.preprod.workers_dev: true`, zero secrets).
- [ ] **Step 4: Transition to `REFACTOR` & verify**
  - Set `--phase REFACTOR`.
  - Run:
    - `(cd workers && bun test tests/prod-wrangler-config.test.ts && bunx wrangler deploy --dry-run --config src/pdf/wrangler.jsonc)`
    - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
    - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
    - `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature pdf-compilation --json`
- [ ] **Step 5: Commit & revoke lease**

---

### Task 5 (`settlement-matching` / `TKT-001`): Migrate MacroDroid Settlement Artifact & Add Worker Parity Test

**Files:**
- Modify: `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro` (lines ~15-29, 364, 481)
- Modify (Test): `workers/tests/email-ingest.test.ts:1200-1224`

**Interfaces:**
- Consumes: `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro`, `workers/src/email-ingest/wrangler.jsonc`
- Produces: L1 parity assertions blocking `staging.rkb-chatbot-hobby.my.id` or literal secrets in `.macro` and asserting `rkb-email-ingest-worker` (`workers_dev: false`) in `wrangler.jsonc`.

- [ ] **Step 1: Grant lease (`--one-way-door workers/**`) & enter `RED` phase**
  - `lead-orchestrator` grants lease for `settlement-matching/TKT-001` with `approved_one_way_doors: ["workers/**"]` and sets `--phase RED`.
- [ ] **Step 2: Add failing L1 parity assertions in `workers/tests/email-ingest.test.ts` (`RED`)**
  - Assert `rkb-email-ingest-worker` top-level `name === "rkb-email-ingest-worker"` and `workers_dev === false` in `wrangler.jsonc`.
  - Parse `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro` and assert both `Percobaan 1` and `Retry 1` `urlToOpen` equal `"https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching"`, zero `"staging.rkb-chatbot-hobby.my.id"` occurrences, and `settlement_secret` `m_stringValue === "GANTI_DENGAN_SETTLEMENT_SECRET"` with `.env.prod` description.
  - Run: `(cd workers && bun test tests/email-ingest.test.ts)` -> `FAIL` (`.macro` still has `staging.rkb-chatbot-hobby.my.id` at lines 364 and 481).
- [ ] **Step 3: Update `docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro` (`GREEN`)**
  - Set `--phase GREEN`. Update both `urlToOpen` fields (`Percobaan 1` line 364, `Retry 1` line 481) to `"https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching"` and update `settlement_secret.description` to reference `.env.prod` while keeping `m_stringValue: "GANTI_DENGAN_SETTLEMENT_SECRET"`.
  - Run: `(cd workers && bun test tests/email-ingest.test.ts)` -> `PASS`.
- [ ] **Step 4: Transition to `REFACTOR` & verify**
  - Set `--phase REFACTOR`.
  - Run:
    - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
    - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
    - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
    - `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature settlement-matching --json`
- [ ] **Step 5: Commit & revoke lease**

---

### Task 6 (`automated-qa-bot` / `TKT-001`): Cut Over `qa-live` Defaults & Offline Fixtures to `@rkbjemberchatbot`

**Files:**
- Modify: `scripts/qa-live/src/env.ts:31`
- Modify: `.env.qa.example:10,21-23`
- Modify (Test): `scripts/qa-live/tests/env.test.ts:18-31`
- Modify (Test): `scripts/qa-live/tests/adapters.test.ts:10,228,241,267,299,365`
- Modify (Test): `scripts/qa-live/tests/runner.test.ts:12`

**Interfaces:**
- Consumes: `loadQaEnv(env)` in `scripts/qa-live/src/env.ts`
- Produces: `DEFAULT_BOT_USERNAME = "rkbjemberchatbot"`, `.env.qa.example` (`TELEGRAM_BOT_USERNAME=rkbjemberchatbot`, `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`), and passing offline `scripts/qa-live/tests/` suite.

- [ ] **Step 1: Grant lease (`--one-way-door scripts/**`) & enter `RED` phase**
  - `lead-orchestrator` grants lease for `automated-qa-bot/TKT-001` with `approved_one_way_doors: ["scripts/**"]` and sets `--phase RED`.
- [ ] **Step 2: Update test fixtures in `env.test.ts`, `adapters.test.ts`, `runner.test.ts` (`RED`)**
  - Update default assertions from `"stagingrkbchatbot"` to `"rkbjemberchatbot"` (keeping explicit override test for `"stagingrkbchatbot"` if present, or adding one per Scenario Outline).
  - Run: `(cd scripts/qa-live && bun test)` -> `FAIL` (`DEFAULT_BOT_USERNAME` is still `"stagingrkbchatbot"`).
- [ ] **Step 3: Update `scripts/qa-live/src/env.ts:31` and `.env.qa.example:10,21-23` (`GREEN`)**
  - Set `--phase GREEN`. Change `DEFAULT_BOT_USERNAME = "rkbjemberchatbot"` in `scripts/qa-live/src/env.ts` and update `.env.qa.example` (`TELEGRAM_BOT_USERNAME=rkbjemberchatbot`, `N8N_BASE_URL=https://n8n.rkb-chatbot-hobby.my.id`, comment `.env.prod`). Keep `collectSecretValues()` order and `TELEGRAM_BOT_USERNAME` override intact.
  - Run: `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)` -> `PASS`.
- [ ] **Step 4: Transition to `REFACTOR` & verify**
  - Set `--phase REFACTOR`.
  - Run:
    - `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)`
    - `mise x bun -- bun .agents/scripts/tdd/cli.ts audit --json`
    - `mise x bun -- bun .agents/scripts/edge/cli.ts check --json`
    - `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --feature automated-qa-bot --json`
- [ ] **Step 5: Commit & revoke lease**

---

### Task 7 (Phase A Gate): Cross-Layer Verification & `adversarial-reviewer` Sign-Off

- [ ] **Step 1: Run cross-layer TDD verification**
  - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L0 --json`
  - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L1 --json`
  - `mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L2 --json`
  - `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json`
- [ ] **Step 2: Dispatch `adversarial-reviewer`**
  - Verify all 6 diffs against `TECH-051..TECH-056`, zero `tests/e2e/**` edits, zero secret leaks, and all `TKT-001` acceptance criteria.

---

## Phase B: Live Sync, Smoke & Graduation (Custom MCP Subagent / Main Session)

### Task 8: Sync `WF-03` to `rkb-n8n-prod` on EC2 (`15.134.61.50`)

- [ ] **Step 1: Import/update `workflows/wf03-refresh-catalog.json` on `rkb-n8n-prod`**
  - Verify Redis credential `rkb-redis-prod` (`"RKB Redis Prod"`) exists and is bound on node `wf03-set-cache`.
- [ ] **Step 2: Trigger `WF-03` (`POST https://n8n.rkb-chatbot-hobby.my.id/webhook/refresh_catalog` with `rkb-refresh-auth`)**
  - Verify `200 OK`, `cache:katalog_kopi` populated in `rkb-redis-prod` (`EX 300`), and `RKB-ARG-TESTER` present.

### Task 9: Live Production Smoke Verification

- [ ] **Step 1: Hermes live prod smoke gate on EC2 (`15.134.61.50`)**
  - Run: `HERMES_LIVE_DOCKER=1 HERMES_LIVE_ENV=prod PYTHONDONTWRITEBYTECODE=1 uv run --no-sync --project hermes pytest -W error -p no:cacheprovider hermes/tests/test_wire_integration.py -k test_live_prod_container_smoke_gate`
  - Confirm `rkb-hermes-prod`, `rkb-redis-prod`, `rkb-bot-prod` healthy, UID `10000`, and Argopuro terroir guardrail pass.
- [ ] **Step 2: Cloudflare Workers live smoke (if needed)**
  - `rkb-pdf-worker`: verify `POST https://pdf.rkb-chatbot-hobby.my.id/invoice/generate` returns `401` unauthenticated (`application/problem+json`) and `200` (`application/pdf`, `%PDF-`) with `Bearer $INVOICE_API_SECRET` (`shipping_address` + `grind_size`).
  - `rkb-email-ingest-worker`: confirm deployed worker (`workers_dev: false`) and Email Routing `settlement@rkb-chatbot-hobby.my.id` health.
- [ ] **Step 3: `qa-live` readiness check against `@rkbjemberchatbot`**
  - Verify `.env.qa.local` targets `@rkbjemberchatbot` and `https://n8n.rkb-chatbot-hobby.my.id` and run `QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts` (or readiness preflight) per operator credentials.

### Task 10: Resolve Tickets & Graduate ONLY the 6 Re-Opened Features

- [ ] **Step 1: Mark all 6 `TKT-001` tickets `status: resolved`**
  - Update frontmatter `status: resolved` in:
    - `.scratch/bot-telegram/tickets/TKT-001.md`
    - `.scratch/hermes-nousresearch/tickets/TKT-001.md`
    - `.scratch/catalog-discovery/tickets/TKT-001.md`
    - `.scratch/pdf-compilation/tickets/TKT-001.md`
    - `.scratch/settlement-matching/tickets/TKT-001.md`
    - `.scratch/automated-qa-bot/tickets/TKT-001.md`
- [ ] **Step 2: Graduate ONLY the 6 re-opened features**
  - Run `sdd graduate` for each of the 6 slugs:
    ```bash
    for slug in bot-telegram hermes-nousresearch catalog-discovery pdf-compilation settlement-matching automated-qa-bot; do
      mise x bun -- bun .agents/scripts/sdd/cli.ts graduate --feature "$slug" --json
    done
    ```
  - **CRITICAL GUARDRAIL:** Do NOT graduate `.scratch/prod-runtime/` (keep in staging per Q4/Q8) and do NOT modify `docs/guide/` (deferred per Q1).
- [ ] **Step 3: Final SDD validation**
  - Run `mise x bun -- bun .agents/scripts/sdd/cli.ts validate --json` -> `valid: true`, 0 errors.
