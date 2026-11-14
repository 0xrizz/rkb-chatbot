import { defineCommand, runCommand, renderUsage } from "citty";
import pc from "picocolors";
import { featureCommand } from "./commands/feature";
import { dossierCommand } from "./commands/dossier";
import { ticketCommand } from "./commands/ticket";
import { frontierCommand } from "./commands/frontier";
import { validateCommand } from "./commands/validate";
import { instructionsCommand } from "./commands/instructions";
import { graduateCommand } from "./commands/graduate";

export const mainCommand = defineCommand({
  meta: {
    name: "rkb",
    version: "1.0.0",
    description: "Agent Developer CLI for RKB Roastery Spec-Driven Development",
  },
  args: {
    json: {
      type: "boolean",
      description: "Output strictly JSON envelope",
      default: false,
    },
  },
  subCommands: {
    feature: featureCommand,
    dossier: dossierCommand,
    ticket: ticketCommand,
    frontier: frontierCommand,
    validate: validateCommand,
    instructions: instructionsCommand,
    graduate: graduateCommand,
  },
});

const IO_ERROR_CODES = new Set([
  "ENOENT",
  "EACCES",
  "EISDIR",
  "EPERM",
  "EMFILE",
  "ENOTDIR",
  "EROFS",
  "ENOSPC",
  "EEXIST",
  "ENOTEMPTY",
  "EBUSY",
]);

export function getExitCodeForError(error: any): number {
  if (!error) return 1;

  if (
    error.name === "CLIError" ||
    error.code === "EARG" ||
    error.code === "E_NO_COMMAND" ||
    error.code === "E_UNKNOWN_COMMAND" ||
    error.code === "E_NO_VERSION" ||
    (typeof error.message === "string" &&
      (error.message.startsWith("Missing required positional argument") ||
        error.message.startsWith("Unknown command") ||
        error.message.startsWith("No command specified")))
  ) {
    return 2;
  }

  if (
    error.code &&
    typeof error.code === "string" &&
    IO_ERROR_CODES.has(error.code)
  ) {
    return 3;
  }

  return 1;
}

export async function resolveSubCommand(
  cmd: any,
  rawArgs: string[],
  parent?: any
): Promise<[any, any]> {
  const subCommands =
    typeof cmd.subCommands === "function"
      ? await cmd.subCommands()
      : cmd.subCommands;
  if (subCommands && Object.keys(subCommands).length > 0) {
    const subCommandArgIndex = rawArgs.findIndex((arg) => !arg.startsWith("-"));
    if (subCommandArgIndex !== -1) {
      const subCommandName = rawArgs[subCommandArgIndex];
      const subCommand =
        typeof subCommands[subCommandName] === "function"
          ? await subCommands[subCommandName]()
          : subCommands[subCommandName];
      if (subCommand) {
        return resolveSubCommand(
          subCommand,
          rawArgs.slice(subCommandArgIndex + 1),
          cmd
        );
      }
    }
  }
  return [cmd, parent];
}

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  const rawArgs = argv;
  const isJson = rawArgs.includes("--json");
  const nonJsonArgs = rawArgs.filter((a) => a !== "--json");
  const normalizedArgs = isJson ? [...nonJsonArgs, "--json"] : rawArgs;

  // Bare execution with no arguments
  if (rawArgs.length === 0) {
    const usage = await renderUsage(mainCommand);
    console.log(usage);
    process.exit(0);
  }

  // Bare execution with only --json flag
  if (rawArgs.length === 1 && rawArgs[0] === "--json") {
    console.log(
      JSON.stringify({
        success: false,
        error: {
          code: "E_NO_COMMAND",
          message: "No command specified.",
        },
      })
    );
    process.exit(2);
  }

  // Version flags
  if (
    nonJsonArgs.length === 1 &&
    (nonJsonArgs[0] === "--version" || nonJsonArgs[0] === "-v")
  ) {
    if (isJson) {
      console.log(JSON.stringify({ success: true, version: "1.0.0" }));
    } else {
      console.log("1.0.0");
    }
    process.exit(0);
  }

  // Help flags
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    const helpFilteredArgs = rawArgs.filter(
      (arg) => arg !== "--help" && arg !== "-h" && arg !== "--json"
    );
    const [targetCmd, targetParent] = await resolveSubCommand(
      mainCommand,
      helpFilteredArgs
    );
    const usage = await renderUsage(targetCmd, targetParent);
    console.log(usage);
    process.exit(0);
  }

  try {
    await runCommand(mainCommand, { rawArgs: normalizedArgs });
    if (typeof process.exitCode === "number" && process.exitCode !== 0) {
      process.exit(process.exitCode);
    }
    process.exit(0);
  } catch (error: any) {
    const exitCode = getExitCodeForError(error);
    if (isJson) {
      const code =
        error.code ||
        (exitCode === 2
          ? "ARGUMENT_ERROR"
          : exitCode === 3
            ? "IO_ERROR"
            : "ERROR");
      const message = error.message || String(error);
      console.log(
        JSON.stringify({
          success: false,
          error: {
            code,
            message,
          },
        })
      );
    } else {
      console.error(pc.red(`✖ ${error.message || String(error)}`));
      if (error.name === "CLIError" || exitCode === 2) {
        try {
          const [targetCmd, targetParent] = await resolveSubCommand(
            mainCommand,
            normalizedArgs.filter((a) => !a.startsWith("-"))
          );
          console.error("\n" + (await renderUsage(targetCmd, targetParent)));
        } catch {
          // ignore usage render error
        }
      }
    }
    process.exit(exitCode);
  }
}

if (import.meta.main) {
  runCli();
}
