const fs = require("fs");
const path = require("path");
const os = require("os");
const { CodeBuddySessionClient } = require("./session-client");
const { mapCodeBuddyMessageToRuntimeEvent } = require("./events");
const { resolveCodeBuddyCatalogModel } = require("./model-catalog");
const { SessionStore } = require("../codex/session-store");
const { findModelByQuery } = require("../codex/model-catalog");
const { buildOpeningTurnText, buildInstructionRefreshText } = require("../shared-instructions");
const { ClaudeCodeIpcServer } = require("../claudecode/ipc-server");

function createCodeBuddyRuntimeAdapter(config, options = {}) {
  const sessionStore = new SessionStore({ filePath: config.sessionsFile, runtimeId: "codebuddy" });
  const clientsByWorkspace = new Map();
  const pendingApprovals = new Map();
  const pendingObservedModelByWorkspaceRoot = new Map();
  const configuredModel = normalizeText(config.codebuddyModel);
  const createClient = typeof options.createClient === "function"
    ? options.createClient
    : (clientOptions) => new CodeBuddySessionClient(clientOptions);
  let globalListener = null;
  const ipcSocketPath = path.join(
    config.stateDir || path.join(os.homedir(), ".cyberboss"),
    "codebuddy-runtime.sock",
  );
  const ipcServer = new ClaudeCodeIpcServer({ socketPath: ipcSocketPath });

  hydrateRuntimeModelsFromCodeBuddyProjects();

  ipcServer.on("clientMessage", (msg) => {
    if (msg?.type === "sendUserMessage" && msg?.workspaceRoot) {
      const client = clientsByWorkspace.get(msg.workspaceRoot);
      if (client?.alive) {
        client.sendUserMessage({ text: msg.text || "", threadId: client.sessionId }).catch((error) => {
          ipcServer.broadcast({
            type: "stderr",
            text: error instanceof Error ? error.message : String(error || "Failed to send message"),
          });
        });
      }
    }
    if (msg?.type === "respondApproval" && msg?.workspaceRoot) {
      const client = clientsByWorkspace.get(msg.workspaceRoot);
      if (client?.alive) {
        client.sendApprovalDecision(msg.requestId, msg.decision).catch((error) => {
          ipcServer.broadcast({
            type: "stderr",
            text: error instanceof Error ? error.message : String(error || "Failed to respond to approval"),
          });
        });
      }
    }
  });

  function resolveModel(model = "") {
    const normalized = resolveCatalogModel(model);
    return configuredModel || normalized;
  }

  function resolveCatalogModel(model) {
    const normalized = normalizeText(model);
    if (!normalized) {
      return "";
    }
    const catalog = sessionStore.getAvailableModelCatalog();
    const matched = findModelByQuery(catalog?.models || [], normalized)
      || resolveCodeBuddyCatalogModel(catalog?.models || [], normalized);
    return matched?.model || normalized;
  }

  function resolveContextWindow(model) {
    const configured = Number(config.codebuddyContextWindow);
    if (Number.isFinite(configured) && configured > 0) {
      return configured;
    }
    const catalog = sessionStore.getAvailableModelCatalog();
    const matched = findModelByQuery(catalog?.models || [], normalizeText(model))
      || resolveCodeBuddyCatalogModel(catalog?.models || [], model);
    return matched?.contextWindow || 0;
  }

  async function ensureClient(workspaceRoot, model = "") {
    const desiredModel = resolveModel(model);
    const existing = clientsByWorkspace.get(workspaceRoot);
    if (existing?.alive && normalizeText(existing.model) === desiredModel) {
      return existing;
    }
    if (existing) {
      await closeWorkspaceClient(workspaceRoot);
    }
    const client = createClient({
      workspaceRoot,
      command: config.codebuddyCommand || "codebuddy",
      env: buildCodeBuddyRuntimeEnv(config),
      model: desiredModel,
      permissionMode: config.codebuddyPermissionMode || "default",
      settingSources: config.codebuddySettingSources,
      disableBackgroundTasks: !config.codebuddyEnableBackgroundTasks,
      ipcServer,
      cyberbossHome: process.env.CYBERBOSS_HOME || path.resolve(__dirname, "..", "..", "..", ".."),
    });
    client.onMessage((event, raw) => {
      if (event.type === "session.id") {
        rememberThreadForWorkspace(workspaceRoot, event.sessionId);
        return;
      }
      if (event.type === "model.observed") {
        rememberObservedModelForWorkspace(workspaceRoot, event.model);
        return;
      }
      if (event.type === "models.updated") {
        applyModelCatalog(event.models);
        return;
      }
      const mapped = mapCodeBuddyMessageToRuntimeEvent(event, raw);
      if (mapped?.payload && !mapped.payload.workspaceRoot) {
        mapped.payload.workspaceRoot = workspaceRoot;
      }
      if (mapped?.type === "runtime.context.updated") {
        const contextWindow = resolveContextWindow(mapped.payload.model || event.model);
        if (contextWindow > 0) {
          mapped.payload.contextWindow = contextWindow;
        }
      }
      if (mapped?.type === "runtime.approval.requested") {
        if (pendingApprovals.size >= 100) {
          const firstKey = pendingApprovals.keys().next().value;
          pendingApprovals.delete(firstKey);
        }
        pendingApprovals.set(mapped.payload.requestId, workspaceRoot);
      }
      if (mapped?.type === "runtime.turn.failed") {
        if (isMissingSessionFailure(mapped.payload.text)) {
          clearThreadForWorkspace(workspaceRoot);
        }
        void closeWorkspaceClient(workspaceRoot).catch(() => {});
      }
      if (mapped && globalListener) {
        globalListener(mapped, raw);
      }
    });
    clientsByWorkspace.set(workspaceRoot, client);
    return client;
  }

  async function attachClientToThread(workspaceRoot, threadId = "", model = "") {
    const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
    const normalizedThreadId = normalizeThreadId(threadId);
    const desiredModel = resolveModel(model);
    if (!normalizedWorkspaceRoot) {
      throw new Error("workspaceRoot is required");
    }

    const existingClient = clientsByWorkspace.get(normalizedWorkspaceRoot);
    if (existingClient?.alive && normalizeText(existingClient.model) !== desiredModel) {
      await closeWorkspaceClient(normalizedWorkspaceRoot);
    }

    if (normalizedThreadId && clientMatchesThread(existingClient, normalizedThreadId)) {
      return { client: existingClient, threadId: normalizedThreadId };
    }

    if (!normalizedThreadId && existingClient?.alive) {
      await closeWorkspaceClient(normalizedWorkspaceRoot);
    }

    let client = await ensureClient(normalizedWorkspaceRoot, desiredModel);
    if (!client.alive || (normalizedThreadId && !clientMatchesThread(client, normalizedThreadId))) {
      if (client.alive && normalizedThreadId && !clientMatchesThread(client, normalizedThreadId)) {
        await closeWorkspaceClient(normalizedWorkspaceRoot);
        client = await ensureClient(normalizedWorkspaceRoot, desiredModel);
      }
      await client.connect(normalizedThreadId);
    }

    return { client, threadId: normalizeThreadId(client.sessionId) || normalizedThreadId };
  }

  async function closeWorkspaceClient(workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return;
    }
    const client = clientsByWorkspace.get(normalizedWorkspaceRoot);
    if (!client) {
      return;
    }
    clientsByWorkspace.delete(normalizedWorkspaceRoot);
    await client.close().catch(() => {});
    for (const [requestId, candidateWorkspaceRoot] of pendingApprovals.entries()) {
      if (candidateWorkspaceRoot === normalizedWorkspaceRoot) {
        pendingApprovals.delete(requestId);
      }
    }
  }

  function rememberThreadForWorkspace(workspaceRoot, threadId) {
    const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
    const normalizedThreadId = normalizeThreadId(threadId);
    if (!normalizedWorkspaceRoot || !normalizedThreadId) {
      return;
    }
    for (const binding of sessionStore.listBindings()) {
      if (normalizeText(binding.activeWorkspaceRoot) === normalizedWorkspaceRoot) {
        sessionStore.setThreadIdForWorkspace(binding.bindingKey, normalizedWorkspaceRoot, normalizedThreadId);
      }
    }
  }

  function clearThreadForWorkspace(workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return;
    }
    for (const binding of sessionStore.listBindings()) {
      if (normalizeText(binding.activeWorkspaceRoot) === normalizedWorkspaceRoot) {
        sessionStore.clearThreadIdForWorkspace(binding.bindingKey, normalizedWorkspaceRoot);
      }
    }
  }

  function rememberObservedModelForWorkspace(workspaceRoot, model) {
    const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
    const observedModel = normalizeText(model);
    if (!normalizedWorkspaceRoot || !observedModel) {
      return;
    }
    const matched = resolveMatchedCatalogModel(observedModel);
    if (!matched) {
      pendingObservedModelByWorkspaceRoot.set(normalizedWorkspaceRoot, observedModel);
      return;
    }
    pendingObservedModelByWorkspaceRoot.delete(normalizedWorkspaceRoot);
    rememberModelForWorkspace(normalizedWorkspaceRoot, matched);
  }

  function resolveMatchedCatalogModel(model) {
    const catalog = sessionStore.getAvailableModelCatalog();
    if (!catalog?.models?.length) {
      return "";
    }
    const matched = findModelByQuery(catalog.models, model)
      || resolveCodeBuddyCatalogModel(catalog.models, model);
    return matched?.model || "";
  }

  function rememberModelForWorkspace(workspaceRoot, model) {
    const normalizedModel = normalizeText(model);
    if (!normalizedModel) {
      return;
    }
    let remembered = false;
    for (const binding of sessionStore.listBindings()) {
      if (normalizeText(binding.activeWorkspaceRoot) === workspaceRoot) {
        rememberModelForBinding(binding.bindingKey, workspaceRoot, normalizedModel);
        remembered = true;
      }
    }
    if (!remembered) {
      for (const binding of sessionStore.listBindings()) {
        if (sessionStore.listWorkspaceRoots(binding.bindingKey).includes(workspaceRoot)) {
          rememberModelForBinding(binding.bindingKey, workspaceRoot, normalizedModel);
          remembered = true;
        }
      }
    }
    if (!remembered) {
      pendingObservedModelByWorkspaceRoot.set(workspaceRoot, normalizedModel);
    }
  }

  function rememberModelForBinding(bindingKey, workspaceRoot, model) {
    const normalizedModel = normalizeText(model);
    if (!bindingKey || !normalizeText(workspaceRoot) || !normalizedModel) {
      return;
    }
    const current = sessionStore.getRuntimeParamsForWorkspace(bindingKey, workspaceRoot);
    if (normalizeText(current.model) === normalizedModel) {
      return;
    }
    sessionStore.setRuntimeParamsForWorkspace(bindingKey, workspaceRoot, {
      model: normalizedModel,
      modelProvider: "",
    });
  }

  function applyModelCatalog(models) {
    const saved = sessionStore.setAvailableModelCatalog(models);
    if (!saved) {
      return;
    }
    for (const [workspaceRoot, observedModel] of [...pendingObservedModelByWorkspaceRoot.entries()]) {
      const matched = resolveMatchedCatalogModel(observedModel);
      if (matched) {
        pendingObservedModelByWorkspaceRoot.delete(workspaceRoot);
        rememberModelForWorkspace(workspaceRoot, matched);
      }
    }
  }

  function hydrateRuntimeModelsFromCodeBuddyProjects() {
    for (const binding of sessionStore.listBindings()) {
      const workspaceRoots = new Set([
        normalizeText(binding.activeWorkspaceRoot),
        ...sessionStore.listWorkspaceRoots(binding.bindingKey),
      ].filter(Boolean));
      for (const workspaceRoot of workspaceRoots) {
        const threadId = sessionStore.getThreadIdForWorkspace(binding.bindingKey, workspaceRoot);
        const model = readLatestCodeBuddyProjectModel({
          configDir: resolveCodeBuddyConfigDir(config),
          workspaceRoot,
          threadId,
        });
        const matched = resolveMatchedCatalogModel(model);
        if (matched) {
          rememberModelForBinding(binding.bindingKey, workspaceRoot, matched);
        }
      }
    }
  }

  return {
    describe() {
      return {
        id: "codebuddy",
        kind: "runtime",
        command: config.codebuddyCommand || "codebuddy",
        sessionsFile: config.sessionsFile,
        ipcSocketPath,
        model: configuredModel,
      };
    },
    onEvent(listener) {
      if (typeof listener !== "function") {
        return () => {};
      }
      globalListener = listener;
      return () => {
        if (globalListener === listener) {
          globalListener = null;
        }
      };
    },
    getSessionStore() {
      return sessionStore;
    },
    resolveModelQuery(query) {
      const normalized = normalizeText(query);
      if (!normalized) {
        return null;
      }
      const catalog = sessionStore.getAvailableModelCatalog();
      return findModelByQuery(catalog?.models || [], normalized)
        || resolveCodeBuddyCatalogModel(catalog?.models || [], normalized);
    },
    resolveContextWindow(model) {
      return resolveContextWindow(model);
    },
    getTurnCapabilities({ model = "" } = {}) {
      const effectiveModel = resolveModel(model);
      const catalog = sessionStore.getAvailableModelCatalog();
      const matched = findModelByQuery(catalog?.models || [], effectiveModel)
        || resolveCodeBuddyCatalogModel(catalog?.models || [], effectiveModel);
      const supportsImages = Array.isArray(matched?.inputModalities)
        && matched.inputModalities.some((modality) => normalizeText(modality).toLowerCase() === "image");
      return {
        nativeImageInput: false,
        toolImageRead: Boolean(supportsImages),
      };
    },
    async initialize() {
      hydrateRuntimeModelsFromCodeBuddyProjects();
      ipcServer.start();
      return {
        command: config.codebuddyCommand || "codebuddy",
        models: sessionStore.getAvailableModelCatalog()?.models || [],
      };
    },
    async close() {
      for (const client of clientsByWorkspace.values()) {
        await client.close().catch(() => {});
      }
      clientsByWorkspace.clear();
      await ipcServer.close();
    },
    async startFreshThreadDraft({ workspaceRoot }) {
      await closeWorkspaceClient(workspaceRoot);
      return { workspaceRoot };
    },
    async respondApproval({ requestId, decision, result = null }) {
      const workspaceRoot = pendingApprovals.get(requestId);
      const candidates = workspaceRoot
        ? [clientsByWorkspace.get(workspaceRoot)]
        : [...clientsByWorkspace.values()];
      for (const client of candidates) {
        if (client?.alive) {
          const settled = await client.sendApprovalDecision(requestId, decision);
          if (settled) {
            pendingApprovals.delete(requestId);
            return {
              requestId,
              ...(result && typeof result === "object"
                ? { result }
                : { decision: decision === "accept" ? "accept" : "decline" }),
            };
          }
        }
      }
      throw new Error("no active codebuddy session to respond to approval");
    },
    async cancelTurn({ threadId, turnId, workspaceRoot }) {
      if (workspaceRoot) {
        const client = clientsByWorkspace.get(workspaceRoot);
        if (client?.alive) {
          await client.cancel();
        }
        await closeWorkspaceClient(workspaceRoot);
        return { threadId, turnId };
      }
      for (const [candidateWorkspaceRoot, client] of clientsByWorkspace.entries()) {
        if (client.sessionId === threadId) {
          await client.cancel();
          await closeWorkspaceClient(candidateWorkspaceRoot);
          return { threadId, turnId };
        }
      }
      return { threadId, turnId };
    },
    async resumeThread({ threadId, workspaceRoot, model = "" }) {
      if (!workspaceRoot) {
        return { threadId };
      }
      const attached = await attachClientToThread(workspaceRoot, threadId, model);
      return { threadId: attached.threadId };
    },
    async compactThread({ threadId, workspaceRoot, model = "" }) {
      const { client, threadId: activeThreadId } = await attachClientToThread(workspaceRoot, threadId, model);
      const sent = await client.sendUserMessage({ text: "/compact", threadId: activeThreadId });
      return { threadId: activeThreadId, turnId: sent.turnId };
    },
    async refreshThreadInstructions({ threadId, workspaceRoot, model = "" }) {
      const { client, threadId: activeThreadId } = await attachClientToThread(workspaceRoot, threadId, model);
      const refreshText = buildInstructionRefreshText(config);
      const sent = await client.sendUserMessage({ text: refreshText, threadId: activeThreadId });
      return { threadId: activeThreadId, turnId: sent.turnId };
    },
    async sendTextTurn(args) {
      return this.sendTurn(args);
    },
    async sendTurn({ bindingKey, workspaceRoot, text, metadata = {}, model = "" }) {
      const desiredModel = resolveModel(model);
      let threadId = sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
      if (desiredModel) {
        sessionStore.setRuntimeParamsForWorkspace(bindingKey, workspaceRoot, {
          model: desiredModel,
          modelProvider: "",
        });
      }
      let openingTurn = !threadId;
      let attached;
      let sent;
      try {
        attached = await attachClientToThread(workspaceRoot, threadId, desiredModel);
        const outboundThreadId = attached.threadId || attached.client.sessionId;
        if (outboundThreadId) {
          sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, outboundThreadId, metadata);
        }
        sent = await attached.client.sendUserMessage({
          text: openingTurn ? buildOpeningTurnText(config, text) : text,
          threadId: outboundThreadId,
        });
      } catch (error) {
        if (!threadId) {
          sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
          await closeWorkspaceClient(workspaceRoot);
          throw error;
        }
        sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
        await closeWorkspaceClient(workspaceRoot);
        threadId = "";
        openingTurn = true;
        try {
          attached = await attachClientToThread(workspaceRoot, "", desiredModel);
          const outboundThreadId = attached.threadId || attached.client.sessionId;
          if (outboundThreadId) {
            sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, outboundThreadId, metadata);
          }
          sent = await attached.client.sendUserMessage({
            text: buildOpeningTurnText(config, text),
            threadId: outboundThreadId,
          });
        } catch (retryError) {
          sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
          await closeWorkspaceClient(workspaceRoot);
          throw retryError;
        }
      }
      const returnedThreadId = normalizeThreadId(attached.client.sessionId || sent.threadId);
      if (!returnedThreadId) {
        throw new Error("codebuddy did not report a session id");
      }
      sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, returnedThreadId, metadata);
      const normalizedRoot = normalizeText(workspaceRoot);
      const pendingModel = pendingObservedModelByWorkspaceRoot.get(normalizedRoot);
      if (pendingModel) {
        const matchedPending = resolveMatchedCatalogModel(pendingModel);
        if (matchedPending) {
          pendingObservedModelByWorkspaceRoot.delete(normalizedRoot);
          rememberModelForBinding(bindingKey, workspaceRoot, matchedPending);
        } else if (!desiredModel) {
          rememberModelForBinding(bindingKey, workspaceRoot, pendingModel);
        }
      }
      return {
        threadId: returnedThreadId,
        turnId: sent.turnId || attached.client.pendingTurnId,
      };
    },
  };
}

function resolveCodeBuddyConfigDir(config = {}) {
  return normalizeText(config.codebuddyConfigDir)
    || normalizeText(process.env.CODEBUDDY_CONFIG_DIR)
    || path.join(os.homedir(), ".codebuddy");
}

function buildCodeBuddyRuntimeEnv(config = {}) {
  const env = { ...process.env };
  const configDir = normalizeText(config.codebuddyConfigDir);
  if (configDir) {
    env.CODEBUDDY_CONFIG_DIR = configDir;
  }
  return env;
}

function resolveCodeBuddyProjectTranscriptPath({ configDir = "", workspaceRoot = "", threadId = "" } = {}) {
  const normalizedWorkspaceRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  const normalizedThreadId = normalizeThreadId(threadId);
  if (!normalizedWorkspaceRoot || !normalizedThreadId) {
    return "";
  }
  const baseDir = normalizeText(configDir) || path.join(os.homedir(), ".codebuddy");
  return path.join(
    baseDir,
    "projects",
    encodeCodeBuddyProjectPath(normalizedWorkspaceRoot),
    `${normalizedThreadId}.jsonl`,
  );
}

function canonicalizeWorkspaceRoot(workspaceRoot) {
  const normalized = normalizeText(workspaceRoot);
  if (!normalized) {
    return "";
  }
  try {
    return fs.realpathSync(normalized);
  } catch {
    return normalized;
  }
}

function hasCodeBuddySession({ configDir = "", workspaceRoot = "", threadId = "" } = {}) {
  const transcriptPath = resolveCodeBuddyProjectTranscriptPath({ configDir, workspaceRoot, threadId });
  return Boolean(transcriptPath) && fs.existsSync(transcriptPath);
}

function readLatestCodeBuddyProjectModel({ configDir = "", workspaceRoot = "", threadId = "" } = {}) {
  const transcriptPath = resolveCodeBuddyProjectTranscriptPath({ configDir, workspaceRoot, threadId });
  if (!transcriptPath) {
    return "";
  }
  let raw = "";
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return "";
  }
  const lines = raw.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      const model = normalizeText(parsed?.providerData?.model || parsed?.message?.model);
      if (model) {
        return model;
      }
    } catch {
      // ignore malformed transcript lines
    }
  }
  return "";
}

const MAX_PROJECT_PATH_BYTES = 255;
const TRUNCATED_PROJECT_PATH_BYTES = 180;

function djb2Base36(text) {
  const bytes = Buffer.from(text, "utf8");
  let hash = 5381;
  for (let index = 0; index < bytes.length; index += 1) {
    hash = 33 * hash ^ bytes[index];
  }
  return (hash >>> 0).toString(36);
}

function truncateToUtf8ByteLimit(text, byteLimit) {
  let totalBytes = 0;
  let result = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (totalBytes + chBytes > byteLimit) {
      break;
    }
    totalBytes += chBytes;
    result += ch;
  }
  return result;
}

function encodeCodeBuddyProjectPath(workspaceRoot) {
  const base = normalizeText(workspaceRoot)
    .replace(/[/\\:]/gu, "-")
    .replace(/^-+/u, "")
    .replace(/-+$/u, "")
    .replace(/-+/gu, "-");
  if (Buffer.byteLength(base, "utf8") <= MAX_PROJECT_PATH_BYTES) {
    return base;
  }
  return `${truncateToUtf8ByteLimit(base, TRUNCATED_PROJECT_PATH_BYTES)}-${djb2Base36(base)}`;
}

function isMissingSessionFailure(text) {
  return /no conversation found/i.test(String(text || ""));
}

function clientMatchesThread(client, threadId) {
  const normalizedThreadId = normalizeThreadId(threadId);
  if (!normalizedThreadId || !client?.alive) {
    return false;
  }
  return normalizeThreadId(client.sessionId) === normalizedThreadId
    || normalizeThreadId(client.resumeSessionId) === normalizedThreadId;
}

function normalizeThreadId(value) {
  return typeof value === "string" ? value.replace(/\s+/g, "").trim() : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  createCodeBuddyRuntimeAdapter,
  hasCodeBuddySession,
  readLatestCodeBuddyProjectModel,
  resolveCodeBuddyProjectTranscriptPath,
  encodeCodeBuddyProjectPath,
};
