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
    const redisCmd = Array.isArray(redis.command) ? redis.command.join(" ") : String(redis.command);
    expect(redisCmd).toContain("--maxmemory-policy noeviction");
    expect(redisCmd).toContain("--appendonly yes");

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
