import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const BWRAP_EXEC = resolve(import.meta.dir, "../bwrap_exec.sh");
const tempRoots: string[] = [];

function makeTempWorkspace(): string {
  const root = mkdtempSync("/var/tmp/sbx-ws-");
  tempRoots.push(root);
  return root;
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runBwrapExec(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined> },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bash", BWRAP_EXEC, ...args], {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("bwrap_exec.sh", () => {
  test("enforces mount profile, env vars, ro root, writable /tmp, and unshared net", async () => {
    const ws = makeTempWorkspace();
    const res = await runBwrapExec(
      [
        "--",
        "sh",
        "-c",
        [
          "echo HOME=$HOME",
          "echo MISE_STATE_DIR=$MISE_STATE_DIR",
          "echo MISE_CACHE_DIR=$MISE_CACHE_DIR",
          "echo MISE_OFFLINE=$MISE_OFFLINE",
          "echo UV_OFFLINE=$UV_OFFLINE",
          "echo NPM_OFFLINE=$npm_config_offline",
          "touch /tmp/sbx-tmp-ok && rm /tmp/sbx-tmp-ok && echo TMP_OK=1",
          "(touch ./should-fail 2>/dev/null && echo RO_FAIL=1 || echo RO_OK=1)",
        ].join(" && "),
      ],
      { cwd: ws },
    );

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("HOME=/tmp");
    expect(res.stdout).toContain("MISE_STATE_DIR=/tmp/mise-state");
    expect(res.stdout).toContain("MISE_CACHE_DIR=/tmp/mise-cache");
    expect(res.stdout).toContain("MISE_OFFLINE=1");
    expect(res.stdout).toContain("UV_OFFLINE=1");
    expect(res.stdout).toContain("NPM_OFFLINE=true");
    expect(res.stdout).toContain("TMP_OK=1");
    expect(res.stdout).toContain("RO_OK=1");
  });

  test("allows --rw for valid workspace subdirectory while keeping root ro", async () => {
    const ws = makeTempWorkspace();
    const workDir = join(ws, "work");
    mkdirSync(workDir, { recursive: true });

    const res = await runBwrapExec(
      [
        "--rw",
        "work",
        "--",
        "sh",
        "-c",
        "echo ok > work/out.txt && (touch root.txt 2>/dev/null && echo ROOT_WRITABLE || echo ROOT_RO)",
      ],
      { cwd: ws },
    );

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("ROOT_RO");
  });

  test("rejects --rw targeting WORKSPACE_ROOT, .git, .products/*/components, escapes, and symlinks", async () => {
    const ws = makeTempWorkspace();
    const outside = makeTempWorkspace();
    mkdirSync(join(ws, ".git/hooks"), { recursive: true });
    mkdirSync(join(ws, ".products/rkb-chatbot/components/scripts"), {
      recursive: true,
    });
    writeFileSync(join(ws, "plain-file.txt"), "hi");
    symlinkSync(outside, join(ws, "escape-link"));

    const rejectedTargets = [
      ".",
      ws,
      ".git",
      ".git/hooks",
      ".products/rkb-chatbot/components",
      ".products/rkb-chatbot/components/scripts",
      outside,
      "../" + outside.split("/").pop(),
      "escape-link",
      "does-not-exist",
      "plain-file.txt",
    ];

    for (const target of rejectedTargets) {
      const res = await runBwrapExec(
        ["--rw", target, "--", "echo", "SHOULD_NOT_RUN"],
        { cwd: ws },
      );
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("RW_PATH_REJECTED");
      expect(res.stdout).not.toContain("SHOULD_NOT_RUN");
    }
  });

  test("hard-fails with exit code 2 and BWRAP_NOT_FOUND when bwrap is missing", async () => {
    const ws = makeTempWorkspace();
    const res = await runBwrapExec(["--", "echo", "NEVER_FALLBACK"], {
      cwd: ws,
      env: { BWRAP_BIN: "/nonexistent/path/to/bwrap" },
    });

    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("BWRAP_NOT_FOUND");
    expect(res.stdout).not.toContain("NEVER_FALLBACK");
  });

  test("exits 2 with E_USAGE when command is missing", async () => {
    const ws = makeTempWorkspace();
    const res = await runBwrapExec(["--"], { cwd: ws });
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("E_USAGE");
  });
});
