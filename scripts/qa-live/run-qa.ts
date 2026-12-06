import { collectSecretValues, isLiveRunEnabled, loadQaEnv, type QaEnvConfig } from "./src/env";
import { GmailQaClient } from "./src/gmail-client";
import { formatJsonReport, formatMarkdownReport, type QaLiveReport } from "./src/report";
import { runQaSuite, type QaRunnerDeps } from "./src/runner";
import { createGramJsTransport, TelegramQaClient } from "./src/telegram-client";
import { Wf04SettlementClient } from "./src/wf04-client";

export interface QaCliResult {
  exitCode: number;
  status: "PASS" | "FAIL" | "QA_LIVE_GATE_DISABLED";
  report?: QaLiveReport;
}

/**
 * CLI entrypoint for live QA execution. Fails closed unless QA_LIVE_RUN === "1".
 */
export async function runCli(
  env: Record<string, string | undefined> = process.env,
  depsFactory?: (cfg: QaEnvConfig) => Promise<QaRunnerDeps>,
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
    const report = await runQaSuite(deps, config);
    console.log(formatMarkdownReport(report, secrets));
    console.log("");
    console.log(formatJsonReport(report, secrets));

    return {
      exitCode: report.overallStatus === "PASS" ? 0 : 1,
      status: report.overallStatus,
      report,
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
