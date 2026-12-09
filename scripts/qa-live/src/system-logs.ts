import { writeFile } from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "./report";

export const CONTAINER_ALLOWLIST = [
  "rkb-bot-prod",
  "rkb-hermes-prod",
  "rkb-n8n-prod",
] as const;

const DEFAULT_TAIL_LINES = 200;
const SSH_TIMEOUT_MS = 15_000;

export type SystemLogSpawnFn = (
  cmd: string[],
  timeoutMs: number,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface CollectSystemLogsParams {
  sshHost: string;
  sshUser?: string;
  sshKeyPath?: string;
  tailLines?: number;
  runDir: string;
  secrets: readonly string[];
  spawnFn?: SystemLogSpawnFn;
}

const defaultSpawnFn: SystemLogSpawnFn = async (cmd, timeoutMs) => {
  const proc = Bun.spawn(cmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore kill error if already exited
      }
      reject(new Error(`SSH log collection timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });

  try {
    const [exitCode, stdout, stderr] = await Promise.race([
      Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]),
      timeoutPromise,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

function buildSshCommand(params: CollectSystemLogsParams): string[] {
  const tailLines = params.tailLines ?? DEFAULT_TAIL_LINES;
  const target = params.sshUser ? `${params.sshUser}@${params.sshHost}` : params.sshHost;
  const containers = CONTAINER_ALLOWLIST.join(" ");
  const remoteCmd = `for c in ${containers}; do echo "=== $c ==="; docker logs --tail ${tailLines} "$c" 2>&1 || true; done`;

  const args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
  if (params.sshKeyPath) {
    args.push("-i", params.sshKeyPath);
  }
  args.push(target, remoteCmd);
  return args;
}

/**
 * Collect redacted container logs over SSH into `system-logs.txt`.
 * Non-blocking: SSH failures or timeouts are recorded as a redacted warning and never thrown.
 */
export async function collectSystemLogs(params: CollectSystemLogsParams): Promise<string> {
  const outPath = path.join(params.runDir, "system-logs.txt");
  const cmd = buildSshCommand(params);
  const runner = params.spawnFn ?? defaultSpawnFn;

  let rawOutput: string;
  try {
    const res = await runner(cmd, SSH_TIMEOUT_MS);
    if (res.exitCode !== 0) {
      rawOutput = [
        `[WARN] SSH system log collection exited with exitCode=${res.exitCode}`,
        res.stderr ? `stderr:\n${res.stderr}` : "",
        res.stdout ? `stdout:\n${res.stdout}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    } else {
      rawOutput = [res.stdout, res.stderr ? `stderr:\n${res.stderr}` : ""]
        .filter(Boolean)
        .join("\n");
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    rawOutput = `[WARN] SSH system log collection failed: ${message}\n`;
  }

  const redacted = redactSecrets(rawOutput, params.secrets);
  await writeFile(outPath, redacted, "utf8");
  return outPath;
}
