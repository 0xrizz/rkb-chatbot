import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const PREPROD_SH = join(ROOT_DIR, "scripts", "preprod.sh");
const DEV_COMPOSE = join(ROOT_DIR, "docker-compose.dev.yml");
const PREPROD_COMPOSE = join(ROOT_DIR, "docker-compose.preprod.yml");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createDockerStub(mode: "preprod_only" | "dev_label" | "dev_project"): string {
  const binDir = mkdtempSync(join(tmpdir(), "rkb-preprod-test-"));
  tempDirs.push(binDir);
  const dockerPath = join(binDir, "docker");

  const script = `#!/usr/bin/env bash
set -euo pipefail

mode="${mode}"
args="$*"

if [[ "$1" == "ps" ]]; then
  if [[ "$mode" == "dev_label" && "$args" == *"com.docker.compose.project.config_files=${DEV_COMPOSE}"* ]]; then
    echo "dev-container-123"
    exit 0
  fi
  if [[ "$mode" == "preprod_only" && "$args" == *"com.docker.compose.project.config_files=${PREPROD_COMPOSE}"* ]]; then
    echo "preprod-container-456"
    exit 0
  fi
  exit 0
fi

if [[ "$1" == "compose" ]]; then
  if [[ "$mode" == "dev_project" && "$args" == *"-p rkb-dev"* ]]; then
    echo "dev-compose-container-789"
    exit 0
  fi
  exit 0
fi

exit 0
`;

  writeFileSync(dockerPath, script, "utf8");
  chmodSync(dockerPath, 0o755);
  return binDir;
}

function runCheckDevConflict(binDir: string): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const proc = Bun.spawnSync(
    ["bash", "-c", `source "${PREPROD_SH}" && check_dev_conflict`],
    {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("scripts/preprod.sh check_dev_conflict", () => {
  test("exits 0 when only preprod (rkb-chatbot / docker-compose.preprod.yml) containers are running", () => {
    const binDir = createDockerStub("preprod_only");
    const result = runCheckDevConflict(binDir);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("exits 1 when dev container is running with docker-compose.dev.yml label", () => {
    const binDir = createDockerStub("dev_label");
    const result = runCheckDevConflict(binDir);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Dev stack (docker-compose.dev.yml) has running containers.");
  });

  test("exits 1 when dev container is running under rkb-dev compose project", () => {
    const binDir = createDockerStub("dev_project");
    const result = runCheckDevConflict(binDir);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Dev stack (docker-compose.dev.yml) has running containers.");
  });
});

describe("compose project isolation", () => {
  test("docker-compose.dev.yml declares name: rkb-dev", () => {
    const content = readFileSync(DEV_COMPOSE, "utf8");
    expect(content).toMatch(/^name:\s*rkb-dev\s*$/m);
  });

  test("docker-compose.preprod.yml does not set name: rkb-dev", () => {
    const content = readFileSync(PREPROD_COMPOSE, "utf8");
    expect(content).not.toMatch(/^name:\s*rkb-dev\s*$/m);
  });
});
