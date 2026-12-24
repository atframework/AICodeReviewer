import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      { find: "@aicr/agents", replacement: fileURLToPath(new URL("./packages/agents/src/index.ts", import.meta.url)) },
      { find: "@aicr/cli", replacement: fileURLToPath(new URL("./packages/cli/src/index.ts", import.meta.url)) },
      { find: "@aicr/core", replacement: fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)) },
      { find: "@aicr/dashboard/browser", replacement: fileURLToPath(new URL("./packages/dashboard/src/renderer.ts", import.meta.url)) },
      { find: "@aicr/dashboard", replacement: fileURLToPath(new URL("./packages/dashboard/src/index.ts", import.meta.url)) },
      { find: "@aicr/eval", replacement: fileURLToPath(new URL("./packages/eval/src/index.ts", import.meta.url)) },
      { find: "@aicr/knowledge", replacement: fileURLToPath(new URL("./packages/knowledge/src/index.ts", import.meta.url)) },
      { find: "@aicr/llm", replacement: fileURLToPath(new URL("./packages/llm/src/index.ts", import.meta.url)) },
      { find: "@aicr/mcp-output", replacement: fileURLToPath(new URL("./packages/mcp-output/src/index.ts", import.meta.url)) },
      { find: "@aicr/outputs", replacement: fileURLToPath(new URL("./packages/outputs/src/index.ts", import.meta.url)) },
      { find: /^@aicr\/plugin-sdk\/contracts\/(.+)$/u, replacement: fileURLToPath(new URL("./packages/plugin-sdk/src/contracts/$1.ts", import.meta.url)) },
      { find: /^@aicr\/plugin-sdk\/(.+)$/u, replacement: fileURLToPath(new URL("./packages/plugin-sdk/src/$1/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-sdk", replacement: fileURLToPath(new URL("./packages/plugin-sdk/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-host", replacement: fileURLToPath(new URL("./packages/plugin-host/src/index.ts", import.meta.url)) },
      { find: "@aicr/review", replacement: fileURLToPath(new URL("./packages/review/src/index.ts", import.meta.url)) },
      { find: "@aicr/runtime/migration", replacement: fileURLToPath(new URL("./packages/runtime/src/migration/legacy-importer.ts", import.meta.url)) },
      { find: "@aicr/runtime", replacement: fileURLToPath(new URL("./packages/runtime/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-auth-local", replacement: fileURLToPath(new URL("./plugins/auth/local/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-context-billion-context", replacement: fileURLToPath(new URL("./plugins/context/billion-context/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-engine-pi", replacement: fileURLToPath(new URL("./plugins/engine/pi/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-ingress-triggers", replacement: fileURLToPath(new URL("./plugins/ingress/triggers/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-integration-channels", replacement: fileURLToPath(new URL("./plugins/integration/channels/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-knowledge-codegraph", replacement: fileURLToPath(new URL("./plugins/knowledge/codegraph/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-knowledge-llm-wiki", replacement: fileURLToPath(new URL("./plugins/knowledge/llm-wiki/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-model-openai-compatible", replacement: fileURLToPath(new URL("./plugins/model/openai-compatible/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-model-providers", replacement: fileURLToPath(new URL("./plugins/model/providers/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-output-http", replacement: fileURLToPath(new URL("./plugins/output/http/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-output-im-render", replacement: fileURLToPath(new URL("./plugins/output/im-render/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-output-script", replacement: fileURLToPath(new URL("./plugins/output/script/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-policy-specialists", replacement: fileURLToPath(new URL("./plugins/policy/specialists/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-protocol-samples", replacement: fileURLToPath(new URL("./plugins/samples/protocol-samples/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-sandbox-native", replacement: fileURLToPath(new URL("./plugins/sandbox/native/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-storage-filesystem", replacement: fileURLToPath(new URL("./plugins/storage/filesystem/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-storage-sqlite", replacement: fileURLToPath(new URL("./plugins/storage/sqlite/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-telemetry-observability", replacement: fileURLToPath(new URL("./plugins/telemetry/observability/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-tools-files", replacement: fileURLToPath(new URL("./plugins/tools/files/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-tools-search-and-mcp", replacement: fileURLToPath(new URL("./plugins/tools/search-and-mcp/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-vcs-git", replacement: fileURLToPath(new URL("./plugins/vcs/git/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-vcs-p4", replacement: fileURLToPath(new URL("./plugins/vcs/p4/src/index.ts", import.meta.url)) },
      { find: "@aicr/plugin-vcs-svn", replacement: fileURLToPath(new URL("./plugins/vcs/svn/src/index.ts", import.meta.url)) },
      { find: "@aicr/sandbox", replacement: fileURLToPath(new URL("./packages/sandbox/src/index.ts", import.meta.url)) },
      { find: "@aicr/server/platform", replacement: fileURLToPath(new URL("./packages/server/src/platform-bootstrap.ts", import.meta.url)) },
      { find: "@aicr/server", replacement: fileURLToPath(new URL("./packages/server/src/index.ts", import.meta.url)) },
      { find: "@aicr/store", replacement: fileURLToPath(new URL("./packages/store/src/index.ts", import.meta.url)) },
      { find: "@aicr/vcs", replacement: fileURLToPath(new URL("./packages/vcs/src/index.ts", import.meta.url)) },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "plugins/*/*/test/**/*.test.ts"],
    // Live-service suites (redis/pg gated by AICR_REDIS_TEST_URL/AICR_PG_TEST_URL)
    // exceed the 5s default under high worker parallelism on many-core hosts.
    testTimeout: 15000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["packages/*/src/**/*.ts", "plugins/*/*/src/**/*.ts"],
      exclude: ["packages/*/src/index.ts"],
      thresholds: {
        // P6 paradigm modules: 100% statements/branches/functions/lines (spec §8.3).
        "packages/core/src/config-ui-runtime.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
        "packages/core/src/config-ui-spec.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
        "packages/core/src/config-form-state.ts": { statements: 100, branches: 100, functions: 100, lines: 100 },
      },
    },
  },
});