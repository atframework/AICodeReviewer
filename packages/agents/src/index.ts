export const agentPackageName = "@aicr/agents";

export { BUILTIN_AGENT_DIR_NAME, BUILTIN_WORKER_CONTAINER_PATH, builtinCompactionThreshold } from "./builtin.js";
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

export {
  buildWebSearchCredentialEnvVars,
  warnUnsupportedWebSearchFields,
  type WebSearchFieldSupport,
} from "./web-search.js";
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
