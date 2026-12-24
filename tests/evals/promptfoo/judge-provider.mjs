const DEFAULT_MAX_TOKENS = 2048;
const DEFAULT_TEMPERATURE = 0;
const REQUEST_TIMEOUT_MS = 30_000;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function tryUrlHost(raw) {
  try {
    const trimmed = String(raw || "").trim();
    if (!trimmed) {
      return "";
    }
    return new URL(trimmed).host.toLowerCase();
  } catch {
    return "";
  }
}

function isLocalHost(urlString) {
  try {
    return LOCAL_HOSTS.has(new URL(urlString).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function normalizeCompletionsUrl(rawBaseUrl) {
  const trimmed = String(rawBaseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("judge-provider: EVAL_JUDGE_BASE_URL is required");
  }
  const url = trimmed.endsWith("/chat/completions")
    ? trimmed
    : `${trimmed}/chat/completions`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`judge-provider: invalid judge base URL "${trimmed}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`judge-provider: unsupported URL protocol "${parsed.protocol}"`);
  }
  return url;
}

function normalizeMessages(prompt) {
  if (Array.isArray(prompt)) {
    return prompt;
  }
  const text = String(prompt ?? "");
  return [{ role: "user", content: text }];
}

export default class RkbJudgeEvalProvider {
  constructor(options = {}) {
    this.providerId = options.id || "rkb-judge-local";
    this.config = options.config || {};
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt) {
    const isSimulator = this.config.role === "simulator";
    const model = String(
      this.config.model ||
        (isSimulator ? process.env.EVAL_SIMULATOR_MODEL : "") ||
        process.env.EVAL_JUDGE_MODEL ||
        "",
    ).trim();
    if (!model) {
      throw new Error(
        isSimulator
          ? "judge-provider: EVAL_SIMULATOR_MODEL or EVAL_JUDGE_MODEL is required"
          : "judge-provider: EVAL_JUDGE_MODEL is required",
      );
    }
    const routerModel = String(process.env.ROUTER_MODEL || "").trim();
    const allowSameFamily = String(process.env.ALLOW_SAME_FAMILY_JUDGE || "").trim() === "1";
    if (routerModel && model.toLowerCase() === routerModel.toLowerCase() && !allowSameFamily) {
      throw new Error(
        "judge-provider: RKB_EVAL_SAME_FAMILY_JUDGE: EVAL_JUDGE_MODEL matches ROUTER_MODEL without ALLOW_SAME_FAMILY_JUDGE=1",
      );
    }

    let apiKey;
    let url;
    if (isSimulator) {
      url = normalizeCompletionsUrl(
        this.config.apiBaseUrl ||
          process.env.EVAL_SIMULATOR_BASE_URL ||
          process.env.EVAL_JUDGE_BASE_URL,
      );
      const judgeHost = tryUrlHost(process.env.EVAL_JUDGE_BASE_URL);
      const simHost = tryUrlHost(url);
      const sameHostAsJudge = Boolean(judgeHost && simHost && judgeHost === simHost);
      apiKey = String(
        this.config.apiKey ||
          process.env.EVAL_SIMULATOR_API_KEY ||
          (sameHostAsJudge ? process.env.EVAL_JUDGE_API_KEY : "") ||
          "",
      ).trim();
      if (!apiKey && !isLocalHost(url)) {
        throw new Error(
          "judge-provider: EVAL_SIMULATOR_API_KEY is required for non-local simulator endpoint",
        );
      }
    } else {
      apiKey = String(this.config.apiKey || process.env.EVAL_JUDGE_API_KEY || "").trim();
      if (!apiKey) {
        throw new Error("judge-provider: EVAL_JUDGE_API_KEY is required");
      }
      url = normalizeCompletionsUrl(
        this.config.apiBaseUrl || process.env.EVAL_JUDGE_BASE_URL,
      );
    }

    const redact = (s) => (apiKey ? s.replaceAll(apiKey, "[REDACTED]") : s);
    const headers = {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };

    const body = {
      model,
      messages: normalizeMessages(prompt),
      max_tokens: this.config.max_tokens ?? DEFAULT_MAX_TOKENS,
      temperature: this.config.temperature ?? DEFAULT_TEMPERATURE,
    };

    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const text = await res.text();
      if (res.status >= 400) {
        return { error: `judge-provider: HTTP ${res.status} from judge endpoint` };
      }

      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return { error: "judge-provider: judge response was not valid JSON" };
      }

      if (json?.error) {
        const msg =
          typeof json.error === "string" ? json.error : json.error.message || "judge error";
        return { error: `judge-provider: ${redact(msg)}` };
      }

      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        return { error: "judge-provider: missing choices[0].message.content" };
      }

      const usage = json?.usage;
      const tokenUsage =
        usage && typeof usage === "object"
          ? {
              total: usage.total_tokens ?? 0,
              prompt: usage.prompt_tokens ?? 0,
              completion: usage.completion_tokens ?? 0,
            }
          : undefined;

      return { output: content, ...(tokenUsage ? { tokenUsage } : {}) };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      return { error: `judge-provider: ${redact(raw)}` };
    }
  }
}
