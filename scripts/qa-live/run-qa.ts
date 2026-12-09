import path from "node:path";
import { persistRunArtifacts } from "./src/artifacts";
import { collectSecretValues, isLiveRunEnabled, loadQaEnv, type QaEnvConfig } from "./src/env";
import { GmailQaClient } from "./src/gmail-client";
import { formatJsonReport, formatMarkdownReport, type QaLiveReport } from "./src/report";
import { runQaSuite, type QaRunnerDeps } from "./src/runner";
import { collectSystemLogs, type SystemLogSpawnFn } from "./src/system-logs";
import { createGramJsTransport, TelegramQaClient } from "./src/telegram-client";
import { Wf04SettlementClient } from "./src/wf04-client";

export interface QaCliOptions {
  outputBaseDir?: string;
  spawnFn?: SystemLogSpawnFn;
}

export interface QaCliResult {
  exitCode: number;
  status: "PASS" | "FAIL" | "QA_LIVE_GATE_DISABLED";
  report?: QaLiveReport;
  artifactDir?: string;
}

const DEFAULT_ARTIFACT_BASE_DIR = path.resolve(import.meta.dir, "../../logs/qa-live");

/**
 * CLI entrypoint for live QA execution. Fails closed unless QA_LIVE_RUN === "1".
 */
export async function runCli(
  env: Record<string, string | undefined> = process.env,
  depsFactory?: (cfg: QaEnvConfig) => Promise<QaRunnerDeps>,
  options?: QaCliOptions,
): Promise<QaCliResult> {
  if (!isLiveRunEnabled(env)) {
    return {
      exitCode: 0,
      status: "QA_LIVE_GATE_DISABLED",
    };
  }

  const config = loadQaEnv(env);
  const secrets = collectSecretValues(config);
  const deps: QaRunnerDeps = depsFactory
    ? await depsFactory(config)
    : {
        telegram: new TelegramQaClient(
          await createGramJsTransport(config),
          config.telegramBotUsername,
        ),
        gmail: new GmailQaClient(config),
        wf04: new Wf04SettlementClient(config),
      };

  try {
    const result = await runQaSuite(deps, config);
    const artifactDir = await persistRunArtifacts({
      baseDir: options?.outputBaseDir ?? DEFAULT_ARTIFACT_BASE_DIR,
      report: result,
      events: result.events,
      secrets,
    });

    if (result.overallStatus === "FAIL" && config.systemLogSshHost) {
      await collectSystemLogs({
        sshHost: config.systemLogSshHost,
        sshUser: config.systemLogSshUser,
        sshKeyPath: config.systemLogSshKeyPath,
        tailLines: config.systemLogTailLines,
        runDir: artifactDir,
        secrets,
        spawnFn: options?.spawnFn,
      });
    }

    console.log(formatMarkdownReport(result, secrets));
    console.log("");
    console.log(formatJsonReport(result, secrets));

    return {
      exitCode: result.overallStatus === "PASS" ? 0 : 1,
      status: result.overallStatus,
      report: result,
      artifactDir,
    };
  } finally {
    await deps.telegram.close?.();
  }
}

if (import.meta.main) {
  const result = await runCli();
  if (result.status === "QA_LIVE_GATE_DISABLED") {
    console.error("QA_LIVE_GATE_DISABLED: set QA_LIVE_RUN=1 to execute live QA suite.");
  }
  process.exitCode = result.exitCode;
}
