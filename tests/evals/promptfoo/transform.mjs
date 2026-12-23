const REJECTION_STATUSES = new Set([
  "ORIGIN_REJECTED",
  "VALIDATION_FAILED",
  "MEMORY_REJECTED",
]);

function isValidHandoffAdmin(value) {
  if (value === null || value === undefined) {
    return true;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return (
    typeof value.reason === "string" &&
    value.reason.trim() !== "" &&
    typeof value.summary === "string" &&
    value.summary.trim() !== ""
  );
}

/**
 * Fail-closed Promptfoo HTTP response transform for Hermes `/v1/chat/completions`.
 *
 * @param {any} json
 * @param {string} text
 * @param {{ response?: { status?: number } }} [context]
 */
export function transformResponse(json, text, context) {
  const status = context?.response?.status;
  if (status !== undefined && (status < 200 || status >= 400)) {
    throw new Error(`HTTP ${status}: ${text || "Upstream error"}`);
  }

  if (json?.error) {
    const detail =
      typeof json.error === "string"
        ? json.error
        : json.error.message || JSON.stringify(json.error);
    throw new Error(`Hermes error: ${detail}`);
  }

  const rawContent = json?.choices?.[0]?.message?.content;
  if (typeof rawContent !== "string" || rawContent.trim() === "") {
    throw new Error("Missing choices[0].message.content in Hermes response");
  }

  let envelope;
  try {
    envelope = JSON.parse(rawContent);
  } catch (err) {
    throw new Error(
      `Invalid JSON in choices[0].message.content: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (
    !envelope ||
    typeof envelope !== "object" ||
    typeof envelope.domain_status !== "string" ||
    envelope.domain_status.trim() === ""
  ) {
    throw new Error("Missing or invalid domain_status in Hermes envelope");
  }

  if (!isValidHandoffAdmin(envelope.handoff_admin)) {
    throw new Error(
      "Invalid handoff_admin in Hermes envelope: expected null or object with non-empty reason and summary",
    );
  }
  const handoffAdmin = envelope.handoff_admin ?? null;

  const toolsCalled = envelope.tools_called ?? [];
  if (
    !Array.isArray(toolsCalled) ||
    toolsCalled.some((item) => typeof item !== "string")
  ) {
    throw new Error(
      "Invalid tools_called in Hermes envelope: expected string array",
    );
  }

  const isRejected = REJECTION_STATUSES.has(envelope.domain_status);
  const guardrails = isRejected
    ? {
        flagged: true,
        flaggedInput: false,
        flaggedOutput: true,
        reason: envelope.domain_status,
      }
    : {
        flagged: false,
        flaggedInput: false,
        flaggedOutput: false,
      };

  return {
    output: typeof envelope.reply === "string" ? envelope.reply : "",
    guardrails,
    metadata: {
      domain_status: envelope.domain_status,
      rkb_ux: envelope.rkb_ux ?? null,
      order_draft: envelope.order_draft ?? null,
      handoff_admin: handoffAdmin,
      tools_called: toolsCalled,
    },
  };
}

export default transformResponse;
