import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const nodeRequire = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF04_PATH = path.join(REPO_ROOT, "workflows", "wf04-settlement.json");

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
  credentials?: Record<string, { id: string; name: string }>;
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
}

interface WorkflowItem {
  json: Record<string, unknown>;
}

interface ExecutionEnv {
  envVars: Record<string, string | undefined>;
  onSheetsUpdate: (
    columns: Record<string, unknown>,
    node: N8nNode,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onExecuteWorkflow: (node: N8nNode, item: Record<string, unknown>) => void;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

function loadWf04(): N8nWorkflow {
  return JSON.parse(readFileSync(WF04_PATH, "utf8")) as N8nWorkflow;
}

function evalExpression(
  expr: string,
  json: Record<string, unknown>,
  nodeOutputs: Map<string, WorkflowItem[]>,
  executionId: string,
  envVars: Record<string, string | undefined>,
): unknown {
  if (!expr.startsWith("={{") || !expr.endsWith("}}")) {
    return expr;
  }
  const inner = expr.slice(3, -2).trim();
  const dollarFn = (nodeName: string) => ({
    first: () => nodeOutputs.get(nodeName)?.[0] ?? { json: {} },
    all: () => nodeOutputs.get(nodeName) ?? [],
  });
  const fn = new Function("$json", "$", "$execution", "$env", `return (${inner});`) as (
    $json: Record<string, unknown>,
    $: typeof dollarFn,
    $execution: { id: string },
    $env: Record<string, string | undefined>,
  ) => unknown;
  return fn(json, dollarFn, { id: executionId }, envVars);
}

async function runCodeNode(
  node: N8nNode,
  items: WorkflowItem[],
  nodeOutputs: Map<string, WorkflowItem[]>,
  executionId: string,
  envVars: Record<string, string | undefined>,
): Promise<WorkflowItem[]> {
  const jsCode = String(node.parameters.jsCode ?? "");
  const dollarInput = {
    first: () => items[0] ?? { json: {} },
    all: () => items,
  };
  const dollarFn = (nodeName: string) => ({
    first: () => nodeOutputs.get(nodeName)?.[0] ?? { json: {} },
    all: () => nodeOutputs.get(nodeName) ?? [],
  });
  const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
  const res = (await runner(
    dollarInput,
    dollarFn,
    { id: executionId },
    envVars,
    nodeRequire,
  )) as WorkflowItem[];
  return Array.isArray(res) ? res : [];
}

async function executeWf04Graph(
  wf: N8nWorkflow,
  webhookPayload: Record<string, unknown>,
  executionId: string,
  execEnv: ExecutionEnv,
): Promise<{
  status: number;
  body: Record<string, unknown>;
  executedNodes: string[];
}> {
  const nodeByName = new Map(wf.nodes.map((n) => [n.name, n]));
  const nodeOutputs = new Map<string, WorkflowItem[]>();
  const executedNodes: string[] = [];

  const webhookNode = wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook");
  if (!webhookNode) throw new Error("WF-04 missing webhook node");

  let responseStatus = 500;
  let responseBody: Record<string, unknown> = {};

  const queue: Array<{ nodeName: string; items: WorkflowItem[] }> = [
    { nodeName: webhookNode.name, items: [{ json: webhookPayload }] },
  ];

  while (queue.length > 0) {
    const step = queue.shift()!;
    const node = nodeByName.get(step.nodeName);
    if (!node) throw new Error(`Unknown node in graph: ${step.nodeName}`);
    executedNodes.push(node.name);

    let outMain: WorkflowItem[] = [];
    let outError: WorkflowItem[] = [];

    if (node.type === "n8n-nodes-base.webhook") {
      outMain = step.items;
    } else if (node.type === "n8n-nodes-base.code") {
      try {
        outMain = await runCodeNode(node, step.items, nodeOutputs, executionId, execEnv.envVars);
      } catch (err) {
        if (node.onError === "continueErrorOutput") {
          outError = [{ json: { ...(step.items[0]?.json ?? {}), error: { message: (err as Error).message } } }];
        } else {
          throw err;
        }
      }
    } else if (node.type === "n8n-nodes-base.if") {
      const conds = ((node.parameters.conditions as Record<string, unknown>)?.conditions ?? []) as Array<{
        leftValue: string;
      }>;
      const item = step.items[0]?.json ?? {};
      const passed = conds.every((c) =>
        Boolean(evalExpression(c.leftValue, item, nodeOutputs, executionId, execEnv.envVars)),
      );
      if (passed) outMain = step.items;
      else outError = step.items;
    } else if (node.type === "n8n-nodes-base.googleSheets") {
      const item = step.items[0]?.json ?? {};
      const rawCols = ((node.parameters.columns as Record<string, unknown>)?.value ?? {}) as Record<string, string>;
      const resolvedCols: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawCols)) {
        resolvedCols[k] = typeof v === "string" ? evalExpression(v, item, nodeOutputs, executionId, execEnv.envVars) : v;
      }
      try {
        await execEnv.onSheetsUpdate(resolvedCols, node);
        outMain = [{ json: { updated: true } }];
      } catch (err) {
        if (node.onError === "continueErrorOutput") {
          outError = [{ json: { ...item, error: { message: (err as Error).message } } }];
        } else {
          throw err;
        }
      }
    } else if (node.type === "n8n-nodes-base.executeWorkflow") {
      const item = step.items[0]?.json ?? {};
      const wfInputs = (node.parameters.workflowInputs as { value?: Record<string, string> } | undefined)?.value;
      let dispatchPayload: Record<string, unknown> = item;
      if (wfInputs && typeof wfInputs === "object") {
        dispatchPayload = {};
        for (const [k, v] of Object.entries(wfInputs)) {
          dispatchPayload[k] = typeof v === "string"
            ? evalExpression(v, item, nodeOutputs, executionId, execEnv.envVars)
            : v;
        }
      }
      execEnv.onExecuteWorkflow(node, dispatchPayload);
      outMain = [{ json: dispatchPayload }];
    } else if (node.type === "n8n-nodes-base.respondToWebhook") {
      const item = step.items[0]?.json ?? {};
      const opts = (node.parameters.options ?? {}) as Record<string, unknown>;
      responseStatus = Number(opts.responseCode ?? 200);
      const rawBody = String(node.parameters.responseBody ?? "{}");
      responseBody = evalExpression(rawBody, item, nodeOutputs, executionId, execEnv.envVars) as Record<
        string,
        unknown
      >;
      outMain = step.items;
    }

    nodeOutputs.set(node.name, outMain.length > 0 ? outMain : outError);

    const conns = wf.connections[node.name]?.main ?? [];
    if (outMain.length > 0 && conns[0]) {
      for (const target of conns[0]) {
        queue.push({ nodeName: target.node, items: outMain });
      }
    }
    if (outError.length > 0 && conns[1]) {
      for (const target of conns[1]) {
        queue.push({ nodeName: target.node, items: outError });
      }
    }
  }

  return { status: responseStatus, body: responseBody, executedNodes };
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
  return { done: true, error: new Error(`Unsupported RESP prefix: ${prefix}`), nextOffset: afterLine };
}

function redisCommand(host: string, port: number, args: readonly (string | number)[], timeoutMs = 2000): Promise<unknown> {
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
    socket.once("connect", () => socket.write(encodeResp(args)));
    socket.on("data", (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const parsed = parseRespAt(acc);
      if (parsed.done) finish(parsed.error ?? null, parsed.value);
    });
  });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.once("error", reject);
  });
}

describe("WF-04 MacroDroid Settlement & Pre-Prod Parameterization (RKB-19)", () => {
  let redisPort = 0;
  let redisProc: Subprocess | null = null;
  let redisDir = "";

  beforeAll(async () => {
    redisPort = await getFreePort();
    redisDir = mkdtempSync(path.join(tmpdir(), "rkb-wf04-redis-"));
    redisProc = spawn([
      "redis-server",
      "--port",
      String(redisPort),
      "--bind",
      "127.0.0.1",
      "--dir",
      redisDir,
      "--save",
      "",
      "--appendonly",
      "no",
      "--maxmemory-policy",
      "noeviction",
      "--loglevel",
      "warning",
    ]);

    for (let i = 0; i < 40; i++) {
      try {
        const pong = await redisCommand("127.0.0.1", redisPort, ["PING"]);
        if (pong === "PONG") break;
      } catch {
        await Bun.sleep(50);
      }
    }
  });

  afterAll(() => {
    if (redisProc) redisProc.kill();
    if (redisDir) rmSync(redisDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await redisCommand("127.0.0.1", redisPort, ["FLUSHALL"]);
  });

  test("static contract: export hygiene, node count <= 25 (14 nodes), and pre-prod parameterization", () => {
    const wf = loadWf04();

    expect(wf.active).toBe(false);
    expect(wf.nodes.length).toBeLessThanOrEqual(25);
    expect(wf.nodes.length).toBe(14);

    // wf04-verify-input must use $env.SETTLEMENT_SECRET and timingSafeEqual (no hardcoded literal)
    const verifyNode = wf.nodes.find((n) => n.id === "wf04-verify-input");
    expect(verifyNode).toBeDefined();
    const verifyCode = String(verifyNode!.parameters.jsCode ?? "");
    expect(verifyCode).toContain("$env.SETTLEMENT_SECRET");
    expect(verifyCode).not.toContain("'SETTLEMENT_SECRET'");
    expect(verifyCode).not.toContain('"SETTLEMENT_SECRET"');
    expect(verifyCode).not.toContain("'RKB_SETTLEMENT_SECRET'");
    expect(verifyCode).not.toContain('"RKB_SETTLEMENT_SECRET"');
    expect(verifyCode).toContain("timingSafeEqual");

    // wf04-redis-cas must parameterize REDIS_HOST and REDIS_PORT with preprod defaults
    const redisNode = wf.nodes.find((n) => n.id === "wf04-redis-cas");
    expect(redisNode).toBeDefined();
    const redisCode = String(redisNode!.parameters.jsCode ?? "");
    expect(redisCode).toContain("$env.REDIS_HOST");
    expect(redisCode).toContain("$env.REDIS_PORT");

    // wf04-update-sheets must parameterize PESANAN_B2B_DOC_ID via resourceLocator and declare googleApi credential
    const sheetsNode = wf.nodes.find((n) => n.id === "wf04-update-sheets");
    expect(sheetsNode).toBeDefined();
    expect(sheetsNode!.parameters.authentication).toBe("serviceAccount");
    expect(sheetsNode!.parameters.documentId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.PESANAN_B2B_DOC_ID }}",
    });
    expect(sheetsNode!.credentials?.googleApi).toEqual({
      id: "rkb-google-sheets-sa",
      name: "RKB Google Sheets SA",
    });

    // wf04-dispatch-wf05 must exist and be wired from both Sheets success and Sheets error before Respond 200
    const wf05Node = wf.nodes.find((n) => n.id === "wf04-dispatch-wf05");
    expect(wf05Node).toBeDefined();
    expect(wf05Node!.type).toBe("n8n-nodes-base.executeWorkflow");
    expect(wf05Node!.onError).toBe("continueErrorOutput");
    expect(wf05Node!.parameters.workflowId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}",
    });

    // wf01-dispatch-wf02 must also use resourceLocator __rl for WF02_INTAKE_WORKFLOW_ID
    const wf01Path = path.join(REPO_ROOT, "workflows", "wf01-ingress.json");
    const wf01 = JSON.parse(readFileSync(wf01Path, "utf8")) as N8nWorkflow;
    expect(wf01.active).toBe(false);
    expect(wf01.nodes.length).toBeLessThanOrEqual(25);
    const wf01DispatchNode = wf01.nodes.find((n) => n.id === "wf01-dispatch-wf02");
    expect(wf01DispatchNode).toBeDefined();
    expect(wf01DispatchNode!.parameters.workflowId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.WF02_INTAKE_WORKFLOW_ID }}",
    });

    const sheetsMainTargets = wf.connections["Update Pesanan_B2B PAID"]?.main?.[0] ?? [];
    expect(sheetsMainTargets.some((t) => t.node === wf05Node!.name)).toBe(true);

    const sheetsErrTargets = wf.connections["Record Sheets Sync Error"]?.main?.[0] ?? [];
    expect(sheetsErrTargets.some((t) => t.node === wf05Node!.name)).toBe(true);

    const wf05Main0 = wf.connections[wf05Node!.name]?.main?.[0] ?? [];
    const wf05Main1 = wf.connections[wf05Node!.name]?.main?.[1] ?? [];
    expect(wf05Main0.some((t) => t.node === "Respond 200 Settlement")).toBe(true);
    expect(wf05Main1.some((t) => t.node === "Respond 200 Settlement")).toBe(true);
  });

  test("Verify Secret & Body fails closed when $env.SETTLEMENT_SECRET is unset or mismatched and never logs secret", async () => {
    const wf = loadWf04();
    const verifyNode = wf.nodes.find((n) => n.id === "wf04-verify-input")!;

    // Unset secret -> even sending 'SETTLEMENT_SECRET' must fail closed
    const unsetRes = await runCodeNode(
      verifyNode,
      [
        {
          json: {
            headers: { "x-settlement-secret": "SETTLEMENT_SECRET" },
            body: { settlement_ref_id: "sp-1", amount_paid: 15250 },
          },
        },
      ],
      new Map(),
      "exec-unset",
      {},
    );
    expect(unsetRes[0]?.json).toEqual({
      route: "unauthorized",
      status: 401,
      code: "RKB_SETTLEMENT_UNAUTHORIZED",
    });

    // Mismatched secret -> 401 without echoing secret
    const badSecret = "wrong-secret-value-999";
    const mismatchRes = await runCodeNode(
      verifyNode,
      [
        {
          json: {
            headers: { "X-Settlement-Secret": badSecret },
            body: { settlement_ref_id: "sp-1", amount_paid: 15250 },
          },
        },
      ],
      new Map(),
      "exec-mismatch",
      { SETTLEMENT_SECRET: "real-secret-value-123" },
    );
    expect(mismatchRes[0]?.json.status).toBe(401);
    expect(mismatchRes[0]?.json.code).toBe("RKB_SETTLEMENT_UNAUTHORIZED");
    expect(JSON.stringify(mismatchRes)).not.toContain(badSecret);
    expect(JSON.stringify(mismatchRes)).not.toContain("real-secret-value-123");
  });

  test("Verify Secret & Body rejects non-integer amount_paid with 400 RKB_SETTLEMENT_INVALID_BODY", async () => {
    const wf = loadWf04();
    const verifyNode = wf.nodes.find((n) => n.id === "wf04-verify-input")!;

    for (const badAmount of [15.25, "15.250", 0, -500]) {
      const res = await runCodeNode(
        verifyNode,
        [
          {
            json: {
              headers: { "x-settlement-secret": "prod-secret" },
              body: { settlement_ref_id: "sp-159380436468094081", amount_paid: badAmount },
            },
          },
        ],
        new Map(),
        "exec-bad-amount",
        { SETTLEMENT_SECRET: "prod-secret" },
      );
      expect(res[0]?.json.status).toBe(400);
      expect(res[0]?.json.code).toBe("RKB_SETTLEMENT_INVALID_BODY");
    }
  });

  test("MacroDroid settlement transitions PENDING_PAYMENT -> PAID, updates Sheets, and dispatches WF-05", async () => {
    const wf = loadWf04();
    const nowEpoch = Math.floor(Date.now() / 1000);
    const expiresAt = nowEpoch + 1800;

    await redisCommand("127.0.0.1", redisPort, ["SET", "order:ORD-101:status", "PENDING_PAYMENT"]);
    await redisCommand("127.0.0.1", redisPort, [
      "SET",
      "pending_nominal:15250",
      JSON.stringify({
        order_id: "ORD-101",
        subtotal_idr: 15000,
        unique_code: 250,
        expires_at: expiresAt,
      }),
    ]);
    await redisCommand("127.0.0.1", redisPort, ["ZADD", "active_codes:15000", String(expiresAt), "250"]);

    const sheetsCalls: Array<{ cols: Record<string, unknown>; docId: unknown; credId: string | undefined }> = [];
    const wf05Calls: Array<{ workflowId: unknown; item: Record<string, unknown> }> = [];

    const res = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "sp-159380436468094081",
          amount_paid: 15250,
          sender_domain: "macrodroid.shopeepartner",
          received_at_epoch: nowEpoch,
        },
      },
      "exec-macrodroid-1",
      {
        envVars: {
          SETTLEMENT_SECRET: "preprod-secret",
          REDIS_HOST: "127.0.0.1",
          REDIS_PORT: String(redisPort),
          PESANAN_B2B_DOC_ID: "sheet-doc-preprod-1",
          WF05_DELIVERY_WORKFLOW_ID: "wf05-preprod-id",
        },
        onSheetsUpdate: (cols, node) => {
          sheetsCalls.push({
            cols,
            docId: node.parameters.documentId,
            credId: node.credentials?.googleApi?.id,
          });
          return { updated: true };
        },
        onExecuteWorkflow: (node, item) => {
          wf05Calls.push({ workflowId: node.parameters.workflowId, item });
        },
      },
    );

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.code).toBe("RKB_SETTLEMENT_PAID");
    expect(res.body.outcome).toBe("paid");
    expect(res.body.order_id).toBe("ORD-101");
    expect(res.body.auto_refund).toBe(false);

    expect(sheetsCalls).toHaveLength(1);
    expect(sheetsCalls[0]?.docId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.PESANAN_B2B_DOC_ID }}",
    });
    expect(sheetsCalls[0]?.credId).toBe("rkb-google-sheets-sa");
    expect(sheetsCalls[0]?.cols.status).toBe("PAID");
    expect(sheetsCalls[0]?.cols.settlement_ref_id).toBe("sp-159380436468094081");

    expect(wf05Calls).toHaveLength(1);
    expect(wf05Calls[0]?.workflowId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.WF05_DELIVERY_WORKFLOW_ID }}",
    });
    expect(wf05Calls[0]?.item.order_id).toBe("ORD-101");

    expect(await redisCommand("127.0.0.1", redisPort, ["GET", "order:ORD-101:status"])).toBe("PAID");
    expect(await redisCommand("127.0.0.1", redisPort, ["GET", "pending_nominal:15250"])).toBeNull();
    expect(await redisCommand("127.0.0.1", redisPort, ["ZSCORE", "active_codes:15000", "250"])).toBeNull();
  });

  test("duplicate sp_trx_id and delayed sp after admin settle both silent-drop without double-invoicing", async () => {
    const wf = loadWf04();
    const nowEpoch = Math.floor(Date.now() / 1000);
    const expiresAt = nowEpoch + 1800;

    await redisCommand("127.0.0.1", redisPort, ["SET", "order:ORD-102:status", "PENDING_PAYMENT"]);
    await redisCommand("127.0.0.1", redisPort, [
      "SET",
      "pending_nominal:25123",
      JSON.stringify({
        order_id: "ORD-102",
        subtotal_idr: 25000,
        unique_code: 123,
        expires_at: expiresAt,
      }),
    ]);

    let wf05Count = 0;
    const envVars = {
      SETTLEMENT_SECRET: "preprod-secret",
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: String(redisPort),
      PESANAN_B2B_DOC_ID: "sheet-doc-preprod-1",
      WF05_DELIVERY_WORKFLOW_ID: "wf05-preprod-id",
    };

    // Admin settles first
    const adminRes = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "admin-ORD-102",
          amount_paid: 25123,
          sender_domain: "admin.manual",
          received_at_epoch: nowEpoch,
        },
      },
      "exec-admin-1",
      {
        envVars,
        onSheetsUpdate: () => ({}),
        onExecuteWorkflow: () => {
          wf05Count++;
        },
      },
    );
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.outcome).toBe("paid");
    expect(wf05Count).toBe(1);

    // Delayed MacroDroid notification arrives for same nominal
    const delayedSpRes = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "sp-999888777",
          amount_paid: 25123,
          sender_domain: "macrodroid.shopeepartner",
          received_at_epoch: nowEpoch + 5,
        },
      },
      "exec-sp-delayed",
      {
        envVars,
        onSheetsUpdate: () => ({}),
        onExecuteWorkflow: () => {
          wf05Count++;
        },
      },
    );
    expect(delayedSpRes.status).toBe(200);
    expect(delayedSpRes.body.code).toBe("RKB_SETTLEMENT_SILENT_DROP");
    expect(delayedSpRes.body.outcome).toBe("unmatched_nominal");
    expect(delayedSpRes.body.auto_refund).toBe(false);
    expect(wf05Count).toBe(1);

    // Duplicate replay of same sp_trx_id
    const dupRes = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "sp-999888777",
          amount_paid: 25123,
          sender_domain: "macrodroid.shopeepartner",
          received_at_epoch: nowEpoch + 10,
        },
      },
      "exec-sp-dup",
      {
        envVars,
        onSheetsUpdate: () => ({}),
        onExecuteWorkflow: () => {
          wf05Count++;
        },
      },
    );
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.code).toBe("RKB_SETTLEMENT_SILENT_DROP");
    expect(dupRes.body.outcome).toBe("duplicate_ref");
    expect(wf05Count).toBe(1);
  });

  test("Sheets sync failure still dispatches WF-05 and returns 200 RKB_SETTLEMENT_PAID; Redis down returns 503", async () => {
    const wf = loadWf04();
    const nowEpoch = Math.floor(Date.now() / 1000);
    const expiresAt = nowEpoch + 1800;

    await redisCommand("127.0.0.1", redisPort, ["SET", "order:ORD-103:status", "PENDING_PAYMENT"]);
    await redisCommand("127.0.0.1", redisPort, [
      "SET",
      "pending_nominal:30456",
      JSON.stringify({
        order_id: "ORD-103",
        subtotal_idr: 30000,
        unique_code: 456,
        expires_at: expiresAt,
      }),
    ]);

    let wf05Called = false;
    const sheetsFailRes = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "sp-sheets-fail",
          amount_paid: 30456,
          sender_domain: "macrodroid.shopeepartner",
          received_at_epoch: nowEpoch,
        },
      },
      "exec-sheets-fail",
      {
        envVars: {
          SETTLEMENT_SECRET: "preprod-secret",
          REDIS_HOST: "127.0.0.1",
          REDIS_PORT: String(redisPort),
          PESANAN_B2B_DOC_ID: "sheet-doc-preprod-1",
          WF05_DELIVERY_WORKFLOW_ID: "wf05-preprod-id",
        },
        onSheetsUpdate: () => {
          throw new Error("Sheets 503");
        },
        onExecuteWorkflow: () => {
          wf05Called = true;
        },
      },
    );
    expect(sheetsFailRes.status).toBe(200);
    expect(sheetsFailRes.body.code).toBe("RKB_SETTLEMENT_PAID");
    expect(wf05Called).toBe(true);

    // Redis unavailable -> 503
    const closedPort = await getFreePort();
    const redisDownRes = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "sp-redis-down",
          amount_paid: 30456,
          sender_domain: "macrodroid.shopeepartner",
          received_at_epoch: nowEpoch,
        },
      },
      "exec-redis-down",
      {
        envVars: {
          SETTLEMENT_SECRET: "preprod-secret",
          REDIS_HOST: "127.0.0.1",
          REDIS_PORT: String(closedPort),
        },
        onSheetsUpdate: () => ({}),
        onExecuteWorkflow: () => {},
      },
    );
    expect(redisDownRes.status).toBe(503);
    expect(redisDownRes.body.code).toBe("RKB_REDIS_UNAVAILABLE");
  });

  test("WF-04 hydrates order:{order_id}:meta on PAID and maps all 14 WF-05 workflowInputs passing wf05-if-paid", async () => {
    const wf = loadWf04();
    const wf05 = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "workflows", "wf05-delivery.json"), "utf8"),
    ) as N8nWorkflow;
    const wf05Trigger = wf05.nodes.find((n) => n.id === "wf05-trigger")!;
    const wf05IfPaid = wf05.nodes.find((n) => n.id === "wf05-if-paid")!;
    const expectedInputNames = (
      (wf05Trigger.parameters.workflowInputs as { values: Array<{ name: string }> }).values ?? []
    ).map((v) => v.name);
    expect(expectedInputNames).toHaveLength(14);

    const nowEpoch = Math.floor(Date.now() / 1000);
    const expiresAt = nowEpoch + 1800;

    await redisCommand("127.0.0.1", redisPort, ["SET", "order:ORD-META-1:status", "PENDING_PAYMENT"]);
    await redisCommand("127.0.0.1", redisPort, [
      "SET",
      "pending_nominal:50321",
      JSON.stringify({
        order_id: "ORD-META-1",
        subtotal_idr: 50000,
        unique_code: 321,
        expires_at: expiresAt,
      }),
      "EX",
      "1800",
    ]);
    await redisCommand("127.0.0.1", redisPort, [
      "SET",
      "order:ORD-META-1:meta",
      JSON.stringify({
        invoice_number: "INV-2026-0001",
        chat_id: 778899,
        customer_name: "Kafe Nusantara",
        telegram_handle_or_id: "@kafenusantara",
        customer_email: "billing@kafenusantara.id",
        payment_timestamp: "2026-12-02T08:00:00Z",
        items: [{ sku: "RKB-ARG-CIKAS", description: "Argopuro Natural", qty: 1, unitPriceIdr: 50000, subtotalIdr: 50000 }],
        subtotal_idr: 50000,
        unique_code: 321,
        grand_total_idr: 50321,
        trace_id: "trace-meta-1",
      }),
      "EX",
      "3600",
    ]);

    const wf05Calls: Array<Record<string, unknown>> = [];
    const res = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "sp-meta-1",
          amount_paid: 50321,
          sender_domain: "shopeepay.co.id",
          received_at_epoch: nowEpoch,
        },
      },
      "exec-meta-1",
      {
        envVars: {
          SETTLEMENT_SECRET: "preprod-secret",
          REDIS_HOST: "127.0.0.1",
          REDIS_PORT: String(redisPort),
          PESANAN_B2B_DOC_ID: "sheet-doc-preprod-1",
          WF05_DELIVERY_WORKFLOW_ID: "wf05-preprod-id",
        },
        onSheetsUpdate: () => ({ updated: true }),
        onExecuteWorkflow: (_node, item) => {
          wf05Calls.push(item);
        },
      },
    );

    expect(res.status).toBe(200);
    expect(wf05Calls).toHaveLength(1);
    const dispatched = wf05Calls[0]!;
    for (const fieldName of expectedInputNames) {
      expect(dispatched).toHaveProperty(fieldName);
    }
    expect(dispatched).toEqual({
      order_status: "PAID",
      order_id: "ORD-META-1",
      invoice_number: "INV-2026-0001",
      chat_id: 778899,
      customer_name: "Kafe Nusantara",
      telegram_handle_or_id: "@kafenusantara",
      customer_email: "billing@kafenusantara.id",
      payment_timestamp: "2026-12-02T08:00:00Z",
      settlement_ref_id: "sp-meta-1",
      items: [{ sku: "RKB-ARG-CIKAS", description: "Argopuro Natural", qty: 1, unitPriceIdr: 50000, subtotalIdr: 50000 }],
      subtotal_idr: 50000,
      unique_code: 321,
      grand_total_idr: 50321,
      trace_id: "trace-meta-1",
    });

    const wf05PaidCheck = (
      (wf05IfPaid.parameters.conditions as { conditions: Array<{ leftValue: string }> }).conditions[0]!
        .leftValue
    );
    expect(evalExpression(wf05PaidCheck, dispatched, new Map(), "exec-wf05-check", {})).toBe(true);
  });

  test("RKB-207: Update Pesanan_B2B PAID maps both status and status_pesanan to PAID and preserves fallback wiring", async () => {
    const wf = loadWf04();
    const sheetsNode = wf.nodes.find((n) => n.id === "wf04-update-sheets");
    expect(sheetsNode).toBeDefined();
    expect(sheetsNode!.onError).toBe("continueErrorOutput");

    const colsValue = (sheetsNode!.parameters.columns as { value: Record<string, unknown> }).value;
    expect(colsValue.status).toBe("PAID");
    expect(colsValue.status_pesanan).toBe("PAID");
    expect(colsValue.order_id).toBe("={{ $json.order_id }}");
    expect(colsValue.settlement_ref_id).toBe("={{ $json.settlement_ref_id }}");
    expect(colsValue.amount_paid).toBe("={{ $json.amount_paid }}");

    const errBranch = wf.connections["Update Pesanan_B2B PAID"]?.main?.[1] ?? [];
    expect(errBranch.some((t) => t.node === "Record Sheets Sync Error")).toBe(true);
    const errFallback = wf.connections["Record Sheets Sync Error"]?.main?.[0] ?? [];
    expect(errFallback.some((t) => t.node === "Execute WF-05 Delivery")).toBe(true);

    const nowEpoch = Math.floor(Date.now() / 1000);
    const expiresAt = nowEpoch + 1800;
    await redisCommand("127.0.0.1", redisPort, ["SET", "order:ORD-207:status", "PENDING_PAYMENT"]);
    await redisCommand("127.0.0.1", redisPort, [
      "SET",
      "pending_nominal:18207",
      JSON.stringify({
        order_id: "ORD-207",
        subtotal_idr: 18000,
        unique_code: 207,
        expires_at: expiresAt,
      }),
    ]);

    const sheetsCalls: Array<Record<string, unknown>> = [];
    const wf05Calls: Array<Record<string, unknown>> = [];
    const res = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": "preprod-secret" },
        body: {
          settlement_ref_id: "sp-rkb-207",
          amount_paid: 18207,
          sender_domain: "macrodroid.shopeepartner",
          received_at_epoch: nowEpoch,
        },
      },
      "exec-rkb-207",
      {
        envVars: {
          SETTLEMENT_SECRET: "preprod-secret",
          REDIS_HOST: "127.0.0.1",
          REDIS_PORT: String(redisPort),
          PESANAN_B2B_DOC_ID: "sheet-doc-preprod-1",
          WF05_DELIVERY_WORKFLOW_ID: "wf05-preprod-id",
        },
        onSheetsUpdate: (cols) => {
          sheetsCalls.push(cols);
          return { updated: true };
        },
        onExecuteWorkflow: (_node, item) => {
          wf05Calls.push(item);
        },
      },
    );

    expect(res.status).toBe(200);
    expect(sheetsCalls).toHaveLength(1);
    expect(sheetsCalls[0]).toEqual({
      order_id: "ORD-207",
      status: "PAID",
      status_pesanan: "PAID",
      settlement_ref_id: "sp-rkb-207",
      amount_paid: 18207,
    });
    expect(wf05Calls).toHaveLength(1);
  });
});
