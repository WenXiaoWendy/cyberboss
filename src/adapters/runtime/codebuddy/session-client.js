const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { buildCodeBuddyMcpServers } = require("./mcp-config");
const { normalizeCodeBuddyModels } = require("./model-catalog");

const APPROVAL_DENY_MESSAGE = "The user denied this tool use. Stop and wait for the user's instructions.";
const ASK_USER_QUESTION_DENY_MESSAGE = "AskUserQuestion is not available in this WeChat bridge. Ask in plain text or proceed with your best judgment.";
const SENSITIVE_KEYWORDS = /\b(?:key|token|secret|password|credential|api[_-]?key|auth[_-]?token|access[_-]?token|private[_-]?key)\b/i;
const SENSITIVE_PATTERNS = /\b(?:sk-[a-zA-Z0-9]{20,}|Bearer\s+[a-zA-Z0-9_\-]{20,}|AKIA[0-9A-Z]{16}|ghp_[a-zA-Z0-9]{36})\b/i;

class CodeBuddySessionClient {
  constructor({
    workspaceRoot,
    command = "codebuddy",
    env = process.env,
    model = "",
    permissionMode = "default",
    settingSources = ["user", "project", "local"],
    disableBackgroundTasks = true,
    ipcServer = null,
    cyberbossHome = "",
    sdk = null,
  }) {
    this.workspaceRoot = workspaceRoot;
    this.command = command || "codebuddy";
    this.env = env;
    this.model = model;
    this.permissionMode = permissionMode || "default";
    this.settingSources = Array.isArray(settingSources) ? settingSources : ["user", "project", "local"];
    this.disableBackgroundTasks = Boolean(disableBackgroundTasks);
    this.ipcServer = ipcServer;
    this.sdk = sdk;
    this.mcpServers = buildCodeBuddyMcpServers({ workspaceRoot, cyberbossHome });

    this.session = null;
    this.sessionId = "";
    this.resumeSessionId = "";
    this.pendingTurnId = "";
    this.activeThreadId = "";
    this.turnSequence = 0;
    this.lastAssistantText = "";
    this.pendingApprovals = new Map();
    this.listeners = new Set();
    this.alive = false;
    this.closed = false;
    this.turnSettled = true;
    this.hydratingModels = false;
    this.catalogHydrated = false;
    this.pendingTurnEvent = null;
  }

  onMessage(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event, raw) {
    if (this.ipcServer) {
      this.ipcServer.broadcast({ type: "processEvent", event, raw });
    }
    for (const listener of this.listeners) {
      try {
        listener(event, raw);
      } catch {
        // ignore listener errors
      }
    }
  }

  async connect(resumeSessionId = "") {
    if (this.session) {
      return this.sessionId;
    }
    this.closed = false;
    const rawResumeSessionId = normalizeText(resumeSessionId);
    if (rawResumeSessionId && !isValidSessionId(rawResumeSessionId)) {
      throw new Error(`Invalid CodeBuddy session ID: ${rawResumeSessionId}`);
    }
    const normalizedResumeSessionId = rawResumeSessionId ? normalizeSessionId(rawResumeSessionId) : "";
    const options = this.buildOptions();
    const sdk = this.resolveSdk();
    if (normalizedResumeSessionId) {
      this.session = sdk.unstable_v2_resumeSession(normalizedResumeSessionId, options);
      this.resumeSessionId = normalizedResumeSessionId;
    } else {
      this.session = sdk.unstable_v2_createSession({
        ...options,
        sessionId: crypto.randomUUID(),
      });
      this.resumeSessionId = "";
    }
    try {
      if (typeof this.session?.connect === "function") {
        await this.session.connect();
      }
    } catch (error) {
      this.alive = false;
      await this.closeSession();
      throw error;
    }
    this.sessionId = normalizeSessionId(this.session?.sessionId) || normalizedResumeSessionId;
    this.alive = true;
    this.turnSettled = true;
    this.emit({ type: "session.id", sessionId: this.sessionId }, null);
    return this.sessionId;
  }

  buildOptions() {
    const options = {
      cwd: this.workspaceRoot,
      permissionMode: this.permissionMode,
      canUseTool: (toolName, input, approvalOptions) => this.handleCanUseTool(toolName, input, approvalOptions),
      mcpServers: this.mcpServers,
      env: this.buildEnv(),
      settingSources: this.settingSources,
      stderr: (data) => this.handleStderr(data),
    };
    const cliPath = resolveCodeBuddyCliPath(this.command, this.env);
    if (cliPath) {
      options.pathToCodebuddyCode = cliPath;
    }
    if (this.model) {
      options.model = this.model;
    }
    return options;
  }

  buildEnv() {
    const env = { ...this.env };
    if (this.disableBackgroundTasks && env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS === undefined) {
      env.CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS = "1";
    }
    return env;
  }

  async sendUserMessage({ text, threadId } = {}) {
    if (!this.alive || !this.session) {
      throw new Error("codebuddy session not running");
    }
    if (this.pendingTurnId) {
      throw new Error("codebuddy session already has a running turn");
    }
    this.turnSequence += 1;
    this.pendingTurnId = `turn-${Date.now()}-${this.turnSequence}`;
    this.activeThreadId = normalizeSessionId(threadId) || this.sessionId;
    this.turnSettled = false;
    this.lastAssistantText = "";
    try {
      await this.session.send(text);
    } catch (error) {
      this.turnSettled = true;
      this.pendingTurnId = "";
      this.activeThreadId = "";
      this.alive = false;
      this.denyAllApprovals("The turn failed before the tool was approved.");
      await this.closeSession();
      throw error;
    }
    if (this.ipcServer) {
      this.ipcServer.broadcast({
        type: "inboundMessage",
        workspaceRoot: this.workspaceRoot,
        text,
      });
    }
    this.emit({
      type: "turn.started",
      turnId: this.pendingTurnId,
      sessionId: this.activeThreadId,
    }, null);
    void this.hydrateModelCatalog();
    this.consumeTurn();
    return { threadId: this.sessionId, turnId: this.pendingTurnId };
  }

  consumeTurn() {
    const turnId = this.pendingTurnId;
    const sessionId = this.activeThreadId || this.sessionId;
    const session = this.session;
    if (!session) {
      this.finishTurnFailed(new Error("codebuddy session not running"), null, { turnId, sessionId });
      this.flushTurnEvent();
      return;
    }
    void (async () => {
      try {
        for await (const message of session.stream()) {
          if (this.closed) {
            return;
          }
          this.handleSdkMessage(message);
          if (message?.type === "result" || message?.type === "error") {
            break;
          }
        }
      } catch (error) {
        if (this.closed || this.turnSettled) {
          return;
        }
        this.finishTurnFailed(error, null, { turnId, sessionId });
        return;
      }
      if (!this.closed && !this.turnSettled) {
        this.finishTurnFailed(
          new Error("codebuddy ended the turn without a result"),
          null,
          { turnId, sessionId },
        );
      }
      // Emit only after the SDK iterator has fully unwound. A synchronous emit
      // from handleSdkMessage() lets the bridge send the next turn before this
      // for-await loop breaks, and the SDK tears down the CLI transport on break.
    })().then(() => this.flushTurnEvent()).catch(() => {});
  }

  handleSdkMessage(message) {
    if (!message || typeof message !== "object") {
      return;
    }
    switch (message.type) {
      case "assistant":
        this.handleAssistant(message);
        break;
      case "user":
        this.handleUser(message);
        break;
      case "result":
        if (message.is_error) {
          const errorMessage = normalizeErrorMessage(message)
            || normalizeText(message.result)
            || "❌ CodeBuddy execution failed";
          this.finishTurnFailed(new Error(errorMessage), message);
          break;
        }
        this.finishTurnCompleted(message);
        break;
      case "error":
        this.finishTurnFailed(new Error(normalizeErrorMessage(message.error)), message);
        break;
      case "system":
        this.handleSystem(message);
        break;
      default:
        break;
    }
  }

  handleSystem(message) {
    const subtype = typeof message.subtype === "string" ? message.subtype : "";
    if (subtype === "init" && message.model) {
      this.emit({ type: "model.observed", model: message.model }, message);
    }
  }

  handleAssistant(message) {
    const model = normalizeText(message?.message?.model);
    if (model) {
      this.emit({ type: "model.observed", model }, message);
    }
    const usage = message?.message?.usage;
    if (usage && typeof usage === "object") {
      this.emit({
        type: "context.updated",
        usage,
        model,
        turnId: this.pendingTurnId,
        sessionId: this.activeThreadId || this.sessionId,
      }, message);
    }
    const content = message?.message?.content;
    if (!Array.isArray(content)) {
      return;
    }
    for (const item of content) {
      if (!item || typeof item !== "object") {
        continue;
      }
      if (item.type === "text" && typeof item.text === "string") {
        const trimmedText = item.text.trim();
        if (trimmedText) {
          this.lastAssistantText = trimmedText;
          this.emit({
            type: "assistant.text",
            text: trimmedText,
            turnId: this.pendingTurnId,
            sessionId: this.activeThreadId || this.sessionId,
          }, message);
        }
      } else if (item.type === "tool_use") {
        const request = normalizeToolApprovalRequest(item.name, item.input);
        if (request.toolName === "AskUserQuestion" || request.toolName === "AskUserForStructuredInput") {
          continue;
        }
        this.emit({
          type: "tool.use",
          toolName: request.toolName,
          input: request.input,
          turnId: this.pendingTurnId,
          sessionId: this.activeThreadId || this.sessionId,
        }, message);
      } else if (item.type === "thinking" && typeof item.thinking === "string") {
        const trimmedThinking = item.thinking.trim();
        if (trimmedThinking) {
          this.emit({
            type: "thinking",
            text: trimmedThinking,
            turnId: this.pendingTurnId,
            sessionId: this.activeThreadId || this.sessionId,
          }, message);
        }
      }
    }
  }

  handleUser(message) {
    const content = message?.message?.content;
    if (!Array.isArray(content)) {
      return;
    }
    for (const item of content) {
      if (!item || typeof item !== "object" || item.type !== "tool_result") {
        continue;
      }
      this.emit({
        type: "tool.result",
        toolResult: typeof item.content === "string" ? item.content : "",
        isError: Boolean(item.is_error),
        turnId: this.pendingTurnId,
        sessionId: this.activeThreadId || this.sessionId,
      }, message);
    }
  }

  finishTurnCompleted(message) {
    if (this.turnSettled) {
      return;
    }
    const turnId = this.pendingTurnId;
    const sessionId = this.activeThreadId || this.sessionId;
    const text = normalizeText(message?.result) || normalizeText(this.lastAssistantText);
    this.turnSettled = true;
    this.pendingTurnId = "";
    this.activeThreadId = "";
    this.pendingTurnEvent = {
      event: {
        type: "turn.completed",
        text,
        turnId,
        sessionId,
      },
      raw: message,
    };
  }

  finishTurnFailed(error, raw = null, context = {}) {
    if (this.turnSettled) {
      return;
    }
    const turnId = context.turnId || this.pendingTurnId;
    const sessionId = context.sessionId || this.activeThreadId || this.sessionId;
    const text = normalizeErrorMessage(error) || "❌ CodeBuddy execution failed";
    this.turnSettled = true;
    this.pendingTurnId = "";
    this.activeThreadId = "";
    this.denyAllApprovals("The turn ended before the tool was approved.");
    this.pendingTurnEvent = {
      event: {
        type: "turn.failed",
        text,
        error: text,
        turnId,
        sessionId,
      },
      raw,
    };
  }

  flushTurnEvent() {
    const pending = this.pendingTurnEvent;
    if (!pending) {
      return;
    }
    this.pendingTurnEvent = null;
    this.emit(pending.event, pending.raw);
  }

  handleCanUseTool(toolName, input, options = {}) {
    if (this.closed) {
      return Promise.resolve({
        behavior: "deny",
        message: "The CodeBuddy session is closed.",
      });
    }
    const normalizedRequest = normalizeToolApprovalRequest(toolName, input);
    if (normalizedRequest.toolName === "AskUserQuestion" || normalizedRequest.toolName === "AskUserForStructuredInput") {
      return Promise.resolve({
        behavior: "deny",
        message: ASK_USER_QUESTION_DENY_MESSAGE,
      });
    }
    const requestId = normalizeText(options.toolUseID)
      || `approval-${Date.now()}-${this.pendingApprovals.size + 1}`;
    const entry = {
      requestId,
      toolName: normalizedRequest.toolName,
      input: input && typeof input === "object" && !Array.isArray(input) ? input : {},
      effectiveInput: normalizedRequest.input,
      turnId: this.pendingTurnId,
      sessionId: this.activeThreadId || this.sessionId,
      signal: options.signal || null,
      abortHandler: null,
    };
    const approval = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    this.pendingApprovals.set(requestId, entry);

    if (options.signal) {
      if (options.signal.aborted) {
        this.settleApproval(requestId, {
          behavior: "deny",
          message: "The turn was interrupted before this tool was approved.",
        });
        return approval;
      }
      entry.abortHandler = () => {
        this.settleApproval(requestId, {
          behavior: "deny",
          message: "The turn was interrupted before this tool was approved.",
        });
      };
      options.signal.addEventListener("abort", entry.abortHandler, { once: true });
    }

    this.emit({
      type: "approval.requested",
      requestId,
      toolName: entry.toolName,
      input: entry.effectiveInput,
      sessionId: entry.sessionId,
      turnId: entry.turnId,
    }, null);
    return approval;
  }

  sendApprovalDecision(requestId, decision) {
    const entry = this.pendingApprovals.get(requestId);
    if (!entry) {
      return false;
    }
    if (decision === "accept") {
      return this.settleApproval(requestId, {
        behavior: "allow",
        updatedInput: entry.input,
      });
    }
    return this.settleApproval(requestId, {
      behavior: "deny",
      message: APPROVAL_DENY_MESSAGE,
    });
  }

  settleApproval(requestId, result) {
    const entry = this.pendingApprovals.get(requestId);
    if (!entry) {
      return false;
    }
    this.pendingApprovals.delete(requestId);
    if (entry.abortHandler && entry.signal) {
      entry.signal.removeEventListener("abort", entry.abortHandler);
    }
    entry.resolve(result);
    return true;
  }

  denyAllApprovals(message) {
    if (!this.pendingApprovals.size) {
      return;
    }
    for (const requestId of [...this.pendingApprovals.keys()]) {
      this.settleApproval(requestId, {
        behavior: "deny",
        message,
      });
    }
  }

  async hydrateModelCatalog() {
    if (!this.session || this.hydratingModels || this.catalogHydrated) {
      return [];
    }
    this.hydratingModels = true;
    try {
      const rawModels = await this.session.getAvailableModelsRaw();
      const models = normalizeCodeBuddyModels(rawModels);
      if (models.length) {
        this.catalogHydrated = true;
        this.emit({ type: "models.updated", models }, null);
      }
      return models;
    } catch {
      return [];
    } finally {
      this.hydratingModels = false;
    }
  }

  async cancel(reason = "⏹️ Stopped.") {
    if (this.pendingTurnId && !this.turnSettled) {
      this.finishTurnFailed(new Error(reason));
      this.flushTurnEvent();
    }
    await this.close();
  }

  async close() {
    this.closed = true;
    this.alive = false;
    this.turnSettled = true;
    this.denyAllApprovals("The CodeBuddy session was closed.");
    await this.closeSession();
  }

  async closeSession() {
    const session = this.session;
    this.session = null;
    this.sessionId = "";
    this.resumeSessionId = "";
    this.pendingTurnId = "";
    this.activeThreadId = "";
    this.catalogHydrated = false;
    if (!session) {
      return;
    }
    try {
      session.close();
    } catch {
      // ignore
    }
  }

  resolveSdk() {
    if (!this.sdk) {
      this.sdk = require("@tencent-ai/agent-sdk");
    }
    return this.sdk;
  }

  handleStderr(data) {
    const text = String(data || "").trim();
    if (!text) {
      return;
    }
    console.error(`[codebuddy-runtime] stderr: ${text}`);
    if (this.ipcServer && !isPotentiallySensitive(text)) {
      this.ipcServer.broadcast({ type: "stderr", text });
    }
  }
}

function normalizeToolApprovalRequest(toolName, input) {
  const normalizedToolName = normalizeText(toolName);
  const normalizedInput = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (normalizedToolName !== "DeferExecuteTool") {
    return { toolName: normalizedToolName, input: normalizedInput };
  }
  const nestedToolName = normalizeText(normalizedInput.toolName || normalizedInput.tool_name);
  if (!nestedToolName) {
    return { toolName: normalizedToolName, input: normalizedInput };
  }
  const nestedInput = normalizedInput.params
    ?? normalizedInput.arguments
    ?? normalizedInput.input
    ?? {};
  return {
    toolName: nestedToolName,
    input: nestedInput && typeof nestedInput === "object" && !Array.isArray(nestedInput)
      ? nestedInput
      : {},
  };
}

function isValidSessionId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function resolveCodeBuddyCliPath(command, env = process.env) {
  const normalizedCommand = normalizeText(command);
  if (!normalizedCommand) {
    return "";
  }
  const resolved = resolveExecutablePath(normalizedCommand, env);
  if (!resolved) {
    return "";
  }
  const normalizedPath = resolved.replace(/\\/g, "/");
  if (normalizedPath.endsWith("/bin/codebuddy") || normalizedPath.endsWith(".js")) {
    return resolved;
  }
  return "";
}

function resolveExecutablePath(command, env = process.env) {
  const normalizedCommand = normalizeText(command);
  if (!normalizedCommand) {
    return "";
  }
  const hasPathSeparator = normalizedCommand.includes("/") || normalizedCommand.includes("\\");
  if (path.isAbsolute(normalizedCommand) || hasPathSeparator) {
    try {
      const stat = fs.statSync(normalizedCommand);
      if (stat.isFile()) {
        return fs.realpathSync(normalizedCommand);
      }
    } catch {
      return "";
    }
    return "";
  }
  const pathValue = normalizeText(env?.PATH || process.env.PATH || "");
  if (!pathValue) {
    return "";
  }
  const extensions = process.platform === "win32"
    ? normalizeText(env?.PATHEXT || process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .map((extension) => extension.trim())
      .filter(Boolean)
    : [""];
  for (const directory of pathValue.split(path.delimiter)) {
    const normalizedDirectory = normalizeText(directory);
    if (!normalizedDirectory) {
      continue;
    }
    for (const extension of extensions) {
      const candidate = path.join(normalizedDirectory, `${normalizedCommand}${extension}`);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return fs.realpathSync(candidate);
        }
      } catch {
        // keep searching
      }
    }
  }
  return "";
}

function normalizeSessionId(value) {
  return typeof value === "string" ? value.replace(/\s+/g, "").trim() : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeErrorMessage(error) {
  if (!error) {
    return "";
  }
  if (Array.isArray(error?.errors) && error.errors.length) {
    return error.errors.map((item) => String(item || "").trim()).filter(Boolean).join("\n");
  }
  if (typeof error === "string") {
    return error.trim();
  }
  if (typeof error?.message === "string" && error.message.trim()) {
    return error.message.trim();
  }
  if (error instanceof Error) {
    return String(error).trim();
  }
  return "";
}

function isPotentiallySensitive(text) {
  return SENSITIVE_KEYWORDS.test(text) || SENSITIVE_PATTERNS.test(text);
}

module.exports = {
  CodeBuddySessionClient,
  APPROVAL_DENY_MESSAGE,
  ASK_USER_QUESTION_DENY_MESSAGE,
  resolveCodeBuddyCliPath,
};
