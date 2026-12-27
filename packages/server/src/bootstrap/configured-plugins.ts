import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname } from "node:path";

import { createDiscordIntegration } from "@aicr/plugin-integration-discord";
import { createFeishuIntegration } from "@aicr/plugin-integration-feishu";
import { createGiteaIntegration } from "@aicr/plugin-integration-gitea";
import { createGithubIntegration } from "@aicr/plugin-integration-github";
import { createGitlabIntegration } from "@aicr/plugin-integration-gitlab";
import { createSlackIntegration } from "@aicr/plugin-integration-slack";
import { createTelegramIntegration } from "@aicr/plugin-integration-telegram";
import { createWeComIntegration } from "@aicr/plugin-integration-wecom";
import reviewDiagram from "@aicr/plugin-output-review-diagram";
import { createP4HookTrigger } from "@aicr/plugin-vcs-p4";
import { createSvnHookTrigger } from "@aicr/plugin-vcs-svn";
import type { PluginHost } from "@aicr/plugin-host";
import {
  createSdkError, definePlugin, digestStructured, ErrorCode, Port, SDK_VERSION,
  type ContributionId, type GenerationId, type InstanceId, type WorkspaceId,
} from "@aicr/plugin-sdk";
import type { Feedback } from "@aicr/plugin-sdk/contracts/feedback";
import type { Principal, RequestVerifier, Subscription, Trigger } from "@aicr/plugin-sdk/contracts/ingress";
import type { Delivery } from "@aicr/plugin-sdk/contracts/output";
import { readAndValidateManifestFile, type PluginLockfile } from "@aicr/plugin-sdk/manifest";
import { readConfigSecret, resolveWorkspacePlatformConfig, type PluginPlatformConfig } from "@aicr/runtime";

import type { loadTrustedDeploymentPlugins } from "./plugin-artifacts.js";

const require = createRequire(import.meta.url);
const packages = {
  github: "@aicr/plugin-integration-github",
  gitea: "@aicr/plugin-integration-gitea",
  gitlab: "@aicr/plugin-integration-gitlab",
  wecom: "@aicr/plugin-integration-wecom",
  feishu: "@aicr/plugin-integration-feishu",
  slack: "@aicr/plugin-integration-slack",
  discord: "@aicr/plugin-integration-discord",
  telegram: "@aicr/plugin-integration-telegram",
} as const;

const subscriptionIds: Partial<Record<keyof typeof packages, string>> = {
  wecom: "wecom-ws",
  slack: "slack-socket",
};

interface MountedBundle {
  readonly trigger: Trigger;
  readonly verifier?: RequestVerifier;
  readonly subscription?: Subscription;
  readonly delivery?: Delivery;
  readonly feedback?: Feedback;
}

export interface ConfiguredPluginsResult {
  readonly staged?: GenerationId;
  readonly authorized: ReadonlyMap<string, ReadonlySet<string>>;
  /** Shared multi-workspace ingress routes keyed by `workspaceId/instanceId`. */
  readonly sharedRoutes: ReadonlySet<string>;
}

interface SharedProviderEntry {
  readonly workspaceId: WorkspaceId;
  readonly instanceId: InstanceId;
  readonly repositories: ReadonlySet<string>;
  readonly bundle: MountedBundle;
}

export async function mountConfiguredPlugins(input: {
  readonly host: PluginHost;
  readonly config?: PluginPlatformConfig;
  readonly deployed: Awaited<ReturnType<typeof loadTrustedDeploymentPlugins>>;
  readonly expectedGeneration?: GenerationId;
  readonly stageOnly?: boolean;
  readonly readBody: (id: string) => Buffer | undefined;
}): Promise<ConfiguredPluginsResult> {
  const instances = [...input.deployed.instances];
  const lockEntries = new Map<string, PluginLockfile["plugins"][number]>(input.deployed.entries);
  const authorized = new Map<string, ReadonlySet<string>>();
  const sharedRoutes = new Set<string>();
  const sharedByProvider = new Map<keyof typeof packages, SharedProviderEntry[]>();
  const sharedP4Entries: { readonly workspaceId: WorkspaceId; readonly instanceId: InstanceId; readonly repositories: ReadonlySet<string>; readonly trigger: Trigger }[] = [];

  function registerLock(packageName: string, workspace: string) {
    const packageEntry = require.resolve(packageName);
    const { manifest, digest } = readAndValidateManifestFile(dirname(dirname(packageEntry)));
    const lockKey = `${manifest.id}@${manifest.version}`;
    if (input.deployed.entries.has(lockKey)) {
      throw createSdkError(ErrorCode.Conflict, "errors.deployment_builtin_plugin_duplicate", { args: { lockKey } });
    }
    const prior = lockEntries.get(lockKey);
    const allowedWorkspaces = [...new Set([...(prior?.allowedWorkspaces ?? []), workspace])];
    lockEntries.set(lockKey, {
      pluginId: manifest.id, version: manifest.version, digest, trust: "in_process",
      allowedPermissions: manifest.permissions, allowedWorkspaces, allowedDestinations: [],
    });
    return { manifest, digest };
  }

  for (const [workspace, workspaceConfig] of Object.entries(input.config?.plugin_platform.workspaces ?? {})) {
    const workspaceId = workspace as WorkspaceId;
    if (workspaceConfig.outputs?.channels.some((channel) => channel.enabled && !channel.binding && channel.diagram?.mode !== "off" &&
        channel.plugin_id.startsWith("@aicr/plugin-integration-"))) {
      const { manifest, digest } = registerLock("@aicr/plugin-output-review-diagram", workspace);
      instances.push({ workspaceId, instanceId: "review-diagram" as InstanceId, manifest, digest, config: {}, plugin: reviewDiagram,
        installationId: digestStructured(["builtin", workspace, manifest.id, manifest.version]) });
    }
    const receiverIds = input.config && resolveWorkspacePlatformConfig(input.config, workspace).feedback.application_ids;
    for (const config of workspaceConfig.webhooks ?? []) {
      const instanceId = `${config.provider}-webhook` as InstanceId;
      const key = `${workspaceId}/${instanceId}`;
      if (authorized.has(key)) throw createSdkError(ErrorCode.Conflict, "errors.webhook_binding_duplicate", { args: { workspace, provider: config.provider } });
      const secret = readConfigSecret(input.config, config.secret_env)?.trim();
      if (!secret) throw createSdkError(ErrorCode.Denied, "errors.webhook_secret_missing", { args: { workspace, provider: config.provider } });
      const path = `/webhooks/${encodeURIComponent(workspace)}/${config.provider}`;
      const encryptKey = config.encrypt_key_env ? readConfigSecret(input.config, config.encrypt_key_env)?.trim() : undefined;
      if (config.encrypt_key_env && !encryptKey) throw createSdkError(ErrorCode.Denied, "errors.webhook_secret_missing");
      const receiverId = receiverIds?.[config.provider];
      const common = { webhookSecret: secret, defaultWorkspaceId: workspace, readEnvelopeBody: input.readBody };
      const bundle: MountedBundle = {
        github: () => createGithubIntegration({ ...common, webhookPath: path }),
        gitea: () => createGiteaIntegration({ ...common, giteaWebhookPath: path, forgejoWebhookPath: `${path}/forgejo` }),
        gitlab: () => createGitlabIntegration({ ...common, webhookPath: path,
          ...(secret.startsWith("whsec_") ? { signingToken: secret } : { webhookToken: secret }) }),
        wecom: () => createWeComIntegration({ callbackPath: path, callbackToken: secret, ...(encryptKey ? { encryptKey } : {}), ...(receiverId ? { receiverId } : {}), defaultWorkspaceId: workspace, readEnvelopeBody: input.readBody }),
        feishu: () => createFeishuIntegration({ callbackPath: path, verificationToken: secret, ...(encryptKey ? { encryptKey } : {}), defaultWorkspaceId: workspace, readEnvelopeBody: input.readBody }),
        slack: () => createSlackIntegration({ callbackPath: path, signingSecret: secret, defaultWorkspaceId: workspace, readEnvelopeBody: input.readBody }),
        discord: () => createDiscordIntegration({ callbackPath: path, defaultWorkspaceId: workspace, readEnvelopeBody: input.readBody }),
        telegram: () => createTelegramIntegration({ callbackPath: path, secretToken: secret, defaultWorkspaceId: workspace, readEnvelopeBody: input.readBody }),
      }[config.provider]();
      const { manifest, digest } = registerLock(packages[config.provider], workspace);
      const contributionId = config.provider as ContributionId;
      instances.push({
        workspaceId, instanceId, manifest, digest, config: {},
        plugin: definePlugin({
          async activate(ctx) {
            ctx.provide(Port.Trigger, contributionId, bundle.trigger);
            if (bundle.verifier) ctx.provide(Port.RequestVerifier, contributionId, bundle.verifier);
            if (bundle.subscription) ctx.provide(Port.Subscription, (subscriptionIds[config.provider] ?? config.provider) as ContributionId, bundle.subscription);
            if (bundle.delivery) ctx.provide(Port.Output, contributionId, bundle.delivery);
            if (bundle.feedback) ctx.provide(Port.Feedback, contributionId, bundle.feedback);
          },
        }),
      });
      const repoSet = new Set(config.repositories);
      authorized.set(key, repoSet);
      if (config.provider === "github" || config.provider === "gitea" || config.provider === "gitlab") {
        const list = sharedByProvider.get(config.provider) ?? [];
        list.push({ workspaceId, instanceId, repositories: repoSet, bundle });
        sharedByProvider.set(config.provider, list);
      }
    }

    // Mount VCS HTTP hook triggers automatically for configured SVN / P4 repositories (zero hardcoded server routes).
    const svnRepos = Object.keys(workspaceConfig.svn_repositories ?? {});
    if (svnRepos.length > 0) {
      const instanceId = "svn-hook" as InstanceId;
      const key = `${workspaceId}/${instanceId}`;
      const trigger = createSvnHookTrigger({
        hookPath: `/triggers/${encodeURIComponent(workspace)}/svn`,
        defaultWorkspaceId: workspace,
        readEnvelopeBody: input.readBody,
      });
      const { manifest, digest } = registerLock("@aicr/plugin-vcs-svn", workspace);
      instances.push({
        workspaceId, instanceId, manifest, digest, config: {},
        plugin: definePlugin({
          async activate(ctx) {
            ctx.provide(Port.Trigger, "svn" as ContributionId, trigger);
          },
        }),
      });
      authorized.set(key, new Set(svnRepos));
    }

    const p4Repos = Object.keys(workspaceConfig.p4_repositories ?? {});
    if (p4Repos.length > 0) {
      const instanceId = "p4-hook" as InstanceId;
      const key = `${workspaceId}/${instanceId}`;
      const trigger = createP4HookTrigger({
        hookPath: `/triggers/${encodeURIComponent(workspace)}/p4`,
        defaultWorkspaceId: workspace,
        readEnvelopeBody: input.readBody,
      });
      const { manifest, digest } = registerLock("@aicr/plugin-vcs-p4", workspace);
      instances.push({
        workspaceId, instanceId, manifest, digest, config: {},
        plugin: definePlugin({
          async activate(ctx) {
            ctx.provide(Port.Trigger, "p4" as ContributionId, trigger);
          },
        }),
      });
      const p4Set = new Set(p4Repos);
      authorized.set(key, p4Set);
      sharedP4Entries.push({ workspaceId, instanceId, repositories: p4Set, trigger });
    }
  }

  // Mount shared provider-level webhook endpoints (`/webhooks/<provider>`) so multi-repo
  // apps (e.g., a single GitHub App or Gitea installation) route each verified delivery to
  // the exact authorized workspace matching `repositoryId` without server-level hardcoding.
  const sharedWorkspace = "default" as WorkspaceId;
  for (const [provider, entries] of sharedByProvider) {
    const sharedInstanceId = `shared-${provider}-webhook` as InstanceId;
    const sharedKey = `${sharedWorkspace}/${sharedInstanceId}`;
    const sharedPath = `/webhooks/${provider}`;
    const { manifest, digest } = registerLock(packages[provider], sharedWorkspace);
    const contributionId = provider as ContributionId;
    const sharedVerifier: RequestVerifier = {
      async verifyRaw(req, call) {
        const matched: string[] = [];
        let primaryPrincipal: Principal | undefined;
        let lastErr: unknown;
        for (const entry of entries) {
          const verifyRaw = entry.bundle.verifier?.verifyRaw;
          if (!verifyRaw) continue;
          try {
            const p = await verifyRaw(req, call);
            primaryPrincipal ??= p;
            matched.push(entry.workspaceId);
          } catch (err) {
            lastErr = err;
          }
        }
        if (!primaryPrincipal || matched.length === 0) {
          throw lastErr instanceof Error ? lastErr : createSdkError(ErrorCode.Denied, "errors.webhook_signature_invalid");
        }
        return {
          ...primaryPrincipal,
          scopes: [...primaryPrincipal.scopes, ...matched.map((ws) => `verified_ws:${ws}`)],
        };
      },
      async replayKey(envelope, call) {
        const first = entries.find((e) => e.bundle.verifier)?.bundle.verifier;
        return first ? first.replayKey(envelope, call) : { key: `${provider}:${envelope.bodyRef.digest}`, expiresAt: Date.now() + 86_400_000 };
      },
    };
    const sharedTrigger: Trigger = {
      async routes(call) {
        const baseRoutes = await entries[0]!.bundle.trigger.routes(call);
        return baseRoutes.map((route, idx) => ({
          ...route,
          path: idx === 0 ? sharedPath : `${sharedPath}/forgejo`,
        }));
      },
      async normalize(normInput, call) {
        const verifiedWorkspaces = new Set(
          normInput.principal.scopes
            .filter((s) => s.startsWith("verified_ws:"))
            .map((s) => s.slice("verified_ws:".length)),
        );
        const rawIntents = await entries[0]!.bundle.trigger.normalize(normInput, call);
        const routed = [];
        for (const intent of rawIntents) {
          const match = entries.find(
            (e) => verifiedWorkspaces.has(e.workspaceId) && e.repositories.has(intent.repositoryId),
          );
          if (!match) {
            throw createSdkError(ErrorCode.Denied, "errors.webhook_repository_not_authorized", {
              args: { repositoryId: intent.repositoryId },
            });
          }
          routed.push({ ...intent, workspaceId: match.workspaceId, sourceInstanceId: match.instanceId });
        }
        return routed;
      },
      ack: (ackIn, call) => entries[0]!.bundle.trigger.ack(ackIn, call),
    };
    instances.push({
      workspaceId: sharedWorkspace,
      instanceId: sharedInstanceId,
      manifest,
      digest,
      config: {},
      plugin: definePlugin({
        async activate(ctx) {
          ctx.provide(Port.Trigger, contributionId, sharedTrigger);
          ctx.provide(Port.RequestVerifier, contributionId, sharedVerifier);
        },
      }),
    });
    sharedRoutes.add(sharedKey);
  }

  if (sharedP4Entries.length > 0) {
    const sharedInstanceId = "shared-p4-hook" as InstanceId;
    const sharedKey = `${sharedWorkspace}/${sharedInstanceId}`;
    const { manifest, digest } = registerLock("@aicr/plugin-vcs-p4", sharedWorkspace);
    const defaultP4Trigger = createP4HookTrigger({
      defaultWorkspaceId: sharedWorkspace,
      readEnvelopeBody: input.readBody,
    });
    const sharedTrigger: Trigger = {
      routes: (call) => defaultP4Trigger.routes(call),
      async normalize(normInput, call) {
        const rawIntents = await defaultP4Trigger.normalize(normInput, call);
        return rawIntents.map((intent) => {
          const match =
            sharedP4Entries.find((e) => e.repositories.has(intent.repositoryId)) ??
            (sharedP4Entries.length === 1 ? sharedP4Entries[0] : undefined);
          if (!match) {
            throw createSdkError(ErrorCode.Denied, "errors.webhook_repository_not_authorized", {
              args: { repositoryId: intent.repositoryId },
            });
          }
          return { ...intent, workspaceId: match.workspaceId, sourceInstanceId: match.instanceId };
        });
      },
      ack: (ackIn, call) => defaultP4Trigger.ack(ackIn, call),
    };
    instances.push({
      workspaceId: sharedWorkspace,
      instanceId: sharedInstanceId,
      manifest,
      digest,
      config: {},
      plugin: definePlugin({
        async activate(ctx) {
          ctx.provide(Port.Trigger, "p4" as ContributionId, sharedTrigger);
        },
      }),
    });
    sharedRoutes.add(sharedKey);
  }

  if (instances.length || input.expectedGeneration) {
    const recipe = instances.map(({ workspaceId, instanceId, digest, config, installationId }) =>
      [workspaceId, instanceId, digest, config, installationId ?? null] as const)
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const name = `configured-${digestStructured({ recipe, lock: [...lockEntries].sort(([a], [b]) => a.localeCompare(b)) })}` as GenerationId;
    const generation = input.stageOnly || input.host.getGenerationState(name) === "disposed" ? `${name}-${randomUUID()}` as GenerationId : name;
    if (input.host.getGenerationState(generation) !== "ready") {
      await input.host.stage({ generation, lockfile: { lockVersion: 1, sdkVersion: SDK_VERSION, plugins: [...lockEntries.values()] }, instances });
    }
    if (input.stageOnly) return { authorized, sharedRoutes, staged: generation };
    await input.host.publish({ generation, expectedGeneration: input.expectedGeneration ?? null });
  }
  return { authorized, sharedRoutes };
}
