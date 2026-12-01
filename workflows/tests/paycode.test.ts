import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const ALLOC_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "alloc_paycode.lua");
const RELEASE_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "release_paycode.lua");

interface PendingNominalRecord {
  readonly order_id: string;
  readonly subtotal_idr: number;
  readonly unique_code: number;
  readonly expires_at: number;
}

interface EvalMetrics {
  evalShaAttempts: number;
  scriptLoadCount: number;
}

// ---------------------------------------------------------------------------
// Minimal RESP2 TCP Client for Ephemeral Redis 7.2
// ---------------------------------------------------------------------------

function encodeResp(args: readonly (string | number)[]): Buffer {
  const chunks: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    chunks.push(`$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`);
  }
  return Buffer.from(chunks.join(""), "utf8");
}

function parseRespAt(
  buf: Buffer,
  offset = 0,
): { done: boolean; value?: unknown; error?: Error; nextOffset?: number } {
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd === -1) return { done: false };
  const header = buf.subarray(offset, lineEnd).toString("utf8");
  const prefix = header[0];
  const rest = header.slice(1);
  const afterLine = lineEnd + 2;

  if (prefix === "+") return { done: true, value: rest, nextOffset: afterLine };
  if (prefix === "-") return { done: true, error: new Error(rest), nextOffset: afterLine };
  if (prefix === ":") return { done: true, value: Number(rest), nextOffset: afterLine };
  if (prefix === "$") {
    const len = Number(rest);
    if (len === -1) return { done: true, value: null, nextOffset: afterLine };
    const bodyEnd = afterLine + len;
    if (buf.length < bodyEnd + 2) return { done: false };
    return {
      done: true,
      value: buf.subarray(afterLine, bodyEnd).toString("utf8"),
      nextOffset: bodyEnd + 2,
    };
  }
  if (prefix === "*") {
    const count = Number(rest);
    if (count === -1) return { done: true, value: null, nextOffset: afterLine };
    let cursor = afterLine;
    const items: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const sub = parseRespAt(buf, cursor);
      if (!sub.done) return { done: false };
      if (sub.error) return { done: true, error: sub.error, nextOffset: sub.nextOffset };
      items.push(sub.value);
      cursor = sub.nextOffset!;
    }
    return { done: true, value: items, nextOffset: cursor };
  }
  return { done: true, error: new Error(`Unsupported RESP prefix: ${prefix}`), nextOffset: afterLine };
}

function redisCommand(
  host: string,
  port: number,
  args: readonly (string | number)[],
  timeoutMs = 2000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let acc = Buffer.alloc(0);
    const socket = net.createConnection({ host, port });
    const finish = (err: Error | null, val?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error("Test Redis timeout")), timeoutMs);
    socket.once("error", (err) => finish(err));
    socket.once("connect", () => {
      socket.write(encodeResp(args));
    });
    socket.on("data", (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const parsed = parseRespAt(acc);
      if (parsed.done) finish(parsed.error ?? null, parsed.value);
    });
  });
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to acquire free port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForRedis(host: string, port: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const pong = await redisCommand(host, port, ["PING"], 300);
      if (pong === "PONG") return;
    } catch {
      await Bun.sleep(50);
    }
  }
  throw new Error(`Redis failed to listen on ${host}:${port}`);
}

function sha1Hex(source: string): string {
  return createHash("sha1").update(source, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// L3 Real Redis 7.2 Test Suite (RKB-07)
// ---------------------------------------------------------------------------

describe("BC3 Atomic Redis 7.2 ZSET Unique Code Allocator & Score-Guarded Release (RKB-07)", () => {
  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redisHost = "127.0.0.1";
  let redisPort = 0;
  let scriptShaCache = new Map<string, string>();
  let evalMetrics: EvalMetrics = { evalShaAttempts: 0, scriptLoadCount: 0 };

  async function cmd(args: readonly (string | number)[], timeoutMs = 2000): Promise<unknown> {
    return redisCommand(redisHost, redisPort, args, timeoutMs);
  }

  async function evalLua(
    scriptPath: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown> {
    const source = readFileSync(scriptPath, "utf8");
    let sha = scriptShaCache.get(scriptPath);
    if (!sha) {
      sha = sha1Hex(source);
      scriptShaCache.set(scriptPath, sha);
    }

    evalMetrics.evalShaAttempts += 1;
    try {
      return await cmd(["EVALSHA", sha, keys.length, ...keys, ...args]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("NOSCRIPT")) {
        throw err;
      }
      const loadedSha = (await cmd(["SCRIPT", "LOAD", source])) as string;
      evalMetrics.scriptLoadCount += 1;
      scriptShaCache.set(scriptPath, loadedSha);
      evalMetrics.evalShaAttempts += 1;
      return await cmd(["EVALSHA", loadedSha, keys.length, ...keys, ...args]);
    }
  }

  async function cleanupResources(): Promise<void> {
    if (redisProc) {
      redisProc.kill();
      await redisProc.exited;
      redisProc = null;
    }
    if (redisTmpDir) {
      rmSync(redisTmpDir, { recursive: true, force: true });
      redisTmpDir = "";
    }
  }

  beforeAll(async () => {
    const externalUrl = process.env.REDIS_TEST_URL;
    if (externalUrl) {
      const parsed = new URL(externalUrl);
      const extHost = parsed.hostname || "127.0.0.1";
      const extPort = Number(parsed.port || "16379");
      try {
        const pong = await redisCommand(extHost, extPort, ["PING"], 200);
        if (pong === "PONG") {
          redisHost = extHost;
          redisPort = extPort;
          return;
        }
      } catch {
        // No external test Redis is listening; fall back to an isolated ephemeral server.
      }
    }

    try {
      redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-paycode-redis-"));
      redisPort = await getFreePort();
      redisProc = spawn(
        [
          "mise",
          "x",
          "--",
          "redis-server",
          "--port",
          String(redisPort),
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
      await waitForRedis(redisHost, redisPort);
    } catch (err) {
      await cleanupResources();
      throw err;
    }
  });

  afterAll(async () => {
    await cleanupResources();
  });

  beforeEach(async () => {
    await cmd(["FLUSHALL"]);
    await cmd(["SCRIPT", "FLUSH"]);
    scriptShaCache = new Map<string, string>();
    evalMetrics = { evalShaAttempts: 0, scriptLoadCount: 0 };
  });

  test("prunes expired leases (score <= now), allocates [10, 99], spills to [100, 999], and sets exact pending_nominal JSON + TTL", async () => {
    const zkey = "active_codes:150000";
    // Seed expired leases: score < now (900) and boundary score == now (1000),
    // plus active slots 12..99 (score 2500 > now).
    const zaddArgs: (string | number)[] = ["ZADD", zkey, 900, "10", 1000, "11"];
    for (let k = 12; k <= 99; k++) {
      zaddArgs.push(2500, String(k));
    }
    await cmd(zaddArgs);

    // First allocation prunes 10 (score < 1000) and 11 (score == 1000) and claims 10.
    const first = await evalLua(
      ALLOC_LUA_PATH,
      [zkey, "pending_nominal:"],
      ["ORD-010", 150000, 1000, 1800],
    );
    expect(first).toEqual([10, 150010, 2800]);
    expect(await cmd(["ZSCORE", zkey, "11"])).toBeNull();

    // Second allocation claims the remaining pruned slot 11 so [10, 99] are all active.
    const second = await evalLua(
      ALLOC_LUA_PATH,
      [zkey, "pending_nominal:"],
      ["ORD-011", 150000, 1000, 1800],
    );
    expect(second).toEqual([11, 150011, 2800]);
    expect(await cmd(["ZCARD", zkey])).toBe(90);

    // Next allocation must spill from [10, 99] into [100, 999] -> k=100.
    const spilled = await evalLua(
      ALLOC_LUA_PATH,
      [zkey, "pending_nominal:"],
      ["ORD-100", 150000, 1000, 1800],
    );
    expect(spilled).toEqual([100, 150100, 2800]);

    expect(await cmd(["ZSCORE", zkey, "100"])).toBe("2800");

    const rawPending = await cmd(["GET", "pending_nominal:150100"]);
    expect(typeof rawPending).toBe("string");
    const parsed = JSON.parse(rawPending as string) as PendingNominalRecord;
    expect(parsed).toEqual({
      order_id: "ORD-100",
      subtotal_idr: 150000,
      unique_code: 100,
      expires_at: 2800,
    });

    const pendingTtl = (await cmd(["TTL", "pending_nominal:150100"])) as number;
    expect(pendingTtl).toBeGreaterThan(1790);
    expect(pendingTtl).toBeLessThanOrEqual(1800);

    const zsetTtl = (await cmd(["TTL", zkey])) as number;
    expect(zsetTtl).toBeGreaterThan(1790);
    expect(zsetTtl).toBeLessThanOrEqual(1800);
  });

  test("fails closed with PAYMENT_CODE_EXHAUSTED when all 990 slots [10, 999] are active and creates zero pending_nominal keys", async () => {
    const zkey = "active_codes:150000";
    const zaddArgs: (string | number)[] = ["ZADD", zkey];
    for (let k = 10; k <= 999; k++) {
      zaddArgs.push(2800, String(k));
    }
    await cmd(zaddArgs);
    expect(await cmd(["ZCARD", zkey])).toBe(990);

    await expect(
      evalLua(ALLOC_LUA_PATH, [zkey, "pending_nominal:"], ["ORD-FULL", 150000, 1000, 1800]),
    ).rejects.toThrow("PAYMENT_CODE_EXHAUSTED");

    const pendingKeys = (await cmd(["KEYS", "pending_nominal:*"])) as string[];
    expect(pendingKeys).toEqual([]);
    expect(await cmd(["ZCARD", zkey])).toBe(990);
  });

  test("score-guarded release removes matching lease, skips stale sweeps, is idempotent, and guards mismatched order_id", async () => {
    const zkey = "active_codes:150000";
    const allocOld = await evalLua(
      ALLOC_LUA_PATH,
      [zkey, "pending_nominal:"],
      ["ORD-OLD", 150000, 1000, 1800],
    );
    expect(allocOld).toEqual([10, 150010, 2800]);

    // Matching lease release removes both ZSET member and pending_nominal key.
    const released = await evalLua(
      RELEASE_LUA_PATH,
      [zkey, "pending_nominal:150010"],
      [10, 2800, "ORD-OLD"],
    );
    expect(released).toBe(1);
    expect(await cmd(["ZSCORE", zkey, "10"])).toBeNull();
    expect(await cmd(["GET", "pending_nominal:150010"])).toBeNull();

    // Idempotent repeat release returns 0.
    const repeatRelease = await evalLua(
      RELEASE_LUA_PATH,
      [zkey, "pending_nominal:150010"],
      [10, 2800, "ORD-OLD"],
    );
    expect(repeatRelease).toBe(0);

    // Re-allocate code 10 for ORD-NEW with newer expires_at = 4600.
    const allocNew = await evalLua(
      ALLOC_LUA_PATH,
      [zkey, "pending_nominal:"],
      ["ORD-NEW", 150000, 2800, 1800],
    );
    expect(allocNew).toEqual([10, 150010, 4600]);

    // Stale sweep for ORD-OLD (expected_expires_at = 2800 < 4600) must return 0 and preserve ORD-NEW.
    const staleSweep = await evalLua(
      RELEASE_LUA_PATH,
      [zkey, "pending_nominal:150010"],
      [10, 2800, "ORD-OLD"],
    );
    expect(staleSweep).toBe(0);
    expect(await cmd(["ZSCORE", zkey, "10"])).toBe("4600");
    const preservedPending = JSON.parse(
      (await cmd(["GET", "pending_nominal:150010"])) as string,
    ) as PendingNominalRecord;
    expect(preservedPending.order_id).toBe("ORD-NEW");

    // Same-second ABA / mismatched order_id safety:
    // ORD-A allocates code 12 at now=1000 (expires_at=2800), releases it, and ORD-B re-allocates
    // code 12 in the same Unix second (now=1000, expires_at=2800). A retried release from ORD-A
    // must return 0 and preserve BOTH active_codes ZSET member AND pending_nominal.
    await cmd(["ZADD", zkey, 2800, "12"]);
    await cmd([
      "SET",
      "pending_nominal:150012",
      JSON.stringify({
        order_id: "ORD-NEW",
        subtotal_idr: 150000,
        unique_code: 12,
        expires_at: 2800,
      }),
      "EX",
      1800,
    ]);

    const mismatchedRelease = await evalLua(
      RELEASE_LUA_PATH,
      [zkey, "pending_nominal:150012"],
      [12, 2800, "ORD-OLD"],
    );
    expect(mismatchedRelease).toBe(0);
    expect(await cmd(["ZSCORE", zkey, "12"])).toBe("2800");
    const untouchedNominal = JSON.parse(
      (await cmd(["GET", "pending_nominal:150012"])) as string,
    ) as PendingNominalRecord;
    expect(untouchedNominal.order_id).toBe("ORD-NEW");

    // Absent/TTL-expired pending_nominal (val == false) with score <= expected_expires_at
    // must still remove the ZSET member and return 1.
    await cmd(["ZADD", zkey, 2800, "13"]);
    expect(await cmd(["GET", "pending_nominal:150013"])).toBeNull();
    const expiredNominalRelease = await evalLua(
      RELEASE_LUA_PATH,
      [zkey, "pending_nominal:150013"],
      [13, 2800, "ORD-EXPIRED"],
    );
    expect(expiredNominalRelease).toBe(1);
    expect(await cmd(["ZSCORE", zkey, "13"])).toBeNull();

    // Unparseable pending_nominal preserves the unknown key while releasing the ZSET member.
    await cmd(["ZADD", zkey, 2800, "14"]);
    await cmd(["SET", "pending_nominal:150014", "not-json", "EX", 1800]);
    const corruptNominalRelease = await evalLua(
      RELEASE_LUA_PATH,
      [zkey, "pending_nominal:150014"],
      [14, 2800, "ORD-ANY"],
    );
    expect(corruptNominalRelease).toBe(1);
    expect(await cmd(["ZSCORE", zkey, "14"])).toBeNull();
    expect(await cmd(["GET", "pending_nominal:150014"])).toBe("not-json");
  });

  test("avoids cross-subtotal pending_nominal collision by skipping k=20 (150510) and allocating k=21 (150511)", async () => {
    // Subtotal 150500 holds code 10 -> pending_nominal:150510.
    const allocA = await evalLua(
      ALLOC_LUA_PATH,
      ["active_codes:150500", "pending_nominal:"],
      ["ORD-A", 150500, 1000, 1800],
    );
    expect(allocA).toEqual([10, 150510, 2800]);

    // Subtotal 150490 already has slots 10..19 occupied in its ZSET.
    const zaddArgs: (string | number)[] = ["ZADD", "active_codes:150490"];
    for (let k = 10; k <= 19; k++) {
      zaddArgs.push(2800, String(k));
    }
    await cmd(zaddArgs);

    // k=20 yields 150490 + 20 = 150510 (collides with pending_nominal:150510), so allocator skips to k=21.
    const allocB = await evalLua(
      ALLOC_LUA_PATH,
      ["active_codes:150490", "pending_nominal:"],
      ["ORD-B", 150490, 1000, 1800],
    );
    expect(allocB).toEqual([21, 150511, 2800]);

    const recordA = JSON.parse(
      (await cmd(["GET", "pending_nominal:150510"])) as string,
    ) as PendingNominalRecord;
    expect(recordA).toEqual({
      order_id: "ORD-A",
      subtotal_idr: 150500,
      unique_code: 10,
      expires_at: 2800,
    });

    const recordB = JSON.parse(
      (await cmd(["GET", "pending_nominal:150511"])) as string,
    ) as PendingNominalRecord;
    expect(recordB).toEqual({
      order_id: "ORD-B",
      subtotal_idr: 150490,
      unique_code: 21,
      expires_at: 2800,
    });
  });

  test("recovers once from NOSCRIPT cache miss via SCRIPT LOAD + EVALSHA without double-allocating", async () => {
    const source = readFileSync(ALLOC_LUA_PATH, "utf8");
    const loadedSha = (await cmd(["SCRIPT", "LOAD", source])) as string;
    scriptShaCache.set(ALLOC_LUA_PATH, loadedSha);

    // Evict Redis script cache so the next EVALSHA triggers -NOSCRIPT.
    await cmd(["SCRIPT", "FLUSH"]);
    evalMetrics = { evalShaAttempts: 0, scriptLoadCount: 0 };

    const result = await evalLua(
      ALLOC_LUA_PATH,
      ["active_codes:150000", "pending_nominal:"],
      ["ORD-NOSCRIPT", 150000, 1000, 1800],
    );

    expect(result).toEqual([10, 150010, 2800]);
    expect(evalMetrics.scriptLoadCount).toBe(1);
    expect(evalMetrics.evalShaAttempts).toBe(2);
    expect(await cmd(["ZCARD", "active_codes:150000"])).toBe(1);
  });

  test("rejects invalid subtotal (< 1000) and malformed/non-numeric ARGV without mutating Redis", async () => {
    await expect(
      evalLua(ALLOC_LUA_PATH, ["active_codes:999", "pending_nominal:"], ["ORD-LOW", 999, 1000, 1800]),
    ).rejects.toThrow("RKB_INVALID_SUBTOTAL");

    await expect(
      evalLua(
        ALLOC_LUA_PATH,
        ["active_codes:abc", "pending_nominal:"],
        ["ORD-NAN-SUB", "not-a-number", 1000, 1800],
      ),
    ).rejects.toThrow("RKB_INVALID_SUBTOTAL");

    await expect(
      evalLua(
        ALLOC_LUA_PATH,
        ["active_codes:150000", "pending_nominal:"],
        ["", 150000, 1000, 1800],
      ),
    ).rejects.toThrow("INVALID_ARGUMENT");

    await expect(
      evalLua(
        ALLOC_LUA_PATH,
        ["active_codes:150000", "pending_nominal:"],
        ["ORD-BAD-NOW", 150000, "NaN", 1800],
      ),
    ).rejects.toThrow("INVALID_ARGUMENT");

    await expect(
      evalLua(
        ALLOC_LUA_PATH,
        ["active_codes:150000", "pending_nominal:"],
        ["ORD-BAD-TTL", 150000, 1000, 0],
      ),
    ).rejects.toThrow("INVALID_ARGUMENT");

    await expect(
      evalLua(
        RELEASE_LUA_PATH,
        ["active_codes:150000", "pending_nominal:150010"],
        [10, "bad-score", "ORD-BAD-REL"],
      ),
    ).rejects.toThrow("INVALID_ARGUMENT");

    expect(await cmd(["DBSIZE"])).toBe(0);
  });

  test("enforces 13-digit total ceiling (subtotal 1000..9999999999000) without scientific notation", async () => {
    // Lower boundary subtotal = 1000
    const minRes = await evalLua(
      ALLOC_LUA_PATH,
      ["active_codes:1000", "pending_nominal:"],
      ["ORD-MIN-SUB", 1000, 1000, 1800],
    );
    expect(minRes).toEqual([10, 1010, 2800]);
    expect(typeof (await cmd(["GET", "pending_nominal:1010"]))).toBe("string");

    // Upper boundary subtotal = 9999999999000 -> pending_nominal:9999999999010 (exact 13-digit decimal key)
    const maxRes = await evalLua(
      ALLOC_LUA_PATH,
      ["active_codes:9999999999000", "pending_nominal:"],
      ["ORD-MAX-SUB", 9999999999000, 1000, 1800],
    );
    expect(maxRes).toEqual([10, 9999999999010, 2800]);
    const rawMaxPending = await cmd(["GET", "pending_nominal:9999999999010"]);
    expect(typeof rawMaxPending).toBe("string");
    expect(JSON.parse(rawMaxPending as string)).toEqual({
      order_id: "ORD-MAX-SUB",
      subtotal_idr: 9999999999000,
      unique_code: 10,
      expires_at: 2800,
    });

    // Overflow k = 999 at subtotal = 9999999999000 -> total = 9999999999999 (still <= 13 digits, no 1e+14)
    const zaddRest: (string | number)[] = ["ZADD", "active_codes:9999999999000"];
    for (let k = 11; k <= 998; k++) {
      zaddRest.push(2800, String(k));
    }
    await cmd(zaddRest);
    const maxCodeRes = await evalLua(
      ALLOC_LUA_PATH,
      ["active_codes:9999999999000", "pending_nominal:"],
      ["ORD-MAX-999", 9999999999000, 1000, 1800],
    );
    expect(maxCodeRes).toEqual([999, 9999999999999, 2800]);
    expect(typeof (await cmd(["GET", "pending_nominal:9999999999999"]))).toBe("string");

    const allPendingKeys = (await cmd(["KEYS", "pending_nominal:*"])) as string[];
    for (const key of allPendingKeys) {
      expect(key).not.toContain("e+");
    }

    // Subtotals > 9999999999000 fail with RKB_INVALID_SUBTOTAL without mutating Redis
    for (const tooHigh of [9999999999001, "100000000000000"]) {
      await expect(
        evalLua(
          ALLOC_LUA_PATH,
          [`active_codes:${tooHigh}`, "pending_nominal:"],
          ["ORD-HIGH-SUB", tooHigh, 1000, 1800],
        ),
      ).rejects.toThrow("RKB_INVALID_SUBTOTAL");
    }
    expect(await cmd(["KEYS", "active_codes:9999999999001"])).toEqual([]);
  });

  test("rejects invalid/float/negative/out-of-range ARGV on pre-populated ZSET without pruning expired members", async () => {
    const zkey = "active_codes:150000";
    // Seed an expired member (score 900 < now=1000) and an active member (score 2500 > now=1000)
    await cmd(["ZADD", zkey, 900, "10", 2500, "11"]);
    await cmd([
      "SET",
      "pending_nominal:150011",
      JSON.stringify({
        order_id: "ORD-KEEP",
        subtotal_idr: 150000,
        unique_code: 11,
        expires_at: 2500,
      }),
      "EX",
      1800,
    ]);

    const invalidAllocCases: Array<{ args: (string | number)[]; err: string }> = [
      { args: ["ORD-LOW", 999, 1000, 1800], err: "RKB_INVALID_SUBTOTAL" },
      { args: ["ORD-HIGH", 9999999999001, 1000, 1800], err: "RKB_INVALID_SUBTOTAL" },
      { args: ["ORD-FLT-SUB", "150000.5", 1000, 1800], err: "RKB_INVALID_SUBTOTAL" },
      { args: ["ORD-FLT-NOW", 150000, "1000.5", 1800], err: "INVALID_ARGUMENT" },
      { args: ["ORD-FLT-TTL", 150000, 1000, "1800.5"], err: "INVALID_ARGUMENT" },
      { args: ["ORD-NEG-NOW", 150000, -1, 1800], err: "INVALID_ARGUMENT" },
      { args: ["ORD-NEG-TTL", 150000, 1000, -10], err: "INVALID_ARGUMENT" },
      { args: ["ORD-ZERO-TTL", 150000, 1000, 0], err: "INVALID_ARGUMENT" },
      { args: ["", 150000, 1000, 1800], err: "INVALID_ARGUMENT" },
    ];

    for (const { args, err } of invalidAllocCases) {
      await expect(evalLua(ALLOC_LUA_PATH, [zkey, "pending_nominal:"], args)).rejects.toThrow(err);
    }

    const invalidReleaseCases: Array<(string | number)[]> = [
      [9, 2500, "ORD-KEEP"],
      [1000, 2500, "ORD-KEEP"],
      ["11.5", 2500, "ORD-KEEP"],
      [11, "2500.5", "ORD-KEEP"],
      [11, -1, "ORD-KEEP"],
      [11, 2500, ""],
    ];

    for (const args of invalidReleaseCases) {
      await expect(
        evalLua(RELEASE_LUA_PATH, [zkey, "pending_nominal:150011"], args),
      ).rejects.toThrow("INVALID_ARGUMENT");
    }

    // Expired member 10 and active member 11 MUST remain untouched
    expect(await cmd(["ZSCORE", zkey, "10"])).toBe("900");
    expect(await cmd(["ZSCORE", zkey, "11"])).toBe("2500");
    expect(await cmd(["ZCARD", zkey])).toBe(2);
    expect(await cmd(["KEYS", "pending_nominal:*"])).toEqual(["pending_nominal:150011"]);
  });

  test("never shrinks an existing longer ZSET TTL when allocating with a shorter ttl", async () => {
    const zkey = "active_codes:150000";
    const first = await evalLua(
      ALLOC_LUA_PATH,
      [zkey, "pending_nominal:"],
      ["ORD-LONG-TTL", 150000, 1000, 3600],
    );
    expect(first).toEqual([10, 150010, 4600]);
    const initialTtl = (await cmd(["TTL", zkey])) as number;
    expect(initialTtl).toBeGreaterThan(3590);

    const second = await evalLua(
      ALLOC_LUA_PATH,
      [zkey, "pending_nominal:"],
      ["ORD-SHORT-TTL", 150000, 1000, 60],
    );
    expect(second).toEqual([11, 150011, 1060]);
    const afterShortTtl = (await cmd(["TTL", zkey])) as number;
    expect(afterShortTtl).toBeGreaterThan(3590);
    const shortPendingTtl = (await cmd(["TTL", "pending_nominal:150011"])) as number;
    expect(shortPendingTtl).toBeGreaterThan(50);
    expect(shortPendingTtl).toBeLessThanOrEqual(60);
  });
});
