export {
  compileDependencyGraph,
  validateLock,
  type CompiledDependencyGraph,
  type DependencyGraphNode,
  type LockValidationResult,
  type PluginArtifactCandidate,
} from "./catalog/lock-validator.js";

export { prepareTrustedPlugin, readPluginArtifact, validateArtifactConfig } from "./catalog/package-artifact.js";

export {
  BoundedObserverQueue,
  dispatchAuthorize,
  dispatchSelect,
  HookRunner,
  type HookStep,
  type PairedOperationOptions,
  type PairedOperationResult,
  type RegisteredHookEntry,
} from "./policy/hook-runner.js";

export {
  startIsolatedPlugin,
  type IsolatedPluginHandle,
  type IsolatedPluginOptions,
} from "./transport/isolated-worker.js";

export {
  createHost,
  type ContributionListing,
  type GenerationState,
  type HostBindingRegistration,
  type PluginHost,
  type PluginHostOptions,
  type PluginInstanceSpec,
  type UninstallScheduleRecord,
} from "./lifecycle/plugin-host.js";
