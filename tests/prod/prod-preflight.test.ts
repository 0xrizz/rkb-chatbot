import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    N8N_RUNNERS_AUTH_TOKEN: "secret-runners-token-16ch",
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
    STATIC_QRIS_PAYLOAD: "00020101021126570011ID.CO.BRI.WWW5802ID5910RUMAH KOPI6304ABCD",
    SMTP_HOST: "smtp.resend.com",
    SMTP_FROM: "invoice@rkb-chatbot-hobby.my.id",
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

  test("fails closed with PROD_ENV_MISSING_KEY when required key is omitted (including STATIC_QRIS_PAYLOAD and SMTP_FROM)", () => {
    for (const key of ["ROUTER_API_KEY", "STATIC_QRIS_PAYLOAD", "SMTP_FROM"]) {
      const { envFile, saFile } = writeFixture({}, [key]);
      const res = runPreflight(envFile, saFile);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");
    }
  });

  test("fails closed with PROD_ENV_MISSING_KEY when HERMES_API_SERVER_KEY or INTERNAL_WEBHOOK_SECRET is shorter than 16 chars", () => {
    const f1 = writeFixture({ HERMES_API_SERVER_KEY: "too-short-123" });
    const res1 = runPreflight(f1.envFile, f1.saFile);
    expect(res1.exitCode).not.toBe(0);
    expect(res1.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");
    expect(res1.stderr.toString()).not.toContain("too-short-123");

    const f2 = writeFixture({ INTERNAL_WEBHOOK_SECRET: "short-wh-secret" });
    const res2 = runPreflight(f2.envFile, f2.saFile);
    expect(res2.exitCode).not.toBe(0);
    expect(res2.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");
    expect(res2.stderr.toString()).not.toContain("short-wh-secret");
  });

  test("fails closed with PROD_ENV_MISSING_KEY on invalid ADMIN_CHAT_ID and accepts comma-separated numeric IDs", () => {
    const fBad = writeFixture({ ADMIN_CHAT_ID: "not-a-chat-id" });
    const resBad = runPreflight(fBad.envFile, fBad.saFile);
    expect(resBad.exitCode).not.toBe(0);
    expect(resBad.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");

    const fOk = writeFixture({ ADMIN_CHAT_ID: "-100123456789,987654321" });
    const resOk = runPreflight(fOk.envFile, fOk.saFile);
    expect(resOk.exitCode).toBe(0);
  });

  test("fails closed with PROD_SA_FILE_NOT_FOUND when SA file does not exist", () => {
    const { envFile, saFile } = writeFixture({ GOOGLE_SERVICE_ACCOUNT_FILE: "/tmp/nonexistent-sa-prod.json" });
    const res = runPreflight(envFile, saFile);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("PROD_SA_FILE_NOT_FOUND");
  });

  test("fails closed with PROD_STAGING_LEAK_DETECTED on staging SA path, staging webhook URL, tg-mock, or .workers.dev", () => {
    const { envFile, saFile } = writeFixture({ GOOGLE_SERVICE_ACCOUNT_FILE: "./secrets/google-sa-staging.json" });
    const res1 = runPreflight(envFile, saFile);
    expect(res1.exitCode).not.toBe(0);
    expect(res1.stderr.toString()).toContain("PROD_STAGING_LEAK_DETECTED");

    const f2 = writeFixture({ TELEGRAM_WEBHOOK_URL: "https://staging.rkb-chatbot-hobby.my.id/webhook/tg" });
    const res2 = runPreflight(f2.envFile, f2.saFile);
    expect(res2.exitCode).not.toBe(0);
    expect(res2.stderr.toString()).toContain("PROD_STAGING_LEAK_DETECTED");

    const f3 = writeFixture({ TELEGRAM_API_BASE: "http://tg-mock:8081" });
    const res3 = runPreflight(f3.envFile, f3.saFile);
    expect(res3.exitCode).not.toBe(0);
    expect(res3.stderr.toString()).toContain("PROD_STAGING_LEAK_DETECTED");

    const f4 = writeFixture({ QRIS_WORKER_URL: "https://rkb-qris-staging.example.workers.dev" });
    const res4 = runPreflight(f4.envFile, f4.saFile);
    expect(res4.exitCode).not.toBe(0);
    expect(res4.stderr.toString()).toContain("PROD_STAGING_LEAK_DETECTED");

    const f5 = writeFixture({ PDF_WORKER_URL: "https://rkb-pdf.example.workers.dev" });
    const res5 = runPreflight(f5.envFile, f5.saFile);
    expect(res5.exitCode).not.toBe(0);
    expect(res5.stderr.toString()).toContain("PROD_STAGING_LEAK_DETECTED");
  });

  test("fails closed with PROD_ROUTER_CONFIG_INVALID on non-prod ROUTER_MODEL or host.docker.internal", () => {
    const f1 = writeFixture({ ROUTER_MODEL: "gemini-combo" });
    const res1 = runPreflight(f1.envFile, f1.saFile);
    expect(res1.exitCode).not.toBe(0);
    expect(res1.stderr.toString()).toContain("PROD_ROUTER_CONFIG_INVALID");

    const f2 = writeFixture({ ROUTER_BASE_URL: "http://host.docker.internal:20128/v1" });
    const res2 = runPreflight(f2.envFile, f2.saFile);
    expect(res2.exitCode).not.toBe(0);
    expect(res2.stderr.toString()).toContain("PROD_ROUTER_CONFIG_INVALID");
  });

  test("fails closed with PROD_ENV_MISSING_KEY when N8N_RUNNERS_AUTH_TOKEN is missing or < 16 chars without leaking secret", () => {
    const fMissing = writeFixture({}, ["N8N_RUNNERS_AUTH_TOKEN"]);
    const resMissing = runPreflight(fMissing.envFile, fMissing.saFile);
    expect(resMissing.exitCode).not.toBe(0);
    expect(resMissing.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");

    const fShort = writeFixture({ N8N_RUNNERS_AUTH_TOKEN: "short-token" });
    const resShort = runPreflight(fShort.envFile, fShort.saFile);
    expect(resShort.exitCode).not.toBe(0);
    expect(resShort.stderr.toString()).toContain("PROD_ENV_MISSING_KEY");
    expect(resShort.stderr.toString()).not.toContain("short-token");
  });

  test("prod.sh and preprod.sh accept n8n-runners in VALID_SERVICES and preprod.sh rejects missing or short N8N_RUNNERS_AUTH_TOKEN", () => {
    for (const scriptName of ["prod.sh", "preprod.sh"]) {
      const scriptPath = join(ROOT_DIR, "scripts", scriptName);
      const checkSvc = Bun.spawnSync(["bash", "-c", `source "${scriptPath}" && is_valid_service "n8n-runners"`], {
        cwd: ROOT_DIR,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(checkSvc.exitCode, `${scriptName} must accept n8n-runners`).toBe(0);
    }

    const preprodSh = join(ROOT_DIR, "scripts", "preprod.sh");
    const runPreprodEnvCheck = (envFile: string) =>
      Bun.spawnSync(["bash", "-c", `source "${preprodSh}" && check_env_and_secrets`], {
        cwd: ROOT_DIR,
        env: { ...process.env, ENV_FILE: envFile },
        stdout: "pipe",
        stderr: "pipe",
      });

    const fValid = writeFixture();
    const resValid = runPreprodEnvCheck(fValid.envFile);
    expect(resValid.exitCode).toBe(0);

    const fMissing = writeFixture({}, ["N8N_RUNNERS_AUTH_TOKEN"]);
    const resMissing = runPreprodEnvCheck(fMissing.envFile);
    expect(resMissing.exitCode).not.toBe(0);
    expect(resMissing.stderr.toString()).toContain("N8N_RUNNERS_AUTH_TOKEN");

    const fShort = writeFixture({ N8N_RUNNERS_AUTH_TOKEN: "short-preprod" });
    const resShort = runPreprodEnvCheck(fShort.envFile);
    expect(resShort.exitCode).not.toBe(0);
    expect(resShort.stderr.toString()).toContain("N8N_RUNNERS_AUTH_TOKEN");
    expect(resShort.stderr.toString()).not.toContain("short-preprod");
  });

  test("docs/runbooks/n8n-upgrade-v3.md enforces preprod-first two-hop upgrade and stopped-container backups", () => {
    const runbookPath = join(ROOT_DIR, "docs", "runbooks", "n8n-upgrade-v3.md");
    expect(existsSync(runbookPath)).toBe(true);
    const content = readFileSync(runbookPath, "utf8");
    for (const required of [
      "1.85.4",
      "2.50.16",
      "3.6.8",
      "Settings > Migration Report",
      "docker compose",
      "stop n8n n8n-runners",
      "N8N_ENCRYPTION_KEY",
      "rkb_preprod_n8n_data",
      "rkb_prod_n8n_data",
    ]) {
      expect(content).toContain(required);
    }
  });
});
