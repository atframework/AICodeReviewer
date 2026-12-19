import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { compactBuiltinReads, builtinCompactionReserve, builtinRequestExceedsContext, builtinSettlementSucceeded } from "./builtin.js";
import {
  BUILTIN_AGENT_PROTOCOL_VERSION, BUILTIN_STAGE_PROTOCOL_VERSION, BUILTIN_MODEL_PROTOCOLS, BUILTIN_SEARCH_TRANSPORTS, BUILTIN_SEARXNG_ORIGIN,
  createBuiltinFrameReader, encodeBuiltinFrame, isBuiltinControlText, isBuiltinSessionCheckpoint, isBuiltinStageInstructions,
  type BuiltinFrame, type BuiltinStartFrame,
} from "./builtin-protocol.js";
import { loadAgentSystemPrompt } from "./prompt-loader.js";

const send = (frame: BuiltinFrame) => process.stdout.write(encodeBuiltinFrame(frame));
// stdout belongs to the host protocol, including during SDK initialization.
console.log = console.info = (...args: unknown[]) => console.error(...args);

const pending = new Map<number, { resolve: (frame: BuiltinFrame) => void; reject: (error: Error) => void }>();
const modelStreams = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
let callId = 0;
let started = false;
let activeSession: AgentSession | undefined;
let acceptsControl = false;
let controlQueue = Promise.resolve();
let closeBuiltinToolTransport: (() => Promise<void>) | undefined;

function request(type: "model-request" | "tool-request" | "search-request", input: Readonly<Record<string, unknown>>) {
  const id = ++callId;
  return new Promise<BuiltinFrame>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try { send({ ...input, type, id }); }
    catch (error) { pending.delete(id); reject(error); }
  });
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function loadBundledResources(cwd: string) {
  const agentsContent = await readOptionalFile(join(cwd, "AGENTS.md"));
  const manifestContent = await readOptionalFile(join(cwd, "manifest.json"));
  const skills: Array<{ path: string; content: string }> = [];
  if (manifestContent !== undefined) {
    const manifest = JSON.parse(manifestContent) as { skills?: unknown };
    if (Array.isArray(manifest.skills)) for (const skill of manifest.skills) {
      if (!skill || typeof skill !== "object" || !("path" in skill) || typeof skill.path !== "string" ||
        !/^\.agents\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/SKILL\.md$/u.test(skill.path)) {
        throw new Error("Invalid built-in runtime skill manifest.");
      }
      const content = await readFile(join(cwd, skill.path), "utf8");
      skills.push({ path: skill.path, content });
    }
  }
  return {
    agentsFiles: agentsContent === undefined ? [] : [{ path: join(cwd, "AGENTS.md"), content: agentsContent }],
    skillPrompt: skills.map(skill => `<authorized_skill path="${skill.path}">\n${skill.content}\n</authorized_skill>`).join("\n\n"),
  };
}

async function run(frame: BuiltinStartFrame): Promise<void> {
  const search = (frame.search?.providers ?? []).map(provider => {
    if (!Object.hasOwn(BUILTIN_SEARCH_TRANSPORTS, provider)) throw new Error("Invalid web search policy.");
    return { provider, ...BUILTIN_SEARCH_TRANSPORTS[provider] };
  });
  const protocol = BUILTIN_MODEL_PROTOCOLS[frame.api];
  const expectedModelUrl = "requestUrl" in protocol ? protocol.requestUrl
    : `${protocol.baseUrl}/models/${encodeURIComponent(frame.modelId.replace(/^models\//u, ""))}:streamGenerateContent?alt=sse`;
  // Pi's protocol encoder and decoder run in this worker. Only the host knows
  // the upstream model details and search keys. Only registered endpoints cross the broker.
  const mcp = frame.tools.length === 0 ? undefined : await (await import("./builtin-mcp.js")).openBuiltinMcp(
    frame.tools, async (name, input) => (await request("tool-request", { name, input })).result);
  closeBuiltinToolTransport = mcp?.close;
  globalThis.fetch = async (input, init) => {
    const outbound = new Request(input, init);
    const requestedUrl = new URL(outbound.url);
    const searchEndpoint = search.find(item => item.method === outbound.method &&
      requestedUrl.origin + requestedUrl.pathname === item.url && !requestedUrl.username && !requestedUrl.password);
    if (searchEndpoint) {
      outbound.signal.throwIfAborted();
      const reply = await request("search-request", { provider: searchEndpoint.provider,
        ...(outbound.method === "GET" ? { query: requestedUrl.search } : { body: await outbound.text() }) });
      outbound.signal.throwIfAborted();
      if (typeof reply.status !== "number" || typeof reply.body !== "string") throw new Error("Invalid web search response.");
      return new Response(reply.body, { status: reply.status, headers: { "content-type": "application/json" } });
    }
    if (outbound.method !== "POST" || outbound.url !== expectedModelUrl) {
      throw new Error("Unexpected model transport destination.");
    }
    outbound.signal.throwIfAborted();
    const serialized = await outbound.text();
    if (builtinRequestExceedsContext(serialized, frame.contextWindow, frame.maxTokens)) {
      throw new Error("Built-in model request exceeds the pinned context window after reserving output tokens.");
    }
    const reply = await request("model-request", { body: serialized,
      ...(delegate?.isBuiltinSubagentRequest() ? { subagent: true } : {}), ...(frame.copilot ? { copilot: {
      initiator: outbound.headers.get("x-initiator"), vision: outbound.headers.get("copilot-vision-request") === "true",
    } } : {}) });
    outbound.signal.throwIfAborted();
    if (typeof reply.status !== "number" || !(reply.body instanceof ReadableStream) || typeof reply.contentType !== "string") {
      throw new Error("Invalid built-in model response.");
    }
    return new Response(reply.body, { status: reply.status, headers: { "content-type": reply.contentType } });
  };
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
    await import("@earendil-works/pi-coding-agent");
  const cwd = process.cwd();
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(cwd, ".pi-agent");
  const pluginPaths: string[] = [];
  const pinned = frame.packages?.length ? await (await import("./builtin-pi-packages.js")).resolveBuiltinPiPackages(frame.packages, agentDir) : undefined;
  const delegate = frame.delegateEvidence ? await import("./builtin-subagents.js") : undefined;
  const delegateFactory = await delegate?.prepareBuiltinDelegation(agentDir);
  if (delegate) pluginPaths.push(fileURLToPath(new URL("../node_modules/pi-subagents/bundle/index.js", import.meta.url)));
  const lens = frame.lens ? await import("./builtin-lens.js") : undefined;
  const lensFactory = lens && frame.lens ? await lens.prepareBuiltinLens(frame.lens, agentDir) : undefined;
  const lensPath = lens ? fileURLToPath(new URL("../node_modules/pi-lens/dist/index.js", import.meta.url)) : undefined;
  if (lensPath) pluginPaths.push(lensPath);
  if (search.length !== 0) {
    const providers = search.map(entry => entry.provider);
    if (providers.includes("searxng")) process.env.SEARXNG_BASE_URL = BUILTIN_SEARXNG_ORIGIN;
    // Give the extension enough information to select its provider protocol,
    // without exposing the actual key or enabling generic fetch/hosted tools.
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "web-search.json"), JSON.stringify({
      toolActivation: "eager", toolExposure: "direct",
      searchRouting: { providers, useCurrentModel: false, fallbackOn: ["quota", "transient", "network", "invalid-response", "empty"] },
      webSearch: { enabled: true, allowedProviders: providers },
      fetchRouting: { providers: ["http"], allowRemoteHostedProviders: false },
      tools: { sourceCheck: { enabled: false }, fetchContent: { enabled: false }, getSearchContent: { enabled: false } },
      ...Object.fromEntries(search.flatMap(entry => "keyField" in entry ? [[entry.keyField, "aicr-search-broker"]] : [])),
    }));
    pluginPaths.push(fileURLToPath(new URL("../node_modules/pi-web-access/dist/index.js", import.meta.url)));
  }
  const triggerTokens = frame.compaction?.triggerTokens ?? frame.contextWindow;
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: frame.compaction?.auto ?? false,
      // Pi compacts when input > contextWindow - reserveTokens. Reserve both
      // the configured threshold boundary (trigger at T) and the full output.
      reserveTokens: builtinCompactionReserve(frame.contextWindow, triggerTokens, frame.maxTokens),
      // Pi's default retention (20K) may exceed a small configured threshold.
      keepRecentTokens: Math.max(1, Math.min(20_000, Math.floor(triggerTokens / 2))) },
  });
  const bundled = await loadBundledResources(cwd);
  const [defaultWorkerPrompt, toolNamingPrompt, webSearchPrompt] = await Promise.all([
    frame.stage ? Promise.resolve("") : loadAgentSystemPrompt("builtin-worker.system.md"),
    loadAgentSystemPrompt("builtin-worker-tool-naming.system.md"),
    search.length ? loadAgentSystemPrompt("builtin-worker-web-search.system.md") : Promise.resolve(""),
  ]);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noExtensions: true,
    noPromptTemplates: true, noSkills: true, noThemes: true, disabledBuiltinExtensions: ["mcp"],
    agentsFilesOverride: () => ({ agentsFiles: bundled.agentsFiles }),
    appendSystemPrompt: bundled.skillPrompt ? [bundled.skillPrompt] : [],
    additionalExtensionPaths: [...pluginPaths, ...(pinned?.extensions ?? [])],
    additionalSkillPaths: [join(cwd, ".agents", "skills"), ...(pinned?.skills ?? [])],
    additionalPromptTemplatePaths: pinned?.prompts ?? [],
    additionalThemePaths: pinned?.themes ?? [],
    ...(lens && lensPath ? { extensionsOverride: result => lens.restrictBuiltinLens(result, lensPath) } : {}),
    extensionFactories: [
      ...(mcp ? [mcp.factory] : []),
      ...(delegateFactory ? [delegateFactory] : []),
      ...(lensFactory ? [lensFactory] : []),
      pi => {
        if (frame.compaction?.prune) pi.on("context", event => ({ messages: compactBuiltinReads(event.messages) }));
        pi.on("tool_call", event => {
          if (event.toolName !== "web_search") return;
          if (event.input.proxy !== undefined || event.input.includeContent === true ||
            (event.input.workflow !== undefined && event.input.workflow !== "none")) {
            return { block: true, reason: "This review supports public search only, without proxy, page fetch, or hosted summaries." };
          }
        });
      },
    ],
    systemPrompt: (frame.stage ? `${frame.stage.systemInstructions}\n\n` : `${defaultWorkerPrompt} `) +
      toolNamingPrompt + (webSearchPrompt ? ` ${webSearchPrompt}` : ""),
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false,
  });
  const bedrock = frame.api === "bedrock-converse-stream" ? await import("./builtin-bedrock.js") : undefined;
  modelRuntime.registerProvider(frame.providerId, {
    baseUrl: protocol.baseUrl, api: frame.api, apiKey: "aicr-host-broker",
    ...(bedrock ? { streamSimple: (model, context, options) => bedrock.streamBuiltinBedrock(expectedModelUrl, model, context, options) } : {}),
    models: [{
      id: frame.modelId, name: frame.modelId, contextWindow: frame.contextWindow, maxTokens: frame.maxTokens,
      reasoning: frame.reasoning, input: frame.supportsVision ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  });
  const model = modelRuntime.getModel(frame.providerId, frame.modelId);
  if (!model) throw new Error("The built-in agent could not resolve its pinned model.");
  const sessionsDir = join(agentDir, "sessions");
  if (frame.checkpoint !== undefined && !isBuiltinSessionCheckpoint(frame.checkpoint)) {
    throw new Error("Invalid built-in session checkpoint.");
  }
  const sessionManager = frame.checkpoint
    ? SessionManager.open(join(sessionsDir, frame.checkpoint.file), sessionsDir, cwd)
    : SessionManager.create(cwd, sessionsDir);
  if (frame.checkpoint) sessionManager.branch(frame.checkpoint.leafId);
  const { session, extensionsResult } = await createAgentSession({
    cwd, agentDir, model, modelRuntime, resourceLoader, settingsManager,
    sessionManager, noTools: "builtin",
    ...(frame.thinkingLevel !== undefined ? { thinkingLevel: frame.thinkingLevel } : {}),
  });
  activeSession = session;
  let settled = false;
  let aborted = false;
  let terminalStopReason: string | undefined;
  const unsubscribe = session.subscribe(event => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      const { stopReason, usage } = event.message;
      terminalStopReason = stopReason;
      send({ type: "event", event: { type: "message_end", message: { role: "assistant", stopReason,
        ...(usage.totalTokens > 0 ? { usage } : {}) } } });
    }
    if (event.type === "agent_settled") {
      aborted = event.aborted;
      settled = !event.aborted;
    }
    if (event.type === "compaction_start") send({ type: "event", event: { type: event.type, reason: event.reason } });
    if (event.type === "compaction_end") send({ type: "event", event: { type: event.type, aborted: event.aborted } });
  });
  try {
    await session.bindExtensions({ mode: "print" });
    if (extensionsResult.errors.length > 0) throw new Error("The bundled Pi extension did not load.");
    const packageTools = new Set<string>();
    const allExtensionTools = new Set<string>();
    for (const extension of extensionsResult.extensions) for (const name of extension.tools.keys()) {
      if (allExtensionTools.has(name)) throw new Error("Two Pi extensions declare the same tool.");
      allExtensionTools.add(name);
      if (pinned?.extensions.includes(extension.resolvedPath)) packageTools.add(name);
    }
    if (packageTools.size > 16) throw new Error("The Pi package tools exceed the review profile limit.");
    const permitted = [
      ...frame.tools.map(tool => tool.name.replace(".", "_")),
      ...(search.length > 0 ? ["web_search"] : []),
      ...(delegate ? [delegate.BUILTIN_DELEGATE_TOOL] : []),
      ...(lens ? [lens.BUILTIN_LENS_TOOL] : []),
      ...packageTools,
    ];
    const registered = new Set(session.getAllTools().map(tool => tool.name));
    if (new Set(permitted).size !== permitted.length || permitted.some(tool => !registered.has(tool))) {
      throw new Error("The built-in tool profile is incomplete or ambiguous.");
    }
    session.setActiveToolsByName(permitted);
    acceptsControl = frame.hostControls === true;
    await session.prompt(frame.task);
    acceptsControl = false;
    await controlQueue;
    if (!builtinSettlementSucceeded(settled, aborted, terminalStopReason)) {
      throw new Error(`Built-in model did not settle successfully (${terminalStopReason ?? "unknown"}).`);
    }
    const sessionFile = sessionManager.getSessionFile();
    const checkpoint = { file: sessionFile && basename(sessionFile), leafId: sessionManager.getLeafId() };
    if (!isBuiltinSessionCheckpoint(checkpoint)) throw new Error("The built-in session did not produce a valid checkpoint.");
    send({ type: "settled", content: session.getLastAssistantText() ?? "", checkpoint });
  } finally {
    acceptsControl = false;
    unsubscribe();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    activeSession = undefined;
    session.dispose();
  }
}

const stop = (message: string, code?: string) => {
  process.exitCode = 1;
  send({ type: "failed", message, ...(code ? { code } : {}) });
  process.stdin.destroy();
};

const reader = createBuiltinFrameReader(frame => {
  if (!started) {
    started = true;
    const supported = frame.version === BUILTIN_AGENT_PROTOCOL_VERSION && frame.stage === undefined ||
      frame.version === BUILTIN_STAGE_PROTOCOL_VERSION && isBuiltinStageInstructions(frame.stage);
    if (frame.type !== "start" || !supported || typeof frame.task !== "string") {
      stop("Unsupported built-in agent protocol version or invalid start frame.");
      return;
    }
    void run(frame as BuiltinStartFrame)
      .catch(() => stop("Built-in Pi SDK run failed before successful settlement.",
        Array.isArray(frame.packages) && frame.packages.length > 0 && callId === 0 ? "package_start_failed" : undefined))
      .finally(async () => {
        await closeBuiltinToolTransport?.().catch(() => {});
        process.stdin.destroy();
      });
    return;
  }
  if (frame.type === "abort") { void activeSession?.abort(); return; }
  if (frame.type === "session-control") {
    if (!acceptsControl || typeof frame.id !== "number" || !Number.isSafeInteger(frame.id) || frame.id < 1 ||
      (frame.action !== "steer" && frame.action !== "follow_up") || !isBuiltinControlText(frame.text)) {
      send({ type: "session-control-reply", id: frame.id, disposition: "rejected" });
      return;
    }
    const { id, action, text } = frame;
    controlQueue = controlQueue.then(async () => {
      const session = activeSession;
      if (!acceptsControl || !session?.isStreaming) {
        send({ type: "session-control-reply", id, disposition: "closed" });
        return;
      }
      try {
        const disposition = action === "steer" ? await session.steer(text, undefined, { source: "rpc" })
          : await session.followUp(text, undefined, { source: "rpc" });
        send({ type: "session-control-reply", id, disposition });
      } catch {
        send({ type: "session-control-reply", id, disposition: "rejected" });
      }
    });
    return;
  }
  if (typeof frame.id !== "number") throw new Error("Built-in agent reply is missing a request ID.");
  const id = frame.id;
  if (frame.type === "model-data" || frame.type === "model-end" || frame.type === "model-error") {
    const stream = modelStreams.get(id);
    // The SDK can cancel its reader when the provider yields its terminal event.
    if (!stream) return;
    if (frame.type === "model-data" && typeof frame.data === "string") stream.enqueue(Buffer.from(frame.data, "base64"));
    else {
      modelStreams.delete(id);
      if (frame.type === "model-end") stream.close();
      else stream.error(new Error("The configured model response stream failed."));
    }
    return;
  }
  const waiting = pending.get(id);
  if (!waiting) throw new Error("Built-in agent reply references an unknown request.");
  pending.delete(id);
  if (frame.type === "reply-error") waiting.reject(new Error(typeof frame.message === "string" ? frame.message : "Built-in agent request failed."));
  else if (frame.type === "model-head") {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { modelStreams.set(id, controller); },
      cancel() { modelStreams.delete(id); },
    });
    waiting.resolve({ ...frame, body });
  } else if (frame.type === "tool-reply" || frame.type === "search-reply") waiting.resolve(frame);
  else waiting.reject(new Error("Unexpected built-in agent reply."));
});

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  try { reader.push(chunk); }
  catch { stop("Invalid built-in agent input."); }
});
process.stdin.on("end", () => {
  for (const waiting of pending.values()) waiting.reject(new Error("Built-in agent host disconnected."));
  pending.clear();
  for (const stream of modelStreams.values()) stream.error(new Error("Built-in agent host disconnected."));
  modelStreams.clear();
  void activeSession?.abort();
});
