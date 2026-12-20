import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { handleInvoiceRequest } from "../../workers/src/pdf/index";
import wf04Raw from "../wf04-settlement.json";
import wf05Raw from "../wf05-delivery.json";

const nodeRequire = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF05_PATH = path.join(REPO_ROOT, "workflows", "wf05-delivery.json");
const INVOICE_SECRET = "RKB_INVOICE_API_SECRET";
const SMTP_SECRET = "RKB_SMTP_API_KEY";
const LIVE_TG_MOCK_URL = "http://127.0.0.1:8081/bot123456:TEST_TOKEN/sendDocument";

const ALLOWED_TG_HTML_TAGS = new Set(["b", "i", "u", "s", "code", "pre", "blockquote", "a"]);

const INVOICE_DELIVERED_KEYS = new Set([
  "eventType",
  "traceId",
  "orderId",
  "invoiceNumber",
  "orderStatus",
  "telegramMessageId",
  "emailStatus",
  "deliveredAtIso",
  "audit",
]);

const DELIVERY_AUDIT_KEYS = new Set([
  "traceId",
  "orderId",
  "channel",
  "attemptCount",
  "httpStatus",
  "errorCode",
  "retryable",
  "emailStatus",
  "orderStatus",
]);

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

interface BinaryPayload {
  data: string;
  mimeType: string;
  fileName?: string;
}

interface WorkflowItem {
  json: Record<string, unknown>;
  binary?: Record<string, BinaryPayload>;
}

interface RecordedPdfCall {
  method: string;
  pathname: string;
  authorization: string | null;
  body: Record<string, unknown>;
  status: number;
  pdfBytes: Uint8Array | null;
}

interface RecordedTelegramSend {
  endpoint: string;
  contentType: string;
  chatId: string;
  parseMode: string;
  caption: string;
  filename: string | null;
  mimeType: string | null;
  documentBytes: Uint8Array | null;
  status: number;
}

interface RecordedResendCall {
  authorization: string | null;
  body: {
    from?: string;
    to?: string[];
    subject?: string;
    html?: string;
    attachments?: Array<{ filename: string; content: string }>;
  };
  status: number;
}

interface OrderTriggerInput {
  order_id: string;
  invoice_number: string;
  chat_id: number;
  customer_name: string;
  telegram_handle_or_id: string;
  customer_email: string | null;
  payment_timestamp: string;
  settlement_ref_id: string;
  items: Array<{
    sku: string;
    description: string;
    qty: number;
    unitPriceIdr: number;
    subtotalIdr: number;
    grind_size?: string | null;
  }>;
  subtotal_idr: number;
  unique_code: number;
  grand_total_idr: number;
  trace_id: string;
  order_status: string;
  shipping_address?: string;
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
  return {
    done: true,
    error: new Error(`Unsupported RESP prefix: ${prefix}`),
    nextOffset: afterLine,
  };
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
// n8n-mcp WorkflowValidator Runner
// ---------------------------------------------------------------------------

async function validateWithN8nMcp(
  wfPath: string,
): Promise<{
  runtime: { valid: boolean; errors: unknown[] };
  strict: { valid: boolean; errors: unknown[] };
}> {
  const script = `
const fs = require('fs');
const path = require('path');
const { createDatabaseAdapter } = require('./.agents/node_modules/n8n-mcp/dist/database/database-adapter');
const { NodeRepository } = require('./.agents/node_modules/n8n-mcp/dist/database/node-repository');
const { WorkflowValidator } = require('./.agents/node_modules/n8n-mcp/dist/services/workflow-validator');
const { EnhancedConfigValidator } = require('./.agents/node_modules/n8n-mcp/dist/services/enhanced-config-validator');
(async () => {
  const db = await createDatabaseAdapter(path.resolve('.agents/node_modules/n8n-mcp/data/nodes.db'));
  const repo = new NodeRepository(db);
  const validator = new WorkflowValidator(repo, EnhancedConfigValidator);
  const wf = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  const runtime = await validator.validateWorkflow(wf, { profile: 'runtime' });
  const strict = await validator.validateWorkflow(wf, { profile: 'strict' });
  db.close();
  console.log(JSON.stringify({ runtime, strict }));
})();
`;
  const proc = spawn(["node", "-e", script, wfPath], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`n8n-mcp validator exited ${exitCode}: ${stderr}`);
  }
  const lines = stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as {
    runtime: { valid: boolean; errors: unknown[] };
    strict: { valid: boolean; errors: unknown[] };
  };
}

// ---------------------------------------------------------------------------
// Telegram HTML Validator & Schema Assertions
// ---------------------------------------------------------------------------

function validateTelegramHtml(input: string): { ok: boolean; error?: string } {
  if (input.length > 1024) {
    return { ok: false, error: `Bad Request: caption exceeds 1024 chars (${input.length})` };
  }
  const badEntity = /&(?!(?:amp|lt|gt|quot);)/.exec(input);
  if (badEntity) {
    return {
      ok: false,
      error: `Bad Request: can't parse entities: unescaped or truncated '&' near index ${badEntity.index}`,
    };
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
      return {
        ok: false,
        error: `Bad Request: can't parse entities: unclosed '<' at ${cursor}`,
      };
    }
    const rawTag = input.slice(cursor + 1, closeIdx);
    if (rawTag.startsWith("/")) {
      const tagName = rawTag.slice(1).trim().toLowerCase();
      if (!ALLOWED_TG_HTML_TAGS.has(tagName)) {
        return {
          ok: false,
          error: `Bad Request: can't parse entities: unsupported end tag </${tagName}>`,
        };
      }
      const popped = tagStack.pop();
      if (popped !== tagName) {
        return {
          ok: false,
          error: `Bad Request: can't parse entities: mismatched </${tagName}> (expected </${popped ?? "none"}>)`,
        };
      }
    } else {
      const match = /^([a-zA-Z]+)(?:\s+href="[^"]+")?$/.exec(rawTag.trim());
      const tagName = match?.[1]?.toLowerCase() ?? "";
      if (!ALLOWED_TG_HTML_TAGS.has(tagName) || (tagName !== "a" && rawTag.trim() !== tagName)) {
        return {
          ok: false,
          error: `Bad Request: can't parse entities: unsupported start tag <${rawTag}>`,
        };
      }
      tagStack.push(tagName);
    }
    cursor = closeIdx + 1;
  }

  if (tagStack.length > 0) {
    return {
      ok: false,
      error: `Bad Request: can't parse entities: unclosed start tag(s) ${tagStack.join(",")}`,
    };
  }
  return { ok: true };
}

function assertValidDeliveryAuditRecord(record: Record<string, unknown>): void {
  for (const key of Object.keys(record)) {
    expect(DELIVERY_AUDIT_KEYS.has(key)).toBe(true);
  }
  expect(typeof record.traceId).toBe("string");
  expect(String(record.traceId).length).toBeGreaterThanOrEqual(1);
  expect(typeof record.orderId).toBe("string");
  expect(String(record.orderId).length).toBeGreaterThanOrEqual(1);
  expect(["telegram", "smtp"]).toContain(record.channel);
  expect(Number.isInteger(record.attemptCount)).toBe(true);
  expect(Number(record.attemptCount)).toBeGreaterThanOrEqual(1);
  expect(Number(record.attemptCount)).toBeLessThanOrEqual(5);
  expect(typeof record.retryable).toBe("boolean");
  expect(["sent", "skipped_no_email", "failed"]).toContain(record.emailStatus);
  expect(record.orderStatus).toBe("PAID");
  if (record.httpStatus !== undefined) {
    expect(Number.isInteger(record.httpStatus)).toBe(true);
    expect(Number(record.httpStatus)).toBeGreaterThanOrEqual(100);
    expect(Number(record.httpStatus)).toBeLessThanOrEqual(599);
  }
  if (record.errorCode !== undefined) {
    expect(String(record.errorCode)).toMatch(/^RKB_[A-Z0-9_]+$/);
  }
}

function assertValidInvoiceDeliveredEvent(event: Record<string, unknown>): void {
  for (const key of Object.keys(event)) {
    expect(INVOICE_DELIVERED_KEYS.has(key)).toBe(true);
  }
  expect(event.eventType).toBe("INVOICE_DELIVERED");
  expect(typeof event.traceId).toBe("string");
  expect(String(event.traceId).length).toBeGreaterThanOrEqual(1);
  expect(typeof event.orderId).toBe("string");
  expect(String(event.orderId).length).toBeGreaterThanOrEqual(1);
  expect(typeof event.invoiceNumber).toBe("string");
  expect(String(event.invoiceNumber).length).toBeGreaterThanOrEqual(1);
  expect(event.orderStatus).toBe("PAID");
  expect(Number.isInteger(event.telegramMessageId)).toBe(true);
  expect(Number(event.telegramMessageId)).toBeGreaterThanOrEqual(1);
  expect(["sent", "skipped_no_email", "failed"]).toContain(event.emailStatus);
  expect(typeof event.deliveredAtIso).toBe("string");
  expect(Number.isFinite(Date.parse(String(event.deliveredAtIso)))).toBe(true);
  if (event.audit !== undefined) {
    assertValidDeliveryAuditRecord(event.audit as Record<string, unknown>);
  }
}

function parseRedisStreamFields(rawFields: unknown[]): Record<string, unknown> {
  if (rawFields.length === 2 && (rawFields[0] === "payload" || rawFields[0] === "record")) {
    return JSON.parse(String(rawFields[1])) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i + 1 < rawFields.length; i += 2) {
    const key = String(rawFields[i]);
    const val = String(rawFields[i + 1]);
    if (key === "attemptCount" || key === "httpStatus") {
      out[key] = Number(val);
    } else if (key === "retryable") {
      out[key] = val === "true";
    } else {
      out[key] = val;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// n8n Graph Executor (Supports ExecuteWorkflowTrigger, If, Code, HTTP v4.2)
// ---------------------------------------------------------------------------

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<WorkflowItem[]>;

function createDataProxy(nodeOutputs: Map<string, WorkflowItem[]>) {
  return (nodeName: string) => {
    const ensureExecuted = (): WorkflowItem[] => {
      if (!nodeOutputs.has(nodeName)) {
        throw new Error(`ExpressionError: Node '${nodeName}' hasn't been executed`);
      }
      return nodeOutputs.get(nodeName)!;
    };
    return {
      isExecuted: nodeOutputs.has(nodeName),
      first: () => ensureExecuted()[0] ?? { json: {} },
      get item(): WorkflowItem {
        return ensureExecuted()[0] ?? { json: {} };
      },
      all: () => ensureExecuted(),
    };
  };
}

function evalN8nExpr(
  rawExpr: unknown,
  currentItem: WorkflowItem,
  nodeOutputs: Map<string, WorkflowItem[]>,
  executionId: string,
  envVars: Record<string, string | undefined> = {},
): unknown {
  if (typeof rawExpr !== "string" || !rawExpr.startsWith("={{")) {
    return rawExpr;
  }
  const inner = rawExpr.slice(3, -2).trim();
  const $ = createDataProxy(nodeOutputs);
  const fn = new Function("$json", "$binary", "$", "$execution", "$env", `return (${inner});`) as (
    j: Record<string, unknown>,
    b: Record<string, BinaryPayload>,
    ref: typeof $,
    exec: { id: string },
    envObj: Record<string, string | undefined>,
  ) => unknown;
  return fn(currentItem.json, currentItem.binary ?? {}, $, { id: executionId }, envVars);
}

function evalIfCondition(
  node: N8nNode,
  currentItem: WorkflowItem,
  nodeOutputs: Map<string, WorkflowItem[]>,
  executionId: string,
  envVars: Record<string, string | undefined> = {},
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
    const left = evalN8nExpr(cond.leftValue, currentItem, nodeOutputs, executionId, envVars);
    const right = evalN8nExpr(cond.rightValue, currentItem, nodeOutputs, executionId, envVars);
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

interface WorkflowRunEnv {
  redisPort: number;
  isRedisDown: () => boolean;
  pdfWorkerPort: number;
  tgMockPort: number;
  resendPort: number;
  envVars?: Record<string, string | undefined>;
  triggerMode?: "executeWorkflow" | "webhook";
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

function parseFilenameFromContentDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(header);
  return match?.[1]?.trim();
}

async function executeWorkflowGraph(
  wf: N8nWorkflow,
  initialJson: Record<string, unknown>,
  executionId: string,
  env: WorkflowRunEnv,
): Promise<{
  lastOutput: WorkflowItem[];
  nodeOutputs: Map<string, WorkflowItem[]>;
  executedNodes: string[];
}> {
  const triggerMode = env.triggerMode ?? "executeWorkflow";
  const triggerNode =
    triggerMode === "webhook"
      ? wf.nodes.find((n) => n.type === "n8n-nodes-base.webhook")
      : wf.nodes.find((n) => n.type === "n8n-nodes-base.executeWorkflowTrigger");
  if (!triggerNode) {
    throw new Error(
      triggerMode === "webhook"
        ? "WF-05 missing n8n-nodes-base.webhook"
        : "WF-05 missing n8n-nodes-base.executeWorkflowTrigger",
    );
  }

  const resolvedEnvVars: Record<string, string | undefined> = {
    INVOICE_API_SECRET: INVOICE_SECRET,
    SMTP_API_KEY: SMTP_SECRET,
    TELEGRAM_BOT_TOKEN: "RKB_TELEGRAM_BOT_TOKEN",
    ...env.envVars,
  };
  const nodesByName = new Map(wf.nodes.map((n) => [n.name, n]));
  const nodeOutputs = new Map<string, WorkflowItem[]>();
  const executedNodes: string[] = [];
  let lastOutput: WorkflowItem[] = [{ json: initialJson }];

  const queue: Array<{ nodeName: string; items: WorkflowItem[] }> = [
    { nodeName: triggerNode.name, items: [{ json: initialJson }] },
  ];

  while (queue.length > 0) {
    const step = queue.shift()!;
    const node = nodesByName.get(step.nodeName);
    if (!node) throw new Error(`Missing node: ${step.nodeName}`);
    executedNodes.push(node.name);

    const currentItem: WorkflowItem = step.items[0] ?? { json: {} };
    const currentJson = currentItem.json;
    const conns = wf.connections[node.name]?.main ?? [];

    if (
      node.type === "n8n-nodes-base.executeWorkflowTrigger" ||
      node.type === "n8n-nodes-base.webhook"
    ) {
      nodeOutputs.set(node.name, step.items);
      lastOutput = step.items;
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.if") {
      nodeOutputs.set(node.name, step.items);
      const passed = evalIfCondition(node, currentItem, nodeOutputs, executionId, resolvedEnvVars);
      const branch = passed ? (conns[0] ?? []) : (conns[1] ?? []);
      if (branch.length === 0) {
        lastOutput = step.items;
      }
      for (const target of branch) {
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
      const $ = createDataProxy(nodeOutputs);
      const nodeSandboxRequire = (spec: string): unknown => {
        if (spec === "node:net" || spec === "net") {
          return {
            ...net,
            createConnection: (opts: net.NetConnectOpts, cb?: () => void) => {
              const expectedHost = resolvedEnvVars.REDIS_HOST || "rkb-redis";
              const expectedPort = Number(resolvedEnvVars.REDIS_PORT || 6379);
              if (
                typeof opts === "object" &&
                opts !== null &&
                "host" in opts &&
                opts.host === expectedHost &&
                opts.port === expectedPort
              ) {
                if (env.isRedisDown()) {
                  return net.createConnection({ host: "127.0.0.1", port: 1 }, cb);
                }
                return net.createConnection(
                  { ...opts, host: "127.0.0.1", port: env.redisPort },
                  cb,
                );
              }
              return net.createConnection(opts, cb);
            },
          };
        }
        return nodeRequire(spec);
      };

      const maxAttempts = node.retryOnFail ? Math.max(1, Math.min(Number(node.maxTries ?? 1), 5)) : 1;
      let lastErr: unknown;
      let succeededItems: WorkflowItem[] | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
          succeededItems = await runner(
            $input,
            $,
            { id: executionId },
            resolvedEnvVars,
            nodeSandboxRequire,
          );
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < maxAttempts) {
            await Bun.sleep(1);
          }
        }
      }

      if (succeededItems !== null) {
        nodeOutputs.set(node.name, succeededItems);
        if ((conns[0] ?? []).length === 0) {
          lastOutput = succeededItems;
        }
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: succeededItems });
        }
      } else {
        if (node.onError !== "continueErrorOutput") throw lastErr;
        const errItems: WorkflowItem[] = [
          {
            json: {
              ...currentJson,
              error: {
                message: lastErr instanceof Error ? lastErr.message : String(lastErr),
                attemptCount: maxAttempts,
              },
            },
            ...(currentItem.binary ? { binary: currentItem.binary } : {}),
          },
        ];
        nodeOutputs.set(node.name, errItems);
        if ((conns[1] ?? []).length === 0) {
          lastOutput = errItems;
        }
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.httpRequest") {
      const rawUrl = String(
        evalN8nExpr(node.parameters.url, currentItem, nodeOutputs, executionId, resolvedEnvVars),
      );
      let targetUrl = rawUrl;
      if (rawUrl.startsWith("http://rkb-pdf-worker:8787")) {
        targetUrl = rawUrl.replace(
          "http://rkb-pdf-worker:8787",
          `http://127.0.0.1:${env.pdfWorkerPort}`,
        );
      } else if (rawUrl.startsWith("http://tg-mock:8081")) {
        targetUrl = rawUrl.replace("http://tg-mock:8081", `http://127.0.0.1:${env.tgMockPort}`);
      } else if (rawUrl.startsWith("https://api.resend.com/") || rawUrl === "https://api.resend.com") {
        targetUrl = `http://127.0.0.1:${env.resendPort}${rawUrl.slice("https://api.resend.com".length)}`;
      } else {
        throw new Error(`Disallowed external URL in workflow node ${node.name}: ${rawUrl}`);
      }

      const method = String(node.parameters.method ?? "GET");
      const headers: Record<string, string> = {};
      const headerParams =
        (node.parameters.headerParameters as {
          parameters?: Array<{ name: string; value: unknown }>;
        })?.parameters ?? [];
      for (const h of headerParams) {
        const val = evalN8nExpr(h.value, currentItem, nodeOutputs, executionId, resolvedEnvVars);
        if (val !== undefined && val !== null && String(val) !== "") {
          headers[h.name] = String(val);
        }
      }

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
      const timeoutMs = opts.timeout ?? 10000;
      const respCfg = opts.response?.response ?? {};
      const maxAttempts = node.retryOnFail ? Math.max(1, Math.min(Number(node.maxTries ?? 1), 5)) : 1;

      const buildRequestInit = (): RequestInit => {
        const reqHeaders: Record<string, string> = { ...headers };
        let body: BodyInit | undefined;
        if (node.parameters.sendBody) {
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
                const bin = currentItem.binary?.[fieldName];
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
                const val = evalN8nExpr(
                  p.value,
                  currentItem,
                  nodeOutputs,
                  executionId,
                  resolvedEnvVars,
                );
                form.set(p.name, String(val ?? ""));
              }
            }
            for (const key of Object.keys(reqHeaders)) {
              if (key.toLowerCase() === "content-type") {
                delete reqHeaders[key];
              }
            }
            body = form;
          } else {
            const evaluated = evalN8nExpr(
              node.parameters.jsonBody,
              currentItem,
              nodeOutputs,
              executionId,
              resolvedEnvVars,
            );
            body = typeof evaluated === "string" ? evaluated : JSON.stringify(evaluated);
            if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
              reqHeaders["Content-Type"] = "application/json";
            }
          }
        }
        return {
          method,
          headers: reqHeaders,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        };
      };

      let succeededItems: WorkflowItem[] | null = null;
      let lastErr: unknown;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const res = await fetch(targetUrl, buildRequestInit());
          if (respCfg.responseFormat === "file") {
            const rawBuf = Buffer.from(await res.arrayBuffer());
            if (!res.ok && !respCfg.neverError) {
              throw new HttpRequestAttemptError(
                `HTTP ${res.status}: ${rawBuf.toString("utf8")}`,
                res.status,
                attempt,
              );
            }
            const propName = respCfg.outputPropertyName ?? "data";
            const mimeType = (
              res.headers.get("content-type") ?? "application/octet-stream"
            )
              .split(";")[0]!
              .trim();
            const fileName =
              parseFilenameFromContentDisposition(res.headers.get("content-disposition")) ??
              "generate";
            succeededItems = [
              {
                json: { ...currentJson },
                binary: {
                  ...currentItem.binary,
                  [propName]: {
                    data: rawBuf.toString("base64"),
                    mimeType,
                    fileName,
                  },
                },
              },
            ];
            break;
          }

          const textBody = await res.text();
          let parsedBody: unknown = textBody;
          if (respCfg.responseFormat !== "text") {
            try {
              parsedBody = JSON.parse(textBody);
            } catch {
              if (respCfg.responseFormat === "json") {
                throw new HttpRequestAttemptError(
                  `Invalid JSON from ${rawUrl}`,
                  res.status,
                  attempt,
                );
              }
            }
          }
          if (!res.ok && !respCfg.neverError) {
            throw new HttpRequestAttemptError(
              `HTTP ${res.status}: ${textBody}`,
              res.status,
              attempt,
            );
          }

          let outJson: Record<string, unknown>;
          if (respCfg.fullResponse) {
            const bodyField =
              respCfg.responseFormat === "text" ? (respCfg.outputPropertyName ?? "data") : "body";
            outJson = { statusCode: res.status, [bodyField]: parsedBody };
          } else if (respCfg.responseFormat === "text") {
            const bodyField = respCfg.outputPropertyName ?? "data";
            outJson = { [bodyField]: parsedBody };
          } else {
            outJson =
              typeof parsedBody === "object" && parsedBody !== null
                ? (parsedBody as Record<string, unknown>)
                : { data: parsedBody };
          }
          succeededItems = [
            {
              json: outJson,
              ...(currentItem.binary ? { binary: currentItem.binary } : {}),
            },
          ];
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

      if (succeededItems !== null) {
        nodeOutputs.set(node.name, succeededItems);
        if ((conns[0] ?? []).length === 0) {
          lastOutput = succeededItems;
        }
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: succeededItems });
        }
      } else {
        if (node.onError !== "continueErrorOutput") throw lastErr;
        const httpErr =
          lastErr instanceof HttpRequestAttemptError
            ? lastErr
            : new HttpRequestAttemptError(String(lastErr), 0, maxAttempts);
        const errItems: WorkflowItem[] = [
          {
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
          },
        ];
        nodeOutputs.set(node.name, errItems);
        if ((conns[1] ?? []).length === 0) {
          lastOutput = errItems;
        }
        for (const target of conns[1] ?? []) {
          queue.push({ nodeName: target.node, items: errItems });
        }
      }
      continue;
    }

    throw new Error(`Unhandled node type in WF-05 harness: ${node.type}`);
  }

  return { lastOutput, nodeOutputs, executedNodes };
}

// ---------------------------------------------------------------------------
// Test Helpers & Fixtures
// ---------------------------------------------------------------------------

function makePaidOrderInput(overrides: Partial<OrderTriggerInput> = {}): OrderTriggerInput {
  return {
    order_id: "ORD-1001",
    invoice_number: "INV-RKB-2026-1001",
    chat_id: 99123456,
    customer_name: "PT Kopi & <Roast>",
    telegram_handle_or_id: "@kopiroast",
    customer_email: null,
    payment_timestamp: "2026-12-01T10:15:30+07:00",
    settlement_ref_id: "QRIS-REF-1001",
    items: [
      {
        sku: "SKU-1",
        description: "Argopuro Cikasur Natural 250g",
        qty: 2,
        unitPriceIdr: 75000,
        subtotalIdr: 150000,
      },
    ],
    subtotal_idr: 150000,
    unique_code: 123,
    grand_total_idr: 150123,
    trace_id: "trace-rkb-12-001",
    order_status: "PAID",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// RKB-12 Multi-Channel Invoice Delivery Test Suite
// ---------------------------------------------------------------------------

describe("WF-05 Multi-Channel Invoice Delivery Orchestrator (RKB-12)", () => {
  const wf05 = wf05Raw as unknown as N8nWorkflow;

  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redisPort = 0;
  let forceRedisDown = false;

  let pdfServer: ReturnType<typeof Bun.serve>;
  let pdfWorkerPort = 0;
  let pdfCalls: RecordedPdfCall[] = [];
  let forcePdfStatus: number | null = null;
  let forcePdfRawResponse: { status: number; body: string; contentType: string } | null = null;
  let onPdfRequestHook: ((body: Record<string, unknown>) => Promise<void>) | null = null;

  let tgServer: ReturnType<typeof Bun.serve>;
  let tgMockPort = 0;
  let tgSends: RecordedTelegramSend[] = [];
  let forceTgStatus: number | null = null;

  let resendServer: ReturnType<typeof Bun.serve>;
  let resendPort = 0;
  let resendCalls: RecordedResendCall[] = [];
  let forceResendStatus: number | null = null;

  async function seedPaidOrderState(orderId: string, status = "PAID"): Promise<void> {
    await redisCommand(redisPort, ["SET", `order:${orderId}:status`, status]);
    await redisCommand(redisPort, ["SET", "stock:SKU-1", "25"]);
    await redisCommand(redisPort, ["ZADD", "active_codes:150000", "1799999999", "123"]);
  }

  async function assertOrderAndInventoryUntouched(
    orderId: string,
    expectedStatus = "PAID",
  ): Promise<void> {
    expect(await redisCommand(redisPort, ["GET", `order:${orderId}:status`])).toBe(expectedStatus);
    expect(await redisCommand(redisPort, ["GET", "stock:SKU-1"])).toBe("25");
    expect(await redisCommand(redisPort, ["ZSCORE", "active_codes:150000", "123"])).toBe(
      "1799999999",
    );
  }

  beforeAll(async () => {
    redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-delivery-redis-"));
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

    pdfServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("Authorization");
        const rawText = await req.text();
        const body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};

        if (onPdfRequestHook !== null) {
          const hook = onPdfRequestHook;
          onPdfRequestHook = null;
          await hook(body);
        }

        if (forcePdfRawResponse !== null) {
          pdfCalls.push({
            method: req.method,
            pathname: url.pathname,
            authorization: auth,
            body,
            status: forcePdfRawResponse.status,
            pdfBytes: null,
          });
          return new Response(forcePdfRawResponse.body, {
            status: forcePdfRawResponse.status,
            headers: { "Content-Type": forcePdfRawResponse.contentType },
          });
        }

        if (forcePdfStatus !== null) {
          pdfCalls.push({
            method: req.method,
            pathname: url.pathname,
            authorization: auth,
            body,
            status: forcePdfStatus,
            pdfBytes: null,
          });
          return Response.json(
            {
              type: "https://rkb.internal/problems/rkb_pdf_render_error",
              title: "PDF Compile Fault",
              status: forcePdfStatus,
              code: "RKB_PDF_RENDER_ERROR",
            },
            { status: forcePdfStatus },
          );
        }

        const forwardedReq = new Request(req.url, {
          method: req.method,
          headers: req.headers,
          body: rawText,
        });
        const realRes = await handleInvoiceRequest(forwardedReq, {
          INVOICE_API_SECRET: INVOICE_SECRET,
        });
        const resBytes = new Uint8Array(await realRes.clone().arrayBuffer());
        pdfCalls.push({
          method: req.method,
          pathname: url.pathname,
          authorization: auth,
          body,
          status: realRes.status,
          pdfBytes: realRes.ok ? resBytes : null,
        });
        return realRes;
      },
    });
    pdfWorkerPort = pdfServer.port!;

    tgServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const contentType = req.headers.get("content-type") ?? "";

        let chatId = "";
        let parseMode = "";
        let caption = "";
        let filename: string | null = null;
        let mimeType: string | null = null;
        let documentBytes: Uint8Array | null = null;

        if (contentType.includes("multipart/form-data")) {
          const form = await req.formData();
          chatId = String(form.get("chat_id") ?? "");
          parseMode = String(form.get("parse_mode") ?? "");
          caption = String(form.get("caption") ?? "");
          const doc = form.get("document");
          if (doc instanceof File) {
            filename = doc.name;
            mimeType = doc.type;
            documentBytes = new Uint8Array(await doc.arrayBuffer());
          }
        } else {
          const raw = await req.text();
          const payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          chatId = String(payload.chat_id ?? "");
          parseMode = String(payload.parse_mode ?? "");
          caption = String(payload.caption ?? "");
          filename = typeof payload.document === "string" ? payload.document : null;
        }

        if (forceTgStatus !== null) {
          tgSends.push({
            endpoint: url.pathname,
            contentType,
            chatId,
            parseMode,
            caption,
            filename,
            mimeType,
            documentBytes,
            status: forceTgStatus,
          });
          return Response.json(
            { ok: false, error_code: forceTgStatus, description: "Injected Telegram failure" },
            { status: forceTgStatus },
          );
        }

        if (parseMode !== "HTML") {
          tgSends.push({
            endpoint: url.pathname,
            contentType,
            chatId,
            parseMode,
            caption,
            filename,
            mimeType,
            documentBytes,
            status: 400,
          });
          return Response.json(
            { ok: false, error_code: 400, description: "Bad Request: parse_mode must be HTML" },
            { status: 400 },
          );
        }

        const htmlCheck = validateTelegramHtml(caption);
        if (!htmlCheck.ok) {
          tgSends.push({
            endpoint: url.pathname,
            contentType,
            chatId,
            parseMode,
            caption,
            filename,
            mimeType,
            documentBytes,
            status: 400,
          });
          return Response.json(
            { ok: false, error_code: 400, description: htmlCheck.error },
            { status: 400 },
          );
        }

        const messageId = tgSends.length + 1;
        tgSends.push({
          endpoint: url.pathname,
          contentType,
          chatId,
          parseMode,
          caption,
          filename,
          mimeType,
          documentBytes,
          status: 200,
        });
        return Response.json({
          ok: true,
          result: {
            message_id: messageId,
            chat: { id: Number(chatId) },
            caption,
            document: { file_name: filename, mime_type: mimeType },
          },
        });
      },
    });
    tgMockPort = tgServer.port!;

    resendServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/emails" || req.method !== "POST") {
          return Response.json({ error: "not_found" }, { status: 404 });
        }
        const auth = req.headers.get("Authorization");
        const body = (await req.json()) as RecordedResendCall["body"];
        if (auth !== `Bearer ${SMTP_SECRET}`) {
          resendCalls.push({ authorization: auth, body, status: 401 });
          return Response.json({ message: "Unauthorized" }, { status: 401 });
        }
        if (forceResendStatus !== null) {
          resendCalls.push({ authorization: auth, body, status: forceResendStatus });
          return Response.json(
            { name: "service_unavailable", message: "Upstream SMTP outage" },
            { status: forceResendStatus },
          );
        }
        resendCalls.push({ authorization: auth, body, status: 200 });
        return Response.json({ id: `email_${resendCalls.length}` }, { status: 200 });
      },
    });
    resendPort = resendServer.port!;
  });

  afterAll(async () => {
    pdfServer?.stop(true);
    tgServer?.stop(true);
    resendServer?.stop(true);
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
    forceRedisDown = false;
    forcePdfStatus = null;
    forcePdfRawResponse = null;
    onPdfRequestHook = null;
    forceTgStatus = null;
    forceResendStatus = null;
    pdfCalls = [];
    tgSends = [];
    resendCalls = [];
    await redisCommand(redisPort, ["FLUSHALL"]);
  });

  test("WF-05 satisfies static n8n governance, node budget, error wiring, and n8n-mcp validator", async () => {
    expect(wf05.active).toBe(false);
    expect(wf05.nodes.length).toBeLessThanOrEqual(25);
    expect(wf05.instanceId).toBeUndefined();

    const serialized = JSON.stringify(wf05);
    expect(serialized.includes("app_internal")).toBe(false);
    expect(serialized.includes("$env")).toBe(true);
    expect(serialized.includes("$vars")).toBe(false);

    const googleSheetsNodes = wf05.nodes.filter(
      (n) => n.type === "n8n-nodes-base.googleSheets",
    );
    expect(googleSheetsNodes).toEqual([]);

    for (const node of wf05.nodes) {
      expect((node as unknown as { instanceId?: unknown }).instanceId).toBeUndefined();
    }

    const triggerNode = wf05.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    );
    expect(triggerNode).toBeDefined();
    expect(triggerNode!.parameters.inputSource).toBe("workflowInputs");
    const inputNames = (
      (triggerNode!.parameters.workflowInputs as { values?: Array<{ name: string }> })?.values ?? []
    ).map((v) => v.name);
    for (const requiredField of [
      "order_id",
      "invoice_number",
      "chat_id",
      "customer_name",
      "telegram_handle_or_id",
      "customer_email",
      "payment_timestamp",
      "settlement_ref_id",
      "items",
      "subtotal_idr",
      "unique_code",
      "grand_total_idr",
      "trace_id",
      "order_status",
    ]) {
      expect(inputNames).toContain(requiredField);
    }

    const webhookNode = wf05.nodes.find((n) => n.id === "wf05-webhook-delivery");
    expect(webhookNode).toBeDefined();
    expect(webhookNode!.name).toBe("Webhook Delivery");
    expect(webhookNode!.type).toBe("n8n-nodes-base.webhook");
    expect(webhookNode!.typeVersion).toBe(2);
    expect(webhookNode!.parameters.httpMethod).toBe("POST");
    expect(webhookNode!.parameters.path).toBe("delivery");
    expect(webhookNode!.parameters.responseMode).toBe("onReceived");

    const authNode = wf05.nodes.find((n) => n.id === "wf05-auth-webhook");
    expect(authNode).toBeDefined();
    expect(authNode!.name).toBe("Authorize Delivery Webhook");
    expect(authNode!.type).toBe("n8n-nodes-base.code");
    expect(authNode!.typeVersion).toBe(2);

    expect(wf05.connections["Webhook Delivery"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Authorize Delivery Webhook",
    );
    expect(wf05.connections["Authorize Delivery Webhook"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Is Order PAID?",
    );
    expect(wf05.connections["When Called for Delivery"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Is Order PAID?",
    );
    expect(wf05.connections["Is Order PAID?"]?.main?.[0]?.map((t) => t.node)).toContain(
      "Init Context & Claim TG Lock",
    );

    const httpNodes = wf05.nodes.filter((n) => n.type === "n8n-nodes-base.httpRequest");
    expect(httpNodes.length).toBeGreaterThanOrEqual(3);

    const redisCodeNodes = wf05.nodes.filter(
      (n) =>
        n.type === "n8n-nodes-base.code" &&
        (String(n.parameters.jsCode ?? "").includes("rkb-redis") ||
          String(n.parameters.jsCode ?? "").includes("6379")),
    );
    expect(redisCodeNodes.length).toBeGreaterThanOrEqual(1);

    for (const fallibleNode of [...httpNodes, ...redisCodeNodes]) {
      expect(fallibleNode.onError).toBe("continueErrorOutput");
      const errTargets = wf05.connections[fallibleNode.name]?.main?.[1] ?? [];
      expect(errTargets.length).toBeGreaterThanOrEqual(1);
      expect(fallibleNode.retryOnFail).toBe(true);
      expect(fallibleNode.maxTries).toBeGreaterThanOrEqual(1);
      expect(fallibleNode.maxTries).toBeLessThanOrEqual(5);
      expect(fallibleNode.waitBetweenTries).toBeGreaterThanOrEqual(0);
      expect(fallibleNode.waitBetweenTries).toBeLessThanOrEqual(5000);
    }

    const pdfNode = httpNodes.find(
      (n) =>
        String(n.parameters.url ?? "").includes("/invoice/generate") &&
        n.parameters.method === "POST",
    );
    expect(pdfNode).toBeDefined();

    const preparePdfNode = wf05.nodes.find((n) => n.name === "Prepare Binary PDF Attachment");
    expect(preparePdfNode).toBeDefined();
    expect(preparePdfNode!.onError).toBe("continueErrorOutput");
    const preparePdfErrTargets = wf05.connections["Prepare Binary PDF Attachment"]?.main?.[1] ?? [];
    expect(preparePdfErrTargets.some((t) => t.node === "Release TG Claim & Log Error")).toBe(true);

    const tgNode = httpNodes.find(
      (n) =>
        String(n.parameters.url ?? "").includes("/sendDocument") &&
        n.parameters.method === "POST",
    );
    expect(tgNode).toBeDefined();
    expect(tgNode!.parameters.contentType).toBe("multipart-form-data");

    const resendNode = httpNodes.find((n) => {
      const raw = String(n.parameters.url ?? "").replace(/^=/, "");
      if (n.parameters.method !== "POST") return false;
      try {
        const parsed = new URL(raw);
        return parsed.origin === "https://api.resend.com" && parsed.pathname === "/emails";
      } catch {
        return false;
      }
    });
    expect(resendNode).toBeDefined();
    const resendHeaders =
      (resendNode!.parameters.headerParameters as {
        parameters?: Array<{ name: string; value: string }>;
      })?.parameters ?? [];
    expect(
      resendHeaders.some(
        (h) => h.name.toLowerCase() === "authorization" && h.value.includes("Bearer "),
      ),
    ).toBe(true);

    const validation = await validateWithN8nMcp(WF05_PATH);
    expect(validation.runtime.valid).toBe(true);
    expect(validation.runtime.errors).toEqual([]);
    expect(validation.strict.valid).toBe(true);
    expect(validation.strict.errors).toEqual([]);
  });

  test("delivers real RKB-11 PDF via multipart/form-data to Telegram with HTML escaping and skips null email", async () => {
    await seedPaidOrderState("ORD-1001");
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    const result = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1001",
        invoice_number: "INV-RKB-2026-1001",
        customer_name: "PT Kopi & <Roast>",
        customer_email: null,
      }),
      "exec-wf05-1001",
      env,
    );

    const errCtxRaw = await redisCommand(redisPort, ["GET", "errctx:exec:exec-wf05-1001"]);
    expect(typeof errCtxRaw).toBe("string");
    const errCtx = JSON.parse(String(errCtxRaw)) as Record<string, unknown>;
    expect(errCtx.order_id).toBe("ORD-1001");
    expect(errCtx.chat_id).toBe(99123456);
    const errCtxTtl = Number(await redisCommand(redisPort, ["TTL", "errctx:exec:exec-wf05-1001"]));
    expect(errCtxTtl).toBeGreaterThan(3500);
    expect(errCtxTtl).toBeLessThanOrEqual(3600);

    expect(pdfCalls.length).toBe(1);
    expect(pdfCalls[0]!.status).toBe(200);
    expect(pdfCalls[0]!.authorization).toBe(`Bearer ${INVOICE_SECRET}`);
    const compiledPdfBytes = pdfCalls[0]!.pdfBytes!;
    expect(Buffer.from(compiledPdfBytes.subarray(0, 5)).toString("ascii")).toBe("%PDF-");

    expect(tgSends.length).toBe(1);
    const tg = tgSends[0]!;
    expect(tg.status).toBe(200);
    expect(tg.contentType).toContain("multipart/form-data");
    expect(tg.filename).toBe("invoice-ORD-1001.pdf");
    expect(tg.mimeType).toBe("application/pdf");
    expect(tg.documentBytes).not.toBeNull();
    expect(Buffer.from(tg.documentBytes!.subarray(0, 5)).toString("ascii")).toBe("%PDF-");
    expect(Buffer.compare(Buffer.from(tg.documentBytes!), Buffer.from(compiledPdfBytes))).toBe(0);
    expect(tg.parseMode).toBe("HTML");
    expect(tg.caption).toContain("&amp;");
    expect(tg.caption).toContain("&lt;Roast&gt;");
    expect(tg.caption.length).toBeLessThanOrEqual(1024);

    expect(resendCalls.length).toBe(0);
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:smtp:ORD-1001"])).toBeNull();
    const tgIdempTtl = Number(
      await redisCommand(redisPort, ["TTL", "idemp:fulfill:tg:ORD-1001"]),
    );
    expect(tgIdempTtl).toBeGreaterThan(86000);
    expect(tgIdempTtl).toBeLessThanOrEqual(86400);

    const emittedEvent = result.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(emittedEvent);
    expect(emittedEvent.orderId).toBe("ORD-1001");
    expect(emittedEvent.orderStatus).toBe("PAID");
    expect(emittedEvent.emailStatus).toBe("skipped_no_email");
    expect(Number(emittedEvent.telegramMessageId)).toBeGreaterThanOrEqual(1);

    await assertOrderAndInventoryUntouched("ORD-1001", "PAID");
  });

  test("truncates long captions with & < > safely at <= 1024 chars without partial entities or unclosed tags", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    for (let pad = 0; pad < 6; pad++) {
      const orderId = `ORD-TRUNC-${pad}`;
      await seedPaidOrderState(orderId);
      const longCustomerName = `${"A".repeat(720 + pad)}${"&<>".repeat(80)}`;

      const result = await executeWorkflowGraph(
        wf05,
        makePaidOrderInput({
          order_id: orderId,
          invoice_number: `INV-RKB-2026-TRUNC-${pad}`,
          customer_name: longCustomerName,
          customer_email: null,
          trace_id: `trace-trunc-${pad}`,
        }),
        `exec-wf05-trunc-${pad}`,
        env,
      );

      const tg = tgSends[tgSends.length - 1]!;
      expect(tg.status).toBe(200);
      expect(tg.parseMode).toBe("HTML");
      expect(tg.caption.length).toBeLessThanOrEqual(1024);
      expect(tg.caption).not.toMatch(/&(?:amp|lt|gt)?$/);
      expect(tg.caption).not.toMatch(/&[a-z]*$/);
      expect(validateTelegramHtml(tg.caption).ok).toBe(true);

      const emittedEvent = result.lastOutput[0]!.json;
      assertValidInvoiceDeliveredEvent(emittedEvent);
      expect(emittedEvent.emailStatus).toBe("skipped_no_email");
    }
  });

  test("dispatches Resend email with Bearer auth and base64 PDF attachment when customer_email is valid", async () => {
    await seedPaidOrderState("ORD-1002");
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    const result = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1002",
        invoice_number: "INV-RKB-2026-1002",
        customer_name: "CV Kopi Nusantara",
        customer_email: "buyer@example.com",
        trace_id: "trace-ord-1002",
      }),
      "exec-wf05-1002",
      env,
    );

    expect(tgSends.length).toBe(1);
    expect(tgSends[0]!.filename).toBe("invoice-ORD-1002.pdf");
    expect(resendCalls.length).toBe(1);

    const resendCall = resendCalls[0]!;
    expect(resendCall.status).toBe(200);
    expect(resendCall.authorization).toBe(`Bearer ${SMTP_SECRET}`);
    expect(resendCall.body.to).toEqual(["buyer@example.com"]);
    expect(resendCall.body.attachments?.length).toBe(1);
    expect(resendCall.body.attachments![0]!.filename).toBe("invoice-ORD-1002.pdf");

    const decodedPdf = Buffer.from(resendCall.body.attachments![0]!.content, "base64");
    expect(decodedPdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(Buffer.compare(decodedPdf, Buffer.from(pdfCalls[0]!.pdfBytes!))).toBe(0);

    const tgTtl = Number(await redisCommand(redisPort, ["TTL", "idemp:fulfill:tg:ORD-1002"]));
    const smtpTtl = Number(await redisCommand(redisPort, ["TTL", "idemp:fulfill:smtp:ORD-1002"]));
    expect(tgTtl).toBeGreaterThan(86000);
    expect(tgTtl).toBeLessThanOrEqual(86400);
    expect(smtpTtl).toBeGreaterThan(86000);
    expect(smtpTtl).toBeLessThanOrEqual(86400);

    const emittedEvent = result.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(emittedEvent);
    expect(emittedEvent.orderId).toBe("ORD-1002");
    expect(emittedEvent.orderStatus).toBe("PAID");
    expect(emittedEvent.emailStatus).toBe("sent");
    expect(emittedEvent.audit).toBeUndefined();

    await assertOrderAndInventoryUntouched("ORD-1002", "PAID");
  });

  test("isolates Resend 503 failure with audit stream + SMTP release, supports partial retry, and suppresses full duplicates", async () => {
    await seedPaidOrderState("ORD-1003");
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };
    const input = makePaidOrderInput({
      order_id: "ORD-1003",
      invoice_number: "INV-RKB-2026-1003",
      customer_name: "UD Kopi Sejahtera",
      customer_email: "buyer@example.com",
      trace_id: "trace-ord-1003",
    });

    // Run 1: Resend fails 503 across all 3 retry attempts
    forceResendStatus = 503;
    const run1 = await executeWorkflowGraph(wf05, input, "exec-wf05-1003-r1", env);

    expect(tgSends.length).toBe(1);
    expect(tgSends[0]!.status).toBe(200);
    expect(resendCalls.length).toBe(3);
    expect(resendCalls.every((c) => c.status === 503)).toBe(true);

    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-1003"])).not.toBeNull();
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:smtp:ORD-1003"])).toBeNull();

    const streamEntries = (await redisCommand(redisPort, [
      "XRANGE",
      "audit:delivery:smtp",
      "-",
      "+",
    ])) as Array<[string, unknown[]]>;
    expect(streamEntries.length).toBe(1);
    const streamRecord = parseRedisStreamFields(streamEntries[0]![1]);
    assertValidDeliveryAuditRecord(streamRecord);
    expect(streamRecord.channel).toBe("smtp");
    expect(streamRecord.emailStatus).toBe("failed");
    expect(streamRecord.orderStatus).toBe("PAID");
    expect(streamRecord.orderId).toBe("ORD-1003");

    const event1 = run1.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(event1);
    expect(event1.orderId).toBe("ORD-1003");
    expect(event1.orderStatus).toBe("PAID");
    expect(event1.emailStatus).toBe("failed");
    expect(event1.audit).toBeDefined();
    expect((event1.audit as Record<string, unknown>).channel).toBe("smtp");
    expect((event1.audit as Record<string, unknown>).emailStatus).toBe("failed");
    await assertOrderAndInventoryUntouched("ORD-1003", "PAID");

    // Run 2: Partial retry — Telegram skipped, Resend recovers with 200 OK
    forceResendStatus = null;
    const run2 = await executeWorkflowGraph(wf05, input, "exec-wf05-1003-r2", env);

    expect(tgSends.length).toBe(1);
    expect(resendCalls.length).toBe(4);
    expect(resendCalls[3]!.status).toBe(200);
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:smtp:ORD-1003"])).not.toBeNull();

    const event2 = run2.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(event2);
    expect(event2.orderId).toBe("ORD-1003");
    expect(event2.orderStatus).toBe("PAID");
    expect(event2.emailStatus).toBe("sent");
    expect(Number(event2.telegramMessageId)).toBeGreaterThanOrEqual(1);
    await assertOrderAndInventoryUntouched("ORD-1003", "PAID");

    // Run 3: Full duplicate suppression — skips both Telegram and Resend
    const run3 = await executeWorkflowGraph(wf05, input, "exec-wf05-1003-r3", env);

    expect(tgSends.length).toBe(1);
    expect(resendCalls.length).toBe(4);
    const out3 = run3.lastOutput[0]!.json;
    expect(out3.skipped).toBe(true);
    expect(out3.orderStatus).toBe("PAID");
    await assertOrderAndInventoryUntouched("ORD-1003", "PAID");
  });

  test("releases TG claim and preserves PAID/stock without emitting INVOICE_DELIVERED on PDF/TG errors or non-PAID orders", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    // 1. PDF compile 500 across 3 attempts
    await seedPaidOrderState("ORD-1004");
    forcePdfStatus = 500;
    const pdfFailRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1004",
        invoice_number: "INV-RKB-2026-1004",
        customer_email: "buyer@example.com",
        trace_id: "trace-ord-1004",
      }),
      "exec-wf05-1004",
      env,
    );
    expect(pdfCalls.length).toBe(3);
    expect(tgSends.length).toBe(0);
    expect(resendCalls.length).toBe(0);
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-1004"])).toBeNull();
    expect(pdfFailRes.lastOutput[0]!.json.eventType).not.toBe("INVOICE_DELIVERED");
    const pdfAudit = pdfFailRes.lastOutput[0]!.json;
    assertValidDeliveryAuditRecord(pdfAudit);
    expect(pdfAudit.channel).toBe("telegram");
    expect(pdfAudit.httpStatus).toBe(500);
    expect(pdfAudit.errorCode).toBe("RKB_PDF_RENDER_ERROR");
    expect(pdfAudit.retryable).toBe(true);
    expect(pdfAudit.emailStatus).toBe("failed");
    await assertOrderAndInventoryUntouched("ORD-1004", "PAID");

    // 2. Telegram sendDocument 503 across 3 attempts
    await seedPaidOrderState("ORD-1005");
    forcePdfStatus = null;
    forceTgStatus = 503;
    const tgFailRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1005",
        invoice_number: "INV-RKB-2026-1005",
        customer_email: "buyer@example.com",
        trace_id: "trace-ord-1005",
      }),
      "exec-wf05-1005",
      env,
    );
    expect(tgSends.length).toBe(3);
    expect(resendCalls.length).toBe(0);
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-1005"])).toBeNull();
    expect(tgFailRes.lastOutput[0]!.json.eventType).not.toBe("INVOICE_DELIVERED");
    const tgAudit = tgFailRes.lastOutput[0]!.json;
    assertValidDeliveryAuditRecord(tgAudit);
    expect(tgAudit.channel).toBe("telegram");
    expect(tgAudit.httpStatus).toBe(503);
    expect(tgAudit.errorCode).toBe("RKB_TG_DELIVERY_FAILED");
    expect(tgAudit.retryable).toBe(true);
    await assertOrderAndInventoryUntouched("ORD-1005", "PAID");

    // 2b. Telegram sendDocument 429 rate limit -> RKB_TG_RATE_LIMITED
    await seedPaidOrderState("ORD-1005-429");
    forceTgStatus = 429;
    const tg429Res = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1005-429",
        invoice_number: "INV-RKB-2026-1005-429",
        customer_email: "buyer@example.com",
        trace_id: "trace-ord-1005-429",
      }),
      "exec-wf05-1005-429",
      env,
    );
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-1005-429"])).toBeNull();
    const tg429Audit = tg429Res.lastOutput[0]!.json;
    assertValidDeliveryAuditRecord(tg429Audit);
    expect(tg429Audit.channel).toBe("telegram");
    expect(tg429Audit.httpStatus).toBe(429);
    expect(tg429Audit.errorCode).toBe("RKB_TG_RATE_LIMITED");
    expect(tg429Audit.retryable).toBe(true);
    await assertOrderAndInventoryUntouched("ORD-1005-429", "PAID");

    // 2c. Telegram sendDocument 400 invalid HTML -> RKB_TG_HTML_INVALID (non-retryable)
    await seedPaidOrderState("ORD-1005-400");
    forceTgStatus = 400;
    const tg400Res = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1005-400",
        invoice_number: "INV-RKB-2026-1005-400",
        customer_email: "buyer@example.com",
        trace_id: "trace-ord-1005-400",
      }),
      "exec-wf05-1005-400",
      env,
    );
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-1005-400"])).toBeNull();
    const tg400Audit = tg400Res.lastOutput[0]!.json;
    assertValidDeliveryAuditRecord(tg400Audit);
    expect(tg400Audit.channel).toBe("telegram");
    expect(tg400Audit.httpStatus).toBe(400);
    expect(tg400Audit.errorCode).toBe("RKB_TG_HTML_INVALID");
    expect(tg400Audit.retryable).toBe(false);
    await assertOrderAndInventoryUntouched("ORD-1005-400", "PAID");

    // 3. Non-PAID order fails closed before PDF/Telegram/Resend
    await seedPaidOrderState("ORD-1006", "PENDING_PAYMENT");
    forceTgStatus = null;
    const pdfCountBefore = pdfCalls.length;
    const tgCountBefore = tgSends.length;
    const nonPaidRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1006",
        invoice_number: "INV-RKB-2026-1006",
        customer_email: "buyer@example.com",
        order_status: "PENDING_PAYMENT",
        trace_id: "trace-ord-1006",
      }),
      "exec-wf05-1006",
      env,
    );
    expect(pdfCalls.length).toBe(pdfCountBefore);
    expect(tgSends.length).toBe(tgCountBefore);
    expect(resendCalls.length).toBe(0);
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-1006"])).toBeNull();
    expect(nonPaidRes.lastOutput[0]!.json.eventType).not.toBe("INVOICE_DELIVERED");
    await assertOrderAndInventoryUntouched("ORD-1006", "PENDING_PAYMENT");
  });

  test("validates live tg-mock (127.0.0.1:8081) JSON sendDocument parity with WF-05 escaped caption", async () => {
    await seedPaidOrderState("ORD-1007");
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1007",
        invoice_number: "INV-RKB-2026-1007",
        customer_name: "PT Kopi & <Roast>",
        customer_email: null,
        trace_id: "trace-ord-1007",
      }),
      "exec-wf05-1007",
      env,
    );

    const escapedCaption = tgSends[0]!.caption;
    expect(escapedCaption).toContain("&amp;");
    expect(escapedCaption).toContain("&lt;Roast&gt;");

    let targetUrl = LIVE_TG_MOCK_URL;
    try {
      await fetch("http://127.0.0.1:8081/", { signal: AbortSignal.timeout(400) });
    } catch {
      targetUrl = `http://127.0.0.1:${tgMockPort}/bot123456:TEST_TOKEN/sendDocument`;
    }

    const smokeRes = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: 99123456,
        parse_mode: "HTML",
        caption: escapedCaption,
        document: "invoice-ORD-1007.pdf",
      }),
    });
    expect(smokeRes.status).toBe(200);
    const smokeBody = (await smokeRes.json()) as {
      ok: boolean;
      result?: { message_id?: number };
    };
    expect(smokeBody.ok).toBe(true);
    expect(Number(smokeBody.result?.message_id ?? 0)).toBeGreaterThanOrEqual(1);
  });

  test("enforces strict n8n $() proxy semantics (isExecuted and ExpressionError on unexecuted .first()/.item/.all())", async () => {
    const nodeOutputs = new Map<string, WorkflowItem[]>([
      ["When Called for Delivery", [{ json: { order_id: "ORD-PROXY" } }]],
    ]);
    const currentItem: WorkflowItem = { json: {} };

    expect(
      evalN8nExpr(
        "={{ $('Send Telegram Document').isExecuted }}",
        currentItem,
        nodeOutputs,
        "exec-proxy",
      ),
    ).toBe(false);
    expect(
      evalN8nExpr(
        "={{ $('When Called for Delivery').isExecuted }}",
        currentItem,
        nodeOutputs,
        "exec-proxy",
      ),
    ).toBe(true);
    expect(
      evalN8nExpr(
        "={{ $('When Called for Delivery').first().json.order_id }}",
        currentItem,
        nodeOutputs,
        "exec-proxy",
      ),
    ).toBe("ORD-PROXY");
    expect(
      evalN8nExpr(
        "={{ $('When Called for Delivery').item.json.order_id }}",
        currentItem,
        nodeOutputs,
        "exec-proxy",
      ),
    ).toBe("ORD-PROXY");
    expect(
      evalN8nExpr(
        "={{ $('When Called for Delivery').all().length }}",
        currentItem,
        nodeOutputs,
        "exec-proxy",
      ),
    ).toBe(1);

    for (const expr of [
      "={{ $('Send Telegram Document').first().json }}",
      "={{ $('Send Telegram Document').item.json }}",
      "={{ $('Send Telegram Document').all() }}",
    ]) {
      expect(() => evalN8nExpr(expr, currentItem, nodeOutputs, "exec-proxy")).toThrow(
        "ExpressionError: Node 'Send Telegram Document' hasn't been executed",
      );
    }

    const syntheticEnv: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };
    for (const accessor of [".first()", ".item", ".all()"]) {
      const syntheticWf: N8nWorkflow = {
        name: "synthetic-proxy-check",
        active: false,
        nodes: [
          {
            id: "t1",
            name: "Trigger",
            type: "n8n-nodes-base.executeWorkflowTrigger",
            typeVersion: 1.1,
            position: [0, 0],
            parameters: {},
          },
          {
            id: "c1",
            name: "Probe Unexecuted",
            type: "n8n-nodes-base.code",
            typeVersion: 2,
            position: [200, 0],
            parameters: {
              jsCode: `if ($('Missing Node').isExecuted) return [{ json: { ok: true } }]; return [{ json: $('Missing Node')${accessor} }];`,
            },
          },
        ],
        connections: {
          Trigger: { main: [[{ node: "Probe Unexecuted", type: "main", index: 0 }]] },
        },
      };
      await expect(
        executeWorkflowGraph(syntheticWf, { ok: true }, "exec-synth", syntheticEnv),
      ).rejects.toThrow("ExpressionError: Node 'Missing Node' hasn't been executed");
    }
  });

  test("exercises all Redis unavailability fallbacks (Init, TG Audit, SMTP Claim, SMTP Audit) while preserving PAID finality", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    // 1. Redis down during Init Context & Claim TG Lock -> Emit Redis Init Audit Error (valid email)
    await seedPaidOrderState("ORD-REDIS-INIT-1");
    forceRedisDown = true;
    const initErrRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-REDIS-INIT-1",
        invoice_number: "INV-RKB-2026-RINIT-1",
        customer_email: "buyer@example.com",
        trace_id: "trace-redis-init-1",
      }),
      "exec-wf05-redis-init-1",
      env,
    );
    forceRedisDown = false;
    expect(initErrRes.executedNodes).toContain("Emit Redis Init Audit Error");
    expect(pdfCalls.length).toBe(0);
    expect(tgSends.length).toBe(0);
    expect(resendCalls.length).toBe(0);
    const initAudit = initErrRes.lastOutput[0]!.json;
    expect(initAudit.eventType).not.toBe("INVOICE_DELIVERED");
    assertValidDeliveryAuditRecord(initAudit);
    expect(initAudit.channel).toBe("telegram");
    expect(initAudit.errorCode).toBe("RKB_REDIS_UNAVAILABLE");
    expect(initAudit.retryable).toBe(true);
    expect(initAudit.emailStatus).toBe("failed");
    await assertOrderAndInventoryUntouched("ORD-REDIS-INIT-1", "PAID");

    // 1b. Emit Redis Init Audit Error with malformed email -> emailStatus skipped_no_email
    await seedPaidOrderState("ORD-REDIS-INIT-2");
    forceRedisDown = true;
    const initErrBadEmailRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-REDIS-INIT-2",
        invoice_number: "INV-RKB-2026-RINIT-2",
        customer_email: "bad@localhost",
        trace_id: "trace-redis-init-2",
      }),
      "exec-wf05-redis-init-2",
      env,
    );
    forceRedisDown = false;
    const initAuditBadEmail = initErrBadEmailRes.lastOutput[0]!.json;
    assertValidDeliveryAuditRecord(initAuditBadEmail);
    expect(initAuditBadEmail.errorCode).toBe("RKB_REDIS_UNAVAILABLE");
    expect(initAuditBadEmail.emailStatus).toBe("skipped_no_email");
    await assertOrderAndInventoryUntouched("ORD-REDIS-INIT-2", "PAID");

    // 2. Redis goes down after TG 503 failure -> Release TG Claim & Log Error fails -> Emit TG Audit Fallback
    await seedPaidOrderState("ORD-REDIS-TG-FB");
    forceTgStatus = 503;
    const tgBaseCount = tgSends.length;
    const tgFallbackRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-REDIS-TG-FB",
        invoice_number: "INV-RKB-2026-RTGFB",
        customer_email: "buyer@example.com",
        trace_id: "trace-redis-tg-fb",
      }),
      "exec-wf05-redis-tg-fb",
      {
        ...env,
        isRedisDown: () => {
          if (tgSends.length > tgBaseCount) forceRedisDown = true;
          return forceRedisDown;
        },
      },
    );
    forceRedisDown = false;
    forceTgStatus = null;
    expect(tgFallbackRes.executedNodes).toContain("Emit TG Audit Fallback");
    expect(resendCalls.length).toBe(0);
    const tgFallbackAudit = tgFallbackRes.lastOutput[0]!.json;
    expect(tgFallbackAudit.eventType).not.toBe("INVOICE_DELIVERED");
    assertValidDeliveryAuditRecord(tgFallbackAudit);
    expect(tgFallbackAudit.channel).toBe("telegram");
    expect(tgFallbackAudit.errorCode).toBe("RKB_REDIS_UNAVAILABLE");
    expect(tgFallbackAudit.retryable).toBe(true);
    expect(tgFallbackAudit.emailStatus).toBe("failed");
    await assertOrderAndInventoryUntouched("ORD-REDIS-TG-FB", "PAID");

    // 3a. Redis goes down after TG 200 -> Record TG & Claim SMTP fails -> Handle SMTP Claim Redis Failure
    await seedPaidOrderState("ORD-REDIS-SMTP-CLAIM");
    const tgCountBeforeClaimFail = tgSends.length;
    const smtpClaimFailRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-REDIS-SMTP-CLAIM",
        invoice_number: "INV-RKB-2026-RSMTPC",
        customer_email: "buyer@example.com",
        trace_id: "trace-redis-smtp-claim",
      }),
      "exec-wf05-redis-smtp-claim",
      {
        ...env,
        isRedisDown: () => {
          if (tgSends.length > tgCountBeforeClaimFail) forceRedisDown = true;
          return forceRedisDown;
        },
      },
    );
    forceRedisDown = false;
    expect(smtpClaimFailRes.executedNodes).toContain("Handle SMTP Claim Redis Failure");
    expect(smtpClaimFailRes.executedNodes).toContain("Emit INVOICE_DELIVERED Event");
    expect(resendCalls.length).toBe(0);
    const smtpClaimEvent = smtpClaimFailRes.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(smtpClaimEvent);
    expect(smtpClaimEvent.orderStatus).toBe("PAID");
    expect(smtpClaimEvent.emailStatus).toBe("failed");
    expect(Number(smtpClaimEvent.telegramMessageId)).toBeGreaterThanOrEqual(1);
    const smtpClaimAudit = smtpClaimEvent.audit as Record<string, unknown>;
    expect(smtpClaimAudit.channel).toBe("smtp");
    expect(smtpClaimAudit.errorCode).toBe("RKB_REDIS_UNAVAILABLE");
    expect(smtpClaimAudit.retryable).toBe(true);
    await assertOrderAndInventoryUntouched("ORD-REDIS-SMTP-CLAIM", "PAID");

    // 3b. Partial retry (TG already sent so Send Telegram Document never executes) + Redis down on SMTP claim
    await seedPaidOrderState("ORD-REDIS-SMTP-PARTIAL");
    await redisCommand(redisPort, [
      "SET",
      "idemp:fulfill:tg:ORD-REDIS-SMTP-PARTIAL",
      "prior-claim:1",
      "EX",
      "86400",
    ]);
    await redisCommand(redisPort, [
      "SET",
      "fulfill:tg:msgid:ORD-REDIS-SMTP-PARTIAL",
      "77",
      "EX",
      "86400",
    ]);
    const pdfCountBeforePartial = pdfCalls.length;
    const tgCountBeforePartial = tgSends.length;
    const partialSmtpClaimFailRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-REDIS-SMTP-PARTIAL",
        invoice_number: "INV-RKB-2026-RSMTPP",
        customer_email: "buyer@example.com",
        trace_id: "trace-redis-smtp-partial",
      }),
      "exec-wf05-redis-smtp-partial",
      {
        ...env,
        isRedisDown: () => {
          if (pdfCalls.length > pdfCountBeforePartial) forceRedisDown = true;
          return forceRedisDown;
        },
      },
    );
    forceRedisDown = false;
    expect(tgSends.length).toBe(tgCountBeforePartial);
    expect(partialSmtpClaimFailRes.executedNodes).not.toContain("Send Telegram Document");
    expect(partialSmtpClaimFailRes.executedNodes).toContain("Handle SMTP Claim Redis Failure");
    expect(partialSmtpClaimFailRes.executedNodes).toContain("Emit INVOICE_DELIVERED Event");
    expect(resendCalls.length).toBe(0);
    const partialEvent = partialSmtpClaimFailRes.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(partialEvent);
    expect(partialEvent.telegramMessageId).toBe(77);
    expect(partialEvent.emailStatus).toBe("failed");
    expect((partialEvent.audit as Record<string, unknown>).errorCode).toBe("RKB_REDIS_UNAVAILABLE");
    await assertOrderAndInventoryUntouched("ORD-REDIS-SMTP-PARTIAL", "PAID");

    // 4. Resend 503 + Redis goes down before Handle SMTP Failure & Audit -> Emit SMTP Audit Fallback
    await seedPaidOrderState("ORD-REDIS-SMTP-FB");
    forceResendStatus = 503;
    const resendCountBeforeFb = resendCalls.length;
    const smtpFallbackRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-REDIS-SMTP-FB",
        invoice_number: "INV-RKB-2026-RSMTPFB",
        customer_email: "buyer@example.com",
        trace_id: "trace-redis-smtp-fb",
      }),
      "exec-wf05-redis-smtp-fb",
      {
        ...env,
        isRedisDown: () => {
          if (resendCalls.length > resendCountBeforeFb) forceRedisDown = true;
          return forceRedisDown;
        },
      },
    );
    forceRedisDown = false;
    forceResendStatus = null;
    expect(smtpFallbackRes.executedNodes).toContain("Emit SMTP Audit Fallback");
    expect(smtpFallbackRes.executedNodes).toContain("Emit INVOICE_DELIVERED Event");
    const smtpFbEvent = smtpFallbackRes.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(smtpFbEvent);
    expect(smtpFbEvent.orderStatus).toBe("PAID");
    expect(smtpFbEvent.emailStatus).toBe("failed");
    const smtpFbAudit = smtpFbEvent.audit as Record<string, unknown>;
    expect(smtpFbAudit.channel).toBe("smtp");
    expect(smtpFbAudit.errorCode).toBe("RKB_SMTP_TRANSIENT");
    expect(smtpFbAudit.retryable).toBe(true);
    await assertOrderAndInventoryUntouched("ORD-REDIS-SMTP-FB", "PAID");
  });

  test("fails closed without calling Telegram/Resend or mutating Redis when Redis status is PENDING_PAYMENT despite PAID trigger", async () => {
    await seedPaidOrderState("ORD-1008", "PENDING_PAYMENT");
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    const res = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-1008",
        invoice_number: "INV-RKB-2026-1008",
        customer_email: "buyer@example.com",
        order_status: "PAID",
        trace_id: "trace-ord-1008",
      }),
      "exec-wf05-1008",
      env,
    );

    expect(pdfCalls.length).toBe(0);
    expect(tgSends.length).toBe(0);
    expect(resendCalls.length).toBe(0);
    expect(await redisCommand(redisPort, ["GET", "errctx:exec:exec-wf05-1008"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-1008"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:smtp:ORD-1008"])).toBeNull();

    const out = res.lastOutput[0]!.json;
    expect(out.eventType).not.toBe("INVOICE_DELIVERED");
    expect(out.rejected).toBe(true);
    expect(out.code).toBe("RKB_ORDER_NOT_PAID");
    expect(out.orderStatus).toBe("PENDING_PAYMENT");
    await assertOrderAndInventoryUntouched("ORD-1008", "PENDING_PAYMENT");
  });

  test("bypasses Resend cleanly with skipped_no_email when customer_email is malformed", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    for (const [idx, malformedEmail] of ["not-an-email", "foo@bar", "bad email@example.com"].entries()) {
      const orderId = `ORD-BAD-EMAIL-${idx}`;
      await seedPaidOrderState(orderId);
      const res = await executeWorkflowGraph(
        wf05,
        makePaidOrderInput({
          order_id: orderId,
          invoice_number: `INV-RKB-2026-BADE-${idx}`,
          customer_email: malformedEmail,
          trace_id: `trace-bad-email-${idx}`,
        }),
        `exec-wf05-bad-email-${idx}`,
        env,
      );

      expect(pdfCalls.length).toBe(idx + 1);
      expect(tgSends.length).toBe(idx + 1);
      expect(resendCalls.length).toBe(0);
      expect(await redisCommand(redisPort, ["GET", `idemp:fulfill:smtp:${orderId}`])).toBeNull();

      const event = res.lastOutput[0]!.json;
      assertValidInvoiceDeliveredEvent(event);
      expect(event.orderId).toBe(orderId);
      expect(event.orderStatus).toBe("PAID");
      expect(event.emailStatus).toBe("skipped_no_email");
      expect(event.audit).toBeUndefined();
      await assertOrderAndInventoryUntouched(orderId, "PAID");
    }
  });

  test("suppresses in-flight TG lock without fabricated telegramMessageId: 1 and extends TG TTL to 86400 on confirmed sendDocument", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    // 1. Pre-seeded in-flight lock without fulfill:tg:msgid must skip both TG and Resend without emitting INVOICE_DELIVERED
    await seedPaidOrderState("ORD-INFLIGHT-1");
    await redisCommand(redisPort, [
      "SET",
      "idemp:fulfill:tg:ORD-INFLIGHT-1",
      "other-exec:token-1",
      "NX",
      "EX",
      "120",
    ]);

    const inflightRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-INFLIGHT-1",
        invoice_number: "INV-RKB-2026-INF-1",
        customer_email: "buyer@example.com",
        trace_id: "trace-inflight-1",
      }),
      "exec-wf05-inflight-1",
      env,
    );

    expect(pdfCalls.length).toBe(0);
    expect(tgSends.length).toBe(0);
    expect(resendCalls.length).toBe(0);
    expect(inflightRes.executedNodes).toContain("Emit Duplicate Skipped");
    expect(inflightRes.executedNodes).not.toContain("Emit INVOICE_DELIVERED Event");
    expect(inflightRes.lastOutput[0]!.json).toEqual({
      skipped: true,
      reason: "tg_in_flight",
      orderId: "ORD-INFLIGHT-1",
      invoiceNumber: "INV-RKB-2026-INF-1",
      orderStatus: "PAID",
      traceId: "trace-inflight-1",
    });
    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-INFLIGHT-1"])).toBe(
      "other-exec:token-1",
    );
    await assertOrderAndInventoryUntouched("ORD-INFLIGHT-1", "PAID");

    // 1b. Invalid/non-positive fulfill:tg:msgid also treats lock as tg_in_flight and never fabricates telegramMessageId: 1
    await seedPaidOrderState("ORD-INFLIGHT-BADID");
    await redisCommand(redisPort, [
      "SET",
      "idemp:fulfill:tg:ORD-INFLIGHT-BADID",
      "other-exec:token-badid",
      "NX",
      "EX",
      "120",
    ]);
    await redisCommand(redisPort, ["SET", "fulfill:tg:msgid:ORD-INFLIGHT-BADID", "0", "EX", "86400"]);
    const badIdRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-INFLIGHT-BADID",
        invoice_number: "INV-RKB-2026-INF-BADID",
        customer_email: "buyer@example.com",
        trace_id: "trace-inflight-badid",
      }),
      "exec-wf05-inflight-badid",
      env,
    );
    expect(tgSends.length).toBe(0);
    expect(resendCalls.length).toBe(0);
    expect(badIdRes.executedNodes).not.toContain("Emit INVOICE_DELIVERED Event");
    expect(badIdRes.lastOutput[0]!.json.reason).toBe("tg_in_flight");

    // 2. Warm tgSends with one prior delivery so next message_id is 2 (distinguishable from fabricated 1)
    await seedPaidOrderState("ORD-WARM-TG");
    await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-WARM-TG",
        invoice_number: "INV-RKB-2026-WARM",
        customer_email: null,
        trace_id: "trace-warm-tg",
      }),
      "exec-wf05-warm",
      env,
    );
    expect(tgSends.length).toBe(1);

    // 3. Verify 120s in-flight TTL during execution, concurrent conflict skip, 86400s extension, and partial SMTP retry with real messageId=2
    await seedPaidOrderState("ORD-LIFECYCLE-1");
    let observedInFlightTtl = 0;
    let concurrentOutcome: Record<string, unknown> | null = null;
    const lifecycleInput = makePaidOrderInput({
      order_id: "ORD-LIFECYCLE-1",
      invoice_number: "INV-RKB-2026-LIFE-1",
      customer_email: "buyer@example.com",
      trace_id: "trace-lifecycle-1",
    });

    onPdfRequestHook = async () => {
      observedInFlightTtl = Number(
        await redisCommand(redisPort, ["TTL", "idemp:fulfill:tg:ORD-LIFECYCLE-1"]),
      );
      const concurrentRun = await executeWorkflowGraph(
        wf05,
        lifecycleInput,
        "exec-wf05-lifecycle-concurrent",
        env,
      );
      concurrentOutcome = concurrentRun.lastOutput[0]!.json;
    };

    forceResendStatus = 503;
    const run1 = await executeWorkflowGraph(wf05, lifecycleInput, "exec-wf05-lifecycle-r1", env);
    expect(observedInFlightTtl).toBeGreaterThan(0);
    expect(observedInFlightTtl).toBeLessThanOrEqual(120);
    expect(concurrentOutcome).not.toBeNull();
    expect(concurrentOutcome!.skipped).toBe(true);
    expect(concurrentOutcome!.reason).toBe("tg_in_flight");
    expect(concurrentOutcome!.orderStatus).toBe("PAID");

    expect(tgSends.length).toBe(2);
    const event1 = run1.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(event1);
    expect(event1.telegramMessageId).toBe(2);
    expect(event1.emailStatus).toBe("failed");

    const extendedTgTtl = Number(
      await redisCommand(redisPort, ["TTL", "idemp:fulfill:tg:ORD-LIFECYCLE-1"]),
    );
    const storedMsgIdTtl = Number(
      await redisCommand(redisPort, ["TTL", "fulfill:tg:msgid:ORD-LIFECYCLE-1"]),
    );
    expect(extendedTgTtl).toBeGreaterThan(86000);
    expect(extendedTgTtl).toBeLessThanOrEqual(86400);
    expect(storedMsgIdTtl).toBeGreaterThan(86000);
    expect(storedMsgIdTtl).toBeLessThanOrEqual(86400);
    expect(await redisCommand(redisPort, ["GET", "fulfill:tg:msgid:ORD-LIFECYCLE-1"])).toBe("2");

    // Partial retry: skips Telegram and carries real stored telegramMessageId = 2 through Resend recovery
    forceResendStatus = null;
    const run2 = await executeWorkflowGraph(wf05, lifecycleInput, "exec-wf05-lifecycle-r2", env);
    expect(tgSends.length).toBe(2);
    const event2 = run2.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(event2);
    expect(event2.telegramMessageId).toBe(2);
    expect(event2.emailStatus).toBe("sent");
    await assertOrderAndInventoryUntouched("ORD-LIFECYCLE-1", "PAID");
  });

  test("releases TG claim and logs RKB_PDF_RENDER_ERROR via Prepare Binary PDF Attachment main[1] on HTTP 200 non-PDF body", async () => {
    await seedPaidOrderState("ORD-BAD-PDF-200");
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    forcePdfRawResponse = {
      status: 200,
      body: "<html>error</html>",
      contentType: "text/html",
    };

    const res = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-BAD-PDF-200",
        invoice_number: "INV-RKB-2026-BADPDF",
        customer_email: "buyer@example.com",
        trace_id: "trace-bad-pdf-200",
      }),
      "exec-wf05-bad-pdf-200",
      env,
    );

    expect(pdfCalls.length).toBe(1);
    expect(tgSends.length).toBe(0);
    expect(resendCalls.length).toBe(0);
    expect(res.executedNodes).toContain("Prepare Binary PDF Attachment");
    expect(res.executedNodes).toContain("Release TG Claim & Log Error");
    expect(res.executedNodes).not.toContain("Was TG Already Sent?");
    expect(res.executedNodes).not.toContain("Emit INVOICE_DELIVERED Event");

    expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-BAD-PDF-200"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "fulfill:tg:msgid:ORD-BAD-PDF-200"])).toBeNull();

    const auditOut = res.lastOutput[0]!.json;
    expect(auditOut.eventType).not.toBe("INVOICE_DELIVERED");
    assertValidDeliveryAuditRecord(auditOut);
    expect(auditOut.channel).toBe("telegram");
    expect(auditOut.errorCode).toBe("RKB_PDF_RENDER_ERROR");
    expect(auditOut.retryable).toBe(true);
    expect(auditOut.orderStatus).toBe("PAID");

    const tgAuditEntries = (await redisCommand(redisPort, [
      "XRANGE",
      "audit:delivery:telegram",
      "-",
      "+",
    ])) as Array<[string, unknown[]]>;
    expect(tgAuditEntries.length).toBe(1);
    const streamRecord = parseRedisStreamFields(tgAuditEntries[0]![1]);
    expect(streamRecord.orderId).toBe("ORD-BAD-PDF-200");
    expect(streamRecord.errorCode).toBe("RKB_PDF_RENDER_ERROR");

    await assertOrderAndInventoryUntouched("ORD-BAD-PDF-200", "PAID");
  });

  test("maps Fetch Invoice PDF 400/401/413 HTTP statuses to specific errorCodes in Release TG Claim & Log Error", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    const cases: Array<[number, string]> = [
      [400, "RKB_INVALID_PAYLOAD"],
      [401, "RKB_UNAUTHORIZED"],
      [413, "RKB_PAYLOAD_TOO_LARGE"],
    ];

    for (const [status, expectedCode] of cases) {
      const orderId = `ORD-PDF-ERR-${status}`;
      await seedPaidOrderState(orderId);
      forcePdfStatus = status;
      const pdfCountBefore = pdfCalls.length;

      const res = await executeWorkflowGraph(
        wf05,
        makePaidOrderInput({
          order_id: orderId,
          invoice_number: `INV-RKB-2026-PDFERR-${status}`,
          customer_email: "buyer@example.com",
          trace_id: `trace-pdf-err-${status}`,
        }),
        `exec-wf05-pdf-err-${status}`,
        env,
      );

      expect(pdfCalls.length - pdfCountBefore).toBe(1);
      expect(await redisCommand(redisPort, ["GET", `idemp:fulfill:tg:${orderId}`])).toBeNull();
      const audit = res.lastOutput[0]!.json;
      expect(audit.eventType).not.toBe("INVOICE_DELIVERED");
      assertValidDeliveryAuditRecord(audit);
      expect(audit.channel).toBe("telegram");
      expect(audit.attemptCount).toBe(1);
      expect(audit.httpStatus).toBe(status);
      expect(audit.errorCode).toBe(expectedCode);
      expect(audit.retryable).toBe(false);
      await assertOrderAndInventoryUntouched(orderId, "PAID");
    }
  });

  test("retries Fetch Invoice PDF 429 Too Many Requests up to 3 attempts with retryable: true", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    const orderId = "ORD-PDF-ERR-429";
    await seedPaidOrderState(orderId);
    forcePdfStatus = 429;
    const pdfCountBefore = pdfCalls.length;

    const res = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: orderId,
        invoice_number: "INV-RKB-2026-PDFERR-429",
        customer_email: "buyer@example.com",
        trace_id: "trace-pdf-err-429",
      }),
      "exec-wf05-pdf-err-429",
      env,
    );

    expect(pdfCalls.length - pdfCountBefore).toBe(3);
    expect(await redisCommand(redisPort, ["GET", `idemp:fulfill:tg:${orderId}`])).toBeNull();
    const audit = res.lastOutput[0]!.json;
    expect(audit.eventType).not.toBe("INVOICE_DELIVERED");
    assertValidDeliveryAuditRecord(audit);
    expect(audit.channel).toBe("telegram");
    expect(audit.attemptCount).toBe(3);
    expect(audit.httpStatus).toBe(429);
    expect(audit.errorCode).toBe("RKB_PDF_RENDER_ERROR");
    expect(audit.retryable).toBe(true);
    await assertOrderAndInventoryUntouched(orderId, "PAID");
  });

  test("normalizes whitespace-only telegram_handle_or_id and prevents lone UTF-16 surrogates in capText emailHtml", async () => {
    const env: WorkflowRunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      pdfWorkerPort,
      tgMockPort,
      resendPort,
    };

    const hasLoneSurrogate = (value: string): boolean => {
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = value.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    // Important #1: whitespace-only telegram_handle_or_id falls back to chat_id and passes RKB-11 validation
    await seedPaidOrderState("ORD-WS-HANDLE");
    const wsRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-WS-HANDLE",
        invoice_number: "INV-RKB-2026-WSH",
        chat_id: 99123456,
        telegram_handle_or_id: "   ",
        customer_email: null,
        trace_id: "trace-ws-handle",
      }),
      "exec-wf05-ws-handle",
      env,
    );
    expect(pdfCalls.length).toBe(1);
    expect(pdfCalls[0]!.status).toBe(200);
    expect(pdfCalls[0]!.body.telegramHandleOrId).toBe("99123456");
    expect(tgSends.length).toBe(1);
    expect(tgSends[0]!.status).toBe(200);
    const wsEvent = wsRes.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(wsEvent);
    expect(wsEvent.orderStatus).toBe("PAID");

    // Important #2: >120-char customer_name with emoji straddling UTF-16 index 116-117 produces zero lone surrogates
    await seedPaidOrderState("ORD-SURROGATE-1");
    const straddlingName = `${"A".repeat(116)}😀${"B".repeat(10)}`;
    expect(straddlingName.length).toBe(128);
    expect(straddlingName.charCodeAt(116)).toBeGreaterThanOrEqual(0xd800);
    expect(straddlingName.charCodeAt(116)).toBeLessThanOrEqual(0xdbff);
    expect(straddlingName.charCodeAt(117)).toBeGreaterThanOrEqual(0xdc00);
    expect(straddlingName.charCodeAt(117)).toBeLessThanOrEqual(0xdfff);

    const surRes = await executeWorkflowGraph(
      wf05,
      makePaidOrderInput({
        order_id: "ORD-SURROGATE-1",
        invoice_number: "INV-RKB-2026-SURR-1",
        customer_name: straddlingName,
        telegram_handle_or_id: "   ",
        customer_email: "buyer@example.com",
        trace_id: "trace-surrogate-1",
      }),
      "exec-wf05-surrogate-1",
      env,
    );

    expect(pdfCalls.length).toBe(2);
    expect(pdfCalls[1]!.status).toBe(200);
    const pdfCustomerName = String(pdfCalls[1]!.body.customerName);
    expect(pdfCustomerName.length).toBeLessThanOrEqual(120);
    expect(pdfCustomerName.endsWith("...")).toBe(true);
    expect(hasLoneSurrogate(pdfCustomerName)).toBe(false);

    expect(resendCalls.length).toBe(1);
    const emailHtml = resendCalls[0]!.body.html ?? "";
    expect(hasLoneSurrogate(emailHtml)).toBe(false);
    expect(emailHtml).toContain(`${"A".repeat(116)}...`);

    expect(tgSends.length).toBe(2);
    expect(hasLoneSurrogate(tgSends[1]!.caption)).toBe(false);
    expect(validateTelegramHtml(tgSends[1]!.caption).ok).toBe(true);

    const surEvent = surRes.lastOutput[0]!.json;
    assertValidInvoiceDeliveredEvent(surEvent);
    expect(surEvent.emailStatus).toBe("sent");
    expect(surEvent.orderStatus).toBe("PAID");
    await assertOrderAndInventoryUntouched("ORD-SURROGATE-1", "PAID");
  });

  describe("mandatory Resend SMTP_FROM and PREPROD_FALLBACK_EMAIL (RKB-208)", () => {
    test("wf05-delivery.json does not hardcode invoice@rkb.local and references $env.SMTP_FROM and $env.PREPROD_FALLBACK_EMAIL", () => {
      const raw = readFileSync(WF05_PATH, "utf8");
      expect(raw).not.toContain("invoice@rkb.local");
      expect(raw).toContain("$env.SMTP_FROM");
      expect(raw).toContain("$env.PREPROD_FALLBACK_EMAIL");
    });

    test(".env.preprod.example defines SMTP_FROM= and PREPROD_FALLBACK_EMAIL=", () => {
      const envExample = readFileSync(path.join(REPO_ROOT, ".env.preprod.example"), "utf8");
      expect(envExample).toMatch(/^SMTP_FROM=/m);
      expect(envExample).toMatch(/^PREPROD_FALLBACK_EMAIL=/m);
    });

    test("docker-compose.preprod.yml n8n service declares SMTP_FROM, PREPROD_FALLBACK_EMAIL, and SMTP_API_URL", () => {
      const composeRaw = readFileSync(path.join(REPO_ROOT, "docker-compose.preprod.yml"), "utf8");
      const parsed = Bun.YAML.parse(composeRaw) as {
        services?: {
          n8n?: {
            environment?: string[] | Record<string, string>;
          };
        };
      };
      const env = parsed?.services?.n8n?.environment;
      expect(env).toBeDefined();
      const envList = Array.isArray(env)
        ? env
        : Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`);
      expect(envList).toContain("SMTP_FROM=${SMTP_FROM:-onboarding@resend.dev}");
      expect(envList).toContain("PREPROD_FALLBACK_EMAIL=${PREPROD_FALLBACK_EMAIL:-}");
      expect(envList).toContain("SMTP_API_URL=${SMTP_API_URL:-https://api.resend.com/emails}");
    });

    test("uses PREPROD_FALLBACK_EMAIL and SMTP_FROM when customer_email is empty or null", async () => {
      for (const [idx, emptyEmail] of ["", null].entries()) {
        const orderId = `ORD-208-FB-${idx + 1}`;
        await seedPaidOrderState(orderId);
        const env: WorkflowRunEnv = {
          redisPort,
          isRedisDown: () => forceRedisDown,
          pdfWorkerPort,
          tgMockPort,
          resendPort,
          envVars: {
            SMTP_FROM: "noreply@example.com",
            PREPROD_FALLBACK_EMAIL: "preprod@example.com",
          },
        };

        const res = await executeWorkflowGraph(
          wf05,
          makePaidOrderInput({
            order_id: orderId,
            invoice_number: `INV-RKB-2026-208FB${idx + 1}`,
            customer_email: emptyEmail,
            trace_id: `trace-208-fb-${idx + 1}`,
          }),
          `exec-wf05-208-fb-${idx + 1}`,
          env,
        );

        expect(tgSends.length).toBe(idx + 1);
        expect(tgSends[idx]!.mimeType).toBe("application/pdf");
        expect(resendCalls.length).toBe(idx + 1);
        expect(resendCalls[idx]!.body.from).toBe("noreply@example.com");
        expect(resendCalls[idx]!.body.to).toEqual(["preprod@example.com"]);

        const ev = res.lastOutput[0]!.json;
        assertValidInvoiceDeliveredEvent(ev);
        expect(ev.emailStatus).toBe("sent");
        await assertOrderAndInventoryUntouched(orderId, "PAID");
      }
    });

    test("defaults emailPayload.from to onboarding@resend.dev when SMTP_FROM is unset", async () => {
      await seedPaidOrderState("ORD-208-DEF-FROM");
      const env: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        pdfWorkerPort,
        tgMockPort,
        resendPort,
        envVars: {
          PREPROD_FALLBACK_EMAIL: "preprod@example.com",
        },
      };

      const res = await executeWorkflowGraph(
        wf05,
        makePaidOrderInput({
          order_id: "ORD-208-DEF-FROM",
          invoice_number: "INV-RKB-2026-208DF",
          customer_email: "",
          trace_id: "trace-208-def-from",
        }),
        "exec-wf05-208-def-from",
        env,
      );

      expect(resendCalls.length).toBe(1);
      expect(resendCalls[0]!.body.from).toBe("onboarding@resend.dev");
      expect(resendCalls[0]!.body.to).toEqual(["preprod@example.com"]);
      expect(res.lastOutput[0]!.json.emailStatus).toBe("sent");
    });

    test("does NOT fall back to PREPROD_FALLBACK_EMAIL when customer_email is malformed", async () => {
      await seedPaidOrderState("ORD-208-MALFORMED");
      const env: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        pdfWorkerPort,
        tgMockPort,
        resendPort,
        envVars: {
          SMTP_FROM: "noreply@example.com",
          PREPROD_FALLBACK_EMAIL: "preprod@example.com",
        },
      };

      const res = await executeWorkflowGraph(
        wf05,
        makePaidOrderInput({
          order_id: "ORD-208-MALFORMED",
          invoice_number: "INV-RKB-2026-208MAL",
          customer_email: "not-an-email",
          trace_id: "trace-208-malformed",
        }),
        "exec-wf05-208-malformed",
        env,
      );

      expect(tgSends.length).toBe(1);
      expect(resendCalls.length).toBe(0);
      const ev = res.lastOutput[0]!.json;
      assertValidInvoiceDeliveredEvent(ev);
      expect(ev.emailStatus).toBe("skipped_no_email");
    });

    test("emits skipped_no_email without calling Resend when both customer_email and PREPROD_FALLBACK_EMAIL are empty or malformed", async () => {
      for (const [idx, fallbackVal] of ["", "bad-fallback"].entries()) {
        const orderId = `ORD-208-SKIP-${idx + 1}`;
        await seedPaidOrderState(orderId);
        const env: WorkflowRunEnv = {
          redisPort,
          isRedisDown: () => forceRedisDown,
          pdfWorkerPort,
          tgMockPort,
          resendPort,
          envVars: {
            PREPROD_FALLBACK_EMAIL: fallbackVal,
          },
        };

        const res = await executeWorkflowGraph(
          wf05,
          makePaidOrderInput({
            order_id: orderId,
            invoice_number: `INV-RKB-2026-208SK${idx + 1}`,
            customer_email: "",
            trace_id: `trace-208-skip-${idx + 1}`,
          }),
          `exec-wf05-208-skip-${idx + 1}`,
          env,
        );

        expect(tgSends.length).toBe(idx + 1);
        expect(resendCalls.length).toBe(0);
        const ev = res.lastOutput[0]!.json;
        assertValidInvoiceDeliveredEvent(ev);
        expect(ev.emailStatus).toBe("skipped_no_email");
      }
    });

    test("releases idemp:fulfill:smtp:{orderId} and emits emailStatus failed on Resend 422 or 500 while Telegram remains delivered", async () => {
      for (const [idx, status] of [422, 500].entries()) {
        const orderId = `ORD-208-ERR-${status}`;
        await seedPaidOrderState(orderId);
        const resendBefore = resendCalls.length;
        forceResendStatus = status;
        const env: WorkflowRunEnv = {
          redisPort,
          isRedisDown: () => forceRedisDown,
          pdfWorkerPort,
          tgMockPort,
          resendPort,
          envVars: {
            SMTP_FROM: "noreply@example.com",
            PREPROD_FALLBACK_EMAIL: "preprod@example.com",
          },
        };

        const res = await executeWorkflowGraph(
          wf05,
          makePaidOrderInput({
            order_id: orderId,
            invoice_number: `INV-RKB-2026-208E${status}`,
            customer_email: "",
            trace_id: `trace-208-err-${status}`,
          }),
          `exec-wf05-208-err-${status}`,
          env,
        );
        forceResendStatus = null;

        expect(tgSends.length).toBe(idx + 1);
        expect(resendCalls.length - resendBefore).toBeGreaterThanOrEqual(1);
        expect(res.executedNodes).toContain("Handle SMTP Failure & Audit");
        const ev = res.lastOutput[0]!.json;
        assertValidInvoiceDeliveredEvent(ev);
        expect(ev.emailStatus).toBe("failed");
        expect(Number(ev.telegramMessageId)).toBeGreaterThanOrEqual(1);
        const smtpLock = await redisCommand(redisPort, ["GET", `idemp:fulfill:smtp:${orderId}`]);
        expect(smtpLock).toBeNull();
        await assertOrderAndInventoryUntouched(orderId, "PAID");
      }
    });
  });

  describe("WF-05 internal /webhook/delivery trigger & authorization (RKB-208)", () => {
    test("Authorize Delivery Webhook throws RKB_DELIVERY_UNAUTHORIZED when X-Internal-Secret is missing, wrong, or env secrets are unset", async () => {
      const payload = makePaidOrderInput({
        order_id: "ORD-208-WH-UNAUTH",
        invoice_number: "INV-RKB-2026-208UNAUTH",
        customer_email: "buyer@example.com",
        trace_id: "trace-208-wh-unauth",
      });
      await seedPaidOrderState("ORD-208-WH-UNAUTH");

      const baseEnv: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        pdfWorkerPort,
        tgMockPort,
        resendPort,
        triggerMode: "webhook",
      };

      await expect(
        executeWorkflowGraph(
          wf05,
          { headers: {}, body: payload },
          "exec-wh-missing-secret",
          { ...baseEnv, envVars: { INTERNAL_WEBHOOK_SECRET: "secret-internal" } },
        ),
      ).rejects.toThrow("RKB_DELIVERY_UNAUTHORIZED");

      await expect(
        executeWorkflowGraph(
          wf05,
          { headers: { "x-internal-secret": "wrong-secret" }, body: payload },
          "exec-wh-wrong-secret",
          { ...baseEnv, envVars: { INTERNAL_WEBHOOK_SECRET: "secret-internal" } },
        ),
      ).rejects.toThrow("RKB_DELIVERY_UNAUTHORIZED");

      await expect(
        executeWorkflowGraph(
          wf05,
          { headers: { "x-internal-secret": "any-secret" }, body: payload },
          "exec-wh-unset-env",
          { ...baseEnv, envVars: {} },
        ),
      ).rejects.toThrow("RKB_DELIVERY_UNAUTHORIZED");

      expect(pdfCalls.length).toBe(0);
      expect(tgSends.length).toBe(0);
      expect(resendCalls.length).toBe(0);
      expect(await redisCommand(redisPort, ["GET", "idemp:fulfill:tg:ORD-208-WH-UNAUTH"])).toBeNull();
    });

    test("unwraps valid object or JSON-string body into Init Context & Claim TG Lock and delivers PDF + email", async () => {
      const env: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        pdfWorkerPort,
        tgMockPort,
        resendPort,
        triggerMode: "webhook",
        envVars: {
          INTERNAL_WEBHOOK_SECRET: "internal-webhook-208",
          SMTP_FROM: "noreply@example.com",
        },
      };

      // 1. Object body with X-Internal-Secret matching INTERNAL_WEBHOOK_SECRET
      const order1 = makePaidOrderInput({
        order_id: "ORD-208-WH-OBJ",
        invoice_number: "INV-RKB-2026-208OBJ",
        customer_email: "obj@example.com",
        trace_id: "trace-208-wh-obj",
      });
      await seedPaidOrderState(order1.order_id);
      const resObj = await executeWorkflowGraph(
        wf05,
        { headers: { "X-Internal-Secret": "internal-webhook-208" }, body: order1 },
        "exec-wh-obj-1",
        env,
      );
      expect(resObj.executedNodes).toContain("Webhook Delivery");
      expect(resObj.executedNodes).toContain("Authorize Delivery Webhook");
      expect(resObj.executedNodes).toContain("Init Context & Claim TG Lock");
      expect(tgSends.length).toBe(1);
      expect(resendCalls.length).toBe(1);
      expect(resendCalls[0]!.body.to).toEqual(["obj@example.com"]);
      const evObj = resObj.lastOutput[0]!.json;
      assertValidInvoiceDeliveredEvent(evObj);
      expect(evObj.orderId).toBe(order1.order_id);

      // 2. JSON string body with lowercase header falling back to SETTLEMENT_SECRET
      const order2 = makePaidOrderInput({
        order_id: "ORD-208-WH-STR",
        invoice_number: "INV-RKB-2026-208STR",
        customer_email: "str@example.com",
        trace_id: "trace-208-wh-str",
      });
      await seedPaidOrderState(order2.order_id);
      const resStr = await executeWorkflowGraph(
        wf05,
        {
          headers: { "x-internal-secret": "fallback-settle-208" },
          body: JSON.stringify(order2),
        },
        "exec-wh-str-1",
        {
          ...env,
          envVars: {
            SETTLEMENT_SECRET: "fallback-settle-208",
            SMTP_FROM: "noreply@example.com",
          },
        },
      );
      expect(resStr.executedNodes).toContain("Init Context & Claim TG Lock");
      expect(tgSends.length).toBe(2);
      expect(resendCalls.length).toBe(2);
      expect(resendCalls[1]!.body.to).toEqual(["str@example.com"]);
      const evStr = resStr.lastOutput[0]!.json;
      assertValidInvoiceDeliveredEvent(evStr);
      expect(evStr.orderId).toBe(order2.order_id);
    });

    test("fails closed on non-PAID webhook payload and preserves Redis Init Audit correlation on Redis outage", async () => {
      const env: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        pdfWorkerPort,
        tgMockPort,
        resendPort,
        triggerMode: "webhook",
        envVars: {
          INTERNAL_WEBHOOK_SECRET: "internal-webhook-208",
        },
      };

      await seedPaidOrderState("ORD-208-WH-NONPAID", "PENDING_PAYMENT");
      const nonPaid = makePaidOrderInput({
        order_id: "ORD-208-WH-NONPAID",
        invoice_number: "INV-RKB-2026-208NP",
        order_status: "PENDING_PAYMENT",
        trace_id: "trace-208-wh-np",
      });
      const nonPaidRes = await executeWorkflowGraph(
        wf05,
        { headers: { "x-internal-secret": "internal-webhook-208" }, body: nonPaid },
        "exec-wh-nonpaid",
        env,
      );
      expect(nonPaidRes.executedNodes).toContain("Reject Non-PAID Order");
      expect(nonPaidRes.executedNodes).not.toContain("Init Context & Claim TG Lock");
      expect(nonPaidRes.lastOutput[0]!.json.code).toBe("RKB_ORDER_NOT_PAID");
      expect(pdfCalls.length).toBe(0);
      expect(tgSends.length).toBe(0);
      expect(resendCalls.length).toBe(0);

      // Redis down via webhook trigger -> Emit Redis Init Audit Error falls back to Authorize Delivery Webhook
      await seedPaidOrderState("ORD-208-WH-RERR");
      forceRedisDown = true;
      const rerrRes = await executeWorkflowGraph(
        wf05,
        {
          headers: { "x-internal-secret": "internal-webhook-208" },
          body: makePaidOrderInput({
            order_id: "ORD-208-WH-RERR",
            invoice_number: "INV-RKB-2026-208RERR",
            customer_email: "buyer@example.com",
            trace_id: "trace-208-wh-rerr",
          }),
        },
        "exec-wh-rerr",
        env,
      );
      forceRedisDown = false;
      expect(rerrRes.executedNodes).toContain("Emit Redis Init Audit Error");
      const auditOut = rerrRes.lastOutput[0]!.json;
      assertValidDeliveryAuditRecord(auditOut);
      expect(auditOut.traceId).toBe("trace-208-wh-rerr");
      expect(auditOut.orderId).toBe("ORD-208-WH-RERR");
      expect(auditOut.emailStatus).toBe("failed");
    });
  });

  describe("WF-04 & WF-05 shipping_address forwarding and rendering (RKB-124)", () => {
    const wf04 = wf04Raw as unknown as N8nWorkflow;

    test("WF-04 and WF-05 preserve active: false and <= 25 nodes", () => {
      expect(wf04.active).toBe(false);
      expect(wf04.nodes.length).toBeLessThanOrEqual(25);
      expect(wf05.active).toBe(false);
      expect(wf05.nodes.length).toBeLessThanOrEqual(25);
    });

    test("WF-04 forwards shipping_address from order:ORD-200:meta to WF-05, and WF-05 sends it to PDF Worker and HTML-escapes it in Resend email", async () => {
      const nowEpoch = Math.floor(Date.now() / 1000);
      const shippingAddr = "Jl. Argopuro No. 12 <RT 1 & 2>, Jember";
      await redisCommand(redisPort, [
        "SET",
        "pending_nominal:150200",
        JSON.stringify({
          order_id: "ORD-200",
          subtotal_idr: 150000,
          unique_code: 200,
          expires_at: nowEpoch + 1800,
        }),
      ]);
      await redisCommand(redisPort, ["SET", "order:ORD-200:status", "PENDING_PAYMENT"]);
      await redisCommand(redisPort, [
        "SET",
        "order:ORD-200:meta",
        JSON.stringify({
          invoice_number: "INV-RKB-2026-200",
          chat_id: 99123456,
          customer_name: "Budi Santoso",
          telegram_handle_or_id: "@budisantoso",
          customer_email: "budi@example.com",
          shipping_address: shippingAddr,
          items: [
            {
              sku: "SKU-1",
              description: "Argopuro Cikasur Natural 250g",
              qty: 2,
              unitPriceIdr: 75000,
              subtotalIdr: 150000,
            },
          ],
          subtotal_idr: 150000,
          unique_code: 200,
          grand_total_idr: 150200,
          trace_id: "trace-rkb-124-200",
        }),
      ]);

      const casNode = wf04.nodes.find((n) => n.id === "wf04-redis-cas");
      expect(casNode).toBeDefined();
      const casRunner = new AsyncFunction(
        "$input",
        "$",
        "$execution",
        "$env",
        "require",
        String(casNode!.parameters.jsCode ?? ""),
      );
      const casOut = await casRunner(
        {
          first: () => ({
            json: {
              settlement_ref_id: "QRIS-REF-200",
              amount_paid: 150200,
              received_at_epoch: nowEpoch,
              execution_id: "exec-wf04-200",
            },
          }),
          all: () => [],
        },
        createDataProxy(new Map()),
        { id: "exec-wf04-200" },
        { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort) },
        nodeRequire,
      );

      expect(casOut).toHaveLength(1);
      expect(casOut[0]!.json.outcome).toBe("paid");
      expect(casOut[0]!.json.shipping_address).toBe(shippingAddr);

      const dispatchNode = wf04.nodes.find((n) => n.id === "wf04-dispatch-wf05");
      expect(dispatchNode).toBeDefined();
      const wf04Outputs = new Map<string, WorkflowItem[]>([
        ["Execute Settlement Lua CAS", casOut],
      ]);
      const forwardedRaw = evalN8nExpr(
        dispatchNode!.parameters.jsonBody,
        casOut[0]!,
        wf04Outputs,
        "exec-wf04-200",
      );
      const forwarded = JSON.parse(String(forwardedRaw)) as Record<string, unknown>;
      expect(forwarded.shipping_address).toBe(shippingAddr);

      const res = await executeWorkflowGraph(
        wf05,
        {
          headers: { "x-internal-secret": "internal-webhook-124" },
          body: forwarded,
        },
        "exec-wf05-rkb124-200",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          pdfWorkerPort,
          tgMockPort,
          resendPort,
          triggerMode: "webhook",
          envVars: {
            INTERNAL_WEBHOOK_SECRET: "internal-webhook-124",
            SMTP_FROM: "noreply@example.com",
          },
        },
      );

      expect(pdfCalls).toHaveLength(1);
      expect(pdfCalls[0]!.status).toBe(200);
      expect(pdfCalls[0]!.body.shipping_address).toBe(shippingAddr);

      expect(resendCalls).toHaveLength(1);
      const emailHtml = resendCalls[0]!.body.html ?? "";
      expect(emailHtml).toContain("Jl. Argopuro No. 12 &lt;RT 1 &amp; 2&gt;, Jember");
      expect(emailHtml).not.toContain("<RT 1 & 2>");
      expect(emailHtml).not.toContain("undefined");

      const ev = res.lastOutput[0]!.json;
      assertValidInvoiceDeliveredEvent(ev);
      expect(ev.emailStatus).toBe("sent");
    });

    test("missing or empty shipping_address defaults cleanly without 'undefined' in PDF or email", async () => {
      const nowEpoch = Math.floor(Date.now() / 1000);
      await redisCommand(redisPort, [
        "SET",
        "pending_nominal:150201",
        JSON.stringify({
          order_id: "ORD-201",
          subtotal_idr: 150000,
          unique_code: 201,
          expires_at: nowEpoch + 1800,
        }),
      ]);
      await redisCommand(redisPort, ["SET", "order:ORD-201:status", "PENDING_PAYMENT"]);
      await redisCommand(redisPort, [
        "SET",
        "order:ORD-201:meta",
        JSON.stringify({
          invoice_number: "INV-RKB-2026-201",
          chat_id: 99123457,
          customer_name: "Siti Aminah",
          telegram_handle_or_id: "@sitiaminah",
          customer_email: "siti@example.com",
          items: [
            {
              sku: "SKU-1",
              description: "Argopuro Cikasur Natural 250g",
              qty: 2,
              unitPriceIdr: 75000,
              subtotalIdr: 150000,
            },
          ],
          subtotal_idr: 150000,
          unique_code: 201,
          grand_total_idr: 150201,
          trace_id: "trace-rkb-124-201",
        }),
      ]);

      const casNode = wf04.nodes.find((n) => n.id === "wf04-redis-cas");
      const casRunner = new AsyncFunction(
        "$input",
        "$",
        "$execution",
        "$env",
        "require",
        String(casNode!.parameters.jsCode ?? ""),
      );
      const casOut = await casRunner(
        {
          first: () => ({
            json: {
              settlement_ref_id: "QRIS-REF-201",
              amount_paid: 150201,
              received_at_epoch: nowEpoch,
              execution_id: "exec-wf04-201",
            },
          }),
          all: () => [],
        },
        createDataProxy(new Map()),
        { id: "exec-wf04-201" },
        { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort) },
        nodeRequire,
      );

      expect(casOut[0]!.json.shipping_address).toBe("");

      const dispatchNode = wf04.nodes.find((n) => n.id === "wf04-dispatch-wf05");
      const wf04Outputs = new Map<string, WorkflowItem[]>([
        ["Execute Settlement Lua CAS", casOut],
      ]);
      const forwarded = JSON.parse(
        String(
          evalN8nExpr(
            dispatchNode!.parameters.jsonBody,
            casOut[0]!,
            wf04Outputs,
            "exec-wf04-201",
          ),
        ),
      ) as Record<string, unknown>;
      expect(forwarded.shipping_address).toBe("");

      await executeWorkflowGraph(
        wf05,
        {
          headers: { "x-internal-secret": "internal-webhook-124" },
          body: forwarded,
        },
        "exec-wf05-rkb124-201",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          pdfWorkerPort,
          tgMockPort,
          resendPort,
          triggerMode: "webhook",
          envVars: {
            INTERNAL_WEBHOOK_SECRET: "internal-webhook-124",
            SMTP_FROM: "noreply@example.com",
          },
        },
      );

      expect(pdfCalls).toHaveLength(1);
      expect(pdfCalls[0]!.status).toBe(200);
      expect(pdfCalls[0]!.body.shipping_address).toBe("");

      expect(resendCalls).toHaveLength(1);
      const emailHtml = resendCalls[0]!.body.html ?? "";
      expect(emailHtml).not.toContain("undefined");
      expect(emailHtml).not.toContain("Alamat Pengiriman:");
    });
  });

  describe("Optional grind_size propagation (TKT-026)", () => {
    test("forwards non-empty grind_size in pdfPayload and renders HTML-escaped item/grind summary in tgCaption and emailHtml", async () => {
      await seedPaidOrderState("ORD-GRIND-001");
      const env: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        pdfWorkerPort,
        tgMockPort,
        resendPort,
        envVars: {
          SMTP_FROM: "noreply@example.com",
        },
      };

      await executeWorkflowGraph(
        wf05,
        makePaidOrderInput({
          order_id: "ORD-GRIND-001",
          invoice_number: "INV-RKB-2026-GRIND-001",
          customer_email: "buyer@example.com",
          items: [
            {
              sku: "SKU-1",
              description: "Argopuro <Natural> 250g",
              qty: 2,
              unitPriceIdr: 75000,
              subtotalIdr: 150000,
              grind_size: "Giling Sedang",
            },
            {
              sku: "SKU-2",
              description: "Biji & Bubuk 500g",
              qty: 1,
              unitPriceIdr: 120000,
              subtotalIdr: 120000,
              grind_size: "Giling <Halus> & Ekstra",
            },
          ],
          subtotal_idr: 270000,
          grand_total_idr: 270123,
        }),
        "exec-wf05-grind-001",
        env,
      );

      expect(pdfCalls).toHaveLength(1);
      expect(pdfCalls[0]!.status).toBe(200);
      const pdfItems = pdfCalls[0]!.body.items as Array<Record<string, unknown>>;
      expect(pdfItems).toHaveLength(2);
      expect(pdfItems[0]!.grind_size).toBe("Giling Sedang");
      expect(pdfItems[1]!.grind_size).toBe("Giling <Halus> & Ekstra");

      expect(tgSends).toHaveLength(1);
      const caption = tgSends[0]!.caption;
      expect(caption).toContain("Argopuro &lt;Natural&gt; 250g [Giling Sedang]");
      expect(caption).toContain("Biji &amp; Bubuk 500g [Giling &lt;Halus&gt; &amp; Ekstra]");
      expect(caption).not.toContain("<Natural>");
      expect(caption).not.toContain("<Halus>");

      expect(resendCalls).toHaveLength(1);
      const emailHtml = resendCalls[0]!.body.html ?? "";
      expect(emailHtml).toContain("Argopuro &lt;Natural&gt; 250g [Giling Sedang]");
      expect(emailHtml).toContain("Biji &amp; Bubuk 500g [Giling &lt;Halus&gt; &amp; Ekstra]");
      expect(emailHtml).not.toContain("<Natural>");
      expect(emailHtml).not.toContain("<Halus>");
    });

    test("omits grind_size key from pdfPayload.items for legacy orders without grind_size or with empty/null grind_size", async () => {
      await seedPaidOrderState("ORD-GRIND-LEGACY");
      const env: WorkflowRunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        pdfWorkerPort,
        tgMockPort,
        resendPort,
        envVars: {
          SMTP_FROM: "noreply@example.com",
        },
      };

      await executeWorkflowGraph(
        wf05,
        makePaidOrderInput({
          order_id: "ORD-GRIND-LEGACY",
          invoice_number: "INV-RKB-2026-GRIND-LEGACY",
          customer_email: "legacy@example.com",
          items: [
            {
              sku: "SKU-1",
              description: "Argopuro Cikasur Natural 250g",
              qty: 1,
              unitPriceIdr: 75000,
              subtotalIdr: 75000,
            },
            {
              sku: "SKU-2",
              description: "Argopuro Washed 250g",
              qty: 1,
              unitPriceIdr: 75000,
              subtotalIdr: 75000,
              grind_size: "   ",
            },
            {
              sku: "SKU-3",
              description: "Argopuro Honey 250g",
              qty: 1,
              unitPriceIdr: 75000,
              subtotalIdr: 75000,
              grind_size: null,
            },
          ],
          subtotal_idr: 225000,
          grand_total_idr: 225123,
        }),
        "exec-wf05-grind-legacy",
        env,
      );

      expect(pdfCalls).toHaveLength(1);
      expect(pdfCalls[0]!.status).toBe(200);
      const pdfItems = pdfCalls[0]!.body.items as Array<Record<string, unknown>>;
      expect(pdfItems).toHaveLength(3);
      for (const item of pdfItems) {
        expect(Object.hasOwn(item, "grind_size")).toBe(false);
      }

      expect(tgSends).toHaveLength(1);
      expect(tgSends[0]!.caption).toContain("Argopuro Cikasur Natural 250g");
      expect(tgSends[0]!.caption).not.toContain("[]");

      expect(resendCalls).toHaveLength(1);
      const emailHtml = resendCalls[0]!.body.html ?? "";
      expect(emailHtml).toContain("Argopuro Cikasur Natural 250g");
      expect(emailHtml).not.toContain("[]");
    });
  });
});

describe("WF-05 pre-prod parameterization (RKB-24)", () => {
  const wf05 = wf05Raw as unknown as N8nWorkflow;

  test("preserves active: false and 24 nodes (<= 25)", () => {
    expect(wf05.active).toBe(false);
    expect(wf05.nodes.length).toBe(24);
    expect(wf05.nodes.length).toBeLessThanOrEqual(25);
  });

  test("wf05-fetch-pdf parameterizes and normalizes PDF_WORKER_URL and INVOICE_API_SECRET with no literal secret", () => {
    const node = wf05.nodes.find((n) => n.id === "wf05-fetch-pdf");
    expect(node).toBeDefined();
    expect(node!.parameters.url).toBe(
      "={{ ($env.PDF_WORKER_URL || 'http://rkb-pdf-worker:8787').replace(/\\/+$/, '').replace(/\\/invoice\\/generate$/, '') + '/invoice/generate' }}",
    );
    const expr = String(node!.parameters.url).slice(3, -2).trim();
    const evalUrl = (val?: string) =>
      new Function("$env", `return (${expr});`)({ PDF_WORKER_URL: val }) as string;
    expect(evalUrl(undefined)).toBe("http://rkb-pdf-worker:8787/invoice/generate");
    expect(evalUrl("https://pdf.rkb.example.com")).toBe(
      "https://pdf.rkb.example.com/invoice/generate",
    );
    expect(evalUrl("https://pdf.rkb.example.com/")).toBe(
      "https://pdf.rkb.example.com/invoice/generate",
    );
    expect(evalUrl("https://pdf.rkb.example.com/invoice/generate")).toBe(
      "https://pdf.rkb.example.com/invoice/generate",
    );
    expect(evalUrl("https://pdf.rkb.example.com/invoice/generate/")).toBe(
      "https://pdf.rkb.example.com/invoice/generate",
    );
    const headers =
      (node!.parameters.headerParameters as {
        parameters?: Array<{ name: string; value: string }>;
      })?.parameters ?? [];
    const authHeader = headers.find((h) => h.name === "Authorization");
    expect(authHeader?.value).toBe("={{ 'Bearer ' + $env.INVOICE_API_SECRET }}");
    expect(JSON.stringify(node)).not.toContain("RKB_INVOICE_API_SECRET");
  });

  test("wf05-send-tg parameterizes TELEGRAM_API_BASE and TELEGRAM_BOT_TOKEN with no literal bot token", () => {
    const node = wf05.nodes.find((n) => n.id === "wf05-send-tg");
    expect(node).toBeDefined();
    expect(node!.parameters.url).toBe(
      "={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/sendDocument' }}",
    );
    expect(JSON.stringify(node)).not.toContain("botRKB_TELEGRAM_BOT_TOKEN");
  });

  test("wf05-send-resend parameterizes SMTP_API_URL and SMTP_API_KEY with no literal secret", () => {
    const node = wf05.nodes.find((n) => n.id === "wf05-send-resend");
    expect(node).toBeDefined();
    expect(node!.parameters.url).toBe(
      "={{ $env.SMTP_API_URL || 'https://api.resend.com/emails' }}",
    );
    const headers =
      (node!.parameters.headerParameters as {
        parameters?: Array<{ name: string; value: string }>;
      })?.parameters ?? [];
    const authHeader = headers.find((h) => h.name === "Authorization");
    expect(authHeader?.value).toBe("={{ 'Bearer ' + $env.SMTP_API_KEY }}");
    expect(JSON.stringify(node)).not.toContain("RKB_SMTP_API_KEY");
  });

  test("all 4 Redis TCP Code nodes parameterize REDIS_HOST and REDIS_PORT with dev fallbacks", () => {
    const redisNodeIds = [
      "wf05-init-claim-tg",
      "wf05-release-tg-err",
      "wf05-record-tg-claim-smtp",
      "wf05-handle-smtp-err",
    ];
    for (const id of redisNodeIds) {
      const node = wf05.nodes.find((n) => n.id === id);
      expect(node).toBeDefined();
      const jsCode = String(node!.parameters.jsCode ?? "");
      expect(jsCode).toContain("$env.REDIS_HOST || 'rkb-redis'");
      expect(jsCode).toContain("Number($env.REDIS_PORT || 6379)");
    }
  });
});

describe("WF-05 Emit INVOICE_DELIVERED Event safe context resolution (RKB-LIVE-110)", () => {
  const wf05 = wf05Raw as unknown as N8nWorkflow;

  test("RKB-LIVE-110: Emit INVOICE_DELIVERED Event resolves upstream context even when Record TG & Claim SMTP isExecuted is falsy", async () => {
    const node = wf05.nodes.find((n) => n.id === "wf05-emit-delivered");
    expect(node).toBeDefined();
    const jsCode = String(node!.parameters.jsCode ?? "");

    const nodeOutputs = new Map<string, WorkflowItem[]>([
      [
        "Prepare Binary PDF Attachment",
        [
          {
            json: {
              traceId: "tr-110",
              orderId: "ORD-110",
              invoiceNumber: "INV-110",
              telegramMessageId: 42,
            },
          },
        ],
      ],
    ]);

    const baseProxy = createDataProxy(nodeOutputs);
    const $ = (nodeName: string) => {
      if (nodeName === "Record TG & Claim SMTP") {
        return {
          isExecuted: false,
          first: () => {
            throw new Error("ExpressionError: Node 'Record TG & Claim SMTP' hasn't been executed");
          },
          get item(): WorkflowItem {
            throw new Error("ExpressionError: Node 'Record TG & Claim SMTP' hasn't been executed");
          },
          all: () => {
            throw new Error("ExpressionError: Node 'Record TG & Claim SMTP' hasn't been executed");
          },
        };
      }
      return baseProxy(nodeName);
    };

    const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
    const out = await runner(
      {
        first: () => ({ json: { id: "re_123" } }),
        all: () => [{ json: { id: "re_123" } }],
      },
      $,
      { id: "exec-live-110" },
      {},
      nodeRequire,
    );

    expect(out).toHaveLength(1);
    const payload = out[0]!.json;
    expect(payload.traceId).toBe("tr-110");
    expect(payload.orderId).toBe("ORD-110");
    expect(payload.invoiceNumber).toBe("INV-110");
    expect(payload.telegramMessageId).toBe(42);
    expect(JSON.stringify(payload)).not.toContain("undefined");
  });

  test("RKB-LIVE-110: Emit INVOICE_DELIVERED Event falls back to Webhook Delivery JSON body and defaults telegramMessageId to 0", async () => {
    const node = wf05.nodes.find((n) => n.id === "wf05-emit-delivered");
    expect(node).toBeDefined();
    const jsCode = String(node!.parameters.jsCode ?? "");

    const nodeOutputs = new Map<string, WorkflowItem[]>([
      [
        "Webhook Delivery",
        [
          {
            json: {
              body: JSON.stringify({
                trace_id: "tr-wh-110",
                order_id: "ORD-WH-110",
                invoice_number: "INV-WH-110",
              }),
            },
          },
        ],
      ],
    ]);

    const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
    const out = await runner(
      {
        first: () => ({ json: { id: "re_wh_110" } }),
        all: () => [{ json: { id: "re_wh_110" } }],
      },
      createDataProxy(nodeOutputs),
      { id: "exec-wh-live-110" },
      {},
      nodeRequire,
    );

    expect(out).toHaveLength(1);
    const payload = out[0]!.json;
    expect(payload.traceId).toBe("tr-wh-110");
    expect(payload.orderId).toBe("ORD-WH-110");
    expect(payload.invoiceNumber).toBe("INV-WH-110");
    expect(payload.telegramMessageId).toBe(0);
    expect(Number.isFinite(payload.telegramMessageId)).toBe(true);
    expect(JSON.stringify(payload)).not.toContain("undefined");
  });
});
