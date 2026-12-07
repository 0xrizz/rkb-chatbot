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

  test("loads TELEGRAM_BOT_TOKEN and comma-separated ADMIN_CHAT_ID from ENV_FILE and dispatches curl per chat ID", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkb-backup-envfile-"));
    tempDirs.push(dir);
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);

    const envFile = join(dir, ".env.prod");
    writeFileSync(
      envFile,
      [
        "# production secrets",
        'TELEGRAM_BOT_TOKEN="env-token=abc123"\r',
        "ADMIN_CHAT_ID='111222333, 444555666'\r",
      ].join("\n"),
      "utf8",
    );

    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const curlLog = join(dir, "curl.log");
    const fakeCurl = join(binDir, "curl");
    writeFileSync(
      fakeCurl,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${curlLog}"\n`,
      "utf8",
    );
    chmodSync(fakeCurl, 0o755);

    const envWithoutTelegram = { ...process.env };
    delete envWithoutTelegram.TELEGRAM_BOT_TOKEN;
    delete envWithoutTelegram.ADMIN_CHAT_ID;
    delete envWithoutTelegram.TELEGRAM_ALERT_HOOK;

    const res = Bun.spawnSync(["bash", BACKUP_SH], {
      cwd: ROOT_DIR,
      env: {
        ...envWithoutTelegram,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        BACKUP_DIR: backupDir,
        SOURCE_DIRS: join(dir, "missing-source-dir"),
        ENV_FILE: envFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("OPS_BACKUP_FAILED");
    expect(res.stderr.toString()).not.toContain("env-token=abc123");

    const curlCalls = readFileSync(curlLog, "utf8").trim().split("\n");
    expect(curlCalls.length).toBe(2);
    expect(curlCalls[0]).toContain("https://api.telegram.org/botenv-token=abc123/sendMessage");
    expect(curlCalls[0]).toContain("chat_id=111222333");
    expect(curlCalls[1]).toContain("https://api.telegram.org/botenv-token=abc123/sendMessage");
    expect(curlCalls[1]).toContain("chat_id=444555666");
  });

  test("logs redacted error to stderr when curl fails to dispatch Telegram alert", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkb-backup-curl-fail-"));
    tempDirs.push(dir);
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);

    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const fakeCurl = join(binDir, "curl");
    writeFileSync(
      fakeCurl,
      [
        "#!/usr/bin/env bash",
        'printf "curl: (22) failed https://api.telegram.org/botsecret-curl-token/sendMessage\\n" >&2',
        "exit 22",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(fakeCurl, 0o755);

    const envWithoutHook = { ...process.env };
    delete envWithoutHook.TELEGRAM_ALERT_HOOK;

    const res = Bun.spawnSync(["bash", BACKUP_SH], {
      cwd: ROOT_DIR,
      env: {
        ...envWithoutHook,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        BACKUP_DIR: backupDir,
        SOURCE_DIRS: join(dir, "missing-source-dir"),
        ENV_FILE: join(dir, "nonexistent.env"),
        TELEGRAM_BOT_TOKEN: "secret-curl-token",
        ADMIN_CHAT_ID: "987654321",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(res.exitCode).not.toBe(0);
    const stderr = res.stderr.toString();
    expect(stderr).toContain("OPS_BACKUP_FAILED");
    expect(stderr).toContain("Telegram alert failed");
    expect(stderr).not.toContain("secret-curl-token");
  });
});
