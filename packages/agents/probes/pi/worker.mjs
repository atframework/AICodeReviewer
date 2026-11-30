import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const [profile, endpoint, cwd, agentDir, ...packages] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const spawned = [];
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  const child = spawn(command, args, options);
  spawned.push({ command, pid: child.pid, parentPid: process.pid });
  return child;
};
syncBuiltinESMExports();
const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: false },
  retry: { enabled: false },
  exposeSessionEnvironment: false,
  packages: packages.map((name) => join(import.meta.dirname, "node_modules", name)),
});
const lifecycle = [];
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noContextFiles: true,
  additionalExtensionPaths: profile === "upstream"
    ? [join(import.meta.dirname, "node_modules/@earendil-works/pi-coding-agent/examples/extensions/hello.ts")]
    : [],
  disabledBuiltinExtensions: ["mcp"],
  systemPrompt: "Review the fixed fixture. Use the read-only fixture tool to verify the answer.",
  extensionFactories: [pi => {
    for (const event of ["session_start", "tool_call", "tool_result", "session_shutdown"]) {
      pi.on(event, () => { lifecycle.push(event); });
    }
  }],
});
await resourceLoader.reload();
const provider = {
  baseUrl: endpoint,
  api: "openai-completions",
  apiKey: "aicr-local-fixture",
  models: [{
    id: "review-fixture",
    name: "Review fixture",
    reasoning: false,
    input: ["text"],
    contextWindow: 32768,
    maxTokens: 512,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }],
};
const modelsPath = join(agentDir, "models.json");
await writeFile(modelsPath, JSON.stringify({ providers: { "aicr-probe": provider } }));
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath,
  refreshOnCreate: false,
});
const model = modelRuntime.getModel("aicr-probe", "review-fixture");
assert.ok(model, "The SDK must resolve the local recording provider");
const { session, extensionsResult } = await createAgentSession({
  cwd,
  agentDir,
  model,
  modelRuntime,
  settingsManager,
  resourceLoader,
  sessionManager: profile === "foreground" || profile === "background"
    ? SessionManager.create(cwd, join(agentDir, "sessions"))
    : SessionManager.inMemory(cwd),
  noTools: "builtin",
  customTools: [{
    name: "aicr_probe_read",
    label: "Read the fixture",
    description: "Read the fixed review fixture.",
    parameters: Type.Object({}),
    async execute() {
      const text = await readFile(join(cwd, "review.txt"), "utf8");
      return { content: [{ type: "text", text }], details: {} };
    },
  }],
});
const errors = [];
const events = [];
const unsubscribe = session.subscribe(event => {
  if (["message_end", "tool_execution_start", "tool_execution_end", "agent_settled"].includes(event.type)) {
    events.push(event.type);
  }
});
try {
  await session.bindExtensions({ mode: "print", onError: error => errors.push(error) });
  await session.prompt("Read review.txt and report the verified marker.");
} finally {
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  unsubscribe();
  session.dispose();
}
assert.ok(lifecycle.includes("session_start"));
assert.ok(lifecycle.includes("tool_call"));
assert.ok(lifecycle.includes("tool_result"));
assert.ok(lifecycle.includes("session_shutdown"));
assert.ok(events.includes("agent_settled"));
const modules = Object.fromEntries(packages.map(name => {
  const manifestPath = join(import.meta.dirname, "node_modules", name, "package.json");
  const { version, engines, peerDependencies, license, pi } = require(manifestPath);
  return [name, { version, manifestPath, engines, peerDependencies, license, pi }];
}));
process.stdout.write("AICR_PROBE " + JSON.stringify({
  profile, modules, lifecycle, events, errors,
  extensionPaths: extensionsResult.extensions.map(extension => extension.path),
  loadErrors: extensionsResult.errors,
  registeredTools: session.getAllTools().map(tool => tool.name),
  skills: resourceLoader.getSkills().skills.map(skill => skill.name),
  prompts: resourceLoader.getPrompts().prompts.map(prompt => prompt.name),
  sdkPath: import.meta.resolve("@earendil-works/pi-coding-agent"),
  spawned,
  pid: process.pid,
  parentPid: process.ppid,
}) + "\n");
