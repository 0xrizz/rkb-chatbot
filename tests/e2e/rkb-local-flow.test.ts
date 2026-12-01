import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "../../workers/node_modules/miniflare/dist/src/index.js";
import { RedisClient } from "bun";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const REDIS_URL = process.env.REDIS_TEST_URL ?? "redis://127.0.0.1:6379";

describe("L4 E2E: RKB Local Cross-Service Flow", () => {
  test("RKB-08 artefacts exist on disk (rollback_order.lua, wf06-expiry-rollback.json, expiry.test.ts)", () => {
    expect(existsSync(join(REPO_ROOT, "scripts/lua/rollback_order.lua"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "workflows/wf06-expiry-rollback.json"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "workflows/tests/expiry.test.ts"))).toBe(true);
  });

  test("Workers E2E: QRIS dynamic payload -> Paid A4 PDF invoice generation via Miniflare", async () => {
    const qrisEntry = join(REPO_ROOT, "workers/src/qris/index.ts");
    const pdfEntry = join(REPO_ROOT, "workers/src/pdf/index.ts");
    expect(existsSync(qrisEntry)).toBe(true);
    expect(existsSync(pdfEntry)).toBe(true);

    const secret = "e2e-settlement-secret-0123456789abcdef";
    const builtQris = await Bun.build({
      entrypoints: [qrisEntry],
      target: "browser",
      format: "esm",
    });
    if (!builtQris.success || builtQris.outputs.length === 0) {
      throw new Error("Failed to bundle workers/src/qris/index.ts for Miniflare");
    }
    const qrisScript = await builtQris.outputs[0]!.text();

    const mfQris = new Miniflare({
      modules: true,
      script: qrisScript,
      compatibilityDate: "2026-01-01",
      bindings: { SETTLEMENT_SECRET: secret },
    });
    await mfQris.ready;

    const staticQrisBody = "00020101021126280014ID.CO.QRIS.WWW02061234565204549953033605802ID5912RKB ROASTERY6006JEMBER6304";
    const computeCrc16 = (s: string): string => {
      let crc = 0xffff;
      for (let i = 0; i < s.length; i++) {
        crc ^= s.charCodeAt(i) << 8;
        for (let b = 0; b < 8; b++) {
          crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
      }
      return crc.toString(16).toUpperCase().padStart(4, "0");
    };
    const staticQris = `${staticQrisBody}${computeCrc16(staticQrisBody)}`;

    try {
      const qrisRes = await mfQris.dispatchFetch("http://localhost/qris/generate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-settlement-secret": secret,
        },
        body: JSON.stringify({
          orderId: "ORD-E2E-001",
          staticQris,
          totalTagihanIdr: 120042,
        }),
      });
      expect(qrisRes.status).toBe(200);
      const qrisJson = (await qrisRes.json()) as { payload: string; ttlSeconds: number };
      expect(qrisJson.ttlSeconds).toBe(1800);
      expect(qrisJson.payload).toContain("010212");
      expect(qrisJson.payload).toContain("5406120042");
    } finally {
      await mfQris.dispose();
    }

    const builtPdf = await Bun.build({
      entrypoints: [pdfEntry],
      target: "browser",
      format: "esm",
    });
    if (!builtPdf.success || builtPdf.outputs.length === 0) {
      throw new Error("Failed to bundle workers/src/pdf/index.ts for Miniflare");
    }
    const pdfScript = await builtPdf.outputs[0]!.text();

    const mfPdf = new Miniflare({
      modules: true,
      script: pdfScript,
      compatibilityDate: "2026-01-01",
      bindings: { INVOICE_API_SECRET: secret },
    });
    await mfPdf.ready;

    try {
      const pdfRes = await mfPdf.dispatchFetch("http://localhost/invoice/generate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          invoiceNumber: "INV-RKB-E2E-001",
          orderId: "ORD-E2E-001",
          paymentTimestamp: "2026-12-02T01:00:00+07:00",
          paymentMethod: "Dynamic QRIS",
          settlementRefId: "QRIS-REF-E2E-001",
          customerName: "Budi Santoso",
          telegramHandleOrId: "@budisantoso",
          customerEmail: "budi@example.com",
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
          uniqueCode: 42,
          grandTotalIdr: 120042,
          settled: true,
        }),
      });
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
      const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());
      expect(pdfBytes.byteLength).toBeGreaterThan(1000);
    } finally {
      await mfPdf.dispose();
    }
  });

  test("Redis Lua E2E: reserve_stock -> alloc_paycode -> rollback_order restores stock & releases code", async () => {
    const rollbackPath = join(REPO_ROOT, "scripts/lua/rollback_order.lua");
    expect(existsSync(rollbackPath)).toBe(true);

    const redis = new RedisClient(REDIS_URL);
    await redis.connect();
    const sku = "RKB-ARG-CIKAS";
    const orderId = "ORD-E2E-ROLLBACK-01";
    const subtotal = "120000";

    let allocatedTotal: string | null = null;
    try {
      await redis.del(`stock:${sku}`, `active_codes:${subtotal}`, `order:${orderId}:status`);
      await redis.set(`stock:${sku}`, "1.00");
      await redis.set(`order:${orderId}:status`, "PENDING_PAYMENT");

      const reserveLua = readFileSync(join(REPO_ROOT, "scripts/lua/reserve_stock.lua"), "utf8");
      const allocLua = readFileSync(join(REPO_ROOT, "scripts/lua/alloc_paycode.lua"), "utf8");
      const rollbackLua = readFileSync(rollbackPath, "utf8");

      const resStock = await redis.send("EVAL", [reserveLua, "1", `stock:${sku}`, "0.20"]);
      expect(String(resStock)).toBe("0.80");

      const resCode = await redis.send("EVAL", [
        allocLua,
        "2",
        `active_codes:${subtotal}`,
        "pending_nominal:",
        orderId,
        subtotal,
        String(Math.floor(Date.now() / 1000)),
        "1800",
      ]);
      expect(resCode).toBeTruthy();
      const code = String(Array.isArray(resCode) ? resCode[0] : resCode);
      allocatedTotal = Array.isArray(resCode) ? String(resCode[1]) : null;

      const resRollback = await redis.send("EVAL", [
        rollbackLua,
        "3",
        `order:${orderId}:status`,
        `stock:${sku}`,
        `active_codes:${subtotal}`,
        "EXPIRED",
        "0.20",
        code,
      ]);
      expect(resRollback).toBeTruthy();
      expect(await redis.get(`stock:${sku}`)).toBe("1.00");
      expect(await redis.get(`order:${orderId}:status`)).toBe("EXPIRED");
      expect(await redis.send("ZSCORE", [`active_codes:${subtotal}`, code])).toBeNull();
    } finally {
      const cleanupKeys = [`stock:${sku}`, `active_codes:${subtotal}`, `order:${orderId}:status`];
      if (allocatedTotal !== null) {
        cleanupKeys.push(`pending_nominal:${allocatedTotal}`);
      }
      await redis.del(...cleanupKeys);
      redis.close();
    }
  });
});
