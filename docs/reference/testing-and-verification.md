# Testing & Verification Matrix (`L0`–`L4`)

`rkb-chatbot` enforces a five-layer verification matrix (`L0`–`L4`). Run granular `mise run` tasks or `.agents/scripts/tdd/cli.ts verify` rather than aggregate `mise run lint` or `mise run test`.

---

## 1. Five-Layer Matrix

| Layer | Scope | Command | Pass Criteria |
| :--- | :--- | :--- | :--- |
| **L0** | Static code lint (`biome`, `ruff`, `shellcheck`, `shfmt`), SDD integrity, V8 API scan | `mise run lint:code` <br> `mise run validate:sdd` <br> `mise x bun -- bun .agents/scripts/edge/cli.ts check` | Zero lint errors, zero quarantined `RSH-*`/`GRILL-*` files, zero banned V8 APIs |
| **L1** | Unit tests (`hermes/` Python, `.agents/scripts/` Bun, `bot/`, `scripts/qa-live/`) | `mise run test:python` <br> `mise run test:agents` <br> `(cd bot && bun test && bunx tsc --noEmit -p tsconfig.json)` <br> `(cd scripts/qa-live && bun test && bunx tsc --noEmit -p tsconfig.json)` | All 12 `hermes/tests/test_*.py` + 4 `hermes/tests/evals/test_*.py` suites, `tests/evals/promptfoo/promptfoo.test.ts`, all 6 `.agents/scripts/` suites, `bot/`, and `scripts/qa-live/` suites pass (`>= 85%` coverage, `0` TS errors) |
| **L2** | Contract tests (n8n workflows, Pydantic/UX schemas, QRIS EMVCo tags) | `mise run test:contracts` <br> `mise run lint:workflows` <br> `mise run validate:workflows:deep` | All workflows `<= 25` nodes, `active: false`, valid schema |
| **L3** | Ephemeral local service integration (Redis `16379`, Miniflare Workers) | `mise run test:redis:lua` <br> `mise run test:edge:local` | All 5 Lua scripts pass CAS/rollback tests; `qris`, `pdf`, `email-ingest` pass Miniflare tests |
| **L4** | End-to-end verification (`tests/e2e/`) | `mise run test:e2e` | `rkb-local-flow.test.ts` passes against ephemeral Redis `16379` & Miniflare |

---

## 2. Unified Verification Runner

```bash
# Run a specific layer
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer L3 --json

# Run full L0–L4 matrix
mise x bun -- bun .agents/scripts/tdd/cli.ts verify --layer all --json
```

---

## 3. Pre-Production E2E, Live QA Harness & `k6` Benchmarks

- **Pre-Prod E2E (`tests/e2e/rkb-preprod-e2e.test.ts`):** Gated by `PREPROD_E2E=1`, verifies all 6 flow groups against `rkb-redis-preprod`, `rkb-n8n-preprod`, `hermes:8642`, and staging Cloudflare Workers (`90000 ms` timeout on Group 1, `30000 ms` on Groups 2–6):
  ```bash
  PREPROD_E2E=1 bun test tests/e2e/rkb-preprod-e2e.test.ts
  ```
- **Automated Live QA Bot (`scripts/qa-live/run-qa.ts`):** Gated by `QA_LIVE_RUN=1` (exits `0` with `QA_LIVE_GATE_DISABLED` when unset). Drives `@rkbjemberchatbot` via GramJS MTProto across `UF1`–`UF6` (`13` steps), triggers `WF-04`, verifies `%PDF-` delivery in Telegram and Gmail, and outputs redacted reports matching `docs/qa/field-review-e2e-live.md`:
  ```bash
  QA_LIVE_RUN=1 bun run scripts/qa-live/run-qa.ts
  ```
- **Hermes EDD & Red-Team Gate (`EVAL_LIVE=1`):** Local-only DeepEval calibration (`calibration_boundary.jsonl`), RAG/trajectory evals (`GEval`, `ConversationalGEval`, `ToolCorrectnessMetric`), and Promptfoo HTTP/red-team suite owned by [`eval-hermes`](../specs/eval-hermes/spec.md) (`TECH-015`–`TECH-016`) and documented in [`../runbooks/hermes-edd-eval-gate.md`](../runbooks/hermes-edd-eval-gate.md).
- **`k6` SLA Benchmark (`scripts/k6/preprod-sla.js`):**
  ```bash
  mise run bench:preprod
  ```
  Asserts `pola_a_ack` `p(99) < 50 ms` and `pdf_generate` `p(95) < 200 ms`.

---

## 4. Production Config Contracts, Smoke Gate, & Security Audits

- **Compose & Env Contract (`tests/prod/compose-env.test.ts`):** Verifies `docker-compose.prod.yml` `rkb_internal` isolation, zero host ports, `6` healthchecks, `HERMES_TIMEOUT_MS=90000` across all Compose files, `.env.prod.example` defaults, and `.gitignore` secret exclusions.
- **Wrangler Config Contract (`workers/tests/prod-wrangler-config.test.ts`):** Verifies `workers_dev: false` at top level, `qris.rkb-chatbot-hobby.my.id` / `pdf.rkb-chatbot-hobby.my.id` custom domains, `env.preprod` `workers_dev: true`, and zero secrets in `wrangler.jsonc`.
- **Production Smoke Gate (`scripts/prod-smoke.sh`):** Non-destructive GET-only HTTP checks (`bot`, `hermes`, `qris`, `pdf`) and Redis `maxmemory-policy noeviction` / `appendonly yes` verification.

```bash
bun test tests/prod/compose-env.test.ts
(cd workers && bun test tests/prod-wrangler-config.test.ts)
./scripts/prod-smoke.sh
mise run lint:containers   # compose-lint + hadolint hermes/Dockerfile
mise run lint:security     # checkov + trivy config scans
```
