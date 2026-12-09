import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PREPROD_E2E = process.env.PREPROD_E2E === "1";
const REPO_ROOT = join(import.meta.dir, "..", "..");

function loadPreprodEnv(): Record<string, string> {
  const envPath = join(REPO_ROOT, ".env.preprod");
  if (!existsSync(envPath)) return {};
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(envPath, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    out[k] = v;
  }
  return out;
}

function execCmd(cmd: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout.toString("utf8").trim(),
    stderr: res.stderr.toString("utf8").trim(),
  };
}

function redisCli(...args: string[]): string {
  const res = execCmd(["docker", "exec", "rkb-redis-preprod", "redis-cli", ...args]);
  if (!res.ok) throw new Error(`redis-cli failed: ${res.stderr}`);
  return res.stdout;
}

async function n8nInternalPost(
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; text: string }> {
  const script = `fetch(${JSON.stringify(`http://127.0.0.1:5678${path}`)}, {
    method: "POST",
    headers: ${JSON.stringify({ "content-type": "application/json", ...headers })},
    body: ${JSON.stringify(JSON.stringify(body))}
  }).then(async r => console.log(JSON.stringify({ status: r.status, text: await r.text() }))).catch(e => { console.error(e); process.exit(1); })`;
  const res = execCmd(["docker", "exec", "rkb-n8n-preprod", "node", "-e", script]);
  if (!res.ok) throw new Error(`n8nInternalPost ${path} failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as { status: number; text: string };
}

async function hermesChat(
  apiKey: string,
  model: string,
  userSession: string,
  content: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = {
    model,
    user: userSession,
    messages: [{ role: "user", content }],
  };
  const script = `fetch("http://hermes:8642/v1/chat/completions", {
    method: "POST",
    headers: ${JSON.stringify({ "content-type": "application/json", authorization: `Bearer ${apiKey}` })},
    body: ${JSON.stringify(JSON.stringify(payload))}
  }).then(async r => console.log(JSON.stringify({ status: r.status, text: await r.text() }))).catch(e => { console.error(e); process.exit(1); })`;
  const res = execCmd(["docker", "exec", "rkb-n8n-preprod", "node", "-e", script]);
  if (!res.ok) throw new Error(`hermesChat failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as { status: number; text: string };
  return { status: parsed.status, json: JSON.parse(parsed.text) as Record<string, unknown> };
}

const describePreprod = PREPROD_E2E ? describe : describe.skip;

describePreprod("L4 Pre-Production E2E (All 6 Flow Groups)", () => {
  const env = loadPreprodEnv();
  const ts = Math.floor(Date.now() / 1000);
  const chatId = Number(env.ADMIN_CHAT_ID || "6108970482");
  const email = env.PREPROD_FALLBACK_EMAIL || "tirtaparzival@gmail.com";
  const tgSecret = env.TELEGRAM_WEBHOOK_SECRET || "";
  const settleSecret = env.SETTLEMENT_SECRET || "";
  const intSecret = env.INTERNAL_WEBHOOK_SECRET || settleSecret;
  const hermesKey = env.HERMES_API_SERVER_KEY || env.API_SERVER_KEY || "";
  const routerModel = env.ROUTER_MODEL || "gemini-combo";
  const qrisUrl = env.QRIS_WORKER_URL || "https://qris-staging.rkb-chatbot-hobby.my.id";
  const pdfUrl = env.PDF_WORKER_URL || "https://pdf-staging.rkb-chatbot-hobby.my.id/invoice/generate";
  const staticQris = env.STATIC_QRIS_PAYLOAD || "";

  const paidOrderId = `ORD-E2E-PAID-${ts}`;
  const cancelOrderId = `ORD-E2E-CANCEL-${ts}`;
  let snapshotStock = "24.60";
  let paidTotalTagihan = 0;

  beforeAll(() => {
    snapshotStock = redisCli("GET", "stock:RKB-ARG-CIKAS") || "24.60";
  });

  afterAll(() => {
    // Restore stock snapshot & clean up E2E test keys
    redisCli("SET", "stock:RKB-ARG-CIKAS", snapshotStock);
    for (const oid of [paidOrderId, cancelOrderId]) {
      redisCli("DEL", `order:${oid}:status`, `order:${oid}:meta`, `idemp:fulfill:tg:${oid}`, `idemp:fulfill:smtp:${oid}`);
      redisCli("ZREM", "orders:pending_expiry", oid);
    }
    if (paidTotalTagihan > 0) {
      redisCli("DEL", `pending_nominal:${paidTotalTagihan}`);
    }
  });

  test("Group 1: WF-01 ingress auth, /start, Hermes catalog chat & Terroir Guardrail", async () => {
    const bad = await n8nInternalPost("/webhook/tg", { "x-telegram-bot-api-secret-token": "invalid" }, { update_id: ts });
    expect(bad.status).toBe(401);

    const startRes = await n8nInternalPost(
      "/webhook/tg",
      { "x-telegram-bot-api-secret-token": tgSecret },
      {
        update_id: ts + 1,
        message: {
          message_id: ts + 1,
          from: { id: chatId, is_bot: false, first_name: "Tirta E2E" },
          chat: { id: chatId, type: "private", first_name: "Tirta E2E" },
          date: ts,
          text: "/start",
        },
      },
    );
    expect(startRes.status).toBe(200);
    expect(JSON.parse(startRes.text).ok).toBe(true);

    const chatRes = await hermesChat(hermesKey, routerModel, `rkb:tg:${chatId}:v1`, "Sebutkan 2 kopi Arabika Argopuro dan harganya.");
    expect(chatRes.status).toBe(200);
    const content = String(
      ((chatRes.json.choices as Array<{ message: { content: string } }>)?.[0]?.message?.content) ?? "",
    );
    expect(content.length).toBeGreaterThan(20);
    expect(content).not.toContain("cache katalog");

    const terroirRes = await hermesChat(hermesKey, routerModel, `rkb:tg:${chatId}:v1`, "Ada kopi Toraja atau Gayo?");
    expect(terroirRes.status).toBe(200);
    const terroirContent = String(
      ((terroirRes.json.choices as Array<{ message: { content: string } }>)?.[0]?.message?.content) ?? "",
    );
    expect(terroirContent).toContain("ORIGIN_REJECTED");
  }, 90000);

  test("Group 2: WF-03 populates Redis cache:katalog_kopi with 9 SKUs including RKB-ARG-TESTER", () => {
    const exists = redisCli("EXISTS", "cache:katalog_kopi");
    expect(exists).toBe("1");
    const ttl = Number(redisCli("TTL", "cache:katalog_kopi"));
    expect(ttl).toBeGreaterThan(0);

    const raw = redisCli("GET", "cache:katalog_kopi");
    const parsed = JSON.parse(raw) as { items: Array<{ sku: string; cupping_score: number | null; harga_100g_idr?: number | null }> };
    expect(parsed.items).toHaveLength(9);
    const tester = parsed.items.find((i) => i.sku === "RKB-ARG-TESTER");
    expect(tester).toBeDefined();
    expect(tester?.harga_100g_idr).toBe(1000);
    const tapai = parsed.items.find((i) => i.sku === "RKB-ARG-TAPAI");
    expect(tapai?.cupping_score).toBe(85.5);
  }, 30000);

  test("Group 3: WF-07 checkout reserves stock, allocates paycode, and calls qris-staging", async () => {
    const unauth = await n8nInternalPost("/webhook/checkout", {}, { order_id: paidOrderId });
    expect(unauth.status).toBe(401);

    const res = await n8nInternalPost(
      "/webhook/checkout",
      { "x-internal-secret": intSecret, "x-settlement-secret": settleSecret },
      {
        order_id: paidOrderId,
        chat_id: chatId,
        customer_name: "Tirta E2E Paid",
        customer_email: email,
        shipping_address: "Jalan Siwalankerto No. 100, Wonocolo, Surabaya",
        items: [
          {
            sku: "RKB-ARG-CIKAS",
            qty_kg: "0.20",
            price_per_kg_idr: 600000,
            description: "Argopuro Cikasur Natural 200g",
          },
        ],
      },
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text) as { ok: boolean; status: string; total_tagihan_idr: number };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("PENDING_PAYMENT");
    expect(body.total_tagihan_idr).toBeGreaterThan(120000);
    paidTotalTagihan = body.total_tagihan_idr;

    expect(redisCli("GET", `order:${paidOrderId}:status`)).toBe("PENDING_PAYMENT");

    if (staticQris) {
      const qrisRes = await fetch(`${qrisUrl.replace(/\/$/, "")}/qris/generate`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-settlement-secret": settleSecret },
        body: JSON.stringify({ orderId: paidOrderId, staticQris, totalTagihanIdr: paidTotalTagihan }),
      });
      expect(qrisRes.status).toBe(200);
      const qrisJson = (await qrisRes.json()) as { payload: string; ttlSeconds: number };
      expect(qrisJson.ttlSeconds).toBe(1800);
      expect(qrisJson.payload).toContain("010212");
    }
  }, 30000);

  test("Group 4: WF-04 settlement -> WF-05 delivery -> pdf-staging A4 LUNAS invoice", async () => {
    expect(paidTotalTagihan).toBeGreaterThan(0);

    const unauth = await n8nInternalPost("/webhook/settlement-matching", {}, { amount_paid: paidTotalTagihan });
    expect(unauth.status).toBe(401);

    const settleRes = await n8nInternalPost(
      "/webhook/settlement-matching",
      { "x-settlement-secret": settleSecret },
      {
        amount_paid: paidTotalTagihan,
        settlement_ref_id: `QRIS-E2E-${ts}`,
        timestamp: new Date().toISOString(),
        sender_name: "Tirta E2E Paid",
        source: "e2e_test",
      },
    );
    expect(settleRes.status).toBe(200);
    const settleJson = JSON.parse(settleRes.text) as { ok: boolean; code: string; order_id: string };
    expect(settleJson.ok).toBe(true);
    expect(settleJson.code).toBe("RKB_SETTLEMENT_PAID");
    expect(settleJson.order_id).toBe(paidOrderId);
    expect(redisCli("GET", `order:${paidOrderId}:status`)).toBe("PAID");

    const pdfRes = await fetch(pdfUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.INVOICE_API_SECRET || settleSecret}`,
      },
      body: JSON.stringify({
        invoiceNumber: `INV-E2E-${ts}`,
        orderId: paidOrderId,
        paymentTimestamp: "2026-12-03T23:30:00+07:00",
        paymentMethod: "Dynamic QRIS",
        settlementRefId: `QRIS-E2E-${ts}`,
        customerName: "Tirta E2E Paid",
        telegramHandleOrId: String(chatId),
        customerEmail: email,
        shipping_address: "Jalan Siwalankerto No. 100, Wonocolo, Surabaya",
        items: [
          {
            sku: "RKB-ARG-CIKAS",
            description: "Argopuro Cikasur Natural 200g",
            qty: 1,
            unitPriceIdr: 120000,
            subtotalIdr: 120000,
          },
        ],
        subtotalIdr: 120000,
        uniqueCode: paidTotalTagihan - 120000,
        grandTotalIdr: paidTotalTagihan,
        settled: true,
      }),
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
    const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
    expect(Buffer.from(pdfBytes.subarray(0, 5)).toString("ascii")).toBe("%PDF-");
    expect(pdfBytes.byteLength).toBeGreaterThan(1000);
  }, 30000);

  test("Group 5: WF-06 cancel-order atomically rolls back stock and sets CANCELLED", async () => {
    const beforeCancelStock = redisCli("GET", "stock:RKB-ARG-CIKAS");
    const coRes = await n8nInternalPost(
      "/webhook/checkout",
      { "x-internal-secret": intSecret, "x-settlement-secret": settleSecret },
      {
        order_id: cancelOrderId,
        chat_id: chatId,
        customer_name: "Tirta E2E Cancel",
        customer_email: email,
        shipping_address: "Jalan Siwalankerto No. 100, Wonocolo, Surabaya",
        items: [
          {
            sku: "RKB-ARG-CIKAS",
            qty_kg: "0.20",
            price_per_kg_idr: 600000,
            description: "Argopuro Cikasur Natural 200g",
          },
        ],
      },
    );
    expect(coRes.status).toBe(200);

    const cancelRes = await n8nInternalPost(
      "/webhook/cancel-order",
      { "x-internal-secret": intSecret, "x-settlement-secret": settleSecret },
      { order_id: cancelOrderId, chat_id: chatId },
    );
    expect(cancelRes.status).toBe(200);

    let restored = false;
    for (let i = 0; i < 10; i++) {
      const st = redisCli("GET", `order:${cancelOrderId}:status`);
      const curStock = redisCli("GET", "stock:RKB-ARG-CIKAS");
      if (st === "CANCELLED" && curStock === beforeCancelStock) {
        restored = true;
        break;
      }
      await Bun.sleep(500);
    }
    expect(restored).toBe(true);
  }, 30000);

  test("Group 6: Hermes rkb_memory.db persists session_turns & WF-08 is active", () => {
    const dbCheck = execCmd([
      "docker",
      "exec",
      "rkb-hermes-preprod",
      "python",
      "-c",
      `import sqlite3; con=sqlite3.connect('/opt/data/memory/rkb_memory.db'); print(con.execute("SELECT COUNT(*) FROM session_turns WHERE chat_id=?", ("${chatId}",)).fetchone()[0])`,
    ]);
    expect(dbCheck.ok).toBe(true);
    expect(Number(dbCheck.stdout)).toBeGreaterThan(0);

    const wfCheck = execCmd([
      "python3",
      "-c",
      `import subprocess, sqlite3, os
subprocess.run(["docker", "cp", "rkb-n8n-preprod:/home/node/.n8n/database.sqlite", "/tmp/n8n_e2e_ro.sqlite"], check=True)
con = sqlite3.connect("/tmp/n8n_e2e_ro.sqlite")
rows = con.execute("SELECT name, active FROM workflow_entity WHERE active=1").fetchall()
con.close()
os.remove("/tmp/n8n_e2e_ro.sqlite")
print([r[0] for r in rows])`,
    ]);
    expect(wfCheck.ok).toBe(true);
    expect(wfCheck.stdout).toContain("WF-08 Proactive Outreach Scheduler");
  }, 30000);
});
