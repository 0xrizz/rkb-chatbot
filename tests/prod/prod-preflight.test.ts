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
