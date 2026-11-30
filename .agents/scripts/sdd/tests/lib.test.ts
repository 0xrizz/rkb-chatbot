import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CliCodedError, ERROR_CODES, errorEnvelope, okEnvelope } from "../lib/envelope.ts";
import { createBunCommandRunner, executeCli } from "../lib/runner.ts";
import { mutateState, readState, resolveStatePath, writeState } from "../lib/state.ts";
import { parseFrontmatter } from "../lib/yaml.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdd-lib-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("envelope.ts", () => {
  test("constructs success and error envelopes with exit codes 0, 1, 2", () => {
    const ok = okEnvelope("sdd validate", { valid: true }, ["minor warning"]);
    expect(ok.ok).toBe(true);
    expect(ok.exit_code).toBe(0);
    expect(ok.errors).toEqual([]);
    expect(ok.data).toEqual({ valid: true });
    expect(ok.warnings).toEqual(["minor warning"]);

    const domainErr = errorEnvelope("sdd validate", 1, [
      { code: ERROR_CODES.E_VALIDATION, message: "bad file", path: "dossiers/a.md" },
    ]);
    expect(domainErr.ok).toBe(false);
    expect(domainErr.exit_code).toBe(1);
    expect(domainErr.errors[0]?.code).toBe("E_VALIDATION");

    const usageErr = errorEnvelope("sdd", 2, [
      { code: ERROR_CODES.E_USAGE, message: "unknown flag" },
    ]);
    expect(usageErr.ok).toBe(false);
    expect(usageErr.exit_code).toBe(2);
  });
});

describe("state.ts", () => {
  test("returns default StateDocument when .agents/state.json is absent", () => {
    const root = makeTempDir();
    const state = readState(root);
    expect(state.sdd_state).toEqual({});
    expect(state.execution_posture.active_mode).toBe("standard");
    expect(state.execution_posture.active_leases).toEqual([]);
  });

  test("writeState and mutateState persist atomically without leaving .tmp files", () => {
    const root = makeTempDir();
    const next = mutateState(root, (cur) => ({
      ...cur,
      sdd_state: { feature: "sdd" },
      execution_posture: {
        active_mode: "leased",
        active_leases: [{ id: "L-1", scope: "artifacts/" }],
      },
    }));

    expect(next.execution_posture.active_mode).toBe("leased");
    expect(next.execution_posture.active_leases).toHaveLength(1);

    const statePath = resolveStatePath(root);
    const raw = fs.readFileSync(statePath, "utf-8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw)).toEqual(next);

    const agentsFiles = fs.readdirSync(path.join(root, ".agents"));
    expect(agentsFiles).toEqual(["state.json"]);
  });

  test("throws E_STATE_CORRUPT and preserves file when .agents/state.json is malformed", () => {
    const root = makeTempDir();
    const statePath = resolveStatePath(root);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "{corrupt json", "utf-8");

    expect(() => readState(root)).toThrow(CliCodedError);
    try {
      readState(root);
    } catch (err) {
      expect(err).toBeInstanceOf(CliCodedError);
      const coded = err as CliCodedError;
      expect(coded.code).toBe("E_STATE_CORRUPT");
      expect(coded.path).toBe(".agents/state.json");
    }

    expect(() => mutateState(root, (s) => s)).toThrow(CliCodedError);
    expect(fs.readFileSync(statePath, "utf-8")).toBe("{corrupt json");
  });

  test("throws E_STATE_CORRUPT when root JSON is not a plain object", () => {
    const root = makeTempDir();
    const statePath = resolveStatePath(root);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "[]", "utf-8");

    expect(() => readState(root)).toThrow(CliCodedError);
  });

  test("writeState throws E_IO when target path is a directory", () => {
    const root = makeTempDir();
    const statePath = resolveStatePath(root);
    fs.mkdirSync(statePath, { recursive: true });

    expect(() => writeState(root, readState(makeTempDir()))).toThrow(CliCodedError);
    const entries = fs.readdirSync(path.join(root, ".agents"));
    expect(entries.some((e) => e.includes(".tmp."))).toBe(false);
  });
});

describe("yaml.ts", () => {
  test("parses LF and CRLF YAML frontmatter via Bun.YAML.parse", () => {
    const raw = "---\r\nid: TECH-001\r\ntags:\r\n  - a\r\n  - b\r\n---\r\n# Body\r\nHello";
    const parsed = parseFrontmatter(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.frontmatter).toEqual({ id: "TECH-001", tags: ["a", "b"] });
    expect(parsed.body).toBe("# Body\r\nHello");
  });

  test("handles empty frontmatter and documents without frontmatter", () => {
    const noFm = parseFrontmatter("# Just markdown\n");
    expect(noFm.hasFrontmatter).toBe(false);
    expect(noFm.frontmatter).toEqual({});
    expect(noFm.body).toBe("# Just markdown\n");

    const emptyFm = parseFrontmatter("---\n---\nContent");
    expect(emptyFm.hasFrontmatter).toBe(true);
    expect(emptyFm.frontmatter).toEqual({});
    expect(emptyFm.body).toBe("Content");
  });

  test("throws E_YAML_PARSE on unterminated or malformed YAML frontmatter", () => {
    expect(() => parseFrontmatter("---\nid: 1\nno closing")).toThrow(CliCodedError);
    expect(() => parseFrontmatter("---\nfoo: [unclosed\n---\nbody")).toThrow(CliCodedError);
    expect(() => parseFrontmatter("---\n- just a list\n---\nbody")).toThrow(CliCodedError);

    try {
      parseFrontmatter("---\nfoo: [unclosed\n---\nbody");
    } catch (err) {
      expect((err as CliCodedError).code).toBe("E_YAML_PARSE");
    }
  });
});

describe("runner.ts", () => {
  test("CommandRunner supports cwd positional and options.cwd and tail-truncates output", async () => {
    const runner = createBunCommandRunner();
    const dir = makeTempDir();

    const pwdRes = await runner.run(["pwd"], dir);
    expect(pwdRes.exitCode).toBe(0);
    expect(pwdRes.stdout.trim()).toBe(fs.realpathSync(dir));
    expect(pwdRes.truncated).toBe(false);

    const optCwdRes = await runner.run(["pwd"], undefined, { cwd: dir });
    expect(optCwdRes.stdout.trim()).toBe(fs.realpathSync(dir));

    // Tail truncation with explicit maxOutputBytes
    const truncRes = await runner.run(
      ["bun", "-e", "process.stdout.write('A'.repeat(200) + 'TAIL_END')"],
      undefined,
      { maxOutputBytes: 32 },
    );
    expect(truncRes.exitCode).toBe(0);
    expect(truncRes.truncated).toBe(true);
    expect(Buffer.byteLength(truncRes.stdout, "utf-8")).toBe(32);
    expect(truncRes.stdout.endsWith("TAIL_END")).toBe(true);

    // Default 65_536 byte tail truncation
    const largeRes = await runner.run([
      "bun",
      "-e",
      "process.stdout.write('X'.repeat(70000) + 'FINAL_64K')",
    ]);
    expect(largeRes.truncated).toBe(true);
    expect(Buffer.byteLength(largeRes.stdout, "utf-8")).toBe(65_536);
    expect(largeRes.stdout.endsWith("FINAL_64K")).toBe(true);
  });

  test("executeCli handles --help, --repo-root validation, and error mapping", async () => {
    let out = "";
    const helpEnv = await executeCli(
      "sdd",
      ["--help", "--json"],
      async () => okEnvelope("sdd", {}),
      (t) => {
        out = t;
      },
    );
    expect(helpEnv.exit_code).toBe(0);
    expect(JSON.parse(out).ok).toBe(true);

    const badFlagEnv = await executeCli(
      "sdd",
      ["--repo-root"],
      async () => okEnvelope("sdd", {}),
      () => {},
    );
    expect(badFlagEnv.exit_code).toBe(2);
    expect(badFlagEnv.errors[0]?.code).toBe("E_USAGE");

    const crashEnv = await executeCli(
      "sdd",
      [],
      async () => {
        throw new Error("boom");
      },
      () => {},
    );
    expect(crashEnv.exit_code).toBe(1);
    expect(crashEnv.errors[0]?.code).toBe("E_INTERNAL");
  });

  test("readStdinJson parses valid JSON, returns null on empty stdin, and throws E_INVALID_JSON on malformed JSON", async () => {
    const runnerPath = path.resolve(import.meta.dir, "..", "lib", "runner.ts");
    const runSnippet = async (stdinText: string) => {
      const proc = Bun.spawn(
        [
          "bun",
          "-e",
          `import { readStdinJson } from ${JSON.stringify(runnerPath)}; try { const res = await readStdinJson(); console.log(JSON.stringify({ ok: true, res })); } catch (e) { console.log(JSON.stringify({ ok: false, code: e.code, exitCode: e.exitCode })); }`,
        ],
        {
          stdin: new Blob([stdinText]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const out = await new Response(proc.stdout).text();
      await proc.exited;
      return JSON.parse(out.trim());
    };

    expect(await runSnippet('{"hello":"world"}')).toEqual({ ok: true, res: { hello: "world" } });
    expect(await runSnippet("   \n")).toEqual({ ok: true, res: null });
    expect(await runSnippet("{bad-json")).toEqual({
      ok: false,
      code: "E_INVALID_JSON",
      exitCode: 2,
    });
  });
});
