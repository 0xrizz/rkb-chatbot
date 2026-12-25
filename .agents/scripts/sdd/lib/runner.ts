import {
  CliCodedError,
  type CliEnvelope,
  ERROR_CODES,
  errorEnvelope,
  okEnvelope,
} from "./envelope.ts";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface CommandRunOptions {
  readonly cwd?: string;
  readonly maxOutputBytes?: number;
}

export interface CommandRunner {
  run(cmd: readonly string[], cwd?: string, options?: CommandRunOptions): Promise<CommandResult>;
}

const DEFAULT_MAX_OUTPUT_BYTES = 65_536;

function tailTruncate(bytes: Uint8Array, maxBytes: number): { text: string; truncated: boolean } {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  if (maxBytes <= 0) {
    return { text: "", truncated: bytes.byteLength > 0 };
  }
  if (bytes.byteLength <= maxBytes) {
    return { text: decoder.decode(bytes), truncated: false };
  }
  const tail = bytes.subarray(bytes.byteLength - maxBytes);
  return { text: decoder.decode(tail), truncated: true };
}

export function createBunCommandRunner(): CommandRunner {
  return {
    async run(
      cmd: readonly string[],
      cwd?: string,
      options?: CommandRunOptions,
    ): Promise<CommandResult> {
      const effectiveCwd = cwd ?? options?.cwd;
      const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

      const proc = Bun.spawn([...cmd], {
        cwd: effectiveCwd,
        stdout: "pipe",
        stderr: "pipe",
      });

      const [stdoutBuf, stderrBuf, exitCode] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).arrayBuffer(),
        proc.exited,
      ]);

      const stdoutRes = tailTruncate(new Uint8Array(stdoutBuf), maxOutputBytes);
      const stderrRes = tailTruncate(new Uint8Array(stderrBuf), maxOutputBytes);

      return {
        exitCode,
        stdout: stdoutRes.text,
        stderr: stderrRes.text,
        truncated: stdoutRes.truncated || stderrRes.truncated,
      };
    },
  };
}

export async function readStdinJson(): Promise<unknown> {
  const raw = await new Response(Bun.stdin.stream()).text();
  if (raw.trim().length === 0) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new CliCodedError(
      ERROR_CODES.E_INVALID_JSON,
      `Invalid JSON on stdin: ${err instanceof Error ? err.message : String(err)}`,
      { exitCode: 2 },
    );
  }
}

export interface GlobalCliOptions {
  readonly json: boolean;
  readonly help: boolean;
  readonly repoRoot?: string;
  readonly args: string[];
}

export function parseGlobalCliArgs(argv: readonly string[]): GlobalCliOptions {
  let json = false;
  let help = false;
  let repoRoot: string | undefined;
  const remaining: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--json") {
      json = true;
    } else if (token === "--help" || token === "-h") {
      help = true;
    } else if (token === "--repo-root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --repo-root", {
          exitCode: 2,
        });
      }
      repoRoot = next;
      i += 1;
    } else if (token.startsWith("--repo-root=")) {
      const value = token.slice("--repo-root=".length);
      if (!value) {
        throw new CliCodedError(ERROR_CODES.E_USAGE, "Missing value for --repo-root", {
          exitCode: 2,
        });
      }
      repoRoot = value;
    } else {
      remaining.push(token);
    }
  }

  return { json, help, repoRoot, args: remaining };
}

export async function executeCli<T>(
  command: string,
  argv: readonly string[],
  handler: (args: string[], globals: GlobalCliOptions) => Promise<CliEnvelope<T>>,
  writeStdout: (text: string) => void = (text) => process.stdout.write(text),
): Promise<CliEnvelope<T>> {
  let envelope: CliEnvelope<T>;
  try {
    const globals = parseGlobalCliArgs(argv);
    if (globals.help) {
      const parts = command.trim().split(/\s+/).filter(Boolean);
      const scriptName = parts[0] || "cli";
      const subcommand = parts.slice(1).join(" ");
      const prefix = `mise x bun -- bun .agents/scripts/${scriptName}/cli.ts`;
      const target = subcommand ? `${prefix} ${subcommand}` : `${prefix} <subcommand>`;
      envelope = okEnvelope(command, {
        usage: `${target} [options]`,
        flags: ["--json", "--repo-root <path>", "--help"],
        examples: [`${target} --json`],
      } as unknown as T);
    } else {
      const forwarded = [...globals.args];
      if (globals.repoRoot) {
        forwarded.push("--repo-root", globals.repoRoot);
      }
      if (globals.json) {
        forwarded.push("--json");
      }
      envelope = await handler(forwarded, globals);
    }
  } catch (err) {
    if (err instanceof CliCodedError) {
      envelope = errorEnvelope<T>(command, err.exitCode, [
        {
          code: err.code,
          message: err.message,
          ...(err.path ? { path: err.path } : {}),
          ...(err.hint ? { hint: err.hint } : {}),
        },
      ]);
    } else {
      envelope = errorEnvelope<T>(command, 1, [
        {
          code: ERROR_CODES.E_INTERNAL,
          message: err instanceof Error ? err.message : String(err),
        },
      ]);
    }
  }

  writeStdout(`${JSON.stringify(envelope)}\n`);
  return envelope;
}

export async function runCli<T>(
  command: string,
  handler: (args: string[]) => Promise<CliEnvelope<T>>,
): Promise<never> {
  const envelope = await executeCli(command, process.argv.slice(2), (args) => handler(args));
  process.exit(envelope.exit_code);
}
