import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const nodeRequire = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const ROLLBACK_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "rollback_order.lua");
const RESERVE_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "reserve_stock.lua");
const ALLOC_LUA_PATH = path.join(REPO_ROOT, "scripts", "lua", "alloc_paycode.lua");
const WF06_PATH = path.join(REPO_ROOT, "workflows", "wf06-expiry-rollback.json");
const LIVE_TG_MOCK_BASE = "http://127.0.0.1:8081";

const ALLOWED_TG_HTML_TAGS = new Set(["b", "i", "u", "s", "code", "pre", "blockquote", "a"]);
const ORDER_ROLLBACK_RESULT_KEYS = new Set([
  "orderId",
  "outcome",
  "restoredItems",
  "releasedCode",
  "notificationSent",
]);
const RESTORED_ITEM_KEYS = new Set(["sku", "restoredKg", "newBalanceKg"]);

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
  instanceId?: string;
}

interface WorkflowItem {
  json: Record<string, unknown>;
  pairedItem?: { item: number } | number;
  _lineage?: Record<string, number>;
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

interface RecordedSheetsUpdate {
  documentId: string;
  sheetName: string;
  order_id: unknown;
  status_pesanan: unknown;
  status?: unknown;
}

interface WorkflowRunEnv {
  redisPort: number;
  isRedisDown: () => boolean;
  tgMockPort: number;
  onSheetsUpdate: (
    columns: Record<string, unknown>,
    node: N8nNode,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onRedisCommand?: (args: string[]) => void;
}

class HttpRequestAttemptError extends Error {
  readonly statusCode: number;
  readonly attemptCount: number;

  constructor(message: string, statusCode: number, attemptCount: number) {
    super(message);
    this.name = "NodeApiError";
    this.statusCode = statusCode;
    this.attemptCount = attemptCount;
  }
}

// ---------------------------------------------------------------------------
// Minimal RESP2 Helpers & Telegram HTML / OrderRollbackResult Validators
// ---------------------------------------------------------------------------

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

function parseRespFrames(buf: Buffer): string[][] {
  const frames: string[][] = [];
  let offset = 0;
  while (offset < buf.length) {
    const parsed = parseRespAt(buf, offset);
    if (!parsed.done || parsed.nextOffset === undefined) break;
    if (Array.isArray(parsed.value)) {
      frames.push(parsed.value.map((v) => String(v)));
    }
    offset = parsed.nextOffset;
  }
  return frames;
}

function validateTelegramHtml(input: string): { ok: boolean; error?: string } {
  if (input.length > 4096) {
    return { ok: false, error: `Bad Request: message is too long (${input.length})` };
  }
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return { ok: false, error: `Bad Request: unpaired high surrogate at ${i}` };
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return { ok: false, error: `Bad Request: unpaired low surrogate at ${i}` };
    }
  }
  const badEntity = /&(?!(?:amp|lt|gt|quot);)/.exec(input);
  if (badEntity) {
    return { ok: false, error: `Bad Request: can't parse entities: unescaped '&'` };
  }
  const tagStack: string[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    const ch = input[cursor]!;
    if (ch === ">") {
      return { ok: false, error: `Bad Request: can't parse entities: stray '>' at ${cursor}` };
    }
    if (ch !== "<") {
      cursor++;
      continue;
    }
    const closeIdx = input.indexOf(">", cursor + 1);
    if (closeIdx === -1) {
      return { ok: false, error: `Bad Request: can't parse entities: unclosed '<' at ${cursor}` };
    }
    const rawTag = input.slice(cursor + 1, closeIdx);
    if (rawTag.startsWith("/")) {
      const tagName = rawTag.slice(1).trim().toLowerCase();
      if (!ALLOWED_TG_HTML_TAGS.has(tagName)) {
        return { ok: false, error: `Bad Request: can't parse entities: unsupported </${tagName}>` };
      }
      const popped = tagStack.pop();
      if (popped !== tagName) {
        return { ok: false, error: `Bad Request: can't parse entities: mismatched </${tagName}>` };
      }
    } else {
      const match = /^([a-zA-Z]+)(?:\s+href="[^"]+")?$/.exec(rawTag.trim());
      const tagName = match?.[1]?.toLowerCase() ?? "";
      if (!ALLOWED_TG_HTML_TAGS.has(tagName) || (tagName !== "a" && rawTag.trim() !== tagName)) {
        return { ok: false, error: `Bad Request: can't parse entities: unsupported <${rawTag}>` };
      }
      tagStack.push(tagName);
    }
    cursor = closeIdx + 1;
  }
  if (tagStack.length > 0) {
    return { ok: false, error: `Bad Request: can't parse entities: unclosed tag(s)` };
  }
  return { ok: true };
}

function assertValidOrderRollbackResult(result: Record<string, unknown>): void {
  for (const key of Object.keys(result)) {
    expect(ORDER_ROLLBACK_RESULT_KEYS.has(key)).toBe(true);
  }
  expect(typeof result.orderId).toBe("string");
  expect(String(result.orderId).length).toBeGreaterThanOrEqual(1);
  expect(["EXPIRED", "CANCELLED", "ABORTED_ALREADY_PAID", "ABORTED_ALREADY_TERMINAL"]).toContain(
    result.outcome,
  );
  expect(typeof result.notificationSent).toBe("boolean");
  if (result.restoredItems !== undefined) {
    expect(Array.isArray(result.restoredItems)).toBe(true);
    for (const rawItem of result.restoredItems as Array<Record<string, unknown>>) {
      for (const key of Object.keys(rawItem)) {
        expect(RESTORED_ITEM_KEYS.has(key)).toBe(true);
      }
      expect(String(rawItem.sku)).toMatch(/^RKB-[A-Z0-9-]+$/);
      expect(String(rawItem.restoredKg)).toMatch(/^[0-9]+\.[0-9]{2}$/);
      expect(String(rawItem.newBalanceKg)).toMatch(/^[0-9]+\.[0-9]{2}$/);
    }
  }
  if (result.releasedCode !== undefined && result.releasedCode !== null) {
    expect(Number.isInteger(result.releasedCode)).toBe(true);
    expect(Number(result.releasedCode)).toBeGreaterThanOrEqual(10);
    expect(Number(result.releasedCode)).toBeLessThanOrEqual(999);
  }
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

// ---------------------------------------------------------------------------
// Real n8n Graph Executor (ScheduleTrigger, ExecuteWorkflowTrigger, If, Code,
// GoogleSheets v4, HTTP Request v4.2 with pairedItem & itemMatching lineage)
// ---------------------------------------------------------------------------

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<WorkflowItem[]>;

function createDataProxy(
  nodeOutputs: Map<string, WorkflowItem[]>,
  currentItems: WorkflowItem[],
  activeItemIndex = 0,
) {
  return (nodeName: string) => {
    const ensureExecuted = (): WorkflowItem[] => {
      if (!nodeOutputs.has(nodeName)) {
        throw new Error(`ExpressionError: Node '${nodeName}' hasn't been executed`);
      }
      return nodeOutputs.get(nodeName)!;
    };
    const resolveLinked = (idx: number): WorkflowItem => {
      const targetList = ensureExecuted();
      const cur = currentItems[idx];
      const lineageIdx = cur?._lineage?.[nodeName];
      if (lineageIdx !== undefined && targetList[lineageIdx] !== undefined) {
        return targetList[lineageIdx]!;
      }
      return targetList[idx] ?? targetList[0] ?? { json: {} };
    };
    return {
      isExecuted: nodeOutputs.has(nodeName),
      first: () => ensureExecuted()[0] ?? { json: {} },
      last: () => {
        const list = ensureExecuted();
        return list[list.length - 1] ?? { json: {} };
      },
      get item(): WorkflowItem {
        return resolveLinked(activeItemIndex);
      },
      itemMatching: (idx: number): WorkflowItem => resolveLinked(idx),
      all: () => ensureExecuted(),
    };
  };
}

function evalN8nExpr(
  rawExpr: unknown,
  currentItems: WorkflowItem[],
  itemIndex: number,
  nodeOutputs: Map<string, WorkflowItem[]>,
  executionId: string,
): unknown {
  if (typeof rawExpr !== "string" || !rawExpr.startsWith("={{")) {
    return rawExpr;
  }
  const inner = rawExpr.slice(3, -2).trim();
  const currentItem = currentItems[itemIndex] ?? { json: {} };
  const $ = createDataProxy(nodeOutputs, currentItems, itemIndex);
  const fn = new Function("$json", "$", "$execution", "$env", `return (${inner});`) as (
    j: Record<string, unknown>,
    ref: typeof $,
    exec: { id: string },
    envVars: Record<string, string | undefined>,
  ) => unknown;
  return fn(currentItem.json, $, { id: executionId }, process.env);
}

function evalIfCondition(
  node: N8nNode,
  currentItems: WorkflowItem[],
  itemIndex: number,
  nodeOutputs: Map<string, WorkflowItem[]>,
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
    const left = evalN8nExpr(cond.leftValue, currentItems, itemIndex, nodeOutputs, executionId);
    const right = evalN8nExpr(cond.rightValue, currentItems, itemIndex, nodeOutputs, executionId);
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

function appendNodeOutput(
  nodeOutputs: Map<string, WorkflowItem[]>,
  nodeName: string,
  newItems: WorkflowItem[],
): number {
  const existing = nodeOutputs.get(nodeName) ?? [];
  const baseOffset = existing.length;
  nodeOutputs.set(nodeName, [...existing, ...newItems]);
  return baseOffset;
}

async function executeWorkflowGraph(
  wf: N8nWorkflow,
  triggerMode: "schedule" | "manual_cancel" | "webhook_cancel",
  initialInput: Record<string, unknown>,
  executionId: string,
  env: WorkflowRunEnv,
): Promise<{
  terminalOutputs: Map<string, WorkflowItem[]>;
  nodeOutputs: Map<string, WorkflowItem[]>;
  executedNodes: string[];
  webhookResponse: { statusCode: number; body: unknown } | null;
}> {
  const triggerNode =
    triggerMode === "schedule"
      ? wf.nodes.find((n) => n.type === "n8n-nodes-base.scheduleTrigger")
      : triggerMode === "manual_cancel"
        ? wf.nodes.find((n) => n.type === "n8n-nodes-base.executeWorkflowTrigger")
        : (wf.nodes.find((n) => n.id === "wf06-cancel-webhook") ??
          wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook"));
  if (!triggerNode) {
    throw new Error(`WF-06 missing trigger node for mode ${triggerMode}`);
  }

  const nodesByName = new Map(wf.nodes.map((n) => [n.name, n]));
  const nodeOutputs = new Map<string, WorkflowItem[]>();
  const terminalOutputs = new Map<string, WorkflowItem[]>();
  const executedNodes: string[] = [];
  let webhookResponse: { statusCode: number; body: unknown } | null = null;

  const initialItems: WorkflowItem[] = [
    {
      json: initialInput,
      _lineage: { [triggerNode.name]: 0 },
    },
  ];
  const queue: Array<{ nodeName: string; items: WorkflowItem[] }> = [
    { nodeName: triggerNode.name, items: initialItems },
  ];

  while (queue.length > 0) {
    const step = queue.shift()!;
    if (step.items.length === 0) continue;
    const node = nodesByName.get(step.nodeName);
    if (!node) throw new Error(`Missing node: ${step.nodeName}`);
    executedNodes.push(node.name);
    const conns = wf.connections[node.name]?.main ?? [];

    if (
      node.type === "n8n-nodes-base.scheduleTrigger" ||
      node.type === "n8n-nodes-base.executeWorkflowTrigger" ||
      node.type === "n8n-nodes-base.webhook"
    ) {
      appendNodeOutput(nodeOutputs, node.name, step.items);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.if") {
      const trueItems: WorkflowItem[] = [];
      const falseItems: WorkflowItem[] = [];
      const baseOffset = (nodeOutputs.get(node.name) ?? []).length;
      const recorded: WorkflowItem[] = [];

      for (let i = 0; i < step.items.length; i++) {
        const item = step.items[i]!;
        const passed = evalIfCondition(node, step.items, i, nodeOutputs, executionId);
        const cloned: WorkflowItem = {
          json: item.json,
          pairedItem: { item: i },
          _lineage: { ...item._lineage, [node.name]: baseOffset + i },
        };
        recorded.push(cloned);
        if (passed) trueItems.push(cloned);
        else falseItems.push(cloned);
      }
      appendNodeOutput(nodeOutputs, node.name, recorded);

      if (trueItems.length > 0) {
        if ((conns[0] ?? []).length === 0) {
          terminalOutputs.set(node.name, [...(terminalOutputs.get(node.name) ?? []), ...trueItems]);
        }
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: trueItems });
        }
      }
      if (falseItems.length > 0) {
        if ((conns[1] ?? []).length === 0) {
          terminalOutputs.set(
            node.name,
            [...(terminalOutputs.get(node.name) ?? []), ...falseItems],
          );
        }
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: falseItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.code") {
      const jsCode = String(node.parameters.jsCode ?? "");
      const $input = {
        first: () => step.items[0] ?? { json: {} },
        all: () => step.items,
      };
      const $ = createDataProxy(nodeOutputs, step.items, 0);
      const nodeSandboxRequire = (spec: string): unknown => {
        if (spec === "node:net" || spec === "net") {
          return {
            ...net,
            createConnection: (opts: net.NetConnectOpts, cb?: () => void) => {
              if (
                typeof opts === "object" &&
                opts !== null &&
                "host" in opts &&
                opts.host === "rkb-redis" &&
                opts.port === 6379
              ) {
                const targetSocket = env.isRedisDown()
                  ? net.createConnection({ host: "127.0.0.1", port: 1 }, cb)
                  : net.createConnection({ ...opts, host: "127.0.0.1", port: env.redisPort }, cb);
                if (env.onRedisCommand) {
                  const origWrite = targetSocket.write.bind(targetSocket);
                  targetSocket.write = ((chunk: unknown, ...rest: unknown[]) => {
                    try {
                      const buf = Buffer.isBuffer(chunk)
                        ? chunk
                        : Buffer.from(String(chunk), "utf8");
                      for (const frame of parseRespFrames(buf)) {
                        env.onRedisCommand?.(frame);
                      }
                    } catch {
                      // Ignore inspection errors
                    }
                    return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
                  }) as typeof targetSocket.write;
                }
                return targetSocket;
              }
              return net.createConnection(opts, cb);
            },
          };
        }
        return nodeRequire(spec);
      };

      const maxAttempts = node.retryOnFail
        ? Math.max(1, Math.min(Number(node.maxTries ?? 1), 5))
        : 1;
      let lastErr: unknown;
      let succeededItems: WorkflowItem[] | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
          succeededItems = await runner($input, $, { id: executionId }, process.env, nodeSandboxRequire);
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < maxAttempts) {
            await Bun.sleep(1);
          }
        }
      }

      if (succeededItems !== null) {
        const baseOffset = (nodeOutputs.get(node.name) ?? []).length;
        const linkedItems: WorkflowItem[] = succeededItems.map((outItem, outIdx) => {
          const pIdx =
            typeof outItem.pairedItem === "number"
              ? outItem.pairedItem
              : (outItem.pairedItem?.item ??
                (succeededItems!.length === step.items.length ? outIdx : 0));
          if (!Number.isInteger(pIdx) || pIdx < 0 || pIdx >= step.items.length) {
            throw new Error(
              `Invalid pairedItem index ${pIdx} emitted by node '${node.name}' (input length ${step.items.length})`,
            );
          }
          const parent = step.items[pIdx]!;
          return {
            json: outItem.json,
            pairedItem: { item: pIdx },
            _lineage: { ...parent._lineage, [node.name]: baseOffset + outIdx },
          };
        });
        appendNodeOutput(nodeOutputs, node.name, linkedItems);
        if ((conns[0] ?? []).length === 0) {
          terminalOutputs.set(
            node.name,
            [...(terminalOutputs.get(node.name) ?? []), ...linkedItems],
          );
        }
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: linkedItems });
        }
      } else {
        if (node.onError !== "continueErrorOutput") throw lastErr;
        const baseOffset = (nodeOutputs.get(node.name) ?? []).length;
        const errItems: WorkflowItem[] = step.items.map((item, i) => ({
          json: {
            ...item.json,
            error: {
              message: lastErr instanceof Error ? lastErr.message : String(lastErr),
              attemptCount: maxAttempts,
            },
          },
          pairedItem: { item: i },
          _lineage: { ...item._lineage, [node.name]: baseOffset + i },
        }));
        appendNodeOutput(nodeOutputs, node.name, errItems);
        if ((conns[1] ?? []).length === 0) {
          terminalOutputs.set(
            node.name,
            [...(terminalOutputs.get(node.name) ?? []), ...errItems],
          );
        }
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
      const baseOffset = (nodeOutputs.get(node.name) ?? []).length;
      const okItems: WorkflowItem[] = [];
      const errItems: WorkflowItem[] = [];
      const allRecorded: WorkflowItem[] = [];

      for (let i = 0; i < step.items.length; i++) {
        const item = step.items[i]!;
        const evaluatedCols: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(colsCfg)) {
          evaluatedCols[k] = evalN8nExpr(v, step.items, i, nodeOutputs, executionId);
        }
        let sheetRes: Record<string, unknown> | null = null;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            sheetRes = await env.onSheetsUpdate(evaluatedCols, node);
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < maxAttempts) {
              await Bun.sleep(1);
            }
          }
        }
        if (sheetRes !== null) {
          const outItem: WorkflowItem = {
            json: sheetRes,
            pairedItem: { item: i },
            _lineage: { ...item._lineage, [node.name]: baseOffset + i },
          };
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
            _lineage: { ...item._lineage, [node.name]: baseOffset + i },
          };
          allRecorded.push(outErr);
          errItems.push(outErr);
        }
      }

      appendNodeOutput(nodeOutputs, node.name, allRecorded);
      if (okItems.length > 0) {
        if ((conns[0] ?? []).length === 0) {
          terminalOutputs.set(node.name, [...(terminalOutputs.get(node.name) ?? []), ...okItems]);
        }
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: okItems });
        }
      }
      if (errItems.length > 0) {
        if ((conns[1] ?? []).length === 0) {
          terminalOutputs.set(node.name, [...(terminalOutputs.get(node.name) ?? []), ...errItems]);
        }
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.httpRequest") {
      const opts = (node.parameters.options ?? {}) as {
        timeout?: number;
        response?: {
          response?: {
            fullResponse?: boolean;
            neverError?: boolean;
            responseFormat?: string;
          };
        };
      };
      const timeoutMs = opts.timeout ?? 10000;
      const respCfg = opts.response?.response ?? {};
      const maxAttempts = node.retryOnFail
        ? Math.max(1, Math.min(Number(node.maxTries ?? 1), 5))
        : 1;
      const method = String(node.parameters.method ?? "GET");
      const baseOffset = (nodeOutputs.get(node.name) ?? []).length;

      const okItems: WorkflowItem[] = [];
      const errItems: WorkflowItem[] = [];
      const allRecorded: WorkflowItem[] = [];

      for (let i = 0; i < step.items.length; i++) {
        const item = step.items[i]!;
        const rawUrl = String(
          evalN8nExpr(node.parameters.url, step.items, i, nodeOutputs, executionId),
        );
        if (!rawUrl.startsWith("http://tg-mock:8081")) {
          throw new Error(`Disallowed external URL in workflow node ${node.name}: ${rawUrl}`);
        }
        const targetUrl = rawUrl.replace("http://tg-mock:8081", `http://127.0.0.1:${env.tgMockPort}`);
        const headers: Record<string, string> = {};
        const headerParams =
          (node.parameters.headerParameters as {
            parameters?: Array<{ name: string; value: unknown }>;
          })?.parameters ?? [];
        for (const h of headerParams) {
          const val = evalN8nExpr(h.value, step.items, i, nodeOutputs, executionId);
          if (val !== undefined && val !== null && String(val) !== "") {
            headers[h.name] = String(val);
          }
        }

        let body: BodyInit | undefined;
        if (node.parameters.sendBody) {
          const evaluated = evalN8nExpr(
            node.parameters.jsonBody,
            step.items,
            i,
            nodeOutputs,
            executionId,
          );
          body = typeof evaluated === "string" ? evaluated : JSON.stringify(evaluated);
          if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
            headers["Content-Type"] = "application/json";
          }
        }

        let outJson: Record<string, unknown> | null = null;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            const res = await fetch(targetUrl, {
              method,
              headers,
              body,
              signal: AbortSignal.timeout(timeoutMs),
            });
            const textBody = await res.text();
            let parsedBody: unknown = textBody;
            try {
              parsedBody = JSON.parse(textBody);
            } catch {
              // keep textBody
            }
            if (!res.ok && !respCfg.neverError) {
              throw new HttpRequestAttemptError(
                `HTTP ${res.status}: ${textBody}`,
                res.status,
                attempt,
              );
            }
            if (respCfg.fullResponse) {
              outJson = { statusCode: res.status, body: parsedBody };
            } else {
              outJson =
                typeof parsedBody === "object" && parsedBody !== null
                  ? (parsedBody as Record<string, unknown>)
                  : { data: parsedBody };
            }
            break;
          } catch (err) {
            lastErr =
              err instanceof HttpRequestAttemptError
                ? err
                : new HttpRequestAttemptError(
                    err instanceof Error ? err.message : String(err),
                    0,
                    attempt,
                  );
            if (attempt < maxAttempts) {
              await Bun.sleep(1);
            }
          }
        }

        if (outJson !== null) {
          const okItem: WorkflowItem = {
            json: outJson,
            pairedItem: { item: i },
            _lineage: { ...item._lineage, [node.name]: baseOffset + i },
          };
          allRecorded.push(okItem);
          okItems.push(okItem);
        } else {
          if (node.onError !== "continueErrorOutput") throw lastErr;
          const httpErr =
            lastErr instanceof HttpRequestAttemptError
              ? lastErr
              : new HttpRequestAttemptError(String(lastErr), 0, maxAttempts);
          const errItem: WorkflowItem = {
            json: {
              error: {
                name: httpErr.name,
                message: httpErr.message,
                httpCode: httpErr.statusCode > 0 ? String(httpErr.statusCode) : undefined,
                statusCode: httpErr.statusCode > 0 ? httpErr.statusCode : undefined,
                attemptCount: maxAttempts,
              },
              ...(httpErr.statusCode > 0 ? { statusCode: httpErr.statusCode } : {}),
            },
            pairedItem: { item: i },
            _lineage: { ...item._lineage, [node.name]: baseOffset + i },
          };
          allRecorded.push(errItem);
          errItems.push(errItem);
        }
      }

      appendNodeOutput(nodeOutputs, node.name, allRecorded);
      if (okItems.length > 0) {
        if ((conns[0] ?? []).length === 0) {
          terminalOutputs.set(node.name, [...(terminalOutputs.get(node.name) ?? []), ...okItems]);
        }
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: okItems });
        }
      }
      if (errItems.length > 0) {
        if ((conns[1] ?? []).length === 0) {
          terminalOutputs.set(node.name, [...(terminalOutputs.get(node.name) ?? []), ...errItems]);
        }
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.respondToWebhook") {
      const opts = (node.parameters.options ?? {}) as { responseCode?: number };
      const statusCode = Number(opts.responseCode ?? 200);
      const body = evalN8nExpr(node.parameters.responseBody, step.items, 0, nodeOutputs, executionId);
      if (webhookResponse === null) {
        webhookResponse = { statusCode, body };
      }
      appendNodeOutput(nodeOutputs, node.name, step.items);
      if ((conns[0] ?? []).length === 0) {
        terminalOutputs.set(node.name, [...(terminalOutputs.get(node.name) ?? []), ...step.items]);
      }
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    throw new Error(`Unhandled node type in WF-06 harness: ${node.type}`);
  }

  return { terminalOutputs, nodeOutputs, executedNodes, webhookResponse };
}

// ---------------------------------------------------------------------------
// L2 / L3 Test Suite
// ---------------------------------------------------------------------------

describe("RKB-08: Expiry & Cancellation 4-Step Atomic Rollback", () => {
  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redisPort = 0;
  let redisUrl = "";
  let redis!: Bun.RedisClient;

  let tgServer!: ReturnType<typeof Bun.serve>;
  let tgMockPort = 0;
  let ackMode: "ok" | "stale_400" | "server_500" = "ok";
  let sendFailMode: "ok" | "server_500" = "ok";
  let tgMessages: RecordedTgMessage[] = [];
  let tgCallbacks: RecordedTgCallback[] = [];

  beforeAll(async () => {
    const externalUrl = process.env.REDIS_TEST_URL;
    if (externalUrl) {
      try {
        redis = await waitForRedis(externalUrl, 250);
        redisUrl = externalUrl;
        redisPort = Number(new URL(externalUrl).port || "6379");
      } catch {
        // External Redis unavailable; fall back to ephemeral redis-server.
      }
    }

    if (!redisUrl) {
      redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-expiry-redis-"));
      redisPort = await getFreePort();
      redisUrl = `redis://127.0.0.1:${redisPort}`;
      const redisBin = Bun.which("redis-server");
      const cmd = redisBin ? [redisBin] : ["mise", "x", "--", "redis-server"];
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

        if (url.pathname.endsWith("/answerCallbackQuery")) {
          const callbackQueryId = String(body.callback_query_id ?? "");
          if (ackMode === "stale_400") {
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
          if (ackMode === "server_500") {
            const description = "Internal Server Error";
            tgCallbacks.push({
              callback_query_id: callbackQueryId,
              text: typeof body.text === "string" ? body.text : undefined,
              status: 500,
              description,
            });
            return Response.json(
              { ok: false, error_code: 500, description },
              { status: 500 },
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
          if (sendFailMode === "server_500") {
            return Response.json(
              { ok: false, error_code: 500, description: "Telegram transient error" },
              { status: 500 },
            );
          }
          const parseMode = typeof body.parse_mode === "string" ? body.parse_mode : undefined;
          const text = String(body.text ?? "");
          const replyMarkup = body.reply_markup as RecordedTgMessage["reply_markup"];
          const rawChatId = Number(body.chat_id ?? 0);

          if (!Number.isSafeInteger(rawChatId) || rawChatId <= 0) {
            tgMessages.push({
              chat_id: (body.chat_id as string | number) ?? "",
              parse_mode: parseMode,
              text,
              reply_markup: replyMarkup,
              status: 400,
            });
            return Response.json(
              { ok: false, error_code: 400, description: "Bad Request: chat not found" },
              { status: 400 },
            );
          }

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
            result: { message_id: tgMessages.length, chat: { id: rawChatId } },
          });
        }

        return Response.json({ ok: true });
      },
    });
    tgMockPort = tgServer.port!;
  });

  beforeEach(async () => {
    ackMode = "ok";
    sendFailMode = "ok";
    tgMessages = [];
    tgCallbacks = [];
    await redis.send("FLUSHDB", []);
    await redis.send("SCRIPT", ["FLUSH"]);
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

  test("1. L3 Lua CAS guard aborts rollback of PAID order without restoring stock or code", async () => {
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");
    const expiresAt = Math.floor(Date.now() / 1000) - 10;

    await redis.set("order:ORD-2002:status", "PAID");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(expiresAt), "77"]);
    await redis.set(
      "pending_nominal:120077",
      JSON.stringify({
        order_id: "ORD-2002",
        subtotal_idr: 120000,
        unique_code: 77,
        expires_at: expiresAt,
      }),
    );

    let caughtErr: Error | null = null;
    try {
      await redis.send("EVAL", [
        rollbackLua,
        "5",
        "order:ORD-2002:status",
        "stock:RKB-ARG-CIKAS",
        "active_codes:120000",
        "orders:pending_expiry",
        "pending_nominal:120077",
        "EXPIRED",
        "1.00",
        "77",
        "ORD-2002",
        String(expiresAt),
      ]);
    } catch (err) {
      caughtErr = err instanceof Error ? err : new Error(String(err));
    }

    expect(caughtErr).not.toBeNull();
    expect(caughtErr!.message).toContain("ABORTED_ALREADY_PAID");
    expect(await redis.get("order:ORD-2002:status")).toBe("PAID");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("47.50");
    expect(await redis.send("ZSCORE", ["active_codes:120000", "77"])).not.toBeNull();
    expect(await redis.get("pending_nominal:120077")).not.toBeNull();
  });

  test("2. L3 Lua duplicate rollback on EXPIRED, CANCELLED, or missing order is idempotent no-op", async () => {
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

  test("3. L3 Lua backward-compatible 3-key/4-key rollback + score-guarded ZREM & pending_nominal cleanup", async () => {
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");
    const reserveLua = readFileSync(RESERVE_LUA_PATH, "utf8");
    const allocLua = readFileSync(ALLOC_LUA_PATH, "utf8");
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

    // 5-key / 5-arg score-guarded mode: matching expires_at releases both ZSET and pending_nominal
    const allocRes = (await redis.send("EVAL", [
      allocLua,
      "2",
      "active_codes:150000",
      "pending_nominal:",
      "ORD-SCORE-1",
      "150000",
      String(nowEpoch),
      "1800",
    ])) as [number, number, number];
    const [code1, total1, exp1] = allocRes;
    await redis.set("order:ORD-SCORE-1:status", "PENDING_PAYMENT");
    await redis.send("ZADD", ["orders:pending_expiry", String(exp1), "ORD-SCORE-1"]);

    const resScoreMatch = await redis.send("EVAL", [
      rollbackLua,
      "5",
      "order:ORD-SCORE-1:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:150000",
      "orders:pending_expiry",
      `pending_nominal:${total1}`,
      "EXPIRED",
      "0.50",
      String(code1),
      "ORD-SCORE-1",
      String(exp1),
    ]);
    expect(resScoreMatch).toEqual(["EXPIRED", "49.00"]);
    expect(await redis.send("ZSCORE", ["active_codes:150000", String(code1)])).toBeNull();
    expect(await redis.get(`pending_nominal:${total1}`)).toBeNull();

    // Stale sweep protection: code reallocated to ORD-SCORE-NEW with later expires_at (exp1 + 3600)
    const allocNew = (await redis.send("EVAL", [
      allocLua,
      "2",
      "active_codes:150000",
      "pending_nominal:",
      "ORD-SCORE-NEW",
      "150000",
      String(nowEpoch + 100),
      "3600",
    ])) as [number, number, number];
    const [code2, total2, exp2] = allocNew;
    expect(code2).toBe(code1);
    await redis.set("order:ORD-STALE-OLD:status", "PENDING_PAYMENT");
    await redis.send("ZADD", ["orders:pending_expiry", String(exp1), "ORD-STALE-OLD"]);

    // Rollback of ORD-STALE-OLD with stale expected_expires_at = exp1 < exp2 MUST NOT ZREM code2 or DEL pending_nominal
    const resStale = await redis.send("EVAL", [
      rollbackLua,
      "5",
      "order:ORD-STALE-OLD:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:150000",
      "orders:pending_expiry",
      `pending_nominal:${total2}`,
      "EXPIRED",
      "0.50",
      String(code2),
      "ORD-STALE-OLD",
      String(exp1),
    ]);
    expect(resStale).toEqual(["EXPIRED", "49.50"]);
    expect(Number(await redis.send("ZSCORE", ["active_codes:150000", String(code2)]))).toBe(exp2);
    const preservedPending = JSON.parse((await redis.get(`pending_nominal:${total2}`))!) as {
      order_id: string;
    };
    expect(preservedPending.order_id).toBe("ORD-SCORE-NEW");

    // Multi-SKU atomic restore in Lua (KEYS[6..], ARGV[6..])
    await redis.set("order:ORD-MULTI-LUA:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-TAPAI", "9.00");
    await redis.send("ZADD", ["active_codes:150000", String(nowEpoch + 600), "55"]);
    await redis.send("ZADD", ["orders:pending_expiry", String(nowEpoch - 5), "ORD-MULTI-LUA"]);
    const resMulti = await redis.send("EVAL", [
      rollbackLua,
      "6",
      "order:ORD-MULTI-LUA:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:150000",
      "orders:pending_expiry",
      "pending_nominal:150055",
      "stock:RKB-ARG-TAPAI",
      "EXPIRED",
      "0.50",
      "55",
      "ORD-MULTI-LUA",
      String(nowEpoch + 600),
      "1.25",
    ]);
    expect(resMulti).toEqual(["EXPIRED", "50.00", "10.25"]);
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("50.00");
    expect(await redis.get("stock:RKB-ARG-TAPAI")).toBe("10.25");
  });

  test("4. L3 Lua INVALID_ARGS validation rejects empty KEYS[1..3], empty ARGV[3], KEYS[4] without ARGV[4], and corrupt extra SKUs", async () => {
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");
    await redis.set("order:ORD-ARG-1:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", "2000", "77"]);

    const invalidCalls: Array<string[]> = [
      // Empty KEYS[1]
      [rollbackLua, "3", "", "stock:RKB-ARG-CIKAS", "active_codes:120000", "EXPIRED", "1.00", "77"],
      // Empty KEYS[2]
      [rollbackLua, "3", "order:ORD-ARG-1:status", "", "active_codes:120000", "EXPIRED", "1.00", "77"],
      // Empty KEYS[3]
      [rollbackLua, "3", "order:ORD-ARG-1:status", "stock:RKB-ARG-CIKAS", "", "EXPIRED", "1.00", "77"],
      // Empty ARGV[3]
      [rollbackLua, "3", "order:ORD-ARG-1:status", "stock:RKB-ARG-CIKAS", "active_codes:120000", "EXPIRED", "1.00", ""],
      // KEYS[4] non-empty without ARGV[4]
      [rollbackLua, "4", "order:ORD-ARG-1:status", "stock:RKB-ARG-CIKAS", "active_codes:120000", "orders:pending_expiry", "EXPIRED", "1.00", "77"],
      // KEYS[4] non-empty with empty ARGV[4]
      [rollbackLua, "4", "order:ORD-ARG-1:status", "stock:RKB-ARG-CIKAS", "active_codes:120000", "orders:pending_expiry", "EXPIRED", "1.00", "77", ""],
      // Invalid expected_expires_at in ARGV[5]
      [rollbackLua, "5", "order:ORD-ARG-1:status", "stock:RKB-ARG-CIKAS", "active_codes:120000", "orders:pending_expiry", "pending_nominal:120077", "EXPIRED", "1.00", "77", "ORD-ARG-1", "not-an-int"],
      // Missing second SKU stock key -> atomic abort without mutating status or first stock
      [rollbackLua, "6", "order:ORD-ARG-1:status", "stock:RKB-ARG-CIKAS", "active_codes:120000", "orders:pending_expiry", "", "stock:RKB-MISSING-SKU", "EXPIRED", "1.00", "77", "ORD-ARG-1", "", "1.00"],
    ];

    for (const args of invalidCalls) {
      let err: Error | null = null;
      try {
        await redis.send("EVAL", args);
      } catch (e) {
        err = e instanceof Error ? e : new Error(String(e));
      }
      expect(err).not.toBeNull();
      expect(err!.message).toContain("INVALID_ARGS");
    }

    expect(await redis.get("order:ORD-ARG-1:status")).toBe("PENDING_PAYMENT");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("10.00");
    expect(Number(await redis.send("ZSCORE", ["active_codes:120000", "77"]))).toBe(2000);
  });

  test("5. WF-06 structural contract: googleSheets v4, neverError removed, main[1] wiring, <= 25 nodes, active: false", () => {
    const wf06 = loadWorkflowJson();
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

    const sheetsNode = wf06.nodes.find((n) => n.name === "Update Pesanan_B2B");
    expect(sheetsNode).toBeDefined();
    expect(sheetsNode!.type).toBe("n8n-nodes-base.googleSheets");
    expect(sheetsNode!.typeVersion).toBe(4);
    expect(sheetsNode!.alwaysOutputData).toBe(true);
    expect(sheetsNode!.onError).toBe("continueErrorOutput");
    expect(sheetsNode!.retryOnFail).toBe(true);
    expect(sheetsNode!.maxTries).toBe(3);
    expect(sheetsNode!.waitBetweenTries).toBe(5000);
    expect(sheetsNode!.parameters.documentId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.PESANAN_B2B_DOC_ID }}",
    });
    const sheetCfg = sheetsNode!.parameters.sheetName as { value?: string };
    expect(sheetCfg?.value).toBe("Pesanan_B2B");
    expect(sheetsNode!.id).toBe("wf06-update-sheets");
    expect(sheetsNode!.parameters.columns).toEqual({
      mappingMode: "defineBelow",
      value: {
        order_id: "={{ $json.order_id }}",
        status: "={{ $json.target_status }}",
        status_pesanan: "={{ $json.target_status }}",
      },
      matchingColumns: ["order_id"],
    });

    const ackNode = wf06.nodes.find((n) => n.name === "Answer Callback Query");
    expect(ackNode).toBeDefined();
    expect(ackNode!.onError).toBe("continueErrorOutput");
    expect(ackNode!.retryOnFail).toBe(true);
    expect(ackNode!.maxTries).toBe(1);
    const ackOpts = ackNode!.parameters.options as {
      timeout?: number;
      response?: { response?: { neverError?: boolean } };
    };
    expect(Number(ackOpts?.timeout ?? 0)).toBeLessThanOrEqual(2500);
    expect(ackOpts?.response?.response?.neverError).toBeUndefined();

    for (const node of wf06.nodes) {
      if (node.onError === "continueErrorOutput") {
        expect(wf06.connections[node.name]?.main?.[1]?.length ?? 0).toBeGreaterThanOrEqual(1);
      }
    }
  });

  test("6. Real WF-06 60s cron happy path: googleSheets $json replacement, EVALSHA + NOSCRIPT recovery, OrderRollbackResult & tg-mock parity", async () => {
    const wf06 = loadWorkflowJson();
    const nowEpoch = Math.floor(Date.now() / 1000);
    const expiredAt = nowEpoch - 30;
    const futureAt = nowEpoch + 600;

    await redis.set("order:ORD-CRON-1:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), "77"]);
    await redis.set(
      "pending_nominal:120077",
      JSON.stringify({
        order_id: "ORD-CRON-1",
        subtotal_idr: 120000,
        unique_code: 77,
        expires_at: expiredAt + 1800,
      }),
    );
    await redis.set(
      "order:ORD-CRON-1:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 77,
        expires_at: expiredAt + 1800,
        chat_id: 99123456,
        customer_name: "Toko Kopi & <Biji>",
      }),
    );
    // Future order MUST NOT be scanned/rolled back
    await redis.set("order:ORD-FUTURE-1:status", "PENDING_PAYMENT");
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-CRON-1"]);
    await redis.send("ZADD", ["orders:pending_expiry", String(futureAt), "ORD-FUTURE-1"]);

    const sheetUpdates: RecordedSheetsUpdate[] = [];
    const redisCommands: string[][] = [];

    const run = await executeWorkflowGraph(wf06, "schedule", {}, "exec-cron-happy", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onRedisCommand: (args) => redisCommands.push(args),
      onSheetsUpdate: (cols, node) => {
        const docCfg = node.parameters.documentId;
        const sheetCfg = node.parameters.sheetName as { value?: string };
        sheetUpdates.push({
          documentId: typeof docCfg === "string" ? docCfg : String((docCfg as { value?: string })?.value ?? ""),
          sheetName: String(sheetCfg.value ?? ""),
          order_id: cols.order_id,
          status: cols.status,
          status_pesanan: cols.status_pesanan,
        });
        // Real googleSheets v4 replaces $json, dropping chat_id, tg_text, reorder_callback_data!
        return {
          spreadsheetId: "PESANAN_B2B_DOC_ID",
          updatedRange: "Pesanan_B2B!A2:B2",
          updatedRows: 1,
        };
      },
    });

    // Redis assertions
    expect(await redis.get("order:ORD-CRON-1:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("48.50");
    expect(await redis.send("ZSCORE", ["active_codes:120000", "77"])).toBeNull();
    expect(await redis.get("pending_nominal:120077")).toBeNull();
    expect(await redis.send("ZSCORE", ["orders:pending_expiry", "ORD-CRON-1"])).toBeNull();
    expect(await redis.get("order:ORD-FUTURE-1:status")).toBe("PENDING_PAYMENT");
    expect(Number(await redis.send("ZSCORE", ["orders:pending_expiry", "ORD-FUTURE-1"]))).toBe(
      futureAt,
    );

    // Verify EVALSHA + NOSCRIPT -> SCRIPT LOAD recovery occurred
    const evalShaCmds = redisCommands.filter((c) => c[0]?.toUpperCase() === "EVALSHA");
    const scriptLoadCmds = redisCommands.filter((c) => c[0]?.toUpperCase() === "SCRIPT" && c[1]?.toUpperCase() === "LOAD");
    expect(evalShaCmds.length).toBeGreaterThanOrEqual(2);
    expect(scriptLoadCmds.length).toBeGreaterThanOrEqual(1);

    // Sheets update assertions
    expect(sheetUpdates).toEqual([
      {
        documentId: "={{ $env.PESANAN_B2B_DOC_ID }}",
        sheetName: "Pesanan_B2B",
        order_id: "ORD-CRON-1",
        status: "EXPIRED",
        status_pesanan: "EXPIRED",
      },
    ]);

    // Telegram assertions (passed despite Update Pesanan_B2B dropping $json!)
    expect(tgMessages.length).toBe(1);
    expect(tgMessages[0]!.chat_id).toBe(99123456);
    expect(tgMessages[0]!.parse_mode).toBe("HTML");
    expect(tgMessages[0]!.text).toContain("Toko Kopi &amp; &lt;Biji&gt;");
    expect(tgMessages[0]!.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe(
      "reorder:ORD-CRON-1",
    );

    // Final OrderRollbackResult matches TECH-006 §3.4 strictly
    const completed = run.terminalOutputs.get("Record Rollback Complete") ?? [];
    expect(completed.length).toBe(1);
    assertValidOrderRollbackResult(completed[0]!.json);
    expect(completed[0]!.json).toEqual({
      orderId: "ORD-CRON-1",
      outcome: "EXPIRED",
      restoredItems: [{ sku: "RKB-ARG-CIKAS", restoredKg: "1.00", newBalanceKg: "48.50" }],
      releasedCode: 77,
      notificationSent: true,
    });

    // Optional live tg-mock (8081) parity check if listening
    if (await canConnectTcp("127.0.0.1", 8081, 200)) {
      const liveRes = await fetch(`${LIVE_TG_MOCK_BASE}/bot123456:TEST_TOKEN/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: tgMessages[0]!.chat_id,
          parse_mode: tgMessages[0]!.parse_mode,
          text: tgMessages[0]!.text,
          reply_markup: tgMessages[0]!.reply_markup,
        }),
      });
      expect(liveRes.status).toBe(200);
    }
  });

  test("7. Real WF-06 multi-SKU rollback acquires sorted lock:inventory:{sku} (PX 5000) and restores every SKU atomically", async () => {
    const wf06 = loadWorkflowJson();
    const expiredAt = Math.floor(Date.now() / 1000) - 20;

    await redis.set("order:ORD-MULTI-WF:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.set("stock:RKB-ARG-TAPAI", "5.50");
    await redis.set("stock:RKB-ROB-TAPAI", "20.00");
    await redis.send("ZADD", ["active_codes:250000", String(expiredAt + 1800), "88"]);
    await redis.set(
      "pending_nominal:250088",
      JSON.stringify({
        order_id: "ORD-MULTI-WF",
        subtotal_idr: 250000,
        unique_code: 88,
        expires_at: expiredAt + 1800,
      }),
    );
    await redis.set(
      "order:ORD-MULTI-WF:meta",
      JSON.stringify({
        // Deliberately unsorted + duplicate SKU to test aggregation & lexicographical sort
        items: [
          { sku: "RKB-ROB-TAPAI", qty_kg: "1.25" },
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.50" },
          { sku: "RKB-ARG-TAPAI", qty_kg: "1.50" },
          { sku: "RKB-ARG-CIKAS", qty_kg: "0.50" },
        ],
        subtotal_idr: 250000,
        unique_code: 88,
        expires_at: expiredAt + 1800,
        chat_id: 55667788,
        customer_name: "Roastery Multi",
      }),
    );
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-MULTI-WF"]);

    const lockAcquisitions: Array<{ key: string; px: string }> = [];
    const run = await executeWorkflowGraph(wf06, "schedule", {}, "exec-multi-sku", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onRedisCommand: (args) => {
        if (
          args[0]?.toUpperCase() === "SET" &&
          args[1]?.startsWith("lock:inventory:") &&
          args.includes("NX")
        ) {
          const pxIdx = args.indexOf("PX");
          lockAcquisitions.push({ key: args[1]!, px: pxIdx >= 0 ? args[pxIdx + 1]! : "" });
        }
      },
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });

    expect(lockAcquisitions).toEqual([
      { key: "lock:inventory:RKB-ARG-CIKAS", px: "5000" },
      { key: "lock:inventory:RKB-ARG-TAPAI", px: "5000" },
      { key: "lock:inventory:RKB-ROB-TAPAI", px: "5000" },
    ]);

    // Locks must be released in finally
    expect(await redis.get("lock:order:ORD-MULTI-WF")).toBeNull();
    expect(await redis.get("lock:inventory:RKB-ARG-CIKAS")).toBeNull();
    expect(await redis.get("lock:inventory:RKB-ARG-TAPAI")).toBeNull();
    expect(await redis.get("lock:inventory:RKB-ROB-TAPAI")).toBeNull();

    // All SKUs restored cleanly
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("11.00");
    expect(await redis.get("stock:RKB-ARG-TAPAI")).toBe("7.00");
    expect(await redis.get("stock:RKB-ROB-TAPAI")).toBe("21.25");
    expect(await redis.get("order:ORD-MULTI-WF:status")).toBe("EXPIRED");
    expect(await redis.send("ZSCORE", ["active_codes:250000", "88"])).toBeNull();
    expect(await redis.get("pending_nominal:250088")).toBeNull();

    const completed = run.terminalOutputs.get("Record Rollback Complete") ?? [];
    expect(completed.length).toBe(1);
    assertValidOrderRollbackResult(completed[0]!.json);
    expect(completed[0]!.json).toEqual({
      orderId: "ORD-MULTI-WF",
      outcome: "EXPIRED",
      restoredItems: [
        { sku: "RKB-ARG-CIKAS", restoredKg: "1.00", newBalanceKg: "11.00" },
        { sku: "RKB-ARG-TAPAI", restoredKg: "1.50", newBalanceKg: "7.00" },
        { sku: "RKB-ROB-TAPAI", restoredKg: "1.25", newBalanceKg: "21.25" },
      ],
      releasedCode: 88,
      notificationSent: true,
    });
  });

  test("8. Real WF-06 multi-item cron batch processes > 1 expired orders independently (mixed PAID, Sheets error, and success)", async () => {
    const wf06 = loadWorkflowJson();
    const expiredAt = Math.floor(Date.now() / 1000) - 15;

    // Order A: PENDING_PAYMENT, Sheets succeeds
    await redis.set("order:ORD-BATCH-A:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), "11"]);
    await redis.set(
      "order:ORD-BATCH-A:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 11,
        expires_at: expiredAt + 1800,
        chat_id: 10001,
        customer_name: "Batch Alpha",
      }),
    );

    // Order B: PENDING_PAYMENT, Sheets fails -> Record Sheets Sync Error -> still notifies Telegram!
    await redis.set("order:ORD-BATCH-B:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-TAPAI", "20.00");
    await redis.send("ZADD", ["active_codes:130000", String(expiredAt + 1800), "12"]);
    await redis.set(
      "order:ORD-BATCH-B:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-TAPAI", qty_kg: "2.00" }],
        subtotal_idr: 130000,
        unique_code: 12,
        expires_at: expiredAt + 1800,
        chat_id: 10002,
        customer_name: "Batch Beta",
      }),
    );

    // Order C: Already PAID -> must go to Skip Non-Pending Order without touching stock
    await redis.set("order:ORD-BATCH-C:status", "PAID");
    await redis.set("stock:RKB-ROB-TAPAI", "30.00");
    await redis.send("ZADD", ["active_codes:140000", String(expiredAt + 1800), "13"]);
    await redis.set(
      "order:ORD-BATCH-C:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ROB-TAPAI", qty_kg: "3.00" }],
        subtotal_idr: 140000,
        unique_code: 13,
        expires_at: expiredAt + 1800,
        chat_id: 10003,
        customer_name: "Batch Gamma",
      }),
    );

    await redis.send("ZADD", [
      "orders:pending_expiry",
      String(expiredAt - 2),
      "ORD-BATCH-A",
      String(expiredAt - 1),
      "ORD-BATCH-B",
      String(expiredAt),
      "ORD-BATCH-C",
    ]);

    const run = await executeWorkflowGraph(wf06, "schedule", {}, "exec-batch", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: (cols) => {
        if (cols.order_id === "ORD-BATCH-B") {
          throw new Error("Sheets 503 transient failure");
        }
        return { updatedRows: 1 };
      },
    });

    // Both A and B rolled back, C untouched
    expect(await redis.get("order:ORD-BATCH-A:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("11.00");
    expect(await redis.get("order:ORD-BATCH-B:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-TAPAI")).toBe("22.00");
    expect(await redis.get("order:ORD-BATCH-C:status")).toBe("PAID");
    expect(await redis.get("stock:RKB-ROB-TAPAI")).toBe("30.00");

    // Both A and B notified independently to their own chat_ids with their own reorder buttons
    expect(tgMessages.length).toBe(2);
    const msgA = tgMessages.find((m) => m.chat_id === 10001);
    const msgB = tgMessages.find((m) => m.chat_id === 10002);
    expect(msgA).toBeDefined();
    expect(msgB).toBeDefined();
    expect(msgA!.text).toContain("ORD-BATCH-A");
    expect(msgA!.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe("reorder:ORD-BATCH-A");
    expect(msgB!.text).toContain("ORD-BATCH-B");
    expect(msgB!.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data).toBe("reorder:ORD-BATCH-B");

    // Record Rollback Complete received both ORD-BATCH-A and ORD-BATCH-B
    const completed = run.terminalOutputs.get("Record Rollback Complete") ?? [];
    expect(completed.length).toBe(2);
    const completedIds = completed.map((c) => c.json.orderId).sort();
    expect(completedIds).toEqual(["ORD-BATCH-A", "ORD-BATCH-B"]);
    for (const c of completed) {
      assertValidOrderRollbackResult(c.json);
    }

    // Record Sheets Sync Error ran for ORD-BATCH-B and preserved rollback lineage
    const sheetsErrOut = run.nodeOutputs.get("Record Sheets Sync Error") ?? [];
    expect(sheetsErrOut.length).toBe(1);
    expect(sheetsErrOut[0]!.json.order_id).toBe("ORD-BATCH-B");
    expect(sheetsErrOut[0]!.json.sheets_synced).toBe(false);

    // Skip Non-Pending Order received ORD-BATCH-C
    const skipped = run.terminalOutputs.get("Skip Non-Pending Order") ?? [];
    expect(skipped.length).toBe(1);
    expect(skipped[0]!.json.orderId).toBe("ORD-BATCH-C");
    expect(skipped[0]!.json.outcome).toBe("ABORTED_ALREADY_PAID");
  });

  test("9. Real WF-06 Manual Cancel: happy ACK (200), stale ACK (400 'query is too old' via main[1]), and non-stale ACK (500 flagged)", async () => {
    const wf06 = loadWorkflowJson();
    const nowEpoch = Math.floor(Date.now() / 1000);

    // Subtest A: Happy 200 ACK
    await redis.set("order:ORD-CAN-OK:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(nowEpoch + 600), "79"]);
    await redis.set(
      "order:ORD-CAN-OK:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 79,
        expires_at: nowEpoch + 600,
        chat_id: 777001,
        customer_name: "Budi",
      }),
    );

    ackMode = "ok";
    const t0 = performance.now();
    const runOk = await executeWorkflowGraph(
      wf06,
      "manual_cancel",
      {
        order_id: "ORD-CAN-OK",
        callback_query_id: "cbq-ok-1",
        chat_id: 777001,
        customer_name: "Budi",
      },
      "exec-can-ok",
      {
        redisPort,
        isRedisDown: () => false,
        tgMockPort,
        onSheetsUpdate: () => ({ updatedRows: 1 }),
      },
    );
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(runOk.executedNodes).not.toContain("Handle Stale Callback Query");
    expect(await redis.get("order:ORD-CAN-OK:status")).toBe("CANCELLED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("48.50");
    expect(runOk.terminalOutputs.get("Record Rollback Complete")?.[0]?.json).toEqual({
      orderId: "ORD-CAN-OK",
      outcome: "CANCELLED",
      restoredItems: [{ sku: "RKB-ARG-CIKAS", restoredKg: "1.00", newBalanceKg: "48.50" }],
      releasedCode: 79,
      notificationSent: true,
    });

    // Subtest B: Stale 400 'query is too old' genuinely routes to main[1] -> Handle Stale Callback Query
    await redis.set("order:ORD-CAN-STALE:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(nowEpoch + 600), "80"]);
    await redis.set(
      "order:ORD-CAN-STALE:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 80,
        expires_at: nowEpoch + 600,
        chat_id: 777002,
        customer_name: "Siti",
      }),
    );

    ackMode = "stale_400";
    const runStale = await executeWorkflowGraph(
      wf06,
      "manual_cancel",
      {
        order_id: "ORD-CAN-STALE",
        callback_query_id: "cbq-stale-2",
        chat_id: 777002,
        customer_name: "Siti",
      },
      "exec-can-stale",
      {
        redisPort,
        isRedisDown: () => false,
        tgMockPort,
        onSheetsUpdate: () => ({ updatedRows: 1 }),
      },
    );
    expect(runStale.executedNodes).toContain("Handle Stale Callback Query");
    const staleOut = runStale.nodeOutputs.get("Handle Stale Callback Query")?.[0]?.json;
    expect(staleOut?.staleAck).toBe(true);
    expect(staleOut?.ackFailed).toBe(false);
    expect(staleOut?.ackError).toBeNull();
    expect(await redis.get("order:ORD-CAN-STALE:status")).toBe("CANCELLED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("48.50");

    // Subtest C: Non-stale HTTP 500 routes to main[1] and is flagged as ackFailed (not staleAck!)
    await redis.set("order:ORD-CAN-500:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "47.50");
    await redis.send("ZADD", ["active_codes:120000", String(nowEpoch + 600), "81"]);
    await redis.set(
      "order:ORD-CAN-500:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 81,
        expires_at: nowEpoch + 600,
        chat_id: 777003,
        customer_name: "Andi",
      }),
    );

    ackMode = "server_500";
    const run500 = await executeWorkflowGraph(
      wf06,
      "manual_cancel",
      {
        order_id: "ORD-CAN-500",
        callback_query_id: "cbq-500-3",
        chat_id: 777003,
        customer_name: "Andi",
      },
      "exec-can-500",
      {
        redisPort,
        isRedisDown: () => false,
        tgMockPort,
        onSheetsUpdate: () => ({ updatedRows: 1 }),
      },
    );
    expect(run500.executedNodes).toContain("Handle Stale Callback Query");
    const errAckOut = run500.nodeOutputs.get("Handle Stale Callback Query")?.[0]?.json;
    expect(errAckOut?.staleAck).toBe(false);
    expect(errAckOut?.ackFailed).toBe(true);
    expect(String(errAckOut?.ackError ?? "")).toContain("Internal Server Error");
  });

  test("10. Real WF-06 security & pre-mutation guards: forged chat_id rejected, chat_id <= 0 guarded before Telegram", async () => {
    const wf06 = loadWorkflowJson();
    const nowEpoch = Math.floor(Date.now() / 1000);

    // Forged manual cancel with wrong chat_id
    await redis.set("order:ORD-OWN-1:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(nowEpoch + 600), "42"]);
    await redis.set(
      "order:ORD-OWN-1:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "2.00" }],
        subtotal_idr: 120000,
        unique_code: 42,
        expires_at: nowEpoch + 600,
        chat_id: 888111,
        customer_name: "Owner",
      }),
    );

    const forgedRun = await executeWorkflowGraph(
      wf06,
      "manual_cancel",
      {
        order_id: "ORD-OWN-1",
        callback_query_id: "cbq-forge",
        chat_id: 999999,
        customer_name: "Attacker",
      },
      "exec-forged-cancel",
      {
        redisPort,
        isRedisDown: () => false,
        tgMockPort,
        onSheetsUpdate: () => ({ updatedRows: 1 }),
      },
    );
    expect(await redis.get("order:ORD-OWN-1:status")).toBe("PENDING_PAYMENT");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("10.00");
    expect(await redis.send("ZSCORE", ["active_codes:120000", "42"])).not.toBeNull();
    expect(tgMessages.length).toBe(0);
    expect(forgedRun.terminalOutputs.get("Skip Non-Pending Order")?.[0]?.json.outcome).toBe(
      "RKB_UNAUTHORIZED_CANCEL",
    );

    // Invalid job.chat_id <= 0 on manual cancel MUST reject BEFORE acquiring lock:order:{id}
    const zeroChatCmds: string[][] = [];
    const zeroChatRun = await executeWorkflowGraph(
      wf06,
      "manual_cancel",
      {
        order_id: "ORD-OWN-1",
        callback_query_id: "cbq-zero",
        chat_id: 0,
        customer_name: "Zero",
      },
      "exec-zero-cancel",
      {
        redisPort,
        isRedisDown: () => false,
        tgMockPort,
        onRedisCommand: (args) => zeroChatCmds.push(args),
        onSheetsUpdate: () => ({ updatedRows: 1 }),
      },
    );
    expect(zeroChatCmds.some((c) => c[0]?.toUpperCase() === "SET" && c[1] === "lock:order:ORD-OWN-1")).toBe(
      false,
    );
    expect(zeroChatRun.terminalOutputs.get("Skip Non-Pending Order")?.[0]?.json.outcome).toBe(
      "RKB_UNAUTHORIZED_CANCEL",
    );

    // Expired order with chat_id <= 0 in meta: rolls back stock, but skips Telegram sendMessage cleanly
    await redis.set("order:ORD-NOCHAT-EXP:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(nowEpoch - 10), "43"]);
    await redis.send("ZADD", ["orders:pending_expiry", String(nowEpoch - 10), "ORD-NOCHAT-EXP"]);
    await redis.set(
      "order:ORD-NOCHAT-EXP:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 43,
        expires_at: nowEpoch - 10,
        chat_id: 0,
        customer_name: "NoChat",
      }),
    );

    const noChatRun = await executeWorkflowGraph(wf06, "schedule", {}, "exec-nochat", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });
    expect(await redis.get("order:ORD-NOCHAT-EXP:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("11.00");
    expect(tgMessages.length).toBe(0);
    expect(noChatRun.executedNodes).not.toContain("Send Telegram Rollback Notice");
    const skippedNotice = noChatRun.terminalOutputs.get("Record Skipped Telegram Notice")?.[0]?.json;
    expect(skippedNotice).toBeDefined();
    assertValidOrderRollbackResult(skippedNotice!);
    expect(skippedNotice!.notificationSent).toBe(false);
  });

  test("11. Real WF-06 missing/corrupt meta guard: NEVER fabricates default stock when order:{id}:meta is missing or empty", async () => {
    const wf06 = loadWorkflowJson();
    const expiredAt = Math.floor(Date.now() / 1000) - 20;

    // Missing meta
    await redis.set("order:ORD-NOMETA:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "15.00");
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-NOMETA"]);

    // Empty items meta
    await redis.set("order:ORD-EMPTYITEMS:status", "PENDING_PAYMENT");
    await redis.set(
      "order:ORD-EMPTYITEMS:meta",
      JSON.stringify({
        items: [],
        subtotal_idr: 120000,
        unique_code: 44,
        chat_id: 12345,
      }),
    );
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-EMPTYITEMS"]);

    const run = await executeWorkflowGraph(wf06, "schedule", {}, "exec-missing-meta", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });

    // Zero phantom stock restoration!
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("15.00");
    expect(await redis.get("order:ORD-NOMETA:status")).toBe("PENDING_PAYMENT");
    expect(await redis.get("order:ORD-EMPTYITEMS:status")).toBe("PENDING_PAYMENT");
    expect(tgMessages.length).toBe(0);
    const skipped = run.terminalOutputs.get("Skip Non-Pending Order") ?? [];
    expect(skipped.length).toBe(2);
  });

  test("12. Real WF-06 pre-mutation oversized callback_data guard & non-swallowed Redis/Lua errors route to main[1] Record Rollback Error", async () => {
    const wf06 = loadWorkflowJson();
    const expiredAt = Math.floor(Date.now() / 1000) - 20;

    // Case A: Oversized orderId (> 64 UTF-8 bytes) MUST fail BEFORE acquiring lock:order:{id}
    const longOrderId = "ORD-" + "☕".repeat(20);
    await redis.set(`order:${longOrderId}:status`, "PENDING_PAYMENT");
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), longOrderId]);
    const preLockCmds: string[][] = [];

    const oversizedRun = await executeWorkflowGraph(wf06, "schedule", {}, "exec-oversized-id", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onRedisCommand: (args) => preLockCmds.push(args),
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });
    expect(
      preLockCmds.some(
        (c) => c[0]?.toUpperCase() === "SET" && c[1] === `lock:order:${longOrderId}`,
      ),
    ).toBe(false);
    const oversizedErrOut = oversizedRun.terminalOutputs.get("Record Rollback Error")?.[0]?.json;
    expect(oversizedErrOut?.status).toBe("rollback_error");
    expect(String(oversizedErrOut?.error ?? "")).toContain("RKB_CALLBACK_DATA_TOO_LONG");

    // Case B: Missing stock key causes Lua INVALID_ARGS (must NOT be swallowed into ABORTED_ALREADY_TERMINAL!)
    await redis.del("orders:pending_expiry");
    await redis.set("order:ORD-BADSTOCK:status", "PENDING_PAYMENT");
    await redis.set(
      "order:ORD-BADSTOCK:meta",
      JSON.stringify({
        items: [{ sku: "RKB-NOT-SEEDED", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 45,
        expires_at: expiredAt + 1800,
        chat_id: 99123456,
      }),
    );
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-BADSTOCK"]);

    const invalidArgsRun = await executeWorkflowGraph(wf06, "schedule", {}, "exec-invalid-args", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });
    expect(invalidArgsRun.executedNodes).toContain("Record Rollback Error");
    expect(invalidArgsRun.executedNodes).not.toContain("Skip Non-Pending Order");
    const invalidErrOut = invalidArgsRun.terminalOutputs.get("Record Rollback Error")?.[0]?.json;
    expect(invalidErrOut?.status).toBe("rollback_error");
    expect(String(invalidErrOut?.error ?? "")).toContain("INVALID_ARGS");
    expect(await redis.get("order:ORD-BADSTOCK:status")).toBe("PENDING_PAYMENT");

    // Case C: Redis down during Manual Cancel Execute Atomic Rollback -> retries & routes to Record Rollback Error
    const redisDownRun = await executeWorkflowGraph(
      wf06,
      "manual_cancel",
      {
        order_id: "ORD-REDIS-DOWN",
        callback_query_id: "cbq-down",
        chat_id: 99123456,
        customer_name: "Down",
      },
      "exec-redis-down",
      {
        redisPort,
        isRedisDown: () => true,
        tgMockPort,
        onSheetsUpdate: () => ({ updatedRows: 1 }),
      },
    );
    expect(redisDownRun.executedNodes).toContain("Record Rollback Error");
    expect(redisDownRun.executedNodes).not.toContain("Skip Non-Pending Order");
    const downErr = redisDownRun.nodeOutputs.get("Execute Atomic Rollback")?.[0]?.json?.error as {
      attemptCount?: number;
    };
    expect(downErr?.attemptCount).toBe(3);
  });

  test("13. Real WF-06 Telegram 4096-char UTF-16 surrogate-safe truncation, HTML escaping, and TG failure OrderRollbackResult", async () => {
    const wf06 = loadWorkflowJson();
    const expiredAt = Math.floor(Date.now() / 1000) - 20;

    // Long customer name with UTF-16 surrogate pairs (🫘 = U+1FAD8, 2 code units) and &, <, > near 4096 boundary
    const longName = "Kopi & <Biji> " + "🫘".repeat(2500);
    await redis.set("order:ORD-LONG-TG:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), "51"]);
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-LONG-TG"]);
    await redis.set(
      "order:ORD-LONG-TG:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 51,
        expires_at: expiredAt + 1800,
        chat_id: 99123456,
        customer_name: longName,
      }),
    );

    const longRun = await executeWorkflowGraph(wf06, "schedule", {}, "exec-long-tg", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });

    expect(tgMessages.length).toBe(1);
    expect(tgMessages[0]!.status).toBe(200);
    expect(tgMessages[0]!.text.length).toBeLessThanOrEqual(4096);
    expect(tgMessages[0]!.text).toContain("Kopi &amp; &lt;Biji&gt;");
    expect(tgMessages[0]!.text).toContain("...");
    expect(validateTelegramHtml(tgMessages[0]!.text).ok).toBe(true);
    expect(longRun.terminalOutputs.get("Record Rollback Complete")?.[0]?.json.notificationSent).toBe(
      true,
    );

    // Telegram 500 failure -> Record Telegram Notice Error emits valid OrderRollbackResult WITHOUT 'error' key, stock remains restored
    await redis.set("order:ORD-TG-FAIL:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), "52"]);
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-TG-FAIL"]);
    await redis.set(
      "order:ORD-TG-FAIL:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 52,
        expires_at: expiredAt + 1800,
        chat_id: 99123456,
        customer_name: "TgDown",
      }),
    );

    sendFailMode = "server_500";
    const tgFailRun = await executeWorkflowGraph(wf06, "schedule", {}, "exec-tg-fail", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });
    expect(await redis.get("order:ORD-TG-FAIL:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("11.00");
    const errNodeOut = tgFailRun.terminalOutputs.get("Record Telegram Notice Error")?.[0]?.json;
    expect(errNodeOut).toBeDefined();
    assertValidOrderRollbackResult(errNodeOut!);
    expect("error" in errNodeOut!).toBe(false);
    expect(errNodeOut!).toEqual({
      orderId: "ORD-TG-FAIL",
      outcome: "EXPIRED",
      restoredItems: [{ sku: "RKB-ARG-CIKAS", restoredKg: "1.00", newBalanceKg: "11.00" }],
      releasedCode: 52,
      notificationSent: false,
    });
  });

  test("14. Real WF-06 orders:pending_expiry ZSET starvation cleanup: prunes 55 PAID & terminal orders so 56th PENDING_PAYMENT order rolls back", async () => {
    const wf06 = loadWorkflowJson();
    const expiredAt = Math.floor(Date.now() / 1000) - 30;

    // Seed 55 PAID orders ahead of 1 PENDING_PAYMENT order in orders:pending_expiry
    for (let i = 1; i <= 55; i++) {
      const id = `ORD-STARVE-${String(i).padStart(2, "0")}`;
      await redis.set(`order:${id}:status`, "PAID");
      await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt - 200 + i), id]);
    }
    await redis.set("order:ORD-STARVE-56:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), "61"]);
    await redis.set(
      "pending_nominal:120061",
      JSON.stringify({
        order_id: "ORD-STARVE-56",
        subtotal_idr: 120000,
        unique_code: 61,
        expires_at: expiredAt + 1800,
      }),
    );
    await redis.set(
      "order:ORD-STARVE-56:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 61,
        expires_at: expiredAt + 1800,
        chat_id: 445566,
        customer_name: "Starvation Survivor",
      }),
    );
    await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt - 1), "ORD-STARVE-56"]);

    expect(Number(await redis.send("ZCARD", ["orders:pending_expiry"]))).toBe(56);

    // Tick 1: scans LIMIT 0 50 -> prunes first 50 PAID orders from orders:pending_expiry
    const tick1 = await executeWorkflowGraph(wf06, "schedule", {}, "exec-starve-1", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });
    expect(Number(await redis.send("ZCARD", ["orders:pending_expiry"]))).toBe(6);
    expect(await redis.get("order:ORD-STARVE-56:status")).toBe("PENDING_PAYMENT");
    expect((tick1.terminalOutputs.get("Skip Non-Pending Order") ?? []).length).toBe(50);

    // Tick 2: prunes remaining 5 PAID orders and rolls back ORD-STARVE-56
    const tick2 = await executeWorkflowGraph(wf06, "schedule", {}, "exec-starve-2", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });
    expect(Number(await redis.send("ZCARD", ["orders:pending_expiry"]))).toBe(0);
    expect(await redis.get("order:ORD-STARVE-56:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("11.00");
    expect(await redis.send("ZSCORE", ["active_codes:120000", "61"])).toBeNull();
    expect(await redis.get("pending_nominal:120061")).toBeNull();
    expect(tgMessages.length).toBe(1);
    expect(tgMessages[0]!.chat_id).toBe(445566);
    expect(tick2.terminalOutputs.get("Record Rollback Complete")?.[0]?.json.orderId).toBe(
      "ORD-STARVE-56",
    );

    // Also prune terminal EXPIRED, CANCELLED, and missing (null) status orders from orders:pending_expiry
    await redis.set("order:ORD-TERM-EXP:status", "EXPIRED");
    await redis.set("order:ORD-TERM-CAN:status", "CANCELLED");
    await redis.del("order:ORD-TERM-NULL:status");
    await redis.send("ZADD", [
      "orders:pending_expiry",
      String(expiredAt - 3),
      "ORD-TERM-EXP",
      String(expiredAt - 2),
      "ORD-TERM-CAN",
      String(expiredAt - 1),
      "ORD-TERM-NULL",
    ]);

    const tick3 = await executeWorkflowGraph(wf06, "schedule", {}, "exec-starve-3", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });
    expect(Number(await redis.send("ZCARD", ["orders:pending_expiry"]))).toBe(0);
    const termSkipped = tick3.terminalOutputs.get("Skip Non-Pending Order") ?? [];
    expect(termSkipped.length).toBe(3);
    for (const s of termSkipped) {
      expect(s.json.outcome).toBe("ABORTED_ALREADY_TERMINAL");
    }
  });

  test("15. Real WF-06 batch poison-pill isolation & malformed meta.expires_at NaN guard", async () => {
    const wf06 = loadWorkflowJson();
    const expiredAt = Math.floor(Date.now() / 1000) - 20;

    // Subtest A: [valid, oversized poison-pill, valid]
    await redis.set("order:ORD-MIX-1:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), "62"]);
    await redis.set(
      "order:ORD-MIX-1:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 62,
        expires_at: expiredAt + 1800,
        chat_id: 20001,
        customer_name: "Mix One",
      }),
    );

    const poisonOrderId = "ORD-" + "☕".repeat(20);
    await redis.set(`order:${poisonOrderId}:status`, "PENDING_PAYMENT");

    await redis.set("order:ORD-MIX-2:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-TAPAI", "20.00");
    await redis.send("ZADD", ["active_codes:130000", String(expiredAt + 1800), "63"]);
    await redis.set(
      "order:ORD-MIX-2:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-TAPAI", qty_kg: "2.00" }],
        subtotal_idr: 130000,
        unique_code: 63,
        expires_at: expiredAt + 1800,
        chat_id: 20002,
        customer_name: "Mix Two",
      }),
    );

    await redis.send("ZADD", [
      "orders:pending_expiry",
      String(expiredAt - 30),
      "ORD-MIX-1",
      String(expiredAt - 20),
      poisonOrderId,
      String(expiredAt - 10),
      "ORD-MIX-2",
    ]);

    const sheetsWritten: string[] = [];
    const mixedRunA = await executeWorkflowGraph(wf06, "schedule", {}, "exec-mixed-a", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: (cols) => {
        sheetsWritten.push(String(cols.order_id));
        return { updatedRows: 1 };
      },
    });

    expect(mixedRunA.executedNodes).not.toContain("Record Rollback Error");
    expect(await redis.get("order:ORD-MIX-1:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("11.00");
    expect(await redis.get("order:ORD-MIX-2:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-TAPAI")).toBe("22.00");
    expect(sheetsWritten.sort()).toEqual(["ORD-MIX-1", "ORD-MIX-2"]);
    expect(tgMessages.map((m) => m.chat_id).sort()).toEqual([20001, 20002]);
    const rbOutA = mixedRunA.nodeOutputs.get("Execute Atomic Rollback") ?? [];
    const poisonRbA = rbOutA.find((item) => item.json.order_id === poisonOrderId);
    expect(poisonRbA).toBeDefined();
    expect(poisonRbA!.json.committed).toBe(false);
    expect(poisonRbA!.json.outcome).toBe("ROLLBACK_ITEM_FAILED");
    expect(poisonRbA!.json.errorCode).toBe("RKB_CALLBACK_DATA_TOO_LONG");
    const skippedA = mixedRunA.terminalOutputs.get("Skip Non-Pending Order") ?? [];
    expect(skippedA.length).toBe(1);
    expect(skippedA[0]!.json).toEqual({
      orderId: poisonOrderId,
      outcome: "ROLLBACK_ITEM_FAILED",
      restoredItems: [],
      releasedCode: null,
      notificationSent: false,
    });

    // Subtest B: [valid, missing-stock INVALID_ARGS poison-pill, valid] + lock cleanup
    await redis.send("FLUSHDB", []);
    await redis.send("SCRIPT", ["FLUSH"]);
    tgMessages = [];

    await redis.set("order:ORD-MIX-3:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), "64"]);
    await redis.set(
      "order:ORD-MIX-3:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 64,
        expires_at: expiredAt + 1800,
        chat_id: 20003,
        customer_name: "Mix Three",
      }),
    );

    await redis.set("order:ORD-MIX-NOSTOCK:status", "PENDING_PAYMENT");
    await redis.set(
      "order:ORD-MIX-NOSTOCK:meta",
      JSON.stringify({
        items: [{ sku: "RKB-MISSING-IN-BATCH", qty_kg: "1.00" }],
        subtotal_idr: 120000,
        unique_code: 65,
        expires_at: expiredAt + 1800,
        chat_id: 20004,
      }),
    );

    await redis.set("order:ORD-MIX-4:status", "PENDING_PAYMENT");
    await redis.set("stock:RKB-ARG-TAPAI", "20.00");
    await redis.send("ZADD", ["active_codes:130000", String(expiredAt + 1800), "66"]);
    await redis.set(
      "order:ORD-MIX-4:meta",
      JSON.stringify({
        items: [{ sku: "RKB-ARG-TAPAI", qty_kg: "1.00" }],
        subtotal_idr: 130000,
        unique_code: 66,
        expires_at: expiredAt + 1800,
        chat_id: 20005,
        customer_name: "Mix Four",
      }),
    );

    await redis.send("ZADD", [
      "orders:pending_expiry",
      String(expiredAt - 30),
      "ORD-MIX-3",
      String(expiredAt - 20),
      "ORD-MIX-NOSTOCK",
      String(expiredAt - 10),
      "ORD-MIX-4",
    ]);

    const mixedRunB = await executeWorkflowGraph(wf06, "schedule", {}, "exec-mixed-b", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });

    expect(await redis.get("order:ORD-MIX-3:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("11.00");
    expect(await redis.get("order:ORD-MIX-4:status")).toBe("EXPIRED");
    expect(await redis.get("stock:RKB-ARG-TAPAI")).toBe("21.00");
    expect(await redis.get("order:ORD-MIX-NOSTOCK:status")).toBe("PENDING_PAYMENT");
    expect(await redis.get("lock:order:ORD-MIX-NOSTOCK")).toBeNull();
    expect(await redis.get("lock:inventory:RKB-MISSING-IN-BATCH")).toBeNull();
    expect(tgMessages.map((m) => m.chat_id).sort()).toEqual([20003, 20005]);
    const rbOutB = mixedRunB.nodeOutputs.get("Execute Atomic Rollback") ?? [];
    const poisonRbB = rbOutB.find((item) => item.json.order_id === "ORD-MIX-NOSTOCK");
    expect(poisonRbB?.json.outcome).toBe("ROLLBACK_ITEM_FAILED");
    expect(poisonRbB?.json.errorCode).toBe("INVALID_ARGS");

    // Subtest C: Malformed meta.expires_at ("not-a-timestamp", float, negative) -> ABORTED_INVALID_META, never "NaN"
    await redis.send("FLUSHDB", []);
    await redis.send("SCRIPT", ["FLUSH"]);
    tgMessages = [];

    await redis.set("stock:RKB-ARG-CIKAS", "10.00");
    const badExps: Array<{ id: string; exp: unknown; code: string }> = [
      { id: "ORD-BADEXP-STR", exp: "not-a-timestamp", code: "71" },
      { id: "ORD-BADEXP-FLT", exp: 12.34, code: "72" },
      { id: "ORD-BADEXP-NEG", exp: -5, code: "73" },
    ];
    for (const item of badExps) {
      await redis.set(`order:${item.id}:status`, "PENDING_PAYMENT");
      await redis.send("ZADD", ["active_codes:120000", String(expiredAt + 1800), item.code]);
      await redis.set(
        `order:${item.id}:meta`,
        JSON.stringify({
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "1.00" }],
          subtotal_idr: 120000,
          unique_code: Number(item.code),
          expires_at: item.exp,
          chat_id: 99123456,
        }),
      );
      await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), item.id]);
    }

    const badExpRedisCmds: string[][] = [];
    const badExpRun = await executeWorkflowGraph(wf06, "schedule", {}, "exec-bad-exp", {
      redisPort,
      isRedisDown: () => false,
      tgMockPort,
      onRedisCommand: (args) => badExpRedisCmds.push(args),
      onSheetsUpdate: () => ({ updatedRows: 1 }),
    });

    expect(badExpRun.executedNodes).not.toContain("Record Rollback Error");
    expect(badExpRedisCmds.some((cmd) => cmd.includes("NaN"))).toBe(false);
    expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("10.00");
    expect(tgMessages.length).toBe(0);
    const badExpSkipped = badExpRun.terminalOutputs.get("Skip Non-Pending Order") ?? [];
    expect(badExpSkipped.length).toBe(3);
    for (const item of badExps) {
      expect(await redis.get(`order:${item.id}:status`)).toBe("PENDING_PAYMENT");
      expect(await redis.send("ZSCORE", ["active_codes:120000", item.code])).not.toBeNull();
    }
    for (const s of badExpSkipped) {
      expect(s.json.outcome).toBe("ABORTED_INVALID_META");
    }
  });

  test("16. L3 Lua 5-key mode without ARGV[5] preserves active_codes & pending_nominal on owner_mismatch", async () => {
    const rollbackLua = readFileSync(ROLLBACK_LUA_PATH, "utf8");
    const allocLua = readFileSync(ALLOC_LUA_PATH, "utf8");
    const nowEpoch = Math.floor(Date.now() / 1000);

    const allocNew = (await redis.send("EVAL", [
      allocLua,
      "2",
      "active_codes:150000",
      "pending_nominal:",
      "ORD-NEW-OWNER",
      "150000",
      String(nowEpoch),
      "3600",
    ])) as [number, number, number];
    const [code, total, expNew] = allocNew;

    await redis.set("stock:RKB-ARG-CIKAS", "20.00");

    // Case A: 5 keys, 4 ARGV (ARGV[5] omitted)
    await redis.set("order:ORD-OLD-STALE-1:status", "PENDING_PAYMENT");
    await redis.send("ZADD", ["orders:pending_expiry", String(nowEpoch - 60), "ORD-OLD-STALE-1"]);
    const resOmitted = await redis.send("EVAL", [
      rollbackLua,
      "5",
      "order:ORD-OLD-STALE-1:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:150000",
      "orders:pending_expiry",
      `pending_nominal:${total}`,
      "EXPIRED",
      "1.50",
      String(code),
      "ORD-OLD-STALE-1",
    ]);
    expect(resOmitted).toEqual(["EXPIRED", "21.50"]);
    expect(Number(await redis.send("ZSCORE", ["active_codes:150000", String(code)]))).toBe(expNew);
    const pendingAfterA = JSON.parse((await redis.get(`pending_nominal:${total}`))!) as {
      order_id: string;
    };
    expect(pendingAfterA.order_id).toBe("ORD-NEW-OWNER");

    // Case B: 5 keys, ARGV[5] = "" (empty string)
    await redis.set("order:ORD-OLD-STALE-2:status", "PENDING_PAYMENT");
    const resEmpty = await redis.send("EVAL", [
      rollbackLua,
      "5",
      "order:ORD-OLD-STALE-2:status",
      "stock:RKB-ARG-CIKAS",
      "active_codes:150000",
      "orders:pending_expiry",
      `pending_nominal:${total}`,
      "EXPIRED",
      "0.50",
      String(code),
      "ORD-OLD-STALE-2",
      "",
    ]);
    expect(resEmpty).toEqual(["EXPIRED", "22.00"]);
    expect(Number(await redis.send("ZSCORE", ["active_codes:150000", String(code)]))).toBe(expNew);
    const pendingAfterB = JSON.parse((await redis.get(`pending_nominal:${total}`))!) as {
      order_id: string;
    };
    expect(pendingAfterB.order_id).toBe("ORD-NEW-OWNER");
  });
});

describe("WF-06 pre-prod parameterization & Sheets wiring", () => {
  test("17. wf06-expiry-rollback.json preserves active: false, 25 nodes (<= 25), and parameterizes Redis, Sheets SA, and Telegram URLs via $env", () => {
    const wf = loadWorkflowJson();
    expect(wf.active).toBe(false);
    expect(wf.nodes.length).toBe(25);
    expect(wf.nodes.length).toBeLessThanOrEqual(25);

    const scanNode = wf.nodes.find((n) => n.id === "wf06-scan-zset");
    const rollbackNode = wf.nodes.find((n) => n.id === "wf06-atomic-rollback");
    expect(scanNode).toBeDefined();
    expect(rollbackNode).toBeDefined();
    expect(String(scanNode!.parameters.jsCode)).toContain("$env.REDIS_HOST || 'rkb-redis'");
    expect(String(scanNode!.parameters.jsCode)).toContain("Number($env.REDIS_PORT || 6379)");
    expect(String(rollbackNode!.parameters.jsCode)).toContain("$env.REDIS_HOST || 'rkb-redis'");
    expect(String(rollbackNode!.parameters.jsCode)).toContain("Number($env.REDIS_PORT || 6379)");

    const sheetsNode = wf.nodes.find((n) => n.id === "wf06-update-sheets");
    expect(sheetsNode).toBeDefined();
    expect(sheetsNode!.parameters.authentication).toBe("serviceAccount");
    expect(sheetsNode!.parameters.documentId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.PESANAN_B2B_DOC_ID }}",
    });
    expect(sheetsNode!.credentials).toEqual({
      googleApi: {
        id: "rkb-google-sheets-sa",
        name: "RKB Google Sheets SA",
      },
    });

    const answerCbNode = wf.nodes.find((n) => n.id === "wf06-answer-cb");
    const sendTgNode = wf.nodes.find((n) => n.id === "wf06-send-tg");
    expect(answerCbNode).toBeDefined();
    expect(sendTgNode).toBeDefined();
    expect(answerCbNode!.parameters.url).toBe(
      "={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/answerCallbackQuery' }}",
    );
    expect(sendTgNode!.parameters.url).toBe(
      "={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/sendMessage' }}",
    );

    const serialized = JSON.stringify(wf);
    expect(serialized).not.toContain("RKB_TELEGRAM_BOT_TOKEN");
    expect(serialized).not.toContain('"value": "PESANAN_B2B_DOC_ID"');
  });

  test("18. On wf06-update-sheets main[1] (503 error), execution routes to wf06-sheets-error -> wf06-valid-chat-id without re-entering wf06-atomic-rollback", async () => {
    const wf = loadWorkflowJson();
    const sheetsConns = wf.connections["Update Pesanan_B2B"]?.main ?? [];
    expect(sheetsConns[0]?.[0]?.node).toBe("Has Valid Chat ID?");
    expect(sheetsConns[1]?.[0]?.node).toBe("Record Sheets Sync Error");

    const sheetsErrConns = wf.connections["Record Sheets Sync Error"]?.main ?? [];
    expect(sheetsErrConns[0]?.[0]?.node).toBe("Has Valid Chat ID?");

    const redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-expiry-preprod-redis-"));
    const redisPort = await getFreePort();
    const redisUrl = `redis://127.0.0.1:${redisPort}`;
    const redisBin = Bun.which("redis-server");
    const cmd = redisBin ? [redisBin] : ["mise", "x", "--", "redis-server"];
    const redisProc = spawn(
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

    const tgMessages: RecordedTgMessage[] = [];
    const tgServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (url.pathname.endsWith("/sendMessage")) {
          tgMessages.push({
            chat_id: body.chat_id as string | number,
            parse_mode: typeof body.parse_mode === "string" ? body.parse_mode : undefined,
            text: String(body.text ?? ""),
            reply_markup: body.reply_markup as RecordedTgMessage["reply_markup"],
            status: 200,
          });
          return Response.json({ ok: true, result: { message_id: 7001 } });
        }
        return Response.json({ ok: true });
      },
    });

    const redis = await waitForRedis(redisUrl, 4000);
    try {
      const nowEpoch = Math.floor(Date.now() / 1000);
      const expiredAt = nowEpoch - 120;
      await redis.set("order:ORD-2002:status", "PENDING_PAYMENT");
      await redis.set("stock:RKB-ARG-CIKAS", "10.00");
      await redis.send("ZADD", ["active_codes:120000", String(expiredAt), "42"]);
      await redis.set(
        "order:ORD-2002:meta",
        JSON.stringify({
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "2.50" }],
          subtotal_idr: 120000,
          unique_code: 42,
          expires_at: expiredAt,
          chat_id: 99887766,
          customer_name: "Budi Santoso",
        }),
      );
      await redis.send("ZADD", ["orders:pending_expiry", String(expiredAt), "ORD-2002"]);

      let sheetsAttempts = 0;
      const run = await executeWorkflowGraph(wf, "schedule", {}, "exec-sheets-503", {
        redisPort,
        isRedisDown: () => false,
        tgMockPort: tgServer.port!,
        onSheetsUpdate: () => {
          sheetsAttempts++;
          throw new HttpRequestAttemptError("Service Unavailable", 503, sheetsAttempts);
        },
      });

      expect(sheetsAttempts).toBe(3);
      const rollbackCount = run.executedNodes.filter((n) => n === "Execute Atomic Rollback").length;
      expect(rollbackCount).toBe(1);
      expect(run.executedNodes).toContain("Record Sheets Sync Error");
      expect(run.executedNodes).toContain("Has Valid Chat ID?");
      expect(run.executedNodes).toContain("Send Telegram Rollback Notice");

      expect(await redis.get("order:ORD-2002:status")).toBe("EXPIRED");
      expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("12.50");
      expect(tgMessages.length).toBe(1);
      expect(tgMessages[0]?.chat_id).toBe(99887766);
      const complete = run.terminalOutputs.get("Record Rollback Complete") ?? [];
      expect(complete.length).toBe(1);
      expect(complete[0]?.json.notificationSent).toBe(true);
    } finally {
      try {
        redis.close();
      } catch {
        // ignore
      }
      redisProc.kill();
      rmSync(redisTmpDir, { recursive: true, force: true });
      tgServer.stop(true);
    }
  });

  test("19. wf06-tg-error and wf06-stale-cb-handler redact bot<TOKEN> before console.warn", async () => {
    const wf = loadWorkflowJson();
    const tgErrNode = wf.nodes.find((n) => n.id === "wf06-tg-error")!;
    const staleCbNode = wf.nodes.find((n) => n.id === "wf06-stale-cb-handler")!;

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (
        ...args: string[]
      ) => (...args: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

      const runTgErr = new AsyncFn("$input", "$", String(tgErrNode.parameters.jsCode));
      await runTgErr(
        {
          all: () => [
            {
              json: {
                order_id: "ORD-REDACT-1",
                error: { message: "POST https://api.telegram.org/bot123456:ABC_def-99/sendMessage 500" },
              },
            },
          ],
        },
        (name: string) => ({
          isExecuted: name === "Execute Atomic Rollback",
          all: () => [{ json: { order_id: "ORD-REDACT-1", outcome: "released", restoredItems: [], releasedCode: null } }],
          itemMatching: () => ({ json: { order_id: "ORD-REDACT-1", outcome: "released", restoredItems: [], releasedCode: null } }),
        }),
      );

      const runStaleCb = new AsyncFn("$input", "$", String(staleCbNode.parameters.jsCode));
      const staleOut = await runStaleCb(
        {
          all: () => [
            {
              json: {
                order_id: "ORD-REDACT-2",
                statusCode: 500,
                error: { message: "POST https://api.telegram.org/bot987654:XYZ_token-12/answerCallbackQuery 500" },
              },
            },
          ],
        },
        (name: string) => ({
          isExecuted: name === "Manual Cancel Trigger",
          all: () => [{ json: { order_id: "ORD-REDACT-2" } }],
          itemMatching: () => ({ json: { order_id: "ORD-REDACT-2" } }),
        }),
      );

      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("bot[REDACTED]");
      expect(warnings[0]).not.toContain("123456:ABC_def-99");
      expect(warnings[1]).toContain("bot[REDACTED]");
      expect(warnings[1]).not.toContain("987654:XYZ_token-12");
      expect(String(staleOut[0]?.json.ackError)).toContain("bot[REDACTED]");
      expect(String(staleOut[0]?.json.ackError)).not.toContain("987654:XYZ_token-12");
    } finally {
      console.warn = origWarn;
    }
  });

  test("20. RKB-214: POST /webhook/cancel-order verifies X-Internal-Secret (401/200) and rolls back negative group chat_id (-1001234567890)", async () => {
    const wf = loadWorkflowJson();
    const redisPort = await getFreePort();
    const redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-wf06-cancel-wh-"));
    const redisUrl = `redis://127.0.0.1:${redisPort}`;
    const redisBin = Bun.which("redis-server");
    const cmd = redisBin ? [redisBin] : ["mise", "x", "--", "redis-server"];
    const redisProc = spawn(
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

    const tgMessages: RecordedTgMessage[] = [];
    const tgServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        if (url.pathname.endsWith("/sendMessage")) {
          tgMessages.push({
            chat_id: body.chat_id as string | number,
            parse_mode: typeof body.parse_mode === "string" ? body.parse_mode : undefined,
            text: String(body.text ?? ""),
            reply_markup: body.reply_markup as RecordedTgMessage["reply_markup"],
            status: 200,
          });
          return Response.json({ ok: true, result: { message_id: 7002 } });
        }
        return Response.json({ ok: true });
      },
    });

    const origInternalSecret = process.env.INTERNAL_WEBHOOK_SECRET;
    process.env.INTERNAL_WEBHOOK_SECRET = "test-internal-secret-rkb-214";

    const redis = await waitForRedis(redisUrl, 4000);
    try {
      const futureEpoch = Math.floor(Date.now() / 1000) + 1800;
      await redis.set("order:ORD-100:status", "PENDING_PAYMENT");
      await redis.set("stock:RKB-ARG-CIKAS", "10.00");
      await redis.send("ZADD", ["active_codes:50000", String(futureEpoch), "42"]);
      await redis.set(
        "pending_nominal:50042",
        JSON.stringify({ order_id: "ORD-100" }),
      );
      await redis.set(
        "order:ORD-100:meta",
        JSON.stringify({
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "2.00" }],
          subtotal_idr: 50000,
          unique_code: 42,
          expires_at: futureEpoch,
          chat_id: -1001234567890,
          customer_name: "Kopi Group",
        }),
      );
      await redis.send("ZADD", ["orders:pending_expiry", String(futureEpoch), "ORD-100"]);

      const sheetsUpdates: Array<Record<string, unknown>> = [];
      const env: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => false,
        tgMockPort: tgServer.port!,
        onSheetsUpdate: (cols) => {
          sheetsUpdates.push(cols);
          return { updated: true };
        },
      };

      const unauthorizedRun = await executeWorkflowGraph(
        wf,
        "webhook_cancel",
        {
          headers: { "x-internal-secret": "wrong-secret" },
          body: {
            order_id: "ORD-100",
            chat_id: -1001234567890,
            target_status: "CANCELLED",
            reason: "user_cancelled",
          },
        },
        "exec-cancel-401",
        env,
      );
      expect(unauthorizedRun.webhookResponse).toEqual({
        statusCode: 401,
        body: { code: "RKB_INTERNAL_UNAUTHORIZED", status: 401 },
      });
      expect(await redis.get("order:ORD-100:status")).toBe("PENDING_PAYMENT");
      expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("10.00");
      expect(tgMessages).toHaveLength(0);

      const zeroChatRun = await executeWorkflowGraph(
        wf,
        "webhook_cancel",
        {
          headers: { "X-Internal-Secret": "test-internal-secret-rkb-214" },
          body: {
            order_id: "ORD-100",
            chat_id: 0,
            target_status: "CANCELLED",
            reason: "user_cancelled",
          },
        },
        "exec-cancel-zero",
        env,
      );
      expect(zeroChatRun.webhookResponse?.statusCode).toBe(200);
      const zeroRollbackOut = zeroChatRun.nodeOutputs.get("Execute Atomic Rollback") ?? [];
      expect(zeroRollbackOut[0]?.json.committed).toBe(false);
      expect(zeroRollbackOut[0]?.json.outcome).toBe("RKB_UNAUTHORIZED_CANCEL");
      expect(await redis.get("order:ORD-100:status")).toBe("PENDING_PAYMENT");
      expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("10.00");
      expect(tgMessages).toHaveLength(0);

      const authorizedRun = await executeWorkflowGraph(
        wf,
        "webhook_cancel",
        {
          headers: { "X-Internal-Secret": "test-internal-secret-rkb-214" },
          body: {
            order_id: "ORD-100",
            chat_id: -1001234567890,
            target_status: "CANCELLED",
            reason: "user_cancelled",
          },
        },
        "exec-cancel-200",
        env,
      );
      expect(authorizedRun.webhookResponse?.statusCode).toBe(200);
      expect(await redis.get("order:ORD-100:status")).toBe("CANCELLED");
      expect(await redis.get("stock:RKB-ARG-CIKAS")).toBe("12.00");
      expect(sheetsUpdates).toEqual([
        {
          order_id: "ORD-100",
          status: "CANCELLED",
          status_pesanan: "CANCELLED",
        },
      ]);
      expect(tgMessages).toHaveLength(1);
      expect(tgMessages[0]?.chat_id).toBe(-1001234567890);
    } finally {
      if (origInternalSecret === undefined) {
        delete process.env.INTERNAL_WEBHOOK_SECRET;
      } else {
        process.env.INTERNAL_WEBHOOK_SECRET = origInternalSecret;
      }
      try {
        redis.close();
      } catch {
        // ignore
      }
      redisProc.kill();
      rmSync(redisTmpDir, { recursive: true, force: true });
      tgServer.stop(true);
    }
  });
});
