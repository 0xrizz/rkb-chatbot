import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { EventEmitter } from "node:events";
import * as nodeCrypto from "node:crypto";
import * as net from "node:net";
import workerHandler, {
  dispatchSettlementWebhook,
  type EmailIngestEnv,
  handleSettlementEmail,
} from "../src/email-ingest/handler";
import PostalMime from "postal-mime";
import {
  parseSettlementEmail,
  type SettlementWebhookPayload,
} from "../src/email-ingest/parser";

const MAX_EMAIL_BYTES = 512 * 1024;
const WF04_SETTLEMENT_SECRET = "RKB_SETTLEMENT_SECRET";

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

interface RecordedFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
}

interface PendingNominalRecord {
  order_id: string;
  subtotal_idr: number;
  unique_code: number;
  expires_at: number;
}

// ---------------------------------------------------------------------------
// Minimal RESP2 TCP Client for Ephemeral Redis 7.2 (No node:fs / child_process)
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
  return {
    done: true,
    error: new Error(`Unsupported RESP prefix: ${prefix}`),
    nextOffset: afterLine,
  };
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

// ---------------------------------------------------------------------------
// Email Worker Test Helpers
// ---------------------------------------------------------------------------

function createEmailHarness(opts: {
  envelopeFrom: string;
  envelopeTo?: string;
  rawBytes: Uint8Array;
  rawSizeOverride?: number;
  headers?: Headers;
}) {
  let rawConsumedCount = 0;
  const setReject = mock((_reason: string) => {});
  const forward = mock(async (_rcptTo: string, _headers?: Headers) => ({ messageId: "fwd-noop" }));
  const reply = mock(async () => ({ messageId: "reply-noop" }));

  const raw = new ReadableStream<Uint8Array>({
    pull(controller) {
      rawConsumedCount += 1;
      if (opts.rawBytes.byteLength > 0) {
        controller.enqueue(opts.rawBytes);
      }
      controller.close();
    },
  });

  const message: Parameters<typeof handleSettlementEmail>[0] = {
    from: opts.envelopeFrom,
    to: opts.envelopeTo ?? "settlement@rkb.local",
    headers: opts.headers ?? new Headers(),
    raw,
    rawSize: opts.rawSizeOverride ?? opts.rawBytes.byteLength,
    canBeForwarded: true,
    setReject,
    forward,
    reply,
  };

  return {
    message,
    setReject,
    getRawConsumedCount: () => rawConsumedCount,
  };
}

function createStrictExecutionContext() {
  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx: Parameters<typeof handleSettlementEmail>[2] = {
    waitUntil(this: unknown, promise: Promise<unknown>) {
      if (this !== ctx) {
        throw new TypeError("Illegal invocation");
      }
      waitUntilPromises.push(promise);
    },
    passThroughOnException(this: unknown) {
      if (this !== ctx) {
        throw new TypeError("Illegal invocation");
      }
      throw new Error("passThroughOnException must never be called");
    },
  };
  return { ctx, waitUntilPromises };
}

function normalizeHeaders(rawHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawHeaders) return out;
  if (rawHeaders instanceof Headers) {
    rawHeaders.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const pair of rawHeaders) {
      if (Array.isArray(pair) && pair.length >= 2) {
        out[String(pair[0]).toLowerCase()] = String(pair[1]);
      }
    }
    return out;
  }
  if (typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
      out[k.toLowerCase()] = String(v ?? "");
    }
  }
  return out;
}

async function loadFixtureBytes(filename: string): Promise<{ bytes: Uint8Array; size: number }> {
  const file = Bun.file(new URL(`./fixtures/${filename}`, import.meta.url));
  const buf = await file.arrayBuffer();
  return {
    bytes: new Uint8Array(buf),
    size: file.size,
  };
}

function stripJsonComments(rawJsonc: string): string {
  return rawJsonc
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

// ---------------------------------------------------------------------------
// n8n WF-04 Workflow Loader, Lua Extractor & Graph Runner
// ---------------------------------------------------------------------------

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

async function loadWf04(): Promise<N8nWorkflow> {
  return (await Bun.file(
    new URL("../../workflows/wf04-settlement.json", import.meta.url),
  ).json()) as N8nWorkflow;
}

function findRedisCasNode(wf: N8nWorkflow): N8nNode {
  const node = wf.nodes.find((n) => {
    if (n.type !== "n8n-nodes-base.code") return false;
    const code = String(n.parameters.jsCode ?? "");
    return code.includes("rkb-redis") && code.includes("idemp:settle:");
  });
  if (!node) {
    throw new Error("WF-04 missing inline Redis Lua CAS Code node");
  }
  return node;
}

async function extractSettleLuaScript(wf: N8nWorkflow): Promise<string> {
  const casNode = findRedisCasNode(wf);
  const jsCode = String(casNode.parameters.jsCode ?? "");
  let capturedLua = "";

  const fakeNet = {
    createConnection: (_opts: unknown, onConnect?: () => void) => {
      const sock = new EventEmitter() as EventEmitter & {
        write: (data: Buffer | string) => boolean;
        destroy: () => void;
      };
      let reqBuf = Buffer.alloc(0);
      sock.write = (data: Buffer | string) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
        reqBuf = Buffer.concat([reqBuf, chunk]);
        const parsed = parseRespAt(reqBuf);
        if (parsed.done && Array.isArray(parsed.value)) {
          reqBuf = reqBuf.subarray(parsed.nextOffset ?? reqBuf.length);
          const cmdName = String(parsed.value[0] ?? "").toUpperCase();
          if (cmdName === "EVAL") {
            capturedLua = String(parsed.value[1] ?? "");
            const replyJson = JSON.stringify({ outcome: "unmatched_nominal", auto_refund: false });
            queueMicrotask(() => {
              sock.emit(
                "data",
                Buffer.from(`$${Buffer.byteLength(replyJson)}\r\n${replyJson}\r\n`, "utf8"),
              );
            });
          } else if (cmdName === "EVALSHA") {
            queueMicrotask(() => {
              sock.emit("data", Buffer.from("-NOSCRIPT No matching script\r\n", "utf8"));
            });
          } else if (cmdName === "SCRIPT" && String(parsed.value[1] ?? "").toUpperCase() === "LOAD") {
            capturedLua = String(parsed.value[2] ?? "");
            const fakeSha = nodeCrypto.createHash("sha1").update(capturedLua).digest("hex");
            queueMicrotask(() => {
              sock.emit(
                "data",
                Buffer.from(`$${Buffer.byteLength(fakeSha)}\r\n${fakeSha}\r\n`, "utf8"),
              );
            });
          } else {
            queueMicrotask(() => {
              sock.emit("data", Buffer.from("+OK\r\n", "utf8"));
            });
          }
        }
        return true;
      };
      sock.destroy = () => {};
      queueMicrotask(() => {
        if (onConnect) onConnect();
        sock.emit("connect");
      });
      return sock;
    },
  };

  const sampleJson = {
    settlement_ref_id: "SPAY-EXTRACT-001",
    amount_paid: 150010,
    sender_domain: "shopeepay.co.id",
    received_at_epoch: 1700000000,
    body: {
      settlement_ref_id: "SPAY-EXTRACT-001",
      amount_paid: 150010,
      sender_domain: "shopeepay.co.id",
      received_at_epoch: 1700000000,
    },
  };
  const $input = {
    first: () => ({ json: sampleJson }),
    all: () => [{ json: sampleJson }],
    item: { json: sampleJson },
  };
  const $ = (_nodeName: string) => ({
    first: () => ({ json: sampleJson }),
    all: () => [{ json: sampleJson }],
  });
  const requireSandbox = (spec: string): unknown => {
    if (spec === "node:net" || spec === "net") return fakeNet;
    if (spec === "node:crypto" || spec === "crypto") return nodeCrypto;
    throw new Error(`Unexpected require in Redis CAS node: ${spec}`);
  };

  const runner = new AsyncFunction("$input", "$", "$execution", "require", jsCode);
  await runner($input, $, { id: "extract-lua-exec" }, requireSandbox);

  if (!capturedLua.trim()) {
    throw new Error("Failed to extract inline Lua CAS script from WF-04 Redis Code node");
  }
  return capturedLua;
}

function evalN8nExpr(
  rawExpr: unknown,
  currentJson: Record<string, unknown>,
  nodeOutputs: Map<string, Array<{ json: Record<string, unknown> }>>,
  executionId: string,
): unknown {
  if (typeof rawExpr !== "string") {
    return rawExpr;
  }
  if (!rawExpr.startsWith("={{")) {
    const trimmed = rawExpr.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return rawExpr;
      }
    }
    return rawExpr;
  }
  const inner = rawExpr.slice(3, -2).trim();
  const $ = (nodeName: string) => ({
    first: () => nodeOutputs.get(nodeName)?.[0] ?? { json: {} },
    all: () => nodeOutputs.get(nodeName) ?? [],
  });
  const fn = new Function("$json", "$", "$execution", `return (${inner});`) as (
    j: Record<string, unknown>,
    ref: typeof $,
    exec: { id: string },
  ) => unknown;
  const result = fn(currentJson, $, { id: executionId });
  if (typeof result === "string") {
    const trimmed = result.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return result;
      }
    }
  }
  return result;
}

function evalIfCondition(
  node: N8nNode,
  currentJson: Record<string, unknown>,
  nodeOutputs: Map<string, Array<{ json: Record<string, unknown> }>>,
  executionId: string,
): boolean {
  const condGroup = node.parameters.conditions as {
    combinator?: string;
    conditions: Array<{
      leftValue: unknown;
      rightValue: unknown;
      operator: { type: string; operation: string };
    }>;
  };
  const results = condGroup.conditions.map((cond) => {
    const left = evalN8nExpr(cond.leftValue, currentJson, nodeOutputs, executionId);
    const right = evalN8nExpr(cond.rightValue, currentJson, nodeOutputs, executionId);
    switch (cond.operator.operation) {
      case "true":
        return left === true;
      case "false":
        return left === false;
      case "equals":
        return left === right;
      case "notEquals":
        return left !== right;
      case "notEmpty":
        return left !== null && left !== undefined && String(left).length > 0;
      case "empty":
        return left === null || left === undefined || String(left).length === 0;
      default:
        throw new Error(`Unsupported If operator: ${cond.operator.operation}`);
    }
  });
  return condGroup.combinator === "or" ? results.some(Boolean) : results.every(Boolean);
}

async function executeWf04Graph(
  wf: N8nWorkflow,
  webhookPayload: { headers: Record<string, string>; body: unknown },
  opts: {
    redisPort: number;
    redisDown?: boolean;
    sheetsDown?: boolean;
    sheetsZeroRows?: boolean;
    dropFirstRedisReplyAfterCommit?: boolean;
  },
): Promise<{
  status: number;
  body: Record<string, unknown>;
  sheetsCalls: number;
  redisAttempts: number;
}> {
  const webhookNode = wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook");
  if (!webhookNode) {
    throw new Error("WF-04 missing webhook node");
  }

  const executionId = `exec-wf04-${nodeCrypto.randomUUID()}`;
  const nodesByName = new Map(wf.nodes.map((n) => [n.name, n]));
  const nodeOutputs = new Map<string, Array<{ json: Record<string, unknown> }>>();
  let response: { status: number; body: Record<string, unknown> } | undefined;
  let sheetsCalls = 0;
  let redisAttempts = 0;
  let droppedFirstRedisReply = false;

  const initialItems = [
    {
      json: {
        headers: webhookPayload.headers,
        body: webhookPayload.body,
      },
    },
  ];
  const queue: Array<{ nodeName: string; items: Array<{ json: Record<string, unknown> }> }> = [
    { nodeName: webhookNode.name, items: initialItems },
  ];

  while (queue.length > 0) {
    const step = queue.shift()!;
    const node = nodesByName.get(step.nodeName);
    if (!node) throw new Error(`Missing node: ${step.nodeName}`);

    const currentJson = step.items[0]?.json ?? {};
    const conns = wf.connections[node.name]?.main ?? [];

    if (node.type === "n8n-nodes-base.webhook" || node.type === "n8n-nodes-base.noOp") {
      nodeOutputs.set(node.name, step.items);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.if") {
      nodeOutputs.set(node.name, step.items);
      const passed = evalIfCondition(node, currentJson, nodeOutputs, executionId);
      const branch = passed ? (conns[0] ?? []) : (conns[1] ?? []);
      for (const target of branch) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.switch") {
      nodeOutputs.set(node.name, step.items);
      const rules = (node.parameters.rules as {
        values?: Array<{
          conditions: {
            combinator?: string;
            conditions: Array<{
              leftValue: unknown;
              rightValue: unknown;
              operator: { type: string; operation: string };
            }>;
          };
        }>;
      })?.values ?? [];
      let matchedIndex = -1;
      for (let i = 0; i < rules.length; i++) {
        const syntheticNode: N8nNode = {
          ...node,
          parameters: { conditions: rules[i]!.conditions },
        };
        if (evalIfCondition(syntheticNode, currentJson, nodeOutputs, executionId)) {
          matchedIndex = i;
          break;
        }
      }
      const targetBranch =
        matchedIndex >= 0 ? (conns[matchedIndex] ?? []) : (conns[rules.length] ?? []);
      for (const target of targetBranch) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.respondToWebhook") {
      const respOpts = (node.parameters.options ?? {}) as { responseCode?: number };
      const evaluatedBody = evalN8nExpr(
        node.parameters.responseBody,
        currentJson,
        nodeOutputs,
        executionId,
      );
      const bodyObj =
        evaluatedBody && typeof evaluatedBody === "object"
          ? (evaluatedBody as Record<string, unknown>)
          : { raw: evaluatedBody };
      if (!response) {
        response = {
          status: respOpts.responseCode ?? 200,
          body: bodyObj,
        };
      }
      nodeOutputs.set(node.name, step.items);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.googleSheets") {
      sheetsCalls += 1;
      try {
        if (opts.sheetsDown) {
          throw new Error("Google Sheets 503 Unavailable");
        }
        const rawItems = opts.sheetsZeroRows
          ? []
          : [{ json: { ...currentJson, sheets_updated: true } }];
        const outItems =
          rawItems.length === 0 && node.alwaysOutputData ? [{ json: {} }] : rawItems;
        nodeOutputs.set(node.name, outItems);
        if (outItems.length > 0) {
          for (const target of conns[0] ?? []) {
            queue.push({ nodeName: target.node, items: outItems });
          }
        }
      } catch (err) {
        if (node.onError !== "continueErrorOutput") throw err;
        const errItems = [
          {
            json: {
              ...currentJson,
              error: { message: err instanceof Error ? err.message : String(err) },
            },
          },
        ];
        nodeOutputs.set(node.name, errItems);
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.httpRequest" || node.type === "n8n-nodes-base.executeWorkflow") {
      const outItems = [{ json: { ...currentJson, http_dispatched: true } }];
      nodeOutputs.set(node.name, outItems);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: outItems });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.code") {
      const jsCode = String(node.parameters.jsCode ?? "");
      const $input = {
        first: () => step.items[0] ?? { json: {} },
        all: () => step.items,
        item: step.items[0] ?? { json: {} },
      };
      const $ = (refName: string) => ({
        first: () => nodeOutputs.get(refName)?.[0] ?? { json: {} },
        all: () => nodeOutputs.get(refName) ?? [],
      });
      const isRedisCasNode = jsCode.includes("rkb-redis");
      const sandboxEnv = {
        SETTLEMENT_SECRET: WF04_SETTLEMENT_SECRET,
        REDIS_HOST: "127.0.0.1",
        REDIS_PORT: String(opts.redisPort),
        PESANAN_B2B_DOC_ID: "test-doc",
        WF05_DELIVERY_WORKFLOW_ID: "wf05",
      };
      const nodeSandboxRequire = (spec: string): unknown => {
        if (spec === "node:net" || spec === "net") {
          return {
            ...net,
            createConnection: (connOpts: net.NetConnectOpts, cb?: () => void) => {
              if (
                typeof connOpts === "object" &&
                connOpts !== null &&
                "host" in connOpts &&
                ((connOpts.host === "rkb-redis" && connOpts.port === 6379) ||
                  (connOpts.host === "127.0.0.1" && connOpts.port === opts.redisPort))
              ) {
                if (opts.redisDown) {
                  return net.createConnection({ host: "127.0.0.1", port: 1 }, cb);
                }
                const realSocket = net.createConnection(
                  { ...connOpts, host: "127.0.0.1", port: opts.redisPort },
                  cb,
                );
                if (opts.dropFirstRedisReplyAfterCommit && !droppedFirstRedisReply) {
                  droppedFirstRedisReply = true;
                  const proxy = new EventEmitter() as EventEmitter & {
                    write: (d: Buffer | string) => boolean;
                    destroy: () => void;
                  };
                  proxy.write = (d: Buffer | string) => realSocket.write(d);
                  proxy.destroy = () => realSocket.destroy();
                  realSocket.once("connect", () => proxy.emit("connect"));
                  // Wait for real Redis reply (meaning Lua CAS ALREADY committed!), then drop TCP reply
                  realSocket.once("data", () => {
                    realSocket.destroy();
                    proxy.emit("error", new Error("Simulated TCP FIN/RST after Redis commit"));
                    proxy.emit("close");
                  });
                  realSocket.once("error", (err) => proxy.emit("error", err));
                  return proxy;
                }
                return realSocket;
              }
              return net.createConnection(connOpts, cb);
            },
          };
        }
        if (spec === "node:crypto" || spec === "crypto") {
          return nodeCrypto;
        }
        throw new Error(`Disallowed require in WF-04 Code node: ${spec}`);
      };

      const maxAttempts = node.retryOnFail ? Math.max(1, node.maxTries ?? 1) : 1;
      let lastErr: unknown;
      let succeeded = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (isRedisCasNode) {
          redisAttempts += 1;
        }
        try {
          const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
          const outItems = await runner(
            $input,
            $,
            { id: executionId },
            sandboxEnv,
            nodeSandboxRequire,
          );
          nodeOutputs.set(node.name, outItems);
          for (const target of conns[0] ?? []) {
            queue.push({ nodeName: target.node, items: outItems });
          }
          succeeded = true;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!succeeded) {
        if (node.onError !== "continueErrorOutput") throw lastErr;
        const errItems = [
          {
            json: {
              ...currentJson,
              error: { message: lastErr instanceof Error ? lastErr.message : String(lastErr) },
            },
          },
        ];
        nodeOutputs.set(node.name, errItems);
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    throw new Error(`Unsupported node type in WF-04 graph test: ${node.type}`);
  }

  if (!response) {
    throw new Error("WF-04 graph finished without executing respondToWebhook");
  }
  return { ...response, sheetsCalls, redisAttempts };
}

// ---------------------------------------------------------------------------
// Suite 1: Cloudflare Email Routing Worker & postal-mime Parser (RKB-10)
// ---------------------------------------------------------------------------

describe("BC3 Email Ingest Worker & postal-mime Parser (RKB-10)", () => {
  const defaultEnv: EmailIngestEnv = {
    ALLOWED_SENDER_DOMAINS: "shopee.co.id,shopeepay.co.id,airpay.co.id",
    SETTLEMENT_WEBHOOK_URL: "https://n8n.rkb.internal/webhook/settlement-matching",
    SETTLEMENT_SECRET: "rkb-test-settlement-secret-2026",
  };

  let fetchCalls: RecordedFetchCall[] = [];
  let fetchSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(() => {
    fetchCalls = [];
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      const headers = normalizeHeaders(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      let bodyText = "";
      if (typeof init?.body === "string") {
        bodyText = init.body;
      } else if (init?.body instanceof Uint8Array) {
        bodyText = new TextDecoder().decode(init.body);
      }
      fetchCalls.push({ url, method, headers, bodyText });
      return new Response(JSON.stringify({ ok: true, outcome: "paid", auto_refund: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
  });

  afterEach(() => {
    if (fetchSpy) {
      fetchSpy.mockRestore();
      fetchSpy = null;
    }
  });

  test("validates shopeepay-settlement.eml, dispatches to WF-04 webhook, and logs structured eod_audit record without secrets or PII", async () => {
    const { bytes } = await loadFixtureBytes("shopeepay-settlement.eml");
    const { message, setReject, getRawConsumedCount } = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: bytes,
    });
    const { ctx, waitUntilPromises } = createStrictExecutionContext();
    const loggedLines: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      loggedLines.push(args.map((arg) => String(arg)).join(" "));
    });

    try {
      await handleSettlementEmail(message, defaultEnv, ctx, { retryDelaysMs: [0, 0] });
      await Promise.all(waitUntilPromises);
    } finally {
      logSpy.mockRestore();
    }

    expect(setReject).not.toHaveBeenCalled();
    expect(getRawConsumedCount()).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe(defaultEnv.SETTLEMENT_WEBHOOK_URL);
    expect(fetchCalls[0]?.method).toBe("POST");
    expect(fetchCalls[0]?.headers["x-settlement-secret"]).toBe(defaultEnv.SETTLEMENT_SECRET);

    const dispatchedBody = JSON.parse(fetchCalls[0]!.bodyText) as Record<string, unknown>;
    expect(dispatchedBody.settlement_ref_id).toBe("SPAY-20261130-001");
    expect(dispatchedBody.amount_paid).toBe(150010);
    expect(dispatchedBody.sender_domain).toBe("shopeepay.co.id");
    expect(Number.isInteger(dispatchedBody.received_at_epoch)).toBe(true);
    expect(Number(dispatchedBody.received_at_epoch)).toBeGreaterThan(0);

    const auditRecord = loggedLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "email_ingest_eod_audit");

    expect(auditRecord).toBeDefined();
    expect(auditRecord?.mode).toBe("eod_audit");
    expect(auditRecord?.settlement_ref_id).toBe("SPAY-20261130-001");
    expect(auditRecord?.amount_paid).toBe(150010);
    expect(auditRecord?.sender_domain).toBe("shopeepay.co.id");
    expect(auditRecord?.dispatch_ok).toBe(true);
    expect(auditRecord?.webhook_status).toBe(200);
    expect(auditRecord?.dispatch_attempts).toBe(1);
    expect(Number.isInteger(auditRecord?.received_at_epoch)).toBe(true);
    expect(Number(auditRecord?.received_at_epoch)).toBeGreaterThan(0);
    const serializedLogs = loggedLines.join("\n");
    expect(serializedLogs).not.toContain(defaultEnv.SETTLEMENT_SECRET);
    expect(serializedLogs).not.toContain("Nominal Diterima");
    expect(serializedLogs).not.toContain("From:");
  });

  test("validates airpay-settlement.eml via ExportedHandler email(), dispatches to WF-04 webhook, with case-insensitive trimmed domain allowlist", async () => {
    const { bytes } = await loadFixtureBytes("airpay-settlement.eml");
    const { message, setReject } = createEmailHarness({
      envelopeFrom: "Notify@AirPay.co.id",
      rawBytes: bytes,
    });
    const { ctx, waitUntilPromises } = createStrictExecutionContext();
    const loggedLines: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      loggedLines.push(args.map((arg) => String(arg)).join(" "));
    });

    const mixedCaseEnv: EmailIngestEnv = {
      ...defaultEnv,
      ALLOWED_SENDER_DOMAINS: " SHOPEE.CO.ID , SHOPEEPAY.CO.ID , AirPay.CO.ID ",
    };

    try {
      await workerHandler.email(message, mixedCaseEnv, ctx);
      await Promise.all(waitUntilPromises);
    } finally {
      logSpy.mockRestore();
    }

    expect(setReject).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe(mixedCaseEnv.SETTLEMENT_WEBHOOK_URL);
    expect(fetchCalls[0]?.method).toBe("POST");
    expect(fetchCalls[0]?.headers["x-settlement-secret"]).toBe(mixedCaseEnv.SETTLEMENT_SECRET);

    const dispatchedBody = JSON.parse(fetchCalls[0]!.bodyText) as Record<string, unknown>;
    expect(dispatchedBody.settlement_ref_id).toBe("AIRPAY-20261130-002");
    expect(dispatchedBody.amount_paid).toBe(250025);
    expect(dispatchedBody.sender_domain).toBe("airpay.co.id");
    expect(Number.isInteger(dispatchedBody.received_at_epoch)).toBe(true);
    expect(Number(dispatchedBody.received_at_epoch)).toBeGreaterThan(0);

    const auditRecord = loggedLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "email_ingest_eod_audit");

    expect(auditRecord).toBeDefined();
    expect(auditRecord?.mode).toBe("eod_audit");
    expect(auditRecord?.settlement_ref_id).toBe("AIRPAY-20261130-002");
    expect(auditRecord?.amount_paid).toBe(250025);
    expect(auditRecord?.sender_domain).toBe("airpay.co.id");
    expect(auditRecord?.dispatch_ok).toBe(true);
    expect(auditRecord?.webhook_status).toBe(200);
    expect(auditRecord?.dispatch_attempts).toBe(1);
    expect(Number.isInteger(auditRecord?.received_at_epoch)).toBe(true);
    expect(Number(auditRecord?.received_at_epoch)).toBeGreaterThan(0);
    const serializedLogs = loggedLines.join("\n");
    expect(serializedLogs).not.toContain(mixedCaseEnv.SETTLEMENT_SECRET);
    expect(serializedLogs).not.toContain("From:");
  });

  test("validates noreply@shopee.co.id settlement email and dispatches to WF-04 webhook without leaking secrets or PII", async () => {
    const rawShopeeEml = [
      "From: noreply@shopee.co.id",
      "To: settlement@rkb.local",
      "Subject: Shopee Settlement Notification",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Nominal Diterima: Rp 175.050",
      "Referensi Transaksi: SHOPEE-20261202-003",
    ].join("\r\n");
    const { message, setReject } = createEmailHarness({
      envelopeFrom: "noreply@shopee.co.id",
      rawBytes: new TextEncoder().encode(rawShopeeEml),
    });
    const { ctx, waitUntilPromises } = createStrictExecutionContext();
    const loggedLines: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      loggedLines.push(args.map((arg) => String(arg)).join(" "));
    });

    try {
      await workerHandler.email(message, defaultEnv, ctx);
      await Promise.all(waitUntilPromises);
    } finally {
      logSpy.mockRestore();
    }

    expect(setReject).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe(defaultEnv.SETTLEMENT_WEBHOOK_URL);
    expect(fetchCalls[0]?.method).toBe("POST");
    expect(fetchCalls[0]?.headers["x-settlement-secret"]).toBe(defaultEnv.SETTLEMENT_SECRET);

    const dispatchedBody = JSON.parse(fetchCalls[0]!.bodyText) as Record<string, unknown>;
    expect(dispatchedBody.settlement_ref_id).toBe("SHOPEE-20261202-003");
    expect(dispatchedBody.amount_paid).toBe(175050);
    expect(dispatchedBody.sender_domain).toBe("shopee.co.id");
    expect(Number.isInteger(dispatchedBody.received_at_epoch)).toBe(true);
    expect(Number(dispatchedBody.received_at_epoch)).toBeGreaterThan(0);

    const auditRecord = loggedLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "email_ingest_eod_audit");

    expect(auditRecord).toBeDefined();
    expect(auditRecord?.mode).toBe("eod_audit");
    expect(auditRecord?.settlement_ref_id).toBe("SHOPEE-20261202-003");
    expect(auditRecord?.amount_paid).toBe(175050);
    expect(auditRecord?.sender_domain).toBe("shopee.co.id");
    expect(auditRecord?.dispatch_ok).toBe(true);
    expect(auditRecord?.webhook_status).toBe(200);
    expect(auditRecord?.dispatch_attempts).toBe(1);
    expect(Number.isInteger(auditRecord?.received_at_epoch)).toBe(true);
    expect(Number(auditRecord?.received_at_epoch)).toBeGreaterThan(0);
    const serializedLogs = loggedLines.join("\n");
    expect(serializedLogs).not.toContain(defaultEnv.SETTLEMENT_SECRET);
    expect(serializedLogs).not.toContain("Nominal Diterima");
    expect(serializedLogs).not.toContain("Shopee Settlement Notification");
  });

  test("silent-drops forged MIME From when SMTP envelope message.from is untrusted (zero setReject, zero fetch, stream unread)", async () => {
    const { bytes } = await loadFixtureBytes("shopeepay-settlement.eml");

    for (const spoofedEnvelope of [
      "attacker@evil.example",
      "noreply@evil-shopeepay.co.id",
      "noreply@sub.shopeepay.co.id",
      "malformed-no-at-sign",
    ]) {
      const { message, setReject, getRawConsumedCount } = createEmailHarness({
        envelopeFrom: spoofedEnvelope,
        rawBytes: bytes,
      });
      const { ctx, waitUntilPromises } = createStrictExecutionContext();

      await handleSettlementEmail(message, defaultEnv, ctx);
      await Promise.all(waitUntilPromises);

      expect(setReject).not.toHaveBeenCalled();
      expect(getRawConsumedCount()).toBe(0);
    }

    expect(fetchCalls).toHaveLength(0);
  });

  test("silent-drops oversized-513kb.eml, rawSize === 0, and spoofed rawSize > 524288 without setReject or fetch", async () => {
    const oversized = await loadFixtureBytes("oversized-513kb.eml");
    expect(oversized.size).toBeGreaterThan(MAX_EMAIL_BYTES);

    const oversizedHarness = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: oversized.bytes,
      rawSizeOverride: oversized.size,
    });
    const ctx1 = createStrictExecutionContext();
    await handleSettlementEmail(oversizedHarness.message, defaultEnv, ctx1.ctx);
    await Promise.all(ctx1.waitUntilPromises);

    expect(oversizedHarness.setReject).not.toHaveBeenCalled();
    expect(oversizedHarness.getRawConsumedCount()).toBe(0);

    const zeroHarness = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: new Uint8Array(0),
      rawSizeOverride: 0,
    });
    const ctx2 = createStrictExecutionContext();
    await handleSettlementEmail(zeroHarness.message, defaultEnv, ctx2.ctx);
    await Promise.all(ctx2.waitUntilPromises);

    expect(zeroHarness.setReject).not.toHaveBeenCalled();
    expect(zeroHarness.getRawConsumedCount()).toBe(0);

    const spoofedSizeHarness = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: oversized.bytes,
      rawSizeOverride: 1024,
    });
    const ctx3 = createStrictExecutionContext();
    await handleSettlementEmail(spoofedSizeHarness.message, defaultEnv, ctx3.ctx);
    await Promise.all(ctx3.waitUntilPromises);

    expect(spoofedSizeHarness.setReject).not.toHaveBeenCalled();
    expect(fetchCalls).toHaveLength(0);
  });

  test("silent-drops deep-nested.eml (> 16 MIME levels) cleanly without throwing, setReject, or fetch", async () => {
    const { bytes } = await loadFixtureBytes("deep-nested.eml");
    const rawBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

    const parsed = await parseSettlementEmail(rawBuffer, "shopeepay.co.id", 1700000000);
    expect(parsed).toBeNull();

    const { message, setReject } = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: bytes,
    });
    const { ctx, waitUntilPromises } = createStrictExecutionContext();

    await handleSettlementEmail(message, defaultEnv, ctx);
    await Promise.all(waitUntilPromises);

    expect(setReject).not.toHaveBeenCalled();
    expect(fetchCalls).toHaveLength(0);
  });

  test("rejects > 32 MIME parts/attachments and > 8 forwarded/recipient addresses (silent-drop, zero fetch)", async () => {
    const boundary = "rkb-parts-limit-boundary";
    const partLines = [
      "From: noreply@shopeepay.co.id",
      "To: settlement@rkb.local",
      "Subject: Excessive Parts Settlement",
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Nominal Diterima: Rp 150.010",
      "Referensi Transaksi: SPAY-20261130-PARTS",
    ];
    for (let i = 1; i <= 33; i++) {
      partLines.push(
        `--${boundary}`,
        "Content-Type: text/plain; charset=utf-8",
        `Content-Disposition: attachment; filename="part-${i}.txt"`,
        "",
        `chunk-${i}`,
      );
    }
    partLines.push(`--${boundary}--`);
    const excessivePartsBytes = new TextEncoder().encode(partLines.join("\r\n"));
    expect(excessivePartsBytes.byteLength).toBeLessThan(MAX_EMAIL_BYTES);

    const partsParsed = await parseSettlementEmail(
      excessivePartsBytes.buffer.slice(
        excessivePartsBytes.byteOffset,
        excessivePartsBytes.byteOffset + excessivePartsBytes.byteLength,
      ),
      "shopeepay.co.id",
      1700000000,
    );
    expect(partsParsed).toBeNull();

    const partsHarness = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: excessivePartsBytes,
    });
    const ctxParts = createStrictExecutionContext();
    await handleSettlementEmail(partsHarness.message, defaultEnv, ctxParts.ctx);
    await Promise.all(ctxParts.waitUntilPromises);
    expect(partsHarness.setReject).not.toHaveBeenCalled();

    const manyAddrEmail = [
      "From: notify@airpay.co.id",
      "To: a1@rkb.local, a2@rkb.local, a3@rkb.local, a4@rkb.local",
      "Cc: c1@rkb.local, c2@rkb.local, c3@rkb.local",
      "Reply-To: r1@rkb.local, r2@rkb.local, r3@rkb.local",
      "Subject: Excessive Forwarded Addresses",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Nominal: Rp 250.025",
      "ID Referensi: AIRPAY-20261130-ADDRS",
    ].join("\r\n");
    const excessiveAddrBytes = new TextEncoder().encode(manyAddrEmail);

    const addrParsed = await parseSettlementEmail(
      excessiveAddrBytes.buffer.slice(
        excessiveAddrBytes.byteOffset,
        excessiveAddrBytes.byteOffset + excessiveAddrBytes.byteLength,
      ),
      "airpay.co.id",
      1700000000,
    );
    expect(addrParsed).toBeNull();

    const addrHarness = createEmailHarness({
      envelopeFrom: "notify@airpay.co.id",
      rawBytes: excessiveAddrBytes,
    });
    const ctxAddr = createStrictExecutionContext();
    await handleSettlementEmail(addrHarness.message, defaultEnv, ctxAddr.ctx);
    await Promise.all(ctxAddr.waitUntilPromises);
    expect(addrHarness.setReject).not.toHaveBeenCalled();
    expect(fetchCalls).toHaveLength(0);
  });

  test("email-ingest wrangler.jsonc enables logs + traces observability, sets allowlist parity, defines env.preprod, and keeps secrets out of vars", async () => {
    const rawBytes = await Bun.file(
      new URL("../src/email-ingest/wrangler.jsonc", import.meta.url),
    ).bytes();
    const parsed = JSON.parse(stripJsonComments(new TextDecoder().decode(rawBytes))) as {
      name?: string;
      main: string;
      compatibility_date: string;
      workers_dev?: boolean;
      observability?: {
        enabled?: boolean;
        logs?: { enabled?: boolean; head_sampling_rate?: number };
        traces?: { enabled?: boolean; head_sampling_rate?: number };
      };
      vars?: Record<string, unknown>;
      env?: { preprod?: unknown };
    };

    expect(parsed.name).toBe("rkb-email-ingest-worker");
    expect(parsed.main).toBe("handler.ts");
    expect(parsed.compatibility_date).toBe("2026-01-01");
    expect(parsed.workers_dev).toBe(false);
    expect(parsed.observability?.enabled).toBe(true);
    expect(parsed.observability?.logs?.enabled).toBe(true);
    expect(parsed.observability?.traces?.enabled).toBe(true);
    expect(parsed.vars?.ALLOWED_SENDER_DOMAINS).toBe("shopee.co.id,shopeepay.co.id,airpay.co.id");
    expect(parsed.env?.preprod).toEqual({
      name: "rkb-email-ingest-worker-preprod",
      workers_dev: true,
    });
    expect(parsed.vars?.SETTLEMENT_SECRET).toBeUndefined();
    for (const key of Object.keys(parsed.vars ?? {})) {
      expect(key).not.toMatch(/secret|token|password|key/i);
    }
  });

  test("MacroDroid settlement artifact targets production WF-04 webhook without staging leakage or hardcoded secrets", async () => {
    const rawText = await Bun.file(
      new URL("../../docs/specs/settlement-matching/artifacts/rkb-qris-settlement.macro", import.meta.url),
    ).text();

    expect(rawText).not.toContain("staging.rkb-chatbot-hobby.my.id");

    const parsed = JSON.parse(rawText) as {
      macro?: {
        localVariables?: Array<{
          m_name?: string;
          m_stringValue?: string;
          description?: string;
        }>;
        m_actionList?: Array<{
          m_classType?: string;
          m_comment?: string;
          requestConfig?: {
            urlToOpen?: string;
          };
        }>;
      };
    };

    const secretVar = parsed.macro?.localVariables?.find(
      (variable) => variable.m_name === "settlement_secret",
    );
    expect(secretVar).toBeDefined();
    expect(secretVar?.m_stringValue).toBe("GANTI_DENGAN_SETTLEMENT_SECRET");
    expect(secretVar?.description).toContain(".env.prod");
    expect(secretVar?.description).not.toContain(".env.preprod");

    const httpActions = (parsed.macro?.m_actionList ?? []).filter(
      (action) => action.m_classType === "HttpRequestAction",
    );
    const attempt1 = httpActions.find((action) => action.m_comment?.includes("Percobaan 1"));
    const retry1 = httpActions.find((action) => action.m_comment?.includes("Retry 1"));

    expect(attempt1?.requestConfig?.urlToOpen).toBe(
      "https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching",
    );
    expect(retry1?.requestConfig?.urlToOpen).toBe(
      "https://n8n.rkb-chatbot-hobby.my.id/webhook/settlement-matching",
    );
  });

  test("completes in linear time (< 50 ms) on pathological ReDoS whitespace and unclosed HTML tag payloads", async () => {
    const makePlainEmail = (body: string): ArrayBuffer => {
      const bytes = new TextEncoder().encode(
        [
          "From: noreply@shopeepay.co.id",
          "To: settlement@rkb.local",
          "Subject: ReDoS Probe",
          "MIME-Version: 1.0",
          "Content-Type: text/plain; charset=utf-8",
          "",
          body,
        ].join("\r\n"),
      );
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    };

    const makeHtmlEmail = (htmlBody: string): ArrayBuffer => {
      const bytes = new TextEncoder().encode(
        [
          "From: notify@airpay.co.id",
          "To: settlement@rkb.local",
          "Subject: HTML ReDoS Probe",
          "MIME-Version: 1.0",
          "Content-Type: text/html; charset=utf-8",
          "",
          htmlBody,
        ].join("\r\n"),
      );
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    };

    const probes: Array<{ label: string; buf: ArrayBuffer }> = [
      { label: "labeled-amount-spaces", buf: makePlainEmail(`Nominal:${" ".repeat(20000)}x`) },
      { label: "unclosed-p-tags", buf: makeHtmlEmail("<p ".repeat(20000)) },
      { label: "repeated-open-angle-brackets", buf: makeHtmlEmail("<".repeat(50000)) },
    ];

    for (const probe of probes) {
      expect(probe.buf.byteLength).toBeLessThanOrEqual(MAX_EMAIL_BYTES);
      const t0 = performance.now();
      const result = await parseSettlementEmail(probe.buf, "shopeepay.co.id", 1700000000);
      const elapsedMs = performance.now() - t0;
      expect(result).toBeNull();
      expect(elapsedMs).toBeLessThan(50);
    }
  });

  test("drops > 32 inline text/plain parts (40 and 1500 parts <= 512 KB) pre-parse in < 50 ms without calling PostalMime.parse", async () => {
    const buildInlineMultipart = (partCount: number, boundaryHeader: string, boundary: string) => {
      const lines = [
        "From: noreply@shopeepay.co.id",
        "To: settlement@rkb.local",
        "Subject: Inline Part Bomb",
        "MIME-Version: 1.0",
        boundaryHeader,
        "",
        `--${boundary}`,
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Nominal Diterima: Rp 150.010",
        "Referensi Transaksi: SPAY-20261130-INLINE",
      ];
      for (let i = 2; i <= partCount; i++) {
        lines.push(
          `--${boundary}`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          `p${i}`,
        );
      }
      lines.push(`--${boundary}--`);
      const bytes = new TextEncoder().encode(lines.join("\r\n"));
      expect(bytes.byteLength).toBeLessThanOrEqual(MAX_EMAIL_BYTES);
      return {
        bytes,
        buf: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    };

    const bomb40 = buildInlineMultipart(
      40,
      "Content-Type: multipart/mixed; BOUNDARY=inline-bomb-40",
      "inline-bomb-40",
    );
    const bomb1500 = buildInlineMultipart(
      1500,
      'Content-Type: multipart/mixed; boundary="inline-bomb-1500"',
      "inline-bomb-1500",
    );

    const postalSpy = spyOn(PostalMime, "parse");
    try {
      for (const bomb of [bomb40, bomb1500]) {
        const t0 = performance.now();
        const parsed = await parseSettlementEmail(bomb.buf, "shopeepay.co.id", 1700000000);
        const elapsedMs = performance.now() - t0;
        expect(parsed).toBeNull();
        expect(elapsedMs).toBeLessThan(50);

        const harness = createEmailHarness({
          envelopeFrom: "noreply@shopeepay.co.id",
          rawBytes: bomb.bytes,
        });
        const exec = createStrictExecutionContext();
        await handleSettlementEmail(harness.message, defaultEnv, exec.ctx);
        await Promise.all(exec.waitUntilPromises);
        expect(harness.setReject).not.toHaveBeenCalled();
      }
      expect(postalSpy).not.toHaveBeenCalled();
      expect(fetchCalls).toHaveLength(0);
    } finally {
      postalSpy.mockRestore();
    }

    // Exactly 32 inline parts passes pre-parse guard and extracts settlement fields cleanly
    const exact32 = buildInlineMultipart(
      32,
      'Content-Type: multipart/mixed; boundary="inline-ok-32"',
      "inline-ok-32",
    );
    const parsed32 = await parseSettlementEmail(exact32.buf, "shopeepay.co.id", 1700000000);
    expect(parsed32).toEqual({
      settlement_ref_id: "SPAY-20261130-INLINE",
      amount_paid: 150010,
      sender_domain: "shopeepay.co.id",
      received_at_epoch: 1700000000,
    });
  });

  test("aborts and cancels multi-chunk raw stream > 512 KB when message.rawSize is spoofed smaller and accepts optional canBeForwarded", async () => {
    let pullCount = 0;
    let streamCancelled = false;
    const chunk64Kb = new Uint8Array(64 * 1024).fill(0x41);
    const oversizedMultiChunk = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        if (pullCount <= 12) {
          controller.enqueue(chunk64Kb);
        } else {
          controller.close();
        }
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const setReject = mock((_reason: string) => {});
    const messageWithoutCanBeForwarded: Parameters<typeof handleSettlementEmail>[0] = {
      from: "noreply@shopeepay.co.id",
      to: "settlement@rkb.local",
      headers: new Headers(),
      raw: oversizedMultiChunk,
      rawSize: 1024,
      setReject,
      forward: async () => ({}),
      reply: async () => ({}),
    };
    const { ctx, waitUntilPromises } = createStrictExecutionContext();

    await handleSettlementEmail(messageWithoutCanBeForwarded, defaultEnv, ctx);
    await Promise.all(waitUntilPromises);

    expect(setReject).not.toHaveBeenCalled();
    expect(streamCancelled).toBe(true);
    // 9 chunks * 64 KB = 576 KB > 512 KB cap; stops before pulling all 12 chunks
    expect(pullCount).toBe(9);
    expect(fetchCalls).toHaveLength(0);
  });

  test("dispatchSettlementWebhook retries 503->503->200, never retries 401 or 200, and cancels every response body", async () => {
    const samplePayload: SettlementWebhookPayload = {
      settlement_ref_id: "SPAY-RETRY-001",
      amount_paid: 150010,
      sender_domain: "shopeepay.co.id",
      received_at_epoch: 1700000000,
    };

    const makeTrackedResponse = (
      bodyObj: Record<string, unknown>,
      status: number,
      cancelledFlags: boolean[],
    ): Response => {
      const idx = cancelledFlags.length;
      cancelledFlags.push(false);
      const encoded = new TextEncoder().encode(JSON.stringify(bodyObj));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded);
          controller.close();
        },
        cancel() {
          cancelledFlags[idx] = true;
        },
      });
      return new Response(stream, {
        status,
        headers: { "Content-Type": "application/json" },
      });
    };

    // 1. 503 -> 503 -> 200 retries twice (3 attempts) and cancels all 3 response bodies
    const cancelled503: boolean[] = [];
    const statuses503 = [503, 503, 200];
    let idx503 = 0;
    fetchSpy!.mockImplementation(async (input, init) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        bodyText: typeof init?.body === "string" ? init.body : "",
      });
      const status = statuses503[idx503++] ?? 200;
      return makeTrackedResponse({ status }, status, cancelled503);
    });

    await dispatchSettlementWebhook(defaultEnv, samplePayload, "trace-503", {
      retryDelaysMs: [0, 0],
    });
    expect(fetchCalls).toHaveLength(3);
    expect(cancelled503).toEqual([true, true, true]);

    // 2. 401 does NOT retry (1 attempt, body cancelled)
    fetchCalls = [];
    const cancelled401: boolean[] = [];
    fetchSpy!.mockImplementation(async (input, init) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        bodyText: typeof init?.body === "string" ? init.body : "",
      });
      return makeTrackedResponse({ code: "RKB_SETTLEMENT_UNAUTHORIZED" }, 401, cancelled401);
    });

    await dispatchSettlementWebhook(defaultEnv, samplePayload, "trace-401", {
      retryDelaysMs: [0, 0],
    });
    expect(fetchCalls).toHaveLength(1);
    expect(cancelled401).toEqual([true]);

    // 3. 200 does NOT retry (1 attempt, body cancelled)
    fetchCalls = [];
    const cancelled200: boolean[] = [];
    fetchSpy!.mockImplementation(async (input, init) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        bodyText: typeof init?.body === "string" ? init.body : "",
      });
      return makeTrackedResponse({ ok: true, outcome: "paid" }, 200, cancelled200);
    });

    await dispatchSettlementWebhook(defaultEnv, samplePayload, "trace-200", {
      retryDelaysMs: [0, 0],
    });
    expect(fetchCalls).toHaveLength(1);
    expect(cancelled200).toEqual([true]);

    // 4. Network throw -> 503 -> 200 retries and succeeds
    fetchCalls = [];
    const cancelledNetRecovery: boolean[] = [];
    let netAttempt = 0;
    fetchSpy!.mockImplementation(async (input, init) => {
      netAttempt += 1;
      fetchCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        bodyText: typeof init?.body === "string" ? init.body : "",
      });
      if (netAttempt === 1) {
        throw new Error("Simulated ECONNRESET");
      }
      if (netAttempt === 2) {
        return makeTrackedResponse({ code: "RKB_REDIS_UNAVAILABLE" }, 503, cancelledNetRecovery);
      }
      return makeTrackedResponse({ ok: true, outcome: "paid" }, 200, cancelledNetRecovery);
    });

    await dispatchSettlementWebhook(defaultEnv, samplePayload, "trace-net-recover", {
      retryDelaysMs: [0, 0],
    });
    expect(fetchCalls).toHaveLength(3);
    expect(cancelledNetRecovery).toEqual([true, true]);

    // 5. Exhausted 503 x 3 resolves cleanly after 3 attempts and cancels all 3 bodies
    fetchCalls = [];
    const cancelledExhausted: boolean[] = [];
    fetchSpy!.mockImplementation(async (input, init) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        bodyText: typeof init?.body === "string" ? init.body : "",
      });
      return makeTrackedResponse({ code: "RKB_REDIS_UNAVAILABLE" }, 503, cancelledExhausted);
    });

    await dispatchSettlementWebhook(defaultEnv, samplePayload, "trace-503-exhausted", {
      retryDelaysMs: [0, 0],
    });
    expect(fetchCalls).toHaveLength(3);
    expect(cancelledExhausted).toEqual([true, true, true]);
  });

  test("handleSettlementEmail retries 503 -> 200 and logs dispatch_ok: false on exhausted 503 without throwing or leaking secrets", async () => {
    const { bytes } = await loadFixtureBytes("shopeepay-settlement.eml");

    // 1. 503 -> 200 retry succeeds cleanly
    const statusesRetry = [503, 200];
    let idxRetry = 0;
    fetchSpy!.mockImplementation(async (input, init) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        bodyText: typeof init?.body === "string" ? init.body : "",
      });
      const status = statusesRetry[idxRetry++] ?? 200;
      return new Response(JSON.stringify({ status }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    });

    const { message: msgRetry } = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: bytes,
    });
    const { ctx: ctxRetry, waitUntilPromises: waitRetry } = createStrictExecutionContext();
    const retryLogs: string[] = [];
    const retryLogSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      retryLogs.push(args.map((arg) => String(arg)).join(" "));
    });
    const retryErrSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      retryLogs.push(args.map((arg) => String(arg)).join(" "));
    });

    try {
      await handleSettlementEmail(msgRetry, defaultEnv, ctxRetry, { retryDelaysMs: [0, 0] });
      await Promise.all(waitRetry);
    } finally {
      retryLogSpy.mockRestore();
      retryErrSpy.mockRestore();
    }

    expect(fetchCalls).toHaveLength(2);
    const retryAudit = retryLogs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "email_ingest_eod_audit");
    expect(retryAudit).toBeDefined();
    expect(retryAudit?.dispatch_ok).toBe(true);
    expect(retryAudit?.webhook_status).toBe(200);
    expect(retryAudit?.dispatch_attempts).toBe(2);
    expect(retryLogs.join("\n")).not.toContain(defaultEnv.SETTLEMENT_SECRET);

    // 2. Exhausted 503 x 3 resolves without throwing and logs dispatch_ok: false, webhook_status: 503
    fetchCalls = [];
    fetchSpy!.mockImplementation(async (input, init) => {
      fetchCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: normalizeHeaders(init?.headers),
        bodyText: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(JSON.stringify({ code: "RKB_REDIS_UNAVAILABLE" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    });

    const { message: msgExhausted } = createEmailHarness({
      envelopeFrom: "noreply@shopeepay.co.id",
      rawBytes: bytes,
    });
    const { ctx: ctxExhausted, waitUntilPromises: waitExhausted } = createStrictExecutionContext();
    const exhaustedLogs: string[] = [];
    const exhaustedLogSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      exhaustedLogs.push(args.map((arg) => String(arg)).join(" "));
    });
    const exhaustedErrSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      exhaustedLogs.push(args.map((arg) => String(arg)).join(" "));
    });

    try {
      await handleSettlementEmail(msgExhausted, defaultEnv, ctxExhausted, {
        retryDelaysMs: [0, 0],
      });
      await Promise.all(waitExhausted);
    } finally {
      exhaustedLogSpy.mockRestore();
      exhaustedErrSpy.mockRestore();
    }

    expect(fetchCalls).toHaveLength(3);
    const exhaustedAudit = exhaustedLogs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "email_ingest_eod_audit");
    expect(exhaustedAudit).toBeDefined();
    expect(exhaustedAudit?.dispatch_ok).toBe(false);
    expect(exhaustedAudit?.webhook_status).toBe(503);
    expect(exhaustedAudit?.dispatch_attempts).toBe(3);
    const serializedExhausted = exhaustedLogs.join("\n");
    expect(serializedExhausted).not.toContain(defaultEnv.SETTLEMENT_SECRET);
    expect(serializedExhausted).not.toContain("Nominal Diterima");
    expect(serializedExhausted).not.toContain("From:");
  });
});

// ---------------------------------------------------------------------------
// Suite 2: WF-04 Settlement Workflow & Real Redis 7.2 Lua CAS (RKB-10)
// ---------------------------------------------------------------------------

describe("BC3 n8n WF-04 Settlement Matching & Redis 7.2 Lua CAS (RKB-10)", () => {
  let redisProc: ReturnType<typeof Bun.spawn> | null = null;
  let redisHost = "127.0.0.1";
  let redisPort = 0;

  async function cmd(args: readonly (string | number)[], timeoutMs = 2000): Promise<unknown> {
    return redisCommand(redisHost, redisPort, args, timeoutMs);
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
        // External test Redis is not running; spawn isolated ephemeral Redis 7.2 below.
      }
    }

    redisPort = await getFreePort();
    redisProc = Bun.spawn(
      [
        "mise",
        "x",
        "redis",
        "--",
        "redis-server",
        "--port",
        String(redisPort),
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
  });

  afterAll(async () => {
    if (redisProc) {
      redisProc.kill();
      await redisProc.exited;
      redisProc = null;
    }
  });

  beforeEach(async () => {
    await cmd(["FLUSHALL"]);
    await cmd(["SCRIPT", "FLUSH"]);
  });

  test("wf04-settlement.json satisfies Webhook v2+, active=false, <=25 nodes, rkb_internal, continueErrorOutput + main[1], and retry caps", async () => {
    const wf = await loadWf04();
    const rawSerialized = JSON.stringify(wf);

    expect(wf.active).toBe(false);
    expect(Array.isArray(wf.nodes)).toBe(true);
    expect(wf.nodes.length).toBeGreaterThanOrEqual(5);
    expect(wf.nodes.length).toBeLessThanOrEqual(25);
    expect(rawSerialized.includes("app_internal")).toBe(false);

    const webhook = wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook");
    expect(webhook).not.toBeUndefined();
    expect(webhook!.typeVersion).toBeGreaterThanOrEqual(2);
    expect(webhook!.parameters.httpMethod).toBe("POST");
    expect(webhook!.parameters.path).toBe("settlement-matching");
    expect(webhook!.parameters.responseMode).toBe("responseNode");

    const fallibleTypes = new Set([
      "n8n-nodes-base.httpRequest",
      "n8n-nodes-base.googleSheets",
      "n8n-nodes-base.redis",
      "n8n-nodes-base.executeWorkflow",
    ]);
    const fallibleNodes = wf.nodes.filter((n) => {
      if (fallibleTypes.has(n.type)) return true;
      if (n.type === "n8n-nodes-base.code") {
        const jsCode = String(n.parameters.jsCode ?? "");
        return jsCode.includes("rkb-redis") || jsCode.includes("createConnection");
      }
      return false;
    });
    expect(fallibleNodes.length).toBeGreaterThanOrEqual(2);

    for (const node of fallibleNodes) {
      expect(node.onError).toBe("continueErrorOutput");
      const mainConns = wf.connections[node.name]?.main;
      expect(Array.isArray(mainConns?.[1])).toBe(true);
      expect(mainConns![1]!.length).toBeGreaterThanOrEqual(1);
      if (node.retryOnFail || node.maxTries !== undefined || node.waitBetweenTries !== undefined) {
        expect(node.maxTries).toBeLessThanOrEqual(5);
        expect(node.waitBetweenTries).toBeLessThanOrEqual(5000);
      }
    }

    const redisCasNode = findRedisCasNode(wf);
    expect(redisCasNode.retryOnFail).toBe(true);
    expect(redisCasNode.maxTries).toBeLessThanOrEqual(5);
    expect(redisCasNode.waitBetweenTries).toBeLessThanOrEqual(5000);

    const sheetsNode = wf.nodes.find((n) => n.type === "n8n-nodes-base.googleSheets");
    expect(sheetsNode).not.toBeUndefined();
    expect(sheetsNode!.alwaysOutputData).toBe(true);
    expect(sheetsNode!.retryOnFail).toBe(true);
    expect(sheetsNode!.maxTries).toBeLessThanOrEqual(5);
    expect(sheetsNode!.waitBetweenTries).toBeLessThanOrEqual(5000);

    const authCodeNode = wf.nodes.find(
      (n) =>
        n.type === "n8n-nodes-base.code" &&
        String(n.parameters.jsCode ?? "").includes("timingSafeEqual"),
    );
    expect(authCodeNode).not.toBeUndefined();
    expect(String(authCodeNode!.parameters.jsCode)).toContain("sha256");

    const responders = wf.nodes.filter((n) => n.type === "n8n-nodes-base.respondToWebhook");
    const serializedResponders = JSON.stringify(responders);
    expect(serializedResponders).toContain("RKB_SETTLEMENT_UNAUTHORIZED");
    expect(serializedResponders).toContain("RKB_SETTLEMENT_INVALID_BODY");
    expect(serializedResponders).toContain("RKB_REDIS_UNAVAILABLE");
    expect(serializedResponders).toContain("auto_refund");
  });

  test("executes wf04-settlement.json graph for 401 unauthorized, 400 invalid body, 503 Redis unavailable, and 200 PAID surviving Sheets failure", async () => {
    const wf = await loadWf04();

    // 401 on missing, short wrong, and same-length wrong X-Settlement-Secret
    for (const headers of [
      {},
      { "x-settlement-secret": "wrong" },
      { "x-settlement-secret": "X".repeat(WF04_SETTLEMENT_SECRET.length) },
    ] as Record<string, string>[]) {
      const res401 = await executeWf04Graph(
        wf,
        {
          headers,
          body: {
            settlement_ref_id: "SPAY-401",
            amount_paid: 150010,
            sender_domain: "shopeepay.co.id",
            received_at_epoch: 1700000000,
          },
        },
        { redisPort },
      );
      expect(res401.status).toBe(401);
      expect(res401.body.code).toBe("RKB_SETTLEMENT_UNAUTHORIZED");
    }

    // 400 on invalid webhook body
    for (const invalidBody of [
      {},
      { settlement_ref_id: "", amount_paid: 150010 },
      { settlement_ref_id: "SPAY-BAD-AMT", amount_paid: 0 },
      { settlement_ref_id: "SPAY-FLOAT-AMT", amount_paid: 150010.5 },
    ]) {
      const res400 = await executeWf04Graph(
        wf,
        {
          headers: { "x-settlement-secret": WF04_SETTLEMENT_SECRET },
          body: invalidBody,
        },
        { redisPort },
      );
      expect(res400.status).toBe(400);
      expect(res400.body.code).toBe("RKB_SETTLEMENT_INVALID_BODY");
    }
    expect(await cmd(["DBSIZE"])).toBe(0);

    // 503 when Redis is unreachable (via continueErrorOutput main[1])
    const res503 = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": WF04_SETTLEMENT_SECRET },
        body: {
          settlement_ref_id: "SPAY-503",
          amount_paid: 150010,
          sender_domain: "shopeepay.co.id",
          received_at_epoch: 1700000000,
        },
      },
      { redisPort, redisDown: true },
    );
    expect(res503.status).toBe(503);
    expect(res503.body.code).toBe("RKB_REDIS_UNAVAILABLE");

    // 200 PAID when Sheets fails downstream (Redis PAID stays authoritative)
    const now = 1700000000;
    const expiresAt = now + 1800;
    const pendingRecord: PendingNominalRecord = {
      order_id: "ORD-WF04-SHEETS-ERR",
      subtotal_idr: 150000,
      unique_code: 10,
      expires_at: expiresAt,
    };
    await cmd(["SET", "order:ORD-WF04-SHEETS-ERR:status", "PENDING_PAYMENT"]);
    await cmd(["ZADD", "active_codes:150000", expiresAt, "10"]);
    await cmd(["SET", "pending_nominal:150010", JSON.stringify(pendingRecord), "EX", 1800]);

    const resPaidSheetsErr = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": WF04_SETTLEMENT_SECRET },
        body: {
          settlement_ref_id: "SPAY-20261130-SHEETS-ERR",
          amount_paid: 150010,
          sender_domain: "shopeepay.co.id",
          received_at_epoch: now,
        },
      },
      { redisPort, sheetsDown: true },
    );

    expect(resPaidSheetsErr.status).toBe(200);
    expect(resPaidSheetsErr.body.outcome).toBe("paid");
    expect(resPaidSheetsErr.body.auto_refund).toBe(false);
    expect(resPaidSheetsErr.sheetsCalls).toBe(1);
    expect(await cmd(["GET", "order:ORD-WF04-SHEETS-ERR:status"])).toBe("PAID");
    expect(await cmd(["ZSCORE", "active_codes:150000", "10"])).toBeNull();
    expect(await cmd(["GET", "pending_nominal:150010"])).toBeNull();

    // 200 RKB_SETTLEMENT_PAID when Update Pesanan_B2B PAID matches 0 rows ([] -> [{}] via alwaysOutputData: true)
    const zeroRowPending: PendingNominalRecord = {
      order_id: "ORD-WF04-ZERO-ROWS",
      subtotal_idr: 175000,
      unique_code: 12,
      expires_at: expiresAt,
    };
    await cmd(["SET", "order:ORD-WF04-ZERO-ROWS:status", "PENDING_PAYMENT"]);
    await cmd(["ZADD", "active_codes:175000", expiresAt, "12"]);
    await cmd(["SET", "pending_nominal:175012", JSON.stringify(zeroRowPending), "EX", 1800]);

    const resZeroRows = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": WF04_SETTLEMENT_SECRET },
        body: {
          settlement_ref_id: "SPAY-20261130-ZERO-ROWS",
          amount_paid: 175012,
          sender_domain: "shopeepay.co.id",
          received_at_epoch: now,
        },
      },
      { redisPort, sheetsZeroRows: true },
    );
    expect(resZeroRows.status).toBe(200);
    expect(resZeroRows.body.code).toBe("RKB_SETTLEMENT_PAID");
    expect(resZeroRows.body.outcome).toBe("paid");
    expect(resZeroRows.body.order_id).toBe("ORD-WF04-ZERO-ROWS");
    expect(resZeroRows.body.settlement_ref_id).toBe("SPAY-20261130-ZERO-ROWS");
    expect(resZeroRows.body.amount_paid).toBe(175012);
    expect(resZeroRows.body.auto_refund).toBe(false);
    expect(resZeroRows.sheetsCalls).toBe(1);

    // 200 RKB_SETTLEMENT_PAID when Redis TCP reply is dropped after commit and retryOnFail re-invokes with same exec_id
    const tcpDropPending: PendingNominalRecord = {
      order_id: "ORD-WF04-TCP-RETRY",
      subtotal_idr: 190000,
      unique_code: 14,
      expires_at: expiresAt,
    };
    await cmd(["SET", "order:ORD-WF04-TCP-RETRY:status", "PENDING_PAYMENT"]);
    await cmd(["ZADD", "active_codes:190000", expiresAt, "14"]);
    await cmd(["SET", "pending_nominal:190014", JSON.stringify(tcpDropPending), "EX", 1800]);

    const resTcpRetry = await executeWf04Graph(
      wf,
      {
        headers: { "x-settlement-secret": WF04_SETTLEMENT_SECRET },
        body: {
          settlement_ref_id: "SPAY-20261130-TCP-RETRY",
          amount_paid: 190014,
          sender_domain: "shopeepay.co.id",
          received_at_epoch: now,
        },
      },
      { redisPort, dropFirstRedisReplyAfterCommit: true },
    );
    expect(resTcpRetry.status).toBe(200);
    expect(resTcpRetry.body.code).toBe("RKB_SETTLEMENT_PAID");
    expect(resTcpRetry.body.outcome).toBe("paid");
    expect(resTcpRetry.body.order_id).toBe("ORD-WF04-TCP-RETRY");
    expect(resTcpRetry.redisAttempts).toBe(2);
    expect(resTcpRetry.sheetsCalls).toBe(1);
    expect(await cmd(["GET", "order:ORD-WF04-TCP-RETRY:status"])).toBe("PAID");
  });

  test("executes real inline Redis Lua CAS script from wf04-settlement.json across all 6 settlement outcomes on Redis 7.2", async () => {
    const wf = await loadWf04();
    const luaCas = await extractSettleLuaScript(wf);

    const runCas = async (
      refId: string,
      amountPaid: number,
      nowEpoch: number,
      execId = `exec-${refId}`,
    ) => {
      const raw = (await cmd([
        "EVAL",
        luaCas,
        4,
        `idemp:settle:${refId}`,
        `pending_nominal:${amountPaid}`,
        "order:",
        "active_codes:",
        nowEpoch,
        amountPaid,
        refId,
        execId,
      ])) as string;
      return JSON.parse(raw) as {
        outcome: string;
        order_id?: string;
        subtotal_idr?: number;
        unique_code?: number;
        auto_refund: boolean;
      };
    };

    // 1. active_pending_payment -> PAID, ZSET code released, pending_nominal deleted, idemp EX 86400
    const baseNow = 1700001000;
    const activeExp = baseNow + 1800;
    const activePending: PendingNominalRecord = {
      order_id: "ORD-ACTIVE-101",
      subtotal_idr: 150000,
      unique_code: 10,
      expires_at: activeExp,
    };
    await cmd(["SET", "order:ORD-ACTIVE-101:status", "PENDING_PAYMENT"]);
    await cmd(["ZADD", "active_codes:150000", activeExp, "10", activeExp + 200, "11"]);
    await cmd(["SET", "pending_nominal:150010", JSON.stringify(activePending), "EX", 1800]);

    const resActive = await runCas("SPAY-20261130-001", 150010, baseNow, "exec-same-101");
    expect(resActive.outcome).toBe("paid");
    expect(resActive.order_id).toBe("ORD-ACTIVE-101");
    expect(resActive.auto_refund).toBe(false);
    expect(await cmd(["GET", "order:ORD-ACTIVE-101:status"])).toBe("PAID");
    expect(await cmd(["ZSCORE", "active_codes:150000", "10"])).toBeNull();
    expect(await cmd(["ZSCORE", "active_codes:150000", "11"])).toBe(String(activeExp + 200));
    expect(await cmd(["GET", "pending_nominal:150010"])).toBeNull();

    const storedIdempRaw = await cmd(["GET", "idemp:settle:SPAY-20261130-001"]);
    expect(typeof storedIdempRaw).toBe("string");
    const storedIdemp = JSON.parse(storedIdempRaw as string) as {
      exec_id: string;
      result: { outcome: string; order_id: string; subtotal_idr: number; unique_code: number; auto_refund: boolean };
    };
    expect(storedIdemp).toEqual({
      exec_id: "exec-same-101",
      result: {
        outcome: "paid",
        order_id: "ORD-ACTIVE-101",
        subtotal_idr: 150000,
        unique_code: 10,
        auto_refund: false,
      },
    });
    const idempTtl = (await cmd(["TTL", "idemp:settle:SPAY-20261130-001"])) as number;
    expect(idempTtl).toBeGreaterThan(86380);
    expect(idempTtl).toBeLessThanOrEqual(86400);

    // 1b. Same exec_id re-invocation after commit returns cached { outcome: "paid", order_id, ... } without mutating Redis
    const resSameExecRetry = await runCas("SPAY-20261130-001", 150010, baseNow + 1, "exec-same-101");
    expect(resSameExecRetry).toEqual({
      outcome: "paid",
      order_id: "ORD-ACTIVE-101",
      subtotal_idr: 150000,
      unique_code: 10,
      auto_refund: false,
    });
    expect(await cmd(["ZSCORE", "active_codes:150000", "11"])).toBe(String(activeExp + 200));

    // 2. duplicate_settlement_ref_id with distinct exec_id -> duplicate_ref, zero mutation to active order/ZSET
    const dupOrderPending: PendingNominalRecord = {
      order_id: "ORD-DUP-102",
      subtotal_idr: 250000,
      unique_code: 25,
      expires_at: activeExp,
    };
    await cmd(["SET", "order:ORD-DUP-102:status", "PENDING_PAYMENT"]);
    await cmd(["ZADD", "active_codes:250000", activeExp, "25"]);
    await cmd(["SET", "pending_nominal:250025", JSON.stringify(dupOrderPending), "EX", 1800]);

    const resDup = await runCas("SPAY-20261130-001", 250025, baseNow + 10, "exec-distinct-202");
    expect(resDup.outcome).toBe("duplicate_ref");
    expect(resDup.auto_refund).toBe(false);
    expect(await cmd(["GET", "order:ORD-DUP-102:status"])).toBe("PENDING_PAYMENT");
    expect(await cmd(["ZSCORE", "active_codes:250000", "25"])).toBe(String(activeExp));
    expect(await cmd(["GET", "pending_nominal:250025"])).toBe(JSON.stringify(dupOrderPending));

    // 3. unmatched_amount_paid -> unmatched_nominal, unrelated state preserved
    const resUnmatched = await runCas("AIRPAY-20261130-UNMATCHED", 999010, baseNow + 20);
    expect(resUnmatched.outcome).toBe("unmatched_nominal");
    expect(resUnmatched.auto_refund).toBe(false);
    expect(await cmd(["GET", "order:ORD-DUP-102:status"])).toBe("PENDING_PAYMENT");
    expect(await cmd(["ZSCORE", "active_codes:250000", "25"])).toBe(String(activeExp));

    // 4. expired_order_status -> expired_order, EXPIRED preserved, auto_refund: false
    const expStatusPending: PendingNominalRecord = {
      order_id: "ORD-EXP-103",
      subtotal_idr: 300000,
      unique_code: 15,
      expires_at: activeExp,
    };
    await cmd(["SET", "order:ORD-EXP-103:status", "EXPIRED"]);
    await cmd(["ZADD", "active_codes:300000", activeExp, "15"]);
    await cmd(["SET", "pending_nominal:300015", JSON.stringify(expStatusPending), "EX", 1800]);

    const resExpiredStatus = await runCas("SPAY-20261130-EXP-STATUS", 300015, baseNow + 30);
    expect(resExpiredStatus.outcome).toBe("expired_order");
    expect(resExpiredStatus.order_id).toBe("ORD-EXP-103");
    expect(resExpiredStatus.auto_refund).toBe(false);
    expect(await cmd(["GET", "order:ORD-EXP-103:status"])).toBe("EXPIRED");

    // 5. Late settlement (status === PENDING_PAYMENT but now > expires_at) -> expired_order, NOT PAID
    const lateExp = baseNow + 500;
    const latePending: PendingNominalRecord = {
      order_id: "ORD-LATE-104",
      subtotal_idr: 350000,
      unique_code: 18,
      expires_at: lateExp,
    };
    await cmd(["SET", "order:ORD-LATE-104:status", "PENDING_PAYMENT"]);
    await cmd(["ZADD", "active_codes:350000", lateExp, "18"]);
    await cmd(["SET", "pending_nominal:350018", JSON.stringify(latePending), "EX", 1800]);

    const resLate = await runCas("SPAY-20261130-LATE", 350018, lateExp + 1);
    expect(resLate.outcome).toBe("expired_order");
    expect(resLate.order_id).toBe("ORD-LATE-104");
    expect(resLate.auto_refund).toBe(false);
    expect(await cmd(["GET", "order:ORD-LATE-104:status"])).toBe("PENDING_PAYMENT");

    // 6. cancelled_order (status === CANCELLED) -> cancelled_order, CANCELLED preserved
    const cancelledPending: PendingNominalRecord = {
      order_id: "ORD-CAN-105",
      subtotal_idr: 400000,
      unique_code: 20,
      expires_at: activeExp,
    };
    await cmd(["SET", "order:ORD-CAN-105:status", "CANCELLED"]);
    await cmd(["ZADD", "active_codes:400000", activeExp, "20"]);
    await cmd(["SET", "pending_nominal:400020", JSON.stringify(cancelledPending), "EX", 1800]);

    const resCancelled = await runCas("AIRPAY-20261130-CANCELLED", 400020, baseNow + 40);
    expect(resCancelled.outcome).toBe("cancelled_order");
    expect(resCancelled.order_id).toBe("ORD-CAN-105");
    expect(resCancelled.auto_refund).toBe(false);
    expect(await cmd(["GET", "order:ORD-CAN-105:status"])).toBe("CANCELLED");

    // 7. Boundary now === expires_at (now <= expires_at per TECH-009 §3.2/§3.3) -> PAID
    const exactExp = baseNow + 700;
    const boundaryPending: PendingNominalRecord = {
      order_id: "ORD-BOUND-106",
      subtotal_idr: 450000,
      unique_code: 22,
      expires_at: exactExp,
    };
    await cmd(["SET", "order:ORD-BOUND-106:status", "PENDING_PAYMENT"]);
    await cmd(["ZADD", "active_codes:450000", exactExp, "22"]);
    await cmd(["SET", "pending_nominal:450022", JSON.stringify(boundaryPending), "EX", 1800]);

    const resBoundary = await runCas("SPAY-20261130-BOUNDARY", 450022, exactExp, "exec-boundary");
    expect(resBoundary.outcome).toBe("paid");
    expect(resBoundary.order_id).toBe("ORD-BOUND-106");
    expect(resBoundary.auto_refund).toBe(false);
    expect(await cmd(["GET", "order:ORD-BOUND-106:status"])).toBe("PAID");
    expect(await cmd(["ZSCORE", "active_codes:450000", "22"])).toBeNull();
    expect(await cmd(["GET", "pending_nominal:450022"])).toBeNull();
  });
});
