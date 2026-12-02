import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const nodeRequire = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF07_PATH = path.join(REPO_ROOT, "workflows", "wf07-checkout.json");
const LUA_DIR = path.join(REPO_ROOT, "scripts", "lua");

interface N8nNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  alwaysOutputData?: boolean;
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

interface WorkflowItem {
  json: Record<string, unknown>;
  pairedItem?: { item: number } | number;
}

interface RecordedTgMessage {
  chat_id: string | number;
  parse_mode?: string;
  text: string;
  status: number;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to acquire free port"));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function canConnectTcp(host: string, port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function waitForRedis(url: string, timeoutMs: number): Promise<Bun.RedisClient> {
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
    const client = new Bun.RedisClient(url, { connectionTimeout: 500 });
    try {
      await client.connect();
      const pong = await client.send("PING", []);
      if (pong === "PONG") return client;
      client.close();
    } catch (err) {
      lastErr = err;
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    await Bun.sleep(40);
  }
  throw new Error(`Redis not ready within ${timeoutMs}ms: ${String(lastErr)}`);
}

function loadWorkflow(): N8nWorkflow {
  return JSON.parse(readFileSync(WF07_PATH, "utf8")) as N8nWorkflow;
}

function evalN8nExpr(
  raw: unknown,
  items: WorkflowItem[],
  itemIndex: number,
  envVars: Record<string, string>,
): unknown {
  if (typeof raw !== "string") return raw;
  if (!raw.startsWith("=")) return raw;
  const expr = raw.slice(1).trim();
  const clean = expr.startsWith("{{") && expr.endsWith("}}") ? expr.slice(2, -2).trim() : expr;
  const $json = items[itemIndex]?.json ?? {};
  const fn = new Function("$json", "$env", `return (${clean});`);
  return fn($json, envVars);
}

function evalIfNode(
  node: N8nNode,
  items: WorkflowItem[],
  itemIndex: number,
  envVars: Record<string, string>,
): boolean {
  const params = node.parameters as {
    conditions?: {
      combinator?: string;
      conditions?: Array<{
        leftValue?: unknown;
        rightValue?: unknown;
        operator?: { type?: string; operation?: string };
      }>;
    };
  };
  const group = params.conditions;
  const list = group?.conditions ?? [];
  const combinator = group?.combinator ?? "and";

  const results = list.map((c) => {
    const left = evalN8nExpr(c.leftValue, items, itemIndex, envVars);
    const right = evalN8nExpr(c.rightValue, items, itemIndex, envVars);
    const opType = c.operator?.type ?? "boolean";
    const op = c.operator?.operation ?? "equals";
    if (opType === "boolean" && op === "true") return left === true;
    if (opType === "boolean" && op === "false") return left === false;
    if (op === "equals") return left === right;
    if (op === "notEquals") return left !== right;
    throw new Error(`Unsupported IF operator: ${opType}.${op}`);
  });

  return combinator === "or" ? results.some(Boolean) : results.every(Boolean);
}

async function runWf07(
  wf: N8nWorkflow,
  input: Record<string, unknown>,
  envVars: Record<string, string>,
  tgMockPort: number,
): Promise<{
  executedNodes: string[];
  nodeOutputs: Map<string, WorkflowItem[]>;
}> {
  const triggerNode = wf.nodes.find((n) => n.type === "n8n-nodes-base.executeWorkflowTrigger");
  if (!triggerNode) throw new Error("WF-07 missing executeWorkflowTrigger");

  const nodesByName = new Map(wf.nodes.map((n) => [n.name, n]));
  const nodeOutputs = new Map<string, WorkflowItem[]>();
  const executedNodes: string[] = [];

  const queue: Array<{ nodeName: string; items: WorkflowItem[] }> = [
    { nodeName: triggerNode.name, items: [{ json: input }] },
  ];

  while (queue.length > 0) {
    const step = queue.shift()!;
    if (step.items.length === 0) continue;
    const node = nodesByName.get(step.nodeName);
    if (!node) throw new Error(`Missing node: ${step.nodeName}`);
    executedNodes.push(node.name);
    const conns = wf.connections[node.name]?.main ?? [];

    if (node.type === "n8n-nodes-base.executeWorkflowTrigger") {
      nodeOutputs.set(node.name, step.items);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.code") {
      const jsCode = String(node.parameters.jsCode ?? "");
      const $input = {
        first: () => step.items[0] ?? { json: {} },
        all: () => step.items,
      };
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
        ...args: string[]
      ) => (...args: unknown[]) => Promise<WorkflowItem[]>;
      const fn = new AsyncFunction("$input", "$env", "require", jsCode);
      const out = await fn($input, envVars, nodeRequire);
      nodeOutputs.set(node.name, out);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: out });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.if") {
      const trueItems: WorkflowItem[] = [];
      const falseItems: WorkflowItem[] = [];
      for (let i = 0; i < step.items.length; i++) {
        const passed = evalIfNode(node, step.items, i, envVars);
        if (passed) trueItems.push(step.items[i]!);
        else falseItems.push(step.items[i]!);
      }
      nodeOutputs.set(node.name, step.items);
      if (trueItems.length > 0) {
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: trueItems });
        }
      }
      if (falseItems.length > 0) {
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: falseItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.httpRequest") {
      const outItems: WorkflowItem[] = [];
      for (let i = 0; i < step.items.length; i++) {
        const rawUrl = String(evalN8nExpr(node.parameters.url, step.items, i, envVars));
        const targetUrl = rawUrl.replace("http://tg-mock:8081", `http://127.0.0.1:${tgMockPort}`);
        const bodyRaw = evalN8nExpr(node.parameters.jsonBody, step.items, i, envVars);
        const body = typeof bodyRaw === "string" ? bodyRaw : JSON.stringify(bodyRaw);
        const res = await fetch(targetUrl, {
          method: String(node.parameters.method ?? "POST"),
          headers: { "Content-Type": "application/json" },
          body,
        });
        const parsed = await res.json().catch(() => ({}));
        outItems.push({ json: { statusCode: res.status, body: parsed } });
      }
      nodeOutputs.set(node.name, outItems);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: outItems });
      }
      continue;
    }

    throw new Error(`Unsupported node type in WF-07 test harness: ${node.type}`);
  }

  return { executedNodes, nodeOutputs };
}

describe("WF-07 Checkout Foundation (RKB-204)", () => {
  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redisPort = 0;
  let redisUrl = "";
  let redis!: Bun.RedisClient;

  let tgServer!: ReturnType<typeof Bun.serve>;
  let tgMockPort = 0;
  let tgMessages: RecordedTgMessage[] = [];

  beforeAll(async () => {
    const externalUrl = process.env.REDIS_TEST_URL;
    if (externalUrl) {
      try {
        redis = await waitForRedis(externalUrl, 250);
        redisUrl = externalUrl;
        redisPort = Number(new URL(externalUrl).port || "6379");
      } catch {
        // Fallback to ephemeral redis-server.
      }
    }

    if (!redisUrl) {
      redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-checkout-redis-"));
      redisPort = await getFreePort();
      redisUrl = `redis://127.0.0.1:${redisPort}`;
      const redisBin =
        Bun.which("redis-server") ||
        path.join(
          process.env.HOME || "",
          ".local/share/mise/installs/redis/7.2.4/.mise-bins/redis-server",
        );
      const cmd = existsSync(redisBin) ? [redisBin] : ["mise", "x", "--", "redis-server"];
      redisProc = spawn(
        [
          ...cmd,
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
      redis = await waitForRedis(redisUrl, 4000);
    }

    tgServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (url.pathname.endsWith("/sendMessage")) {
          const msg: RecordedTgMessage = {
            chat_id: (body.chat_id as string | number) ?? "",
            parse_mode: typeof body.parse_mode === "string" ? body.parse_mode : undefined,
            text: String(body.text ?? ""),
            status: 200,
          };
          tgMessages.push(msg);
          return Response.json({ ok: true, result: { message_id: tgMessages.length } });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });
    tgMockPort = tgServer.port!;
  });

  afterAll(() => {
    redis?.close();
    tgServer?.stop(true);
    if (redisProc) {
      redisProc.kill();
    }
    if (redisTmpDir) {
      rmSync(redisTmpDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await redis.send("FLUSHALL", []);
    tgMessages = [];
  });

  function makeEnv(): Record<string, string> {
    return {
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: String(redisPort),
      TELEGRAM_API_BASE: "http://tg-mock:8081",
      TELEGRAM_BOT_TOKEN: "test-token",
      RKB_LUA_DIR: LUA_DIR,
    };
  }

  test("workflow JSON invariants: active=false, no instanceId, <= 25 nodes, 4 foundation nodes, never writes PAID", () => {
    const wf = loadWorkflow();
    expect(wf.active).toBe(false);
    expect(wf.instanceId).toBeUndefined();
    expect(wf.nodes.length).toBeLessThanOrEqual(25);

    const names = wf.nodes.map((n) => n.name);
    expect(names).toContain("When Called by WF-02");
    expect(names).toContain("Validate & Reserve Stock");
    expect(names).toContain("Stock Reserved?");
    expect(names).toContain("Send Stock Error");

    const rawJson = readFileSync(WF07_PATH, "utf8");
    expect(rawJson).not.toMatch(/order:[^"']*PAID/);
    expect(rawJson).not.toContain("'PAID'");
    expect(rawJson).not.toContain('"PAID"');
  });

  test("happy path single-SKU decrements stock:{sku} atomically via reserve_stock.lua and computes integer subtotal_idr", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);

    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-204-SINGLE",
        customer_name: "Budi",
        trace_id: "trace-single",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
    );

    expect(executedNodes).toContain("Validate & Reserve Stock");
    expect(executedNodes).toContain("Stock Reserved?");
    expect(executedNodes).not.toContain("Send Stock Error");
    expect(tgMessages).toHaveLength(0);

    const out = nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json;
    expect(out?.stockReserved).toBe(true);
    expect(out?.subtotal_idr).toBe(60000);
    expect(out?.newBalances).toEqual(["9.50"]);
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("9.50");
  });

  test("happy path multi-SKU resolves fallback prices from cache:katalog_kopi and decrements all stocks atomically", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
    await redis.send("SET", ["stock:RKB-ARG-SUKA", "5.00"]);
    await redis.send("SET", [
      "cache:katalog_kopi",
      JSON.stringify([
        { sku: "RKB-ARG-CIKAS", price_per_kg_idr: 120000 },
        { sku: "RKB-ARG-SUKA", price_per_kg_idr: 140000 },
      ]),
    ]);

    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-204-MULTI",
        items: [
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.5" },
          { sku: "RKB-ARG-SUKA", qty_kg: "1.25" },
        ],
      },
      makeEnv(),
      tgMockPort,
    );

    expect(executedNodes).not.toContain("Send Stock Error");
    const out = nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json;
    expect(out?.stockReserved).toBe(true);
    expect(out?.subtotal_idr).toBe(235000);
    expect(out?.newBalances).toEqual(["9.50", "3.75"]);
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("9.50");
    expect(await redis.send("GET", ["stock:RKB-ARG-SUKA"])).toBe("3.75");
  });

  test("INSUFFICIENT_STOCK leaves all stock:{sku} unchanged and routes to Send Stock Error with user-safe Indonesian message", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "0.20"]);
    await redis.send("SET", ["stock:RKB-ARG-SUKA", "5.00"]);

    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-204-INSUFF",
        items: [
          { sku: "RKB-ARG-SUKA", qty_kg: "1.00", price_per_kg_idr: 140000 },
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.50", price_per_kg_idr: 120000 },
        ],
      },
      makeEnv(),
      tgMockPort,
    );

    expect(executedNodes).toContain("Send Stock Error");
    const out = nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json;
    expect(out?.stockReserved).toBe(false);
    expect(out?.errorCode).toBe("INSUFFICIENT_STOCK");

    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("0.20");
    expect(await redis.send("GET", ["stock:RKB-ARG-SUKA"])).toBe("5.00");

    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]?.parse_mode).toBe("HTML");
    expect(tgMessages[0]?.chat_id).toBe(123456789);
    expect(tgMessages[0]?.text).not.toContain("stock:");
    expect(tgMessages[0]?.text).not.toContain("reserve_stock.lua");
    expect(tgMessages[0]?.text).not.toContain("@user_script");
  });

  test("SKU_NOT_FOUND leaves stock unchanged and routes to Send Stock Error with user-safe Indonesian message", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "5.00"]);

    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-204-NOTFOUND",
        items: [{ sku: "RKB-UNKNOWN-01", qty_kg: "0.5", price_per_kg_idr: 100000 }],
      },
      makeEnv(),
      tgMockPort,
    );

    expect(executedNodes).toContain("Send Stock Error");
    const out = nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json;
    expect(out?.stockReserved).toBe(false);
    expect(out?.errorCode).toBe("SKU_NOT_FOUND");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("5.00");

    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]?.parse_mode).toBe("HTML");
    expect(tgMessages[0]?.text).not.toContain("stock:");
    expect(tgMessages[0]?.text).not.toContain("@user_script");
  });

  test("MIN_ORDER_0_1_KG (0.05 kg) leaves stock unchanged and routes to Send Stock Error", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);

    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-204-MIN",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.05", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
    );

    expect(executedNodes).toContain("Send Stock Error");
    const out = nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json;
    expect(out?.stockReserved).toBe(false);
    expect(out?.errorCode).toBe("MIN_ORDER_0_1_KG");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");

    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]?.parse_mode).toBe("HTML");
    expect(tgMessages[0]?.text).not.toContain("stock:");
    expect(tgMessages[0]?.text).not.toContain("@user_script");
  });

  test("invalid input and subtotal < 1000 leave stock unchanged and return stockReserved=false", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);

    const wf = loadWorkflow();
    const badSku = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-204-BADSKU",
        items: [{ sku: "bad_sku", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
    );
    expect(badSku.executedNodes).toContain("Send Stock Error");
    expect(badSku.nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json?.errorCode).toBe("INVALID_INPUT");

    const lowSubtotal = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-204-LOW",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 1000 }],
      },
      makeEnv(),
      tgMockPort,
    );
    expect(lowSubtotal.executedNodes).toContain("Send Stock Error");
    expect(lowSubtotal.nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json?.errorCode).toBe("MIN_SUBTOTAL_1000");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
  });
});
