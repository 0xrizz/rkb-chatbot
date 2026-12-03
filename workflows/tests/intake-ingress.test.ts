import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as path from "node:path";

const nodeRequire = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WF01_PATH = path.join(REPO_ROOT, "workflows", "wf01-ingress.json");

interface N8nNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  onError?: string;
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

function loadWf01(): N8nWorkflow {
  return JSON.parse(readFileSync(WF01_PATH, "utf8")) as N8nWorkflow;
}

async function runCodeNode(
  jsCode: string,
  inputJson: Record<string, unknown>,
  envVars: Record<string, string | undefined>,
  executionId = "exec-test-1",
): Promise<Array<{ json: Record<string, unknown> }>> {
  const $input = {
    first: () => ({ json: inputJson }),
    all: () => [{ json: inputJson }],
  };
  const $ = () => ({
    first: () => ({ json: {} }),
    all: () => [],
  });
  const runner = new AsyncFunction("$input", "$", "$execution", "$env", "require", jsCode);
  return runner($input, $, { id: executionId }, envVars, nodeRequire);
}

describe("WF-01 Ingress Pre-Prod $env.* Parameterization (RKB-21)", () => {
  test("preserves active: false, 15 nodes (<= 25), and async Pola A dispatch order", () => {
    const wf01 = loadWf01();
    expect(wf01.active).toBe(false);
    expect(wf01.nodes.length).toBe(15);
    expect(wf01.nodes.length).toBeLessThanOrEqual(25);

    const ackTargets =
      wf01.connections["Respond 200 Fast ACK"]?.main?.[0]?.map((t) => t.node) ?? [];
    expect(ackTargets).toContain("Dispatch WF-02 Intake");
  });

  test("wf01-verify-input reads $env.TELEGRAM_WEBHOOK_SECRET without literal secret and fails closed when unset/empty", async () => {
    const wf01 = loadWf01();
    const verifyNode = wf01.nodes.find((n) => n.id === "wf01-verify-input");
    expect(verifyNode).toBeDefined();

    const jsCode = String(verifyNode?.parameters.jsCode ?? "");
    expect(jsCode).toContain("$env.TELEGRAM_WEBHOOK_SECRET");
    expect(jsCode).not.toContain("'TELEGRAM_WEBHOOK_SECRET'");
    expect(jsCode).not.toContain('"TELEGRAM_WEBHOOK_SECRET"');
    expect(jsCode).not.toContain("'RKB_TELEGRAM_WEBHOOK_SECRET'");
    expect(jsCode).not.toContain('"RKB_TELEGRAM_WEBHOOK_SECRET"');

    // Valid secret + valid update_id -> authorized
    const validOut = await runCodeNode(
      jsCode,
      {
        headers: { "x-telegram-bot-api-secret-token": "preprod-secret-xyz" },
        body: { update_id: 9001001, message: { chat: { id: 12345 }, text: "Halo" } },
      },
      { TELEGRAM_WEBHOOK_SECRET: "preprod-secret-xyz" },
    );
    expect(validOut[0]?.json.route).toBe("authorized");
    expect(validOut[0]?.json.update_id).toBe(9001001);

    // Mismatched secret -> 401
    const mismatchOut = await runCodeNode(
      jsCode,
      {
        headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
        body: { update_id: 9001001, message: { chat: { id: 12345 }, text: "Halo" } },
      },
      { TELEGRAM_WEBHOOK_SECRET: "preprod-secret-xyz" },
    );
    expect(mismatchOut[0]?.json.route).toBe("unauthorized");
    expect(mismatchOut[0]?.json.status).toBe(401);
    expect(mismatchOut[0]?.json.code).toBe("RKB_INVALID_SECRET");

    // Unset or empty $env.TELEGRAM_WEBHOOK_SECRET -> fails closed (even if header is empty)
    const emptyEnvOut = await runCodeNode(
      jsCode,
      {
        headers: { "x-telegram-bot-api-secret-token": "" },
        body: { update_id: 9001001, message: { chat: { id: 12345 }, text: "Halo" } },
      },
      { TELEGRAM_WEBHOOK_SECRET: "" },
    );
    expect(emptyEnvOut[0]?.json.route).toBe("unauthorized");
    expect(emptyEnvOut[0]?.json.status).toBe(401);

    const unsetEnvOut = await runCodeNode(
      jsCode,
      {
        headers: { "x-telegram-bot-api-secret-token": "TELEGRAM_WEBHOOK_SECRET" },
        body: { update_id: 9001001, message: { chat: { id: 12345 }, text: "Halo" } },
      },
      {},
    );
    expect(unsetEnvOut[0]?.json.route).toBe("unauthorized");
    expect(unsetEnvOut[0]?.json.status).toBe(401);

    // Missing update_id -> 400
    const missingUpdateOut = await runCodeNode(
      jsCode,
      {
        headers: { "x-telegram-bot-api-secret-token": "preprod-secret-xyz" },
        body: { message: { chat: { id: 12345 }, text: "Halo" } },
      },
      { TELEGRAM_WEBHOOK_SECRET: "preprod-secret-xyz" },
    );
    expect(missingUpdateOut[0]?.json.route).toBe("bad_request");
    expect(missingUpdateOut[0]?.json.status).toBe(400);
  });

  test("wf01-redis-idemp connects via $env.REDIS_HOST || 'rkb-redis' and Number($env.REDIS_PORT || 6379)", async () => {
    const wf01 = loadWf01();
    const redisNode = wf01.nodes.find((n) => n.id === "wf01-redis-idemp");
    expect(redisNode).toBeDefined();

    const jsCode = String(redisNode?.parameters.jsCode ?? "");
    expect(jsCode).toContain("$env.REDIS_HOST");
    expect(jsCode).toContain("$env.REDIS_PORT");
    expect(jsCode).not.toContain("host: 'rkb-redis', port: 6379");

    // Spin up a minimal ephemeral RESP2 server to verify dynamic host/port connection
    const receivedCommands: string[] = [];
    const server = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        receivedCommands.push(chunk.toString("utf8"));
        socket.write("+OK\r\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;

    try {
      const out = await runCodeNode(
        jsCode,
        {
          route: "authorized",
          update_id: 9001001,
          chat_id: 12345,
          has_valid_chat_id: true,
          execution_id: "exec-9001001",
        },
        {
          REDIS_HOST: "127.0.0.1",
          REDIS_PORT: String(addr.port),
        },
      );
      expect(out[0]?.json.idempAcquired).toBe(true);
      expect(receivedCommands.join("")).toContain("idemp:tg:9001001");
      expect(receivedCommands.join("")).toContain("errctx:exec:exec-9001001");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("wf01-dispatch-wf02 uses $env.WF02_INTAKE_WORKFLOW_ID and waitForSubWorkflow: true and pins telegram webhookId", () => {
    const wf01 = loadWf01();
    const dispatchNode = wf01.nodes.find((n) => n.id === "wf01-dispatch-wf02");
    expect(dispatchNode).toBeDefined();
    expect(dispatchNode?.type).toBe("n8n-nodes-base.executeWorkflow");
    expect(dispatchNode?.parameters.workflowId).toEqual({
      __rl: true,
      mode: "id",
      value: "={{ $env.WF02_INTAKE_WORKFLOW_ID }}",
    });
    expect(JSON.stringify(dispatchNode?.parameters.workflowId)).not.toContain(
      '"WF02_INTAKE_WORKFLOW_ID"',
    );
    expect((dispatchNode?.parameters.options as { waitForSubWorkflow?: boolean }).waitForSubWorkflow).toBe(
      true,
    );
    const webhook = wf01.nodes.find((n) => n.id === "wf01-webhook") as unknown as {
      webhookId?: string;
    };
    expect(webhook.webhookId).toBe("rkb-wf01-tg");
    const ackTargets =
      wf01.connections["Respond 200 Fast ACK"]?.main?.[0]?.map((t) => t.node) ?? [];
    expect(ackTargets).toContain(dispatchNode?.name);
  });
});
