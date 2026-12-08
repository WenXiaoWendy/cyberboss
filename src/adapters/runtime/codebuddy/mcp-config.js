const fs = require("fs");
const path = require("path");

const CYBERBOSS_MCP_SERVER_NAME = "cyberboss_tools";

function buildCodeBuddyMcpServers({ workspaceRoot, cyberbossHome = "" } = {}) {
  return {
    [CYBERBOSS_MCP_SERVER_NAME]: buildCodeBuddyMcpServerConfig({ workspaceRoot, cyberbossHome }),
  };
}

function buildCodeBuddyMcpServerConfig({ workspaceRoot, cyberbossHome = "" } = {}) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  if (!normalizedWorkspaceRoot) {
    throw new Error("workspaceRoot is required to configure CodeBuddy project tools.");
  }
  const home = normalizeText(cyberbossHome)
    || process.env.CYBERBOSS_HOME
    || path.resolve(__dirname, "..", "..", "..", "..");
  const scriptPath = path.join(home, "bin", "cyberboss.js");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Cyberboss MCP entrypoint not found: ${scriptPath}`);
  }
  return {
    type: "stdio",
    command: process.execPath,
    args: [
      scriptPath,
      "tool-mcp-server",
      "--runtime-id",
      "codebuddy",
      "--workspace-root",
      normalizedWorkspaceRoot,
    ],
  };
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  CYBERBOSS_MCP_SERVER_NAME,
  buildCodeBuddyMcpServers,
  buildCodeBuddyMcpServerConfig,
};
