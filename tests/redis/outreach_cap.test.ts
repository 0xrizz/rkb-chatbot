import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Subprocess, RedisClient, spawn } from "bun";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "outreach_cap.lua");

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function canConnectTcp(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForRedis(url: string, timeoutMs = 4000): Promise<RedisClient> {
  const parsed = new URL(url);
  const host = parsed.hostname || "127.0.0.1";
  const port = Number(parsed.port || "6379");
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (!(await canConnectTcp(host, port, 150))) {
      await Bun.sleep(40);
      continue;
    }
    const client = new RedisClient(url, { connectionTimeout: 500 });
    try {
      await client.connect();
      const pong = await client.send("PING", []);
      if (String(pong).toUpperCase() === "PONG") {
        return client;
      }
      client.close();
    } catch (err) {
      lastErr = err;
      try {
        client.close();
      } catch {
        // Ignore close error on failed connect.
      }
    }
    await Bun.sleep(40);
  }
  throw new Error(`Redis not ready at ${url}: ${String(lastErr)}`);
}

describe("scripts/lua/outreach_cap.lua (RKB-UX-105)", () => {
  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redis!: RedisClient;
  let scriptSha = "";

  const chatId = "1001";
  const dayKey = "20261203";
  const optoutKey = `outreach:optout:${chatId}`;
  const dailyKey = `outreach:daily:${chatId}:${dayKey}`;
  const consultCooldownKey = `outreach:cooldown:${chatId}:consult`;
  const qrisCooldownKey = `outreach:cooldown:${chatId}:qris`;
  const dormantCooldownKey = `outreach:cooldown:${chatId}:dormant`;
  const promoCooldownKey = `outreach:cooldown:${chatId}:promo`;

  const allTestKeys = [
    optoutKey,
    dailyKey,
    consultCooldownKey,
    qrisCooldownKey,
    dormantCooldownKey,
    promoCooldownKey,
  ];

  async function runOutreachCap(
    keys: [string, string, string],
    args: [string, string, string],
  ): Promise<string> {
    const result = await redis.send("EVALSHA", [scriptSha, "3", ...keys, ...args]);
    return String(result);
  }

  beforeAll(async () => {
    const externalUrl = process.env.REDIS_TEST_URL;
    let redisUrl = "";
    if (externalUrl) {
      try {
        redis = await waitForRedis(externalUrl, 300);
        redisUrl = externalUrl;
      } catch {
        // Fallback to local ephemeral redis-server.
      }
    }

    if (!redisUrl) {
      redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-outreach-redis-"));
      const port = await getFreePort();
      redisUrl = `redis://127.0.0.1:${port}`;
      const miseRedisBin = path.join(
        process.env.HOME || "",
        ".local/share/mise/shims/redis-server",
      );
      const redisBin = Bun.which("redis-server") || (existsSync(miseRedisBin) ? miseRedisBin : "");
      const cmd = redisBin ? [redisBin] : ["mise", "x", "--", "redis-server"];

      redisProc = spawn(
        [
          ...cmd,
          "--port",
          String(port),
          "--dir",
          redisTmpDir,
          "--save",
          "",
          "--appendonly",
          "no",
          "--maxmemory",
          "64mb",
          "--maxmemory-policy",
          "noeviction",
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      redis = await waitForRedis(redisUrl, 5000);
    }

    expect(existsSync(LUA_PATH)).toBe(true);
    const luaSource = readFileSync(LUA_PATH, "utf8");
    const loaded = await redis.send("SCRIPT", ["LOAD", luaSource]);
    scriptSha = String(loaded);
    expect(scriptSha.length).toBe(40);
  });

  afterAll(async () => {
    if (redis) {
      try {
        await redis.del(...allTestKeys);
      } catch {
        // Ignore cleanup failures during teardown.
      }
      redis.close();
    }
    if (redisProc) {
      redisProc.kill();
      await redisProc.exited;
      redisProc = null;
    }
    if (redisTmpDir) {
      rmSync(redisTmpDir, { recursive: true, force: true });
      redisTmpDir = "";
    }
  });

  beforeEach(async () => {
    await redis.del(...allTestKeys);
  });

  test("eligible consult trigger acquires cooldown and increments daily cap with TTL", async () => {
    const res = await runOutreachCap(
      [optoutKey, dailyKey, consultCooldownKey],
      ["consult", "259200", "1"],
    );
    expect(res).toBe("OK");

    expect(await redis.get(dailyKey)).toBe("1");
    const dailyTtl = Number(await redis.send("TTL", [dailyKey]));
    expect(dailyTtl).toBeGreaterThan(0);
    expect(dailyTtl).toBeLessThanOrEqual(86400);

    expect(await redis.get(consultCooldownKey)).toBe("1");
    const cooldownTtl = Number(await redis.send("TTL", [consultCooldownKey]));
    expect(cooldownTtl).toBeGreaterThan(0);
    expect(cooldownTtl).toBeLessThanOrEqual(259200);
  });

  test("opted-out user is rejected atomically for all triggers without mutating counters", async () => {
    await redis.set(optoutKey, "1");

    for (const [trigger, cooldownKey, ttl] of [
      ["consult", consultCooldownKey, "259200"],
      ["qris", qrisCooldownKey, "1800"],
      ["dormant", dormantCooldownKey, "2592000"],
    ] as const) {
      const res = await runOutreachCap([optoutKey, dailyKey, cooldownKey], [trigger, ttl, "1"]);
      expect(res).toBe("ERR_OPTED_OUT");
      expect(await redis.get(cooldownKey)).toBeNull();
    }

    expect(await redis.get(dailyKey)).toBeNull();
  });

  test("active cooldown rejects trigger with ERR_COOLDOWN without incrementing daily counter", async () => {
    await redis.send("SET", [consultCooldownKey, "1", "EX", "3600"]);

    const res = await runOutreachCap(
      [optoutKey, dailyKey, consultCooldownKey],
      ["consult", "259200", "1"],
    );
    expect(res).toBe("ERR_COOLDOWN");
    expect(await redis.get(dailyKey)).toBeNull();
  });

  test("daily cap rejects second non-QRIS trigger without acquiring new cooldown", async () => {
    const first = await runOutreachCap(
      [optoutKey, dailyKey, consultCooldownKey],
      ["consult", "259200", "1"],
    );
    expect(first).toBe("OK");

    const second = await runOutreachCap(
      [optoutKey, dailyKey, dormantCooldownKey],
      ["dormant", "2592000", "1"],
    );
    expect(second).toBe("ERR_DAILY_CAP");
    expect(await redis.get(dailyKey)).toBe("1");
    expect(await redis.get(dormantCooldownKey)).toBeNull();
  });

  test("qris trigger bypasses daily cap without incrementing dailyKey while enforcing qris cooldown", async () => {
    await redis.send("SET", [dailyKey, "1", "EX", "86400"]);

    const firstQris = await runOutreachCap(
      [optoutKey, dailyKey, qrisCooldownKey],
      ["qris", "1800", "1"],
    );
    expect(firstQris).toBe("OK");
    expect(await redis.get(dailyKey)).toBe("1");
    expect(await redis.get(qrisCooldownKey)).toBe("1");

    const qrisTtl = Number(await redis.send("TTL", [qrisCooldownKey]));
    expect(qrisTtl).toBeGreaterThan(0);
    expect(qrisTtl).toBeLessThanOrEqual(1800);

    const secondQris = await runOutreachCap(
      [optoutKey, dailyKey, qrisCooldownKey],
      ["qris", "1800", "1"],
    );
    expect(secondQris).toBe("ERR_COOLDOWN");
  });

  test("daily cap > 1 preserves 86400s TTL across increments and blocks once limit reached", async () => {
    const first = await runOutreachCap(
      [optoutKey, dailyKey, consultCooldownKey],
      ["consult", "259200", "2"],
    );
    expect(first).toBe("OK");
    expect(await redis.get(dailyKey)).toBe("1");

    const second = await runOutreachCap(
      [optoutKey, dailyKey, dormantCooldownKey],
      ["dormant", "2592000", "2"],
    );
    expect(second).toBe("OK");
    expect(await redis.get(dailyKey)).toBe("2");
    const ttlAfterSecond = Number(await redis.send("TTL", [dailyKey]));
    expect(ttlAfterSecond).toBeGreaterThan(0);
    expect(ttlAfterSecond).toBeLessThanOrEqual(86400);

    const third = await runOutreachCap(
      [optoutKey, dailyKey, promoCooldownKey],
      ["promo", "3600", "2"],
    );
    expect(third).toBe("ERR_DAILY_CAP");
    expect(await redis.get(dailyKey)).toBe("2");
    expect(await redis.get(promoCooldownKey)).toBeNull();
  });

  test("concurrent outreach calls allow only one OK under atomic Lua execution", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        runOutreachCap([optoutKey, dailyKey, consultCooldownKey], ["consult", "259200", "1"]),
      ),
    );

    const okCount = results.filter((r) => r === "OK").length;
    const rejectedCount = results.filter((r) => r === "ERR_COOLDOWN" || r === "ERR_DAILY_CAP").length;

    expect(okCount).toBe(1);
    expect(rejectedCount).toBe(9);
    expect(await redis.get(dailyKey)).toBe("1");
    expect(await redis.get(consultCooldownKey)).toBe("1");
  });

  test("malformed or non-positive cooldown/limit arguments fail closed without mutation", async () => {
    for (const [badTtl, badLimit] of [
      ["0", "1"],
      ["-5", "1"],
      ["abc", "1"],
      ["3600", "abc"],
    ] as const) {
      await expect(
        runOutreachCap([optoutKey, dailyKey, consultCooldownKey], ["consult", badTtl, badLimit]),
      ).rejects.toThrow();
      expect(await redis.get(dailyKey)).toBeNull();
      expect(await redis.get(consultCooldownKey)).toBeNull();
    }
  });
});
