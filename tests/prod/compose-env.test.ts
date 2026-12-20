import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const COMPOSE_PROD_PATH = join(ROOT_DIR, "docker-compose.prod.yml");
const COMPOSE_PREPROD_PATH = join(ROOT_DIR, "docker-compose.preprod.yml");
const ENV_PROD_EXAMPLE_PATH = join(ROOT_DIR, ".env.prod.example");
const ENV_PREPROD_EXAMPLE_PATH = join(ROOT_DIR, ".env.preprod.example");
const TASK_RUNNERS_CFG_PATH = join(ROOT_DIR, "n8n", "n8n-task-runners.json");
const GITIGNORE_PATH = join(ROOT_DIR, ".gitignore");
const EXPECTED_BUILTIN_ALLOWLIST = "crypto,net,zlib,node:crypto,node:net,node:zlib";

interface RenderedComposeConfig {
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
  volumes: Record<string, unknown>;
}

function renderComposeConfig(composePath: string, envPath: string): RenderedComposeConfig {
  const proc = Bun.spawnSync(
    ["docker", "compose", "--env-file", envPath, "-f", composePath, "config", "--format", "json"],
    { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" },
  );
  expect(proc.exitCode).toBe(0);
  return JSON.parse(proc.stdout.toString()) as RenderedComposeConfig;
}

describe("TKT-001: docker-compose.prod.yml & .env.prod.example contract", () => {
  for (const profile of [
    { name: "prod", composePath: COMPOSE_PROD_PATH, envPath: ENV_PROD_EXAMPLE_PATH },
    { name: "preprod", composePath: COMPOSE_PREPROD_PATH, envPath: ENV_PREPROD_EXAMPLE_PATH },
  ]) {
    test(`${profile.name} compose enforces 6-service rkb_internal topology, 3.6.8 parity, and external n8n-runners`, () => {
      expect(existsSync(profile.composePath)).toBe(true);
      const cfg = renderComposeConfig(profile.composePath, profile.envPath);

      expect(Object.keys(cfg.services).sort()).toEqual([
        "bot",
        "cloudflared",
        "hermes",
        "n8n",
        "n8n-runners",
        "redis",
      ]);
      for (const [name, svc] of Object.entries(cfg.services)) {
        expect(svc.ports).toBeUndefined();
        expect(svc.healthcheck, `${name} must define healthcheck`).toBeDefined();
      }

      const n8n = cfg.services.n8n!;
      expect(String(n8n.image)).toBe("n8nio/n8n:3.6.8");
      const n8nEnv = n8n.environment as Record<string, string | undefined>;
      expect(n8nEnv.N8N_RUNNERS_MODE).toBe("external");
      expect(n8nEnv.N8N_RUNNERS_BROKER_LISTEN_ADDRESS).toBe("0.0.0.0");
      expect(n8nEnv.N8N_RUNNERS_AUTH_TOKEN).toBeDefined();
      expect(n8nEnv.N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS).toBe("true");
      expect(n8nEnv.N8N_BLOCK_ENV_ACCESS_IN_NODE).toBe("false");
      expect(n8nEnv.DB_SQLITE_POOL_SIZE).toBe("2");
      expect(n8nEnv.N8N_RUNNERS_ENABLED).toBeUndefined();
      expect(n8nEnv.NODE_FUNCTION_ALLOW_BUILTIN).toBeUndefined();

      const runners = cfg.services["n8n-runners"]!;
      expect(String(runners.image)).toBe("n8nio/runners:3.6.8");
      expect(Object.keys((runners.networks as Record<string, unknown>) ?? {})).toEqual(["rkb_internal"]);
      expect(runners.ports).toBeUndefined();
      const dependsOn = runners.depends_on as Record<string, { condition?: string }> | undefined;
      expect(dependsOn?.n8n?.condition).toBe("service_healthy");
      const runnersEnv = runners.environment as Record<string, string | undefined>;
      expect(runnersEnv.N8N_RUNNERS_TASK_BROKER_URI).toBe("http://n8n:5679");
      expect(runnersEnv.N8N_RUNNERS_AUTH_TOKEN).toBeDefined();
      const volumes = runners.volumes as Array<{ target?: string; read_only?: boolean }>;
      const runnerMount = volumes.find((v) => v.target === "/etc/n8n-task-runners.json");
      expect(runnerMount).toBeDefined();
      expect(runnerMount?.read_only).toBe(true);
    });
  }

  test("docker-compose.prod.yml enforces redis, bot, hermes, and network isolation", () => {
    const cfg = renderComposeConfig(COMPOSE_PROD_PATH, ENV_PROD_EXAMPLE_PATH);

    const redis = cfg.services.redis!;
    expect(Object.keys((redis.networks as Record<string, unknown>) ?? {})).toEqual(["rkb_internal"]);
    const redisCmd = Array.isArray(redis.command) ? redis.command.join(" ") : String(redis.command);
    expect(redisCmd).toContain("--maxmemory-policy noeviction");
    expect(redisCmd).toContain("--appendonly yes");

    const n8n = cfg.services.n8n!;
    const n8nEnv = n8n.environment as Record<string, string>;
    expect(n8nEnv.EXECUTIONS_DATA_SAVE_ON_SUCCESS).toBe("none");
    expect(n8nEnv.N8N_PROXY_HOPS).toBe("1");
    expect(JSON.stringify(n8n.volumes)).toContain("/opt/rkb/secrets/google-sa-prod.json");
    expect(JSON.stringify(n8n.volumes)).toContain("ro");

    const botEnv = cfg.services.bot!.environment as Record<string, string>;
    expect(botEnv.NODE_ENV).toBe("production");
    expect(botEnv.BOT_MODE).toBe("webhook");
    expect(botEnv.HERMES_TIMEOUT_MS).toBe("90000");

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

  test("n8n/n8n-task-runners.json matches N8nTaskRunnersConfig schema and builtin allowlist", () => {
    expect(existsSync(TASK_RUNNERS_CFG_PATH)).toBe(true);
    const parsed = JSON.parse(readFileSync(TASK_RUNNERS_CFG_PATH, "utf8")) as {
      "task-runners": Array<{ "runner-type": string; "env-overrides": Record<string, string> }>;
    };
    expect(Array.isArray(parsed["task-runners"])).toBe(true);
    const jsRunner = parsed["task-runners"].find((r) => r["runner-type"] === "javascript");
    expect(jsRunner).toBeDefined();
    expect(jsRunner?.["env-overrides"].NODE_FUNCTION_ALLOW_BUILTIN).toBe(EXPECTED_BUILTIN_ALLOWLIST);
  });

  test(".env.prod.example and .env.preprod.example define N8N_RUNNERS_AUTH_TOKEN", () => {
    for (const envPath of [ENV_PROD_EXAMPLE_PATH, ENV_PREPROD_EXAMPLE_PATH]) {
      const raw = readFileSync(envPath, "utf8");
      expect(raw).toContain("N8N_RUNNERS_AUTH_TOKEN=");
    }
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

  test("all compose files set HERMES_TIMEOUT_MS=90000 and avoid 60000/45000/30000", () => {
    for (const file of ["docker-compose.prod.yml", "docker-compose.preprod.yml", "docker-compose.dev.yml"]) {
      const content = readFileSync(join(ROOT_DIR, file), "utf8");
      expect(content).toContain("- HERMES_TIMEOUT_MS=90000");
      expect(content).not.toContain("HERMES_TIMEOUT_MS=60000");
      expect(content).not.toContain("HERMES_TIMEOUT_MS=45000");
      expect(content).not.toContain("HERMES_TIMEOUT_MS=30000");
    }
  });
});
