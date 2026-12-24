export {
  createPluginPlatformServer,
  type PluginPlatformServerHandle,
  type PluginPlatformServerOptions,
} from "./bootstrap/platform-bootstrap.js";

export {
  createPluginHttpRouter,
  type MountedPluginRoute,
  type MountedRouteSummary,
  type PluginHttpRouter,
  type PluginHttpRouterOptions,
} from "./http/plugin-http-router.js";

export {
  createHealthHandler,
  type HealthHandlerOptions,
} from "./health/health-handler.js";

export {
  createBackgroundWorker,
  type BackgroundWorkerHandle,
  type BackgroundWorkerOptions,
} from "./workers/background-worker.js";
