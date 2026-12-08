import { describe, expect, test } from "bun:test";

const FORBIDDEN_SECRET_KEYS = [
  "SETTLEMENT_SECRET",
  "INVOICE_API_SECRET",
  "STATIC_QRIS_PAYLOAD",
] as const;

interface WranglerConfig {
  name?: string;
  workers_dev?: boolean;
  routes?: Array<{ pattern: string; custom_domain?: boolean }>;
  vars?: Record<string, string>;
  env?: {
    preprod?: {
      name?: string;
      workers_dev?: boolean;
      vars?: Record<string, string>;
    };
  };
}

type WorkerName = "qris" | "pdf" | "email-ingest";

async function readRawConfig(worker: WorkerName): Promise<string> {
  return Bun.file(new URL(`../src/${worker}/wrangler.jsonc`, import.meta.url)).text();
}

async function loadConfig(worker: WorkerName): Promise<WranglerConfig> {
  const raw = await readRawConfig(worker);
  return JSON.parse(raw) as WranglerConfig;
}

describe("TKT-003: production wrangler.jsonc custom domains & zero secrets", () => {
  test("all 3 workers set workers_dev: false at top level and preserve env.preprod", async () => {
    for (const worker of ["qris", "pdf", "email-ingest"] as const) {
      const cfg = await loadConfig(worker);
      expect(cfg.workers_dev).toBe(false);
      expect(cfg.env?.preprod?.workers_dev).toBe(true);
    }
  });

  test("qris and pdf bind production custom domains", async () => {
    const qris = await loadConfig("qris");
    expect(qris.routes).toContainEqual({
      pattern: "qris.rkb-chatbot-hobby.my.id",
      custom_domain: true,
    });

    const pdf = await loadConfig("pdf");
    expect(pdf.name).toBe("rkb-pdf-worker");
    expect(pdf.routes).toContainEqual({
      pattern: "pdf.rkb-chatbot-hobby.my.id",
      custom_domain: true,
    });
    expect(pdf.env?.preprod?.name).toBe("rkb-pdf-worker-preprod");

    const email = await loadConfig("email-ingest");
    expect(email.vars?.ALLOWED_SENDER_DOMAINS).toBe("shopee.co.id,shopeepay.co.id,airpay.co.id");
  });

  test("zero production secrets appear in wrangler.jsonc", async () => {
    for (const worker of ["qris", "pdf", "email-ingest"] as const) {
      const raw = await readRawConfig(worker);
      const cfg = JSON.parse(raw) as WranglerConfig;
      for (const secretKey of FORBIDDEN_SECRET_KEYS) {
        expect(cfg.vars?.[secretKey]).toBeUndefined();
        expect(cfg.env?.preprod?.vars?.[secretKey]).toBeUndefined();
        expect(raw).not.toContain(secretKey);
      }
    }
  });
});
