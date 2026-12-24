/**
 * Playwright webServer bootstrap for the new AICR Plugin Platform CLI.
 * Launches `node packages/cli/dist/index.js serve` against an isolated temp SQLite DB
 * and `example/config.plugin-platform.yaml` on 127.0.0.1:18080.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const dataDir = resolve("build/tmp/playwright-platform-data");
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const child = spawn(
  process.execPath,
  [
    resolve("packages/cli/dist/index.js"),
    "serve",
    "--config",
    resolve("example/config.plugin-platform.yaml"),
    "--data-dir",
    dataDir,
    "--host",
    "127.0.0.1",
    "--port",
    "18080",
    "--admin-token",
    "tok_pw_plugin_platform_admin",
    "--api-token",
    "tok_pw_plugin_platform_api",
  ],
  { stdio: "inherit", windowsHide: true },
);

const shutdown = () => {
  if (child.exitCode === null) child.kill("SIGTERM");
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
child.on("exit", (code) => {
  process.exit(code ?? 0);
});
