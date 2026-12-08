const { buildApprovalRequestedRuntimeEvent } = require("../shared/approval-event");

function mapCodeBuddyMessageToRuntimeEvent(message, raw) {
  const type = message?.type;
  switch (type) {
    case "context.updated":
      return {
        type: "runtime.context.updated",
        payload: normalizeCodeBuddyContextPayload(message, raw),
      };
    case "turn.started":
      return {
        type: "runtime.turn.started",
        payload: {
          threadId: message.sessionId,
          turnId: message.turnId,
        },
      };
    case "turn.completed":
      return {
        type: "runtime.turn.completed",
        payload: {
          threadId: message.sessionId,
          turnId: message.turnId,
          text: typeof message.text === "string" ? message.text : "",
        },
      };
    case "turn.failed":
      return {
        type: "runtime.turn.failed",
        payload: {
          threadId: message.sessionId,
          turnId: message.turnId,
          text: message.text || message.error || "❌ CodeBuddy execution failed",
        },
      };
    case "approval.requested":
      return buildApprovalRequestedRuntimeEvent(message);
    case "process.error":
    case "process.close":
      return {
        type: "runtime.turn.failed",
        payload: {
          threadId: message.sessionId,
          turnId: message.turnId,
          text: message.error || "❌ CodeBuddy runtime process exited unexpectedly",
        },
      };
    default:
      return null;
  }
}

function normalizeCodeBuddyContextPayload(message, raw) {
  const usage = raw?.message?.usage && typeof raw.message.usage === "object"
    ? raw.message.usage
    : (message?.usage && typeof message.usage === "object" ? message.usage : {});
  const inputTokens = numberOrZero(usage.input_tokens);
  const cacheCreationInputTokens = numberOrZero(usage.cache_creation_input_tokens);
  const cacheReadInputTokens = numberOrZero(usage.cache_read_input_tokens);
  const outputTokens = numberOrZero(usage.output_tokens);
  return {
    runtimeId: "codebuddy",
    threadId: normalizeString(message?.sessionId),
    model: normalizeString(message?.model || raw?.message?.model),
    inputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    outputTokens,
    currentTokens: inputTokens + cacheCreationInputTokens + cacheReadInputTokens + outputTokens,
  };
}

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function numberOrZero(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

module.exports = { mapCodeBuddyMessageToRuntimeEvent };
