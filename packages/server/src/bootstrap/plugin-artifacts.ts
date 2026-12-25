import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { prepareTrustedPlugin, readPluginArtifact, validateArtifactConfig, type PluginInstanceSpec } from "@aicr/plugin-host";
import { createSdkError, ErrorCode, SDK_VERSION } from "@aicr/plugin-sdk";
import { parseLockfile, type PluginLockEntry } from "@aicr/plugin-sdk/manifest";
import type { PluginPlatformConfig } from "@aicr/runtime";

export async function loadTrustedDeploymentPlugins(config: PluginPlatformConfig | undefined, configDir: string,
  loadable: (workspaceId: string, instanceId: string, pluginId: string) => Promise<boolean>) {
  const platform = config?.plugin_platform;
  const configured = Object.entries(platform?.workspaces ?? {}).flatMap(([workspaceId, workspace]) =>
    Object.entries(workspace.plugin_instances ?? {}).map(([instanceId, selection]) => ({ workspaceId, instanceId, selection })));
  const allowed = await Promise.all(configured.map(({ workspaceId, instanceId, selection }) =>
    loadable(workspaceId, instanceId, selection.plugin_id)));
  const selections = configured.filter((_, index) => allowed[index]);
  const entries = new Map<string, PluginLockEntry>();
  const instances: PluginInstanceSpec[] = [];
  if (!platform || !selections.length) return { entries, instances };
  const host = platform.host;
  const deploymentLock = parseLockfile(JSON.parse(readFileSync(resolve(configDir, host.lockfile), "utf8")) as unknown);
  if (deploymentLock.sdkVersion !== SDK_VERSION) throw createSdkError(ErrorCode.VersionMismatch, "errors.deployment_lock_sdk_mismatch");
  const lockEntries = new Map<string, PluginLockEntry>();
  for (const entry of deploymentLock.plugins) {
    const key = `${entry.pluginId}@${entry.version}`;
    if (lockEntries.has(key)) throw createSdkError(ErrorCode.DuplicateRegistration, "errors.plugin_lock_entry_duplicate", { args: { key } });
    lockEntries.set(key, entry);
  }
  const artifacts = new Map<string, ReturnType<typeof readPluginArtifact>>();
  for (const { workspaceId, instanceId, selection } of selections) {
    const key = `${selection.plugin_id}@${selection.version}`;
    const entry = lockEntries.get(key);
    if (!entry || !(entry.allowedWorkspaces.includes(workspaceId) || entry.allowedWorkspaces.includes("*"))) {
      throw createSdkError(ErrorCode.Denied, "errors.deployment_plugin_not_approved", { args: { key, workspaceId, instanceId } });
    }
    const inProcessAllowed = entry.trust === "in_process" && host.allow_in_process_trust.includes("admin_reviewed");
    const isolatedAllowed = entry.trust === "isolated" && host.default_isolated_executor !== "none";
    if (!inProcessAllowed && !isolatedAllowed) {
      throw createSdkError(ErrorCode.Denied, "errors.deployment_plugin_executor_unavailable", { args: { key, workspaceId, instanceId } });
    }
    const digestName = entry.digest.slice("sha256:".length);
    const artifact = artifacts.get(entry.digest) ?? readPluginArtifact(resolve(configDir, host.artifact_dir, digestName));
    if (artifact.digest !== entry.digest || artifact.manifest.id !== entry.pluginId || artifact.manifest.version !== entry.version) {
      throw createSdkError(ErrorCode.VersionMismatch, "errors.plugin_digest_mismatch", { args: { key } });
    }
    artifacts.set(entry.digest, artifact);
    entries.set(key, entry);
    if (entry.trust === "isolated") {
      validateArtifactConfig(artifact, selection.config);
      instances.push({
        workspaceId,
        instanceId,
        manifest: artifact.manifest,
        digest: artifact.digest,
        config: selection.config,
        entryPath: artifact.files.entryPath,
      });
    } else {
      instances.push({
        workspaceId,
        instanceId,
        manifest: artifact.manifest,
        digest: artifact.digest,
        config: selection.config,
        plugin: prepareTrustedPlugin(artifact, selection.config),
      });
    }
  }
  return { entries, instances };
}
