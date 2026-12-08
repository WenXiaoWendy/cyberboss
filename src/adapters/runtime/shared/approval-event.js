const {
  extractApprovalCommandTokens,
  extractApprovalFilePath,
  extractApprovalFilePaths,
  buildApprovalMatchTokens,
} = require("./approval-command");

function buildApprovalRequestedRuntimeEvent({ sessionId, requestId, toolName, input }) {
  const readableToolName = formatReadableToolName(toolName);
  const filePathOptions = { preferredKeys: ["file_path", "filePath", "path"] };
  return {
    type: "runtime.approval.requested",
    payload: {
      threadId: sessionId,
      requestId,
      reason: `Tool: ${readableToolName || ""}`,
      command: formatToolCommand(toolName, input),
      filePath: extractApprovalFilePath(input, filePathOptions),
      filePaths: extractApprovalFilePaths(input, filePathOptions),
      commandTokens: buildApprovalMatchTokens({
        toolName,
        commandTokens: extractApprovalCommandTokens(input, { preferredKeys: ["prefix_rule"] }),
        input,
        options: { preferredKeys: ["prefix_rule"] },
      }),
    },
  };
}

function formatToolCommand(toolName, input) {
  const name = formatReadableToolName(toolName);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return name;
  }
  const keys = Object.keys(input);
  if (keys.length === 0) {
    return name;
  }
  const formatted = keys
    .map((key) => `${key}: ${JSON.stringify(input[key])}`)
    .join("\n");
  const full = `${name}\n${formatted}`;
  return truncateCommand(full);
}

function formatReadableToolName(toolName) {
  const normalized = typeof toolName === "string" ? toolName.trim() : "";
  if (!normalized.startsWith("mcp__")) {
    return normalized;
  }
  const parts = normalized.split("__").filter(Boolean);
  if (parts.length < 3 || parts[0] !== "mcp") {
    return normalized;
  }
  return parts.slice(2).join("__") || normalized;
}

function truncateCommand(text, maxLines = 6, maxLineLength = 100) {
  const lines = String(text || "").split("\n");
  const truncated = lines.slice(0, maxLines).map((line) => {
    if (line.length <= maxLineLength) return line;
    return line.slice(0, maxLineLength) + " …";
  });
  const result = truncated.join("\n");
  if (lines.length > maxLines) {
    return result + "\n…";
  }
  return result;
}

module.exports = {
  buildApprovalRequestedRuntimeEvent,
  formatReadableToolName,
  formatToolCommand,
};
