import { afterAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const SMOKE_SH = join(ROOT_DIR, "scripts", "prod-smoke.sh");
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterAll(() => {
  for (const s of servers) s.stop(true);
});

function startMockServer(statusForPath: (path: string, method: string) => number) {
  const seenMethods: string[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      seenMethods.push(req.method);
      const url = new URL(req.url);
      return new Response("ok", { status: statusForPath(url.pathname, req.method) });
    },
  });
  servers.push(srv);
  return { url: `http://127.0.0.1:${srv.port}`, seenMethods };
}

async function runSmoke(envOverrides: Record<string, string>) {
  const proc = Bun.spawn(["bash", SMOKE_SH], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      ...envOverrides,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("TKT-005: scripts/prod-smoke.sh", () => {
  test("passes with exit 0 using GET-only probes when bot/hermes=200, workers=401/403, and Redis=noeviction+yes", async () => {
    const bot = startMockServer(() => 200);
    const hermes = startMockServer(() => 200);
    const qris = startMockServer(() => 401);
    const pdf = startMockServer(() => 403);

    const res = await runSmoke({
      BOT_HEALTH_URL: `${bot.url}/health`,
      HERMES_HEALTH_URL: `${hermes.url}/health`,
      QRIS_HEALTH_URL: qris.url,
      PDF_HEALTH_URL: pdf.url,
      REDIS_CHECK_CMD: "printf 'noeviction\\nyes\\n'",
    });

    expect(res.exitCode).toBe(0);
    expect(bot.seenMethods).toEqual(["GET"]);
    expect(hermes.seenMethods).toEqual(["GET"]);
    expect(qris.seenMethods).toEqual(["GET"]);
    expect(pdf.seenMethods).toEqual(["GET"]);
  });

  test("passes with exit 0 using GET-only probes when workers return 405 on /qris/generate and /invoice/generate", async () => {
    const bot = startMockServer(() => 200);
    const hermes = startMockServer(() => 200);
    const qris = startMockServer((path, method) => (method === "GET" && path === "/qris/generate" ? 405 : 404));
    const pdf = startMockServer((path, method) => (method === "GET" && path === "/invoice/generate" ? 405 : 404));

    const res = await runSmoke({
      BOT_HEALTH_URL: `${bot.url}/health`,
      HERMES_HEALTH_URL: `${hermes.url}/health`,
      QRIS_HEALTH_URL: `${qris.url}/qris/generate`,
      PDF_HEALTH_URL: `${pdf.url}/invoice/generate`,
      REDIS_CHECK_CMD: "printf 'noeviction\\nyes\\n'",
    });

    expect(res.exitCode).toBe(0);
    expect(qris.seenMethods).toEqual(["GET"]);
    expect(pdf.seenMethods).toEqual(["GET"]);
  });

  test("fails with OPS_SMOKE_FAILED when Redis fails policy/appendonly or endpoint returns 404/502/000", async () => {
    const ok = startMockServer(() => 200);
    const badWorker = startMockServer(() => 404);
    const badGateway = startMockServer(() => 502);
    const closedSrv = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const closedUrl = `http://127.0.0.1:${closedSrv.port}`;
    closedSrv.stop(true);

    const resRedis = await runSmoke({
      BOT_HEALTH_URL: `${ok.url}/health`,
      HERMES_HEALTH_URL: `${ok.url}/health`,
      QRIS_HEALTH_URL: `${ok.url}`,
      PDF_HEALTH_URL: `${ok.url}`,
      REDIS_CHECK_CMD: "printf 'volatile-lru\\nyes\\n'",
    });
    expect(resRedis.exitCode).not.toBe(0);
    expect(resRedis.stderr).toContain("OPS_SMOKE_FAILED");

    const resRedisNoAof = await runSmoke({
      BOT_HEALTH_URL: `${ok.url}/health`,
      HERMES_HEALTH_URL: `${ok.url}/health`,
      QRIS_HEALTH_URL: `${ok.url}`,
      PDF_HEALTH_URL: `${ok.url}`,
      REDIS_CHECK_CMD: "printf 'noeviction\\nno\\n'",
    });
    expect(resRedisNoAof.exitCode).not.toBe(0);
    expect(resRedisNoAof.stderr).toContain("OPS_SMOKE_FAILED");

    const resWorker = await runSmoke({
      BOT_HEALTH_URL: `${ok.url}/health`,
      HERMES_HEALTH_URL: `${ok.url}/health`,
      QRIS_HEALTH_URL: badWorker.url,
      PDF_HEALTH_URL: `${ok.url}`,
      REDIS_CHECK_CMD: "printf 'noeviction\\nyes\\n'",
    });
    expect(resWorker.exitCode).not.toBe(0);
    expect(resWorker.stderr).toContain("OPS_SMOKE_FAILED");

    const resWorker502 = await runSmoke({
      BOT_HEALTH_URL: `${ok.url}/health`,
      HERMES_HEALTH_URL: `${ok.url}/health`,
      QRIS_HEALTH_URL: `${ok.url}`,
      PDF_HEALTH_URL: badGateway.url,
      REDIS_CHECK_CMD: "printf 'noeviction\\nyes\\n'",
    });
    expect(resWorker502.exitCode).not.toBe(0);
    expect(resWorker502.stderr).toContain("OPS_SMOKE_FAILED");

    const resConnRefused = await runSmoke({
      BOT_HEALTH_URL: `${closedUrl}/health`,
      HERMES_HEALTH_URL: `${ok.url}/health`,
      QRIS_HEALTH_URL: `${ok.url}`,
      PDF_HEALTH_URL: `${ok.url}`,
      REDIS_CHECK_CMD: "printf 'noeviction\\nyes\\n'",
    });
    expect(resConnRefused.exitCode).not.toBe(0);
    expect(resConnRefused.stderr).toContain("OPS_SMOKE_FAILED");
  });
});
