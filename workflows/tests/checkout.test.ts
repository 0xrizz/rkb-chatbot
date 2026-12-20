import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { validateInvoiceRequest } from "../../workers/src/pdf/sanitize";
import { computeCrc16CcittFalse } from "../../workers/src/qris/crc16";
import { mutateStaticQrisToDynamic } from "../../workers/src/qris/tlv";

const nodeRequire = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF07_PATH = path.join(REPO_ROOT, "workflows", "wf07-checkout.json");
const PREPROD_COMPOSE_PATH = path.join(REPO_ROOT, "docker-compose.preprod.yml");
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

interface BinaryPayload {
  data: string;
  mimeType?: string;
  fileName?: string;
}

interface WorkflowItem {
  json: Record<string, unknown>;
  binary?: Record<string, BinaryPayload>;
  pairedItem?: { item: number } | number;
}

interface RecordedTgMessage {
  chat_id: string | number;
  parse_mode?: string;
  text: string;
  status: number;
}

interface RecordedTgPhoto {
  chat_id: string;
  parse_mode?: string;
  caption: string;
  fileName: string;
  mimeType: string;
  photoBytes: Buffer;
  reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> };
}

interface RecordedQrisRequest {
  headers: Record<string, string>;
  body: Record<string, unknown>;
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
  nodeOutputs?: Map<string, WorkflowItem[]>,
): unknown {
  if (typeof raw !== "string") return raw;
  if (!raw.startsWith("=")) return raw;
  const expr = raw.slice(1).trim();
  const clean = expr.startsWith("{{") && expr.endsWith("}}") ? expr.slice(2, -2).trim() : expr;
  const $json = items[itemIndex]?.json ?? {};
  const $ = makeNodeLookup(nodeOutputs ?? new Map<string, WorkflowItem[]>(), itemIndex);
  const fn = new Function("$json", "$env", "$", `return (${clean});`);
  return fn($json, envVars, $);
}

function evalIfNode(
  node: N8nNode,
  items: WorkflowItem[],
  itemIndex: number,
  envVars: Record<string, string>,
  nodeOutputs?: Map<string, WorkflowItem[]>,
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
    const left = evalN8nExpr(c.leftValue, items, itemIndex, envVars, nodeOutputs);
    const right = evalN8nExpr(c.rightValue, items, itemIndex, envVars, nodeOutputs);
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

interface RunWf07Options {
  qrisMockPort?: number;
  httpTimeoutOverrideMs?: number;
  triggerMode?: "executeWorkflow" | "webhook";
  webhookHeaders?: Record<string, string>;
  webhookRawBody?: unknown;
  onSheetsAppend?: (
    cols: Record<string, unknown>,
    node: N8nNode,
  ) => Promise<Record<string, unknown>>;
}

function makeNodeLookup(
  nodeOutputs: Map<string, WorkflowItem[]>,
  currentItemIndex = 0,
): (nodeName: string) => {
  isExecuted: boolean;
  first: () => WorkflowItem | undefined;
  item: WorkflowItem | undefined;
  all: () => WorkflowItem[];
  itemMatching: (idx: number) => WorkflowItem | undefined;
} {
  return (nodeName: string) => {
    const items = nodeOutputs.get(nodeName);
    return {
      isExecuted: items !== undefined,
      first: () => items?.[0],
      get item() {
        return items?.[currentItemIndex] ?? items?.[0];
      },
      all: () => items ?? [],
      itemMatching: (idx: number) => items?.[idx],
    };
  };
}

async function runWf07(
  wf: N8nWorkflow,
  input: Record<string, unknown>,
  envVars: Record<string, string>,
  tgMockPort: number,
  options: RunWf07Options = {},
): Promise<{
  executedNodes: string[];
  nodeOutputs: Map<string, WorkflowItem[]>;
  webhookResponses: Array<{ statusCode: number; body: unknown }>;
}> {
  const triggerMode = options.triggerMode ?? "executeWorkflow";
  const triggerNode =
    triggerMode === "webhook"
      ? wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook")
      : wf.nodes.find((n) => n.type === "n8n-nodes-base.executeWorkflowTrigger");
  if (!triggerNode) {
    throw new Error(
      triggerMode === "webhook"
        ? "WF-07 missing webhook trigger"
        : "WF-07 missing executeWorkflowTrigger",
    );
  }

  const nodesByName = new Map(wf.nodes.map((n) => [n.name, n]));
  const nodeOutputs = new Map<string, WorkflowItem[]>();
  const executedNodes: string[] = [];
  const webhookResponses: Array<{ statusCode: number; body: unknown }> = [];
  const $ = makeNodeLookup(nodeOutputs);

  const initialJson: Record<string, unknown> =
    triggerMode === "webhook"
      ? {
          headers: options.webhookHeaders ?? {},
          body: options.webhookRawBody ?? input,
        }
      : input;

  const queue: Array<{ nodeName: string; items: WorkflowItem[] }> = [
    { nodeName: triggerNode.name, items: [{ json: initialJson }] },
  ];

  while (queue.length > 0) {
    const step = queue.shift()!;
    if (step.items.length === 0) continue;
    const node = nodesByName.get(step.nodeName);
    if (!node) throw new Error(`Missing node: ${step.nodeName}`);
    executedNodes.push(node.name);
    const conns = wf.connections[node.name]?.main ?? [];

    if (
      node.type === "n8n-nodes-base.executeWorkflowTrigger" ||
      node.type === "n8n-nodes-base.webhook"
    ) {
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
      try {
        const fn = new AsyncFunction("$input", "$env", "require", "$", jsCode);
        const out = await fn($input, envVars, nodeRequire, $);
        nodeOutputs.set(node.name, out);
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: out });
        }
      } catch (err) {
        if (node.onError !== "continueErrorOutput") throw err;
        const errItems: WorkflowItem[] = step.items.map((item, i) => ({
          json: {
            ...item.json,
            error: {
              message: err instanceof Error ? err.message : String(err),
            },
          },
          pairedItem: { item: i },
        }));
        nodeOutputs.set(node.name, errItems);
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.googleSheets") {
      const maxAttempts = node.retryOnFail
        ? Math.max(1, Math.min(Number(node.maxTries ?? 1), 5))
        : 1;
      const colsCfg = (node.parameters.columns as { value?: Record<string, unknown> })?.value ?? {};
      const okItems: WorkflowItem[] = [];
      const errItems: WorkflowItem[] = [];
      const allRecorded: WorkflowItem[] = [];

      for (let i = 0; i < step.items.length; i++) {
        const item = step.items[i]!;
        const evaluatedCols: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(colsCfg)) {
          evaluatedCols[k] = evalN8nExpr(v, step.items, i, envVars, nodeOutputs);
        }
        let sheetRes: Record<string, unknown> | null = null;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            if (options.onSheetsAppend) {
              sheetRes = await options.onSheetsAppend(evaluatedCols, node);
            } else {
              sheetRes = evaluatedCols;
            }
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < maxAttempts) await Bun.sleep(1);
          }
        }
        if (sheetRes !== null) {
          const outItem: WorkflowItem = { json: sheetRes, pairedItem: { item: i } };
          allRecorded.push(outItem);
          okItems.push(outItem);
        } else {
          if (node.onError !== "continueErrorOutput") throw lastErr;
          const outErr: WorkflowItem = {
            json: {
              ...item.json,
              error: {
                message: lastErr instanceof Error ? lastErr.message : String(lastErr),
                attemptCount: maxAttempts,
              },
            },
            pairedItem: { item: i },
          };
          allRecorded.push(outErr);
          errItems.push(outErr);
        }
      }

      nodeOutputs.set(node.name, allRecorded);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: okItems });
      }
      for (const target of conns[1] ?? []) {
        queue.push({ nodeName: target.node, items: errItems });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.if") {
      const trueItems: WorkflowItem[] = [];
      const falseItems: WorkflowItem[] = [];
      for (let i = 0; i < step.items.length; i++) {
        const passed = evalIfNode(node, step.items, i, envVars, nodeOutputs);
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
      const okItems: WorkflowItem[] = [];
      const errItems: WorkflowItem[] = [];
      const allRecorded: WorkflowItem[] = [];
      const maxAttempts = node.retryOnFail
        ? Math.max(1, Math.min(Number(node.maxTries ?? 1), 5))
        : 1;
      const opts = (node.parameters.options ?? {}) as {
        timeout?: number;
        response?: {
          response?: {
            fullResponse?: boolean;
            neverError?: boolean;
            responseFormat?: string;
            outputPropertyName?: string;
          };
        };
      };
      const timeoutMs = options.httpTimeoutOverrideMs ?? Number(opts.timeout ?? 10000);
      const respCfg = opts.response?.response ?? {};

      for (let i = 0; i < step.items.length; i++) {
        const item = step.items[i]!;
        const rawUrl = String(
          evalN8nExpr(node.parameters.url, step.items, i, envVars, nodeOutputs),
        );
        let targetUrl = rawUrl.replace("http://tg-mock:8081", `http://127.0.0.1:${tgMockPort}`);
        if (options.qrisMockPort) {
          targetUrl = targetUrl.replace(
            "http://rkb-qris:8787",
            `http://127.0.0.1:${options.qrisMockPort}`,
          );
        }

        const method = String(node.parameters.method ?? "POST");
        const baseHeaders: Record<string, string> = {};
        if (node.parameters.sendHeaders) {
          const headerParams =
            (node.parameters.headerParameters as {
              parameters?: Array<{ name: string; value: unknown }>;
            })?.parameters ?? [];
          for (const h of headerParams) {
            const val = evalN8nExpr(h.value, step.items, i, envVars, nodeOutputs);
            if (val !== undefined && val !== null && String(val) !== "") {
              baseHeaders[h.name] = String(val);
            }
          }
        }

        const buildInit = (): RequestInit => {
          const headers: Record<string, string> = { ...baseHeaders };
          let body: BodyInit | undefined;
          if (node.parameters.sendBody !== false) {
            const contentType = String(node.parameters.contentType ?? "json");
            if (contentType === "multipart-form-data") {
              const form = new FormData();
              const params =
                (node.parameters.bodyParameters as {
                  parameters?: Array<{
                    parameterType?: string;
                    name: string;
                    value?: unknown;
                    inputDataFieldName?: string;
                  }>;
                })?.parameters ?? [];
              for (const p of params) {
                if (p.parameterType === "formBinaryData") {
                  const fieldName = p.inputDataFieldName || "data";
                  const bin = item.binary?.[fieldName];
                  if (!bin) {
                    throw new Error(`Missing binary field '${fieldName}' in node ${node.name}`);
                  }
                  const bytes = Buffer.from(bin.data, "base64");
                  form.set(
                    p.name,
                    new Blob([bytes], { type: bin.mimeType || "application/octet-stream" }),
                    bin.fileName || "file",
                  );
                } else {
                  const val = evalN8nExpr(p.value, step.items, i, envVars, nodeOutputs);
                  form.set(p.name, String(val ?? ""));
                }
              }
              for (const k of Object.keys(headers)) {
                if (k.toLowerCase() === "content-type") delete headers[k];
              }
              body = form;
            } else {
              const bodyRaw = evalN8nExpr(
                node.parameters.jsonBody,
                step.items,
                i,
                envVars,
                nodeOutputs,
              );
              body = typeof bodyRaw === "string" ? bodyRaw : JSON.stringify(bodyRaw);
              if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
                headers["Content-Type"] = "application/json";
              }
            }
          }
          return {
            method,
            headers,
            body,
            signal: AbortSignal.timeout(timeoutMs),
          };
        };

        let okItem: WorkflowItem | null = null;
        let lastErr: unknown;
        let lastStatus = 0;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            const res = await fetch(targetUrl, buildInit());
            lastStatus = res.status;
            const textBody = await res.text();
            let parsed: unknown = {};
            try {
              parsed = JSON.parse(textBody);
            } catch {
              parsed = textBody;
            }
            if (!res.ok && !respCfg.neverError) {
              throw new Error(
                `HTTP ${res.status} on ${rawUrl} (secret=${baseHeaders["X-Settlement-Secret"] ?? ""}): ${textBody}`,
              );
            }
            const outJson = respCfg.fullResponse
              ? { statusCode: res.status, body: parsed }
              : typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : { data: parsed };
            okItem = {
              json: outJson,
              ...(item.binary ? { binary: item.binary } : {}),
              pairedItem: { item: i },
            };
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < maxAttempts) await Bun.sleep(1);
          }
        }

        if (okItem !== null) {
          allRecorded.push(okItem);
          okItems.push(okItem);
        } else {
          if (node.onError !== "continueErrorOutput") throw lastErr;
          const outErr: WorkflowItem = {
            json: {
              ...item.json,
              error: {
                message: lastErr instanceof Error ? lastErr.message : String(lastErr),
                statusCode: lastStatus || undefined,
                attemptCount: maxAttempts,
              },
            },
            pairedItem: { item: i },
          };
          allRecorded.push(outErr);
          errItems.push(outErr);
        }
      }

      nodeOutputs.set(node.name, allRecorded);
      if (okItems.length > 0) {
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: okItems });
        }
      }
      if (errItems.length > 0) {
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.respondToWebhook") {
      const opts = (node.parameters.options ?? {}) as { responseCode?: unknown };
      for (let i = 0; i < step.items.length; i++) {
        const statusCode = Number(
          evalN8nExpr(opts.responseCode ?? 200, step.items, i, envVars, nodeOutputs),
        );
        const rawBody = evalN8nExpr(
          node.parameters.responseBody,
          step.items,
          i,
          envVars,
          nodeOutputs,
        );
        let body: unknown = rawBody;
        if (typeof rawBody === "string") {
          try {
            body = JSON.parse(rawBody);
          } catch {
            body = rawBody;
          }
        }
        webhookResponses.push({ statusCode, body });
      }
      nodeOutputs.set(node.name, step.items);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    throw new Error(`Unsupported node type in WF-07 test harness: ${node.type}`);
  }

  return { executedNodes, nodeOutputs, webhookResponses };
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

const QR_M_BLOCKS: Record<number, { ecPerBlock: number; numBlocks: number }> = {
  1: { ecPerBlock: 10, numBlocks: 1 },
  2: { ecPerBlock: 16, numBlocks: 1 },
  3: { ecPerBlock: 26, numBlocks: 1 },
  4: { ecPerBlock: 18, numBlocks: 2 },
  5: { ecPerBlock: 24, numBlocks: 2 },
  6: { ecPerBlock: 16, numBlocks: 4 },
  7: { ecPerBlock: 18, numBlocks: 4 },
  8: { ecPerBlock: 22, numBlocks: 4 },
  9: { ecPerBlock: 22, numBlocks: 5 },
  10: { ecPerBlock: 26, numBlocks: 5 },
  11: { ecPerBlock: 30, numBlocks: 5 },
  12: { ecPerBlock: 22, numBlocks: 8 },
  13: { ecPerBlock: 22, numBlocks: 9 },
  14: { ecPerBlock: 24, numBlocks: 9 },
  15: { ecPerBlock: 24, numBlocks: 10 },
  16: { ecPerBlock: 28, numBlocks: 10 },
  17: { ecPerBlock: 28, numBlocks: 11 },
  18: { ecPerBlock: 26, numBlocks: 13 },
  19: { ecPerBlock: 26, numBlocks: 14 },
  20: { ecPerBlock: 26, numBlocks: 16 },
};

function qrAlignmentCoords(v: number): number[] {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2;
  const step = Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2;
  const res = [6];
  for (let i = n - 1, pos = v * 4 + 10; i >= 1; i--, pos -= step) {
    res.splice(1, 0, pos);
  }
  return res;
}

function qrMaskBit(maskIdx: number, r: number, c: number): number {
  switch (maskIdx) {
    case 0:
      return (r + c) % 2 === 0 ? 1 : 0;
    case 1:
      return r % 2 === 0 ? 1 : 0;
    case 2:
      return c % 3 === 0 ? 1 : 0;
    case 3:
      return (r + c) % 3 === 0 ? 1 : 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0 ? 1 : 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0 ? 1 : 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0 ? 1 : 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0 ? 1 : 0;
    default:
      throw new Error(`Invalid QR mask index: ${maskIdx}`);
  }
}

function decodeAndVerifyQrPng(pngBuf: Buffer): {
  width: number;
  height: number;
  colorType: number;
  chunkTypes: string[];
  version: number;
  size: number;
  mask: number;
  text: string;
} {
  expect(pngBuf.length).toBeGreaterThan(32);
  expect(pngBuf.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);

  let offset = 8;
  const chunkTypes: string[] = [];
  const idatParts: Buffer[] = [];
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;

  while (offset < pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const typeAndData = pngBuf.subarray(offset + 4, offset + 8 + len);
    const chunkType = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkData = pngBuf.subarray(offset + 8, offset + 8 + len);
    const expectedCrc = pngBuf.readUInt32BE(offset + 8 + len);
    expect(crc32(typeAndData)).toBe(expectedCrc);
    chunkTypes.push(chunkType);

    if (chunkType === "IHDR") {
      expect(len).toBe(13);
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      expect(chunkData[10]).toBe(0);
      expect(chunkData[11]).toBe(0);
      expect(chunkData[12]).toBe(0);
    } else if (chunkType === "IDAT") {
      idatParts.push(chunkData);
    } else if (chunkType === "IEND") {
      expect(len).toBe(0);
    }
    offset += 12 + len;
  }

  expect(offset).toBe(pngBuf.length);
  expect(chunkTypes[0]).toBe("IHDR");
  expect(chunkTypes).toContain("IDAT");
  expect(chunkTypes[chunkTypes.length - 1]).toBe("IEND");
  expect(width).toBe(height);
  expect(bitDepth).toBe(8);
  expect(colorType === 0 || colorType === 2).toBe(true);

  const bpp = colorType === 0 ? 1 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  expect(raw.length).toBe(height * (1 + stride));

  const pixels = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filter = raw[rowStart]!;
    expect(filter).toBe(0);
    pixels.set(raw.subarray(rowStart + 1, rowStart + 1 + stride), y * stride);
  }

  const isDarkPx = (x: number, y: number): boolean => pixels[(y * width + x) * bpp]! < 128;

  let firstX = -1;
  let firstY = -1;
  outer: for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isDarkPx(x, y)) {
        firstX = x;
        firstY = y;
        break outer;
      }
    }
  }
  expect(firstX).toBeGreaterThan(0);
  expect(firstX).toBe(firstY);

  let runPx = 0;
  while (firstX + runPx < width && isDarkPx(firstX + runPx, firstY)) runPx++;
  expect(runPx % 7).toBe(0);
  const scale = runPx / 7;
  const quiet = firstX / scale;
  expect(Number.isInteger(quiet)).toBe(true);
  expect(quiet).toBeGreaterThanOrEqual(4);

  const N = width / scale - 2 * quiet;
  expect(Number.isInteger(N)).toBe(true);
  const version = (N - 17) / 4;
  expect(Number.isInteger(version)).toBe(true);
  expect(version).toBeGreaterThanOrEqual(1);
  expect(version).toBeLessThanOrEqual(20);

  const grid: number[][] = Array.from({ length: N }, (_, r) =>
    Array.from({ length: N }, (_, c) => {
      const px = Math.floor((quiet + c + 0.5) * scale);
      const py = Math.floor((quiet + r + 0.5) * scale);
      return isDarkPx(px, py) ? 1 : 0;
    }),
  );

  // Verify 3 finder patterns + dark module + timing patterns
  const verifyFinder = (r0: number, c0: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const expected =
          r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)
            ? 1
            : 0;
        expect(grid[r0 + r]![c0 + c]).toBe(expected);
      }
    }
  };
  verifyFinder(0, 0);
  verifyFinder(0, N - 7);
  verifyFinder(N - 7, 0);
  expect(grid[N - 8]![8]).toBe(1);
  for (let i = 8; i < N - 8; i++) {
    expect(grid[6]![i]).toBe(i % 2 === 0 ? 1 : 0);
    expect(grid[i]![6]).toBe(i % 2 === 0 ? 1 : 0);
  }

  // Decode & BCH-verify format info
  const fmtCoords1: Array<[number, number]> = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  const fmtCoords2: Array<[number, number]> = [
    [N - 1, 8],
    [N - 2, 8],
    [N - 3, 8],
    [N - 4, 8],
    [N - 5, 8],
    [N - 6, 8],
    [N - 7, 8],
    [8, N - 8],
    [8, N - 7],
    [8, N - 6],
    [8, N - 5],
    [8, N - 4],
    [8, N - 3],
    [8, N - 2],
    [8, N - 1],
  ];
  const readFmt = (coords: Array<[number, number]>) =>
    coords.reduce((acc, [r, c]) => (acc << 1) | grid[r]![c]!, 0);
  const fmt1 = readFmt(fmtCoords1);
  const fmt2 = readFmt(fmtCoords2);
  expect(fmt1).toBe(fmt2);
  const unmaskedFmt = fmt1 ^ 0x5412;
  let fmtCheck = unmaskedFmt;
  for (let i = 14; i >= 10; i--) {
    if ((fmtCheck >>> i) & 1) fmtCheck ^= 0x537 << (i - 10);
  }
  expect(fmtCheck).toBe(0);
  const fmtData = unmaskedFmt >>> 10;
  const eccIndicator = fmtData >>> 3;
  const maskIdx = fmtData & 7;
  expect(eccIndicator).toBe(0); // ECC Level M = 00

  // Decode & Golay-verify version info for v >= 7
  if (version >= 7) {
    let v1 = 0;
    let v2 = 0;
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3);
      const b = N - 11 + (i % 3);
      v1 |= grid[b]![a]! << i;
      v2 |= grid[a]![b]! << i;
    }
    expect(v1).toBe(v2);
    let verCheck = v1;
    for (let i = 17; i >= 12; i--) {
      if ((verCheck >>> i) & 1) verCheck ^= 0x1f25 << (i - 12);
    }
    expect(verCheck).toBe(0);
    expect(v1 >>> 12).toBe(version);
  }

  // Mark function modules
  const isFunc = Array.from({ length: N }, () => new Uint8Array(N));
  const mark = (r: number, c: number) => {
    if (r >= 0 && r < N && c >= 0 && c < N) isFunc[r]![c] = 1;
  };
  const markFinder = (r0: number, c0: number) => {
    for (let r = r0 - 1; r <= r0 + 7; r++) {
      for (let c = c0 - 1; c <= c0 + 7; c++) mark(r, c);
    }
  };
  markFinder(0, 0);
  markFinder(0, N - 7);
  markFinder(N - 7, 0);
  for (let i = 8; i < N - 8; i++) {
    mark(6, i);
    mark(i, 6);
  }
  mark(N - 8, 8);
  for (const [r, c] of [...fmtCoords1, ...fmtCoords2]) mark(r, c);
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = N - 11; j < N - 8; j++) {
        mark(i, j);
        mark(j, i);
      }
    }
  }
  const ap = qrAlignmentCoords(version);
  for (let i = 0; i < ap.length; i++) {
    for (let j = 0; j < ap.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) mark(ap[i]! + dr, ap[j]! + dc);
      }
    }
  }

  // Extract zig-zag bitstream and unmask
  const bits: number[] = [];
  let upward = true;
  for (let right = N - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < N; step++) {
      const r = upward ? N - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (!isFunc[r]![c]) {
          bits.push(grid[r]![c]! ^ qrMaskBit(maskIdx, r, c));
        }
      }
    }
    upward = !upward;
  }

  const totalBytes = Math.floor(bits.length / 8);
  const codewords: number[] = [];
  for (let i = 0; i < totalBytes; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]!;
    codewords.push(byte);
  }

  const spec = QR_M_BLOCKS[version]!;
  const totalData = totalBytes - spec.ecPerBlock * spec.numBlocks;
  const g1Data = Math.floor(totalData / spec.numBlocks);
  const g2Blocks = totalData % spec.numBlocks;
  const g1Blocks = spec.numBlocks - g2Blocks;

  const dataBlocks: number[][] = Array.from({ length: spec.numBlocks }, () => []);
  const ecBlocks: number[][] = Array.from({ length: spec.numBlocks }, () => []);

  let cursor = 0;
  for (let i = 0; i < g1Data; i++) {
    for (let b = 0; b < spec.numBlocks; b++) dataBlocks[b]!.push(codewords[cursor++]!);
  }
  if (g2Blocks > 0) {
    for (let b = g1Blocks; b < spec.numBlocks; b++) dataBlocks[b]!.push(codewords[cursor++]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) ecBlocks[b]!.push(codewords[cursor++]!);
  }
  expect(cursor).toBe(totalBytes);

  // Verify Reed-Solomon syndromes === 0 for every block
  for (let b = 0; b < spec.numBlocks; b++) {
    const fullBlock = [...dataBlocks[b]!, ...ecBlocks[b]!];
    for (let rootIdx = 0; rootIdx < spec.ecPerBlock; rootIdx++) {
      const alpha = GF_EXP[rootIdx]!;
      let evalRes = 0;
      for (const coef of fullBlock) {
        evalRes = gfMul(evalRes, alpha) ^ coef;
      }
      expect(evalRes).toBe(0);
    }
  }

  const flatData = dataBlocks.flat();
  let bitPos = 0;
  const readBits = (n: number): number => {
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteVal = flatData[Math.floor(bitPos / 8)]!;
      const shift = 7 - (bitPos % 8);
      val = (val << 1) | ((byteVal >>> shift) & 1);
      bitPos++;
    }
    return val;
  };

  const mode = readBits(4);
  expect(mode).toBe(4); // Byte mode
  const countBits = version < 10 ? 8 : 16;
  const byteLen = readBits(countBits);
  const payloadBytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    payloadBytes[i] = readBits(8);
  }
  const text = Buffer.from(payloadBytes).toString("utf8");

  return { width, height, colorType, chunkTypes, version, size: N, mask: maskIdx, text };
}

function buildValidStaticQris(merchantName = "RUMAH KOPI BANJARSENGON"): string {
  const records: Array<[string, string]> = [
    ["00", "01"],
    ["01", "11"],
    ["26", "0014ID.CO.QRIS.WWW01189360000100000011110215000000000000001"],
    ["52", "5814"],
    ["53", "360"],
    ["58", "ID"],
    ["59", merchantName],
    ["60", "JEMBER"],
    ["61", "68100"],
    ["62", "0110RKB-STATIC"],
  ];
  const body = records
    .map(([tag, val]) => `${tag}${String(val.length).padStart(2, "0")}${val}`)
    .join("");
  const with6304 = `${body}6304`;
  return `${with6304}${computeCrc16CcittFalse(with6304)}`;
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
  let tgPhotos: RecordedTgPhoto[] = [];
  let tgSendPhotoMode: "ok" | "error_500" | "hang" = "ok";
  let tgSendMessageMode: "ok" | "error_400" | "error_500" = "ok";
  let tgSendPhotoAttempts = 0;
  let tgSendMessageAttempts = 0;
  let onTgSendPhotoAttempt: ((attempt: number) => Promise<void> | void) | null = null;

  let qrisServer!: ReturnType<typeof Bun.serve>;
  let qrisMockPort = 0;
  let qrisRequests: RecordedQrisRequest[] = [];
  let qrisMode: "ok" | "error_401" | "error_500" | "hang" | "bad_ttl" = "ok";

  const TEST_SETTLEMENT_SECRET = "rkb-test-settlement-secret-2026";
  const TEST_TG_BOT_TOKEN = "123456:TEST_BOT_TOKEN_RKB";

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
        if (url.pathname.endsWith("/sendPhoto")) {
          tgSendPhotoAttempts++;
          if (onTgSendPhotoAttempt) {
            await onTgSendPhotoAttempt(tgSendPhotoAttempts);
          }
          if (tgSendPhotoMode === "error_500") {
            return Response.json({ ok: false, description: "Telegram 500" }, { status: 500 });
          }
          if (tgSendPhotoMode === "hang") {
            await Bun.sleep(1500);
            return Response.json({ ok: false }, { status: 504 });
          }
          const form = await req.formData();
          const photoField = form.get("photo");
          if (!(photoField instanceof Blob)) {
            return Response.json({ ok: false, description: "missing photo" }, { status: 400 });
          }
          const photoBytes = Buffer.from(await photoField.arrayBuffer());
          const fileName = "name" in photoField && typeof photoField.name === "string"
            ? photoField.name
            : "photo.png";
          const rawReplyMarkup = form.get("reply_markup");
          let reply_markup: RecordedTgPhoto["reply_markup"];
          if (typeof rawReplyMarkup === "string" && rawReplyMarkup.trim()) {
            try {
              reply_markup = JSON.parse(rawReplyMarkup) as RecordedTgPhoto["reply_markup"];
            } catch {
              reply_markup = undefined;
            }
          }
          tgPhotos.push({
            chat_id: String(form.get("chat_id") ?? ""),
            parse_mode: form.get("parse_mode") ? String(form.get("parse_mode")) : undefined,
            caption: String(form.get("caption") ?? ""),
            fileName,
            mimeType: photoField.type,
            photoBytes,
            ...(reply_markup !== undefined ? { reply_markup } : {}),
          });
          return Response.json({ ok: true, result: { message_id: 1000 + tgPhotos.length } });
        }
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (url.pathname.endsWith("/sendMessage")) {
          tgSendMessageAttempts++;
          if (tgSendMessageMode === "error_400") {
            return Response.json(
              { ok: false, error_code: 400, description: "Bad Request: chat not found" },
              { status: 400 },
            );
          }
          if (tgSendMessageMode === "error_500") {
            return Response.json(
              { ok: false, error_code: 500, description: "Telegram 500" },
              { status: 500 },
            );
          }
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

    qrisServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/qris/generate" || req.method !== "POST") {
          return Response.json({ code: "RKB_NOT_FOUND" }, { status: 404 });
        }
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        qrisRequests.push({ headers, body });

        if (qrisMode === "hang") {
          await Bun.sleep(3250);
          return Response.json({ code: "RKB_TIMEOUT" }, { status: 504 });
        }
        if (qrisMode === "error_401" || headers["x-settlement-secret"] !== TEST_SETTLEMENT_SECRET) {
          return Response.json({ code: "RKB_UNAUTHORIZED", detail: "Invalid secret" }, { status: 401 });
        }
        if (qrisMode === "error_500") {
          return Response.json({ code: "RKB_INTERNAL_ERROR" }, { status: 500 });
        }

        const payload = mutateStaticQrisToDynamic(
          String(body.staticQris ?? ""),
          Number(body.totalTagihanIdr),
        );
        const issuedAt = Math.floor(Date.now() / 1000);
        return Response.json({
          payload,
          ttlSeconds: qrisMode === "bad_ttl" ? 900 : 1800,
          issuedAt,
          expiresAt: issuedAt + 1800,
        });
      },
    });
    qrisMockPort = qrisServer.port!;
  });

  afterAll(() => {
    redis?.close();
    tgServer?.stop(true);
    qrisServer?.stop(true);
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
    tgPhotos = [];
    tgSendPhotoMode = "ok";
    tgSendMessageMode = "ok";
    tgSendPhotoAttempts = 0;
    tgSendMessageAttempts = 0;
    onTgSendPhotoAttempt = null;
    qrisRequests = [];
    qrisMode = "ok";
  });

  function makeEnv(): Record<string, string> {
    return {
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: String(redisPort),
      TELEGRAM_API_BASE: "http://tg-mock:8081",
      TELEGRAM_BOT_TOKEN: TEST_TG_BOT_TOKEN,
      QRIS_WORKER_URL: `http://127.0.0.1:${qrisMockPort}`,
      SETTLEMENT_SECRET: TEST_SETTLEMENT_SECRET,
      STATIC_QRIS_PAYLOAD: buildValidStaticQris(),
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
    expect(rawJson).not.toContain("require('node:fs')");
    expect(rawJson).not.toContain("require('node:path')");
    expect(rawJson).not.toContain("require('fs')");
    expect(rawJson).not.toContain("require('path')");

    const preprodCompose = readFileSync(PREPROD_COMPOSE_PATH, "utf8");
    expect(preprodCompose).toContain("./n8n/n8n-task-runners.json:/etc/n8n-task-runners.json:ro");
    const runnersCfg = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "n8n", "n8n-task-runners.json"), "utf8"),
    ) as { "task-runners": Array<{ "runner-type": string; "env-overrides"?: Record<string, string> }> };
    const jsRunner = runnersCfg["task-runners"].find((r) => r["runner-type"] === "javascript");
    expect(jsRunner?.["env-overrides"]?.NODE_FUNCTION_ALLOW_BUILTIN).toBe(
      "crypto,net,zlib,node:crypto,node:net,node:zlib",
    );
    expect(preprodCompose).toContain("STATIC_QRIS_PAYLOAD=${STATIC_QRIS_PAYLOAD:-}");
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
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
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
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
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
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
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
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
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
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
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
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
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
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 1000 }],
      },
      makeEnv(),
      tgMockPort,
    );
    expect(lowSubtotal.executedNodes).toContain("Send Stock Error");
    expect(lowSubtotal.nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json?.errorCode).toBe("MIN_SUBTOTAL_1000");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
  });

  test("RKB-205 happy path: alloc_paycode allocates unique_code (10..999), sets order:{id}:status/meta, HSET session:{chat_id} order_id, ZADD orders:pending_expiry, and appends Pesanan_B2B", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
    await redis.send("SET", ["stock:RKB-ARG-SUKA", "5.00"]);

    const appendedRows: Array<Record<string, unknown>> = [];
    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 987654321,
        order_id: "ORD-205-HAPPY",
        customer_name: "Siti Rahma",
        customer_email: "siti@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-205-happy",
        items: [
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 },
          { sku: "RKB-ARG-SUKA", qty_kg: "1.0", price_per_kg_idr: 140000 },
        ],
      },
      { ...makeEnv(), PESANAN_B2B_DOC_ID: "sheet-doc-205" },
      tgMockPort,
      {
        onSheetsAppend: async (cols) => {
          appendedRows.push(cols);
          return cols;
        },
      },
    );

    expect(executedNodes).toContain("Alloc Paycode & Init Order");
    expect(executedNodes).toContain("Append Pesanan_B2B");
    expect(executedNodes).not.toContain("Compensate Rollback Order");
    expect(executedNodes).not.toContain("Send Rollback Notice");

    const allocOut = nodeOutputs.get("Alloc Paycode & Init Order")?.[0]?.json;
    expect(allocOut?.paycodeAllocated).toBe(true);
    const uniqueCode = Number(allocOut?.unique_code);
    expect(uniqueCode).toBeGreaterThanOrEqual(10);
    expect(uniqueCode).toBeLessThanOrEqual(999);
    expect(allocOut?.subtotal_idr).toBe(200000);
    expect(allocOut?.total_tagihan_idr).toBe(200000 + uniqueCode);

    expect(await redis.send("GET", ["order:ORD-205-HAPPY:status"])).toBe("PENDING_PAYMENT");
    const statusTtl = Number(await redis.send("TTL", ["order:ORD-205-HAPPY:status"]));
    const metaTtl = Number(await redis.send("TTL", ["order:ORD-205-HAPPY:meta"]));
    const sessionTtl = Number(await redis.send("TTL", ["session:987654321"]));
    const pendingNominalTtl = Number(
      await redis.send("TTL", [`pending_nominal:${200000 + uniqueCode}`]),
    );
    const activeCodesTtl = Number(await redis.send("TTL", ["active_codes:200000"]));
    expect(statusTtl).toBeGreaterThan(86000);
    expect(statusTtl).toBeLessThanOrEqual(86400);
    expect(metaTtl).toBeGreaterThan(86000);
    expect(metaTtl).toBeLessThanOrEqual(86400);
    expect(sessionTtl).toBeGreaterThan(86000);
    expect(sessionTtl).toBeLessThanOrEqual(86400);
    expect(pendingNominalTtl).toBeGreaterThan(1700);
    expect(pendingNominalTtl).toBeLessThanOrEqual(1800);
    expect(activeCodesTtl).toBeGreaterThan(1700);
    expect(activeCodesTtl).toBeLessThanOrEqual(1800);

    const rawMeta = await redis.send("GET", ["order:ORD-205-HAPPY:meta"]);
    expect(typeof rawMeta).toBe("string");
    const meta = JSON.parse(String(rawMeta)) as Record<string, unknown>;
    expect(meta.chat_id).toBe(987654321);
    expect(meta.customer_name).toBe("Siti Rahma");
    expect(meta.items).toEqual([
      {
        sku: "RKB-ARG-CIKAS",
        qty_kg: "0.5",
        description: "RKB-ARG-CIKAS (0.5 kg)",
        qty: 1,
        unitPriceIdr: 60000,
        subtotalIdr: 60000,
      },
      {
        sku: "RKB-ARG-SUKA",
        qty_kg: "1.0",
        description: "RKB-ARG-SUKA (1.0 kg)",
        qty: 1,
        unitPriceIdr: 140000,
        subtotalIdr: 140000,
      },
    ]);
    const metaItems = meta.items as Array<Record<string, unknown>>;
    const metaItemsSum = metaItems.reduce((acc, it) => acc + Number(it.subtotalIdr), 0);
    expect(metaItemsSum).toBe(Number(meta.subtotal_idr));
    const pdfCheck = validateInvoiceRequest({
      invoiceNumber: "INV-ORD-205-HAPPY",
      orderId: "ORD-205-HAPPY",
      paymentTimestamp: new Date().toISOString(),
      paymentMethod: "Dynamic QRIS",
      settlementRefId: "REF-205-HAPPY",
      customerName: String(meta.customer_name),
      telegramHandleOrId: String(meta.chat_id),
      customerEmail: null,
      items: metaItems.map((it) => ({
        sku: String(it.sku),
        description: String(it.description),
        qty: Number(it.qty),
        unitPriceIdr: Number(it.unitPriceIdr),
        subtotalIdr: Number(it.subtotalIdr),
      })),
      subtotalIdr: Number(meta.subtotal_idr),
      uniqueCode: Number(meta.unique_code),
      grandTotalIdr: Number(meta.total_tagihan_idr),
      settled: true,
    });
    expect(pdfCheck.ok).toBe(true);
    expect(meta.subtotal_idr).toBe(200000);
    expect(meta.unique_code).toBe(uniqueCode);
    expect(meta.total_tagihan_idr).toBe(200000 + uniqueCode);
    expect(meta.trace_id).toBe("trace-205-happy");
    expect(typeof meta.expires_at).toBe("number");
    expect(Number(meta.expires_at)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1810);
    expect(typeof meta.created_at).toBe("string");

    expect(await redis.send("HGET", ["session:987654321", "order_id"])).toBe("ORD-205-HAPPY");
    const expiryScore = await redis.send("ZSCORE", ["orders:pending_expiry", "ORD-205-HAPPY"]);
    expect(Number(expiryScore)).toBe(Number(meta.expires_at));

    expect(appendedRows).toHaveLength(1);
    expect(appendedRows[0]?.order_id).toBe("ORD-205-HAPPY");
    expect(appendedRows[0]?.status).toBe("PENDING_PAYMENT");
    expect(appendedRows[0]?.status_pesanan).toBe("PENDING_PAYMENT");
    expect(appendedRows[0]?.settlement_ref_id).toBe("");
    expect(appendedRows[0]?.amount_paid).toBe(200000 + uniqueCode);
    expect(appendedRows[0]?.chat_id).toBe(987654321);
    expect(typeof appendedRows[0]?.items_summary).toBe("string");
    expect(appendedRows[0]?.created_at).toBe(meta.created_at);
  });

  test("RKB-205 PAYMENT_CODE_EXHAUSTED restores stock:{sku} to initial balance and sends safe Indonesian retry notice without calling Pesanan_B2B", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "8.00"]);
    const futureScore = String(Math.floor(Date.now() / 1000) + 3600);
    const zaddArgs: string[] = ["active_codes:60000"];
    for (let k = 10; k <= 999; k++) {
      zaddArgs.push(futureScore, String(k));
    }
    await redis.send("ZADD", zaddArgs);

    let sheetsCalled = false;
    const wf = loadWorkflow();
    const { executedNodes } = await runWf07(
      wf,
      {
        chat_id: 555111222,
        order_id: "ORD-205-EXHAUSTED",
        customer_name: "Andi",
        customer_email: "andi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-205-exhausted",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
      {
        onSheetsAppend: async (cols) => {
          sheetsCalled = true;
          return cols;
        },
      },
    );

    expect(sheetsCalled).toBe(false);
    expect(executedNodes).toContain("Alloc Paycode & Init Order");
    expect(executedNodes).not.toContain("Append Pesanan_B2B");
    expect(executedNodes).toContain("Compensate Rollback Order");
    expect(executedNodes).toContain("Send Rollback Notice");

    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("8.00");
    expect(await redis.send("GET", ["order:ORD-205-EXHAUSTED:status"])).toBeNull();
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]?.chat_id).toBe(555111222);
    expect(tgMessages[0]?.parse_mode).toBe("HTML");
    expect(tgMessages[0]?.text).not.toContain("stock:");
    expect(tgMessages[0]?.text).not.toContain("alloc_paycode.lua");
    expect(tgMessages[0]?.text).not.toContain("@user_script");
  });

  test("RKB-205 Pesanan_B2B append failure executes rollback_order.lua (CANCELLED), restores stock, clears pending_nominal and orders:pending_expiry, and sends safe Indonesian retry notice", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
    await redis.send("SET", ["stock:RKB-ARG-SUKA", "5.00"]);

    let appendAttempts = 0;
    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 777888999,
        order_id: "ORD-205-SHEETS-ERR",
        customer_name: "Dewi",
        customer_email: "dewi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-205-sheets-err",
        items: [
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 },
          { sku: "RKB-ARG-SUKA", qty_kg: "1.0", price_per_kg_idr: 140000 },
        ],
      },
      { ...makeEnv(), PESANAN_B2B_DOC_ID: "sheet-doc-205" },
      tgMockPort,
      {
        onSheetsAppend: async () => {
          appendAttempts++;
          throw new Error("Google Sheets 429 Too Many Requests");
        },
      },
    );

    expect(appendAttempts).toBe(2);
    expect(executedNodes).toContain("Alloc Paycode & Init Order");
    expect(executedNodes).toContain("Append Pesanan_B2B");
    expect(executedNodes).toContain("Compensate Rollback Order");
    expect(executedNodes).toContain("Send Rollback Notice");

    const allocOut = nodeOutputs.get("Alloc Paycode & Init Order")?.[0]?.json;
    const totalTagihan = Number(allocOut?.total_tagihan_idr);

    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
    expect(await redis.send("GET", ["stock:RKB-ARG-SUKA"])).toBe("5.00");
    expect(await redis.send("GET", ["order:ORD-205-SHEETS-ERR:status"])).toBe("CANCELLED");
    expect(await redis.send("GET", [`pending_nominal:${totalTagihan}`])).toBeNull();
    expect(await redis.send("ZSCORE", ["orders:pending_expiry", "ORD-205-SHEETS-ERR"])).toBeNull();

    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]?.chat_id).toBe(777888999);
    expect(tgMessages[0]?.parse_mode).toBe("HTML");
    expect(tgMessages[0]?.text).not.toContain("stock:");
    expect(tgMessages[0]?.text).not.toContain("rollback_order.lua");
    expect(tgMessages[0]?.text).not.toContain("@user_script");
    expect(tgMessages[0]?.text).not.toContain("429");
  });

  test("RKB-206 node budget and invariants: <= 25 nodes (23), active=false, error guards & QRIS/sendPhoto nodes wired cleanly", () => {
    const wf = loadWorkflow();
    expect(wf.active).toBe(false);
    expect(wf.instanceId).toBeUndefined();
    expect(wf.nodes.length).toBeLessThanOrEqual(25);
    expect(wf.nodes).toHaveLength(23);

    const qrisNode = wf.nodes.find((n) => n.name === "Generate Dynamic QRIS");
    const renderNode = wf.nodes.find((n) => n.name === "Render QR PNG & Caption");
    const photoNode = wf.nodes.find((n) => n.name === "Send QRIS Photo");
    const stockErrNode = wf.nodes.find((n) => n.name === "Send Stock Error");
    const rollbackNoticeNode = wf.nodes.find((n) => n.name === "Send Rollback Notice");
    const stockNotifyGuard = wf.nodes.find((n) => n.name === "Can Notify Stock Error?");
    const rollbackNotifyGuard = wf.nodes.find((n) => n.name === "Can Notify Rollback?");

    expect(stockErrNode?.onError).toBe("continueErrorOutput");
    expect(rollbackNoticeNode?.onError).toBe("continueErrorOutput");
    expect(stockNotifyGuard?.type).toBe("n8n-nodes-base.if");
    expect(rollbackNotifyGuard?.type).toBe("n8n-nodes-base.if");
    expect(wf.connections["Stock Reserved?"]?.main?.[1]?.map((t) => t.node)).toContain(
      "Can Notify Stock Error?",
    );
    expect(wf.connections["Can Notify Stock Error?"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Send Stock Error",
    );
    expect(wf.connections["Compensate Rollback Order"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Can Notify Rollback?",
    );
    expect(wf.connections["Can Notify Rollback?"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Send Rollback Notice",
    );

    expect(qrisNode).toBeDefined();
    expect(qrisNode?.type).toBe("n8n-nodes-base.httpRequest");
    expect(qrisNode?.typeVersion).toBe(4.2);
    expect(qrisNode?.onError).toBe("continueErrorOutput");
    expect((qrisNode?.parameters.options as { timeout?: number })?.timeout).toBe(3000);

    expect(renderNode).toBeDefined();
    expect(renderNode?.type).toBe("n8n-nodes-base.code");
    expect(renderNode?.typeVersion).toBe(2);
    expect(renderNode?.onError).toBe("continueErrorOutput");

    expect(photoNode).toBeDefined();
    expect(photoNode?.type).toBe("n8n-nodes-base.httpRequest");
    expect(photoNode?.typeVersion).toBe(4.2);
    expect(photoNode?.onError).toBe("continueErrorOutput");
    expect(photoNode?.retryOnFail).toBe(true);
    expect(photoNode?.maxTries).toBe(2);
    expect(photoNode?.waitBetweenTries).toBe(1000);
    expect(photoNode?.parameters.contentType).toBe("multipart-form-data");
    expect((photoNode?.parameters.options as { timeout?: number })?.timeout).toBe(10000);

    const bodyParams = (
      photoNode?.parameters.bodyParameters as {
        parameters?: Array<{ parameterType?: string; name?: string; inputDataFieldName?: string }>;
      }
    )?.parameters;
    expect(bodyParams).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ parameterType: "formBinaryData", name: "photo", inputDataFieldName: "photo" }),
      ]),
    );

    expect(wf.connections["Append Pesanan_B2B"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Generate Dynamic QRIS",
    );
    expect(wf.connections["Generate Dynamic QRIS"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Render QR PNG & Caption",
    );
    expect(wf.connections["Generate Dynamic QRIS"]?.main?.[1]?.map((t) => t.node)).toContain(
      "Compensate Rollback Order",
    );
    expect(wf.connections["Render QR PNG & Caption"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Send QRIS Photo",
    );
    expect(wf.connections["Render QR PNG & Caption"]?.main?.[1]?.map((t) => t.node)).toContain(
      "Compensate Rollback Order",
    );
    expect(wf.connections["Send QRIS Photo"]?.main?.[1]?.map((t) => t.node)).toContain(
      "Compensate Rollback Order",
    );
  });

  test("RKB-206 happy path: POST /qris/generate -> self-contained scannable QR PNG -> multipart Telegram sendPhoto with HTML caption <= 1024", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
    await redis.send("SET", ["stock:RKB-ARG-SUKA", "5.00"]);

    const env = makeEnv();
    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 987654321,
        order_id: "ORD-206-HAPPY",
        customer_name: "Bima Sakti",
        customer_email: "bima@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-206-happy",
        items: [
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 },
          { sku: "RKB-ARG-SUKA", qty_kg: "1.0", price_per_kg_idr: 140000 },
        ],
      },
      env,
      tgMockPort,
      { qrisMockPort },
    );

    expect(executedNodes).toContain("Generate Dynamic QRIS");
    expect(executedNodes).toContain("Render QR PNG & Caption");
    expect(executedNodes).toContain("Send QRIS Photo");
    expect(executedNodes).not.toContain("Compensate Rollback Order");
    expect(executedNodes).not.toContain("Send Rollback Notice");

    expect(qrisRequests).toHaveLength(1);
    expect(qrisRequests[0]?.headers["x-settlement-secret"]).toBe(TEST_SETTLEMENT_SECRET);
    expect(Object.keys(qrisRequests[0]?.body ?? {}).sort()).toEqual([
      "orderId",
      "staticQris",
      "totalTagihanIdr",
    ]);

    const allocOut = nodeOutputs.get("Alloc Paycode & Init Order")?.[0]?.json;
    const totalTagihan = Number(allocOut?.total_tagihan_idr);
    const expiresAt = Number(allocOut?.expires_at);
    expect(qrisRequests[0]?.body.staticQris).toBe(env.STATIC_QRIS_PAYLOAD);
    expect(qrisRequests[0]?.body.totalTagihanIdr).toBe(totalTagihan);
    expect(qrisRequests[0]?.body.orderId).toBe("ORD-206-HAPPY");

    const qrisOut = nodeOutputs.get("Generate Dynamic QRIS")?.[0]?.json;
    const dynamicPayload = String(qrisOut?.payload ?? "");
    expect(dynamicPayload.length).toBeGreaterThanOrEqual(150);
    expect(dynamicPayload.startsWith("000201010212")).toBe(true);
    expect(dynamicPayload).toContain(`54${String(String(totalTagihan).length).padStart(2, "0")}${totalTagihan}`);

    expect(tgMessages).toHaveLength(0);
    expect(tgPhotos).toHaveLength(1);
    const sentPhoto = tgPhotos[0]!;
    expect(sentPhoto.chat_id).toBe("987654321");
    expect(sentPhoto.parse_mode).toBe("HTML");
    expect(sentPhoto.fileName).toBe("qris-ORD-206-HAPPY.png");
    expect(sentPhoto.mimeType).toBe("image/png");
    expect(sentPhoto.caption.length).toBeLessThanOrEqual(1024);
    expect(sentPhoto.caption).toContain("ORD-206-HAPPY");

    const formattedRp = `Rp ${String(totalTagihan).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
    expect(sentPhoto.caption).toContain(formattedRp);

    const wibParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Jakarta",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(expiresAt * 1000));
    const expectedWib = `${wibParts.find((p) => p.type === "hour")?.value}:${wibParts.find((p) => p.type === "minute")?.value} WIB`;
    expect(sentPhoto.caption).toContain(expectedWib);

    const decodedQr = decodeAndVerifyQrPng(sentPhoto.photoBytes);
    expect(decodedQr.text).toBe(dynamicPayload);
    expect(decodedQr.version).toBeGreaterThanOrEqual(7);
    expect(await redis.send("GET", ["order:ORD-206-HAPPY:status"])).toBe("PENDING_PAYMENT");
  });

  test("RKB-206 escapes HTML special chars in order_id and clamps caption <= 1024 UTF-16 chars", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);

    const wf = loadWorkflow();
    const noisyOrderId = `ORD-<206>&"${"A".repeat(1100)}`;
    await runWf07(
      wf,
      {
        chat_id: 987654321,
        order_id: noisyOrderId,
        customer_name: "Pelanggan",
        customer_email: "pelanggan@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-206-escape",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
      { qrisMockPort },
    );

    expect(tgPhotos).toHaveLength(1);
    const caption = tgPhotos[0]!.caption;
    expect(caption.length).toBeLessThanOrEqual(1024);
    expect(caption).toContain("ORD-&lt;206&gt;&amp;");
    expect(caption).not.toContain("<206>");
    expect(tgPhotos[0]?.reply_markup?.inline_keyboard).toEqual([]);
  });

  test("RKB-206 QRIS_WORKER_URL 401/500/timeout triggers Compensate Rollback Order, cancels order, restores stock, releases pending_nominal, and strips SETTLEMENT_SECRET", async () => {
    for (const mode of ["error_401", "error_500", "hang"] as const) {
      await redis.send("FLUSHALL", []);
      tgMessages = [];
      tgPhotos = [];
      qrisRequests = [];
      qrisMode = mode;

      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const orderId = `ORD-206-QRIS-${mode.toUpperCase()}`;
      const wf = loadWorkflow();
      const { executedNodes, nodeOutputs } = await runWf07(
        wf,
        {
          chat_id: 444555666,
          order_id: orderId,
          customer_name: "Rina",
          customer_email: "rina@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: `trace-${mode}`,
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        makeEnv(),
        tgMockPort,
        { qrisMockPort },
      );

      expect(executedNodes).toContain("Generate Dynamic QRIS");
      expect(executedNodes).not.toContain("Render QR PNG & Caption");
      expect(executedNodes).not.toContain("Send QRIS Photo");
      expect(executedNodes).toContain("Compensate Rollback Order");
      expect(executedNodes).toContain("Send Rollback Notice");

      const allocOut = nodeOutputs.get("Alloc Paycode & Init Order")?.[0]?.json;
      const totalTagihan = Number(allocOut?.total_tagihan_idr);

      expect(await redis.send("GET", [`order:${orderId}:status`])).toBe("CANCELLED");
      expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
      expect(await redis.send("GET", [`pending_nominal:${totalTagihan}`])).toBeNull();
      expect(await redis.send("ZSCORE", ["orders:pending_expiry", orderId])).toBeNull();

      expect(tgPhotos).toHaveLength(0);
      expect(tgMessages).toHaveLength(1);
      expect(tgMessages[0]?.text).not.toContain(TEST_SETTLEMENT_SECRET);
      expect(tgMessages[0]?.text).not.toContain("X-Settlement-Secret");

      const compOutStr = JSON.stringify(nodeOutputs.get("Compensate Rollback Order") ?? []);
      expect(compOutStr).not.toContain(TEST_SETTLEMENT_SECRET);
    }
  });

  test("RKB-206 invalid QRIS worker ttlSeconds routes Render QR PNG & Caption error to Compensate Rollback Order", async () => {
    qrisMode = "bad_ttl";
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);

    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 444555667,
        order_id: "ORD-206-BAD-TTL",
        customer_name: "Sari",
        customer_email: "sari@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-bad-ttl",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
      { qrisMockPort },
    );

    expect(executedNodes).toContain("Render QR PNG & Caption");
    expect(executedNodes).not.toContain("Send QRIS Photo");
    expect(executedNodes).toContain("Compensate Rollback Order");
    expect(executedNodes).toContain("Send Rollback Notice");

    const allocOut = nodeOutputs.get("Alloc Paycode & Init Order")?.[0]?.json;
    const totalTagihan = Number(allocOut?.total_tagihan_idr);
    expect(await redis.send("GET", ["order:ORD-206-BAD-TTL:status"])).toBe("CANCELLED");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
    expect(await redis.send("GET", [`pending_nominal:${totalTagihan}`])).toBeNull();
  });

  test("RKB-206 Telegram sendPhoto 500/timeout triggers Compensate Rollback Order cleanly and never leaks TELEGRAM_BOT_TOKEN", async () => {
    for (const mode of ["error_500", "hang"] as const) {
      await redis.send("FLUSHALL", []);
      tgMessages = [];
      tgPhotos = [];
      tgSendPhotoAttempts = 0;
      tgSendPhotoMode = mode;

      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const orderId = `ORD-206-TG-${mode.toUpperCase()}`;
      const wf = loadWorkflow();
      const { executedNodes, nodeOutputs } = await runWf07(
        wf,
        {
          chat_id: 888999000,
          order_id: orderId,
          customer_name: "Doni",
          customer_email: "doni@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: `trace-tg-${mode}`,
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        makeEnv(),
        tgMockPort,
        {
          qrisMockPort,
          ...(mode === "hang" ? { httpTimeoutOverrideMs: 250 } : {}),
        },
      );

      expect(tgSendPhotoAttempts).toBe(2);
      expect(executedNodes).toContain("Send QRIS Photo");
      expect(executedNodes).toContain("Compensate Rollback Order");
      expect(executedNodes).toContain("Send Rollback Notice");

      const allocOut = nodeOutputs.get("Alloc Paycode & Init Order")?.[0]?.json;
      const totalTagihan = Number(allocOut?.total_tagihan_idr);
      expect(await redis.send("GET", [`order:${orderId}:status`])).toBe("CANCELLED");
      expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
      expect(await redis.send("GET", [`pending_nominal:${totalTagihan}`])).toBeNull();
      expect(await redis.send("ZSCORE", ["orders:pending_expiry", orderId])).toBeNull();

      expect(tgMessages).toHaveLength(1);
      expect(tgMessages[0]?.text).not.toContain(TEST_TG_BOT_TOKEN);
      expect(tgMessages[0]?.text).not.toContain(`bot${TEST_TG_BOT_TOKEN}`);

      const compOutStr = JSON.stringify(nodeOutputs.get("Compensate Rollback Order") ?? []);
      expect(compOutStr).not.toContain(TEST_TG_BOT_TOKEN);
      expect(compOutStr).not.toContain(`bot${TEST_TG_BOT_TOKEN}`);
    }
  });

  test("RKB-206 QR PNG encoder handles short (v4) and large (v14+ with remainder bits) EMVCo QRIS payloads plus default QRIS_WORKER_URL fallback", async () => {
    const shortStatic = "00020101021153033605802ID5909TOKO DEMO6007JAKARTA6304298F";
    const longMerchant = "RUMAH KOPI BANJARSENGON ROASTERY JEMBER JAWA TIMUR";
    const longTag26 = "0014ID.CO.QRIS.WWW011893600001000000111102150000000000000010303UMI";
    const longTag62 = "0120RKB-LONG-INV-2026-0102150812345678901230708RKB-TERM0804B2BB";
    const longRecords: Array<[string, string]> = [
      ["00", "01"],
      ["01", "11"],
      ["26", longTag26],
      ["27", longTag26],
      ["28", longTag26],
      ["52", "5814"],
      ["53", "360"],
      ["58", "ID"],
      ["59", longMerchant],
      ["60", "JEMBER"],
      ["61", "68100"],
      ["62", longTag62],
    ];
    const longBody = longRecords
      .map(([tag, val]) => `${tag}${String(val.length).padStart(2, "0")}${val}`)
      .join("");
    const longStatic = `${longBody}6304${computeCrc16CcittFalse(`${longBody}6304`)}`;

    for (const [label, staticPayload] of [
      ["short", shortStatic],
      ["long", longStatic],
    ] as const) {
      await redis.send("FLUSHALL", []);
      tgPhotos = [];
      qrisRequests = [];
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);

      const env = makeEnv();
      if (label === "short") {
        delete env.QRIS_WORKER_URL;
      }
      env.STATIC_QRIS_PAYLOAD = staticPayload;

      const wf = loadWorkflow();
      const { nodeOutputs } = await runWf07(
        wf,
        {
          chat_id: 321654987,
          order_id: `ORD-206-${label.toUpperCase()}`,
          customer_name: "Laras",
          customer_email: "laras@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: `trace-${label}`,
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        env,
        tgMockPort,
        { qrisMockPort },
      );

      expect(tgPhotos).toHaveLength(1);
      const qrisPayload = String(nodeOutputs.get("Generate Dynamic QRIS")?.[0]?.json?.payload ?? "");
      const decoded = decodeAndVerifyQrPng(tgPhotos[0]!.photoBytes);
      expect(decoded.text).toBe(qrisPayload);
      if (label === "short") {
        expect(decoded.version).toBeLessThanOrEqual(6);
      } else {
        expect(decoded.version).toBeGreaterThanOrEqual(14);
      }
    }
  });

  test("WF-03 cache:katalog_kopi envelope parses harga_1kg_idr and nama_produk into PDF-compatible order:{id}:meta.items with zero rounding drift", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "12.00"]);
    await redis.send("SET", ["stock:RKB-ARG-HONEY", "8.00"]);
    await redis.send("SET", ["stock:RKB-ARG-WINEY", "5.00"]);
    await redis.send("SET", ["stock:RKB-DRP-ASSORT", "4.00"]);

    const wf03Envelope = {
      version: "2026-12-03T00:00:00.000Z",
      ttl_seconds: 300,
      source: "Katalog_Kopi",
      items: [
        {
          sku: "RKB-ARG-CIKAS",
          nama_produk: "Argopuro Cikasur Natural",
          kategori: "Arabika",
          proses_pasca_panen: "Natural",
          cupping_score: 86.5,
          tasting_notes: ["Berry", "Cacao"],
          rekomendasi_seduh: ["V60", "AeroPress"],
          harga_100g_idr: 45000,
          harga_200g_idr: 85000,
          harga_1kg_idr: 250000,
          stok_tersedia_kg: 12,
          status_aktif: true,
        },
        {
          sku: "RKB-ARG-HONEY",
          nama_produk: "Argopuro Honey Process",
          kategori: "Arabika",
          proses_pasca_panen: "Honey",
          cupping_score: 85.75,
          tasting_notes: ["Caramel", "Citrus"],
          rekomendasi_seduh: ["V60"],
          harga_100g_idr: 42000,
          harga_200g_idr: 80000,
          harga_1kg_idr: 210001,
          stok_tersedia_kg: 8,
          status_aktif: true,
        },
        {
          sku: "RKB-ARG-WINEY",
          nama_produk: "Argopuro Winey Inactive",
          kategori: "Arabika",
          proses_pasca_panen: "Wine",
          cupping_score: 87,
          tasting_notes: ["Grape"],
          rekomendasi_seduh: ["Kalita"],
          harga_100g_idr: 50000,
          harga_200g_idr: 95000,
          harga_1kg_idr: 300000,
          stok_tersedia_kg: 5,
          status_aktif: false,
        },
        {
          sku: "RKB-DRP-ASSORT",
          nama_produk: "Drip Bag Assorted",
          kategori: "Assorted",
          proses_pasca_panen: "Assorted",
          cupping_score: null,
          tasting_notes: ["Balanced"],
          rekomendasi_seduh: ["Drip"],
          harga_100g_idr: 55000,
          harga_200g_idr: null,
          harga_1kg_idr: null,
          stok_tersedia_kg: 4,
          status_aktif: true,
        },
      ],
    };
    await redis.send("SET", ["cache:katalog_kopi", JSON.stringify(wf03Envelope)]);

    const wf = loadWorkflow();
    const { executedNodes } = await runWf07(
      wf,
      {
        chat_id: 246813579,
        order_id: "ORD-WF03-ENV-1",
        customer_name: "Kafe Argopuro",
        customer_email: "kafe@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-wf03-env",
        items: [
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.5" },
          { sku: "RKB-ARG-HONEY", qty_kg: "0.33" },
        ],
      },
      makeEnv(),
      tgMockPort,
      { qrisMockPort },
    );

    expect(executedNodes).toContain("Send QRIS Photo");
    const rawMeta = await redis.send("GET", ["order:ORD-WF03-ENV-1:meta"]);
    const meta = JSON.parse(String(rawMeta)) as {
      items: Array<Record<string, unknown>>;
      subtotal_idr: number;
      unique_code: number;
      total_tagihan_idr: number;
      customer_name: string;
      chat_id: number;
    };

    const expectedHoneySubtotal = Math.round((330 * 210001) / 1000);
    const expectedSubtotal = 125000 + expectedHoneySubtotal;
    expect(meta.subtotal_idr).toBe(expectedSubtotal);
    expect(meta.items).toEqual([
      {
        sku: "RKB-ARG-CIKAS",
        qty_kg: "0.5",
        description: "Argopuro Cikasur Natural (0.5 kg)",
        qty: 1,
        unitPriceIdr: 125000,
        subtotalIdr: 125000,
      },
      {
        sku: "RKB-ARG-HONEY",
        qty_kg: "0.33",
        description: "Argopuro Honey Process (0.33 kg)",
        qty: 1,
        unitPriceIdr: expectedHoneySubtotal,
        subtotalIdr: expectedHoneySubtotal,
      },
    ]);
    expect(meta.items.reduce((sum, it) => sum + Number(it.subtotalIdr), 0)).toBe(meta.subtotal_idr);

    const pdfValidation = validateInvoiceRequest({
      invoiceNumber: "INV-ORD-WF03-ENV-1",
      orderId: "ORD-WF03-ENV-1",
      paymentTimestamp: new Date().toISOString(),
      paymentMethod: "Dynamic QRIS",
      settlementRefId: "REF-WF03-1",
      customerName: meta.customer_name,
      telegramHandleOrId: String(meta.chat_id),
      customerEmail: null,
      items: meta.items.map((it) => ({
        sku: String(it.sku),
        description: String(it.description),
        qty: Number(it.qty),
        unitPriceIdr: Number(it.unitPriceIdr),
        subtotalIdr: Number(it.subtotalIdr),
      })),
      subtotalIdr: meta.subtotal_idr,
      uniqueCode: meta.unique_code,
      grandTotalIdr: meta.total_tagihan_idr,
      settled: true,
    });
    expect(pdfValidation.ok).toBe(true);

    // Inactive SKU and null harga_1kg_idr SKU fail closed with PRICE_UNAVAILABLE
    for (const unavailableSku of ["RKB-ARG-WINEY", "RKB-DRP-ASSORT"]) {
      tgMessages = [];
      const res = await runWf07(
        wf,
        {
          chat_id: 246813579,
          order_id: `ORD-UNAVAIL-${unavailableSku}`,
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          items: [{ sku: unavailableSku, qty_kg: "0.5" }],
        },
        makeEnv(),
        tgMockPort,
      );
      expect(res.nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json?.errorCode).toBe(
        "PRICE_UNAVAILABLE",
      );
      expect(tgMessages).toHaveLength(1);
    }

    // Object map catalog format also extracts nama_produk & harga_1kg_idr
    await redis.send("SET", [
      "cache:katalog_kopi",
      JSON.stringify({
        "RKB-ARG-CIKAS": { nama_produk: "Cikasur Map", harga_1kg_idr: 200000 },
      }),
    ]);
    const mapRes = await runWf07(
      wf,
      {
        chat_id: 246813579,
        order_id: "ORD-MAP-1",
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5" }],
      },
      makeEnv(),
      tgMockPort,
      { qrisMockPort },
    );
    expect(mapRes.executedNodes).toContain("Send QRIS Photo");
    const mapMeta = JSON.parse(String(await redis.send("GET", ["order:ORD-MAP-1:meta"]))) as {
      items: Array<Record<string, unknown>>;
    };
    expect(mapMeta.items[0]?.description).toBe("Cikasur Map (0.5 kg)");
    expect(mapMeta.items[0]?.subtotalIdr).toBe(100000);
  });

  test("QRIS_WORKER_URL trailing slashes are stripped before /qris/generate", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
    const env = makeEnv();
    env.QRIS_WORKER_URL = `http://127.0.0.1:${qrisMockPort}///`;

    const wf = loadWorkflow();
    const { executedNodes } = await runWf07(
      wf,
      {
        chat_id: 11223344,
        order_id: "ORD-TRAIL-SLASH",
        customer_name: "Tono",
        customer_email: "tono@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-slash",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      env,
      tgMockPort,
      { qrisMockPort },
    );

    expect(executedNodes).toContain("Generate Dynamic QRIS");
    expect(executedNodes).toContain("Send QRIS Photo");
    expect(executedNodes).not.toContain("Compensate Rollback Order");
    expect(qrisRequests).toHaveLength(1);
    expect(tgPhotos).toHaveLength(1);
  });

  test("Telegram 4xx/5xx on Send Stock Error and Send Rollback Notice does not throw unhandled errors; chat_id === 0 suppresses notices while negative group chat_id delivers", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "0.10"]);
    const wf = loadWorkflow();

    // 1. chat_id === 0 suppresses Send Stock Error completely, while negative group chat_id delivers
    tgMessages = [];
    tgSendMessageAttempts = 0;
    const zeroChatRes = await runWf07(
      wf,
      {
        chat_id: 0,
        order_id: "ORD-BAD-CHAT-0",
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
    );
    expect(zeroChatRes.executedNodes).toContain("Can Notify Stock Error?");
    expect(zeroChatRes.executedNodes).not.toContain("Send Stock Error");
    expect(tgSendMessageAttempts).toBe(0);
    expect(tgMessages).toHaveLength(0);

    tgMessages = [];
    tgSendMessageAttempts = 0;
    const groupChatRes = await runWf07(
      wf,
      {
        chat_id: -1001234567890,
        order_id: "ORD-GROUP-CHAT",
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
    );
    expect(groupChatRes.executedNodes).toContain("Can Notify Stock Error?");
    expect(groupChatRes.executedNodes).toContain("Send Stock Error");
    expect(tgSendMessageAttempts).toBe(1);
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]?.chat_id).toBe(-1001234567890);

    // 2. Telegram 400/500 on Send Stock Error is absorbed via continueErrorOutput
    for (const tgMode of ["error_400", "error_500"] as const) {
      tgSendMessageMode = tgMode;
      tgSendMessageAttempts = 0;
      const errStockRes = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: `ORD-TG-STOCK-${tgMode}`,
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        makeEnv(),
        tgMockPort,
      );
      expect(errStockRes.executedNodes).toContain("Send Stock Error");
      expect(tgSendMessageAttempts).toBe(2);
    }

    // 3. Telegram 500 on Send Rollback Notice is absorbed via continueErrorOutput while stock/status rollback persists
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "5.00"]);
    qrisMode = "error_500";
    tgSendMessageMode = "error_500";
    tgSendMessageAttempts = 0;
    const rbRes = await runWf07(
      wf,
      {
        chat_id: 123456789,
        order_id: "ORD-TG-RB-500",
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
      { qrisMockPort },
    );
    expect(rbRes.executedNodes).toContain("Compensate Rollback Order");
    expect(rbRes.executedNodes).toContain("Send Rollback Notice");
    expect(tgSendMessageAttempts).toBe(2);
    expect(await redis.send("GET", ["order:ORD-TG-RB-500:status"])).toBe("CANCELLED");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("5.00");
  });

  test("ABORTED_ALREADY_PAID during Compensate Rollback Order preserves PAID status/stock and suppresses Send Rollback Notice", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
    tgSendPhotoMode = "error_500";
    onTgSendPhotoAttempt = async (attempt) => {
      if (attempt === 1) {
        await redis.send("SET", ["order:ORD-RACE-PAID:status", "PAID"]);
      }
    };

    const wf = loadWorkflow();
    const { executedNodes, nodeOutputs } = await runWf07(
      wf,
      {
        chat_id: 999000111,
        order_id: "ORD-RACE-PAID",
        customer_name: "Nadia",
        customer_email: "nadia@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-race-paid",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
      { qrisMockPort },
    );

    expect(executedNodes).toContain("Compensate Rollback Order");
    expect(executedNodes).toContain("Can Notify Rollback?");
    expect(executedNodes).not.toContain("Send Rollback Notice");
    expect(tgMessages).toHaveLength(0);

    const compOut = nodeOutputs.get("Compensate Rollback Order")?.[0]?.json;
    expect(compOut?.rolledBack).toBe(false);
    expect(compOut?.abortedAlreadyPaid).toBe(true);
    expect(compOut?.suppressNotice).toBe(true);
    expect(await redis.send("GET", ["order:ORD-RACE-PAID:status"])).toBe("PAID");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("9.50");
  });

  describe("WF-07 Remediation (RKB-213)", () => {
  test("RKB-213 invariants: wf07-append-sheets uses serviceAccount and webhook node exposes POST /webhook/checkout", () => {
    const wf = loadWorkflow();
    const sheetsNode = wf.nodes.find((n) => n.id === "wf07-append-sheets");
    expect(sheetsNode?.parameters.authentication).toBe("serviceAccount");
    const webhookNode = wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook");
    expect(webhookNode?.parameters.path).toBe("checkout");
    expect(webhookNode?.parameters.httpMethod).toBe("POST");
    expect(webhookNode?.parameters.responseMode).toBe("responseNode");
  });

  test("RKB-213 webhook rejects missing/invalid X-Internal-Secret with 401 without mutating stock", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "5.00"]);
    const wf = loadWorkflow();
    for (const badHeaders of [{}, { "X-Internal-Secret": "wrong" }, { "X-Internal-Secret": "short" }]) {
      const res = await runWf07(
        wf,
        { chat_id: -1001234567890, order_id: "ORD-213-UNAUTH", items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.1" }] },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-213" },
        tgMockPort,
        { triggerMode: "webhook", webhookHeaders: badHeaders, qrisMockPort },
      );
      expect(res.webhookResponses).toEqual([
        { statusCode: 401, body: { ok: false, code: "RKB_CHECKOUT_UNAUTHORIZED", status: 401 } },
      ]);
      expect(res.executedNodes).not.toContain("Validate & Reserve Stock");
    }
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("5.00");
  });

  test("RKB-213 happy path: RKB-DRP-ASSORT 0.1kg (harga_1kg_idr: null), RKB-ARG-CIKAS 0.2kg, negative group chat_id, and cancel:{order_id} button", async () => {
    await redis.send("SET", ["stock:RKB-DRP-ASSORT", "20.00"]);
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
    await redis.send("SET", [
      "cache:katalog_kopi",
      JSON.stringify({
        version: "2026-12-03T00:00:00.000Z",
        ttl_seconds: 300,
        source: "Katalog_Kopi",
        items: [
          { sku: "RKB-DRP-ASSORT", nama_produk: "Drip Bag Assorted", harga_100g_idr: 45000, harga_200g_idr: null, harga_1kg_idr: null, status_aktif: true },
          { sku: "RKB-ARG-CIKAS", nama_produk: "Argopuro Cikasur Natural", harga_100g_idr: 45000, harga_200g_idr: 85000, harga_1kg_idr: 250000, status_aktif: true },
        ],
      }),
    ]);

    const wf = loadWorkflow();
    const res = await runWf07(
      wf,
      {
        chat_id: -1001234567890,
        order_id: "ORD-213-TIER-01",
        customer_name: "Kafe Group",
        customer_email: "kafegroup@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-213-tier",
        items: [
          { sku: "RKB-DRP-ASSORT", qty_kg: "0.1" },
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.20" },
        ],
      },
      { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-213" },
      tgMockPort,
      { triggerMode: "webhook", webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-213" }, qrisMockPort },
    );

    expect(res.webhookResponses).toHaveLength(1);
    expect(res.webhookResponses[0]?.statusCode).toBe(200);
    const ack = res.webhookResponses[0]?.body as Record<string, unknown>;
    expect(ack.ok).toBe(true);
    expect(ack.subtotal_idr).toBe(130000);
    expect(ack.chat_id).toBe(-1001234567890);

    const meta = JSON.parse(String(await redis.send("GET", ["order:ORD-213-TIER-01:meta"]))) as {
      items: Array<Record<string, unknown>>;
      subtotal_idr: number;
      unique_code: number;
      total_tagihan_idr: number;
    };
    expect(meta.subtotal_idr).toBe(130000);
    expect(meta.items[0]?.subtotalIdr).toBe(45000);
    expect(meta.items[1]?.subtotalIdr).toBe(85000);
    expect(
      validateInvoiceRequest({
        invoiceNumber: "INV-ORD-213-TIER-01",
        orderId: "ORD-213-TIER-01",
        paymentTimestamp: new Date().toISOString(),
        paymentMethod: "Dynamic QRIS",
        settlementRefId: "REF-213-1",
        customerName: "Kafe Group",
        telegramHandleOrId: "-1001234567890",
        customerEmail: null,
        items: meta.items.map((it) => ({
          sku: String(it.sku),
          description: String(it.description),
          qty: Number(it.qty),
          unitPriceIdr: Number(it.unitPriceIdr),
          subtotalIdr: Number(it.subtotalIdr),
        })),
        subtotalIdr: meta.subtotal_idr,
        uniqueCode: meta.unique_code,
        grandTotalIdr: meta.total_tagihan_idr,
        settled: true,
      }).ok,
    ).toBe(true);

    expect(tgPhotos).toHaveLength(1);
    expect(tgPhotos[0]?.chat_id).toBe("-1001234567890");
    const btn = tgPhotos[0]?.reply_markup?.inline_keyboard?.[0]?.[0];
    expect(btn).toEqual({ text: "❌ Batalkan Pesanan", callback_data: "cancel:ORD-213-TIER-01" });
    expect(Buffer.byteLength(btn?.callback_data ?? "", "utf8")).toBeLessThanOrEqual(64);
  });

  test("RKB-213 webhook post-200 QRIS error/rollback returns 200 ack and delivers rollback notice to negative group chat_id", async () => {
    await redis.send("SET", ["stock:RKB-ARG-CIKAS", "5.00"]);
    qrisMode = "error_500";
    const wf = loadWorkflow();
    const res = await runWf07(
      wf,
      {
        chat_id: -1009876543210,
        order_id: "ORD-213-RB-GRP",
        customer_name: "Budi",
        customer_email: "budi@example.com",
        shipping_address: "Jl. Argopuro 12, Jember",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      },
      makeEnv(),
      tgMockPort,
      { triggerMode: "webhook", webhookHeaders: { "X-Settlement-Secret": TEST_SETTLEMENT_SECRET }, qrisMockPort },
    );
    expect(res.webhookResponses).toHaveLength(1);
    expect(res.webhookResponses[0]?.statusCode).toBe(200);
    expect(res.executedNodes).toContain("Compensate Rollback Order");
    expect(res.executedNodes).not.toContain("Respond 422 Checkout Error");
    const rbOut = res.nodeOutputs.get("Compensate Rollback Order")?.[0]?.json as Record<string, unknown>;
    expect(rbOut?.failing_node).toBe("Generate Dynamic QRIS");
    expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("5.00");
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]?.chat_id).toBe(-1009876543210);
  });

  test("FIX-WAVE-1 regression: Append Pesanan_B2B has bounded timeout and retry config", () => {
    const wf = loadWorkflow();
    const appendNode = wf.nodes.find((n) => n.id === "wf07-append-sheets");
    expect(appendNode).toBeDefined();
    expect(appendNode?.retryOnFail).toBe(true);
    expect(appendNode?.maxTries).toBe(2);
    const timeout = (appendNode?.parameters.options as { timeout?: number } | undefined)?.timeout;
    expect(typeof timeout).toBe("number");
    expect(timeout!).toBeLessThanOrEqual(10000);
  });

  test("FIX-WAVE-1 regression: Prepare Webhook Ack redacts TELEGRAM_BOT_TOKEN when error_summary is empty and raw.error.message leaks token", async () => {
    const wf = loadWorkflow();
    const ackNode = wf.nodes.find((n) => n.id === "wf07-prepare-webhook-ack");
    expect(ackNode).toBeDefined();
    const jsCode = String(ackNode?.parameters.jsCode ?? "");

    const botToken = "123456789:AAH_TEST_SECRET_TOKEN_XYZ";
    const nodeOutputs = new Map<string, WorkflowItem[]>([
      [
        "Validate & Reserve Stock",
        [{ json: { _trigger_source: "webhook", stockReserved: true, order_id: "ORD-REDACT-1", chat_id: 111 } }],
      ],
      [
        "Compensate Rollback Order",
        [{ json: { order_id: "ORD-REDACT-1", rolledBack: true, failing_node: "Generate Dynamic QRIS" } }],
      ],
    ]);

    const $input = {
      first: () => ({ json: { error: { message: `Request failed: https://api.telegram.org/bot${botToken}/sendMessage 500` } } }),
      all: () => [{ json: { error: { message: `Request failed: https://api.telegram.org/bot${botToken}/sendMessage 500` } } }],
    };
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
      ...args: string[]
    ) => (...args: unknown[]) => Promise<WorkflowItem[]>;
    const fn = new AsyncFunction("$input", "$env", "require", "$", jsCode);
    const out = await fn(
      $input,
      { TELEGRAM_BOT_TOKEN: botToken, SETTLEMENT_SECRET: TEST_SETTLEMENT_SECRET },
      nodeRequire,
      makeNodeLookup(nodeOutputs),
    );

    const body = out[0]?.json.body as Record<string, unknown>;
    expect(body.status).toBe("ERROR");
    expect(body.failing_node).toBe("Generate Dynamic QRIS");
    expect(String(body.error)).not.toContain(botToken);
    expect(String(body.error)).toStartWith("[Generate Dynamic QRIS] ");
  });
  });

  describe("WF-07 Customer Email & Shipping Address Persistence (RKB-LIVE-103)", () => {
    test("RKB-LIVE-103 invariants: wf07-exec-trigger declares customer_email and shipping_address string inputs and node count <= 25", () => {
      const wf = loadWorkflow();
      expect(wf.active).toBe(false);
      expect(wf.nodes.length).toBeLessThanOrEqual(25);
      const execTrigger = wf.nodes.find((n) => n.id === "wf07-exec-trigger");
      expect(execTrigger).toBeDefined();
      const values = (
        execTrigger?.parameters as { workflowInputs?: { values?: Array<{ name: string; type: string }> } }
      )?.workflowInputs?.values ?? [];
      expect(values).toContainEqual({ name: "customer_email", type: "string" });
      expect(values).toContainEqual({ name: "shipping_address", type: "string" });
    });

    test("RKB-LIVE-103 executeWorkflow persists customer_email and shipping_address in order:meta", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const wf = loadWorkflow();
      const { executedNodes } = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-LIVE-103-EXEC",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: "trace-live-103-exec",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        makeEnv(),
        tgMockPort,
        { qrisMockPort },
      );

      expect(executedNodes).toContain("Alloc Paycode & Init Order");
      const rawMeta = await redis.send("GET", ["order:ORD-LIVE-103-EXEC:meta"]);
      expect(rawMeta).not.toBeNull();
      const meta = JSON.parse(String(rawMeta)) as Record<string, unknown>;
      expect(meta.customer_name).toBe("Budi");
      expect(meta.customer_email).toBe("budi@example.com");
      expect(meta.shipping_address).toBe("Jl. Argopuro 12, Jember");
    });

    test("RKB-LIVE-103 webhook persists provided customer_email and shipping_address in order:meta", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const wf = loadWorkflow();
      const res = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-LIVE-103-WH-PROVIDED",
          customer_name: "Ani",
          customer_email: "ani@kopi.id",
          shipping_address: "Jl. Mawar 1",
          trace_id: "trace-live-103-wh-provided",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-103" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-103" },
          qrisMockPort,
        },
      );

      expect(res.webhookResponses).toHaveLength(1);
      expect(res.webhookResponses[0]?.statusCode).toBe(200);
      const rawMeta = await redis.send("GET", ["order:ORD-LIVE-103-WH-PROVIDED:meta"]);
      expect(rawMeta).not.toBeNull();
      const meta = JSON.parse(String(rawMeta)) as Record<string, unknown>;
      expect(meta.customer_email).toBe("ani@kopi.id");
      expect(meta.shipping_address).toBe("Jl. Mawar 1");
    });

    test("RKB-LIVE-103 direct webhook omitting email and address fails closed with INVALID_INPUT", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const wf = loadWorkflow();

      const resNoEnv = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-LIVE-103-WH-DEFAULT",
          customer_name: "Anon",
          trace_id: "trace-live-103-wh-default",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-103" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-103" },
          qrisMockPort,
        },
      );

      expect(resNoEnv.webhookResponses).toHaveLength(1);
      expect(resNoEnv.webhookResponses[0]?.statusCode).toBe(422);
      const bodyNoEnv = resNoEnv.webhookResponses[0]?.body as Record<string, unknown>;
      expect(bodyNoEnv.ok).toBe(false);
      expect(bodyNoEnv.code).toBe("INVALID_INPUT");
      expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
      expect(await redis.send("GET", ["order:ORD-LIVE-103-WH-DEFAULT:meta"])).toBeNull();

      const resWithEnv = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-LIVE-103-WH-ENV",
          customer_name: "Anon Env",
          trace_id: "trace-live-103-wh-env",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        {
          ...makeEnv(),
          INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-103",
          PREPROD_FALLBACK_EMAIL: "qa-fallback@rkb.id",
        },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-103" },
          qrisMockPort,
        },
      );

      expect(resWithEnv.webhookResponses).toHaveLength(1);
      expect(resWithEnv.webhookResponses[0]?.statusCode).toBe(422);
      const bodyWithEnv = resWithEnv.webhookResponses[0]?.body as Record<string, unknown>;
      expect(bodyWithEnv.ok).toBe(false);
      expect(bodyWithEnv.code).toBe("INVALID_INPUT");
      expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
      expect(await redis.send("GET", ["order:ORD-LIVE-103-WH-ENV:meta"])).toBeNull();
    });

    test("TECH-058 wf07-validate-reserve rejects invalid customer_name, customer_email, and shipping_address with INVALID_INPUT and zero Redis/Sheets mutations", async () => {
      const wf = loadWorkflow();
      const basePayload = {
        chat_id: 123456789,
        customer_name: "Budi Santoso",
        customer_email: "budi@kopi.id",
        shipping_address: "Jl. Argopuro 12, Jember",
        trace_id: "trace-tech-058",
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
      };

      const invalidCases: Array<{ label: string; patch: Record<string, unknown> }> = [
        { label: "missing_name", patch: { customer_name: undefined } },
        { label: "blank_name", patch: { customer_name: "   " } },
        { label: "short_name", patch: { customer_name: "A" } },
        { label: "long_name", patch: { customer_name: "x".repeat(101) } },
        { label: "missing_email", patch: { customer_email: undefined } },
        { label: "blank_email", patch: { customer_email: "   " } },
        { label: "invalid_email_no_at", patch: { customer_email: "budi.kopi.id" } },
        { label: "invalid_email_no_tld", patch: { customer_email: "budi@localhost" } },
        { label: "long_email", patch: { customer_email: `${"a".repeat(247)}@kopi.id` } },
        { label: "missing_address", patch: { shipping_address: undefined } },
        { label: "blank_address", patch: { shipping_address: "    " } },
        { label: "short_address", patch: { shipping_address: "Jl." } },
        { label: "long_address", patch: { shipping_address: "x".repeat(501) } },
      ];

      for (const tc of invalidCases) {
        await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
        const orderId = `ORD-TECH058-${tc.label.toUpperCase()}`;
        const payload: Record<string, unknown> = { ...basePayload, order_id: orderId, ...tc.patch };
        if (tc.patch.customer_name === undefined && "customer_name" in tc.patch) delete payload.customer_name;
        if (tc.patch.customer_email === undefined && "customer_email" in tc.patch) delete payload.customer_email;
        if (tc.patch.shipping_address === undefined && "shipping_address" in tc.patch) delete payload.shipping_address;

        const res = await runWf07(
          wf,
          payload,
          { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-058" },
          tgMockPort,
          {
            triggerMode: "webhook",
            webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-058" },
            qrisMockPort,
          },
        );

        const reserveOut = res.nodeOutputs.get("Validate & Reserve Stock")?.[0]?.json;
        expect(reserveOut?.stockReserved).toBe(false);
        expect(reserveOut?.errorCode).toBe("INVALID_INPUT");
        expect(res.executedNodes).not.toContain("Alloc Paycode & Init Order");
        expect(res.executedNodes).not.toContain("Append Pesanan_B2B");
        expect(res.webhookResponses).toHaveLength(1);
        expect(res.webhookResponses[0]?.statusCode).toBe(422);
        expect((res.webhookResponses[0]?.body as Record<string, unknown>).code).toBe("INVALID_INPUT");
        expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
        expect(await redis.send("GET", [`order:${orderId}:meta`])).toBeNull();
      }
    });

    test("TECH-058 valid trimmed buyer metadata reserves stock and persists all three fields to order:meta", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const wf = loadWorkflow();
      const res = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TECH058-VALID",
          customer_name: "  Siti Aminah  ",
          customer_email: "  siti@kopi.id  ",
          shipping_address: "  Jl. Mawar No. 5, Jember  ",
          trace_id: "trace-tech-058-valid",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.5", price_per_kg_idr: 120000 }],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-058" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-058" },
          qrisMockPort,
        },
      );

      expect(res.webhookResponses).toHaveLength(1);
      expect(res.webhookResponses[0]?.statusCode).toBe(200);
      expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("9.50");
      const rawMeta = await redis.send("GET", ["order:ORD-TECH058-VALID:meta"]);
      expect(rawMeta).not.toBeNull();
      const meta = JSON.parse(String(rawMeta)) as Record<string, unknown>;
      expect(meta.customer_name).toBe("Siti Aminah");
      expect(meta.customer_email).toBe("siti@kopi.id");
      expect(meta.shipping_address).toBe("Jl. Mawar No. 5, Jember");
    });
  });

  describe("TKT-024: WF-07 grind_size validation and persistence", () => {
    test("persists valid grind_size in order:{orderId}:meta items[0] and formats Pesanan_B2B items_summary", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const appendedRows: Array<Record<string, unknown>> = [];
      const wf = loadWorkflow();
      const { executedNodes } = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TKT024-GRIND",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: "trace-tkt024-grind",
          items: [
            {
              sku: "RKB-ARG-CIKAS",
              qty_kg: "0.2",
              price_per_kg_idr: 120000,
              grind_size: "Giling Sedang",
            },
          ],
        },
        { ...makeEnv(), PESANAN_B2B_DOC_ID: "sheet-doc-024" },
        tgMockPort,
        {
          qrisMockPort,
          onSheetsAppend: async (cols) => {
            appendedRows.push(cols);
            return cols;
          },
        },
      );

      expect(executedNodes).toContain("Alloc Paycode & Init Order");
      expect(executedNodes).toContain("Append Pesanan_B2B");
      const rawMeta = await redis.send("GET", ["order:ORD-TKT024-GRIND:meta"]);
      expect(rawMeta).not.toBeNull();
      const meta = JSON.parse(String(rawMeta)) as {
        items: Array<Record<string, unknown>>;
      };
      expect(meta.items[0]?.grind_size).toBe("Giling Sedang");
      expect(appendedRows).toHaveLength(1);
      expect(String(appendedRows[0]?.items_summary)).toContain("RKB-ARG-CIKAS (0.2 kg, Giling Sedang)");
    });

    test("remains backward-compatible when grind_size is omitted or null", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const appendedRows: Array<Record<string, unknown>> = [];
      const wf = loadWorkflow();
      const res = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TKT024-LEGACY",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: "trace-tkt024-legacy",
          items: [
            {
              sku: "RKB-ARG-CIKAS",
              qty_kg: "0.2",
              price_per_kg_idr: 120000,
              grind_size: null,
            },
          ],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-024", PESANAN_B2B_DOC_ID: "sheet-doc-024" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-024" },
          qrisMockPort,
          onSheetsAppend: async (cols) => {
            appendedRows.push(cols);
            return cols;
          },
        },
      );

      expect(res.webhookResponses).toHaveLength(1);
      expect(res.webhookResponses[0]?.statusCode).toBe(200);
      const rawMeta = await redis.send("GET", ["order:ORD-TKT024-LEGACY:meta"]);
      expect(rawMeta).not.toBeNull();
      const meta = JSON.parse(String(rawMeta)) as {
        items: Array<Record<string, unknown>>;
      };
      expect("grind_size" in (meta.items[0] ?? {})).toBe(false);
      expect(appendedRows).toHaveLength(1);
      expect(String(appendedRows[0]?.items_summary)).toBe("RKB-ARG-CIKAS (0.2 kg)");
    });

    test("rejects invalid grind_size with HTTP 422 INVALID_GRIND_SIZE and does not persist order:{orderId}:meta", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const wf = loadWorkflow();
      const res = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TKT024-BAD-GRIND",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: "trace-tkt024-bad-grind",
          items: [
            {
              sku: "RKB-ARG-CIKAS",
              qty_kg: "0.2",
              price_per_kg_idr: 120000,
              grind_size: "Invalid Grind",
            },
          ],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-024" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-024" },
          qrisMockPort,
        },
      );

      expect(res.webhookResponses).toHaveLength(1);
      expect(res.webhookResponses[0]?.statusCode).toBe(422);
      const body = res.webhookResponses[0]?.body as Record<string, unknown>;
      expect(body?.code).toBe("INVALID_GRIND_SIZE");
      expect(await redis.send("GET", ["order:ORD-TKT024-BAD-GRIND:meta"])).toBeNull();
      expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
    });
  });

  describe("WF-07 Async QRIS and Google Sheets Decoupling (TECH-064 / TKT-001)", () => {
    test("valid webhook checkout executes Respond 200 Checkout before Append Pesanan_B2B and Send QRIS Photo", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const appendedRows: Array<Record<string, unknown>> = [];
      const wf = loadWorkflow();
      const res = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TECH064-ASYNC-1",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: "trace-tech064-async-1",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.2", price_per_kg_idr: 120000 }],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-064", PESANAN_B2B_DOC_ID: "sheet-doc-064" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-064" },
          qrisMockPort,
          onSheetsAppend: async (cols) => {
            appendedRows.push(cols);
            return cols;
          },
        },
      );

      expect(res.webhookResponses).toHaveLength(1);
      expect(res.webhookResponses[0]?.statusCode).toBe(200);
      const body = res.webhookResponses[0]?.body as Record<string, unknown>;
      expect(body?.status).toBe("PENDING_PAYMENT");
      expect(body?.order_id).toBe("ORD-TECH064-ASYNC-1");

      const respondIdx = res.executedNodes.indexOf("Respond 200 Checkout");
      const sheetsIdx = res.executedNodes.indexOf("Append Pesanan_B2B");
      const sendPhotoIdx = res.executedNodes.indexOf("Send QRIS Photo");
      expect(respondIdx).toBeGreaterThanOrEqual(0);
      expect(sheetsIdx).toBeGreaterThan(respondIdx);
      expect(sendPhotoIdx).toBeGreaterThan(sheetsIdx);
      expect(appendedRows).toHaveLength(1);
      expect(appendedRows[0]?.order_id).toBe("ORD-TECH064-ASYNC-1");
    });

    test("invalid input (422) or insufficient stock fails closed before Respond 200 Checkout with zero Sheets/QRIS calls", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "0.10"]);
      let sheetsCalled = 0;
      const wf = loadWorkflow();

      const invalidRes = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TECH064-INVALID",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "",
          trace_id: "trace-tech064-invalid",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.05", price_per_kg_idr: 120000 }],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-064" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-064" },
          qrisMockPort,
          onSheetsAppend: async (cols) => {
            sheetsCalled++;
            return cols;
          },
        },
      );

      expect(invalidRes.webhookResponses).toHaveLength(1);
      expect(invalidRes.webhookResponses[0]?.statusCode).toBe(422);
      expect(invalidRes.executedNodes).not.toContain("Respond 200 Checkout");
      expect(invalidRes.executedNodes).not.toContain("Append Pesanan_B2B");
      expect(invalidRes.executedNodes).not.toContain("Generate Dynamic QRIS");
      expect(invalidRes.executedNodes).not.toContain("Send QRIS Photo");

      const stockRes = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TECH064-NOSTOCK",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: "trace-tech064-nostock",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.0", price_per_kg_idr: 120000 }],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-064" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-064" },
          qrisMockPort,
          onSheetsAppend: async (cols) => {
            sheetsCalled++;
            return cols;
          },
        },
      );

      expect(stockRes.webhookResponses).toHaveLength(1);
      expect(stockRes.webhookResponses[0]?.statusCode).toBe(422);
      expect(stockRes.executedNodes).not.toContain("Respond 200 Checkout");
      expect(stockRes.executedNodes).not.toContain("Append Pesanan_B2B");
      expect(stockRes.executedNodes).not.toContain("Generate Dynamic QRIS");
      expect(stockRes.executedNodes).not.toContain("Send QRIS Photo");
      expect(sheetsCalled).toBe(0);
    });

    test("post-200 failure in Append Pesanan_B2B triggers Compensate Rollback Order and Send Rollback Notice without Respond 422 Checkout Error", async () => {
      await redis.send("SET", ["stock:RKB-ARG-CIKAS", "10.00"]);
      const wf = loadWorkflow();
      const res = await runWf07(
        wf,
        {
          chat_id: 123456789,
          order_id: "ORD-TECH064-POST200-ERR",
          customer_name: "Budi",
          customer_email: "budi@example.com",
          shipping_address: "Jl. Argopuro 12, Jember",
          trace_id: "trace-tech064-post200-err",
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.2", price_per_kg_idr: 120000 }],
        },
        { ...makeEnv(), INTERNAL_WEBHOOK_SECRET: "rkb-internal-secret-064", PESANAN_B2B_DOC_ID: "sheet-doc-064" },
        tgMockPort,
        {
          triggerMode: "webhook",
          webhookHeaders: { "X-Internal-Secret": "rkb-internal-secret-064" },
          qrisMockPort,
          onSheetsAppend: async () => {
            throw new Error("Google Sheets 503 Service Unavailable");
          },
        },
      );

      expect(res.webhookResponses).toHaveLength(1);
      expect(res.webhookResponses[0]?.statusCode).toBe(200);
      expect(res.executedNodes).toContain("Respond 200 Checkout");
      expect(res.executedNodes).toContain("Compensate Rollback Order");
      expect(res.executedNodes).toContain("Send Rollback Notice");
      expect(res.executedNodes).not.toContain("Respond 422 Checkout Error");
      expect(await redis.send("GET", ["stock:RKB-ARG-CIKAS"])).toBe("10.00");
      expect(await redis.send("GET", ["order:ORD-TECH064-POST200-ERR:status"])).toBe("CANCELLED");
    });
  });
});
