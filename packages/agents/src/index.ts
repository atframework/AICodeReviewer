export const agentPackageName = "@aicr/agents";

export { BUILTIN_WORKER_CONTAINER_PATH, builtinCompactionThreshold } from "./builtin.js";
export {
  BUILTIN_AGENT_PROTOCOL_VERSION, BUILTIN_LENS_MOUNT, BUILTIN_SEARCH_TRANSPORTS, createBuiltinFrameReader, encodeBuiltinFrame,
  isBuiltinControlText, isBuiltinSessionCheckpoint, type BuiltinControlAction, type BuiltinControlDisposition,
  type BuiltinFrame, type BuiltinStartFrame, type BuiltinSessionCheckpoint, type BuiltinSearchProvider, type BuiltinPiPackage,
  BUILTIN_STAGE_PROTOCOL_VERSION, type BuiltinStageInstructions, type BuiltinLensInput,
} from "./builtin-protocol.js";

export type {
  AgentKind,
  AgentDetectResult,
  AgentMaterializeResult,
  AgentMaterializeOptions,
  AgentSpawnResult,
  AgentAdapter,
  AgentCompactionOptions,
  AgentWebSearchOptions,
  AgentWebSearchSearxngOptions,
  AgentSpawnOptions,
  AgentSpawnMcpServer,
  AgentProfileConfig,
  AgentRunIsolation,
  AgentRunIsolationOptions,
  AgentVersionProbe,
  AgentVersionProbeResult,
  ModelConfigTranslation,
  ModelTranslator,
} from "./types.js";

export { createKiloAdapter } from "./kilo.js";
export type { KiloAdapterOptions } from "./kilo.js";
export { createClaudeCodeAdapter } from "./claude-code.js";
export type { ClaudeCodeAdapterOptions } from "./claude-code.js";
export { createCopilotCliAdapter } from "./copilot-cli.js";
export type { CopilotCliAdapterOptions } from "./copilot-cli.js";
export { createOpencodeAdapter, parseOpencodeMajorVersion } from "./opencode.js";
export type { OpencodeAdapterOptions } from "./opencode.js";
export { createZooAdapter } from "./zoo.js";
export type { ZooAdapterOptions } from "./zoo.js";
export { createPiAdapter } from "./pi.js";
export type { PiAdapterOptions } from "./pi.js";
export { PI_AGENT_DIR_NAME } from "./pi.js";
export { createOhMyPiAdapter } from "./oh-my-pi.js";
export type { OhMyPiAdapterOptions } from "./oh-my-pi.js";
export { OMP_AGENT_DIR_NAME, OMP_WEB_SEARCH_CREDENTIAL_ENV_NAMES, buildOmpWebSearchEnvVars } from "./oh-my-pi.js";
export {
  buildWebSearchCredentialEnvVars,
  warnUnsupportedWebSearchFields,
  type WebSearchFieldSupport,
} from "./web-search.js";
export {
  toClaudeCodeMcpServersJson,
  toCopilotCliMcpServersJson,
  toOhMyPiMcpServersJson,
} from "./mcp-config.js";
export {
  buildKiloModelInfo,
  buildOpencodeModelEntry,
  buildZooCustomModelInfo,
  isOpenCodeCustomProvider,
} from "./model-metadata.js";
export { createOpenAICompatibleTranslator, createAnthropicTranslator, createVertexAiTranslator, createBedrockTranslator } from "./model-translator.js";
export { createAgentAdapter } from "./factory.js";
export type { CreateAgentOptions } from "./factory.js";
export {
  materializeRuntimeBundle,
} from "./runtime-bundle.js";
export type {
  RuntimeBundleInstruction,
  RuntimeBundleSkill,
  RuntimeBundleMcpTool,
  RuntimeBundleMcpServer,
  RuntimeBundleInput,
  RuntimeBundleManifest,
  RuntimeBundleResult,
} from "./runtime-bundle.js";
export { forkBuiltinPiSession } from "./builtin-session-navigation.js";
