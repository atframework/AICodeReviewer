#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { hashApiToken, hashPassword } from "@aicr/plugin-auth-local";
import { loadPluginPlatformConfig } from "@aicr/runtime";

import { createPluginPlatformServer } from "./bootstrap/platform-bootstrap.js";

/**
 * Standalone executable entrypoint for the new AICodeReviewer Plugin Platform (P13).
 *
 * Example:
 *   node packages/server/dist/platform-main.js \
 *     --config example/config.plugin-platform.yaml \
 *     --data-dir build/tmp/platform-data \
 *     --port 8080
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      "data-dir": { type: "string", default: "build/tmp/plugin-platform-data" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8080" },
      "model-base-url": { type: "string", default: "http://127.0.0.1:11434/v1" },
      "admin-token": { type: "string", default: "" },
      "api-token": { type: "string", default: "" },
    },
    strict: true,
  });

  const dataDir = resolve(values["data-dir"]);
  mkdirSync(dataDir, { recursive: true });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port: ${values.port}`);
  }

  const adminToken = values["admin-token"] || process.env["AICR_PLATFORM_ADMIN_TOKEN"] || process.env["AICR_ADMIN_PASSWORD"] || "";
  const apiToken = values["api-token"] || process.env["AICR_PLATFORM_API_TOKEN"] || process.env["AICR_API_KEY"] || "";
  const configPath = values.config ? resolve(values.config) : undefined;
  const platformConfig = configPath ? await loadPluginPlatformConfig(configPath) : undefined;
  const workspaces = [...new Set(["default", ...Object.keys(platformConfig?.plugin_platform.workspaces ?? {})])];
  const adminUser = process.env["AICR_ADMIN_USERNAME"]?.trim();
  const adminPasswordHash = process.env["AICR_ADMIN_PASSWORD_HASH"]?.trim()
    || (process.env["AICR_ADMIN_PASSWORD"] ? hashPassword(process.env["AICR_ADMIN_PASSWORD"]) : "");
  const users = adminUser && adminPasswordHash
    ? [{ username: adminUser, passwordHash: adminPasswordHash, role: "platform_admin" as const, workspaces }]
    : [];
  const apiTokens = [
    ...(adminToken
      ? [
          {
            tokenId: "platform-admin",
            tokenSha256: hashApiToken(adminToken),
            audience: "admin-api",
            workspaces,
            scopes: ["platform_admin", "workspace_admin", "review:read"],
          },
        ]
      : []),
    ...(apiToken
      ? [
          {
            tokenId: "platform-api",
            tokenSha256: hashApiToken(apiToken),
            audience: "machine-api",
            workspaces,
            scopes: ["review:create", "review:read", "review:cancel"],
          },
        ]
      : []),
  ];

  const handle = await createPluginPlatformServer({
    dataDir,
    ...(configPath ? { configPath } : {}),
    ...(platformConfig ? { platformConfig } : {}),
    auth: { users, apiTokens },
    modelEndpoint: {
      baseUrl: values["model-base-url"],
      apiKey: process.env["AICR_MODEL_API_KEY"] ?? "unconfigured",
    },
    host: values.host,
    port,
  });

  process.stdout.write(
    `${JSON.stringify({
      event: "platform_ready",
      url: handle.url,
      port: handle.port,
      schemaVersion: handle.schemaVersion,
      configLoaded: handle.platformConfig !== undefined,
      workspaces: handle.platformConfig ? Object.keys(handle.platformConfig.plugin_platform.workspaces) : [],
    })}\n`,
  );

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await handle.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err: unknown) => {
  process.stderr.write(`platform-main failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
