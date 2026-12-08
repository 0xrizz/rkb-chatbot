# Production Runtime (`prod-runtime`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or native in-session execution with `.agents/scripts/exec/cli.ts` (`brief`, `telemetry`, `review-package`) to implement Phase A task-by-task. Phase B (Wave Cutover Live) executes after Phase A is green using `aws_aws-api`, `cloudflare_cloudflare`, global AWS skills, and EC2 SSH. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the complete `rkb-chatbot` production runtime: isolated 5-service Compose topology, fail-closed lifecycle/backup/smoke scripts, production Cloudflare Workers custom-domain configs, and live AWS EC2 + Cloudflare edge cutover.

**Architecture:** Phase A authors and TDD-verifies all repository artifacts across `TKT-001`–`TKT-005` under `ExecutionLease` (`[One-Way Door]` approval required for `docker-compose*.yml`, `workers/**`, and `scripts/**`). Phase B applies live AWS EBS/EC2 hardening (`15.134.61.50`), Cloudflare Tunnel `rkb-production` ingress split + Worker deployment, and n8n workflow activation + smoke-gate sign-off.

**Tech Stack:** Docker Compose v2, Bash (`set -euo pipefail`, `shellcheck`, `shfmt`), Bun (`bun test`), Cloudflare Wrangler (`wrangler.jsonc`), Redis 7.2, n8n (`n8nio/n8n:1.85.4`), AWS EC2 (`ap-southeast-2`), Cloudflare Zero Trust Tunnel & Email Routing.

**Spec:** `.scratch/prod-runtime/spec.draft.md`, `.scratch/prod-runtime/dossiers/TECH-048-prod-container-topology-and-env.md`, `.scratch/prod-runtime/dossiers/TECH-049-prod-cloudflare-tunnel-and-workers.md`, `.scratch/prod-runtime/dossiers/TECH-050-ec2-hardening-backup-and-smoke-gate.md`

---

## Global Constraints

- `docker-compose.prod.yml` MUST attach `redis` exclusively to `rkb_internal` (`172.28.10.0/24`, `internal: true`), publish zero host ports across all 5 services (`redis`, `hermes`, `n8n`, `bot`, `cloudflared`), pin `n8nio/n8n:1.85.4` (never `:latest`), and define `healthcheck` on all 5 services.
- `bot` MUST run with `NODE_ENV=production` and `BOT_MODE=webhook`; `hermes` MUST target `ROUTER_BASE_URL=https://router.classai.id/v1` and `ROUTER_MODEL=coding-china-auto` with zero `host.docker.internal` or `tg-mock` references.
- `.env.prod`, `secrets/`, and `google-sa*.json` MUST remain excluded by `.gitignore`; `wrangler.jsonc` MUST contain zero secret literals (`SETTLEMENT_SECRET`, `INVOICE_API_SECRET`, `STATIC_QRIS_PAYLOAD`).
- `scripts/prod*.sh` MUST pass `shellcheck`, never echo secrets (`ROUTER_API_KEY`, `TELEGRAM_BOT_TOKEN`, `CLOUDFLARE_TUNNEL_TOKEN`, etc.), and never mutate production order state in `prod-smoke.sh`.
- `tests/e2e/**` is evaluator-only (`planner`/`architect`) and MUST NOT be edited by `implementer` or `patch-subagent` leases.
- `docker-compose.preprod.yml`, `scripts/preprod.sh`, `hermes/**`, `workflows/wf*.json`, and `env.preprod` blocks in `workers/src/*/wrangler.jsonc` MUST remain intact.

## Review Focus

1. **CRLF or `=`-containing secrets in `.env.prod` (`Task 3`):** `load_env_file` in `scripts/prod.sh` must strip `\r` and preserve `=` inside quoted or unquoted values (e.g., base64 keys) without truncating. Pinned in `tests/prod/prod-preflight.test.ts`.
2. **Staging URL or SA leakage in `.env.prod` (`Task 3`):** `scripts/prod.sh preflight` must fail with `PROD_STAGING_LEAK_DETECTED` when `GOOGLE_SERVICE_ACCOUNT_FILE` is not `/opt/rkb/secrets/google-sa-prod.json` or when `TELEGRAM_WEBHOOK_URL` / `N8N_WEBHOOK_URL` references `staging.`. Pinned in `tests/prod/prod-preflight.test.ts`.
3. **Backup pruning on failed `tar` (`Task 4`):** `scripts/prod-backup.sh` must NOT prune existing `>7d` archives when archive creation fails, and must redact `TELEGRAM_BOT_TOKEN` from error/alert output. Pinned in `tests/prod/prod-backup.test.ts`.
4. **Worker `404`/`5xx` or accidental `POST` in smoke gate (`Task 5`):** `scripts/prod-smoke.sh` must accept only `200`, `401`, or `403` for fail-closed Worker probes (failing with `OPS_SMOKE_FAILED` on `404`/`5xx`) and issue only `GET` requests. Pinned in `tests/prod/prod-smoke.test.ts`.
5. **Preserving `env.preprod` while disabling `workers.dev` in prod (`Task 2`):** `workers/src/{qris,pdf,email-ingest}/wrangler.jsonc` must set top-level `"workers_dev": false` while keeping `env.preprod.workers_dev === true` and `ALLOWED_SENDER_DOMAINS` intact. Pinned in `workers/tests/prod-wrangler-config.test.ts`.

---

## Phase A — Repo Artifacts & TDD Verification (`TKT-001`–`TKT-005`)

> **Parallelization & Lease Rules:** Tasks 1 (`TKT-001`) and 2 (`TKT-003`) have `blocked_by: []` and disjoint `scope_paths`, so `lead-orchestrator` may run them in Wave 1. Tasks 3 (`TKT-002`) and 4 (`TKT-004`) are blocked by Task 1 and have disjoint `scope_paths` (Wave 2). Task 5 (`TKT-005`) is blocked by Tasks 2, 3, and 4 (Wave 3). Every task requires `[One-Way Door]` approval on its `ExecutionLease`.

---

### Task 1 (`TKT-001`): Production Compose Topology & `.env.prod.example` Contract

**Files:**
- Create: `docker-compose.prod.yml`
- Create: `.env.prod.example`
- Modify: `.gitignore:20-30` (verify/ensure `.env.prod`, `secrets/`, `google-sa*.json` are excluded)
- Test: `tests/prod/compose-env.test.ts`

**Interfaces:**
- Consumes: `docker-compose.preprod.yml` topology conventions, `TECH-048` JSON Schema (`ProdRuntimeEnvContract`).
- Produces: `docker-compose.prod.yml` (5 services: `redis`, `hermes`, `n8n`, `bot`, `cloudflared`; networks: `rkb_internal`, `rkb_prod_egress`; volumes: `rkb_prod_redis_data`, `rkb_prod_hermes_data`, `rkb_prod_n8n_data`), `.env.prod.example`.

- [ ] **Step 1: Activate `RED` phase and write failing `tests/prod/compose-env.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase RED --json
```

Create `tests/prod/compose-env.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const COMPOSE_PROD_PATH = join(ROOT_DIR, "docker-compose.prod.yml");
const ENV_PROD_EXAMPLE_PATH = join(ROOT_DIR, ".env.prod.example");
const GITIGNORE_PATH = join(ROOT_DIR, ".gitignore");

describe("TKT-001: docker-compose.prod.yml & .env.prod.example contract", () => {
  test("docker-compose.prod.yml enforces rkb_internal isolation, zero host ports, pinned n8n, and 5 healthchecks", () => {
    expect(existsSync(COMPOSE_PROD_PATH)).toBe(true);
    const proc = Bun.spawnSync(
      ["docker", "compose", "--env-file", ENV_PROD_EXAMPLE_PATH, "-f", COMPOSE_PROD_PATH, "config", "--format", "json"],
      { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const cfg = JSON.parse(proc.stdout.toString()) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
      volumes: Record<string, unknown>;
    };

    expect(Object.keys(cfg.services).sort()).toEqual(["bot", "cloudflared", "hermes", "n8n", "redis"]);
    for (const [name, svc] of Object.entries(cfg.services)) {
      expect(svc.ports).toBeUndefined();
      expect(svc.healthcheck, `${name} must define healthcheck`).toBeDefined();
    }

    const redis = cfg.services.redis!;
    expect(Object.keys((redis.networks as Record<string, unknown>) ?? {})).toEqual(["rkb_internal"]);
    expect(String(redis.command)).toContain("--maxmemory-policy noeviction");
    expect(String(redis.command)).toContain("--appendonly yes");

    const n8n = cfg.services.n8n!;
    expect(String(n8n.image)).toMatch(/^n8nio\/n8n:[0-9]+\.[0-9]+\.[0-9]+$/);
    const n8nEnv = n8n.environment as Record<string, string>;
    expect(n8nEnv.EXECUTIONS_DATA_SAVE_ON_SUCCESS).toBe("none");
    expect(n8nEnv.N8N_PROXY_HOPS).toBe("1");
    expect(JSON.stringify(n8n.volumes)).toContain("/opt/rkb/secrets/google-sa-prod.json");
    expect(JSON.stringify(n8n.volumes)).toContain("ro");

    const botEnv = cfg.services.bot!.environment as Record<string, string>;
    expect(botEnv.NODE_ENV).toBe("production");
    expect(botEnv.BOT_MODE).toBe("webhook");

    const hermes = cfg.services.hermes!;
    expect(hermes.extra_hosts).toBeUndefined();
    const hermesEnv = hermes.environment as Record<string, string>;
    expect(hermesEnv.ROUTER_BASE_URL).toBe("https://router.classai.id/v1");
    expect(hermesEnv.ROUTER_MODEL).toBe("coding-china-auto");

    const rawCompose = readFileSync(COMPOSE_PROD_PATH, "utf8");
    expect(rawCompose).not.toContain("host.docker.internal");
    expect(rawCompose).not.toContain("tg-mock");
    expect(cfg.networks.rkb_internal?.internal).toBe(true);
  });

  test(".env.prod.example and .gitignore enforce prod defaults and secret exclusions", () => {
    expect(existsSync(ENV_PROD_EXAMPLE_PATH)).toBe(true);
    const envRaw = readFileSync(ENV_PROD_EXAMPLE_PATH, "utf8");
    for (const line of [
      "NODE_ENV=production",
      "BOT_MODE=webhook",
      "TELEGRAM_WEBHOOK_URL=https://bot.rkb-chatbot-hobby.my.id/webhook/tg",
      "N8N_WEBHOOK_URL=https://n8n.rkb-chatbot-hobby.my.id",
      "ROUTER_BASE_URL=https://router.classai.id/v1",
      "ROUTER_MODEL=coding-china-auto",
      "GOOGLE_SERVICE_ACCOUNT_FILE=/opt/rkb/secrets/google-sa-prod.json",
      "EXECUTIONS_DATA_SAVE_ON_SUCCESS=none",
      "QRIS_WORKER_URL=https://qris.rkb-chatbot-hobby.my.id",
      "PDF_WORKER_URL=https://pdf.rkb-chatbot-hobby.my.id",
      "WF02_INTAKE_WORKFLOW_ID=",
      "WF04_SETTLEMENT_WORKFLOW_ID=",
      "WF05_DELIVERY_WORKFLOW_ID=",
      "WF07_CHECKOUT_WORKFLOW_ID=",
    ]) {
      expect(envRaw).toContain(line);
    }

    const gitignore = readFileSync(GITIGNORE_PATH, "utf8");
    expect(gitignore).toMatch(/^\.env\.\*$/m);
    expect(gitignore).toMatch(/^!\.env\.\*\.example$/m);
    expect(gitignore).toMatch(/^secrets\/$/m);
    expect(gitignore).toMatch(/^google-sa\*\.json$/m);
  });
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `bun test tests/prod/compose-env.test.ts`
Expected: FAIL (`expect(existsSync(COMPOSE_PROD_PATH)).toBe(true)` fails).

- [ ] **Step 3: Transition to `GREEN` and author `docker-compose.prod.yml` and `.env.prod.example`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase GREEN --json
```

Create `docker-compose.prod.yml` mirroring `docker-compose.preprod.yml` with these production-specific deltas:
- Top-level `name: rkb-prod`.
- `redis`: `container_name: rkb-redis-prod`, volume `rkb_prod_redis_data:/data`, `rkb_internal` only (`aliases: [rkb-redis]`), `--maxmemory 128mb --maxmemory-policy noeviction --appendonly yes --save "" --protected-mode no`.
- `hermes`: `container_name: rkb-hermes-prod`, NO `extra_hosts`, `ROUTER_BASE_URL=${ROUTER_BASE_URL:-https://router.classai.id/v1}`, `OPENAI_BASE_URL=${ROUTER_BASE_URL:-https://router.classai.id/v1}`, `ROUTER_MODEL=${ROUTER_MODEL:-coding-china-auto}`, `EXA_API_KEY=${EXA_API_KEY}`, volume `rkb_prod_hermes_data:/opt/data/memory`, networks `rkb_internal` + `rkb_prod_egress`.
- `n8n`: `image: n8nio/n8n:1.85.4`, `container_name: rkb-n8n-prod`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=${EXECUTIONS_DATA_SAVE_ON_SUCCESS:-none}`, `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE=336`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000`, `N8N_PROXY_HOPS=1`, `N8N_RUNNERS_ENABLED=true`, `N8N_RUNNERS_MAX_CONCURRENCY=5`, `WF02_INTAKE_WORKFLOW_ID`..`WF07_CHECKOUT_WORKFLOW_ID`, volumes `rkb_prod_n8n_data:/home/node/.n8n` and `${GOOGLE_SERVICE_ACCOUNT_FILE:-/opt/rkb/secrets/google-sa-prod.json}:/run/secrets/google-sa.json:ro`, healthcheck `["CMD", "wget", "-qO-", "http://127.0.0.1:5678/healthz"]`.
- `bot`: `container_name: rkb-bot-prod`, `NODE_ENV=production`, `BOT_MODE=webhook`, `TELEGRAM_WEBHOOK_URL=${TELEGRAM_WEBHOOK_URL}`, `N8N_BASE_URL=http://n8n:5678`, `HERMES_BASE_URL=http://hermes:8642`, `REDIS_URL=redis://rkb-redis:6379`, healthcheck `["CMD", "bun", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]`.
- `cloudflared`: `image: cloudflare/cloudflared:2026.11.0`, `container_name: rkb-cloudflared-prod`, `command: tunnel --no-autoupdate run --token ${CLOUDFLARE_TUNNEL_TOKEN}`, healthcheck `["CMD", "cloudflared", "--version"]`, networks `rkb_internal` + `rkb_prod_egress`.
- Networks: `rkb_internal` (`internal: true`, `172.28.10.0/24`) and `rkb_prod_egress`.
- Volumes: `rkb_prod_redis_data`, `rkb_prod_hermes_data`, `rkb_prod_n8n_data`.

Create `.env.prod.example` with all required production keys from `TECH-048` (listed in `compose-env.test.ts` above) and placeholder `replace-with-*` values for secrets. Verify `.gitignore` already has `.env.*`, `!.env.*.example`, `secrets/`, `google-sa*.json` (already present at lines 22–28; add `.env.prod` explicitly only if needed, otherwise leave `.gitignore` clean).

- [ ] **Step 4: Run `REFACTOR` & Verification Gate**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-001 --phase REFACTOR --json
bun test tests/prod/compose-env.test.ts && mise run lint:containers
compose-lint check docker-compose.prod.yml
```
Expected: `compose-env.test.ts` PASS (2/2), `lint:containers` PASS, `compose-lint check docker-compose.prod.yml` PASS.

- [ ] **Step 5: Commit**

```bash
git add docker-compose.prod.yml .env.prod.example tests/prod/compose-env.test.ts
git commit -m "feat(prod): add isolated docker-compose.prod.yml and .env.prod.example"
```

---

### Task 2 (`TKT-003`): Production Cloudflare Workers Custom Domains (`wrangler.jsonc`) & Edge Contract

**Files:**
- Modify: `workers/src/qris/wrangler.jsonc:1-17`
- Modify: `workers/src/pdf/wrangler.jsonc:1-17`
- Modify: `workers/src/email-ingest/wrangler.jsonc:1-20`
- Create: `workers/tests/prod-wrangler-config.test.ts`

**Interfaces:**
- Consumes: `TECH-049` (`ProdCloudflareEdgeContract`).
- Produces: Top-level production `wrangler.jsonc` configs (`workers_dev: false`, custom domain routes for `qris.rkb-chatbot-hobby.my.id` and `pdf.rkb-chatbot-hobby.my.id`) with intact `env.preprod`.

- [ ] **Step 1: Activate `RED` phase and write failing `workers/tests/prod-wrangler-config.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase RED --json
```

Create `workers/tests/prod-wrangler-config.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const WORKERS_DIR = resolve(import.meta.dir, "..");
const FORBIDDEN_SECRET_KEYS = ["SETTLEMENT_SECRET", "INVOICE_API_SECRET", "STATIC_QRIS_PAYLOAD"];

interface WranglerConfig {
  name: string;
  workers_dev?: boolean;
  routes?: Array<{ pattern: string; custom_domain?: boolean }>;
  vars?: Record<string, string>;
  env?: { preprod?: { name: string; workers_dev?: boolean } };
}

function loadConfig(worker: "qris" | "pdf" | "email-ingest"): WranglerConfig {
  const raw = readFileSync(join(WORKERS_DIR, "src", worker, "wrangler.jsonc"), "utf8");
  return JSON.parse(raw) as WranglerConfig;
}

describe("TKT-003: production wrangler.jsonc custom domains & zero secrets", () => {
  test("all 3 workers set workers_dev: false at top level and preserve env.preprod", () => {
    for (const worker of ["qris", "pdf", "email-ingest"] as const) {
      const cfg = loadConfig(worker);
      expect(cfg.workers_dev).toBe(false);
      expect(cfg.env?.preprod?.workers_dev).toBe(true);
    }
  });

  test("qris and pdf bind production custom domains", () => {
    const qris = loadConfig("qris");
    expect(qris.routes).toContainEqual({ pattern: "qris.rkb-chatbot-hobby.my.id", custom_domain: true });

    const pdf = loadConfig("pdf");
    expect(pdf.routes).toContainEqual({ pattern: "pdf.rkb-chatbot-hobby.my.id", custom_domain: true });

    const email = loadConfig("email-ingest");
    expect(email.vars?.ALLOWED_SENDER_DOMAINS).toBe("shopee.co.id,shopeepay.co.id,airpay.co.id");
  });

  test("zero production secrets appear in wrangler.jsonc", () => {
    for (const worker of ["qris", "pdf", "email-ingest"] as const) {
      const raw = readFileSync(join(WORKERS_DIR, "src", worker, "wrangler.jsonc"), "utf8");
      const cfg = loadConfig(worker);
      for (const secretKey of FORBIDDEN_SECRET_KEYS) {
        expect(cfg.vars?.[secretKey]).toBeUndefined();
        expect(raw).not.toContain(secretKey);
      }
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `(cd workers && bun test tests/prod-wrangler-config.test.ts)`
Expected: FAIL (`expect(cfg.workers_dev).toBe(false)` receives `undefined`).

- [ ] **Step 3: Transition to `GREEN` and update the 3 `wrangler.jsonc` files**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase GREEN --json
```

Update:
- `workers/src/qris/wrangler.jsonc`: add `"workers_dev": false,` and `"routes": [{ "pattern": "qris.rkb-chatbot-hobby.my.id", "custom_domain": true }],` at top level; keep `env.preprod` intact.
- `workers/src/pdf/wrangler.jsonc`: add `"workers_dev": false,` and `"routes": [{ "pattern": "pdf.rkb-chatbot-hobby.my.id", "custom_domain": true }],` at top level; keep `env.preprod` intact.
- `workers/src/email-ingest/wrangler.jsonc`: add `"workers_dev": false,` at top level; keep `vars.ALLOWED_SENDER_DOMAINS` and `env.preprod` intact.

- [ ] **Step 4: Run `REFACTOR` & Verification Gate**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-003 --phase REFACTOR --json
(cd workers && bun test tests/prod-wrangler-config.test.ts) && mise x bun -- bun .agents/scripts/edge/cli.ts check --json
```
Expected: PASS (3/3 tests, `edge/cli.ts check` 0 errors).

- [ ] **Step 5: Commit**

```bash
git add workers/src/qris/wrangler.jsonc workers/src/pdf/wrangler.jsonc workers/src/email-ingest/wrangler.jsonc workers/tests/prod-wrangler-config.test.ts
git commit -m "feat(workers): bind production custom domains and disable workers.dev"
```

---

### Task 3 (`TKT-002`): Production Lifecycle Runner (`scripts/prod.sh`) & Fail-Closed Preflight

**Files:**
- Create: `scripts/prod.sh`
- Create: `tests/prod/prod-preflight.test.ts`

**Interfaces:**
- Consumes: `docker-compose.prod.yml` (`TKT-001`), `scripts/preprod.sh` CLI pattern, `TECH-048` error codes (`PROD_ENV_MISSING_KEY`, `PROD_SA_FILE_NOT_FOUND`, `PROD_STAGING_LEAK_DETECTED`, `PROD_ROUTER_CONFIG_INVALID`).
- Produces: `scripts/prod.sh` (`up`, `rebuild`, `down`, `status`, `logs`, `shell`, `preflight`, `help`) with overridable `ENV_FILE` and `EXPECTED_SA_FILE` for offline L1 testing.

- [ ] **Step 1: Activate `RED` phase and write failing `tests/prod/prod-preflight.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase RED --json
```

Create `tests/prod/prod-preflight.test.ts`:
```ts
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const PROD_SH = join(ROOT_DIR, "scripts", "prod.sh");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function writeFixture(overrides: Record<string, string> = {}, omitKeys: string[] = []): { envFile: string; saFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "rkb-prod-preflight-"));
  tempDirs.push(dir);
  const saFile = join(dir, "google-sa-prod.json");
  writeFileSync(saFile, '{"type":"service_account"}\n', "utf8");

  const base: Record<string, string> = {
    NODE_ENV: "production",
    BOT_MODE: "webhook",
    TELEGRAM_API_BASE: "https://api.telegram.org",
    TELEGRAM_BOT_TOKEN: "secret-tg-token-12345",
    TELEGRAM_WEBHOOK_SECRET: "secret-wh-hex-123456",
    TELEGRAM_WEBHOOK_URL: "https://bot.rkb-chatbot-hobby.my.id/webhook/tg",
    N8N_WEBHOOK_URL: "https://n8n.rkb-chatbot-hobby.my.id",
    N8N_ENCRYPTION_KEY: '"abc=def=123=="',
    EXECUTIONS_DATA_SAVE_ON_SUCCESS: "none",
    ROUTER_BASE_URL: "https://router.classai.id/v1",
    ROUTER_MODEL: "coding-china-auto",
    ROUTER_API_KEY: "secret-router-key-999",
    EXA_API_KEY: "secret-exa-key-999",
    HERMES_API_SERVER_KEY: "secret-hermes-key-16chars",
    INTERNAL_WEBHOOK_SECRET: "secret-internal-16chars",
    SETTLEMENT_SECRET: "secret-settlement-16",
    INVOICE_API_SECRET: "secret-invoice-16",
    CLOUDFLARE_TUNNEL_TOKEN: "secret-cf-tunnel-token",
    QRIS_WORKER_URL: "https://qris.rkb-chatbot-hobby.my.id",
    PDF_WORKER_URL: "https://pdf.rkb-chatbot-hobby.my.id",
    SMTP_HOST: "smtp.resend.com",
    SMTP_API_KEY: "secret-smtp-key",
    GOOGLE_SERVICE_ACCOUNT_FILE: saFile,
    KATALOG_KOPI_DOC_ID: "prod-katalog-id",
    PESANAN_B2B_DOC_ID: "prod-pesanan-id",
    ADMIN_CHAT_ID: "123456789",
    ...overrides,
  };

  const lines = Object.entries(base)
    .filter(([k]) => !omitKeys.includes(k))
    .map(([k, v]) => `${k}=${v}`);
  const envFile = join(dir, ".env.prod");
  // Include CRLF on first line to verify CRLF resilience (Review Focus #1)
  writeFileSync(envFile, `${lines.join("\r\n")}\r\n`, "utf8");
  return { envFile, saFile };
}

function runPreflight(envFile: string, saFile: string) {
  return Bun.spawnSync(["bash", PROD_SH, "preflight", "--skip-docker-check", "--skip-router-check"], {
    cwd: ROOT_DIR,
    env: { ...process.env, ENV_FILE: envFile, EXPECTED_SA_FILE: saFile },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("TKT-002: scripts/prod.sh preflight", () => {
  test("passes with valid .env.prod fixture (including CRLF and = in quoted value) and leaks zero secrets", () => {
    const { envFile, saFile } = writeFixture();
    const res = runPreflight(envFile, saFile);
    expect(res.exitCode).toBe(0);
    const combined = res.stdout.toString() + res.stderr.toString();
    expect(combined).not.toContain("secret-router-key-999");
    expect(combined).not.toContain("secret-tg-token-12345");
  });

  test("fails closed with PROD_ENV_MISSING_KEY when required key is omitted", () => {
    const { envFile, saFile } = writeFixture({}, ["ROUTER_API_KEY"]);
    const res = runPreflight(envFile, saFile);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");
  });

  test("fails closed with PROD_SA_FILE_NOT_FOUND when SA file does not exist", () => {
    const { envFile, saFile } = writeFixture({ GOOGLE_SERVICE_ACCOUNT_FILE: "/tmp/nonexistent-sa-prod.json" });
    const res = runPreflight(envFile, saFile);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("PROD_SA_FILE_NOT_FOUND");
  });

  test("fails closed with PROD_STAGING_LEAK_DETECTED on staging SA path or staging webhook URL", () => {
    const { envFile, saFile } = writeFixture({ GOOGLE_SERVICE_ACCOUNT_FILE: "./secrets/google-sa-staging.json" });
    const res1 = runPreflight(envFile, saFile);
    expect(res1.exitCode).not.toBe(0);
    expect(res1.stderr.toString()).toContain("PROD_STAGING_LEAK_DETECTED");

    const f2 = writeFixture({ TELEGRAM_WEBHOOK_URL: "https://staging.rkb-chatbot-hobby.my.id/webhook/tg" });
    const res2 = runPreflight(f2.envFile, f2.saFile);
    expect(res2.exitCode).not.toBe(0);
    expect(res2.stderr.toString()).toContain("PROD_STAGING_LEAK_DETECTED");
  });

  test("fails closed with PROD_ROUTER_CONFIG_INVALID on non-prod ROUTER_MODEL or host.docker.internal", () => {
    const { envFile, saFile } = writeFixture({ ROUTER_MODEL: "gemini-combo" });
    const res = runPreflight(envFile, saFile);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("PROD_ROUTER_CONFIG_INVALID");
  });
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `bun test tests/prod/prod-preflight.test.ts`
Expected: FAIL (`scripts/prod.sh` does not exist).

- [ ] **Step 3: Transition to `GREEN` and implement `scripts/prod.sh`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase GREEN --json
```

Create `scripts/prod.sh` (`chmod +x scripts/prod.sh`) following `scripts/preprod.sh` structure with:
- `ENV_FILE="${ENV_FILE:-${ROOT_DIR}/.env.prod}"` and `EXPECTED_SA_FILE="${EXPECTED_SA_FILE:-/opt/rkb/secrets/google-sa-prod.json}"`
- `load_env_file` stripping `\r`, trimming key whitespace, and stripping matching outer quotes (`"`/`'`) while preserving `=` in values.
- `preflight` subcommand supporting `--skip-docker-check` and `--skip-router-check`:
  1. Verify `"${ENV_FILE}"` exists, else `PROD_ENV_MISSING_KEY` + `exit 1`.
  2. Verify all required keys (list from `writeFixture` above) are non-empty and not `replace-with-*`, else `PROD_ENV_MISSING_KEY` + `exit 1` (print key names only, never values).
  3. Verify `NODE_ENV == "production"`, `BOT_MODE == "webhook"`, `EXECUTIONS_DATA_SAVE_ON_SUCCESS == "none"`, `GOOGLE_SERVICE_ACCOUNT_FILE == "${EXPECTED_SA_FILE}"` (and does not contain `staging`), and `TELEGRAM_WEBHOOK_URL` / `N8N_WEBHOOK_URL` do not contain `staging.`; else `PROD_STAGING_LEAK_DETECTED` + `exit 1`.
  4. Verify `[[ -f "${GOOGLE_SERVICE_ACCOUNT_FILE}" ]]`, else `PROD_SA_FILE_NOT_FOUND` + `exit 1`.
  5. Verify `ROUTER_BASE_URL == "https://router.classai.id/v1"` and `ROUTER_MODEL == "coding-china-auto"`, else `PROD_ROUTER_CONFIG_INVALID` + `exit 1`.
  6. Unless `--skip-docker-check`, run `check_docker`.
  7. Unless `--skip-router-check`, probe `${ROUTER_BASE_URL%/}/models` with `curl -fsS --max-time 5`.
- Commands: `up`, `rebuild`, `down`, `status`, `logs [service]`, `shell <service>`, `preflight`, `help`. (No `reset` command — prevent accidental prod volume wipe.)

- [ ] **Step 4: Run `REFACTOR` & Verification Gate**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-002 --phase REFACTOR --json
bun test tests/prod/prod-preflight.test.ts && shellcheck scripts/prod.sh
```
Expected: PASS (5/5 tests, `shellcheck` 0 warnings/errors).

- [ ] **Step 5: Commit**

```bash
git add scripts/prod.sh tests/prod/prod-preflight.test.ts
git commit -m "feat(prod): add scripts/prod.sh with fail-closed preflight checks"
```

---

### Task 4 (`TKT-004`): Automated Production Backup Rotation & `ADMIN_CHAT_ID` Alerting

**Files:**
- Create: `scripts/prod-backup.sh`
- Create: `tests/prod/prod-backup.test.ts`

**Interfaces:**
- Consumes: `TECH-050` backup & alert contracts.
- Produces: `scripts/prod-backup.sh` supporting overridable `BACKUP_DIR`, `SOURCE_DIRS` (colon-separated paths), `RETENTION_DAYS` (default `7`), `TELEGRAM_BOT_TOKEN`, `ADMIN_CHAT_ID`, and `TELEGRAM_ALERT_HOOK` (for offline testing).

- [ ] **Step 1: Activate `RED` phase and write failing `tests/prod/prod-backup.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-004 --phase RED --json
```

Create `tests/prod/prod-backup.test.ts`:
```ts
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const BACKUP_SH = join(ROOT_DIR, "scripts", "prod-backup.sh");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TKT-004: scripts/prod-backup.sh", () => {
  test("creates 0600 .tar.gz archive of all 3 stores and prunes archives older than 7 days", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkb-backup-ok-"));
    tempDirs.push(dir);
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);

    const redisDir = join(dir, "redis");
    const n8nDir = join(dir, "n8n");
    const hermesDir = join(dir, "hermes");
    for (const d of [redisDir, n8nDir, hermesDir]) {
      mkdirSync(d);
      writeFileSync(join(d, "state.dat"), "ok", "utf8");
    }

    const oldArchive = join(backupDir, "rkb-backup-20200101-000000.tar.gz");
    writeFileSync(oldArchive, "old", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 86400 * 1000);
    utimesSync(oldArchive, tenDaysAgo, tenDaysAgo);

    const res = Bun.spawnSync(["bash", BACKUP_SH], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        BACKUP_DIR: backupDir,
        SOURCE_DIRS: `${redisDir}:${n8nDir}:${hermesDir}`,
        RETENTION_DAYS: "7",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(res.exitCode).toBe(0);
    expect(existsSync(oldArchive)).toBe(false);
    const files = readdirSync(backupDir).filter((f) => f.endsWith(".tar.gz"));
    expect(files.length).toBe(1);
    const mode = statSync(join(backupDir, files[0]!)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("preserves existing archives and dispatches redacted ADMIN_CHAT_ID alert on failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkb-backup-fail-"));
    tempDirs.push(dir);
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);

    const oldArchive = join(backupDir, "rkb-backup-20200101-000000.tar.gz");
    writeFileSync(oldArchive, "keep-me", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 86400 * 1000);
    utimesSync(oldArchive, tenDaysAgo, tenDaysAgo);

    const alertLog = join(dir, "alert.log");
    const alertHook = join(dir, "hook.sh");
    writeFileSync(alertHook, `#!/usr/bin/env bash\nprintf '%s\n' "$1" > "${alertLog}"\n`, "utf8");
    chmodSync(alertHook, 0o755);

    const res = Bun.spawnSync(["bash", BACKUP_SH], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        BACKUP_DIR: backupDir,
        SOURCE_DIRS: join(dir, "missing-source-dir"),
        RETENTION_DAYS: "7",
        TELEGRAM_BOT_TOKEN: "secret-bot-token-xyz",
        ADMIN_CHAT_ID: "987654321",
        TELEGRAM_ALERT_HOOK: alertHook,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(res.exitCode).not.toBe(0);
    expect(existsSync(oldArchive)).toBe(true);
    expect(res.stderr.toString()).toContain("OPS_BACKUP_FAILED");
    expect(res.stderr.toString()).not.toContain("secret-bot-token-xyz");
    const alertPayload = readFileSync(alertLog, "utf8");
    expect(res.stderr.toString() + alertPayload).not.toContain("secret-bot-token-xyz");
  });
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `bun test tests/prod/prod-backup.test.ts`
Expected: FAIL (`scripts/prod-backup.sh` does not exist).

- [ ] **Step 3: Transition to `GREEN` and implement `scripts/prod-backup.sh`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-004 --phase GREEN --json
```

Create `scripts/prod-backup.sh` (`chmod +x scripts/prod-backup.sh`):
- `umask 077`
- Configurable `BACKUP_DIR="${BACKUP_DIR:-/opt/rkb/backups}"`, `RETENTION_DAYS="${RETENTION_DAYS:-7}"`, `SOURCE_DIRS="${SOURCE_DIRS:-/var/lib/docker/volumes/rkb-prod_rkb_prod_redis_data/_data:/var/lib/docker/volumes/rkb-prod_rkb_prod_n8n_data/_data:/var/lib/docker/volumes/rkb-prod_rkb_prod_hermes_data/_data}"`.
- Validate every colon-separated path in `SOURCE_DIRS` exists as a directory/file before running `tar`; on any failure, call `send_alert "OPS_BACKUP_FAILED: ..."` (which invokes `"${TELEGRAM_ALERT_HOOK}" "${msg}"` if set, or `curl -fsS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage"` with `chat_id=${ADMIN_CHAT_ID}`, never logging `TELEGRAM_BOT_TOKEN`) and `exit 1` **before** pruning.
- Create `rkb-backup-$(date -u +%Y%m%d-%H%M%S).tar.gz` atomically (write `.tmp` then `mv` + `chmod 0600`).
- Only after `tar` succeeds and archive is non-empty, prune `find "${BACKUP_DIR}" -maxdepth 1 -name 'rkb-backup-*.tar.gz' -type f -mtime "+${RETENTION_DAYS}" -delete`.

- [ ] **Step 4: Run `REFACTOR` & Verification Gate**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-004 --phase REFACTOR --json
bun test tests/prod/prod-backup.test.ts && shellcheck scripts/prod-backup.sh
```
Expected: PASS (2/2 tests, `shellcheck` 0 warnings/errors).

- [ ] **Step 5: Commit**

```bash
git add scripts/prod-backup.sh tests/prod/prod-backup.test.ts
git commit -m "feat(prod): add scripts/prod-backup.sh with 0600 archives and 7-day pruning"
```

---

### Task 5 (`TKT-005`): Non-Destructive Production Smoke Gate (`scripts/prod-smoke.sh`)

**Files:**
- Create: `scripts/prod-smoke.sh`
- Create: `tests/prod/prod-smoke.test.ts`

**Interfaces:**
- Consumes: `TKT-002` (`scripts/prod.sh`), `TKT-003` (`qris.*`, `pdf.*` endpoints), `TKT-004` (`ADMIN_CHAT_ID` alerting pattern), `TECH-050` (`OPS_SMOKE_FAILED`).
- Produces: `scripts/prod-smoke.sh` with overridable `BOT_HEALTH_URL`, `HERMES_HEALTH_URL`, `QRIS_HEALTH_URL`, `PDF_HEALTH_URL`, `REDIS_CHECK_CMD`.

- [ ] **Step 1: Activate `RED` phase and write failing `tests/prod/prod-smoke.test.ts`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-005 --phase RED --json
```

Create `tests/prod/prod-smoke.test.ts`:
```ts
import { afterAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const SMOKE_SH = join(ROOT_DIR, "scripts", "prod-smoke.sh");
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterAll(() => {
  for (const s of servers) s.stop(true);
});

function startMockServer(statusForPath: (path: string, method: string) => number) {
  const seenMethods: string[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      seenMethods.push(req.method);
      const url = new URL(req.url);
      return new Response("ok", { status: statusForPath(url.pathname, req.method) });
    },
  });
  servers.push(srv);
  return { url: `http://127.0.0.1:${srv.port}`, seenMethods };
}

describe("TKT-005: scripts/prod-smoke.sh", () => {
  test("passes with exit 0 using GET-only probes when bot/hermes=200, workers=401, and Redis=noeviction+yes", () => {
    const bot = startMockServer(() => 200);
    const hermes = startMockServer(() => 200);
    const qris = startMockServer(() => 401);
    const pdf = startMockServer(() => 403);

    const res = Bun.spawnSync(["bash", SMOKE_SH], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        BOT_HEALTH_URL: `${bot.url}/health`,
        HERMES_HEALTH_URL: `${hermes.url}/health`,
        QRIS_HEALTH_URL: qris.url,
        PDF_HEALTH_URL: pdf.url,
        REDIS_CHECK_CMD: "printf 'noeviction\\nyes\\n'",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(res.exitCode).toBe(0);
    expect(bot.seenMethods).toEqual(["GET"]);
    expect(hermes.seenMethods).toEqual(["GET"]);
    expect(qris.seenMethods).toEqual(["GET"]);
    expect(pdf.seenMethods).toEqual(["GET"]);
  });

  test("fails with OPS_SMOKE_FAILED when Redis reports volatile-lru or Worker returns 404/502", () => {
    const ok = startMockServer(() => 200);
    const badWorker = startMockServer(() => 404);

    const resRedis = Bun.spawnSync(["bash", SMOKE_SH], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        BOT_HEALTH_URL: `${ok.url}/health`,
        HERMES_HEALTH_URL: `${ok.url}/health`,
        QRIS_HEALTH_URL: `${ok.url}`,
        PDF_HEALTH_URL: `${ok.url}`,
        REDIS_CHECK_CMD: "printf 'volatile-lru\\nyes\\n'",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(resRedis.exitCode).not.toBe(0);
    expect(resRedis.stderr.toString()).toContain("OPS_SMOKE_FAILED");

    const resWorker = Bun.spawnSync(["bash", SMOKE_SH], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        BOT_HEALTH_URL: `${ok.url}/health`,
        HERMES_HEALTH_URL: `${ok.url}/health`,
        QRIS_HEALTH_URL: badWorker.url,
        PDF_HEALTH_URL: `${ok.url}`,
        REDIS_CHECK_CMD: "printf 'noeviction\\nyes\\n'",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(resWorker.exitCode).not.toBe(0);
    expect(resWorker.stderr.toString()).toContain("OPS_SMOKE_FAILED");
  });
});
```

- [ ] **Step 2: Run test to verify it fails (`RED`)**

Run: `bun test tests/prod/prod-smoke.test.ts`
Expected: FAIL (`scripts/prod-smoke.sh` does not exist).

- [ ] **Step 3: Transition to `GREEN` and implement `scripts/prod-smoke.sh`**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-005 --phase GREEN --json
```

Create `scripts/prod-smoke.sh` (`chmod +x scripts/prod-smoke.sh`):
- Defaults:
  - `BOT_HEALTH_URL="${BOT_HEALTH_URL:-https://bot.rkb-chatbot-hobby.my.id/health}"`
  - `HERMES_HEALTH_URL="${HERMES_HEALTH_URL:-}"` (if empty, probes `docker exec rkb-hermes-prod python -c "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8642/health', timeout=3).status == 200 else 1)"`)
  - `QRIS_HEALTH_URL="${QRIS_HEALTH_URL:-https://qris.rkb-chatbot-hobby.my.id}"`
  - `PDF_HEALTH_URL="${PDF_HEALTH_URL:-https://pdf.rkb-chatbot-hobby.my.id}"`
  - `REDIS_CHECK_CMD="${REDIS_CHECK_CMD:-}"` (if empty, runs `docker exec rkb-redis-prod redis-cli --raw CONFIG GET maxmemory-policy` and `CONFIG GET appendonly` extracting values)
- Probe `BOT_HEALTH_URL` with `curl -sS -o /dev/null -w '%{http_code}' --max-time 5` -> must equal `200`.
- Probe `HERMES_HEALTH_URL` (if set, HTTP `200`; else `docker exec` check).
- Probe `QRIS_HEALTH_URL` and `PDF_HEALTH_URL` via `GET` -> HTTP code must be `200`, `401`, or `403` (fail with `OPS_SMOKE_FAILED` on `404`, `5xx`, or `000`).
- Execute `REDIS_CHECK_CMD` -> verify `noeviction` and `yes` are present; else print `OPS_SMOKE_FAILED` to stderr and `exit 1`.

- [ ] **Step 4: Run `REFACTOR` & Verification Gate**

Run:
```bash
mise x bun -- bun .agents/scripts/sdd/cli.ts lease set-phase --lease TKT-005 --phase REFACTOR --json
bun test tests/prod/prod-smoke.test.ts && shellcheck scripts/prod-smoke.sh
```
Expected: PASS (2/2 tests, `shellcheck` 0 warnings/errors).

- [ ] **Step 5: Commit**

```bash
git add scripts/prod-smoke.sh tests/prod/prod-smoke.test.ts
git commit -m "feat(prod): add non-destructive scripts/prod-smoke.sh smoke gate"
```

---

## Phase B — Wave Cutover Live (MCP-Enabled Subagent / Main Session)

> **Precondition:** Phase A (`TKT-001`–`TKT-005`) is 100% green and `sdd/cli.ts graduate --feature prod-runtime` has graduated the spec, OR operator explicitly authorizes live cutover. Execute using `aws_aws-api`, `cloudflare_cloudflare`, and EC2 SSH (`15.134.61.50`).

---

### Task 6: AWS EBS Weekly Snapshot Policy & EC2 OS Hardening (`15.134.61.50`)

**Targets:** EC2 `i-024792a0b76ebe9c2` (`ap-southeast-2`, EIP `15.134.61.50`, EBS `vol-0f7e8405ae5d86f3f`, SG `sg-072e691ff0e19295c`).

- [ ] **Step 1: Verify AWS EC2 & EBS posture via `aws_aws-api`**
  Confirm `i-024792a0b76ebe9c2` has IMDSv2 `required`, termination protection `true`, SG `sg-072e691ff0e19295c` allows `TCP 22` from operator IPv4 `/32` only (ports `80`/`443` closed), and create weekly AWS DLM lifecycle policy targeting `vol-0f7e8405ae5d86f3f` (tag-based or volume policy, 4-week retention).

- [ ] **Step 2: Harden Ubuntu 24.04 LTS over SSH (`ubuntu@15.134.61.50`)**
  1. Provision `4 GB` `/swapfile` (`fallocate -l 4G /swapfile`, `chmod 600 /swapfile`, `mkswap`, `swapon`, persist in `/etc/fstab`).
  2. Enable `ufw`: `ufw default deny incoming`, `ufw default allow outgoing`, `ufw allow from <operator-ipv4>/32 to any port 22 proto tcp`, `ufw --force enable`.
  3. Install Docker Engine + Docker Compose v2 plugin (`docker compose version`), add `ubuntu` to `docker` group.
  4. Create `/opt/rkb/secrets` (`chmod 0700`) and `/opt/rkb/backups` (`chmod 0700`); copy production Google SA JSON to `/opt/rkb/secrets/google-sa-prod.json` (`chmod 0600`).
  5. Clone/sync `rkb-chatbot` to `/opt/rkb/app`, copy `.env.prod.example` to `/opt/rkb/app/.env.prod` (`chmod 0600`), and populate all production keys (leaving `WF02..WF07_WORKFLOW_ID` blank until Task 8).

---

### Task 7: Cloudflare Tunnel `rkb-production` Ingress Split, Workers Deploy & Email Routing

**Targets:** Cloudflare account `e3f6d986f048a3dd3e416d69e31e661f`, zone `rkb-chatbot-hobby.my.id`, tunnel `rkb-production` (`61534479-0290-4656-89fa-aeb2c8b18ada`).

- [ ] **Step 1: Configure Tunnel Ingress & DNS CNAMEs via `cloudflare_cloudflare`**
  1. Update tunnel `61534479-0290-4656-89fa-aeb2c8b18ada` ingress configuration:
     - `bot.rkb-chatbot-hobby.my.id` -> `http://bot:3000`
     - `n8n.rkb-chatbot-hobby.my.id` -> `http://n8n:5678`
     - Catch-all -> `http_status:404`
  2. Verify proxied `CNAME` `bot` and create proxied `CNAME` `n8n` -> `61534479-0290-4656-89fa-aeb2c8b18ada.cfargotunnel.com`.

- [ ] **Step 2: Bind Wrangler Secrets & Deploy Production Workers**
  Run from `workers/`:
  ```bash
  # rkb-qris-worker
  wrangler secret put STATIC_QRIS_PAYLOAD --config src/qris/wrangler.jsonc
  wrangler deploy --config src/qris/wrangler.jsonc

  # rkb-pdf-worker
  wrangler secret put INVOICE_API_SECRET --config src/pdf/wrangler.jsonc
  wrangler deploy --config src/pdf/wrangler.jsonc

  # rkb-email-ingest-worker
  wrangler secret put SETTLEMENT_SECRET --config src/email-ingest/wrangler.jsonc
  wrangler secret put SETTLEMENT_WEBHOOK_URL --config src/email-ingest/wrangler.jsonc # https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching
  wrangler deploy --config src/email-ingest/wrangler.jsonc
  ```

- [ ] **Step 3: Bind Cloudflare Email Routing Rule**
  Route `settlement@rkb-chatbot-hobby.my.id` -> Worker `rkb-email-ingest-worker`.

---

### Task 8: EC2 Stack Boot, n8n Workflow Activation & Production Smoke Sign-Off

- [ ] **Step 1: Boot Production Stack on EC2**
  Run on EC2 in `/opt/rkb/app`:
  ```bash
  ./scripts/prod.sh up
  ```
  Verify all 5 containers (`rkb-redis-prod`, `rkb-hermes-prod`, `rkb-n8n-prod`, `rkb-bot-prod`, `rkb-cloudflared-prod`) report `healthy`.

- [ ] **Step 2: Import & Activate `WF-01..WF-08` in Production n8n**
  1. Access `https://n8n.rkb-chatbot-hobby.my.id`, complete owner setup, and import `workflows/wf01-ingress.json` through `workflows/wf08-*.json`.
  2. Record the generated workflow IDs for `WF-02`, `WF-04`, `WF-05`, and `WF-07` into `.env.prod` (`WF02_INTAKE_WORKFLOW_ID`, `WF04_SETTLEMENT_WORKFLOW_ID`, `WF05_DELIVERY_WORKFLOW_ID`, `WF07_CHECKOUT_WORKFLOW_ID`), then restart `n8n`: `docker compose --env-file .env.prod -f docker-compose.prod.yml up -d n8n`.
  3. Activate all workflows in n8n UI.

- [ ] **Step 3: Register Telegram Webhook & Run Smoke Gate + Backup Dry-Run**
  1. Verify Telegram `setWebhook` points to `https://bot.rkb-chatbot-hobby.my.id/webhook/tg` with `secret_token=${TELEGRAM_WEBHOOK_SECRET}`.
  2. Install daily cron on EC2 (`0 2 * * * /opt/rkb/app/scripts/prod-backup.sh >> /var/log/rkb-backup.log 2>&1`) and run `./scripts/prod-backup.sh` once to verify `0600` archive creation.
  3. Run `./scripts/prod-smoke.sh` and confirm exit code `0` (`bot`, `hermes`, `redis`, `qris`, `pdf` all green, `0` order mutations).
