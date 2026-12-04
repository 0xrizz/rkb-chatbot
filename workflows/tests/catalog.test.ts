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
  test("preserves active=false and <= 25 nodes (23 nodes)", () => {
    const wf = loadWf03();
    expect(wf.active).toBe(false);
    expect(wf.nodes).toHaveLength(23);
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

  test("wf03-read-sheets uses $env.KATALOG_KOPI_DOC_ID, authentication=serviceAccount, and binds rkb-google-sheets-sa", () => {
    const wf = loadWf03();
    const sheetsNode = getNodeById(wf, "wf03-read-sheets");

    expect(sheetsNode.type).toBe("n8n-nodes-base.googleSheets");
    expect(sheetsNode.parameters.authentication).toBe("serviceAccount");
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
  test("preserves active=false, 23 nodes (<= 25), and includes Schedule Trigger (4 min) connected to Prepare Lock Token", () => {
    const wf = loadWf03();
    expect(wf.active).toBe(false);
    expect(wf.nodes).toHaveLength(23);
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

function parseRespCommands(buf: Buffer): { commands: string[][]; remainder: Buffer } {
  const commands: string[][] = [];
  let offset = 0;

  while (offset < buf.length) {
    if (buf[offset] !== 0x2a) {
      break;
    }
    const lineEnd = buf.indexOf("\r\n", offset);
    if (lineEnd === -1) break;
    const argc = Number(buf.subarray(offset + 1, lineEnd).toString("utf8"));
    let cursor = lineEnd + 2;
    const args: string[] = [];
    let incomplete = false;

    for (let i = 0; i < argc; i++) {
      if (cursor >= buf.length || buf[cursor] !== 0x24) {
        incomplete = true;
        break;
      }
      const lenEnd = buf.indexOf("\r\n", cursor);
      if (lenEnd === -1) {
        incomplete = true;
        break;
      }
      const len = Number(buf.subarray(cursor + 1, lenEnd).toString("utf8"));
      const bodyStart = lenEnd + 2;
      const bodyEnd = bodyStart + len;
      if (buf.length < bodyEnd + 2) {
        incomplete = true;
        break;
      }
      args.push(buf.subarray(bodyStart, bodyEnd).toString("utf8"));
      cursor = bodyEnd + 2;
    }

    if (incomplete) break;
    commands.push(args);
    offset = cursor;
  }

  return { commands, remainder: buf.subarray(offset) };
}

async function withStatefulMockRedisServer(
  initialStore: Record<string, string>,
  fn: (port: number, store: Map<string, string>, commands: string[][]) => Promise<void>,
): Promise<void> {
  const store = new Map<string, string>(Object.entries(initialStore));
  const commands: string[][] = [];

  const server = net.createServer((socket) => {
    let acc = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const parsed = parseRespCommands(acc);
      acc = parsed.remainder;
      for (const cmd of parsed.commands) {
        commands.push(cmd);
        const op = (cmd[0] ?? "").toUpperCase();
        if (op === "SET" && cmd.length >= 4 && cmd[3]?.toUpperCase() === "NX") {
          const key = cmd[1] ?? "";
          const val = cmd[2] ?? "";
          if (store.has(key)) {
            socket.write("$-1\r\n");
          } else {
            store.set(key, val);
            socket.write("+OK\r\n");
          }
        } else {
          socket.write(`-ERR unsupported command ${op}\r\n`);
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind stateful mock Redis server");
  }

  try {
    await fn(addr.port, store, commands);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("WF-03 Seed Missing Stock NX (RKB-212)", () => {
  test("wires All Rows Valid? main[0] -> Seed Missing Stock NX -> Set Catalog Cache EX 300 and error -> Release Refresh Lock On Transport Error", () => {
    const wf = loadWf03();
    const seedNode = getNodeById(wf, "wf03-seed-stock-nx");

    expect(seedNode.name).toBe("Seed Missing Stock NX");
    expect(seedNode.type).toBe("n8n-nodes-base.code");
    expect(seedNode.typeVersion).toBe(2);
    expect(seedNode.onError).toBe("continueErrorOutput");

    const jsCode = String(seedNode.parameters.jsCode ?? "");
    expect(jsCode).toContain("$env.REDIS_HOST || 'rkb-redis'");
    expect(jsCode).toContain("Number($env.REDIS_PORT || 6379)");

    const validTrueTargets = wf.connections["All Rows Valid?"]?.main?.[0] ?? [];
    expect(validTrueTargets.some((t) => t.node === "Seed Missing Stock NX")).toBe(true);
    expect(validTrueTargets.some((t) => t.node === "Set Catalog Cache EX 300")).toBe(false);

    const seedOkTargets = wf.connections["Seed Missing Stock NX"]?.main?.[0] ?? [];
    const seedErrTargets = wf.connections["Seed Missing Stock NX"]?.main?.[1] ?? [];
    expect(seedOkTargets.some((t) => t.node === "Set Catalog Cache EX 300")).toBe(true);
    expect(seedErrTargets.some((t) => t.node === "Release Refresh Lock On Transport Error")).toBe(
      true,
    );
  });

  test("wf03-seed-stock-nx seeds active stock:{sku} with NX without clobbering existing balances and preserves envelopeJson", async () => {
    const wf = loadWf03();
    const seedCode = String(getNodeById(wf, "wf03-seed-stock-nx").parameters.jsCode ?? "");

    const envelope = {
      version: "2026-12-03T00:00:00.000Z",
      ttl_seconds: 300,
      source: "Katalog_Kopi",
      items: [
        { sku: "RKB-ARG-CIKAS", stok_tersedia_kg: 50, status_aktif: true },
        { sku: "RKB-DRP-ASSORT", stok_tersedia_kg: 20, status_aktif: true },
        { sku: "RKB-ARG-TAPAI", stok_tersedia_kg: 15, status_aktif: false },
      ],
    };
    const envelopeJson = JSON.stringify(envelope);

    await withStatefulMockRedisServer(
      { "stock:RKB-ARG-CIKAS": "12.50" },
      async (port, store, commands) => {
        const out = await runCodeNode(
          seedCode,
          { valid: true, errors: [], lockToken: "tok-212", envelopeJson },
          { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port) },
        );

        expect(commands).toEqual([
          ["SET", "stock:RKB-ARG-CIKAS", "50.00", "NX"],
          ["SET", "stock:RKB-DRP-ASSORT", "20.00", "NX"],
        ]);
        expect(store.get("stock:RKB-ARG-CIKAS")).toBe("12.50");
        expect(store.get("stock:RKB-DRP-ASSORT")).toBe("20.00");
        expect(store.get("stock:RKB-ARG-TAPAI") ?? null).toBeNull();
        expect(out[0]?.json.envelopeJson).toBe(envelopeJson);
        expect(out[0]?.json.lockToken).toBe("tok-212");
      },
    );
  });

  test("wf03-seed-stock-nx rejects on Redis error so continueErrorOutput routes to transport error handler", async () => {
    const wf = loadWf03();
    const seedCode = String(getNodeById(wf, "wf03-seed-stock-nx").parameters.jsCode ?? "");
    const envelopeJson = JSON.stringify({
      version: "2026-12-03T00:00:00.000Z",
      ttl_seconds: 300,
      source: "Katalog_Kopi",
      items: [{ sku: "RKB-DRP-ASSORT", stok_tersedia_kg: 20, status_aktif: true }],
    });

    await withMockRedisServer("-ERR OOM command not allowed\r\n", async (port) => {
      await expect(
        runCodeNode(
          seedCode,
          { valid: true, errors: [], lockToken: "tok-err", envelopeJson },
          { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port) },
        ),
      ).rejects.toThrow("OOM");
    });
  });
});

describe("WF-03 Validate Canonical 8 SKUs Comma Decimals & Staging Tester Row (RKB-E2E-001)", () => {
  test("normalizes comma decimals and includes RKB-ARG-TESTER (100g only) while still rejecting unknown SKUs", async () => {
    const wf = loadWf03();
    const validateNode = wf.nodes.find((n) => n.name === "Validate Canonical 8 SKUs");
    expect(validateNode).toBeDefined();
    const validateCode = String(validateNode?.parameters.jsCode ?? "");

    const runRows = async (rows: Array<Record<string, unknown>>) => {
      const AsyncFn = Object.getPrototypeOf(async () => {}).constructor as new (
        ...args: string[]
      ) => (...args: unknown[]) => Promise<Array<{ json: Record<string, unknown> }>>;
      const $input = {
        first: () => ({ json: rows[0] ?? {} }),
        all: () => rows.map((r) => ({ json: r })),
      };
      const $ = () => ({ first: () => ({ json: { lockToken: "tok-e2e" } }), all: () => [] });
      const runner = new AsyncFn("$input", "$", "$env", "require", validateCode);
      return runner($input, $, {}, nodeRequire);
    };

    const outOk = await runRows([
      {
        sku: "RKB-ARG-TAPAI",
        nama_produk: "Arabika Argopuro Tapai Moka",
        kategori: "Arabika",
        proses_pasca_panen: "SIAF Tapai Inoculated",
        cupping_score: "85,5",
        tasting_notes: "Tapai Sweetness, Cacao Nibs",
        rekomendasi_seduh: "V60, Tubruk",
        harga_100g_idr: "75000",
        harga_200g_idr: "140000",
        harga_1kg_idr: "650000",
        stok_tersedia_kg: "24,60",
        status_aktif: "TRUE",
      },
      {
        sku: "RKB-ARG-TESTER",
        nama_produk: "Arabika Argopuro Tester 100g",
        kategori: "Arabika",
        proses_pasca_panen: "Natural",
        cupping_score: "86",
        tasting_notes: "Peach",
        rekomendasi_seduh: "V60",
        harga_100g_idr: "1000",
        harga_200g_idr: "",
        harga_1kg_idr: "",
        stok_tersedia_kg: "5",
        status_aktif: "TRUE",
      },
    ]);
    expect(outOk[0]?.json.valid).toBe(true);
    expect(outOk[0]?.json.errors).toEqual([]);
    const envelope = JSON.parse(String(outOk[0]?.json.envelopeJson)) as {
      items: Array<{ sku: string; cupping_score: number; stok_tersedia_kg: number; harga_100g_idr: number }>;
    };
    expect(envelope.items).toHaveLength(2);
    expect(envelope.items[0]?.sku).toBe("RKB-ARG-TAPAI");
    expect(envelope.items[1]?.sku).toBe("RKB-ARG-TESTER");
    expect(envelope.items[1]?.harga_100g_idr).toBe(1000);
    expect(envelope.items[0]?.cupping_score).toBe(85.5);
    expect(envelope.items[0]?.stok_tersedia_kg).toBe(24.6);

    const outBad = await runRows([
      {
        sku: "RKB-TORAJ-01",
        nama_produk: "Toraja",
        kategori: "Arabika",
        proses_pasca_panen: "Washed",
        harga_100g_idr: "70000",
        harga_200g_idr: "130000",
        harga_1kg_idr: "600000",
        stok_tersedia_kg: "10",
        status_aktif: "TRUE",
      },
    ]);
    expect(outBad[0]?.json.valid).toBe(false);
    expect(outBad[0]?.json.errors).toContain("Invalid SKU: RKB-TORAJ-01");

    const outEdge = await runRows([
      {
        sku: "RKB-ARG-CIKAS",
        nama_produk: "Arabika Argopuro Cikasur",
        kategori: "Arabika",
        proses_pasca_panen: "Natural",
        cupping_score: "84,5",
        tasting_notes: "Berry",
        rekomendasi_seduh: "V60",
        harga_100g_idr: "70000",
        harga_200g_idr: "130000",
        harga_1kg_idr: "600000",
        stok_tersedia_kg: "10",
        status_aktif: "TRUE",
      },
      {
        sku: "RKB-ARG-WINEY",
        nama_produk: "Arabika Argopuro Winey",
        kategori: "Arabika",
        proses_pasca_panen: "Wine",
        cupping_score: "83.25",
        tasting_notes: "Winey",
        rekomendasi_seduh: "V60",
        harga_100g_idr: "80000",
        harga_200g_idr: "150000",
        harga_1kg_idr: "700000",
        stok_tersedia_kg: "0",
        status_aktif: "TRUE",
      },
    ]);
    expect(outEdge[0]?.json.valid).toBe(true);
    const edgeEnv = JSON.parse(String(outEdge[0]?.json.envelopeJson)) as {
      items: Array<{ sku: string; cupping_score: number; stok_tersedia_kg: number }>;
    };
    expect(edgeEnv.items[0]?.cupping_score).toBe(84.5);
    expect(edgeEnv.items[0]?.stok_tersedia_kg).toBe(10);
    expect(edgeEnv.items[1]?.cupping_score).toBe(83.25);
    expect(edgeEnv.items[1]?.stok_tersedia_kg).toBe(0);

    const outMultiComma = await runRows([
      {
        sku: "RKB-ARG-HONEY",
        nama_produk: "Arabika Argopuro Honey",
        kategori: "Arabika",
        proses_pasca_panen: "Honey",
        cupping_score: "85,5,1",
        harga_100g_idr: "70000",
        harga_200g_idr: "130000",
        harga_1kg_idr: "600000",
        stok_tersedia_kg: "5",
        status_aktif: "TRUE",
      },
    ]);
    expect(outMultiComma[0]?.json.valid).toBe(false);
    expect(outMultiComma[0]?.json.errors).toContain("Invalid cupping_score for RKB-ARG-HONEY");
  });

  test("declares rkb-refresh-auth, rkb-redis-preprod credentials and executionTimeout (TKT-001)", () => {
    const wf = loadWf03() as N8nWorkflow & { settings?: { executionTimeout?: number } };
    expect(wf.settings?.executionTimeout).toBe(30);

    const webhookNode = getNodeById(wf, "wf03-webhook");
    expect(webhookNode.credentials?.httpHeaderAuth).toEqual({
      id: "rkb-refresh-auth",
      name: "RKB Refresh Header Auth",
    });

    const redisNode = getNodeById(wf, "wf03-set-cache");
    expect(redisNode.credentials?.redis).toEqual({
      id: "rkb-redis-preprod",
      name: "RKB Redis Preprod",
    });
  });
});
