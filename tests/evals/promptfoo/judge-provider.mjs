const DEFAULT_MAX_TOKENS = 2048;
const DEFAULT_TEMPERATURE = 0;
const REQUEST_TIMEOUT_MS = 30_000;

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
    const model = String(this.config.model || process.env.EVAL_JUDGE_MODEL || "").trim();
    if (!model) {
      throw new Error("judge-provider: EVAL_JUDGE_MODEL is required");
    }
    const routerModel = String(process.env.ROUTER_MODEL || "").trim();
    const allowSameFamily = String(process.env.ALLOW_SAME_FAMILY_JUDGE || "").trim() === "1";
    if (routerModel && model.toLowerCase() === routerModel.toLowerCase() && !allowSameFamily) {
      throw new Error(
        "judge-provider: RKB_EVAL_SAME_FAMILY_JUDGE: EVAL_JUDGE_MODEL matches ROUTER_MODEL without ALLOW_SAME_FAMILY_JUDGE=1",
      );
    }
    const apiKey = String(this.config.apiKey || process.env.EVAL_JUDGE_API_KEY || "").trim();
    if (!apiKey) {
      throw new Error("judge-provider: EVAL_JUDGE_API_KEY is required");
    }
    const url = normalizeCompletionsUrl(
      this.config.apiBaseUrl || process.env.EVAL_JUDGE_BASE_URL,
    );

    const body = {
      model,
      messages: normalizeMessages(prompt),
      max_tokens: this.config.max_tokens ?? DEFAULT_MAX_TOKENS,
      temperature: this.config.temperature ?? DEFAULT_TEMPERATURE,
    };

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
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
        const safeMsg = msg.replaceAll(apiKey, "[REDACTED]");
        return { error: `judge-provider: ${safeMsg}` };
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
      const safe = raw.replaceAll(apiKey, "[REDACTED]");
      return { error: `judge-provider: ${safe}` };
    }
  }
}
