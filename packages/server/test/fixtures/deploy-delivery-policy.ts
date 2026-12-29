import { copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readPluginArtifact } from "@aicr/plugin-host";
import { SDK_VERSION, type HookOperation } from "@aicr/plugin-sdk";

export const operations = [
  "result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile",
] as const satisfies readonly HookOperation[];
export const policyId = "fixture.delivery-policy";

export function deployPolicy(dir: string, allowedWorkspaces: string[]) {
  const staging = join(dir, "policy");
  const artifacts = join(dir, "plugin-artifacts");
  mkdirSync(staging);
  mkdirSync(artifacts);
  const permissions = ["review.limit", "review.observe"];
  writeFileSync(join(staging, "aicr.plugin.json"), JSON.stringify({
    id: policyId, version: "1.0.0", sdk: "^" + SDK_VERSION, wire: [1], entry: "./entry.mjs", permissions,
    hooks: operations.flatMap((operation) => ["before", "after"].map((phase) => ({
      operation, phase, required: phase === "before", permissions: [phase === "before" ? "review.limit" : "review.observe"],
    }))),
  }));
  copyFileSync(new URL("./result-delivery-hooks-policy.mjs", import.meta.url), join(staging, "entry.mjs"));
  const { digest } = readPluginArtifact(staging);
  // Windows can still hold the freshly read directory open. The fixture
  // only starts its host after publishing the lock, so copying is safe here.
  cpSync(staging, join(artifacts, digest.slice("sha256:".length)), { recursive: true, force: false, errorOnExist: true });
  writeFileSync(join(dir, "plugins.lock.json"), JSON.stringify({ lockVersion: 1, sdkVersion: SDK_VERSION, plugins: [{
    pluginId: policyId, version: "1.0.0", digest, trust: "in_process", allowedPermissions: permissions, allowedWorkspaces,
  }] }));
  writeFileSync(join(dir, "events.ndjson"), "");
}
