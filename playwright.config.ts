import { defineConfig, devices } from "@playwright/test";

/**
 * P6 browser gate (design contract D10). Drives the real dashboard served by
 * the CLI (`node packages/cli/dist/index.js serve`) against a throwaway SQLite
 * config store. Requires `pnpm build` first and a one-time
 * `pnpm exec playwright install chromium`.
 */
export default defineConfig({
  testDir: "./tests/browser",
  outputDir: "./build/tmp/browser-results",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:18080",
    locale: "en-US",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    // Both projects share one stateful fixture namespace, so entity-writing
    // Review fixtures distinguish the project in their event and target IDs.
    // The config lifecycle still runs once in the desktop project.
    {
      name: "narrow",
      grep: /narrow viewport|opens execution details|localized follow-up|confirmed skill|uninstalls an approved trigger|all 11 admin tabs|login gate/u,
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 } },
    },
  ],
  webServer: {
    command: "node tests/browser/start-fixture.mjs",
    url: "http://127.0.0.1:18080/healthz",
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
