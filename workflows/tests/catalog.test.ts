import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as path from "node:path";

const nodeRequire = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF03_PATH = path.join(REPO_ROOT, "workflows", "wf03-refresh-catalog.json");

interface N8nNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  onError?: string;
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
  nodes: N8nNode[];
  connections: Record<string, { main?: N8nConnectionTarget[][] }>;
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;

function loadWf03(): N8nWorkflow {
  return JSON.parse(readFileSync(WF03_PATH, "utf8")) as N8nWorkflow;
}

function getNodeById(wf: N8nWorkflow, id: string): N8nNode {
  const node = wf.nodes.find((n) => n.id === id);
  if (!node) {
    throw new Error(`Missing node ${id} in wf03-refresh-catalog.json`);
  }
  return node;
}

function evalExpression(
  expr: string,
  $json: Record<string, unknown>,
  $env: Record<string, string | undefined>,
  lookup: Record<string, Record<string, unknown>> = {},
): unknown {
  const body = expr.startsWith("={{") && expr.endsWith("}}") ? expr.slice(3, -2).trim() : expr;
  const $ = (nodeName: string) => ({
    first: () => (lookup[nodeName] ? { json: lookup[nodeName] } : undefined),
    all: () => (lookup[nodeName] ? [{ json: lookup[nodeName] }] : []),
  });
  const fn = new Function("$json", "$env", "$", `return (${body});`) as (
    json: Record<string, unknown>,
    env: Record<string, string | undefined>,
    nodeLookup: typeof $,
  ) => unknown;
  return fn($json, $env, $);
}

async function runCodeNode(
  jsCode: string,
  inputJson: Record<string, unknown>,
  envVars: Record<string, string | undefined>,
  lookup: Record<string, Record<string, unknown>> = {},
): Promise<Array<{ json: Record<string, unknown> }>> {
  const $input = {
    first: () => ({ json: inputJson }),
    all: () => [{ json: inputJson }],
  };
  const $ = (nodeName: string) => ({
    first: () => ({ json: lookup[nodeName] ?? {} }),
    all: () => [{ json: lookup[nodeName] ?? {} }],
  });
  const runner = new AsyncFunction("$input", "$", "$env", "require", jsCode);
  return runner($input, $, envVars, nodeRequire);
}

async function withMockRedisServer(
  reply: string,
  fn: (port: number, received: string[]) => Promise<void>,
): Promise<void> {
  const received: string[] = [];
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      received.push(chunk.toString("utf8"));
      socket.write(reply);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind ephemeral mock Redis server");
  }

  try {
    await fn(addr.port, received);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("WF-03 Refresh Catalog Pre-Prod $env.* Parameterization (RKB-23)", () => {
  test("preserves active=false and <= 25 nodes (22 nodes)", () => {
    const wf = loadWf03();
    expect(wf.active).toBe(false);
    expect(wf.nodes).toHaveLength(22);
    expect(wf.nodes.length).toBeLessThanOrEqual(25);
  });

  test("wf03-verify-admin checks $env.ADMIN_CHAT_ID allowlist and fails closed (403) when unset or empty", () => {
    const wf = loadWf03();
    const verifyNode = getNodeById(wf, "wf03-verify-admin");
    const conditions = (
      verifyNode.parameters.conditions as {
        conditions: Array<{ leftValue: string }>;
      }
    ).conditions;

    expect(conditions).toHaveLength(1);
    const leftValue = conditions[0]?.leftValue ?? "";

    expect(leftValue).toContain("$env.ADMIN_CHAT_ID");
    expect(leftValue).not.toContain("'ADMIN_CHAT_ID'");
    expect(leftValue).not.toContain('"ADMIN_CHAT_ID"');
    expect(leftValue).not.toContain("'RKB_ADMIN_CHAT_ID'");
    expect(leftValue).not.toContain('"RKB_ADMIN_CHAT_ID"');

    // Unset or empty env must fail closed
    expect(evalExpression(leftValue, { body: { admin_chat_id: "" } }, {})).toBe(false);
    expect(
      evalExpression(leftValue, { body: { admin_chat_id: "12345" } }, { ADMIN_CHAT_ID: "" }),
    ).toBe(false);
    expect(
      evalExpression(
        leftValue,
        { body: { admin_chat_id: "ADMIN_CHAT_ID" } },
        { ADMIN_CHAT_ID: undefined },
      ),
    ).toBe(false);

    // Comma-separated trimmed allowlist matches authorized admin and rejects others
    expect(
      evalExpression(
        leftValue,
        { body: { admin_chat_id: "67890" } },
        { ADMIN_CHAT_ID: "12345, 67890" },
      ),
    ).toBe(true);
    expect(
      evalExpression(
        leftValue,
        { body: { admin_chat_id: "99999" } },
        { ADMIN_CHAT_ID: "12345, 67890" },
      ),
    ).toBe(false);

    // False branch routes to 403 Respond node
    const falseTargets = wf.connections["Verify Admin Whitelist"]?.main?.[1] ?? [];
    expect(falseTargets.some((t) => t.node === "Respond 403 Forbidden")).toBe(true);
    const respond403 = getNodeById(wf, "wf03-respond-forbidden");
    expect((respond403.parameters.options as { responseCode: number }).responseCode).toBe(403);
  });

  test("wf03-read-sheets uses $env.KATALOG_KOPI_DOC_ID and binds rkb-google-sheets-sa", () => {
    const wf = loadWf03();
    const sheetsNode = getNodeById(wf, "wf03-read-sheets");

    expect(sheetsNode.type).toBe("n8n-nodes-base.googleSheets");
    expect(sheetsNode.parameters.documentId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.KATALOG_KOPI_DOC_ID }}",
    });
    expect(sheetsNode.credentials?.googleApi).toEqual({
      id: "rkb-google-sheets-sa",
      name: "RKB Google Sheets SA",
    });
  });

  test("all 4 Redis lock Code nodes parameterize $env.REDIS_HOST and $env.REDIS_PORT with dev fallbacks", () => {
    const wf = loadWf03();
    const redisNodeIds = [
      "wf03-acquire-lock",
      "wf03-release-lock-ok",
      "wf03-release-lock-schema-err",
      "wf03-release-lock-transport-err",
    ];

    for (const id of redisNodeIds) {
      const node = getNodeById(wf, id);
      const jsCode = String(node.parameters.jsCode ?? "");
      expect(jsCode).toContain("$env.REDIS_HOST || 'rkb-redis'");
      expect(jsCode).toContain("Number($env.REDIS_PORT || 6379)");
      expect(jsCode).not.toContain("{ host: 'rkb-redis', port: 6379 }");
    }
  });

  test("wf03-acquire-lock and wf03-release-lock-ok connect to custom $env.REDIS_HOST and $env.REDIS_PORT", async () => {
    const wf = loadWf03();
    const acquireCode = String(getNodeById(wf, "wf03-acquire-lock").parameters.jsCode ?? "");
    const releaseCode = String(getNodeById(wf, "wf03-release-lock-ok").parameters.jsCode ?? "");

    await withMockRedisServer("+OK\r\n", async (port, received) => {
      const out = await runCodeNode(
        acquireCode,
        { lockToken: "tok-rkb-23" },
        { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port) },
      );
      expect(out[0]?.json.result).toBe("OK");
      expect(received[0]).toContain("lock:refresh:katalog_kopi");
      expect(received[0]).toContain("tok-rkb-23");
    });

    await withMockRedisServer(":1\r\n", async (port, received) => {
      const out = await runCodeNode(
        releaseCode,
        {},
        { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port) },
        { "Prepare Lock Token": { lockToken: "tok-rkb-23" } },
      );
      expect(out[0]?.json.released).toBe(true);
      expect(out[0]?.json.result).toBe(1);
      expect(received[0]).toContain("EVAL");
      expect(received[0]).toContain("tok-rkb-23");
    });
  });
});

describe("WF-03 4-Minute Schedule Trigger & Webhook Response Guards (RKB-203)", () => {
  test("preserves active=false, 22 nodes (<= 25), and includes Schedule Trigger (4 min) connected to Prepare Lock Token", () => {
    const wf = loadWf03();
    expect(wf.active).toBe(false);
    expect(wf.nodes).toHaveLength(22);
    expect(wf.nodes.length).toBeLessThanOrEqual(25);

    const scheduleNode = getNodeById(wf, "wf03-schedule-trigger");
    expect(scheduleNode.name).toBe("Schedule Trigger (4 min)");
    expect(scheduleNode.type).toBe("n8n-nodes-base.scheduleTrigger");
    expect(scheduleNode.typeVersion).toBe(1.2);
    expect(scheduleNode.parameters.rule).toEqual({
      interval: [{ field: "cronExpression", expression: "*/4 * * * *" }],
    });

    const targets = wf.connections["Schedule Trigger (4 min)"]?.main?.[0] ?? [];
    expect(targets.some((t) => t.node === "Prepare Lock Token")).toBe(true);
  });

  test("Prepare Lock Token sets trigger_source='webhook' when headers present and 'schedule' when absent", async () => {
    const wf = loadWf03();
    const prepareCode = String(getNodeById(wf, "wf03-prepare-lock").parameters.jsCode ?? "");

    const webhookOut = await runCodeNode(
      prepareCode,
      { headers: { "x-admin-secret": "secret" }, body: { admin_chat_id: "12345" } },
      {},
    );
    expect(webhookOut[0]?.json.trigger_source).toBe("webhook");
    expect(webhookOut[0]?.json.lockKey).toBe("lock:refresh:katalog_kopi");
    expect(webhookOut[0]?.json.cacheKey).toBe("cache:katalog_kopi");
    expect(webhookOut[0]?.json.ttlSeconds).toBe(300);
    expect(webhookOut[0]?.json.lockPx).toBe(5000);
    expect(webhookOut[0]?.json.requestedBy).toBe("12345");

    const scheduleOut = await runCodeNode(prepareCode, {}, {});
    expect(scheduleOut[0]?.json.trigger_source).toBe("schedule");
    expect(scheduleOut[0]?.json.lockKey).toBe("lock:refresh:katalog_kopi");
    expect(scheduleOut[0]?.json.cacheKey).toBe("cache:katalog_kopi");
    expect(scheduleOut[0]?.json.ttlSeconds).toBe(300);
    expect(scheduleOut[0]?.json.lockPx).toBe(5000);
    expect(scheduleOut[0]?.json.requestedBy).toBeNull();
  });

  test("all 4 reachable Respond to Webhook nodes are guarded by Is Webhook? if nodes", () => {
    const wf = loadWf03();
    const guardedPairs: Array<{ guardId: string; guardName: string; respondName: string }> = [
      { guardId: "wf03-is-webhook-ok", guardName: "Is Webhook? (200)", respondName: "Respond 200 OK" },
      {
        guardId: "wf03-is-webhook-locked",
        guardName: "Is Webhook? (409)",
        respondName: "Respond 409 Locked",
      },
      {
        guardId: "wf03-is-webhook-schema-err",
        guardName: "Is Webhook? (422)",
        respondName: "Respond 422 Schema Invalid",
      },
      {
        guardId: "wf03-is-webhook-unavailable",
        guardName: "Is Webhook? (503)",
        respondName: "Respond 503 Unavailable",
      },
    ];

    for (const { guardId, guardName, respondName } of guardedPairs) {
      const guardNode = getNodeById(wf, guardId);
      expect(guardNode.name).toBe(guardName);
      expect(guardNode.type).toBe("n8n-nodes-base.if");

      const conditions = (
        guardNode.parameters.conditions as {
          conditions: Array<{ leftValue: string }>;
        }
      ).conditions;
      expect(conditions).toHaveLength(1);
      const leftValue = conditions[0]?.leftValue ?? "";

      expect(
        evalExpression(leftValue, {}, {}, { "Prepare Lock Token": { trigger_source: "webhook" } }),
      ).toBe(true);
      expect(
        evalExpression(leftValue, {}, {}, { "Prepare Lock Token": { trigger_source: "schedule" } }),
      ).toBe(false);
      expect(evalExpression(leftValue, { trigger_source: "schedule" }, {})).toBe(false);

      const trueTargets = wf.connections[guardName]?.main?.[0] ?? [];
      const falseTargets = wf.connections[guardName]?.main?.[1] ?? [];
      expect(trueTargets.some((t) => t.node === respondName)).toBe(true);
      expect(falseTargets).toHaveLength(0);

      // Ensure no node connects directly to respondName except guardName
      for (const [sourceName, conn] of Object.entries(wf.connections)) {
        for (const branch of conn.main ?? []) {
          for (const target of branch) {
            if (target.node === respondName) {
              expect(sourceName).toBe(guardName);
            }
          }
        }
      }
    }
  });
});
