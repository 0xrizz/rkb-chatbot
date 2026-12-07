import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";

const nodeRequire = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF01_PATH = path.join(REPO_ROOT, "workflows", "wf01-ingress.json");
const WF02_PATH = path.join(REPO_ROOT, "workflows", "wf02-intake.json");
const VALID_SECRET = "RKB_TELEGRAM_WEBHOOK_SECRET";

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

interface RecordedTelegramCall {
  endpoint: string;
  payload: Record<string, unknown>;
  receivedAtMs: number;
}

interface RecordedHermesCall {
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Minimal RESP2 TCP Client for Test Setup & Assertions
// ---------------------------------------------------------------------------

function encodeResp(args: readonly (string | number)[]): Buffer {
  const chunks: string[] = [`*${args.length}\r\n`];
  for (const arg of args) {
    const str = String(arg);
    chunks.push(`$${Buffer.byteLength(str, "utf8")}\r\n${str}\r\n`);
  }
  return Buffer.from(chunks.join(""), "utf8");
}

function parseRespReply(buf: Buffer): { done: boolean; value?: unknown; error?: Error } {
  const lineEnd = buf.indexOf("\r\n");
  if (lineEnd === -1) return { done: false };
  const header = buf.subarray(0, lineEnd).toString("utf8");
  const prefix = header[0];
  const rest = header.slice(1);
  if (prefix === "+") return { done: true, value: rest };
  if (prefix === "-") return { done: true, error: new Error(rest) };
  if (prefix === ":") return { done: true, value: Number(rest) };
  if (prefix === "$") {
    const len = Number(rest);
    if (len === -1) return { done: true, value: null };
    const bodyStart = lineEnd + 2;
    const bodyEnd = bodyStart + len;
    if (buf.length < bodyEnd + 2) return { done: false };
    return { done: true, value: buf.subarray(bodyStart, bodyEnd).toString("utf8") };
  }
  if (prefix === "*") {
    const count = Number(rest);
    if (count === -1) return { done: true, value: null };
    let offset = lineEnd + 2;
    const items: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const sub = parseRespReply(buf.subarray(offset));
      if (!sub.done) return { done: false };
      if (sub.error) return { done: true, error: sub.error };
      items.push(sub.value);
      const nextHeaderEnd = buf.indexOf("\r\n", offset);
      const itemHeader = buf.subarray(offset, nextHeaderEnd).toString("utf8");
      if (itemHeader[0] === "$" && Number(itemHeader.slice(1)) >= 0) {
        offset = nextHeaderEnd + 2 + Number(itemHeader.slice(1)) + 2;
      } else {
        offset = nextHeaderEnd + 2;
      }
    }
    return { done: true, value: items };
  }
  return { done: true, error: new Error(`Unsupported RESP prefix: ${prefix}`) };
}

function redisCommand(
  port: number,
  args: readonly (string | number)[],
  timeoutMs = 1500,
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
      const parsed = parseRespReply(acc);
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
// Workflow Graph Executor (Runs real JS/RESP, If, HTTP & ExecuteWorkflow nodes)
// ---------------------------------------------------------------------------

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

function createTaskRunnerHelpers() {
  return {
    httpRequest: async (opts: {
      method?: string;
      url: string;
      headers?: Record<string, string>;
      body?: unknown;
      json?: boolean;
      timeout?: number;
      returnFullResponse?: boolean;
      ignoreHttpStatusErrors?: boolean;
    }) => {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      let bodyPayload: string | undefined;
      if (opts.body !== undefined) {
        if (typeof opts.body === "string") {
          bodyPayload = opts.body;
        } else {
          bodyPayload = JSON.stringify(opts.body);
          if (opts.json !== false && !headers["Content-Type"] && !headers["content-type"]) {
            headers["Content-Type"] = "application/json";
          }
        }
      }
      const res = await fetch(opts.url, {
        method: opts.method ?? "GET",
        headers,
        body: bodyPayload,
        signal: opts.timeout ? AbortSignal.timeout(opts.timeout) : undefined,
      });
      const text = await res.text();
      let parsedBody: unknown = text;
      try {
        parsedBody = JSON.parse(text);
      } catch {
        // leave as plain text when response is not JSON
      }
      if (!opts.ignoreHttpStatusErrors && !res.ok) {
        throw new Error(`Request failed with status code ${res.status}`);
      }
      if (opts.returnFullResponse) {
        return {
          statusCode: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          body: parsedBody,
        };
      }
      return parsedBody;
    },
  };
}

function evalN8nExpr(
  rawExpr: unknown,
  currentJson: Record<string, unknown>,
  nodeOutputs: Map<string, Array<{ json: Record<string, unknown> }>>,
  executionId: string,
  envVars: Record<string, string | undefined> = {},
): unknown {
  if (typeof rawExpr !== "string" || !rawExpr.startsWith("={{")) {
    return rawExpr;
  }
  const inner = rawExpr.slice(3, -2).trim();
  const $ = (nodeName: string) => ({
    first: () => nodeOutputs.get(nodeName)?.[0] ?? { json: {} },
    all: () => nodeOutputs.get(nodeName) ?? [],
  });
  const fn = new Function("$json", "$", "$execution", "$env", `return (${inner});`) as (
    j: Record<string, unknown>,
    ref: typeof $,
    exec: { id: string },
    envObj: Record<string, string | undefined>,
  ) => unknown;
  return fn(currentJson, $, { id: executionId }, envVars);
}

interface N8nConditionGroup {
  combinator?: string;
  conditions: Array<{
    leftValue: unknown;
    rightValue: unknown;
    operator: { type: string; operation: string };
  }>;
}

function evalConditionGroup(
  condGroup: N8nConditionGroup,
  currentJson: Record<string, unknown>,
  nodeOutputs: Map<string, Array<{ json: Record<string, unknown> }>>,
  executionId: string,
  envVars: Record<string, string | undefined> = {},
): boolean {
  const results = condGroup.conditions.map((cond) => {
    const left = evalN8nExpr(cond.leftValue, currentJson, nodeOutputs, executionId, envVars);
    const right = evalN8nExpr(cond.rightValue, currentJson, nodeOutputs, executionId, envVars);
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

function evalIfCondition(
  node: N8nNode,
  currentJson: Record<string, unknown>,
  nodeOutputs: Map<string, Array<{ json: Record<string, unknown> }>>,
  executionId: string,
  envVars: Record<string, string | undefined> = {},
): boolean {
  return evalConditionGroup(
    node.parameters.conditions as N8nConditionGroup,
    currentJson,
    nodeOutputs,
    executionId,
    envVars,
  );
}

interface RunEnv {
  redisPort: number;
  isRedisDown: () => boolean;
  hermesPort: number;
  tgMockPort: number;
  wf04Port?: number;
  wf07Calls?: Array<Record<string, unknown>>;
  envVars?: Record<string, string | undefined>;
  wf02: N8nWorkflow;
  backgroundTasks: Promise<void>[];
}

async function executeWorkflowGraph(
  wf: N8nWorkflow,
  startNodeName: string,
  initialJson: Record<string, unknown>,
  executionId: string,
  env: RunEnv,
): Promise<{
  response?: { status: number; body: Record<string, unknown>; elapsedMs: number };
  wf02Invoked: boolean;
}> {
  const startedAt = performance.now();
  const resolvedEnvVars: Record<string, string | undefined> = {
    TELEGRAM_WEBHOOK_SECRET: VALID_SECRET,
    ...env.envVars,
  };
  const nodesByName = new Map(wf.nodes.map((n) => [n.name, n]));
  const nodeOutputs = new Map<string, Array<{ json: Record<string, unknown> }>>();
  let response: { status: number; body: Record<string, unknown>; elapsedMs: number } | undefined;
  let wf02Invoked = false;

  const queue: Array<{ nodeName: string; items: Array<{ json: Record<string, unknown> }> }> = [
    { nodeName: startNodeName, items: [{ json: initialJson }] },
  ];

  while (queue.length > 0) {
    const step = queue.shift()!;
    const node = nodesByName.get(step.nodeName);
    if (!node) throw new Error(`Missing node: ${step.nodeName}`);

    const currentJson = step.items[0]?.json ?? {};
    const conns = wf.connections[node.name]?.main ?? [];

    if (node.type === "n8n-nodes-base.webhook" || node.type === "n8n-nodes-base.executeWorkflowTrigger") {
      nodeOutputs.set(node.name, step.items);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.if") {
      nodeOutputs.set(node.name, step.items);
      const passed = evalIfCondition(node, currentJson, nodeOutputs, executionId, resolvedEnvVars);
      const branch = passed ? (conns[0] ?? []) : (conns[1] ?? []);
      for (const target of branch) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.switch") {
      nodeOutputs.set(node.name, step.items);
      const rules =
        (
          node.parameters.rules as {
            values?: Array<{ conditions: N8nConditionGroup }>;
          }
        )?.values ?? [];
      const opts = (node.parameters.options ?? {}) as { fallbackOutput?: string };
      let matchedIndex = -1;
      for (let i = 0; i < rules.length; i++) {
        if (
          evalConditionGroup(
            rules[i]!.conditions,
            currentJson,
            nodeOutputs,
            executionId,
            resolvedEnvVars,
          )
        ) {
          matchedIndex = i;
          break;
        }
      }
      const targetIndex =
        matchedIndex >= 0 ? matchedIndex : opts.fallbackOutput === "extra" ? rules.length : -1;
      const branch = targetIndex >= 0 ? (conns[targetIndex] ?? []) : [];
      for (const target of branch) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.respondToWebhook") {
      const opts = (node.parameters.options ?? {}) as { responseCode?: number };
      const body = evalN8nExpr(
        node.parameters.responseBody,
        currentJson,
        nodeOutputs,
        executionId,
        resolvedEnvVars,
      ) as Record<string, unknown>;
      if (!response) {
        response = {
          status: opts.responseCode ?? 200,
          body,
          elapsedMs: performance.now() - startedAt,
        };
      }
      nodeOutputs.set(node.name, step.items);
      for (const target of conns[0] ?? []) {
        queue.push({ nodeName: target.node, items: step.items });
      }
      continue;
    }

    if (node.type === "n8n-nodes-base.executeWorkflow") {
      const wfIdExpr = String(
        (node.parameters.workflowId as { value?: unknown } | undefined)?.value ?? "",
      );
      const isWf02Dispatch =
        node.id === "wf01-dispatch-wf02" || wfIdExpr.includes("WF02_INTAKE_WORKFLOW_ID");
      const wfInputs = node.parameters.workflowInputs as {
        value?: Record<string, unknown>;
      };
      const subInput: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(wfInputs.value ?? {})) {
        subInput[k] = evalN8nExpr(v, currentJson, nodeOutputs, executionId, resolvedEnvVars);
      }
      if (isWf02Dispatch) {
        wf02Invoked = true;
        const opts = (node.parameters.options ?? {}) as { waitForSubWorkflow?: boolean };
        const triggerName = env.wf02.nodes.find(
          (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
        )?.name;
        if (!triggerName) throw new Error("WF-02 missing executeWorkflowTrigger");
        const subPromise = executeWorkflowGraph(
          env.wf02,
          triggerName,
          subInput,
          `${executionId}-sub`,
          env,
        ).then(() => undefined);
        if (opts.waitForSubWorkflow === false) {
          env.backgroundTasks.push(subPromise);
        } else {
          await subPromise;
        }
      } else {
        env.wf07Calls?.push(subInput);
      }
      nodeOutputs.set(node.name, step.items);
      continue;
    }

    if (node.type === "n8n-nodes-base.code") {
      const jsCode = String(node.parameters.jsCode ?? "");
      const $input = {
        first: () => step.items[0] ?? { json: {} },
        all: () => step.items,
      };
      const $ = (refName: string) => ({
        first: () => nodeOutputs.get(refName)?.[0] ?? { json: {} },
        all: () => nodeOutputs.get(refName) ?? [],
      });
      const nodeSandboxRequire = (spec: string): unknown => {
        if (spec === "node:net" || spec === "net") {
          return {
            ...net,
            createConnection: (opts: net.NetConnectOpts, cb?: () => void) => {
              const expectedHost = env.envVars?.REDIS_HOST || "rkb-redis";
              const expectedPort = Number(env.envVars?.REDIS_PORT || 6379);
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
                return net.createConnection({ ...opts, host: "127.0.0.1", port: env.redisPort }, cb);
              }
              return net.createConnection(opts, cb);
            },
          };
        }
        return nodeRequire(spec);
      };
      try {
        const runner = new AsyncFunction(
          "$input",
          "$",
          "$execution",
          "$env",
          "require",
          "fetch",
          "AbortSignal",
          jsCode,
        );
        const outItems = await runner.call(
          { helpers: createTaskRunnerHelpers() },
          $input,
          $,
          { id: executionId },
          resolvedEnvVars,
          nodeSandboxRequire,
          undefined,
          undefined,
        );
        nodeOutputs.set(node.name, outItems);
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: outItems });
        }
      } catch (err) {
        if (node.onError === "continueRegularOutput") {
          const errItems = [
            {
              json: {
                ...currentJson,
                error: {
                  name: err instanceof Error ? err.name : "Error",
                  message: err instanceof Error ? err.message : String(err),
                },
              },
            },
          ];
          nodeOutputs.set(node.name, errItems);
          for (const target of conns[0] ?? []) {
            queue.push({ nodeName: target.node, items: errItems });
          }
          continue;
        }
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

    if (node.type === "n8n-nodes-base.httpRequest") {
      const envVars = resolvedEnvVars;
      const rawUrl = String(
        evalN8nExpr(node.parameters.url, currentJson, nodeOutputs, executionId, envVars),
      );
      let targetUrl = rawUrl;
      if (rawUrl.startsWith("http://hermes:8642")) {
        targetUrl = rawUrl.replace("http://hermes:8642", `http://127.0.0.1:${env.hermesPort}`);
      } else if (rawUrl.startsWith("http://tg-mock:8081")) {
        targetUrl = rawUrl.replace("http://tg-mock:8081", `http://127.0.0.1:${env.tgMockPort}`);
      } else if (
        env.wf04Port &&
        rawUrl.startsWith("http://127.0.0.1:5678/webhook/settlement-matching")
      ) {
        targetUrl = rawUrl.replace("http://127.0.0.1:5678", `http://127.0.0.1:${env.wf04Port}`);
      } else if (
        rawUrl.startsWith(`http://127.0.0.1:${env.hermesPort}`) ||
        rawUrl.startsWith(`http://127.0.0.1:${env.tgMockPort}`) ||
        (env.wf04Port && rawUrl.startsWith(`http://127.0.0.1:${env.wf04Port}`))
      ) {
        targetUrl = rawUrl;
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
        const val = evalN8nExpr(h.value, currentJson, nodeOutputs, executionId, envVars);
        if (val !== undefined && val !== null && String(val) !== "") {
          headers[h.name] = String(val);
        }
      }

      let bodyStr: string | undefined;
      if (node.parameters.sendBody) {
        const evaluated = evalN8nExpr(
          node.parameters.jsonBody,
          currentJson,
          nodeOutputs,
          executionId,
          envVars,
        );
        bodyStr = typeof evaluated === "string" ? evaluated : JSON.stringify(evaluated);
        if (!headers["Content-Type"]) {
          headers["Content-Type"] = "application/json";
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

      try {
        const res = await fetch(targetUrl, {
          method,
          headers,
          body: bodyStr,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const textBody = await res.text();
        let parsedBody: unknown = textBody;
        if (respCfg.responseFormat !== "text") {
          try {
            parsedBody = JSON.parse(textBody);
          } catch {
            if (respCfg.responseFormat === "json") {
              throw new Error(`Invalid JSON from ${rawUrl}`);
            }
          }
        }
        if (!res.ok && !respCfg.neverError) {
          throw new Error(`HTTP ${res.status}: ${textBody}`);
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
        const outItems = [{ json: outJson }];
        nodeOutputs.set(node.name, outItems);
        for (const target of conns[0] ?? []) {
          queue.push({ nodeName: target.node, items: outItems });
        }
      } catch (err) {
        if (node.onError === "continueRegularOutput") {
          const errItems = [
            {
              json: {
                ...currentJson,
                error: {
                  name: err instanceof Error ? err.name : "Error",
                  message: err instanceof Error ? err.message : String(err),
                },
              },
            },
          ];
          nodeOutputs.set(node.name, errItems);
          for (const target of conns[0] ?? []) {
            queue.push({ nodeName: target.node, items: errItems });
          }
          continue;
        }
        if (node.onError !== "continueErrorOutput") throw err;
        const errItems = [
          {
            json: {
              ...currentJson,
              error: {
                name: err instanceof Error ? err.name : "Error",
                message: err instanceof Error ? err.message : String(err),
              },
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

    throw new Error(`Unhandled node type in harness: ${node.type}`);
  }

  return { response, wf02Invoked };
}

// ---------------------------------------------------------------------------
// Test Suite Setup: Ephemeral Redis + Hermes HTTP Stub + tg-mock HTTP Stub
// ---------------------------------------------------------------------------

describe("WF-01 & WF-02 Conversational Intake, Pola A Fast-ACK & Dev 3-Tier CB", () => {
  let redisProc: Subprocess | null = null;
  let redisTmpDir = "";
  let redisPort = 0;
  let forceRedisDown = false;

  let hermesServer: http.Server;
  let hermesPort = 0;
  let hermesCalls: RecordedHermesCall[] = [];
  let hermesHandler: (
    reqBody: Record<string, unknown>,
    res: http.ServerResponse,
  ) => void | Promise<void>;

  let tgServer: http.Server;
  let tgMockPort = 0;
  let tgCalls: RecordedTelegramCall[] = [];
  let tgTypingCalls: RecordedTelegramCall[] = [];
  let simulateStaleCallback = false;

  let wf01: N8nWorkflow;
  let wf02: N8nWorkflow;

  async function cleanupResources(): Promise<void> {
    if (hermesServer) {
      await new Promise<void>((resolve) => hermesServer.close(() => resolve()));
    }
    if (tgServer) {
      await new Promise<void>((resolve) => tgServer.close(() => resolve()));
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
  }

  beforeAll(async () => {
    try {
      redisTmpDir = mkdtempSync(path.join(tmpdir(), "rkb-intake-redis-"));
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

      hermesServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          hermesCalls.push({ headers: req.headers, body: parsed });
          await hermesHandler(parsed, res);
        });
      });
      await new Promise<void>((resolve) => hermesServer.listen(0, "127.0.0.1", resolve));
      hermesPort = (hermesServer.address() as net.AddressInfo).port;

      tgServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          const endpoint = req.url ?? "";
          if (endpoint.endsWith("/sendChatAction")) {
            tgTypingCalls.push({ endpoint, payload, receivedAtMs: performance.now() });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: true }));
            return;
          }
          tgCalls.push({ endpoint, payload, receivedAtMs: performance.now() });

          if (endpoint.endsWith("/answerCallbackQuery") && simulateStaleCallback) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error_code: 400,
                description:
                  "Bad Request: query is too old and response timeout expired or query ID is invalid",
              }),
            );
            return;
          }

          if (endpoint.endsWith("/sendMessage")) {
            if (payload.parse_mode !== "HTML") {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, description: "parse_mode must be HTML" }));
              return;
            }
            const kb = (
              payload.reply_markup as {
                inline_keyboard?: Array<Array<{ callback_data?: string }>>;
              }
            )?.inline_keyboard;
            if (kb) {
              for (const row of kb) {
                for (const btn of row) {
                  if (btn.callback_data && Buffer.byteLength(btn.callback_data, "utf8") > 64) {
                    res.writeHead(400, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ ok: false, description: "BUTTON_DATA_INVALID" }));
                    return;
                  }
                }
              }
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { message_id: tgCalls.length } }));
        });
      });
      await new Promise<void>((resolve) => tgServer.listen(0, "127.0.0.1", resolve));
      tgMockPort = (tgServer.address() as net.AddressInfo).port;

      wf01 = JSON.parse(readFileSync(WF01_PATH, "utf8")) as N8nWorkflow;
      wf02 = JSON.parse(readFileSync(WF02_PATH, "utf8")) as N8nWorkflow;
    } catch (err) {
      await cleanupResources();
      throw err;
    }
  });

  afterAll(async () => {
    await cleanupResources();
  });

  beforeEach(async () => {
    forceRedisDown = false;
    simulateStaleCallback = false;
    hermesCalls = [];
    tgCalls = [];
    tgTypingCalls = [];
    await redisCommand(redisPort, ["FLUSHALL"]);
    hermesHandler = (_reqBody, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Siap Kak! Kopi Argopuro Cikasur 200g tersedia & cocok untuk V60.",
              },
            },
          ],
        }),
      );
    };
  });

  test("WF-01 and WF-02 pass n8n-mcp WorkflowValidator (runtime & strict) and structural invariants", async () => {
    for (const [label, wf, wfPath] of [
      ["wf01", wf01, WF01_PATH],
      ["wf02", wf02, WF02_PATH],
    ] as const) {
      expect(wf.active).toBe(false);
      expect(wf.nodes.length).toBeLessThanOrEqual(25);
      expect(wf.instanceId).toBeUndefined();

      const serialized = JSON.stringify(wf);
      expect(serialized.includes("$env")).toBe(true);
      expect(serialized.includes("$vars")).toBe(false);
      expect(serialized.includes("app_internal")).toBe(false);

      for (const node of wf.nodes) {
        expect((node as unknown as { instanceId?: unknown }).instanceId).toBeUndefined();
        if (node.onError === "continueErrorOutput") {
          const errTargets = wf.connections[node.name]?.main?.[1] ?? [];
          expect(errTargets.length).toBeGreaterThanOrEqual(1);
        }
      }

      const validation = await validateWithN8nMcp(wfPath);
      expect(validation.runtime.valid, `${label} runtime errors`).toBe(true);
      expect(validation.runtime.errors).toEqual([]);
      expect(validation.strict.valid, `${label} strict errors`).toBe(true);
      expect(validation.strict.errors).toEqual([]);
    }

    const webhookNode = wf01.nodes.find((n) => n.type === "n8n-nodes-base.webhook")!;
    expect(webhookNode.parameters.httpMethod).toBe("POST");
    expect(webhookNode.parameters.path).toBe("tg");
    expect(webhookNode.parameters.responseMode).toBe("responseNode");
    expect((webhookNode.parameters.options as { rawBody?: boolean }).rawBody).toBe(true);

    const execNode = wf01.nodes.find((n) => n.type === "n8n-nodes-base.executeWorkflow")!;
    expect((execNode.parameters.options as { waitForSubWorkflow?: boolean }).waitForSubWorkflow).toBe(
      true,
    );

    const triggerNode = wf02.nodes.find((n) => n.type === "n8n-nodes-base.executeWorkflowTrigger")!;
    expect(triggerNode.parameters.inputSource).toBe("workflowInputs");

    const hermesNode = wf02.nodes.find((n) => n.name === "Call Hermes Coprocessor")!;
    expect(hermesNode.parameters.url).toBe(
      "={{ ($env.HERMES_BASE_URL || 'http://hermes:8642') + '/v1/chat/completions' }}",
    );
    expect(hermesNode.maxTries).toBe(1);
    expect(hermesNode.onError).toBe("continueErrorOutput");
    const hermesOpts = hermesNode.parameters.options as {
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
    expect(hermesOpts.timeout).toBe(45000);
    expect(hermesOpts.response?.response?.fullResponse).toBe(true);
    expect(hermesOpts.response?.response?.neverError).toBe(true);
    expect(hermesOpts.response?.response?.responseFormat).toBe("text");
    expect(hermesOpts.response?.response?.outputPropertyName).toBe("body");

    // Verify Answer Callback Query runs immediately after trigger, then routes via Is Admin Settle Cmd?
    const triggerTargets = wf02.connections[triggerNode.name]?.main?.[0]?.map((t) => t.node) ?? [];
    expect(triggerTargets).toContain("Has Callback Query?");
    const hasCbBranches = wf02.connections["Has Callback Query?"]?.main ?? [];
    expect(hasCbBranches[0]?.map((t) => t.node)).toContain("Answer Callback Query");
    expect(hasCbBranches[1]?.map((t) => t.node)).toContain("Is Admin Settle Cmd?");
    const adminSettleBranches = wf02.connections["Is Admin Settle Cmd?"]?.main ?? [];
    expect(adminSettleBranches[0]?.map((t) => t.node)).toContain("Resolve Order Nominal");
    expect(adminSettleBranches[1]?.map((t) => t.node)).toContain("Route Deterministic Command");
  });

  test("Pola A ingress ACKs < 50ms, sets idemp EX 900 + errctx EX 3600, absorbs duplicates, and blocks bad secret/Redis outage", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };

    // 1. Unauthorized secret -> 401 before Redis writes
    const badSecretRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": "forged-token" },
        body: { update_id: 9001001, message: { chat: { id: 99123456 }, text: "Halo" } },
      },
      "exec-bad-secret",
      env,
    );
    expect(badSecretRes.response?.status).toBe(401);
    expect(badSecretRes.response?.body.code).toBe("RKB_INVALID_SECRET");
    expect(badSecretRes.wf02Invoked).toBe(false);
    expect(await redisCommand(redisPort, ["DBSIZE"])).toBe(0);

    // 2. Missing update_id -> 400 before Redis writes
    const missingUpdateRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: { message: { chat: { id: 99123456 }, text: "Halo" } },
      },
      "exec-no-update",
      env,
    );
    expect(missingUpdateRes.response?.status).toBe(400);
    expect(await redisCommand(redisPort, ["DBSIZE"])).toBe(0);

    // 3. Valid Pola A Fast-ACK
    const validRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9001001,
          message: { chat: { id: 99123456 }, text: "Mau beli Cikasur 200g" },
        },
      },
      "exec-9001001",
      env,
    );
    expect(validRes.response?.status).toBe(200);
    expect(validRes.response?.elapsedMs).toBeLessThan(50);
    expect(validRes.wf02Invoked).toBe(true);

    await Promise.all(env.backgroundTasks);
    env.backgroundTasks.length = 0;

    expect(await redisCommand(redisPort, ["GET", "idemp:tg:9001001"])).toBe("1");
    const idempTtl = Number(await redisCommand(redisPort, ["TTL", "idemp:tg:9001001"]));
    expect(idempTtl).toBeGreaterThan(800);
    expect(idempTtl).toBeLessThanOrEqual(900);

    const errCtxRaw = await redisCommand(redisPort, ["GET", "errctx:exec:exec-9001001"]);
    expect(typeof errCtxRaw).toBe("string");
    expect(JSON.parse(String(errCtxRaw))).toEqual({ chat_id: 99123456, update_id: 9001001 });
    const errCtxTtl = Number(await redisCommand(redisPort, ["TTL", "errctx:exec:exec-9001001"]));
    expect(errCtxTtl).toBeGreaterThan(3500);
    expect(errCtxTtl).toBeLessThanOrEqual(3600);

    expect(hermesCalls.length).toBe(1);
    expect(tgCalls.length).toBe(1);

    // 4. Duplicate update_id -> 200 without invoking WF-02 or Hermes
    const dupRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9001001,
          message: { chat: { id: 99123456 }, text: "Retry duplicate" },
        },
      },
      "exec-9001001-dup",
      env,
    );
    expect(dupRes.response?.status).toBe(200);
    expect(dupRes.response?.elapsedMs).toBeLessThan(50);
    expect(dupRes.wf02Invoked).toBe(false);
    expect(hermesCalls.length).toBe(1);

    // 5. Redis unavailable -> fail closed 503
    forceRedisDown = true;
    const redisDownRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9001002,
          message: { chat: { id: 99123456 }, text: "Redis outage check" },
        },
      },
      "exec-redis-down",
      env,
    );
    expect(redisDownRes.response?.status).toBe(503);
    expect(redisDownRes.wf02Invoked).toBe(false);
  });

  test("422 RKB_ORIGIN_REJECTED resets cb:failures:hermes to 0 without opening circuit", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "2"]);

    hermesHandler = (_reqBody, res) => {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "origin_rejected",
          code: "RKB_ORIGIN_REJECTED",
          status: 422,
          detail: "RKB Roastery hanya melayani biji kopi Pegunungan Argopuro.",
        }),
      );
    };

    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;
    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9002001,
        chat_id: 99123456,
        text: "Ada kopi Gayo & Toraja <special>?",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-422",
      },
      "exec-422",
      env,
    );

    expect(await redisCommand(redisPort, ["GET", "cb:failures:hermes"])).toBe("0");
    expect(await redisCommand(redisPort, ["GET", "cb:state:hermes"])).toBeNull();
    expect(tgCalls.length).toBe(1);
    expect(tgCalls[0]!.payload.parse_mode).toBe("HTML");
  });

  test(
    "3rd Hermes timeout (> 45000ms) opens cb:state:hermes (EX 60) and degrades via Tier 2 dev bypass to HTML InlineKeyboardMarkup (<= 64B)",
    async () => {
      const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
      await redisCommand(redisPort, ["SET", "cb:failures:hermes", "2"]);

      // Hang longer than the 45000ms timeout configured on Call Hermes Coprocessor
      hermesHandler = async (_reqBody, res) => {
        await Bun.sleep(45300);
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "too late" } }] }));
        }
      };

      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9003001,
          chat_id: 99123456,
          text: "Pesan Cikasur <25kg> & Rengganis",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-timeout",
        },
        "exec-timeout-trip",
        env,
      );

      expect(await redisCommand(redisPort, ["GET", "cb:failures:hermes"])).toBe("3");
      expect(await redisCommand(redisPort, ["GET", "cb:state:hermes"])).toBe("OPEN");
      const openTtl = Number(await redisCommand(redisPort, ["TTL", "cb:state:hermes"]));
      expect(openTtl).toBeGreaterThan(40);
      expect(openTtl).toBeLessThanOrEqual(60);

      expect(tgCalls.length).toBe(1);
      const sent = tgCalls[0]!.payload;
      expect(sent.parse_mode).toBe("HTML");
      const sentText = String(sent.text);
      expect(sentText.includes("&amp;")).toBe(true);
      expect(sentText.includes("&lt;25kg&gt;")).toBe(true);

      const kb = (
        sent.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
      ).inline_keyboard;
      expect(kb.length).toBeGreaterThanOrEqual(1);
      for (const row of kb) {
        for (const btn of row) {
          expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
          expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeGreaterThan(0);
        }
      }

      // While OPEN, next turn bypasses Hermes completely and goes straight to Tier 3
      const callsBefore = hermesCalls.length;
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9003002,
          chat_id: 99123456,
          text: "Halo lagi",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-open-bypass",
        },
        "exec-open-bypass",
        env,
      );
      expect(hermesCalls.length).toBe(callsBefore);
      expect(tgCalls.length).toBe(2);
    },
    { timeout: 60000 },
  );

  test("Concurrent HALF_OPEN canary: only 1 winner acquires cb:probe:hermes (NX PX 5000), losers hit Tier 3, failed canary extends EX 120", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    // Simulate expired cb:state:hermes while cb:failures:hermes >= 3
    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "3"]);

    hermesHandler = async (_reqBody, res) => {
      // Hold briefly so all 5 concurrent callers contend on cb:probe:hermes before failing
      await Bun.sleep(150);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "hermes_overloaded" }));
    };

    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;

    await Promise.all(
      [1, 2, 3, 4, 5].map((idx) =>
        executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9004000 + idx,
            chat_id: 99123456 + idx,
            text: `Concurrent turn ${idx}`,
            callback_query_id: "",
            callback_data: "",
            trace_id: `trace-half-open-${idx}`,
          },
          `exec-half-open-${idx}`,
          env,
        ),
      ),
    );

    // Exactly 1 canary winner probed Hermes; the 4 concurrent losers went directly to Tier 3
    expect(hermesCalls.length).toBe(1);
    expect(tgCalls.length).toBe(5);
    for (const call of tgCalls) {
      expect(call.payload.parse_mode).toBe("HTML");
    }

    expect(await redisCommand(redisPort, ["GET", "cb:state:hermes"])).toBe("OPEN");
    const extendedTtl = Number(await redisCommand(redisPort, ["TTL", "cb:state:hermes"]));
    expect(extendedTtl).toBeGreaterThan(60);
    expect(extendedTtl).toBeLessThanOrEqual(120);
  });

  test("422 RKB_VALIDATION_FAILED resets cb:failures:hermes and emits brewing method InlineKeyboardMarkup; 5xx/429/bad JSON trips CB", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;

    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "2"]);
    hermesHandler = (_reqBody, res) => {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          code: "RKB_VALIDATION_FAILED",
          action_required: "EMIT_INLINE_KEYBOARD",
          detail: "Pilih metode seduh untuk Cikasur & Tapai <giling halus>:",
        }),
      );
    };

    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9005001,
        chat_id: 99123456,
        text: "Mau giling halus",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-422-grind",
      },
      "exec-422-grind",
      env,
    );

    expect(await redisCommand(redisPort, ["GET", "cb:failures:hermes"])).toBe("0");
    expect(tgCalls.length).toBe(1);
    const msg422 = tgCalls[0]!.payload;
    expect(msg422.parse_mode).toBe("HTML");
    expect(String(msg422.text)).toContain("&amp;");
    expect(String(msg422.text)).toContain("&lt;giling halus&gt;");
    expect(String(msg422.text).includes("&amp;lt;")).toBe(false);
    const kb422 = (
      msg422.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
    ).inline_keyboard;
    expect(kb422.length).toBeGreaterThanOrEqual(1);
    for (const row of kb422) {
      for (const btn of row) {
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }
    }

    // Now test 3 mixed infra failures: 429, 500, and malformed JSON -> opens cb:state:hermes EX 60
    let seq = 0;
    hermesHandler = (_reqBody, res) => {
      seq += 1;
      if (seq === 1) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "rate_limited" }));
      } else if (seq === 2) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{broken-json");
      }
    };

    for (let i = 1; i <= 3; i++) {
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9005010 + i,
          chat_id: 99123456,
          text: "Pesan & Cek <HTML>",
          callback_query_id: "",
          callback_data: "",
          trace_id: `trace-infra-${i}`,
        },
        `exec-infra-${i}`,
        env,
      );
    }

    expect(await redisCommand(redisPort, ["GET", "cb:failures:hermes"])).toBe("3");
    expect(await redisCommand(redisPort, ["GET", "cb:state:hermes"])).toBe("OPEN");
    const openTtl = Number(await redisCommand(redisPort, ["TTL", "cb:state:hermes"]));
    expect(openTtl).toBeGreaterThan(40);
    expect(openTtl).toBeLessThanOrEqual(60);
  });

  test("HALF_OPEN canary recovery resets breaker to CLOSED and stale answerCallbackQuery does not block sendMessage", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "3"]);
    simulateStaleCallback = true;

    const validRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9006001,
          callback_query: {
            id: "stale-cb-id-1",
            message: { chat: { id: 99123456 } },
            data: "brew:method:V60",
          },
        },
      },
      "exec-cb-recovery",
      env,
    );
    expect(validRes.response?.status).toBe(200);
    expect(validRes.wf02Invoked).toBe(true);
    await Promise.all(env.backgroundTasks);
    env.backgroundTasks.length = 0;

    expect(await redisCommand(redisPort, ["GET", "cb:failures:hermes"])).toBe("0");
    expect(await redisCommand(redisPort, ["GET", "cb:state:hermes"])).toBeNull();
    expect(await redisCommand(redisPort, ["GET", "cb:probe:hermes"])).toBeNull();

    expect(tgCalls.length).toBe(2);
    expect(tgCalls[0]!.endpoint).toContain("/answerCallbackQuery");
    expect(tgCalls[1]!.endpoint).toContain("/sendMessage");
    expect(tgCalls[1]!.payload.parse_mode).toBe("HTML");
  });

  test("Call Hermes Coprocessor text-mode outputPropertyName parity and Evaluate Hermes Response data fallback", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;

    // 1. Default wf02 explicitly sets outputPropertyName: "body" so text-mode emits resp.body
    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9006501,
        chat_id: 99123456,
        text: "Cek Cikasur 100g",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-text-body",
      },
      "exec-text-body",
      env,
    );
    expect(tgCalls.length).toBe(1);
    expect(String(tgCalls[0]!.payload.text)).toContain("Argopuro Cikasur 200g");

    // 2. If outputPropertyName were omitted, n8n HttpRequestV3 text-mode puts string in resp.data;
    //    Evaluate Hermes Response still recovers defensively via resp.body ?? resp.data
    const wf02DefaultTextField = structuredClone(wf02);
    const clonedHermes = wf02DefaultTextField.nodes.find(
      (n) => n.name === "Call Hermes Coprocessor",
    )!;
    const clonedResp = (
      clonedHermes.parameters.options as {
        response: { response: Record<string, unknown> };
      }
    ).response.response;
    delete clonedResp.outputPropertyName;

    await executeWorkflowGraph(
      wf02DefaultTextField,
      triggerName,
      {
        update_id: 9006502,
        chat_id: 99123456,
        text: "Cek Tapai 200g",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-text-data",
      },
      "exec-text-data",
      env,
    );
    expect(tgCalls.length).toBe(2);
    expect(String(tgCalls[1]!.payload.text)).toContain("Argopuro Cikasur 200g");
  });

  test("Stale probeToken cannot delete another active cb:probe:hermes lock on recovery or canary failure", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    // 1. Recovery path with overwritten active lock token
    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "3"]);
    let observedToken1 = "";
    hermesHandler = async (_reqBody, res) => {
      observedToken1 = String((await redisCommand(redisPort, ["GET", "cb:probe:hermes"])) ?? "");
      await redisCommand(redisPort, [
        "SET",
        "cb:probe:hermes",
        "newer-active-probe-token-1",
        "PX",
        "5000",
      ]);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "Canary pulih." } }],
        }),
      );
    };

    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9006601,
        chat_id: 99123456,
        text: "Tes stale token success",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-stale-probe-ok",
      },
      "exec-stale-probe-ok",
      env,
    );
    expect(observedToken1).toMatch(uuidPattern);
    expect(await redisCommand(redisPort, ["GET", "cb:probe:hermes"])).toBe(
      "newer-active-probe-token-1",
    );

    // 2. Failed canary path with overwritten active lock token
    await redisCommand(redisPort, ["DEL", "cb:probe:hermes", "cb:state:hermes"]);
    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "3"]);
    let observedToken2 = "";
    hermesHandler = async (_reqBody, res) => {
      observedToken2 = String((await redisCommand(redisPort, ["GET", "cb:probe:hermes"])) ?? "");
      await redisCommand(redisPort, [
        "SET",
        "cb:probe:hermes",
        "newer-active-probe-token-2",
        "PX",
        "5000",
      ]);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "still_down" }));
    };

    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9006602,
        chat_id: 99123456,
        text: "Tes stale token fail",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-stale-probe-fail",
      },
      "exec-stale-probe-fail",
      env,
    );
    expect(observedToken2).toMatch(uuidPattern);
    expect(await redisCommand(redisPort, ["GET", "cb:state:hermes"])).toBe("OPEN");
    expect(await redisCommand(redisPort, ["GET", "cb:probe:hermes"])).toBe(
      "newer-active-probe-token-2",
    );
  });

  test(
    "answerCallbackQuery completes in < 3000ms even when Hermes stalls/times out at 20000ms",
    async () => {
      const env: RunEnv = {
        redisPort,
        isRedisDown: () => forceRedisDown,
        hermesPort,
        tgMockPort,
        wf02,
        backgroundTasks: [],
      };
      hermesHandler = async (_reqBody, res) => {
        await Bun.sleep(20300);
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "terlambat" } }] }));
        }
      };

      const startedAt = performance.now();
      const res = await executeWorkflowGraph(
        wf01,
        "Telegram Webhook",
        {
          headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
          body: {
            update_id: 9007001,
            callback_query: {
              id: "early-cb-ack-1",
              message: { chat: { id: 99123456 } },
              data: "brew:method:V60",
            },
          },
        },
        "exec-early-cb-ack",
        env,
      );
      expect(res.response?.status).toBe(200);
      expect(res.response?.elapsedMs).toBeLessThan(50);

      await Promise.all(env.backgroundTasks);
      env.backgroundTasks.length = 0;

      expect(tgCalls.length).toBe(2);
      const ackCall = tgCalls[0]!;
      const sendCall = tgCalls[1]!;
      expect(ackCall.endpoint).toContain("/answerCallbackQuery");
      expect(ackCall.payload.callback_query_id).toBe("early-cb-ack-1");
      expect(ackCall.receivedAtMs - startedAt).toBeLessThan(3000);
      expect(sendCall.endpoint).toContain("/sendMessage");
      expect(sendCall.payload.chat_id).toBe(99123456);
      expect(sendCall.payload.parse_mode).toBe("HTML");
      expect(sendCall.receivedAtMs - startedAt).toBeGreaterThanOrEqual(19900);
    },
    { timeout: 60000 },
  );

  test("FastAPI list-shaped 422 payload is not coerced to [object Object], not classified as DOMAIN_REJECTED, and emits no brewing-method keyboard", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;

    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "2"]);
    hermesHandler = (_reqBody, res) => {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          detail: [
            {
              type: "missing",
              loc: ["body", "messages"],
              msg: "Field required",
              input: {},
            },
          ],
        }),
      );
    };

    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9008001,
        chat_id: 99123456,
        text: "Pesan kopi Cikasur",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-fastapi-422",
      },
      "exec-fastapi-422",
      env,
    );

    // Must NOT reset cb:failures:hermes to "0" (not DOMAIN_REJECTED)
    expect(await redisCommand(redisPort, ["GET", "cb:failures:hermes"])).toBe("3");
    expect(tgCalls.length).toBe(1);
    const msg = tgCalls[0]!.payload;
    expect(msg.parse_mode).toBe("HTML");
    expect(String(msg.text)).not.toContain("[object Object]");
    const kb = (
      msg.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> } | undefined
    )?.inline_keyboard;
    if (kb) {
      const allCallbacks = kb.flat().map((b) => b.callback_data);
      for (const cb of allCallbacks) {
        expect(cb.startsWith("brew:method:")).toBe(false);
      }
    }

    // Even when code is RKB_VALIDATION_FAILED, non-string detail must never coerce to [object Object]
    await redisCommand(redisPort, ["DEL", "cb:state:hermes"]);
    await redisCommand(redisPort, ["SET", "cb:failures:hermes", "1"]);
    hermesHandler = (_reqBody, res) => {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          code: "RKB_VALIDATION_FAILED",
          action_required: "EMIT_INLINE_KEYBOARD",
          detail: [{ msg: "missing grind size" }],
        }),
      );
    };

    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9008002,
        chat_id: 99123456,
        text: "Pesan kopi Cikasur giling",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb-422-list-detail",
      },
      "exec-rkb-422-list-detail",
      env,
    );
    expect(await redisCommand(redisPort, ["GET", "cb:failures:hermes"])).toBe("0");
    expect(tgCalls.length).toBe(2);
    expect(String(tgCalls[1]!.payload.text)).not.toContain("[object Object]");
    expect(String(tgCalls[1]!.payload.text)).toContain("Argopuro");
  });

  test("Dev Tier 2 Bypass preserves chat_id and text if Check Circuit Breaker State fails after Answer Callback Query", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;
    forceRedisDown = true;

    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9008003,
        chat_id: 99123456,
        text: "Pilih Cikasur 200g",
        callback_query_id: "cb-redis-down-1",
        callback_data: "brew:select:menu",
        trace_id: "trace-redis-down-after-ack",
      },
      "exec-redis-down-after-ack",
      env,
    );

    expect(tgCalls.length).toBe(2);
    expect(tgCalls[0]!.endpoint).toContain("/answerCallbackQuery");
    expect(tgCalls[1]!.endpoint).toContain("/sendMessage");
    expect(tgCalls[1]!.payload.chat_id).toBe(99123456);
    expect(tgCalls[1]!.payload.parse_mode).toBe("HTML");
    expect(String(tgCalls[1]!.payload.text)).toContain("Pilih Cikasur 200g");
  });

  test("Non-chat Telegram updates (inline_query, my_chat_member) acquire idemp EX 900, ACK 200 ignored_non_chat < 50ms, write 0 errctx keys, and skip WF-02/Hermes/tg-mock; WF-02 omits user and skips sendMessage on invalid chat_id", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };

    // 1. inline_query update (no message.chat.id / callback_query.message.chat.id / edited_message.chat.id)
    const inlineRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9009001,
          inline_query: {
            id: "iq-9009001",
            from: { id: 77112233, is_bot: false, first_name: "Andi" },
            query: "cikasur 200g",
            offset: "",
          },
        },
      },
      "exec-inline-9009001",
      env,
    );
    expect(inlineRes.response?.status).toBe(200);
    expect(inlineRes.response?.body).toEqual({
      ok: true,
      status: "ignored_non_chat",
      update_id: 9009001,
    });
    expect(inlineRes.response?.elapsedMs).toBeLessThan(50);
    expect(inlineRes.wf02Invoked).toBe(false);

    await Promise.all(env.backgroundTasks);
    env.backgroundTasks.length = 0;

    expect(await redisCommand(redisPort, ["GET", "idemp:tg:9009001"])).toBe("1");
    const inlineTtl = Number(await redisCommand(redisPort, ["TTL", "idemp:tg:9009001"]));
    expect(inlineTtl).toBeGreaterThan(800);
    expect(inlineTtl).toBeLessThanOrEqual(900);
    expect(await redisCommand(redisPort, ["KEYS", "errctx:exec:*"])).toEqual([]);
    expect(hermesCalls.length).toBe(0);
    expect(tgCalls.length).toBe(0);

    // Retry of same inline_query update_id is deduplicated via idemp:tg:9009001
    const inlineDupRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9009001,
          inline_query: {
            id: "iq-9009001",
            from: { id: 77112233, is_bot: false, first_name: "Andi" },
            query: "cikasur 200g",
            offset: "",
          },
        },
      },
      "exec-inline-9009001-dup",
      env,
    );
    expect(inlineDupRes.response?.status).toBe(200);
    expect(inlineDupRes.response?.body).toEqual({
      ok: true,
      status: "duplicate",
      update_id: 9009001,
    });
    expect(inlineDupRes.response?.elapsedMs).toBeLessThan(50);
    expect(inlineDupRes.wf02Invoked).toBe(false);
    expect(await redisCommand(redisPort, ["KEYS", "errctx:exec:*"])).toEqual([]);
    expect(hermesCalls.length).toBe(0);
    expect(tgCalls.length).toBe(0);

    // 2. my_chat_member update (chat is under my_chat_member, not message/callback_query/edited_message)
    const memberRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9009002,
          my_chat_member: {
            chat: { id: 99123456, type: "private" },
            from: { id: 99123456, is_bot: false, first_name: "Budi" },
            date: 1733000000,
            old_chat_member: { status: "member" },
            new_chat_member: { status: "kicked" },
          },
        },
      },
      "exec-member-9009002",
      env,
    );
    expect(memberRes.response?.status).toBe(200);
    expect(memberRes.response?.body).toEqual({
      ok: true,
      status: "ignored_non_chat",
      update_id: 9009002,
    });
    expect(memberRes.response?.elapsedMs).toBeLessThan(50);
    expect(memberRes.wf02Invoked).toBe(false);

    await Promise.all(env.backgroundTasks);
    env.backgroundTasks.length = 0;

    expect(await redisCommand(redisPort, ["GET", "idemp:tg:9009002"])).toBe("1");
    const memberTtl = Number(await redisCommand(redisPort, ["TTL", "idemp:tg:9009002"]));
    expect(memberTtl).toBeGreaterThan(800);
    expect(memberTtl).toBeLessThanOrEqual(900);
    expect(await redisCommand(redisPort, ["KEYS", "errctx:exec:*"])).toEqual([]);
    expect(hermesCalls.length).toBe(0);
    expect(tgCalls.length).toBe(0);

    // 2b. channel_post update also lacks message/callback_query/edited_message chat.id
    const channelRes = await executeWorkflowGraph(
      wf01,
      "Telegram Webhook",
      {
        headers: { "x-telegram-bot-api-secret-token": VALID_SECRET },
        body: {
          update_id: 9009004,
          channel_post: {
            message_id: 42,
            chat: { id: -10099887766, type: "channel" },
            text: "Channel announcement",
          },
        },
      },
      "exec-channel-9009004",
      env,
    );
    expect(channelRes.response?.status).toBe(200);
    expect(channelRes.response?.body).toEqual({
      ok: true,
      status: "ignored_non_chat",
      update_id: 9009004,
    });
    expect(channelRes.response?.elapsedMs).toBeLessThan(50);
    expect(channelRes.wf02Invoked).toBe(false);
    expect(await redisCommand(redisPort, ["GET", "idemp:tg:9009004"])).toBe("1");
    expect(await redisCommand(redisPort, ["KEYS", "errctx:exec:*"])).toEqual([]);
    expect(hermesCalls.length).toBe(0);
    expect(tgCalls.length).toBe(0);

    // 3. Defense-in-depth inside WF-02 when directly invoked with missing/null/zero chat_id:
    //    omits `user` on Call Hermes Coprocessor and skips Send Telegram Message (both Format & Tier 3)
    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;
    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9009003,
        chat_id: null,
        text: "Direct WF-02 non-chat defense check",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-wf02-null-chat",
      },
      "exec-wf02-null-chat",
      env,
    );
    expect(hermesCalls.length).toBe(1);
    expect("user" in hermesCalls[0]!.body).toBe(false);
    expect(tgCalls.length).toBe(0);
    expect(tgTypingCalls.length).toBe(0);

    await redisCommand(redisPort, ["SET", "cb:state:hermes", "OPEN", "EX", "60"]);
    await executeWorkflowGraph(
      wf02,
      triggerName,
      {
        update_id: 9009005,
        chat_id: 0,
        text: "Direct WF-02 Tier 3 zero chat_id check",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-wf02-zero-chat",
      },
      "exec-wf02-zero-chat",
      env,
    );
    expect(hermesCalls.length).toBe(1);
    expect(tgCalls.length).toBe(0);
    expect(tgTypingCalls.length).toBe(0);
  });

  test("Format Telegram HTML Reply trims partial trailing HTML entities and unpaired UTF-16 high surrogates at 4096 limit", async () => {
    const env: RunEnv = {
      redisPort,
      isRedisDown: () => forceRedisDown,
      hermesPort,
      tgMockPort,
      wf02,
      backgroundTasks: [],
    };
    const triggerName = wf02.nodes.find(
      (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
    )!.name;

    const assertValidTruncatedHtml = (sentText: string) => {
      expect(sentText.length).toBeLessThanOrEqual(4096);
      expect(sentText).not.toMatch(/&(?:a(?:mp?)?|l(?:t)?|g(?:t)?)?$/);
      expect(sentText).not.toMatch(/[\uD800-\uDBFF]$/);
    };

    // Case 1: & + < in prefix, followed by emoji surrogate pair (\uD83D\uDE00) spanning index 4095..4096
    const escapedPrefix = "Kopi &amp; Teh &lt;5kg&gt; ";
    const rawPrefix = "Kopi & Teh <5kg> ";
    const surrogatePad = "a".repeat(4095 - escapedPrefix.length);
    const surrogateReply = `${rawPrefix}${surrogatePad}\uD83D\uDE00`;

    // Case 2: &amp; split at index 4095 (ends with &am)
    const ampReply = `${"x".repeat(4093)}& tail`;
    // Case 3: &lt; split at index 4095 (ends with &l)
    const ltReply = `${"x".repeat(4094)}<tail`;
    // Case 4: &gt; split at index 4095 (ends with trailing &)
    const gtReply = `${"x".repeat(4095)}>tail`;

    const cases = [surrogateReply, ampReply, ltReply, gtReply];
    for (let i = 0; i < cases.length; i++) {
      const reply = cases[i]!;
      hermesHandler = (_reqBody, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: reply } }],
          }),
        );
      };

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9009100 + i,
          chat_id: 99123456,
          text: `Long reply test ${i}`,
          callback_query_id: "",
          callback_data: "",
          trace_id: `trace-truncate-${i}`,
        },
        `exec-truncate-${i}`,
        env,
      );

      const sent = tgCalls[i]!.payload;
      expect(sent.parse_mode).toBe("HTML");
      const sentText = String(sent.text);
      assertValidTruncatedHtml(sentText);
      if (i === 0) {
        expect(sentText.length).toBe(4095);
        expect(sentText).toContain("&amp;");
        expect(sentText).toContain("&lt;5kg&gt;");
      } else if (i === 1) {
        expect(sentText.length).toBe(4093);
      } else if (i === 2) {
        expect(sentText.length).toBe(4094);
      } else if (i === 3) {
        expect(sentText.length).toBe(4095);
      }
    }
    expect(tgCalls.length).toBe(cases.length);
  });

  describe("WF-02 pre-prod parameterization, token redaction & ADMIN_CHAT_ID /settle", () => {
    test("wf02-intake.json preserves active: false, <= 25 nodes, $env.* expressions, and bot<TOKEN> redaction", async () => {
      expect(wf02.active).toBe(false);
      expect(wf02.nodes.length).toBeLessThanOrEqual(25);

      const ackNode = wf02.nodes.find((n) => n.id === "wf02-ack-callback")!;
      expect(ackNode.parameters.url).toBe(
        "={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/answerCallbackQuery' }}",
      );

      const sendTgNode = wf02.nodes.find((n) => n.id === "wf02-send-tg")!;
      expect(sendTgNode.parameters.url).toBe(
        "={{ ($env.TELEGRAM_API_BASE || 'http://tg-mock:8081') + '/bot' + $env.TELEGRAM_BOT_TOKEN + '/' + ($json.tg_method || 'sendMessage') }}",
      );

      const hermesNode = wf02.nodes.find((n) => n.id === "wf02-call-hermes")!;
      expect(hermesNode.parameters.url).toBe(
        "={{ ($env.HERMES_BASE_URL || 'http://hermes:8642') + '/v1/chat/completions' }}",
      );

      const cbCheckNode = wf02.nodes.find((n) => n.id === "wf02-cb-check")!;
      const applyCbNode = wf02.nodes.find((n) => n.id === "wf02-apply-cb")!;
      expect(String(cbCheckNode.parameters.jsCode)).toContain("$env.REDIS_HOST || 'rkb-redis'");
      expect(String(cbCheckNode.parameters.jsCode)).toContain("Number($env.REDIS_PORT || 6379)");
      expect(String(applyCbNode.parameters.jsCode)).toContain("$env.REDIS_HOST || 'rkb-redis'");
      expect(String(applyCbNode.parameters.jsCode)).toContain("Number($env.REDIS_PORT || 6379)");

      // Token redaction in wf02-log-err
      const logErrNode = wf02.nodes.find((n) => n.id === "wf02-log-err")!;
      const logRunner = new AsyncFunction(
        "$input",
        "$",
        "$execution",
        "$env",
        "require",
        "fetch",
        "AbortSignal",
        String(logErrNode.parameters.jsCode),
      );
      const redactedOut = await logRunner.call(
        { helpers: createTaskRunnerHelpers() },
        {
          first: () => ({
            json: {
              trace_id: "trace-redact-1",
              update_id: 9009200,
              chat_id: 100200300,
              error: {
                message:
                  "Request failed: https://api.telegram.org/bot123456:ABC_XYZ/sendMessage returned 429",
              },
            },
          }),
          all: () => [],
        },
        () => ({ first: () => ({ json: {} }), all: () => [] }),
        { id: "exec-redact-1" },
        {},
        nodeRequire,
        undefined,
        undefined,
      );
      expect(redactedOut[0]?.json.status).toBe("telegram_delivery_failed");
      expect(String(redactedOut[0]?.json.message)).toBe(
        "Request failed: https://api.telegram.org/bot[REDACTED]/sendMessage returned 429",
      );
      expect(String(redactedOut[0]?.json.message)).not.toContain("123456:ABC_XYZ");
    });

    test("Authorized admin /settle resolves nominal from Redis and invokes WF-04; non-admin and unset ADMIN_CHAT_ID fail closed", async () => {
      const wf04Calls: Array<{
        headers: http.IncomingHttpHeaders;
        body: Record<string, unknown>;
      }> = [];
      const wf04Server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk.toString("utf8");
        });
        req.on("end", () => {
          wf04Calls.push({
            headers: req.headers,
            body: JSON.parse(raw || "{}") as Record<string, unknown>,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              outcome: "paid",
              order_id: "ORD-100",
            }),
          );
        });
      });
      await new Promise<void>((resolve) => wf04Server.listen(0, "127.0.0.1", resolve));
      const wf04Port = (wf04Server.address() as net.AddressInfo).port;

      try {
        // Seed active PENDING_PAYMENT order in Redis
        await redisCommand(redisPort, ["SET", "order:ORD-100:status", "PENDING_PAYMENT"]);
        await redisCommand(redisPort, [
          "SET",
          "order:ORD-100:meta",
          JSON.stringify({
            subtotal_idr: 150000,
            unique_code: 10,
            expires_at: Math.floor(Date.now() / 1000) + 1800,
            chat_id: 99123456,
          }),
        ]);

        const triggerName = wf02.nodes.find(
          (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
        )!.name;

        // 1. Authorized admin /settle ORD-100
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9009301,
            chat_id: 100200300,
            text: "/settle ORD-100",
            callback_query_id: "",
            callback_data: "",
            trace_id: "trace-admin-settle-1",
          },
          "exec-admin-settle-1",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf04Port,
            envVars: {
              TELEGRAM_API_BASE: `http://127.0.0.1:${tgMockPort}`,
              TELEGRAM_BOT_TOKEN: "999111:PREPROD_SECRET_TOK",
              HERMES_BASE_URL: `http://127.0.0.1:${hermesPort}`,
              ADMIN_CHAT_ID: "999000111, 100200300",
              SETTLEMENT_SECRET: "preprod-settle-secret-32bytes",
            },
            wf02,
            backgroundTasks: [],
          },
        );

        expect(wf04Calls.length).toBe(1);
        expect(wf04Calls[0]!.headers["x-settlement-secret"]).toBe("preprod-settle-secret-32bytes");
        expect(wf04Calls[0]!.body).toEqual({
          settlement_ref_id: "admin-ORD-100",
          amount_paid: 150010,
          sender_domain: "admin.manual",
        });
        expect(hermesCalls.length).toBe(0);
        expect(tgCalls.length).toBe(1);
        expect(tgCalls[0]!.endpoint).toBe("/bot999111:PREPROD_SECRET_TOK/sendMessage");
        expect(tgCalls[0]!.payload.chat_id).toBe(100200300);
        expect(String(tgCalls[0]!.payload.text)).toContain("ORD-100");

        // 2. Non-admin (999888777) /settle ORD-100 MUST NOT invoke WF-04
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9009302,
            chat_id: 999888777,
            text: "/settle ORD-100",
            callback_query_id: "",
            callback_data: "",
            trace_id: "trace-nonadmin-settle",
          },
          "exec-nonadmin-settle",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf04Port,
            envVars: {
              ADMIN_CHAT_ID: "999000111, 100200300",
              SETTLEMENT_SECRET: "preprod-settle-secret-32bytes",
            },
            wf02,
            backgroundTasks: [],
          },
        );
        expect(wf04Calls.length).toBe(1);

        // 3. Unset ADMIN_CHAT_ID MUST fail closed and NOT invoke WF-04
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9009303,
            chat_id: 100200300,
            text: "/settle ORD-100",
            callback_query_id: "",
            callback_data: "",
            trace_id: "trace-unset-admin",
          },
          "exec-unset-admin",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf04Port,
            envVars: {
              SETTLEMENT_SECRET: "preprod-settle-secret-32bytes",
            },
            wf02,
            backgroundTasks: [],
          },
        );
        expect(wf04Calls.length).toBe(1);
      } finally {
        await new Promise<void>((resolve) => wf04Server.close(() => resolve()));
      }
    });
  });

  describe("RKB-202: Deterministic /start, /status, and checkout trigger in WF-02", () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...args: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

    function runRouteDeterministicNode(
      inputJson: Record<string, unknown>,
      envVars: Record<string, string> = {},
    ) {
      const node = wf02.nodes.find((n) => n.id === "wf02-route-deterministic");
      if (!node) {
        throw new Error("Missing node wf02-route-deterministic in wf02-intake.json");
      }
      const runner = new AsyncFunction(
        "$input",
        "$",
        "$execution",
        "$env",
        "require",
        "fetch",
        "AbortSignal",
        String(node.parameters.jsCode),
      );
      return runner.call(
        { helpers: createTaskRunnerHelpers() },
        { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] },
        (name: string) => {
          if (name === "When Called by WF-01") {
            return { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] };
          }
          return { first: () => ({ json: {} }), all: () => [] };
        },
        { id: "exec-rkb202" },
        { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort), ...envVars },
        nodeRequire,
        undefined,
        undefined,
      );
    }

    test("WF-02 preserves active: false, <= 25 nodes, and deterministic routing nodes wired after Is Admin Settle Cmd? false branch", () => {
      expect(wf02.active).toBe(false);
      expect(wf02.nodes.length).toBeLessThanOrEqual(25);

      const routeNode = wf02.nodes.find((n) => n.id === "wf02-route-deterministic");
      const switchNode = wf02.nodes.find((n) => n.id === "wf02-is-deterministic");
      expect(routeNode).toBeDefined();
      expect(routeNode?.name).toBe("Route Deterministic Command");
      expect(routeNode?.type).toBe("n8n-nodes-base.code");
      expect(switchNode).toBeDefined();
      expect(switchNode?.name).toBe("Is Deterministic Reply?");
      expect(switchNode?.type).toBe("n8n-nodes-base.switch");

      const adminFalseTargets = wf02.connections["Is Admin Settle Cmd?"]?.main?.[1] ?? [];
      expect(adminFalseTargets.map((t) => t.node)).toContain("Route Deterministic Command");

      const routeTargets = wf02.connections["Route Deterministic Command"]?.main?.[0] ?? [];
      expect(routeTargets.map((t) => t.node)).toContain("Is Deterministic Reply?");

      const detCheckoutTargets = wf02.connections["Is Deterministic Reply?"]?.main?.[0] ?? [];
      const detReplyTargets = wf02.connections["Is Deterministic Reply?"]?.main?.[1] ?? [];
      const detHermesTargets = wf02.connections["Is Deterministic Reply?"]?.main?.[2] ?? [];
      expect(detCheckoutTargets.map((t) => t.node)).toContain("Invoke WF-07 Checkout");
      expect(detCheckoutTargets.map((t) => t.node)).toContain("Has Valid Chat ID?");
      expect(detReplyTargets.map((t) => t.node)).toContain("Has Valid Chat ID?");
      expect(detHermesTargets.map((t) => t.node)).toContain("Check Circuit Breaker State");
    });

    test("/start returns deterministic HTML welcome mentioning Argopuro and InlineKeyboardMarkup with menu & order: buttons without calling Hermes", async () => {
      const out = await runRouteDeterministicNode({
        update_id: 9020001,
        chat_id: 55110011,
        text: "/start",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-start",
      });
      const json = out[0]?.json ?? {};
      expect(json.handled).toBe(true);
      expect(json.deterministic_route).toBe("start");
      expect(json.parse_mode).toBe("HTML");
      expect(String(json.text)).toContain("Argopuro");

      const replyMarkup = json.reply_markup as {
        inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
      };
      expect(Array.isArray(replyMarkup?.inline_keyboard)).toBe(true);
      const flatButtons = (replyMarkup?.inline_keyboard ?? []).flat();
      expect(flatButtons.some((b) => b.callback_data === "menu")).toBe(true);
      expect(flatButtons.some((b) => b.callback_data.startsWith("order:"))).toBe(true);
      for (const btn of flatButtons) {
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }

      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9020002,
          chat_id: 55110011,
          text: "/start",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-rkb202-start-graph",
        },
        "exec-rkb202-start",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf02,
          backgroundTasks: [],
        },
      );
      expect(hermesCalls.length).toBe(0);
      expect(tgCalls.length).toBe(1);
      expect(String(tgCalls[0]!.payload.text)).toContain("Argopuro");
      expect(tgCalls[0]!.payload.reply_markup).toBeDefined();
    });

    test("/status reads active order status from Redis, handles no-active-order with /menu hint, and falls back safely if Redis is unreachable", async () => {
      const chatId = 55110022;
      await redisCommand(redisPort, ["HSET", `session:${chatId}`, "order_id", "ORD-100"]);
      await redisCommand(redisPort, ["SET", "order:ORD-100:status", "PENDING_PAYMENT"]);

      const activeOut = await runRouteDeterministicNode({
        update_id: 9020003,
        chat_id: chatId,
        text: "/status",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-status-active",
      });
      expect(activeOut[0]?.json.handled).toBe(true);
      expect(activeOut[0]?.json.deterministic_route).toBe("status");
      expect(String(activeOut[0]?.json.text)).toContain("ORD-100");
      expect(String(activeOut[0]?.json.text)).toContain("PENDING_PAYMENT");

      const emptyOut = await runRouteDeterministicNode({
        update_id: 9020004,
        chat_id: 55110099,
        text: "/status",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-status-empty",
      });
      expect(emptyOut[0]?.json.handled).toBe(true);
      expect(emptyOut[0]?.json.deterministic_route).toBe("status");
      expect(String(emptyOut[0]?.json.text)).toContain("/menu");

      const unreachablePort = await getFreePort();
      const fallbackOut = await runRouteDeterministicNode(
        {
          update_id: 9020005,
          chat_id: chatId,
          text: "/status",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-rkb202-status-down",
        },
        { REDIS_PORT: String(unreachablePort) },
      );
      expect(fallbackOut[0]?.json.handled).toBe(true);
      expect(fallbackOut[0]?.json.deterministic_route).toBe("status");
      expect(String(fallbackOut[0]?.json.text).length).toBeGreaterThan(0);
    });

    test("/order RKB-ARG-CIKAS 1kg with complete session routes to checkout_delegate and rejects missing/non-canonical tiers", async () => {
      await redisCommand(redisPort, [
        "HSET",
        "session:55110033",
        "customer_name",
        "Budi",
        "customer_email",
        "budi@example.com",
        "shipping_address",
        "Jl. Argopuro 12, Jember",
        "grind_size",
        "Whole Bean",
      ]);

      const cmdOut = await runRouteDeterministicNode({
        update_id: 9020006,
        chat_id: 55110033,
        text: "/order RKB-ARG-CIKAS 1kg whole",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-order-cmd",
      });
      expect(cmdOut[0]?.json.handled).toBe(true);
      expect(cmdOut[0]?.json.deterministic_route).toBe("customer_form");
      expect(cmdOut[0]?.json.checkout_step).toBe("awaiting_confirm");

      const confirmCmdOut = await runRouteDeterministicNode({
        update_id: 90200061,
        chat_id: 55110033,
        from_id: 55110033,
        text: "",
        callback_query_id: "cbq-rkb202-confirm",
        callback_data: "checkout:confirm",
        trace_id: "trace-rkb202-order-cmd-confirm",
      });
      expect(confirmCmdOut[0]?.json.handled).toBe(true);
      expect(confirmCmdOut[0]?.json.deterministic_route).toBe("checkout_delegate");
      expect(confirmCmdOut[0]?.json.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: "1", grind_size: "Whole Bean" }]);
      expect(confirmCmdOut[0]?.json.customer_email).toBe("budi@example.com");
      expect(confirmCmdOut[0]?.json.shipping_address).toBe("Jl. Argopuro 12, Jember");

      const cbOut = await runRouteDeterministicNode({
        update_id: 9020007,
        chat_id: 55110033,
        from_id: 55110033,
        text: "/start",
        callback_query_id: "cbq-rkb202-1",
        callback_data: "order:RKB-ARG-CIKAS",
        trace_id: "trace-rkb202-order-cb",
      });
      expect(cbOut[0]?.json.handled).toBe(true);
      expect(cbOut[0]?.json.deterministic_route).toBe("tier_prompt");
      expect(cbOut[0]?.json.items).toBeUndefined();

      const longOrderOut = await runRouteDeterministicNode({
        update_id: 9020010,
        chat_id: 55110033,
        text: `/order ${"A&<".repeat(2000)}`,
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-order-long",
      });
      expect(longOrderOut[0]?.json.handled).toBe(true);
      expect(longOrderOut[0]?.json.deterministic_route).toBe("order_prompt");
      expect(longOrderOut[0]?.json.items).toBeUndefined();
      expect(String(longOrderOut[0]?.json.text).length).toBeLessThanOrEqual(4096);

      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf07Calls: Array<Record<string, unknown>> = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9020008,
          chat_id: 55110033,
          text: "/order RKB-ARG-CIKAS 1kg whole",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-rkb202-order-graph",
        },
        "exec-rkb202-order",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf07Calls,
          wf02,
          backgroundTasks: [],
        },
      );
      expect(hermesCalls.length).toBe(0);
      expect(wf07Calls.length).toBe(0);

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9020009,
          chat_id: 55110033,
          from_id: 55110033,
          text: "",
          callback_query_id: "cbq-rkb202-graph-confirm",
          callback_data: "checkout:confirm",
          trace_id: "trace-rkb202-order-graph-confirm",
        },
        "exec-rkb202-order-confirm",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf07Calls,
          wf02,
          backgroundTasks: [],
        },
      );
      expect(wf07Calls.length).toBe(1);
      expect(wf07Calls[0]?.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: "1", grind_size: "Whole Bean" }]);

      // Bare /order does NOT invoke WF-07 with empty items
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9020011,
          chat_id: 55110033,
          text: "/order",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-rkb202-order-bare",
        },
        "exec-rkb202-order-bare",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf07Calls,
          wf02,
          backgroundTasks: [],
        },
      );
      expect(wf07Calls.length).toBe(1);

      // optout:1 sets outreach:optout:<chatId> and reset:profile forwards /reset_preferensi to Hermes
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9020012,
          chat_id: 55110033,
          from_id: 55110033,
          text: "optout:1",
          callback_query_id: "cbq-optout-1",
          callback_data: "optout:1",
          trace_id: "trace-rkb202-optout",
        },
        "exec-rkb202-optout",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf07Calls,
          wf02,
          backgroundTasks: [],
        },
      );
      expect(await redisCommand(redisPort, ["GET", "outreach:optout:55110033"])).toBe("1");

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9020013,
          chat_id: 55110033,
          from_id: 55110033,
          text: "reset:profile",
          callback_query_id: "cbq-reset-1",
          callback_data: "reset:profile",
          trace_id: "trace-rkb202-reset",
        },
        "exec-rkb202-reset",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf07Calls,
          wf02,
          backgroundTasks: [],
        },
      );
      expect(hermesCalls.length).toBe(1);
      expect(hermesCalls[0]?.body.messages).toEqual([
        { role: "user", content: "/reset_preferensi" },
      ]);
    });

    test("Free-form text falls through with handled: false and deterministic_route: hermes (while /menu and /batal are deterministic)", async () => {
      const hermesOut = await runRouteDeterministicNode({
        update_id: 9020009,
        chat_id: 55110044,
        text: "Ada kopi Arabika Argopuro?",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-hermes",
      });
      expect(hermesOut[0]?.json.handled).toBe(false);
      expect(hermesOut[0]?.json.deterministic_route).toBe("hermes");

      const menuOut = await runRouteDeterministicNode({
        update_id: 9020010,
        chat_id: 55110044,
        text: "/menu",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-menu",
      });
      expect(menuOut[0]?.json.handled).toBe(true);
      expect(menuOut[0]?.json.deterministic_route).toBe("menu");

      const batalOut = await runRouteDeterministicNode({
        update_id: 9020011,
        chat_id: 55110044,
        text: "/batal",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb202-batal",
      });
      expect(batalOut[0]?.json.handled).toBe(true);
      expect(batalOut[0]?.json.deterministic_route).toBe("batal_empty");
    });

    test("Canonical setMyCommands 6-command contract matches TECH-012 and WF-02 routing", async () => {
      const canonicalCommands = [
        { command: "start", description: "Mulai & lihat panduan pemesanan kopi Argopuro" },
        { command: "menu", description: "Lihat daftar varian kopi & harga" },
        { command: "order", description: "Pesan kopi (contoh: /order RKB-ARG-CIKAS 1)" },
        { command: "status", description: "Cek status pesanan aktif Anda" },
        { command: "batal", description: "Batalkan pesanan yang sedang berjalan" },
        { command: "settle", description: "Konfirmasi pembayaran manual (khusus admin)" },
      ];
      expect(canonicalCommands.map((c) => c.command)).toEqual([
        "start",
        "menu",
        "order",
        "status",
        "batal",
        "settle",
      ]);
      expect(canonicalCommands.length).toBe(6);
      for (const cmd of canonicalCommands) {
        expect(cmd.command).toMatch(/^[a-z0-9_]{1,32}$/);
        expect(cmd.description.length).toBeGreaterThanOrEqual(3);
        expect(cmd.description.length).toBeLessThanOrEqual(256);
      }

      // Verify how WF-02 classifies each of the 6 commands against wf02-intake.json
      const startOut = await runRouteDeterministicNode({ chat_id: 55110055, text: "/start" });
      expect(startOut[0]?.json.deterministic_route).toBe("start");

      const statusOut = await runRouteDeterministicNode({ chat_id: 55110055, text: "/status" });
      expect(statusOut[0]?.json.deterministic_route).toBe("status");

      await redisCommand(redisPort, [
        "HSET",
        "session:55110055",
        "customer_name",
        "Siti",
        "customer_email",
        "siti@example.com",
        "shipping_address",
        "Jl. Sudirman 5",
        "grind_size",
        "Whole Bean",
      ]);
      const orderOut = await runRouteDeterministicNode({
        chat_id: 55110055,
        text: "/order RKB-ARG-CIKAS 1kg whole",
      });
      expect(orderOut[0]?.json.deterministic_route).toBe("customer_form");
      expect(orderOut[0]?.json.checkout_step).toBe("awaiting_confirm");

      const orderConfirmOut = await runRouteDeterministicNode({
        chat_id: 55110055,
        from_id: 55110055,
        text: "",
        callback_query_id: "cbq-rkb202-55-confirm",
        callback_data: "checkout:confirm",
      });
      expect(orderConfirmOut[0]?.json.deterministic_route).toBe("checkout_delegate");

      const menuOut = await runRouteDeterministicNode({ chat_id: 55110055, text: "/menu" });
      expect(menuOut[0]?.json.deterministic_route).toBe("menu");

      const batalOut = await runRouteDeterministicNode({ chat_id: 55110055, text: "/batal" });
      expect(batalOut[0]?.json.deterministic_route).toBe("batal_empty");

      const adminIfNode = wf02.nodes.find((n) => n.id === "wf02-is-admin-settle")!;
      const settleInput = { chat_id: 100200300, text: "/settle ORD-100" };
      const nodeOutputs = new Map<string, Array<{ json: Record<string, unknown> }>>([
        ["When Called by WF-01", [{ json: settleInput }]],
      ]);
      expect(
        evalIfCondition(adminIfNode, settleInput, nodeOutputs, "exec-rkb202-cmds", {
          ADMIN_CHAT_ID: "100200300",
        }),
      ).toBe(true);
    });

    test("RKB-LIVE-104: rejects non-canonical tiers (std, 500g) with 100g/200g/1kg inline buttons without invoking WF-07", async () => {
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf07Calls: Array<Record<string, unknown>> = [];
      for (const tier of ["std", "500g"]) {
        const out = await runRouteDeterministicNode({
          update_id: 9040001,
          chat_id: 66110011,
          from_id: 66110011,
          text: "",
          callback_query_id: `cbq-tier-${tier}`,
          callback_data: `order:RKB-ARG-CIKAS:${tier}`,
          trace_id: `trace-tier-${tier}`,
        });
        expect(out[0]?.json.handled).toBe(true);
        expect(out[0]?.json.deterministic_route).toBe("tier_prompt");
        expect(out[0]?.json.items).toBeUndefined();
        const kb = (out[0]?.json.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })?.inline_keyboard || [];
        const cbData = kb.flat().map((b) => b.callback_data);
        expect(cbData).toContain("order:RKB-ARG-CIKAS:100g");
        expect(cbData).toContain("order:RKB-ARG-CIKAS:200g");
        expect(cbData).toContain("order:RKB-ARG-CIKAS:1kg");

        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9040002,
            chat_id: 66110011,
            from_id: 66110011,
            text: "",
            callback_query_id: `cbq-graph-${tier}`,
            callback_data: `order:RKB-ARG-CIKAS:${tier}`,
            trace_id: `trace-graph-${tier}`,
          },
          `exec-tier-${tier}`,
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf07Calls,
            wf02,
            backgroundTasks: [],
          },
        );
      }
      expect(wf07Calls.length).toBe(0);
    });

    test("RKB-LIVE-104: customer-data gate collects name -> email -> address -> confirm in session:{chatId} (EX 86400) before WF-07", async () => {
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf07Calls: Array<Record<string, unknown>> = [];
      const chatId = 66110022;
      const runTurn = async (payload: Record<string, unknown>, execId: string) => {
        await executeWorkflowGraph(wf02, triggerName, payload, execId, {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf07Calls,
          wf02,
          backgroundTasks: [],
        });
      };

      // Step 1: Click order:RKB-ARG-CIKAS:100g with empty session -> awaiting_grind, then grind:Whole Bean -> awaiting_name, no WF-07
      await runTurn(
        {
          update_id: 9040010,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-form-1",
          callback_data: "order:RKB-ARG-CIKAS:100g",
          trace_id: "trace-form-1",
        },
        "exec-form-1",
      );
      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_sku"])).toBe("RKB-ARG-CIKAS");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_tier"])).toBe("100g");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_grind");

      await runTurn(
        {
          update_id: 90400101,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-form-1b",
          callback_data: "grind:Whole Bean",
          trace_id: "trace-form-1b",
        },
        "exec-form-1b",
      );
      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Whole Bean");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_name");
      const ttl = Number(await redisCommand(redisPort, ["TTL", `session:${chatId}`]));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(86400);

      // Step 2: Submit customer_name -> awaiting_email
      await runTurn(
        { update_id: 9040011, chat_id: chatId, text: "Budi Santoso", callback_query_id: "", callback_data: "", trace_id: "trace-form-2" },
        "exec-form-2",
      );
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "customer_name"])).toBe("Budi Santoso");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_email");
      expect(wf07Calls.length).toBe(0);

      // Step 3: Invalid email stays at awaiting_email
      await runTurn(
        { update_id: 9040012, chat_id: chatId, text: "not-an-email", callback_query_id: "", callback_data: "", trace_id: "trace-form-3" },
        "exec-form-3",
      );
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_email");
      expect(wf07Calls.length).toBe(0);

      // Step 4: Valid email -> awaiting_address
      await runTurn(
        { update_id: 9040013, chat_id: chatId, text: "budi@example.com", callback_query_id: "", callback_data: "", trace_id: "trace-form-4" },
        "exec-form-4",
      );
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "customer_email"])).toBe("budi@example.com");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_address");
      expect(wf07Calls.length).toBe(0);

      // Step 5: Valid shipping_address -> awaiting_confirm
      await runTurn(
        { update_id: 9040014, chat_id: chatId, text: "Jl. Argopuro No. 12, Jember", callback_query_id: "", callback_data: "", trace_id: "trace-form-5" },
        "exec-form-5",
      );
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "shipping_address"])).toBe("Jl. Argopuro No. 12, Jember");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_confirm");
      expect(wf07Calls.length).toBe(0);

      // Step 6: Confirm checkout -> invokes WF-07 with full customer profile
      await runTurn(
        {
          update_id: 9040015,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-form-confirm",
          callback_data: "checkout:confirm",
          trace_id: "trace-form-6",
        },
        "exec-form-6",
      );
      expect(wf07Calls.length).toBe(1);
      expect(wf07Calls[0]?.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: "0.1", grind_size: "Whole Bean" }]);
      expect(wf07Calls[0]?.customer_name).toBe("Budi Santoso");
      expect(wf07Calls[0]?.customer_email).toBe("budi@example.com");
      expect(wf07Calls[0]?.shipping_address).toBe("Jl. Argopuro No. 12, Jember");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("");
    });

    test("RKB-LIVE-104: Hermes confirmed order_draft validates tier & session profile before invoking WF-07", async () => {
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf07Calls: Array<Record<string, unknown>> = [];

      // Case 1: Incomplete session -> pauses for customer form without calling WF-07
      const chatIncomplete = 66110033;
      hermesHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Siap, pesanan Cikasur 200g dicatat.",
                    domain_status: "OK",
                    order_draft: {
                      sku: "RKB-ARG-CIKAS",
                      tier: "200g",
                      grind_size: "Whole Bean",
                      confirmed: true,
                    },
                  }),
                },
              },
            ],
          }),
        );
      };
      await executeWorkflowGraph(
        wf02,
        triggerName,
        { update_id: 9040020, chat_id: chatIncomplete, text: "Ya, pesan Cikasur 200g", callback_query_id: "", callback_data: "", trace_id: "trace-draft-1" },
        "exec-draft-1",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );
      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatIncomplete}`, "pending_checkout_sku"])).toBe("RKB-ARG-CIKAS");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatIncomplete}`, "pending_checkout_tier"])).toBe("200g");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatIncomplete}`, "checkout_step"])).toBe("awaiting_name");

      // Case 2: Complete session -> pauses at awaiting_confirm without invoking WF-07, then checkout:confirm invokes WF-07
      const chatComplete = 66110044;
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatComplete}`,
        "customer_name",
        "Budi",
        "customer_email",
        "budi@example.com",
        "shipping_address",
        "Jl. Argopuro 12",
        "grind_size",
        "Whole Bean",
      ]);
      await executeWorkflowGraph(
        wf02,
        triggerName,
        { update_id: 9040021, chat_id: chatComplete, text: "Ya, konfirmasi pesanan Cikasur 200g", callback_query_id: "", callback_data: "", trace_id: "trace-draft-2" },
        "exec-draft-2",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );
      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatComplete}`, "checkout_step"])).toBe("awaiting_confirm");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatComplete}`, "pending_checkout_sku"])).toBe("RKB-ARG-CIKAS");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatComplete}`, "pending_checkout_tier"])).toBe("200g");

      await executeWorkflowGraph(
        wf02,
        triggerName,
        { update_id: 9040022, chat_id: chatComplete, from_id: chatComplete, text: "", callback_query_id: "cbq-draft-confirm", callback_data: "checkout:confirm", trace_id: "trace-draft-2-confirm" },
        "exec-draft-2-confirm",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );
      expect(wf07Calls.length).toBe(1);
      expect(wf07Calls[0]?.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: "0.2", grind_size: "Whole Bean" }]);
      expect(wf07Calls[0]?.customer_name).toBe("Budi");
      expect(wf07Calls[0]?.customer_email).toBe("budi@example.com");
      expect(wf07Calls[0]?.shipping_address).toBe("Jl. Argopuro 12");
    });

    test("RKB-LIVE-105: /menu and callback_data 'menu' render live stock catalog deterministically with 0 Hermes calls and graceful missing-cache fallback", async () => {
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      expect(wf02.nodes.length).toBe(25);
      expect(wf02.active).toBe(false);

      // Case 1: Missing cache:katalog_kopi -> polite Indonesian retry notice, 0 Hermes calls
      const chatMissing = 77110011;
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9050001,
          chat_id: chatMissing,
          text: "/menu",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-menu-missing",
        },
        "exec-menu-missing",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf02, backgroundTasks: [] },
      );
      expect(hermesCalls.length).toBe(0);
      expect(tgCalls.length).toBe(1);
      expect(String(tgCalls[0]?.payload.text || "")).toMatch(/katalog|coba/i);
      expect(tgCalls[0]?.payload.parse_mode).toBe("HTML");

      // Case 2: Populated cache:katalog_kopi + stock:<SKU> MGET overlay
      await redisCommand(redisPort, [
        "SET",
        "cache:katalog_kopi",
        JSON.stringify({
          items: [
            {
              sku: "RKB-ARG-CIKAS",
              nama_produk: "Argopuro <Cikasur> & Natural",
              harga_1kg_idr: 250000,
              stok_tersedia_kg: 12,
              status_aktif: true,
            },
            {
              sku: "RKB-ARG-TAPAI",
              nama_produk: "Argopuro Tapai Moka",
              harga_1kg_idr: 280000,
              stok_tersedia_kg: 5,
              status_aktif: true,
            },
          ],
        }),
      ]);
      await redisCommand(redisPort, ["SET", "stock:RKB-ARG-CIKAS", "3.5"]);
      await redisCommand(redisPort, ["SET", "stock:RKB-ARG-TAPAI", "0"]);

      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9050002,
          chat_id: chatMissing,
          text: "/menu",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-menu-ok",
        },
        "exec-menu-ok",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf02, backgroundTasks: [] },
      );
      expect(hermesCalls.length).toBe(0);
      expect(tgCalls.length).toBe(1);
      const menuText = String(tgCalls[0]?.payload.text || "");
      expect(menuText.length).toBeLessThanOrEqual(4096);
      expect(menuText).toContain("Argopuro &lt;Cikasur&gt; &amp; Natural");
      expect(menuText).toContain("3.5");
      expect(menuText).toContain("RKB-ARG-CIKAS");
      const kb = (
        tgCalls[0]?.payload.reply_markup as {
          inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
        }
      )?.inline_keyboard;
      expect(Array.isArray(kb)).toBe(true);
      const allButtons = (kb ?? []).flat();
      expect(allButtons.length).toBeGreaterThanOrEqual(2);
      for (const btn of allButtons) {
        expect(btn.text.length).toBeLessThanOrEqual(40);
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }

      // Case 3: callback_data === "menu"
      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9050003,
          chat_id: chatMissing,
          from_id: chatMissing,
          text: "",
          callback_query_id: "cbq-menu-1",
          callback_data: "menu",
          trace_id: "trace-menu-cb",
        },
        "exec-menu-cb",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf02, backgroundTasks: [] },
      );
      expect(hermesCalls.length).toBe(0);
      const sendMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"));
      expect(sendMsg).toBeDefined();
      expect(String(sendMsg?.payload.text || "")).toContain("RKB-ARG-CIKAS");
    });

    test("RKB-LIVE-105: detail:<SKU> and brew:<SKU> return deterministic escaped HTML and 100g/200g/1kg buttons with 0 Hermes calls", async () => {
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const chatId = 77110022;

      await redisCommand(redisPort, [
        "SET",
        "cache:katalog_kopi",
        JSON.stringify([
          {
            sku: "RKB-ARG-CIKAS",
            nama_produk: "Argopuro <Cikasur> & Natural",
            harga_1kg_idr: 250000,
            stok_tersedia_kg: 8,
            status_aktif: true,
          },
        ]),
      ]);
      await redisCommand(redisPort, ["SET", "stock:RKB-ARG-CIKAS", "6.2"]);

      // detail:<SKU>
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9050010,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-detail-1",
          callback_data: "detail:RKB-ARG-CIKAS",
          trace_id: "trace-detail-1",
        },
        "exec-detail-1",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf02, backgroundTasks: [] },
      );
      expect(hermesCalls.length).toBe(0);
      const detailMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"));
      expect(detailMsg).toBeDefined();
      const detailText = String(detailMsg?.payload.text || "");
      expect(detailText).toContain("Argopuro &lt;Cikasur&gt; &amp; Natural");
      expect(detailText).toContain("RKB-ARG-CIKAS");
      expect(detailText).toContain("6.2");
      const detailBtns = (
        (
          detailMsg?.payload.reply_markup as {
            inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
          }
        )?.inline_keyboard ?? []
      ).flat();
      expect(detailBtns.map((b) => b.callback_data)).toContain("order:RKB-ARG-CIKAS:100g");
      expect(detailBtns.map((b) => b.callback_data)).toContain("order:RKB-ARG-CIKAS:200g");
      expect(detailBtns.map((b) => b.callback_data)).toContain("order:RKB-ARG-CIKAS:1kg");
      for (const b of detailBtns) {
        expect(b.text.length).toBeLessThanOrEqual(40);
        expect(Buffer.byteLength(b.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }

      // brew:<SKU>
      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9050011,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-brew-1",
          callback_data: "brew:RKB-ARG-CIKAS",
          trace_id: "trace-brew-1",
        },
        "exec-brew-1",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf02, backgroundTasks: [] },
      );
      expect(hermesCalls.length).toBe(0);
      const brewMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"));
      expect(brewMsg).toBeDefined();
      const brewText = String(brewMsg?.payload.text || "");
      expect(brewText).toContain("RKB-ARG-CIKAS");
      expect(brewText).toMatch(/seduh|suhu|rasio/i);
      const brewBtns = (
        (
          brewMsg?.payload.reply_markup as {
            inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
          }
        )?.inline_keyboard ?? []
      ).flat();
      expect(brewBtns.map((b) => b.callback_data)).toContain("order:RKB-ARG-CIKAS:100g");
      expect(brewBtns.map((b) => b.callback_data)).toContain("order:RKB-ARG-CIKAS:200g");
      expect(brewBtns.map((b) => b.callback_data)).toContain("order:RKB-ARG-CIKAS:1kg");
    });

    test("RKB-LIVE-105: /batal gate renders confirmation without calling WF-06, and cancel:<order_id> enforces ownership before calling WF-06", async () => {
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf06Calls: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
      const wf06Server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          wf06Calls.push({
            headers: req.headers,
            body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "accepted" }));
        });
      });
      await new Promise<void>((resolve) => wf06Server.listen(0, "127.0.0.1", resolve));
      const wf06Port = (wf06Server.address() as net.AddressInfo).port;

      try {
        const ownerChat = 77110033;
        const attackerChat = 77119999;
        const orderId = "RKB-101";

        await redisCommand(redisPort, ["HSET", `session:${ownerChat}`, "order_id", orderId]);
        await redisCommand(redisPort, ["SET", `order:${orderId}:status`, "PENDING_PAYMENT"]);
        await redisCommand(redisPort, [
          "SET",
          `order:${orderId}:meta`,
          JSON.stringify({
            chat_id: ownerChat,
            customer_name: "Budi",
            total_tagihan_idr: 95123,
            items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.2", description: "Cikasur 200g" }],
          }),
        ]);

        // 1. /batal renders confirmation gate without calling WF-06
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9050020,
            chat_id: ownerChat,
            text: "/batal",
            callback_query_id: "",
            callback_data: "",
            trace_id: "trace-batal-1",
          },
          "exec-batal-1",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf02,
            backgroundTasks: [],
            envVars: {
              N8N_BASE_URL: `http://127.0.0.1:${wf06Port}`,
              INTERNAL_WEBHOOK_SECRET: "test-internal-secret",
            },
          },
        );
        expect(hermesCalls.length).toBe(0);
        expect(wf06Calls.length).toBe(0);
        const batalMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"));
        expect(batalMsg).toBeDefined();
        expect(String(batalMsg?.payload.text || "")).toContain(orderId);
        const batalBtns = (
          (
            batalMsg?.payload.reply_markup as {
              inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
            }
          )?.inline_keyboard ?? []
        ).flat();
        expect(batalBtns.some((b) => b.text === "Ya, Batalkan" && b.callback_data === `cancel:${orderId}`)).toBe(true);
        expect(batalBtns.some((b) => b.text === "Lanjut Bayar")).toBe(true);

        // 2. Forged cross-chat cancel:<order_id> (from_id === attackerChat, trying to cancel ownerChat's order) -> 403, 0 WF-06 calls
        tgCalls = [];
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9050021,
            chat_id: attackerChat,
            from_id: attackerChat,
            text: "",
            callback_query_id: "cbq-cancel-forged",
            callback_data: `cancel:${orderId}`,
            trace_id: "trace-cancel-forged",
          },
          "exec-cancel-forged",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf02,
            backgroundTasks: [],
            envVars: {
              N8N_BASE_URL: `http://127.0.0.1:${wf06Port}`,
              INTERNAL_WEBHOOK_SECRET: "test-internal-secret",
            },
          },
        );
        expect(wf06Calls.length).toBe(0);
        const forgedMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"));
        expect(String(forgedMsg?.payload.text || "")).toMatch(/Ditolak|bukan milik/i);

        // 3. Forged callback with from_id !== chat_id -> 403, 0 WF-06 calls
        tgCalls = [];
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9050022,
            chat_id: ownerChat,
            from_id: attackerChat,
            text: "",
            callback_query_id: "cbq-cancel-spoof-from",
            callback_data: `cancel:${orderId}`,
            trace_id: "trace-cancel-spoof",
          },
          "exec-cancel-spoof",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf02,
            backgroundTasks: [],
            envVars: {
              N8N_BASE_URL: `http://127.0.0.1:${wf06Port}`,
              INTERNAL_WEBHOOK_SECRET: "test-internal-secret",
            },
          },
        );
        expect(wf06Calls.length).toBe(0);

        // 4. Legitimate owner cancel:<order_id> -> invokes WF-06 /webhook/cancel-order with X-Internal-Secret
        tgCalls = [];
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9050023,
            chat_id: ownerChat,
            from_id: ownerChat,
            text: "",
            callback_query_id: "cbq-cancel-ok",
            callback_data: `cancel:${orderId}`,
            trace_id: "trace-cancel-ok",
          },
          "exec-cancel-ok",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf02,
            backgroundTasks: [],
            envVars: {
              N8N_BASE_URL: `http://127.0.0.1:${wf06Port}`,
              INTERNAL_WEBHOOK_SECRET: "test-internal-secret",
            },
          },
        );
        expect(hermesCalls.length).toBe(0);
        expect(wf06Calls.length).toBe(1);
        expect(wf06Calls[0]?.headers["x-internal-secret"]).toBe("test-internal-secret");
        expect(wf06Calls[0]?.body.order_id).toBe(orderId);
        expect(wf06Calls[0]?.body.chat_id).toBe(ownerChat);
      } finally {
        await new Promise<void>((resolve) => wf06Server.close(() => resolve()));
      }
    });

    test("RKB-LIVE-105: cancel:<order_id> surfaces cancel_failed retry notice when WF-06 returns HTTP 500 or is unreachable", async () => {
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf06ErrorServer = http.createServer((_req, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      });
      await new Promise<void>((resolve) => wf06ErrorServer.listen(0, "127.0.0.1", resolve));
      const wf06ErrorPort = (wf06ErrorServer.address() as net.AddressInfo).port;

      const ownerChat = 77110044;
      const orderId = "RKB-102";
      await redisCommand(redisPort, ["HSET", `session:${ownerChat}`, "order_id", orderId]);
      await redisCommand(redisPort, ["SET", `order:${orderId}:status`, "PENDING_PAYMENT"]);
      await redisCommand(redisPort, [
        "SET",
        `order:${orderId}:meta`,
        JSON.stringify({
          chat_id: ownerChat,
          customer_name: "Siti",
          total_tagihan_idr: 88123,
          items: [{ sku: "RKB-ARG-CIKAS", qty_kg: "0.2", description: "Cikasur 200g" }],
        }),
      ]);

      try {
        // 1. WF-06 returns HTTP 500 -> must NOT return "Pembatalan Diproses", must return cancel_failed retry notice
        tgCalls = [];
        hermesCalls = [];
        await executeWorkflowGraph(
          wf02,
          triggerName,
          {
            update_id: 9050030,
            chat_id: ownerChat,
            from_id: ownerChat,
            text: "",
            callback_query_id: "cbq-cancel-500",
            callback_data: `cancel:${orderId}`,
            trace_id: "trace-cancel-500",
          },
          "exec-cancel-500",
          {
            redisPort,
            isRedisDown: () => forceRedisDown,
            hermesPort,
            tgMockPort,
            wf02,
            backgroundTasks: [],
            envVars: {
              N8N_BASE_URL: `http://127.0.0.1:${wf06ErrorPort}`,
              INTERNAL_WEBHOOK_SECRET: "test-internal-secret",
            },
          },
        );
        expect(hermesCalls.length).toBe(0);
        const msg500 = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"));
        expect(msg500).toBeDefined();
        expect(String(msg500?.payload.text || "")).not.toContain("Pembatalan Diproses");
        expect(String(msg500?.payload.text || "")).toMatch(/coba lagi|belum dapat diproses/i);
      } finally {
        await new Promise<void>((resolve) => wf06ErrorServer.close(() => resolve()));
      }

      // 2. WF-06 is unreachable (closed port -> fetch throws) -> must NOT return "Pembatalan Diproses", must return cancel_failed retry notice
      tgCalls = [];
      hermesCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9050031,
          chat_id: ownerChat,
          from_id: ownerChat,
          text: "",
          callback_query_id: "cbq-cancel-unreachable",
          callback_data: `cancel:${orderId}`,
          trace_id: "trace-cancel-unreachable",
        },
        "exec-cancel-unreachable",
        {
          redisPort,
          isRedisDown: () => forceRedisDown,
          hermesPort,
          tgMockPort,
          wf02,
          backgroundTasks: [],
          envVars: {
            N8N_BASE_URL: `http://127.0.0.1:${wf06ErrorPort}`,
            INTERNAL_WEBHOOK_SECRET: "test-internal-secret",
          },
        },
      );
      expect(hermesCalls.length).toBe(0);
      const msgUnreachable = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"));
      expect(msgUnreachable).toBeDefined();
      expect(String(msgUnreachable?.payload.text || "")).not.toContain("Pembatalan Diproses");
      expect(String(msgUnreachable?.payload.text || "")).toMatch(/coba lagi|belum dapat diproses/i);
    });

    test("RKB-LIVE-FINAL-FIX: /menu fails closed on missing stock:<SKU> & MGET failure, maps MGET by sku, caps keyboard at 8 SKUs, and checkout:edit without pending_checkout_sku prompts /menu", async () => {
      // 1. Missing stock:<SKU> in Redis fails closed to 0 (Habis), never displaying stale baseStock
      //    and items with empty sku do not shift MGET positional indices; 8 SKUs all get inline buttons.
      const eightSkus = [
        "RKB-ARG-CIKAS",
        "RKB-ARG-TAPAI",
        "RKB-ARG-WINEY",
        "RKB-ARG-HONEY",
        "RKB-ARG-FWASH",
        "RKB-ROB-TAPAI",
        "RKB-BLD-RENGG",
        "RKB-DRP-ASSORT",
      ];
      await redisCommand(redisPort, [
        "SET",
        "cache:katalog_kopi",
        JSON.stringify({
          items: [
            // Item without sku should not shift MGET index for subsequent SKUs
            { sku: "", nama_produk: "Invalid No SKU", stok_tersedia_kg: 99, status_aktif: true },
            ...eightSkus.map((sku, idx) => ({
              sku,
              nama_produk: `Kopi ${sku}`,
              harga_1kg_idr: 250000 + idx * 1000,
              stok_tersedia_kg: 50,
              status_aktif: true,
            })),
          ],
        }),
      ]);
      // Seed live stock for 7 SKUs, and DEL stock:RKB-ARG-TAPAI so it is missing in MGET
      for (const sku of eightSkus) {
        if (sku === "RKB-ARG-TAPAI") {
          await redisCommand(redisPort, ["DEL", `stock:${sku}`]);
        } else {
          await redisCommand(redisPort, ["SET", `stock:${sku}`, "4.2"]);
        }
      }

      const menuOut = await runRouteDeterministicNode({
        chat_id: 77110099,
        text: "/menu",
        callback_data: "",
      });
      expect(menuOut[0]?.json.deterministic_route).toBe("menu");
      const menuText = String(menuOut[0]?.json.text || "");
      // RKB-ARG-TAPAI must fail closed to Habis (0), NOT baseStock 50
      expect(menuText).toContain("RKB-ARG-TAPAI");
      expect(menuText).not.toContain("50 kg");
      expect(menuText).toMatch(/RKB-ARG-TAPAI.*Habis/);
      // RKB-ARG-WINEY (after RKB-ARG-TAPAI) must still get its own 4.2 kg, not shifted
      expect(menuText).toMatch(/RKB-ARG-WINEY.*4\.2 kg/);
      // Keyboard cap raised from 6 to 8 so all 8 canonical SKUs get inline buttons
      const kbRows = (
        menuOut[0]?.json.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> }
      )?.inline_keyboard ?? [];
      expect(kbRows.length).toBe(8);
      for (const sku of eightSkus) {
        expect(kbRows.some((row) => row.some((b) => b.callback_data === `detail:${sku}`))).toBe(true);
      }

      // 2. MGET failure when GET cache:katalog_kopi succeeds -> must NOT display stale baseStock
      const net = nodeRequire("node:net") as typeof import("node:net");
      const mockRedis = net.createServer((sock) => {
        sock.on("data", (chunk) => {
          const req = chunk.toString("utf8");
          if (req.includes("cache:katalog_kopi")) {
            const body = JSON.stringify({
              items: [
                {
                  sku: "RKB-ARG-CIKAS",
                  nama_produk: "Argopuro Cikasur",
                  harga_1kg_idr: 250000,
                  stok_tersedia_kg: 77,
                  status_aktif: true,
                },
              ],
            });
            sock.write(`$${Buffer.byteLength(body, "utf8")}\r\n${body}\r\n`);
          } else if (req.includes("MGET")) {
            sock.write("-ERR simulated MGET failure\r\n");
          } else {
            sock.write("$-1\r\n");
          }
        });
      });
      await new Promise<void>((resolve) => mockRedis.listen(0, "127.0.0.1", () => resolve()));
      const mockPort = (mockRedis.address() as import("node:net").AddressInfo).port;
      try {
        const mgetFailOut = await runRouteDeterministicNode(
          { chat_id: 77110099, text: "/menu", callback_data: "" },
          { REDIS_PORT: String(mockPort) },
        );
        const failText = String(mgetFailOut[0]?.json.text || "");
        expect(failText).not.toContain("77 kg");
        expect(failText).toMatch(/katalog sedang diperbarui|coba/i);
      } finally {
        await new Promise<void>((resolve) => mockRedis.close(() => resolve()));
      }

      // 3. checkout:edit without pending_checkout_sku -> must NOT strand awaiting_name; prompt /menu
      const chatNoPending = 77110088;
      await redisCommand(redisPort, ["DEL", `session:${chatNoPending}`]);
      const editOut = await runRouteDeterministicNode({
        chat_id: chatNoPending,
        from_id: chatNoPending,
        text: "",
        callback_data: "checkout:edit",
      });
      expect(editOut[0]?.json.handled).toBe(true);
      expect(editOut[0]?.json.checkout_step).not.toBe("awaiting_name");
      expect(String(editOut[0]?.json.text || "")).toContain("/menu");
      const editBtns = (
        (editOut[0]?.json.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> })
          ?.inline_keyboard ?? []
      ).flat();
      expect(editBtns.some((b) => b.callback_data === "menu")).toBe(true);
      const savedStep = await redisCommand(redisPort, ["HGET", `session:${chatNoPending}`, "checkout_step"]);
      expect(savedStep).toBeNull();
    });

    test("RKB-LIVE-106: WF07_CHECKOUT_WORKFLOW_ID env wiring, WF-07 continueErrorOutput -> Log Delivery Error, QRIS ack copy, and pending_checkout preservation", async () => {
      // 1. docker-compose.preprod.yml & .env.preprod.example declare WF07_CHECKOUT_WORKFLOW_ID
      const composePreprod = readFileSync(path.join(REPO_ROOT, "docker-compose.preprod.yml"), "utf8");
      const envPreprodExample = readFileSync(path.join(REPO_ROOT, ".env.preprod.example"), "utf8");
      expect(composePreprod).toContain("WF07_CHECKOUT_WORKFLOW_ID=${WF07_CHECKOUT_WORKFLOW_ID:-}");
      expect(composePreprod).toContain("EXECUTIONS_DATA_SAVE_ON_SUCCESS=${EXECUTIONS_DATA_SAVE_ON_SUCCESS:-none}");
      expect(envPreprodExample).toMatch(/^WF07_CHECKOUT_WORKFLOW_ID=/m);

      // 2. WF-02 Invoke WF-07 Checkout uses waitForSubWorkflow: true + continueErrorOutput -> Log Delivery Error and <= 25 nodes
      expect(wf02.active).toBe(false);
      expect(wf02.nodes.length).toBeLessThanOrEqual(25);
      const invokeWf07 = wf02.nodes.find((n) => n.id === "wf02-invoke-wf07");
      expect(invokeWf07).toBeDefined();
      expect(invokeWf07?.onError).toBe("continueErrorOutput");
      expect(
        (invokeWf07?.parameters?.options as { waitForSubWorkflow?: boolean } | undefined)
          ?.waitForSubWorkflow,
      ).toBe(true);
      const wf07ErrorTargets = wf02.connections["Invoke WF-07 Checkout"]?.main?.[1] ?? [];
      expect(wf07ErrorTargets).toEqual([{ node: "Log Delivery Error", type: "main", index: 0 }]);

      // 3. checkout:confirm -> checkout_delegate emits QRIS ack copy and clears pending_checkout_sku/tier
      const chatId = 77110106;
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "customer_name",
        "Sari Dewi",
        "customer_email",
        "sari@example.com",
        "shipping_address",
        "Jl. Raya Banjarsengon 99",
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "200g",
        "grind_size",
        "Whole Bean",
        "checkout_step",
        "awaiting_confirm",
      ]);

      const out = await runRouteDeterministicNode({
        update_id: 9060106,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-106-confirm",
        callback_data: "checkout:confirm",
        trace_id: "trace-rkb-live-106",
      });

      const json = out[0]?.json ?? {};
      expect(json.handled).toBe(true);
      expect(json.deterministic_route).toBe("checkout_delegate");
      expect(String(json.text || "")).toContain("Sedang menyiapkan kode QRIS pembayaran");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_sku"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_tier"])).toBe("");
    });

    test("RKB-LIVE-109: WF-02 Call Hermes Coprocessor disables retryOnFail and /reset_preferensi rotates session_epoch", async () => {
      expect(wf02.active).toBe(false);
      expect(wf02.nodes.length).toBeLessThanOrEqual(25);

      const callHermes = wf02.nodes.find((n) => n.id === "wf02-call-hermes");
      expect(callHermes).toBeDefined();
      expect(callHermes?.retryOnFail).toBe(false);
      expect(callHermes?.onError).toBe("continueErrorOutput");
      expect(
        (callHermes?.parameters?.options as { timeout?: number } | undefined)?.timeout,
      ).toBe(45000);

      const cbCheckNode = wf02.nodes.find((n) => n.id === "wf02-cb-check");
      if (!cbCheckNode) {
        throw new Error("Missing node wf02-cb-check in wf02-intake.json");
      }
      const cbRunner = new AsyncFunction(
        "$input",
        "$",
        "$execution",
        "$env",
        "require",
        "fetch",
        "AbortSignal",
        String(cbCheckNode.parameters.jsCode),
      );
      const runCheckCb = (inputJson: Record<string, unknown>) =>
        cbRunner.call(
          { helpers: createTaskRunnerHelpers() },
          { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] },
          (name: string) => {
            if (name === "When Called by WF-01") {
              return { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] };
            }
            return { first: () => ({ json: {} }), all: () => [] };
          },
          { id: "exec-rkb-live-109" },
          { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort) },
          nodeRequire,
          undefined,
          undefined,
        );

      // 1. /reset_preferensi increments session_epoch from default 1 -> 2 and rotates X-Hermes-Session-Id
      const chatTextReset = 7227123826;
      await redisCommand(redisPort, ["DEL", `session_epoch:${chatTextReset}`]);
      const textOut = await runRouteDeterministicNode({
        update_id: 9109001,
        chat_id: chatTextReset,
        from_id: chatTextReset,
        text: "/reset_preferensi",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-rkb-live-109-text",
      });
      expect(textOut[0]?.json.handled).toBe(false);
      expect(textOut[0]?.json.deterministic_route).toBe("hermes");
      expect(textOut[0]?.json.session_epoch).toBe(2);
      expect(await redisCommand(redisPort, ["GET", `session_epoch:${chatTextReset}`])).toBe("2");

      const cbTextOut = await runCheckCb(textOut[0]?.json ?? {});
      expect(cbTextOut[0]?.json.hermes_session_id).toBe(`rkb:tg:${chatTextReset}:v2`);
      expect(cbTextOut[0]?.json.hermes_session_key).toBe(`rkb:tg:${chatTextReset}:v2`);

      // 2. reset:profile callback increments session_epoch from default 1 -> 2 and rotates X-Hermes-Session-Id
      const chatCbReset = 7227123827;
      await redisCommand(redisPort, ["DEL", `session_epoch:${chatCbReset}`]);
      const cbResetOut = await runRouteDeterministicNode({
        update_id: 9109002,
        chat_id: chatCbReset,
        from_id: chatCbReset,
        text: "reset:profile",
        callback_query_id: "cbq-rkb-live-109",
        callback_data: "reset:profile",
        trace_id: "trace-rkb-live-109-cb",
      });
      expect(cbResetOut[0]?.json.handled).toBe(false);
      expect(cbResetOut[0]?.json.deterministic_route).toBe("hermes");
      expect(cbResetOut[0]?.json.session_epoch).toBe(2);
      expect(await redisCommand(redisPort, ["GET", `session_epoch:${chatCbReset}`])).toBe("2");

      const cbCallbackOut = await runCheckCb(cbResetOut[0]?.json ?? {});
      expect(cbCallbackOut[0]?.json.hermes_session_id).toBe(`rkb:tg:${chatCbReset}:v2`);
      expect(cbCallbackOut[0]?.json.hermes_session_key).toBe(`rkb:tg:${chatCbReset}:v2`);
    });

    test("RKB-LIVE-111: cancel:<order_id> dispatches to WF-06 and Log Delivery Error falls back via this.helpers.httpRequest without global fetch or AbortSignal", async () => {
      expect(wf02.active).toBe(false);
      expect(wf02.nodes.length).toBe(25);

      const routeNode = wf02.nodes.find((n) => n.id === "wf02-route-deterministic");
      const logErrNode = wf02.nodes.find((n) => n.id === "wf02-log-err");
      expect(routeNode).toBeDefined();
      expect(logErrNode).toBeDefined();

      const routeCode = String(routeNode?.parameters.jsCode ?? "");
      const logErrCode = String(logErrNode?.parameters.jsCode ?? "");
      expect(routeCode).not.toContain("fetch(");
      expect(routeCode).not.toContain("AbortSignal");
      expect(logErrCode).not.toContain("fetch(");
      expect(logErrCode).not.toContain("AbortSignal");

      const chatId = 1001;
      const orderId = "ORD-694341793";
      await redisCommand(redisPort, ["HSET", `session:${chatId}`, "order_id", orderId]);
      await redisCommand(redisPort, [
        "SET",
        `order:${orderId}:meta`,
        JSON.stringify({ chat_id: chatId, customer_name: "Budi" }),
      ]);
      await redisCommand(redisPort, ["SET", `order:${orderId}:status`, "PENDING_PAYMENT"]);

      let mockStatus = 200;
      const wf06Calls: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
      const tgCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const mockServer = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk.toString("utf8");
        });
        req.on("end", () => {
          const url = req.url ?? "";
          if (url === "/webhook/cancel-order") {
            wf06Calls.push({ url, headers: req.headers, body: raw });
            res.writeHead(mockStatus, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: mockStatus < 400 }));
            return;
          }
          if (url.endsWith("/sendMessage")) {
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(raw) as Record<string, unknown>;
            } catch {}
            tgCalls.push({ url, body: parsed });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, result: { message_id: 777 } }));
            return;
          }
          res.writeHead(404);
          res.end("not found");
        });
      });

      await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
      const addr = mockServer.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Failed to bind mock server");
      }
      const mockBaseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. cancel:<order_id> dispatches to WF-06 HTTP 200 -> cancel_dispatched
        const cancelOkOut = await runRouteDeterministicNode(
          {
            update_id: 9111001,
            chat_id: chatId,
            from_id: chatId,
            text: "",
            callback_query_id: "cbq-rkb-live-111-ok",
            callback_data: `cancel:${orderId}`,
            trace_id: "trace-rkb-live-111-ok",
          },
          {
            N8N_BASE_URL: mockBaseUrl,
            INTERNAL_WEBHOOK_SECRET: "rkb-test-secret",
          },
        );
        expect(cancelOkOut[0]?.json.deterministic_route).toBe("cancel_dispatched");
        expect(wf06Calls.length).toBe(1);
        expect(wf06Calls[0]?.headers["x-internal-secret"]).toBe("rkb-test-secret");

        // 2. cancel:<order_id> when WF-06 returns HTTP 500 -> cancel_failed
        mockStatus = 500;
        const cancelFailOut = await runRouteDeterministicNode(
          {
            update_id: 9111002,
            chat_id: chatId,
            from_id: chatId,
            text: "",
            callback_query_id: "cbq-rkb-live-111-fail",
            callback_data: `cancel:${orderId}`,
            trace_id: "trace-rkb-live-111-fail",
          },
          {
            N8N_BASE_URL: mockBaseUrl,
            INTERNAL_WEBHOOK_SECRET: "rkb-test-secret",
          },
        );
        expect(cancelFailOut[0]?.json.deterministic_route).toBe("cancel_failed");

        // 3. Log Delivery Error falls back via this.helpers.httpRequest on editMessageText 400
        const logRunner = new AsyncFunction(
          "$input",
          "$",
          "$execution",
          "$env",
          "require",
          "fetch",
          "AbortSignal",
          logErrCode,
        );
        const fallbackOut = await logRunner.call(
          { helpers: createTaskRunnerHelpers() },
          {
            first: () => ({
              json: {
                statusCode: 400,
                body: { description: "Bad Request: message to edit not found" },
              },
            }),
            all: () => [],
          },
          (name: string) => {
            if (name === "Has Valid Chat ID?") {
              return {
                first: () => ({
                  json: {
                    chat_id: chatId,
                    text: "<b>Fallback</b>",
                    parse_mode: "HTML",
                    tg_method: "editMessageText",
                    trace_id: "trace-rkb-live-111-tg",
                  },
                }),
                all: () => [],
              };
            }
            return { first: () => ({ json: {} }), all: () => [] };
          },
          { id: "exec-rkb-live-111" },
          { TELEGRAM_API_BASE: mockBaseUrl, TELEGRAM_BOT_TOKEN: "test-token" },
          nodeRequire,
          undefined,
          undefined,
        );
        expect(fallbackOut[0]?.json).toMatchObject({
          delivered: true,
          deliveryMode: "send_fallback",
        });
        expect(tgCalls.length).toBe(1);
        expect(tgCalls[0]?.body.chat_id).toBe(chatId);
      } finally {
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
    });

    test("RKB-LIVE-112: mandatory awaiting_confirm summary with katalog lookup, 3 buttons, checkout:confirm, and checkout:cancel", async () => {
      await redisCommand(redisPort, [
        "SET",
        "cache:katalog_kopi",
        JSON.stringify([
          {
            sku: "RKB-ARG-CIKAS",
            nama_produk: "Argopuro Cikasur",
            harga_100g_idr: 45000,
            harga_200g_idr: 85000,
            harga_1kg_idr: 380000,
            status_aktif: true,
          },
          {
            sku: "RKB-ARG-TESTER",
            nama_produk: "Arabika Argopuro Tester",
            harga_100g_idr: 30000,
            harga_200g_idr: null,
            harga_1kg_idr: null,
            status_aktif: true,
          },
        ]),
      ]);

      const chatId = 77110112;
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "customer_name",
        "Budi",
        "customer_email",
        "budi@example.com",
        "shipping_address",
        "Jl. Argopuro 12, Jember",
        "grind_size",
        "Whole Bean",
      ]);

      // 1. Returning user order callback -> awaiting_grind, then grind:Whole Bean -> awaiting_confirm summary
      const grindGateOut = await runRouteDeterministicNode({
        update_id: 9112001,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-112-order",
        callback_data: "order:RKB-ARG-CIKAS:100g",
        trace_id: "trace-112-order",
      });
      expect(grindGateOut[0]?.json.checkout_step).toBe("awaiting_grind");
      const summaryOut = await runRouteDeterministicNode({
        update_id: 91120011,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-112-grind",
        callback_data: "grind:Whole Bean",
        trace_id: "trace-112-grind",
      });
      const summaryJson = summaryOut[0]?.json ?? {};
      expect(summaryJson.handled).toBe(true);
      expect(summaryJson.deterministic_route).toBe("customer_form");
      expect(summaryJson.checkout_step).toBe("awaiting_confirm");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_confirm");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_sku"])).toBe("RKB-ARG-CIKAS");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_tier"])).toBe("100g");

      const summaryText = String(summaryJson.text || "");
      expect(summaryText).toContain("Argopuro Cikasur");
      expect(summaryText).toContain("Rp 45.000");
      expect(summaryText).toContain("Budi");
      expect(summaryText).toContain("budi@example.com");
      expect(summaryText).toContain("Jl. Argopuro 12, Jember");

      const kb = (summaryJson.reply_markup as { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> })?.inline_keyboard ?? [];
      const flatButtons = kb.flat();
      expect(flatButtons).toEqual([
        { text: "Konfirmasi & Bayar QRIS", callback_data: "checkout:confirm" },
        { text: "Ubah Data Pengiriman", callback_data: "checkout:edit" },
        { text: "Batal", callback_data: "checkout:cancel" },
      ]);
      for (const btn of flatButtons) {
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }

      // 2. Null price fallback -> no NaN or undefined
      await runRouteDeterministicNode({
        update_id: 9112002,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-112-null",
        callback_data: "order:RKB-ARG-TESTER:200g",
        trace_id: "trace-112-null",
      });
      const nullPriceOut = await runRouteDeterministicNode({
        update_id: 91120021,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-112-null-grind",
        callback_data: "grind:Whole Bean",
        trace_id: "trace-112-null-grind",
      });
      const nullText = String(nullPriceOut[0]?.json.text || "");
      expect(nullText).toContain("Arabika Argopuro Tester");
      expect(nullText).not.toContain("NaN");
      expect(nullText).not.toContain("undefined");

      // 3. Hermes order_draft confirmed=true -> awaiting_confirm (WF-07 not invoked)
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "pending_checkout_sku",
        "",
        "pending_checkout_tier",
        "",
        "checkout_step",
        "",
      ]);
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf07Calls: Array<Record<string, unknown>> = [];
      hermesHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Siap, pesanan Cikasur 200g dicatat.",
                    domain_status: "OK",
                    order_draft: {
                      sku: "RKB-ARG-CIKAS",
                      tier: "200g",
                      grind_size: "Whole Bean",
                      confirmed: true,
                    },
                  }),
                },
              },
            ],
          }),
        );
      };
      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9112003,
          chat_id: chatId,
          text: "Pesan Cikasur 200g",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-112-hermes",
        },
        "exec-112-hermes",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );
      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_confirm");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_sku"])).toBe("RKB-ARG-CIKAS");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_tier"])).toBe("200g");
      const sentMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"))?.payload;
      expect(String(sentMsg?.text || "")).toContain("Argopuro Cikasur");
      expect(String(sentMsg?.text || "")).toContain("Rp 85.000");
      const sentKb = ((sentMsg?.reply_markup as { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> })?.inline_keyboard ?? []).flat();
      expect(sentKb.map((b) => b.callback_data)).toEqual([
        "checkout:confirm",
        "checkout:edit",
        "checkout:cancel",
      ]);

      // 4. checkout:confirm -> checkout_delegate & clears pending_checkout_sku/tier/checkout_step
      const confirmOut = await runRouteDeterministicNode({
        update_id: 9112004,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-112-confirm",
        callback_data: "checkout:confirm",
        trace_id: "trace-112-confirm",
      });
      expect(confirmOut[0]?.json.deterministic_route).toBe("checkout_delegate");
      expect(confirmOut[0]?.json.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: "0.2", grind_size: "Whole Bean" }]);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_sku"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_tier"])).toBe("");

      // 5. Affirmative text "ya" while awaiting_confirm -> checkout_delegate
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "100g",
        "checkout_step",
        "awaiting_confirm",
      ]);
      const yaOut = await runRouteDeterministicNode({
        update_id: 9112005,
        chat_id: chatId,
        from_id: chatId,
        text: "ya",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-112-ya",
      });
      expect(yaOut[0]?.json.deterministic_route).toBe("checkout_delegate");
      expect(yaOut[0]?.json.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: "0.1", grind_size: "Whole Bean" }]);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("");

      // 6. checkout:cancel -> clears pending checkout while preserving customer profile + menu button
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "100g",
        "checkout_step",
        "awaiting_confirm",
      ]);
      const cancelOut = await runRouteDeterministicNode({
        update_id: 9112006,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-112-cancel",
        callback_data: "checkout:cancel",
        trace_id: "trace-112-cancel",
      });
      const cancelJson = cancelOut[0]?.json ?? {};
      expect(cancelJson.handled).toBe(true);
      expect(cancelJson.deterministic_route).toBe("checkout_cancel");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_sku"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "pending_checkout_tier"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "customer_name"])).toBe("Budi");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "customer_email"])).toBe("budi@example.com");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "shipping_address"])).toBe("Jl. Argopuro 12, Jember");
      const cancelKb = ((cancelJson.reply_markup as { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> })?.inline_keyboard ?? []).flat();
      expect(cancelKb).toEqual([{ text: "Lihat Menu Kopi", callback_data: "menu" }]);
    });
  });

  describe("RKB-119: grind_size and brewing_method_confirmed gate in WF-02", () => {
    const setupCustomerSession = async (chatId: number, extra: string[] = []) => {
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "customer_name",
        "Budi",
        "customer_email",
        "budi@example.com",
        "shipping_address",
        "Jl. Argopuro 12, Jember",
        ...extra,
      ]);
    };

    test("blocks WF-07 checkout and prompts for brewing method when ground coffee has brewing_method_confirmed=false", async () => {
      const chatId = 9119001;
      await setupCustomerSession(chatId);
      const wf07Calls: Array<Record<string, unknown>> = [];
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;

      hermesHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Cikasur 200g Giling Sedang dicatat.",
                    domain_status: "OK",
                    order_draft: {
                      sku: "RKB-ARG-CIKAS",
                      tier: "200g",
                      grind_size: "Giling Sedang",
                      brewing_method_confirmed: false,
                      confirmed: true,
                    },
                  }),
                },
              },
            ],
          }),
        );
      };

      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9119001,
          chat_id: chatId,
          text: "Pesan Cikasur 200g giling sedang",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-119-unconfirmed",
        },
        "exec-119-unconfirmed",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Giling Sedang");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("false");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).not.toBe("awaiting_confirm");

      const sentMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"))?.payload;
      expect(String(sentMsg?.text || "").toLowerCase()).toMatch(/seduh|giling/);

      // Direct checkout:confirm callback must also be blocked when brewing_method_confirmed=false
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9119002,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-119-blocked",
          callback_data: "checkout:confirm",
          trace_id: "trace-119-blocked",
        },
        "exec-119-blocked",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );
      expect(wf07Calls.length).toBe(0);
    });

    test("resets brewing_method_confirmed to false in session:{chat_id} when grind_size changes and blocks checkout until re-confirmed", async () => {
      const chatId = 9119002;
      await setupCustomerSession(chatId, [
        "grind_size",
        "Giling Sedang",
        "brewing_method_confirmed",
        "true",
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "200g",
      ]);

      const wf07Calls: Array<Record<string, unknown>> = [];
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;

      hermesHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Gilingan diubah ke Giling Halus.",
                    domain_status: "OK",
                    order_draft: {
                      sku: "RKB-ARG-CIKAS",
                      tier: "200g",
                      grind_size: "Giling Halus",
                      brewing_method_confirmed: true,
                      confirmed: true,
                    },
                  }),
                },
              },
            ],
          }),
        );
      };

      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9119003,
          chat_id: chatId,
          text: "Ganti ke giling halus ya",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-119-change-grind",
        },
        "exec-119-change-grind",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Giling Halus");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("false");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).not.toBe("awaiting_confirm");

      // Re-confirming Giling Halus unblocks checkout
      hermesHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Siap, Giling Halus untuk Espresso dikonfirmasi.",
                    domain_status: "OK",
                    order_draft: {
                      sku: "RKB-ARG-CIKAS",
                      tier: "200g",
                      grind_size: "Giling Halus",
                      brewing_method_confirmed: true,
                      confirmed: true,
                    },
                  }),
                },
              },
            ],
          }),
        );
      };

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9119004,
          chat_id: chatId,
          text: "Ya, untuk espresso",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-119-reconfirm",
        },
        "exec-119-reconfirm",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("true");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_confirm");

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9119005,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-119-reconfirm",
          callback_data: "checkout:confirm",
          trace_id: "trace-119-reconfirm-cb",
        },
        "exec-119-reconfirm-cb",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );
      expect(wf07Calls.length).toBe(1);
    });

    test("Whole Bean with confirmed=true proceeds to WF-07 checkout without brewing_method_confirmed and preserves WF-02 node budget", async () => {
      expect(wf02.active).toBe(false);
      expect(wf02.nodes.length).toBeLessThanOrEqual(25);

      const chatId = 9119003;
      await setupCustomerSession(chatId);
      const wf07Calls: Array<Record<string, unknown>> = [];
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;

      hermesHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Siap, Cikasur 200g Whole Bean dicatat.",
                    domain_status: "OK",
                    order_draft: {
                      sku: "RKB-ARG-CIKAS",
                      tier: "200g",
                      grind_size: "Whole Bean",
                      confirmed: true,
                    },
                  }),
                },
              },
            ],
          }),
        );
      };

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9119006,
          chat_id: chatId,
          text: "Pesan Cikasur 200g biji utuh",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-119-whole-bean",
        },
        "exec-119-whole-bean",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Whole Bean");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_confirm");

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9119007,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-119-whole-bean",
          callback_data: "checkout:confirm",
          trace_id: "trace-119-whole-bean-cb",
        },
        "exec-119-whole-bean-cb",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(wf07Calls.length).toBe(1);
      expect(wf07Calls[0]?.items).toEqual([{ sku: "RKB-ARG-CIKAS", qty_kg: "0.2", grind_size: "Whole Bean" }]);
    });

    test("TKT-024: forwards grind_size from session:{chat_id} into WF-07 items[0].grind_size via delegateCheckout", async () => {
      const chatId = 12345;
      await setupCustomerSession(chatId, [
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "200g",
        "grind_size",
        "Giling Sedang",
        "brewing_method_confirmed",
        "true",
      ]);
      const wf07Calls: Array<Record<string, unknown>> = [];
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;

      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9124001,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-tkt024-grind",
          callback_data: "checkout:confirm",
          trace_id: "trace-tkt024-grind",
        },
        "exec-tkt024-grind",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(wf07Calls.length).toBe(1);
      expect(wf07Calls[0]?.items).toEqual([
        { sku: "RKB-ARG-CIKAS", qty_kg: "0.2", grind_size: "Giling Sedang" },
      ]);
    });
  });

  describe("TKT-027: WF-02 awaiting_grind intake gate & empty-grind rejection", () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...args: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

    function runRouteDeterministicNode(
      inputJson: Record<string, unknown>,
      envVars: Record<string, string> = {},
    ) {
      const node = wf02.nodes.find((n) => n.id === "wf02-route-deterministic");
      if (!node) {
        throw new Error("Missing node wf02-route-deterministic in wf02-intake.json");
      }
      const runner = new AsyncFunction(
        "$input",
        "$",
        "$execution",
        "$env",
        "require",
        "fetch",
        "AbortSignal",
        String(node.parameters.jsCode),
      );
      return runner.call(
        { helpers: createTaskRunnerHelpers() },
        { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] },
        (name: string) => {
          if (name === "When Called by WF-01") {
            return { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] };
          }
          return { first: () => ({ json: {} }), all: () => [] };
        },
        { id: "exec-tkt027" },
        { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort), ...envVars },
        nodeRequire,
        undefined,
        undefined,
      );
    }

    test("clean session /order RKB-ARG-CIKAS 100g enters awaiting_grind with 2x2 grind inline_keyboard", async () => {
      const chatId = 9270001;
      await redisCommand(redisPort, ["DEL", `session:${chatId}`]);

      const out = await runRouteDeterministicNode({
        update_id: 9270001,
        chat_id: chatId,
        text: "/order RKB-ARG-CIKAS 100g",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt027-clean-order",
      });

      expect(out[0]?.json.handled).toBe(true);
      expect(out[0]?.json.deterministic_route).toBe("customer_form");
      expect(out[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_grind");

      const kb = (out[0]?.json.reply_markup as { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> })?.inline_keyboard ?? [];
      expect(kb.length).toBe(2);
      const cbData = kb.flat().map((b) => b.callback_data);
      expect(cbData).toEqual([
        "grind:Whole Bean",
        "grind:Giling Kasar",
        "grind:Giling Sedang",
        "grind:Giling Halus",
      ]);
      for (const cb of cbData) {
        expect(Buffer.byteLength(cb, "utf8")).toBeLessThanOrEqual(64);
      }
    });

    test("grind:Giling Sedang requires brew_confirm:true while grind:Whole Bean advances directly to awaiting_name", async () => {
      const chatId = 9270002;
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "200g",
        "checkout_step",
        "awaiting_grind",
      ]);

      const groundOut = await runRouteDeterministicNode({
        update_id: 9270002,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt027-sedang",
        callback_data: "grind:Giling Sedang",
        trace_id: "trace-tkt027-sedang",
      });
      expect(groundOut[0]?.json.handled).toBe(true);
      expect(groundOut[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Giling Sedang");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("false");

      const groundBtns = ((groundOut[0]?.json.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> })?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
      expect(groundBtns).toContain("brew_confirm:true");
      expect(groundBtns).toContain("grind:reset");

      const brewConfirmOut = await runRouteDeterministicNode({
        update_id: 9270003,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt027-brew",
        callback_data: "brew_confirm:true",
        trace_id: "trace-tkt027-brew",
      });
      expect(brewConfirmOut[0]?.json.handled).toBe(true);
      expect(brewConfirmOut[0]?.json.checkout_step).toBe("awaiting_name");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("true");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_name");

      // Changing grind to Giling Kasar resets brewing_method_confirmed to false
      const changeOut = await runRouteDeterministicNode({
        update_id: 9270004,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt027-kasar",
        callback_data: "grind:Giling Kasar",
        trace_id: "trace-tkt027-kasar",
      });
      expect(changeOut[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Giling Kasar");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("false");

      // grind:reset clears grind_size and re-prompts 4 grind buttons
      const resetOut = await runRouteDeterministicNode({
        update_id: 9270005,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt027-reset",
        callback_data: "grind:reset",
        trace_id: "trace-tkt027-reset",
      });
      expect(resetOut[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("");
      const resetBtns = ((resetOut[0]?.json.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> })?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
      expect(resetBtns).toContain("grind:Whole Bean");

      // grind:Whole Bean advances directly to awaiting_name
      const wholeOut = await runRouteDeterministicNode({
        update_id: 9270006,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt027-whole",
        callback_data: "grind:Whole Bean",
        trace_id: "trace-tkt027-whole",
      });
      expect(wholeOut[0]?.json.checkout_step).toBe("awaiting_name");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Whole Bean");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("true");
    });

    test("free-text fallback at awaiting_grind and /order <SKU> <qty> <grind> skip awaiting_grind", async () => {
      const chatText = 9270003;
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatText}`,
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "100g",
        "checkout_step",
        "awaiting_grind",
      ]);

      const kasarOut = await runRouteDeterministicNode({
        update_id: 9270010,
        chat_id: chatText,
        text: "kasar",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt027-text-kasar",
      });
      expect(kasarOut[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatText}`, "grind_size"])).toBe("Giling Kasar");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatText}`, "brewing_method_confirmed"])).toBe("false");

      const yaOut = await runRouteDeterministicNode({
        update_id: 9270011,
        chat_id: chatText,
        text: "ya",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt027-text-ya",
      });
      expect(yaOut[0]?.json.checkout_step).toBe("awaiting_name");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatText}`, "brewing_method_confirmed"])).toBe("true");

      // /order RKB-ARG-CIKAS 100g whole on clean session skips awaiting_grind
      const chatArg = 9270004;
      await redisCommand(redisPort, ["DEL", `session:${chatArg}`]);
      const argOut = await runRouteDeterministicNode({
        update_id: 9270012,
        chat_id: chatArg,
        text: "/order RKB-ARG-CIKAS 100g whole",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt027-order-arg",
      });
      expect(argOut[0]?.json.checkout_step).toBe("awaiting_name");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatArg}`, "grind_size"])).toBe("Whole Bean");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatArg}`, "brewing_method_confirmed"])).toBe("true");
    });

    test("stale brew_confirm:true without grind_size does NOT set brewing_method_confirmed and re-prompts grind buttons", async () => {
      const chatId = 9270005;
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "100g",
        "checkout_step",
        "awaiting_grind",
      ]);

      const out = await runRouteDeterministicNode({
        update_id: 9270020,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt027-stale-brew",
        callback_data: "brew_confirm:true",
        trace_id: "trace-tkt027-stale-brew",
      });

      expect(out[0]?.json.handled).toBe(true);
      expect(out[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).not.toBe("true");
      const btns = ((out[0]?.json.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> })?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
      expect(btns).toContain("grind:Whole Bean");
      expect(btns).toContain("grind:Giling Sedang");
    });

    test("checkout:confirm and awaiting_confirm text 'ya' reject empty grind_size and route to awaiting_grind without calling WF-07", async () => {
      const chatId = 9270006;
      await redisCommand(redisPort, ["DEL", `session:${chatId}`]);
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "customer_name",
        "Budi",
        "customer_email",
        "budi@example.com",
        "shipping_address",
        "Jl. Argopuro 12, Jember",
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "200g",
        "checkout_step",
        "awaiting_confirm",
      ]);

      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf07Calls: Array<Record<string, unknown>> = [];

      // 1. checkout:confirm callback with empty grind_size
      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9270030,
          chat_id: chatId,
          from_id: chatId,
          text: "",
          callback_query_id: "cbq-tkt027-empty-grind-confirm",
          callback_data: "checkout:confirm",
          trace_id: "trace-tkt027-empty-cb",
        },
        "exec-tkt027-empty-cb",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_grind");
      const cbMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"))?.payload;
      const cbBtns = ((cbMsg?.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> })?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
      expect(cbBtns).toContain("grind:Whole Bean");

      // 2. awaiting_confirm text "ya" with empty grind_size
      await redisCommand(redisPort, ["HSET", `session:${chatId}`, "checkout_step", "awaiting_confirm"]);
      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9270031,
          chat_id: chatId,
          text: "ya",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-tkt027-empty-ya",
        },
        "exec-tkt027-empty-ya",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );

      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).toBe("awaiting_grind");
      const yaMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"))?.payload;
      const yaBtns = ((yaMsg?.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> })?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
      expect(yaBtns).toContain("grind:Whole Bean");
    });

    test("/reset_preferensi clears grind_size and brewing_method_confirmed so subsequent /order enters awaiting_grind", async () => {
      const chatId = 9270007;
      await redisCommand(redisPort, ["DEL", `session:${chatId}`]);
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "grind_size",
        "Whole Bean",
        "brewing_method_confirmed",
        "true",
      ]);

      const resetOut = await runRouteDeterministicNode({
        update_id: 9270040,
        chat_id: chatId,
        text: "/reset_preferensi",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt027-reset-pref",
      });
      expect(resetOut[0]?.json.handled).toBe(false);
      expect(resetOut[0]?.json.deterministic_route).toBe("hermes");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBeNull();
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBeNull();

      const orderOut = await runRouteDeterministicNode({
        update_id: 9270041,
        chat_id: chatId,
        text: "/order RKB-ARG-CIKAS 100g",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt027-after-reset",
      });
      expect(orderOut[0]?.json.handled).toBe(true);
      expect(orderOut[0]?.json.checkout_step).toBe("awaiting_grind");
    });
  });

  describe("TKT-029: WF-02 per-order grind_size reset & Grind Size summary label", () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...args: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

    function runRouteDeterministicNode(
      inputJson: Record<string, unknown>,
      envVars: Record<string, string> = {},
    ) {
      const node = wf02.nodes.find((n) => n.id === "wf02-route-deterministic");
      if (!node) {
        throw new Error("Missing node wf02-route-deterministic in wf02-intake.json");
      }
      const runner = new AsyncFunction(
        "$input",
        "$",
        "$execution",
        "$env",
        "require",
        "fetch",
        "AbortSignal",
        String(node.parameters.jsCode),
      );
      return runner.call(
        { helpers: createTaskRunnerHelpers() },
        { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] },
        (name: string) => {
          if (name === "When Called by WF-01") {
            return { first: () => ({ json: inputJson }), all: () => [{ json: inputJson }] };
          }
          return { first: () => ({ json: {} }), all: () => [] };
        },
        { id: "exec-tkt029" },
        { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort), ...envVars },
        nodeRequire,
        undefined,
        undefined,
      );
    }

    test("new order without explicit grind resets prior grind_size & brewing_method_confirmed across /order, order: callback, and Hermes order_draft", async () => {
      const chatId = 9290001;
      await redisCommand(redisPort, ["DEL", `session:${chatId}`]);
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "grind_size",
        "Giling Sedang",
        "brewing_method_confirmed",
        "true",
        "customer_name",
        "Budi",
        "customer_email",
        "budi@example.com",
        "shipping_address",
        "Jl. Argopuro 12, Jember",
      ]);

      // 1. /order without explicit grind resets grind_size & brewing_method_confirmed
      const cmdOut = await runRouteDeterministicNode({
        update_id: 9290001,
        chat_id: chatId,
        text: "/order RKB-ARG-CIKAS 100g",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt029-cmd-reset",
      });
      expect(cmdOut[0]?.json.handled).toBe(true);
      expect(cmdOut[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("false");

      // 2. order:<SKU>:<tier> callback resets grind_size & brewing_method_confirmed
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "grind_size",
        "Giling Sedang",
        "brewing_method_confirmed",
        "true",
      ]);
      const cbOut = await runRouteDeterministicNode({
        update_id: 9290002,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt029-order",
        callback_data: "order:RKB-ARG-CIKAS:100g",
        trace_id: "trace-tkt029-cb-reset",
      });
      expect(cbOut[0]?.json.handled).toBe(true);
      expect(cbOut[0]?.json.checkout_step).toBe("awaiting_grind");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("false");

      // 3. Hermes order_draft without grind_size resets prior grind_size & prompts for Grind Size
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "grind_size",
        "Giling Sedang",
        "brewing_method_confirmed",
        "true",
        "checkout_step",
        "",
      ]);
      const triggerName = wf02.nodes.find(
        (n) => n.type === "n8n-nodes-base.executeWorkflowTrigger",
      )!.name;
      const wf07Calls: Array<Record<string, unknown>> = [];
      hermesHandler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "Siap, pesanan Cikasur 200g dicatat.",
                    domain_status: "OK",
                    order_draft: {
                      sku: "RKB-ARG-CIKAS",
                      tier: "200g",
                      confirmed: true,
                    },
                  }),
                },
              },
            ],
          }),
        );
      };
      tgCalls = [];
      await executeWorkflowGraph(
        wf02,
        triggerName,
        {
          update_id: 9290003,
          chat_id: chatId,
          text: "Pesan Cikasur 200g",
          callback_query_id: "",
          callback_data: "",
          trace_id: "trace-tkt029-hermes-reset",
        },
        "exec-tkt029-hermes-reset",
        { redisPort, isRedisDown: () => forceRedisDown, hermesPort, tgMockPort, wf07Calls, wf02, backgroundTasks: [] },
      );
      expect(wf07Calls.length).toBe(0);
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "checkout_step"])).not.toBe("awaiting_confirm");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("false");
      const hermesMsg = tgCalls.find((c) => c.endpoint.endsWith("/sendMessage"))?.payload;
      expect(String(hermesMsg?.text || "")).toContain("Grind Size");
    });

    test("checkout:edit preserves grind_size & brewing_method_confirmed and explicit /order <SKU> <qty> whole sets Whole Bean", async () => {
      const chatId = 9290002;
      await redisCommand(redisPort, ["DEL", `session:${chatId}`]);
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "grind_size",
        "Giling Sedang",
        "brewing_method_confirmed",
        "true",
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "200g",
        "customer_name",
        "Budi",
        "customer_email",
        "budi@example.com",
        "shipping_address",
        "Jl. Argopuro 12, Jember",
        "checkout_step",
        "awaiting_confirm",
      ]);

      const editOut = await runRouteDeterministicNode({
        update_id: 9290010,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt029-edit",
        callback_data: "checkout:edit",
        trace_id: "trace-tkt029-edit",
      });
      expect(editOut[0]?.json.handled).toBe(true);
      expect(editOut[0]?.json.checkout_step).toBe("awaiting_name");
      expect(String(editOut[0]?.json.text || "")).toContain("Grind Size: <b>Giling Sedang</b>");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "grind_size"])).toBe("Giling Sedang");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatId}`, "brewing_method_confirmed"])).toBe("true");

      // Explicit /order <SKU> <qty> whole sets Whole Bean, confirmed, and enters awaiting_name
      const chatExplicit = 9290003;
      await redisCommand(redisPort, ["DEL", `session:${chatExplicit}`]);
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatExplicit}`,
        "grind_size",
        "Giling Halus",
        "brewing_method_confirmed",
        "false",
      ]);
      const explicitOut = await runRouteDeterministicNode({
        update_id: 9290011,
        chat_id: chatExplicit,
        text: "/order RKB-ARG-CIKAS 100g whole",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt029-explicit-whole",
      });
      expect(explicitOut[0]?.json.handled).toBe(true);
      expect(explicitOut[0]?.json.checkout_step).toBe("awaiting_name");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatExplicit}`, "grind_size"])).toBe("Whole Bean");
      expect(await redisCommand(redisPort, ["HGET", `session:${chatExplicit}`, "brewing_method_confirmed"])).toBe("true");
    });

    test("awaiting_confirm renders Grind Size directly below Kemasan and awaiting_grind uses Grind Size without Gilingan", async () => {
      const chatId = 9290004;
      await redisCommand(redisPort, ["DEL", `session:${chatId}`]);
      await redisCommand(redisPort, [
        "HSET",
        `session:${chatId}`,
        "pending_checkout_sku",
        "RKB-ARG-CIKAS",
        "pending_checkout_tier",
        "200g",
        "checkout_step",
        "awaiting_grind",
      ]);

      // 1. Initial 4-button awaiting_grind prompt
      const initGrindOut = await runRouteDeterministicNode({
        update_id: 9290020,
        chat_id: chatId,
        text: "/order RKB-ARG-CIKAS 200g",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt029-init-grind",
      });
      const initGrindText = String(initGrindOut[0]?.json.text || "");
      expect(initGrindText).toContain("Grind Size");
      expect(initGrindText).not.toContain("Gilingan");

      // 2. Konfirmasi Metode Seduh prompt (Giling Sedang)
      const selectSedangOut = await runRouteDeterministicNode({
        update_id: 9290021,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt029-sedang",
        callback_data: "grind:Giling Sedang",
        trace_id: "trace-tkt029-sedang",
      });
      const sedangText = String(selectSedangOut[0]?.json.text || "");
      expect(sedangText).toContain("Grind Size");
      expect(sedangText).not.toContain("Gilingan");
      const sedangBtns = ((selectSedangOut[0]?.json.reply_markup as { inline_keyboard?: Array<Array<{ text: string }>> })?.inline_keyboard ?? []).flat().map((b) => b.text);
      expect(sedangBtns.join(" ")).not.toContain("Gilingan");
      expect(sedangBtns.join(" ")).toContain("Grind Size");

      // 3. Confirm brew method -> awaiting_name -> awaiting_email -> awaiting_address -> awaiting_confirm
      await runRouteDeterministicNode({
        update_id: 9290022,
        chat_id: chatId,
        from_id: chatId,
        text: "",
        callback_query_id: "cbq-tkt029-brew",
        callback_data: "brew_confirm:true",
        trace_id: "trace-tkt029-brew",
      });
      await runRouteDeterministicNode({
        update_id: 9290023,
        chat_id: chatId,
        text: "Budi Santoso",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt029-name",
      });
      await runRouteDeterministicNode({
        update_id: 9290024,
        chat_id: chatId,
        text: "budi@example.com",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt029-email",
      });
      const confirmOut = await runRouteDeterministicNode({
        update_id: 9290025,
        chat_id: chatId,
        text: "Jl. Argopuro 12, Jember",
        callback_query_id: "",
        callback_data: "",
        trace_id: "trace-tkt029-addr",
      });
      expect(confirmOut[0]?.json.checkout_step).toBe("awaiting_confirm");
      const confirmText = String(confirmOut[0]?.json.text || "");
      expect(confirmText).toContain("<b>Konfirmasi Pesanan</b>");
      expect(confirmText).toContain("Kemasan: <b>200g</b>\nGrind Size: <b>Giling Sedang</b>");
      expect(confirmText).not.toContain("Gilingan");
    });
  });
});
