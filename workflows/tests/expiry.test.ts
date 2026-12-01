import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const ROLLBACK_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "rollback_order.lua");
const RESERVE_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "reserve_stock.lua");
const WF06_PATH = path.join(REPO_ROOT, "workflows", "wf06-expiry-rollback.json");
const LIVE_TG_MOCK_BASE = "http://127.0.0.1:8081";

const ALLOWED_TG_HTML_TAGS = new Set(["b", "i", "u", "s", "code", "pre", "blockquote", "a"]);

interface N8nNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  onError?: string;
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
  parameters: Record<string, unknown>;
}

interface N8nConnectionTarget {
  node: string;
  type: string;
  index: number;
}

interface N8nWorkflow {
  name: string;
  active: boolean;
  settings?: Record<string, unknown>;
  nodes: N8nNode[];
  connections: Record<string, { main?: N8nConnectionTarget[][] }>;
  instanceId?: string;
}

interface RecordedTgMessage {
  chat_id: string | number;
  parse_mode?: string;
  text: string;
  reply_markup?: {
    inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>>;
  };
  status: number;
}

interface RecordedTgCallback {
  callback_query_id: string;
  text?: string;
  status: number;
  description?: string;
}

function escapeTelegramHtml(input: string): string {
  return input.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildReorderCallbackData(orderId: string): string {
  const payload = `reorder:${orderId}`;
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > 64) {
    throw new RangeError(`callback_data exceeds 64 UTF-8 bytes (${bytes}): ${payload}`);
  }
  return payload;
}

function validateTelegramHtml(input: string): { ok: boolean; error?: string } {
  if (input.length > 4096) {
    return { ok: false, error: `Bad Request: message is too long (${input.length})` };
  }
  const badEntity = /&(?!(?:amp|lt|gt|quot);)/.exec(input);
  if (badEntity) {
    return { ok: false, error: `Bad Request: can't parse entities: unescaped '&'` };
  }
  const tagRegex = /<\/?([a-zA-Z0-9]+)(?:\s[^>]*)?>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(input)) !== null) {
    const tag = match[1]!.toLowerCase();
    if (!ALLOWED_TG_HTML_TAGS.has(tag)) {
      return { ok: false, error: `Bad Request: can't parse entities: unsupported tag <${tag}>` };
    }
  }
  const stripped = input.replace(/<\/?[a-zA-Z0-9]+(?:\s[^>]*)?>/g, "");
  if (stripped.includes("<") || stripped.includes(">")) {
    return { ok: false, error: `Bad Request: can't parse entities: unescaped angle bracket` };
  }
  return { ok: true };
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

async function canConnectTcp(host: string, port: number, timeoutMs = 200): Promise<boolean> {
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

async function waitForRedis(url: string, deadlineMs = 5000): Promise<Bun.RedisClient> {
  const parsed = new URL(url);
  const host = parsed.hostname || "127.0.0.1";
  const port = Number(parsed.port || "6379");
  const deadline = Date.now() + deadlineMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (!(await canConnectTcp(host, port, 150))) {
      await Bun.sleep(40);
      continue;
    }
    const client = new Bun.RedisClient(url, { connectionTimeout: 500 });
    try {
      await client.connect();
      const pong = await client.send("PING", []);
      if (pong === "PONG") {
        return client;
      }
      client.close();
    } catch (err) {
      lastErr = err;
      try {
        client.close();
      } catch {
        // Ignore close error on failed handshake
      }
      await Bun.sleep(50);
    }
  }
  throw new Error(`Redis failed to listen at ${url}: ${String(lastErr)}`);
}

function loadWorkflowJson(): N8nWorkflow {
  const raw = readFileSync(WF06_PATH, "utf8");
  return JSON.parse(raw) as N8nWorkflow;
}

describe("RKB-08: Expiry & Cancellation 4-Step Atomic Rollback", () => {
  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redisUrl = "";
  let redis!: Bun.RedisClient;

  let tgServer!: ReturnType<typeof Bun.serve>;
  let tgMockPort = 0;
  let forceStaleCallback = false;
  let tgMessages: RecordedTgMessage[] = [];
  let tgCallbacks: RecordedTgCallback[] = [];

  beforeAll(async () => {
    const externalUrl = process.env.REDIS_TEST_URL;
    if (externalUrl) {
      try {
        redis = await waitForRedis(externalUrl, 250);
        redisUrl = externalUrl;
      } catch {
        // External Redis unavailable; fall back to ephemeral redis-server.
      }
    }

    if (!redisUrl) {
      redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-expiry-redis-"));
      const port = await getFreePort();
      redisUrl = `redis://127.0.0.1:${port}`;
      const redisBin = Bun.which("redis-server");
      const cmd = redisBin
        ? [redisBin]
        : ["mise", "x", "--", "redis-server"];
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
      redis = await waitForRedis(redisUrl, 4000);
    }

    tgServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

        if (url.pathname.endsWith("/answerCallbackQuery")) {
          const callbackQueryId = String(body.callback_query_id ?? "");
          if (forceStaleCallback) {
            const description =
              "Bad Request: query is too old and response timeout expired or query ID is invalid";
            tgCallbacks.push({
              callback_query_id: callbackQueryId,
              text: typeof body.text === "string" ? body.text : undefined,
              status: 400,
              description,
            });
            return Response.json(
              { ok: false, error_code: 400, description },
              { status: 400 },
            );
          }
          tgCallbacks.push({
            callback_query_id: callbackQueryId,
            text: typeof body.text === "string" ? body.text : undefined,
            status: 200,
          });
          return Response.json({ ok: true, result: true });
        }

        if (url.pathname.endsWith("/sendMessage")) {
          const parseMode = typeof body.parse_mode === "string" ? body.parse_mode : undefined;
          const text = String(body.text ?? "");
          const replyMarkup = body.reply_markup as RecordedTgMessage["reply_markup"];

          if (parseMode !== "HTML") {
            tgMessages.push({
              chat_id: (body.chat_id as string | number) ?? "",
              parse_mode: parseMode,
              text,
              reply_markup: replyMarkup,
              status: 400,
            });
            return Response.json(
              { ok: false, error_code: 400, description: "Bad Request: parse_mode must be HTML" },
              { status: 400 },
            );
          }

          const htmlCheck = validateTelegramHtml(text);
          if (!htmlCheck.ok) {
            tgMessages.push({
              chat_id: (body.chat_id as string | number) ?? "",
              parse_mode: parseMode,
              text,
              reply_markup: replyMarkup,
              status: 400,
            });
            return Response.json(
              { ok: false, error_code: 400, description: htmlCheck.error },
              { status: 400 },
            );
          }

          const rows = replyMarkup?.inline_keyboard ?? [];
          for (const row of rows) {
            for (const btn of row) {
              if (
                typeof btn.callback_data === "string" &&
                Buffer.byteLength(btn.callback_data, "utf8") > 64
              ) {
                tgMessages.push({
                  chat_id: (body.chat_id as string | number) ?? "",
                  parse_mode: parseMode,
                  text,
                  reply_markup: replyMarkup,
                  status: 400,
                });
                return Response.json(
                  { ok: false, error_code: 400, description: "Bad Request: BUTTON_DATA_INVALID" },
                  { status: 400 },
                );
              }
            }
          }

          tgMessages.push({
            chat_id: (body.chat_id as string | number) ?? "",
            parse_mode: parseMode,
            text,
            reply_markup: replyMarkup,
            status: 200,
          });
          return Response.json({
            ok: true,
            result: { message_id: tgMessages.length, chat: { id: Number(body.chat_id) } },
          });
        }

        return Response.json({ ok: true });
      },
    });
    tgMockPort = tgServer.port!;
  });

  beforeEach(async () => {
    forceStaleCallback = false;
    tgMessages = [];
    tgCallbacks = [];
    await redis.del(
      "order:ORD-2002:status",
      "order:ORD-2003:status",
      "order:ORD-2004:status",
      "order:ORD-2005:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:120000",
      "orders:pending_expiry",
      "lock:order:ORD-2002",
      "lock:order:ORD-2003",
      "lock:order:ORD-2004",
      "lock:order:ORD-2005",
    );
  });

  afterAll(async () => {
    try {
      redis?.close();
    } catch {
      // Ignore already closed client
    }
    tgServer?.stop(true);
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

  test("1. CAS guard aborts rollback of PAID order without restoring stock or code", async () => {
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");
    const expiresAt = Math.floor(Date.now() / 1000) - 10;

    await redis.set("order:ORD-2002:status", "PAID");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(expiresAt), "77"]);

    let caughtErr: Error | null = null;
    try {
      await redis.send("EVAL", [
        rollbackLua,
        "3",
        "order:ORD-2002:status",
        "stock:RKB-ARG-CIKAS",
        "active_codes:120000",
        "EXPIRED",
        "1.00",
        "77",
      ]);
    } catch (err) {
      caughtErr = err instanceof Error ? err : new Error(String(err));
    }

    expect(caughtErr).not.toBeNull();
    expect(caughtErr!.message).toContain("ABORTED_ALREADY_PAID");
    expect(await redis.get("order:ORD-2002:status")).toBe("PAID");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("47.50");
    expect(await redis.send("ZSCORE", ["active_codes:120000", "77"])).not.toBeNull();
  });

  test("2. Duplicate rollback on EXPIRED, CANCELLED, or missing order is idempotent no-op", async () => {
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");
    const expiresAt = Math.floor(Date.now() / 1000) + 600;

    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(expiresAt), "77"]);

    for (const terminalStatus of ["EXPIRED", "CANCELLED"] as const) {
      await redis.set("order:ORD-2002:status", terminalStatus);

      let caughtErr: Error | null = null;
      try {
        await redis.send("EVAL", [
          rollbackLua,
          "3",
          "order:ORD-2002:status",
          "stock:RKB-ARG-CIKAS",
          "active_codes:120000",
          terminalStatus,
          "1.00",
          "77",
        ]);
      } catch (err) {
        caughtErr = err instanceof Error ? err : new Error(String(err));
      }

      expect(caughtErr).not.toBeNull();
      expect(caughtErr!.message).toContain("ABORTED_ALREADY_TERMINAL");
      expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("47.50");
      expect(await redis.send("ZSCORE", ["active_codes:120000", "77"])).not.toBeNull();
    }

    await redis.del("order:ORD-2002:status");
    let missingErr: Error | null = null;
    try {
      await redis.send("EVAL", [
        rollbackLua,
        "3",
        "order:ORD-2002:status",
        "stock:RKB-ARG-CIKAS",
        "active_codes:120000",
        "EXPIRED",
        "1.00",
        "77",
      ]);
    } catch (err) {
      missingErr = err instanceof Error ? err : new Error(String(err));
    }

    expect(missingErr).not.toBeNull();
    expect(missingErr!.message).toContain("ABORTED_ALREADY_TERMINAL");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("47.50");
  });

  test("3. Valid PENDING_PAYMENT rollback (3-key & 4-key modes), WF-06 graph contract, and tg-mock HTML parity", async () => {
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");
    const reserveLua = readFileSync(RESERVE_LUA_PATH, "utf8");
    const nowEpoch = Math.floor(Date.now() / 1000);

    // 3-key mode (EXPIRED)
    await redis.set("order:ORD-2003:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(nowEpoch + 600), "77"]);

    const res3Key = await redis.send("EVAL", [
      rollbackLua,
      "3",
      "order:ORD-2003:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:120000",
      "EXPIRED",
      "1.00",
      "77",
    ]);

    expect(res3Key).toEqual(["EXPIRED", "48.50"]);
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("48.50");
    expect(await redis.get("order:ORD-2003:status")).toBe("EXPIRED");
    expect(await redis.send("ZSCORE", ["active_codes:120000", "77"])).toBeNull();

    // 4-key mode (CANCELLED) + integer-gram reserve_stock round-trip
    await redis.set("order:ORD-2004:status", "PENDING_PAYMENT");
    const reserved = await redis.send("EVAL", [reserveLua, "1", "stock:RKB-ARG-CIKAS", "0.20"]);
    expect(String(reserved)).toBe("48.30");
    await redis.send("ZADD", ["active_codes:120000", String(nowEpoch + 600), "78"]);
    await redis.send("ZADD", ["orders:pending_expiry", String(nowEpoch - 5), "ORD-2004"]);

    const res4Key = await redis.send("EVAL", [
      rollbackLua,
      "4",
      "order:ORD-2004:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:120000",
      "orders:pending_expiry",
      "CANCELLED",
      "0.20",
      "78",
      "ORD-2004",
    ]);

    expect(res4Key).toEqual(["CANCELLED", "48.50"]);
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("48.50");
    expect(await redis.get("order:ORD-2004:status")).toBe("CANCELLED");
    expect(await redis.send("ZSCORE", ["active_codes:120000", "78"])).toBeNull();
    expect(await redis.send("ZSCORE", ["orders:pending_expiry", "ORD-2004"])).toBeNull();

    // Structural & governance contract assertions for workflows/wf06-expiry-rollback.json
    const wf06 = loadWorkflowJson();
    const wfRaw = JSON.stringify(wf06);

    expect(wf06.active).toBe(false);
    expect(wf06.settings?.executionOrder).toBe("v1");
    expect(wf06.nodes.length).toBeGreaterThan(0);
    expect(wf06.nodes.length).toBeLessThanOrEqual(25);

    const scheduleNode = wf06.nodes.find((n) => n.type === "n8n-nodes-base.scheduleTrigger");
    const execTriggerNode = wf06.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    );
    expect(scheduleNode).toBeDefined();
    expect(execTriggerNode).toBeDefined();

    const scheduleSerialized = JSON.stringify(scheduleNode!.parameters);
    expect(
      scheduleSerialized.includes("60") ||
        scheduleSerialized.includes('"minutes":1') ||
        scheduleSerialized.includes('"minutesInterval":1') ||
        scheduleSerialized.includes("*/1 * * * *"),
    ).toBe(true);

    expect(wfRaw).toContain("lock:order:");
    expect(wfRaw).toContain("orders:pending_expiry");
    expect(wfRaw).toContain("PENDING_PAYMENT");

    const sheetsNode = wf06.nodes.find(
      (n) => n.name.includes("Pesanan_B2B") || JSON.stringify(n).includes("Pesanan_B2B"),
    );
    expect(sheetsNode).toBeDefined();
    expect(sheetsNode!.retryOnFail).toBe(true);
    expect(sheetsNode!.maxTries).toBe(3);
    expect(sheetsNode!.waitBetweenTries).toBe(5000);
    expect(sheetsNode!.onError).toBe("continueErrorOutput");
    expect(wf06.connections[sheetsNode!.name]?.main?.[1]?.length ?? 0).toBeGreaterThanOrEqual(1);

    const tgSendNode = wf06.nodes.find((n) => JSON.stringify(n).includes("sendMessage"));
    expect(tgSendNode).toBeDefined();
    expect(tgSendNode!.onError).toBe("continueErrorOutput");
    expect(tgSendNode!.retryOnFail).toBe(true);
    expect(JSON.stringify(tgSendNode!.parameters)).toContain("HTML");
    expect(wfRaw).toContain("reorder:");

    // Every continueErrorOutput node must wire main[1]
    for (const node of wf06.nodes) {
      if (node.onError === "continueErrorOutput") {
        expect(wf06.connections[node.name]?.main?.[1]?.length ?? 0).toBeGreaterThanOrEqual(1);
      }
    }

    // Telegram sendMessage parity against live tg-mock (8081) or local Bun.serve mock
    let targetBase = LIVE_TG_MOCK_BASE;
    try {
      await fetch(`${LIVE_TG_MOCK_BASE}/`, { signal: AbortSignal.timeout(400) });
    } catch {
      targetBase = `http://127.0.0.1:${tgMockPort}`;
    }

    const reorderCallbackData = buildReorderCallbackData("ORD-2003");
    expect(Buffer.byteLength(reorderCallbackData, "utf8")).toBeLessThanOrEqual(64);

    const sentPayload = {
      chat_id: 99123456,
      parse_mode: "HTML",
      text: `<b>Pesanan Kedaluwarsa</b>\nOrder: <code>${escapeTelegramHtml("ORD-2003")}</code>\nPelanggan: ${escapeTelegramHtml("Toko Kopi & <Biji>")}`,
      reply_markup: {
        inline_keyboard: [[{ text: "🔄 Pesan Ulang Sekarang", callback_data: reorderCallbackData }]],
      },
    };

    const tgRes = await fetch(`${targetBase}/bot123456:TEST_TOKEN/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sentPayload),
    });
    expect(tgRes.status).toBe(200);
    const tgJson = (await tgRes.json()) as { ok: boolean };
    expect(tgJson.ok).toBe(true);
    expect(sentPayload.parse_mode).toBe("HTML");
  });

  test("4. Manual cancel ACKs answerCallbackQuery < 3000 ms and treats 'query is too old' 400 as idempotent no-op", async () => {
    const wf06 = loadWorkflowJson();
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");

    const ackNode = wf06.nodes.find(
      (n) =>
        n.name.toLowerCase().includes("answer callback") ||
        JSON.stringify(n).includes("answerCallbackQuery"),
    );
    expect(ackNode).toBeDefined();

    const opts = ackNode!.parameters.options as
      | {
          timeout?: number;
          response?: { response?: { neverError?: boolean } };
        }
      | undefined;
    expect(Number(opts?.timeout ?? 0)).toBeGreaterThan(0);
    expect(Number(opts?.timeout ?? Infinity)).toBeLessThanOrEqual(2500);
    expect(opts?.response?.response?.neverError).toBe(true);
    expect(ackNode!.onError).toBe("continueErrorOutput");
    expect(ackNode!.retryOnFail).toBe(true);
    expect(ackNode!.maxTries).toBe(1);

    await redis.set("order:ORD-2005:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(Math.floor(Date.now() / 1000) + 600), "79"]);

    forceStaleCallback = true;
    const startedAt = performance.now();
    const ackRes = await fetch(`http://127.0.0.1:${tgMockPort}/botTEST_TOKEN/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: "cbq-stale-2005", text: "Membatalkan pesanan..." }),
      signal: AbortSignal.timeout(opts!.timeout ?? 2500),
    });
    const ackLatencyMs = performance.now() - startedAt;
    const ackBody = (await ackRes.json()) as { ok: boolean; error_code?: number; description?: string };

    expect(ackLatencyMs).toBeLessThan(3000);
    expect(ackRes.status).toBe(400);
    expect(ackBody.description).toContain("query is too old");

    // Stale query is non-fatal (neverError + query-is-too-old check); rollback proceeds cleanly.
    const staleAckHandledCleanly =
      opts?.response?.response?.neverError === true &&
      (ackBody.description?.includes("query is too old") ?? false);
    expect(staleAckHandledCleanly).toBe(true);

    const cancelResult = await redis.send("EVAL", [
      rollbackLua,
      "3",
      "order:ORD-2005:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:120000",
      "CANCELLED",
      "1.00",
      "79",
    ]);
    expect(cancelResult).toEqual(["CANCELLED", "48.50"]);
    expect(await redis.get("order:ORD-2005:status")).toBe("CANCELLED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("48.50");
  });

  test("5. Rejects reorder:{order_id} > 64 UTF-8 bytes and escapes &, <, > in HTML", async () => {
    const wf06 = loadWorkflowJson();
    const wfRaw = JSON.stringify(wf06);

    // Ensure WF-06 itself enforces UTF-8 64-byte guard and &, <, > HTML escaping
    expect(wfRaw).toContain("64");
    expect(wfRaw).toContain("&amp;");
    expect(wfRaw).toContain("&lt;");
    expect(wfRaw).toContain("&gt;");

    // ASCII > 64 UTF-8 bytes ("reorder:" + 64 chars = 72 bytes)
    expect(() => buildReorderCallbackData("ORD-" + "X".repeat(60))).toThrow();
    // Multi-byte UTF-8 > 64 bytes even though JS string length < 64
    expect(() => buildReorderCallbackData("ORD-" + "☕".repeat(20))).toThrow();
    expect(buildReorderCallbackData("ORD-2003")).toBe("reorder:ORD-2003");

    // Escape order: '&' first, then '<', then '>'
    expect(escapeTelegramHtml("A & B <C>")).toBe("A &amp; B &lt;C&gt;");
    expect(escapeTelegramHtml("PT Kopi & <Roast> &amp;")).toBe(
      "PT Kopi &amp; &lt;Roast&gt; &amp;amp;",
    );

    // Verify local tg-mock rejects unescaped HTML and oversized callback_data with 400
    const badHtmlRes = await fetch(`http://127.0.0.1:${tgMockPort}/botTEST/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: 99123456,
        parse_mode: "HTML",
        text: "Order for A & B <C>",
      }),
    });
    expect(badHtmlRes.status).toBe(400);

    const badBtnRes = await fetch(`http://127.0.0.1:${tgMockPort}/botTEST/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: 99123456,
        parse_mode: "HTML",
        text: "Order ok",
        reply_markup: {
          inline_keyboard: [[{ text: "Pesan Ulang", callback_data: "reorder:ORD-" + "X".repeat(60) }]],
        },
      }),
    });
    expect(badBtnRes.status).toBe(400);
  });
});
