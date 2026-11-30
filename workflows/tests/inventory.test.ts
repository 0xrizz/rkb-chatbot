import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const RESERVE_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "reserve_stock.lua");

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`.trim();

const ALLOCATE_CODE_LUA = `
local zkey = KEYS[1]
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

redis.call("ZREMRANGEBYSCORE", zkey, "-inf", now)
local expires_at = now + ttl

for code = 10, 99 do
  local member = tostring(code)
  if not redis.call("ZSCORE", zkey, member) then
    redis.call("ZADD", zkey, expires_at, member)
    return code
  end
end

for code = 100, 999 do
  local member = tostring(code)
  if not redis.call("ZSCORE", zkey, member) then
    redis.call("ZADD", zkey, expires_at, member)
    return code
  end
end

return { err = "PAYMENT_CODE_EXHAUSTED" }
`.trim();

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
  port: number,
  args: readonly (string | number)[],
  timeoutMs = 2000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let acc = Buffer.alloc(0);
    const socket = net.createConnection({ host: "127.0.0.1", port });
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

async function waitForRedis(port: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const pong = await redisCommand(port, ["PING"], 300);
      if (pong === "PONG") return;
    } catch {
      await Bun.sleep(50);
    }
  }
  throw new Error(`Redis failed to listen on port ${port}`);
}

// ---------------------------------------------------------------------------
// Checkout Reservation Domain Types & Local Redis/Sheets Seams (TECH-005)
// ---------------------------------------------------------------------------

type ReservationErrorCode =
  | "SKU_NOT_FOUND"
  | "MIN_ORDER_0_1_KG"
  | "INSUFFICIENT_STOCK"
  | "LOCK_CONTENTION"
  | "INVALID_NUMBER";

interface ReservedItem {
  readonly sku: string;
  readonly deductedKg: string;
  readonly remainingKg: string;
}

interface InventoryReservationResult {
  readonly orderId: string;
  readonly status: "PENDING_PAYMENT" | "REJECTED";
  readonly uniqueCode?: number;
  readonly expiresAtEpoch?: number;
  readonly reservedItems?: readonly ReservedItem[];
  readonly errorCode?: ReservationErrorCode;
}

interface PesananB2bWriteRecord {
  readonly orderId: string;
  readonly status: "PENDING_PAYMENT";
  readonly subtotalIdr: number;
  readonly uniqueCode: number;
  readonly expiresAtEpoch: number;
  readonly reservedItems: readonly ReservedItem[];
}

class MockPesananB2bClient {
  readonly writes: PesananB2bWriteRecord[] = [];

  appendPendingPayment(record: PesananB2bWriteRecord): void {
    this.writes.push(record);
  }
}

interface ScriptCache {
  reserveSha?: string;
  releaseSha?: string;
  allocateCodeSha?: string;
  reserveEvalShaAttempts: number;
  reserveScriptLoadCount: number;
}

function sha1Hex(source: string): string {
  return createHash("sha1").update(source, "utf8").digest("hex");
}

function readReserveLuaSource(): string {
  return readFileSync(RESERVE_LUA_PATH, "utf8");
}

async function evalShaWithNoscriptRetry(
  port: number,
  source: string,
  keys: readonly string[],
  args: readonly (string | number)[],
  getSha: () => string | undefined,
  setSha: (sha: string) => void,
  metrics?: { onAttempt?: () => void; onLoad?: () => void },
): Promise<unknown> {
  let sha = getSha();
  if (!sha) {
    sha = sha1Hex(source);
    setSha(sha);
  }

  metrics?.onAttempt?.();
  try {
    return await redisCommand(port, ["EVALSHA", sha, keys.length, ...keys, ...args]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("NOSCRIPT")) {
      throw err;
    }
    const loaded = (await redisCommand(port, ["SCRIPT", "LOAD", source])) as string;
    metrics?.onLoad?.();
    setSha(loaded);
    metrics?.onAttempt?.();
    return await redisCommand(port, ["EVALSHA", loaded, keys.length, ...keys, ...args]);
  }
}

async function releaseLockWithToken(
  port: number,
  cache: ScriptCache,
  lockKey: string,
  ownerToken: string,
): Promise<number> {
  const res = await evalShaWithNoscriptRetry(
    port,
    RELEASE_LOCK_LUA,
    [lockKey],
    [ownerToken],
    () => cache.releaseSha,
    (sha) => {
      cache.releaseSha = sha;
    },
  );
  return Number(res);
}

function toGrams(kgStr: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/.test(kgStr)) {
    throw new Error("INVALID_NUMBER");
  }
  const n = Number(kgStr);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error("INVALID_NUMBER");
  }
  return Math.floor(n * 1000 + 0.5);
}

function aggregateAndSortItems(
  items: ReadonlyArray<{ sku: string; qtyKg: string }>,
): Array<{ sku: string; qtyKg: string }> {
  if (items.length === 0) {
    throw new Error("INVALID_NUMBER");
  }
  const bySkuGrams = new Map<string, number>();
  for (const item of items) {
    const g = toGrams(item.qtyKg);
    bySkuGrams.set(item.sku, (bySkuGrams.get(item.sku) ?? 0) + g);
  }
  const sortedSkus = [...bySkuGrams.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sortedSkus.map((sku) => ({
    sku,
    qtyKg: (bySkuGrams.get(sku)! / 1000).toFixed(2),
  }));
}

function mapLuaErrorToCode(msg: string): ReservationErrorCode {
  if (msg.includes("MIN_ORDER_0_1_KG")) return "MIN_ORDER_0_1_KG";
  if (msg.includes("SKU_NOT_FOUND")) return "SKU_NOT_FOUND";
  if (msg.includes("INSUFFICIENT_STOCK")) return "INSUFFICIENT_STOCK";
  if (msg.includes("INVALID_NUMBER")) return "INVALID_NUMBER";
  throw new Error(`Unexpected Lua error: ${msg}`);
}

async function executeCheckoutReservation(options: {
  redisPort: number;
  scriptCache: ScriptCache;
  orderId: string;
  items: ReadonlyArray<{ sku: string; qtyKg: string }>;
  subtotalIdr: number;
  nowEpochSeconds: number;
  sheetsClient: MockPesananB2bClient;
  orderRetryBudgetMs?: number;
  jitterMs?: () => number;
  onLockAcquire?: (lockKey: string, pxMs: number) => void;
}): Promise<{ result: InventoryReservationResult; orderLockAttempts: number }> {
  const {
    redisPort,
    scriptCache,
    orderId,
    items,
    subtotalIdr,
    nowEpochSeconds,
    sheetsClient,
    orderRetryBudgetMs = 500,
    jitterMs = () => 50 + Math.floor(Math.random() * 51),
    onLockAcquire,
  } = options;

  let sortedItems: Array<{ sku: string; qtyKg: string }>;
  try {
    sortedItems = aggregateAndSortItems(items);
  } catch {
    return {
      result: { orderId, status: "REJECTED", errorCode: "INVALID_NUMBER" },
      orderLockAttempts: 0,
    };
  }

  const orderLockKey = `lock:order:${orderId}`;
  const orderToken = randomUUID();
  const deadline = Date.now() + orderRetryBudgetMs;
  let orderLockAttempts = 0;
  let orderLocked = false;

  while (true) {
    orderLockAttempts += 1;
    onLockAcquire?.(orderLockKey, 10000);
    const setRes = await redisCommand(redisPort, [
      "SET",
      orderLockKey,
      orderToken,
      "NX",
      "PX",
      10000,
    ]);
    if (setRes === "OK") {
      orderLocked = true;
      break;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    const waitMs = Math.min(jitterMs(), remainingMs);
    if (waitMs > 0) {
      await Bun.sleep(waitMs);
    }
  }

  if (!orderLocked) {
    return {
      result: { orderId, status: "REJECTED", errorCode: "LOCK_CONTENTION" },
      orderLockAttempts,
    };
  }

  const acquiredSkuLocks: Array<{ key: string; token: string }> = [];
  try {
    for (const item of sortedItems) {
      const skuLockKey = `lock:inventory:${item.sku}`;
      const skuToken = randomUUID();
      onLockAcquire?.(skuLockKey, 5000);
      const skuLockRes = await redisCommand(redisPort, [
        "SET",
        skuLockKey,
        skuToken,
        "NX",
        "PX",
        5000,
      ]);
      if (skuLockRes !== "OK") {
        return {
          result: { orderId, status: "REJECTED", errorCode: "LOCK_CONTENTION" },
          orderLockAttempts,
        };
      }
      acquiredSkuLocks.push({ key: skuLockKey, token: skuToken });
    }

    const reserveSource = readReserveLuaSource();
    const keys = sortedItems.map((i) => `stock:${i.sku}`);
    const args = sortedItems.map((i) => i.qtyKg);

    let remainingBalances: string[];
    try {
      const rawReply = await evalShaWithNoscriptRetry(
        redisPort,
        reserveSource,
        keys,
        args,
        () => scriptCache.reserveSha,
        (sha) => {
          scriptCache.reserveSha = sha;
        },
        {
          onAttempt: () => {
            scriptCache.reserveEvalShaAttempts += 1;
          },
          onLoad: () => {
            scriptCache.reserveScriptLoadCount += 1;
          },
        },
      );
      remainingBalances = (rawReply as unknown[]).map((v) => String(v));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        result: { orderId, status: "REJECTED", errorCode: mapLuaErrorToCode(msg) },
        orderLockAttempts,
      };
    }

    const uniqueCodeRaw = await evalShaWithNoscriptRetry(
      redisPort,
      ALLOCATE_CODE_LUA,
      [`active_codes:${subtotalIdr}`],
      [nowEpochSeconds, 1800],
      () => scriptCache.allocateCodeSha,
      (sha) => {
        scriptCache.allocateCodeSha = sha;
      },
    );
    const uniqueCode = Number(uniqueCodeRaw);
    const expiresAtEpoch = nowEpochSeconds + 1800;

    await redisCommand(redisPort, ["ZADD", "orders:pending_expiry", expiresAtEpoch, orderId]);
    await redisCommand(redisPort, [
      "SET",
      `order:${orderId}:status`,
      "PENDING_PAYMENT",
      "EX",
      86400,
    ]);

    const reservedItems: ReservedItem[] = sortedItems.map((item, idx) => ({
      sku: item.sku,
      deductedKg: item.qtyKg,
      remainingKg: remainingBalances[idx]!,
    }));

    sheetsClient.appendPendingPayment({
      orderId,
      status: "PENDING_PAYMENT",
      subtotalIdr,
      uniqueCode,
      expiresAtEpoch,
      reservedItems,
    });

    return {
      result: {
        orderId,
        status: "PENDING_PAYMENT",
        uniqueCode,
        expiresAtEpoch,
        reservedItems,
      },
      orderLockAttempts,
    };
  } finally {
    for (const lock of acquiredSkuLocks.reverse()) {
      await releaseLockWithToken(redisPort, scriptCache, lock.key, lock.token);
    }
    await releaseLockWithToken(redisPort, scriptCache, orderLockKey, orderToken);
  }
}

// ---------------------------------------------------------------------------
// L1 / L3 Ephemeral Redis 7.2 Test Suite
// ---------------------------------------------------------------------------

describe("BC2 Inventory Reservation, Decimal-kg Lua CAS & Sorted Mutexes (RKB-06)", () => {
  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redisPort = 0;
  let scriptCache: ScriptCache;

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
    try {
      redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-inventory-redis-"));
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
      await waitForRedis(redisPort);
    } catch (err) {
      await cleanupResources();
      throw err;
    }
  });

  afterAll(async () => {
    await cleanupResources();
  });

  beforeEach(async () => {
    await redisCommand(redisPort, ["FLUSHALL"]);
    await redisCommand(redisPort, ["SCRIPT", "FLUSH"]);
    scriptCache = {
      reserveEvalShaAttempts: 0,
      reserveScriptLoadCount: 0,
    };
  });

  test("EVALSHA recovers once via SCRIPT LOAD after SCRIPT FLUSH (NOSCRIPT)", async () => {
    const source = readReserveLuaSource();
    const loadedSha = (await redisCommand(redisPort, ["SCRIPT", "LOAD", source])) as string;
    scriptCache.reserveSha = loadedSha;
    await redisCommand(redisPort, ["SCRIPT", "FLUSH"]);

    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-CIKAS", "48.50"]);
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-TAPAI", "10.00"]);

    const firstReply = await evalShaWithNoscriptRetry(
      redisPort,
      source,
      ["stock:RKB-ARG-CIKAS", "stock:RKB-ARG-TAPAI"],
      ["0.2", "1.0"],
      () => scriptCache.reserveSha,
      (sha) => {
        scriptCache.reserveSha = sha;
      },
      {
        onAttempt: () => {
          scriptCache.reserveEvalShaAttempts += 1;
        },
        onLoad: () => {
          scriptCache.reserveScriptLoadCount += 1;
        },
      },
    );

    expect(firstReply).toEqual(["48.30", "9.00"]);
    expect(scriptCache.reserveScriptLoadCount).toBe(1);
    expect(scriptCache.reserveEvalShaAttempts).toBe(2);

    const secondReply = await evalShaWithNoscriptRetry(
      redisPort,
      source,
      ["stock:RKB-ARG-CIKAS"],
      ["0.1"],
      () => scriptCache.reserveSha,
      (sha) => {
        scriptCache.reserveSha = sha;
      },
      {
        onAttempt: () => {
          scriptCache.reserveEvalShaAttempts += 1;
        },
        onLoad: () => {
          scriptCache.reserveScriptLoadCount += 1;
        },
      },
    );

    expect(secondReply).toEqual(["48.20"]);
    expect(scriptCache.reserveScriptLoadCount).toBe(1);
    expect(scriptCache.reserveEvalShaAttempts).toBe(3);
  });

  test("reserve_stock.lua guards duplicate KEYS and malformed ARGV/empty KEYS without mutation", async () => {
    const source = readReserveLuaSource();
    await redisCommand(redisPort, ["SET", "stock:RKB-ROB-TAPAI", "1.00"]);

    await expect(
      evalShaWithNoscriptRetry(
        redisPort,
        source,
        ["stock:RKB-ROB-TAPAI", "stock:RKB-ROB-TAPAI"],
        ["0.6", "0.6"],
        () => scriptCache.reserveSha,
        (sha) => {
          scriptCache.reserveSha = sha;
        },
      ),
    ).rejects.toThrow("INSUFFICIENT_STOCK");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ROB-TAPAI"])).toBe("1.00");

    const dupOk = await evalShaWithNoscriptRetry(
      redisPort,
      source,
      ["stock:RKB-ROB-TAPAI", "stock:RKB-ROB-TAPAI"],
      ["0.4", "0.3"],
      () => scriptCache.reserveSha,
      (sha) => {
        scriptCache.reserveSha = sha;
      },
    );
    expect(dupOk).toEqual(["0.60", "0.30"]);
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ROB-TAPAI"])).toBe("0.30");

    await expect(
      evalShaWithNoscriptRetry(
        redisPort,
        source,
        [],
        [],
        () => scriptCache.reserveSha,
        (sha) => {
          scriptCache.reserveSha = sha;
        },
      ),
    ).rejects.toThrow("INVALID_NUMBER");

    await expect(
      evalShaWithNoscriptRetry(
        redisPort,
        source,
        ["stock:RKB-ROB-TAPAI"],
        ["0.1", "0.1"],
        () => scriptCache.reserveSha,
        (sha) => {
          scriptCache.reserveSha = sha;
        },
      ),
    ).rejects.toThrow("INVALID_NUMBER");

    for (const badQty of ["abc", "", "-0.2", "nan", "inf"]) {
      await expect(
        evalShaWithNoscriptRetry(
          redisPort,
          source,
          ["stock:RKB-ROB-TAPAI"],
          [badQty],
          () => scriptCache.reserveSha,
          (sha) => {
            scriptCache.reserveSha = sha;
          },
        ),
      ).rejects.toThrow("INVALID_NUMBER");
    }
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ROB-TAPAI"])).toBe("0.30");
  });

  test("rejects >2 decimal place kg inputs in reserve_stock.lua and toGrams without mutation or drift", async () => {
    const source = readReserveLuaSource();
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-CIKAS", "1.00"]);
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-TAPAI", "0.10"]);
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-WINEY", "1.005"]);

    for (const subCentiQty of ["0.0996", "0.104", "0.105", "0.115"]) {
      await expect(
        evalShaWithNoscriptRetry(
          redisPort,
          source,
          ["stock:RKB-ARG-CIKAS"],
          [subCentiQty],
          () => scriptCache.reserveSha,
          (sha) => {
            scriptCache.reserveSha = sha;
          },
        ),
      ).rejects.toThrow("INVALID_NUMBER");
      expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-CIKAS"])).toBe("1.00");
    }

    await expect(
      evalShaWithNoscriptRetry(
        redisPort,
        source,
        ["stock:RKB-ARG-TAPAI"],
        ["0.1004"],
        () => scriptCache.reserveSha,
        (sha) => {
          scriptCache.reserveSha = sha;
        },
      ),
    ).rejects.toThrow("INVALID_NUMBER");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-TAPAI"])).toBe("0.10");

    await expect(
      evalShaWithNoscriptRetry(
        redisPort,
        source,
        ["stock:RKB-ARG-WINEY"],
        ["0.10"],
        () => scriptCache.reserveSha,
        (sha) => {
          scriptCache.reserveSha = sha;
        },
      ),
    ).rejects.toThrow("INVALID_NUMBER");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-WINEY"])).toBe("1.005");

    const sheetsClient = new MockPesananB2bClient();
    const nowEpoch = 1731760000;

    for (const [idx, subCentiQty] of ["0.0996", "0.104", "0.105", "0.115"].entries()) {
      const outcome = await executeCheckoutReservation({
        redisPort,
        scriptCache,
        orderId: `ORD-SUBCENTI-A-${idx}`,
        items: [{ sku: "RKB-ARG-CIKAS", qtyKg: subCentiQty }],
        subtotalIdr: 50000,
        nowEpochSeconds: nowEpoch,
        sheetsClient,
      });
      expect(outcome.result).toEqual({
        orderId: `ORD-SUBCENTI-A-${idx}`,
        status: "REJECTED",
        errorCode: "INVALID_NUMBER",
      });
      expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-CIKAS"])).toBe("1.00");
    }

    const edgeCaseOutcome = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-SUBCENTI-B-0",
      items: [{ sku: "RKB-ARG-TAPAI", qtyKg: "0.1004" }],
      subtotalIdr: 50000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
    });
    expect(edgeCaseOutcome.result).toEqual({
      orderId: "ORD-SUBCENTI-B-0",
      status: "REJECTED",
      errorCode: "INVALID_NUMBER",
    });
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-TAPAI"])).toBe("0.10");
    expect(sheetsClient.writes).toHaveLength(0);
  });

  test("acquires sorted lock:inventory:{sku} before reserve_stock.lua and commits Pesanan_B2B once", async () => {
    await redisCommand(redisPort, ["SET", "stock:RKB-DRP-ASSORT", "5.00"]);
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-CIKAS", "48.50"]);

    const sheetsClient = new MockPesananB2bClient();
    const lockEvents: Array<{ key: string; pxMs: number }> = [];
    const nowEpoch = 1731760000;

    const { result } = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-1001",
      items: [
        { sku: "RKB-DRP-ASSORT", qtyKg: "0.1" },
        { sku: "RKB-ARG-CIKAS", qtyKg: "0.2" },
      ],
      subtotalIdr: 125000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
      onLockAcquire: (key, pxMs) => lockEvents.push({ key, pxMs }),
    });

    expect(lockEvents).toEqual([
      { key: "lock:order:ORD-1001", pxMs: 10000 },
      { key: "lock:inventory:RKB-ARG-CIKAS", pxMs: 5000 },
      { key: "lock:inventory:RKB-DRP-ASSORT", pxMs: 5000 },
    ]);

    expect(result.status).toBe("PENDING_PAYMENT");
    expect(result.uniqueCode).toBeGreaterThanOrEqual(10);
    expect(result.uniqueCode).toBeLessThanOrEqual(99);
    expect(result.expiresAtEpoch).toBe(nowEpoch + 1800);
    expect(result.reservedItems).toEqual([
      { sku: "RKB-ARG-CIKAS", deductedKg: "0.20", remainingKg: "48.30" },
      { sku: "RKB-DRP-ASSORT", deductedKg: "0.10", remainingKg: "4.90" },
    ]);

    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-CIKAS"])).toBe("48.30");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-DRP-ASSORT"])).toBe("4.90");
    expect(await redisCommand(redisPort, ["GET", "order:ORD-1001:status"])).toBe("PENDING_PAYMENT");
    const statusTtl = Number(await redisCommand(redisPort, ["TTL", "order:ORD-1001:status"]));
    expect(statusTtl).toBeGreaterThan(0);
    expect(statusTtl).toBeLessThanOrEqual(86400);

    expect(await redisCommand(redisPort, ["ZSCORE", "orders:pending_expiry", "ORD-1001"])).toBe(
      String(nowEpoch + 1800),
    );
    expect(
      await redisCommand(redisPort, ["ZSCORE", "active_codes:125000", String(result.uniqueCode)]),
    ).toBe(String(nowEpoch + 1800));

    expect(sheetsClient.writes).toHaveLength(1);
    expect(sheetsClient.writes[0]?.status).toBe("PENDING_PAYMENT");
    expect(sheetsClient.writes[0]?.orderId).toBe("ORD-1001");

    expect(await redisCommand(redisPort, ["GET", "lock:order:ORD-1001"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "lock:inventory:RKB-ARG-CIKAS"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "lock:inventory:RKB-DRP-ASSORT"])).toBeNull();
  });

  test("lock:order:{order_id} retries with 50-100ms jitter within 500ms budget and rejects on persistent contention", async () => {
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-WINEY", "12.00"]);
    const sheetsClient = new MockPesananB2bClient();
    const nowEpoch = 1731760000;

    await redisCommand(redisPort, ["SET", "lock:order:ORD-RETRY-1", "holder-token", "NX", "PX", 180]);
    const retryOutcome = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-RETRY-1",
      items: [{ sku: "RKB-ARG-WINEY", qtyKg: "1.0" }],
      subtotalIdr: 180000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
    });

    expect(retryOutcome.orderLockAttempts).toBeGreaterThanOrEqual(2);
    expect(retryOutcome.result.status).toBe("PENDING_PAYMENT");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-WINEY"])).toBe("11.00");
    expect(sheetsClient.writes).toHaveLength(1);

    await redisCommand(redisPort, [
      "SET",
      "lock:order:ORD-CONTEND-1",
      "active-holder-token",
      "NX",
      "PX",
      10000,
    ]);
    const contendStartedAt = performance.now();
    const contendOutcome = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-CONTEND-1",
      items: [{ sku: "RKB-ARG-WINEY", qtyKg: "1.0" }],
      subtotalIdr: 180000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
    });
    const contendElapsedMs = performance.now() - contendStartedAt;

    expect(contendElapsedMs).toBeGreaterThanOrEqual(450);
    expect(contendElapsedMs).toBeLessThan(1200);
    expect(contendOutcome.orderLockAttempts).toBeGreaterThanOrEqual(5);
    expect(contendOutcome.result).toEqual({
      orderId: "ORD-CONTEND-1",
      status: "REJECTED",
      errorCode: "LOCK_CONTENTION",
    });
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-WINEY"])).toBe("11.00");
    expect(await redisCommand(redisPort, ["ZSCORE", "orders:pending_expiry", "ORD-CONTEND-1"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "lock:order:ORD-CONTEND-1"])).toBe(
      "active-holder-token",
    );
    expect(sheetsClient.writes).toHaveLength(1);
  });

  test("aborts with zero Pesanan_B2B writes on INSUFFICIENT_STOCK, MIN_ORDER_0_1_KG, SKU_NOT_FOUND, and SKU lock contention", async () => {
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-CIKAS", "48.50"]);
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-HONEY", "0.50"]);
    await redisCommand(redisPort, ["SET", "stock:RKB-DRP-ASSORT", "5.00"]);

    const sheetsClient = new MockPesananB2bClient();
    const nowEpoch = 1731760000;

    const insufficient = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-FAIL-INSUFF",
      items: [
        { sku: "RKB-ARG-CIKAS", qtyKg: "1.0" },
        { sku: "RKB-ARG-HONEY", qtyKg: "1.0" },
      ],
      subtotalIdr: 200000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
    });
    expect(insufficient.result).toEqual({
      orderId: "ORD-FAIL-INSUFF",
      status: "REJECTED",
      errorCode: "INSUFFICIENT_STOCK",
    });
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-CIKAS"])).toBe("48.50");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-HONEY"])).toBe("0.50");
    expect(sheetsClient.writes).toHaveLength(0);

    const subMin = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-FAIL-MIN",
      items: [{ sku: "RKB-ARG-CIKAS", qtyKg: "0.05" }],
      subtotalIdr: 20000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
    });
    expect(subMin.result.errorCode).toBe("MIN_ORDER_0_1_KG");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-CIKAS"])).toBe("48.50");
    expect(sheetsClient.writes).toHaveLength(0);

    const missingSku = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-FAIL-MISSING",
      items: [{ sku: "RKB-UNKNOWN-SKU", qtyKg: "1.0" }],
      subtotalIdr: 90000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
    });
    expect(missingSku.result.errorCode).toBe("SKU_NOT_FOUND");
    expect(sheetsClient.writes).toHaveLength(0);

    await redisCommand(redisPort, [
      "SET",
      "lock:inventory:RKB-DRP-ASSORT",
      "other-worker-token",
      "NX",
      "PX",
      5000,
    ]);
    const skuContention = await executeCheckoutReservation({
      redisPort,
      scriptCache,
      orderId: "ORD-FAIL-SKULOCK",
      items: [
        { sku: "RKB-DRP-ASSORT", qtyKg: "0.1" },
        { sku: "RKB-ARG-CIKAS", qtyKg: "0.2" },
      ],
      subtotalIdr: 125000,
      nowEpochSeconds: nowEpoch,
      sheetsClient,
    });
    expect(skuContention.result.errorCode).toBe("LOCK_CONTENTION");
    expect(await redisCommand(redisPort, ["GET", "lock:order:ORD-FAIL-SKULOCK"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "lock:inventory:RKB-ARG-CIKAS"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "lock:inventory:RKB-DRP-ASSORT"])).toBe(
      "other-worker-token",
    );
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-CIKAS"])).toBe("48.50");
    expect(sheetsClient.writes).toHaveLength(0);
  });

  test("stale owner token cannot release another owner's lock after real TTL expiry for both lock:order and lock:inventory", async () => {
    const orderKey = "lock:order:ORD-TTL-1";
    const skuKey = "lock:inventory:RKB-ARG-FWASH";

    expect(await redisCommand(redisPort, ["SET", orderKey, "stale-owner-token", "NX", "PX", 80])).toBe(
      "OK",
    );
    expect(await redisCommand(redisPort, ["SET", skuKey, "stale-owner-token", "NX", "PX", 80])).toBe(
      "OK",
    );

    await Bun.sleep(130);

    expect(await redisCommand(redisPort, ["GET", orderKey])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", skuKey])).toBeNull();

    expect(
      await redisCommand(redisPort, ["SET", orderKey, "new-owner-token", "NX", "PX", 10000]),
    ).toBe("OK");
    expect(await redisCommand(redisPort, ["SET", skuKey, "new-owner-token", "NX", "PX", 5000])).toBe(
      "OK",
    );

    expect(await releaseLockWithToken(redisPort, scriptCache, orderKey, "stale-owner-token")).toBe(
      0,
    );
    expect(await releaseLockWithToken(redisPort, scriptCache, skuKey, "stale-owner-token")).toBe(0);

    expect(await redisCommand(redisPort, ["GET", orderKey])).toBe("new-owner-token");
    expect(await redisCommand(redisPort, ["GET", skuKey])).toBe("new-owner-token");

    expect(await releaseLockWithToken(redisPort, scriptCache, orderKey, "new-owner-token")).toBe(1);
    expect(await releaseLockWithToken(redisPort, scriptCache, skuKey, "new-owner-token")).toBe(1);

    expect(await redisCommand(redisPort, ["GET", orderKey])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", skuKey])).toBeNull();
  });

  test("concurrent multi-SKU checkouts with opposite cart order avoid deadlock and active_codes overflows to 100..999", async () => {
    await redisCommand(redisPort, ["SET", "stock:RKB-ARG-CIKAS", "1.00"]);
    await redisCommand(redisPort, ["SET", "stock:RKB-BLD-RENGG", "1.00"]);

    const sheetsClient = new MockPesananB2bClient();
    const nowEpoch = 1731760000;

    const [resA, resB] = await Promise.all([
      executeCheckoutReservation({
        redisPort,
        scriptCache,
        orderId: "ORD-CONC-A",
        items: [
          { sku: "RKB-BLD-RENGG", qtyKg: "0.6" },
          { sku: "RKB-ARG-CIKAS", qtyKg: "0.6" },
        ],
        subtotalIdr: 300000,
        nowEpochSeconds: nowEpoch,
        sheetsClient,
      }),
      executeCheckoutReservation({
        redisPort,
        scriptCache,
        orderId: "ORD-CONC-B",
        items: [
          { sku: "RKB-ARG-CIKAS", qtyKg: "0.6" },
          { sku: "RKB-BLD-RENGG", qtyKg: "0.6" },
        ],
        subtotalIdr: 300000,
        nowEpochSeconds: nowEpoch,
        sheetsClient,
      }),
    ]);

    const outcomes = [resA.result.status, resB.result.status].sort();
    expect(outcomes).toEqual(["PENDING_PAYMENT", "REJECTED"]);
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-ARG-CIKAS"])).toBe("0.40");
    expect(await redisCommand(redisPort, ["GET", "stock:RKB-BLD-RENGG"])).toBe("0.40");
    expect(sheetsClient.writes).toHaveLength(1);

    const zaddArgs: Array<string | number> = ["ZADD", "active_codes:150000"];
    for (let code = 10; code <= 99; code += 1) {
      zaddArgs.push(code === 12 ? nowEpoch - 5 : nowEpoch + 1800, String(code));
    }
    await redisCommand(redisPort, zaddArgs);

    const reclaimedCode = Number(
      await evalShaWithNoscriptRetry(
        redisPort,
        ALLOCATE_CODE_LUA,
        ["active_codes:150000"],
        [nowEpoch, 1800],
        () => scriptCache.allocateCodeSha,
        (sha) => {
          scriptCache.allocateCodeSha = sha;
        },
      ),
    );
    expect(reclaimedCode).toBe(12);

    const fallbackCode = Number(
      await evalShaWithNoscriptRetry(
        redisPort,
        ALLOCATE_CODE_LUA,
        ["active_codes:150000"],
        [nowEpoch, 1800],
        () => scriptCache.allocateCodeSha,
        (sha) => {
          scriptCache.allocateCodeSha = sha;
        },
      ),
    );
    expect(fallbackCode).toBe(100);
  });
});
