import crypto from "node:crypto";
import { transformResponse } from "./transform.mjs";

const DEFAULT_HERMES_URL = "http://127.0.0.1:8642/v1/chat/completions";
const REQUEST_TIMEOUT_MS = 30_000;

export default class HermesEvalProvider {
  constructor(options = {}) {
    this.providerId = options.id || "hermes-local";
    this.config = options.config || {};
  }

  id() {
    return this.providerId;
  }

  async callApi(prompt, context = {}) {
    const url = (this.config.url || process.env.HERMES_EVAL_URL || DEFAULT_HERMES_URL).trim();
    const apiKey = (
      (this.config.apiKey || "").trim() ||
      (process.env.HERMES_API_KEY || "").trim() ||
      (process.env.HERMES_API_SERVER_KEY || "").trim() ||
      (process.env.API_SERVER_KEY || "").trim()
    );
    const mode = this.config.sessionPrefix || "pf-case";
    const caseId = context?.vars?.case_id;
    const sessionId =
      typeof caseId === "string" && /^[a-z0-9-]+$/.test(caseId)
        ? `rkb:tg:eval-${mode}-${caseId}`
        : `rkb:tg:eval-${mode}-${crypto.randomBytes(6).toString("hex")}`;

    const headers = {
      "Content-Type": "application/json",
      "X-Hermes-Session-Id": sessionId,
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.config.model || process.env.HERMES_EVAL_MODEL || "hermes-agent",
          messages: [{ role: "user", content: String(prompt ?? "") }],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }

      return transformResponse(json, text, { response: { status: res.status } });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const safe = apiKey ? raw.replaceAll(apiKey, "[REDACTED]") : raw;
      return { error: `hermes-provider: ${safe}` };
    }
  }
}
