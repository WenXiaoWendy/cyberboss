const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CyberbossApp } = require("../src/core/app");
const { StreamDelivery } = require("../src/core/stream-delivery");
const { ThreadStateStore } = require("../src/core/thread-state-store");
const { SessionStore } = require("../src/adapters/runtime/codex/session-store");
const { mapCodeBuddyMessageToRuntimeEvent } = require("../src/adapters/runtime/codebuddy/events");
const {
  normalizeCodeBuddyModels,
  resolveCodeBuddyCatalogModel,
} = require("../src/adapters/runtime/codebuddy/model-catalog");
const {
  buildCodeBuddyMcpServers,
  buildCodeBuddyMcpServerConfig,
} = require("../src/adapters/runtime/codebuddy/mcp-config");
const { CodeBuddySessionClient } = require("../src/adapters/runtime/codebuddy/session-client");
const {
  createCodeBuddyRuntimeAdapter,
  encodeCodeBuddyProjectPath,
  hasCodeBuddySession,
  readLatestCodeBuddyProjectModel,
  resolveCodeBuddyProjectTranscriptPath,
} = require("../src/adapters/runtime/codebuddy");

const RAW_MODELS = [
  {
    id: "hy4flash-free",
    name: "Hy4 flash",
    maxInputTokens: 960000,
    supportsImages: true,
    isDefault: true,
  },
  {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek-V4.1-Flash",
    maxInputTokens: 1000000,
    supportsImages: false,
  },
];

test("codebuddy approval events extract command tokens from Bash input", () => {
  const event = mapCodeBuddyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "thread-1",
    requestId: "req-1",
    toolName: "Bash",
    input: {
      command: "cyberboss reminder write --delay 30m --text 'Reminder text'",
    },
  });

  assert.deepEqual(event.payload.commandTokens, ["cyberboss", "reminder", "write"]);
});

test("codebuddy approval events capture Write file paths", () => {
  const event = mapCodeBuddyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "thread-1",
    requestId: "req-2",
    toolName: "Write",
    input: {
      file_path: "/Users/example/.cyberboss/notes/today.md",
      content: "hello",
    },
  });

  assert.equal(event.payload.filePath, "/Users/example/.cyberboss/notes/today.md");
  assert.deepEqual(event.payload.filePaths, ["/Users/example/.cyberboss/notes/today.md"]);
  assert.deepEqual(event.payload.commandTokens, []);
});

test("codebuddy approval events canonicalize MCP tool names", () => {
  const event = mapCodeBuddyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "thread-1",
    requestId: "req-3",
    toolName: "mcp__cyberboss_tools__cyberboss_timeline_write",
    input: {
      date: "2026-04-21",
      events: [],
    },
  });

  assert.deepEqual(event.payload.commandTokens, ["mcp_tool", "cyberboss_tools", "cyberboss_timeline_write"]);
  assert.match(event.payload.command, /^cyberboss_timeline_write\b/);
});

test("codebuddy context events use the codebuddy runtime id", () => {
  const event = mapCodeBuddyMessageToRuntimeEvent({
    type: "context.updated",
    sessionId: "thread-1",
    model: "hy4-flash-free",
    usage: {
      input_tokens: 100,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
      output_tokens: 7,
    },
  });

  assert.equal(event.payload.runtimeId, "codebuddy");
  assert.equal(event.payload.threadId, "thread-1");
  assert.equal(event.payload.currentTokens, 157);
  assert.equal(event.payload.model, "hy4-flash-free");
});

test("codebuddy turn failure events keep the error text", () => {
  const event = mapCodeBuddyMessageToRuntimeEvent({
    type: "turn.failed",
    sessionId: "thread-1",
    turnId: "turn-1",
    text: "boom",
  });

  assert.equal(event.type, "runtime.turn.failed");
  assert.equal(event.payload.text, "boom");
});

test("codebuddy model catalog maps the SDK raw model shape", () => {
  const models = normalizeCodeBuddyModels(RAW_MODELS);

  assert.deepEqual(models, [
    {
      id: "hy4flash-free",
      model: "hy4flash-free",
      displayName: "Hy4 flash",
      contextWindow: 960000,
      inputModalities: ["text", "image"],
      isDefault: true,
    },
    {
      id: "deepseek-v4.1-flash",
      model: "deepseek-v4.1-flash",
      displayName: "DeepSeek-V4.1-Flash",
      contextWindow: 1000000,
      inputModalities: ["text"],
      isDefault: false,
    },
  ]);
});

test("codebuddy model catalog resolves observed hyphenated model names", () => {
  const models = normalizeCodeBuddyModels(RAW_MODELS);
  const matched = resolveCodeBuddyCatalogModel(models, "hy4-flash-free");

  assert.equal(matched?.model, "hy4flash-free");
});

test("codebuddy MCP server config points at the Cyberboss tool server", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-codebuddy-mcp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, "workspace");
  const cyberbossHome = path.join(root, "cyberboss-home");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(path.join(cyberbossHome, "bin"), { recursive: true });
  fs.writeFileSync(path.join(cyberbossHome, "bin", "cyberboss.js"), "#!/usr/bin/env node\n", "utf8");

  const servers = buildCodeBuddyMcpServers({ workspaceRoot, cyberbossHome });

  assert.deepEqual(servers, {
    cyberboss_tools: {
      type: "stdio",
      command: process.execPath,
      args: [
        path.join(cyberbossHome, "bin", "cyberboss.js"),
        "tool-mcp-server",
        "--runtime-id",
        "codebuddy",
        "--workspace-root",
        workspaceRoot,
      ],
    },
  });
  assert.deepEqual(
    buildCodeBuddyMcpServerConfig({ workspaceRoot, cyberbossHome }),
    servers.cyberboss_tools,
  );
});

test("codebuddy session client uses a fresh session id and maps stream messages", async () => {
  const fake = createFakeSdk({
    messages: () => [
      {
        type: "assistant",
        session_id: "session-1",
        message: {
          model: "hy4-flash-free",
          usage: { input_tokens: 10, output_tokens: 2 },
          content: [{ type: "text", text: "hello" }],
        },
      },
      {
        type: "result",
        subtype: "success",
        session_id: "session-1",
        is_error: false,
        result: "hello",
      },
    ],
  });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const events = [];
  const completed = new Promise((resolve) => {
    client.onMessage((event) => {
      events.push(event);
      if (event.type === "turn.completed") {
        resolve();
      }
    });
  });

  await client.connect("");
  await client.sendUserMessage({ text: "hi" });
  await completed;

  assert.match(client.sessionId, /^[0-9a-f-]{36}$/i);
  assert.equal(fake.created[0].options.sessionId, client.sessionId);
  assert.deepEqual(fake.created[0].options.mcpServers.cyberboss_tools.args.slice(1, 4), [
    "tool-mcp-server",
    "--runtime-id",
    "codebuddy",
  ]);
  assert.deepEqual(events.map((event) => event.type), [
    "session.id",
    "turn.started",
    "model.observed",
    "context.updated",
    "assistant.text",
    "turn.completed",
  ]);
  assert.equal(events.at(-1).text, "hello");
});

test("codebuddy session client resumes an existing session", async () => {
  const fake = createFakeSdk({ messages: () => [] });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const sessionId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

  await client.connect(sessionId);

  assert.equal(fake.resumed[0].sessionId, sessionId);
  assert.equal(client.sessionId, sessionId);
});

test("codebuddy session client resolves approvals through WeChat decisions", async () => {
  const fake = createFakeSdk({ messages: () => [] });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const approvals = [];
  client.onMessage((event) => {
    if (event.type === "approval.requested") {
      approvals.push(event);
    }
  });
  await client.connect("");

  const input = { command: "ls -la" };
  const pending = client.handleCanUseTool("Bash", input, { toolUseID: "tool-1" });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].requestId, "tool-1");

  assert.equal(client.sendApprovalDecision("tool-1", "accept"), true);
  assert.deepEqual(await pending, {
    behavior: "allow",
    updatedInput: input,
  });

  const denied = client.handleCanUseTool("Bash", input, { toolUseID: "tool-2" });
  assert.equal(client.sendApprovalDecision("tool-2", "decline"), true);
  assert.deepEqual(await denied, {
    behavior: "deny",
    message: "The user denied this tool use. Stop and wait for the user's instructions.",
  });
});

test("codebuddy session client turns stream errors into failed turns", async () => {
  const fake = createFakeSdk({
    messages: () => [{ type: "error", error: "No conversation found with session ID: x" }],
  });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const failed = new Promise((resolve) => {
    client.onMessage((event) => {
      if (event.type === "turn.failed") {
        resolve(event);
      }
    });
  });

  await client.connect("");
  await client.sendUserMessage({ text: "hi" });

  const event = await failed;
  assert.match(event.text, /No conversation found/);
});

test("codebuddy session client hydrates the model catalog", async () => {
  const fake = createFakeSdk({
    messages: () => [{ type: "result", subtype: "success", is_error: false, result: "ok" }],
    models: RAW_MODELS,
  });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const updated = new Promise((resolve) => {
    client.onMessage((event) => {
      if (event.type === "models.updated") {
        resolve(event.models);
      }
    });
  });

  await client.connect("");
  await client.sendUserMessage({ text: "hi" });

  assert.deepEqual((await updated).map((model) => model.model), [
    "hy4flash-free",
    "deepseek-v4.1-flash",
  ]);
});

test("codebuddy transcript helpers locate sessions and read the observed model", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-codebuddy-transcript-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, "workspace");
  const threadId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  const transcriptPath = resolveCodeBuddyProjectTranscriptPath({
    configDir: root,
    workspaceRoot,
    threadId,
  });
  assert.ok(transcriptPath);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ type: "message", role: "user", content: [] }),
    JSON.stringify({
      type: "message",
      role: "assistant",
      providerData: { model: "hy4-flash-free" },
      message: { usage: { input_tokens: 10 } },
    }),
  ].join("\n"), "utf8");

  assert.equal(hasCodeBuddySession({ configDir: root, workspaceRoot, threadId }), true);
  assert.equal(readLatestCodeBuddyProjectModel({ configDir: root, workspaceRoot, threadId }), "hy4-flash-free");
});

test("codebuddy adapter stores the returned thread and routes approvals", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-codebuddy-adapter-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const fakeClient = createFakeClient();
  const adapter = createCodeBuddyRuntimeAdapter({
    stateDir: root,
    sessionsFile: path.join(root, "sessions.json"),
    workspaceRoot,
    codebuddySettingSources: [],
  }, {
    createClient: () => fakeClient,
  });
  const events = [];
  adapter.onEvent((event) => events.push(event));

  const turn = await adapter.sendTurn({
    bindingKey: "binding-1",
    workspaceRoot,
    text: "hello",
  });

  assert.equal(turn.threadId, "fake-thread");
  assert.equal(turn.turnId, "turn-1");
  assert.equal(
    adapter.getSessionStore().getThreadIdForWorkspace("binding-1", workspaceRoot),
    "fake-thread",
  );

  fakeClient.emit({
    type: "approval.requested",
    sessionId: turn.threadId,
    turnId: turn.turnId,
    requestId: "req-1",
    toolName: "Bash",
    input: { command: "ls -la" },
  });
  assert.equal(events.at(-1).type, "runtime.approval.requested");

  const response = await adapter.respondApproval({
    requestId: "req-1",
    decision: "accept",
  });
  assert.deepEqual(response, { requestId: "req-1", decision: "accept" });
  assert.deepEqual(fakeClient.approvalDecisions, [{ requestId: "req-1", decision: "accept" }]);
});

test("codebuddy project path encoding preserves spaces and hashes oversized paths", () => {
  assert.equal(
    encodeCodeBuddyProjectPath("/Users/alice/My Project/sub dir"),
    "Users-alice-My Project-sub dir",
  );
  assert.equal(
    encodeCodeBuddyProjectPath("///Users//alice///repo/"),
    "Users-alice-repo",
  );

  const longPath = `/Users/alice/${"very-long-workspace-segment-".repeat(12)}project`;
  const encoded = encodeCodeBuddyProjectPath(longPath);
  assert.ok(Buffer.byteLength(encoded, "utf8") < 200);
  assert.match(encoded, /^[a-zA-Z0-9-]+-[0-9a-z]+$/);
});

test("codebuddy transcript helpers locate sessions for workspace paths containing spaces", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-codebuddy-spaces-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, "My Space Workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const threadId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  const transcriptPath = resolveCodeBuddyProjectTranscriptPath({
    configDir: root,
    workspaceRoot,
    threadId,
  });
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: "message", role: "user" })}\n`, "utf8");

  assert.equal(hasCodeBuddySession({ configDir: root, workspaceRoot, threadId }), true);
});

test("codebuddy model catalog prefers contextWindow.defaultLength and honors disabledMultimodal", () => {
  const models = normalizeCodeBuddyModels([
    {
      id: "deepseek-v4.1-flash",
      maxInputTokens: 1000000,
      contextWindow: { defaultLength: 300000, supportedLengths: [300000, 1000000] },
      supportsImages: true,
      disabledMultimodal: true,
    },
  ]);

  assert.deepEqual(models, [
    {
      id: "deepseek-v4.1-flash",
      model: "deepseek-v4.1-flash",
      displayName: "",
      contextWindow: 300000,
      inputModalities: ["text"],
      isDefault: false,
    },
  ]);
});

test("codebuddy session client calls session.connect(), rejects non-UUID resume ids, and handles send() failures cleanly", async () => {
  let connectCalls = 0;
  const fake = createFakeSdk({
    messages: () => [],
    onConnect: () => {
      connectCalls += 1;
    },
    sendError: new Error("CLI boot failed"),
  });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const events = [];
  client.onMessage((event) => events.push(event));

  await assert.rejects(() => client.connect("not-a-uuid"), /Invalid CodeBuddy session ID/);

  await client.connect("");
  assert.equal(connectCalls, 1);

  await assert.rejects(() => client.sendUserMessage({ text: "hello" }), /CLI boot failed/);
  assert.equal(events.some((event) => event.type === "turn.started"), false);
  assert.equal(client.alive, false);
});

test("codebuddy session client turns is_error ResultMessage without errors array into failed turns", async () => {
  const fake = createFakeSdk({
    messages: () => [
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "Upstream model error",
      },
    ],
  });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const failed = new Promise((resolve) => {
    client.onMessage((event) => {
      if (event.type === "turn.failed") {
        resolve(event);
      }
    });
  });

  await client.connect("");
  await client.sendUserMessage({ text: "hi" });
  const event = await failed;
  assert.match(event.text, /Upstream model error/);
});

test("codebuddy session client preserves lastAssistantText when trailing text block is whitespace", async () => {
  const fake = createFakeSdk({
    messages: () => [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "final answer" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "   \n " }] },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
      },
    ],
  });
  const client = new CodeBuddySessionClient({
    workspaceRoot: process.cwd(),
    sdk: fake.sdk,
    env: {},
  });
  const completed = new Promise((resolve) => {
    client.onMessage((event) => {
      if (event.type === "turn.completed") {
        resolve(event);
      }
    });
  });

  await client.connect("");
  await client.sendUserMessage({ text: "hi" });
  assert.equal((await completed).text, "final answer");
});

test("codebuddy adapter resumes existing thread without deleting it before send and rolls back failed new session", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-codebuddy-send-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, "Space Workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const existingThreadId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  let connectArg = null;
  const fakeClient = createFakeClient();
  fakeClient.connect = async (threadId) => {
    connectArg = threadId;
    fakeClient.alive = true;
    fakeClient.sessionId = threadId || "new-thread-id";
    fakeClient.emit({ type: "session.id", sessionId: fakeClient.sessionId });
  };

  const adapter = createCodeBuddyRuntimeAdapter({
    stateDir: root,
    sessionsFile: path.join(root, "sessions.json"),
    workspaceRoot,
    codebuddyConfigDir: path.join(root, "empty-codebuddy-dir"),
  }, {
    createClient: () => fakeClient,
  });

  adapter.getSessionStore().setThreadIdForWorkspace("binding-1", workspaceRoot, existingThreadId);
  await adapter.sendTurn({
    bindingKey: "binding-1",
    workspaceRoot,
    text: "follow up",
  });
  assert.equal(connectArg, existingThreadId);
  assert.equal(
    adapter.getSessionStore().getThreadIdForWorkspace("binding-1", workspaceRoot),
    existingThreadId,
  );

  const failingClient = createFakeClient();
  failingClient.sendUserMessage = async () => {
    throw new Error("transport failed");
  };
  const failingAdapter = createCodeBuddyRuntimeAdapter({
    stateDir: root,
    sessionsFile: path.join(root, "sessions-fail.json"),
    workspaceRoot,
  }, {
    createClient: () => failingClient,
  });
  await assert.rejects(() => failingAdapter.sendTurn({
    bindingKey: "binding-1",
    workspaceRoot,
    text: "hello",
  }), /transport failed/);
  assert.equal(
    failingAdapter.getSessionStore().getThreadIdForWorkspace("binding-1", workspaceRoot),
    "",
  );
});

test("session store isolates model catalogs across runtimes and CyberbossApp resolves codebuddy aliases and context windows", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-codebuddy-app-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionsFile = path.join(root, "sessions.json");

  const codexStore = new SessionStore({ filePath: sessionsFile, runtimeId: "codex" });
  codexStore.setAvailableModelCatalog([{ model: "gpt-5.4", id: "gpt-5.4" }]);

  const adapter = createCodeBuddyRuntimeAdapter({
    stateDir: root,
    sessionsFile,
    workspaceRoot: root,
  }, {
    createClient: () => createFakeClient(),
  });
  assert.equal(adapter.getSessionStore().getAvailableModelCatalog(), null);

  adapter.getSessionStore().setAvailableModelCatalog([
    {
      id: "hy4flash-free",
      model: "hy4flash-free",
      contextWindow: 300000,
      inputModalities: ["text", "image"],
    },
  ]);

  const sentTexts = [];
  const threadStateStore = new ThreadStateStore();
  threadStateStore.applyRuntimeEvent({
    type: "runtime.context.updated",
    payload: {
      runtimeId: "codebuddy",
      threadId: "thread-1",
      model: "hy4-flash-free",
      currentTokens: 1500,
    },
  });
  const appLike = {
    config: { workspaceRoot: root, stateDir: root, runtime: "codebuddy" },
    runtimeAdapter: adapter,
    resolveWorkspaceRoot: () => root,
    channelAdapter: {
      sendText: async ({ text }) => {
        sentTexts.push(text);
      },
      sendTyping: async () => {},
    },
    threadStateStore,
  };

  await CyberbossApp.prototype.handleModelCommand.call(appLike, {
    workspaceId: "ws",
    accountId: "acc",
    senderId: "user-1",
    contextToken: "ctx-1",
  }, {
    name: "model",
    args: "hy4-flash-free",
  });
  assert.match(sentTexts.at(-1), /model: hy4flash-free/);

  await CyberbossApp.prototype.handleStatusCommand.call(appLike, {
    workspaceId: "ws",
    accountId: "acc",
    senderId: "user-1",
    contextToken: "ctx-1",
  });
  assert.match(sentTexts.at(-1), /📦 context: 1\.5k\/300k \| 100% left/);
});

test("stream delivery allows short safe plain-text system replies for codebuddy", async () => {
  const sent = [];
  const delivery = new StreamDelivery({
    runtimeId: "codebuddy",
    channelAdapter: {
      sendText: async (payload) => sent.push(payload),
      getKnownContextTokens: () => ({}),
    },
    sessionStore: {
      findBindingForThreadId: () => null,
    },
  });
  delivery.queueReplyTargetForThread("thread-1", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "system",
  });
  await delivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-1", turnId: "turn-1" },
  });
  await delivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-1", turnId: "turn-1", text: "刚看了一眼，一切正常。" },
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "刚看了一眼，一切正常。");
});

test("codebuddy session client works end-to-end with real @tencent-ai/agent-sdk SessionImpl and fake CLI", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-codebuddy-sdk-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const fakeCliPath = path.join(root, "fake-codebuddy.js");
  fs.writeFileSync(fakeCliPath, `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "control_request") {
    const subtype = msg.request && msg.request.subtype;
    if (subtype === "initialize") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: { commands: [], output_style: "default" },
        },
      });
    } else if (subtype === "get_available_models") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: { rawModels: [{ id: "hy4flash-free", maxInputTokens: 300000, supportsImages: true }] },
        },
      });
    }
    return;
  }
  if (msg.type === "user") {
    send({
      type: "control_request",
      request_id: "perm-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        tool_use_id: "tool-1",
        input: { command: "echo hi" },
      },
    });
    return;
  }
  if (msg.type === "control_response" && msg.response && msg.response.request_id === "perm-1") {
    send({
      type: "assistant",
      session_id: "session-sdk",
      message: {
        model: "hy4-flash-free",
        usage: { input_tokens: 12, output_tokens: 4 },
        content: [{ type: "text", text: "done via sdk" }],
      },
    });
    send({
      type: "result",
      subtype: "success",
      session_id: "session-sdk",
      is_error: false,
      result: "done via sdk",
    });
  }
});
`, "utf8");

  const client = new CodeBuddySessionClient({
    workspaceRoot,
    command: fakeCliPath,
    env: process.env,
    settingSources: [],
  });
  const events = [];
  const completed = new Promise((resolve) => {
    client.onMessage((event) => {
      events.push(event);
      if (event.type === "approval.requested") {
        client.sendApprovalDecision(event.requestId, "accept");
      }
      if (event.type === "turn.completed") {
        resolve(event);
      }
    });
  });

  await client.connect("");
  await client.sendUserMessage({ text: "run tool" });
  const doneEvent = await completed;
  await client.close();

  assert.equal(doneEvent.text, "done via sdk");
  assert.equal(events.some((event) => event.type === "approval.requested"), true);
  assert.equal(events.some((event) => event.type === "context.updated"), true);
});

function createFakeSdk({ messages, models = [], onConnect = null, sendError = null }) {
  const created = [];
  const resumed = [];

  class FakeSession {
    constructor(sessionId) {
      this.sessionId = sessionId;
      this.closed = false;
    }

    async connect() {
      if (typeof onConnect === "function") {
        await onConnect(this);
      }
    }

    async send() {
      if (sendError) {
        throw sendError;
      }
    }

    async *stream() {
      for (const message of messages(this)) {
        yield message;
      }
    }

    async getAvailableModelsRaw() {
      return models;
    }

    close() {
      this.closed = true;
    }
  }

  return {
    created,
    resumed,
    sdk: {
      unstable_v2_createSession(options) {
        created.push({ options });
        return new FakeSession(options.sessionId);
      },
      unstable_v2_resumeSession(sessionId, options) {
        resumed.push({ sessionId, options });
        return new FakeSession(sessionId);
      },
    },
  };
}

function createFakeClient() {
  const listeners = new Set();
  const client = {
    alive: false,
    model: "",
    sessionId: "",
    resumeSessionId: "",
    pendingTurnId: "",
    approvalDecisions: [],
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event, raw = null) {
      for (const listener of listeners) {
        listener(event, raw);
      }
    },
    async connect(threadId) {
      this.alive = true;
      this.sessionId = threadId || "fake-thread";
      this.emit({ type: "session.id", sessionId: this.sessionId });
    },
    async sendUserMessage() {
      this.pendingTurnId = "turn-1";
      this.emit({
        type: "turn.started",
        sessionId: this.sessionId,
        turnId: this.pendingTurnId,
      });
      return { threadId: this.sessionId, turnId: this.pendingTurnId };
    },
    async sendApprovalDecision(requestId, decision) {
      this.approvalDecisions.push({ requestId, decision });
      return true;
    },
    async cancel() {},
    async close() {},
  };
  return client;
}
