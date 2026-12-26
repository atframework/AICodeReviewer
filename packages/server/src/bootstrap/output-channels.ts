import { resolve } from "node:path";

import { discordIncomingWebhook } from "@aicr/plugin-integration-discord";
import { feishuIncomingWebhook } from "@aicr/plugin-integration-feishu";
import { renderGiteaReviewComment } from "@aicr/plugin-integration-gitea";
import { decodePrivateKey, GithubAppTokenService, renderGithubReviewComment } from "@aicr/plugin-integration-github";
import { renderGitlabReviewNote } from "@aicr/plugin-integration-gitlab";
import { slackIncomingWebhook } from "@aicr/plugin-integration-slack";
import { telegramBotOutput } from "@aicr/plugin-integration-telegram";
import { wecomIncomingWebhook } from "@aicr/plugin-integration-wecom";
import type { PluginHost, PluginInstanceSpec } from "@aicr/plugin-host";
import { createHttpDelivery } from "@aicr/plugin-output-http";
import { renderImSummaryMessage } from "@aicr/plugin-output-im-render";
import { createControlledScriptDelivery } from "@aicr/plugin-output-script";
import { createSdkError, digestStructured, ErrorCode, type BindingId, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import type { Delivery, DeliveryNotice } from "@aicr/plugin-sdk/contracts/output";
import type { PluginLockEntry } from "@aicr/plugin-sdk/manifest";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import {
  reconcileManagedFindings,
  type ManagedFindingLedgerEntry,
  type ReviewOutputTarget,
  type ReviewPipelineOptions,
  type ReviewReportRecord,
} from "@aicr/review";
import { createRestrictedEgress, IM_WEBHOOK_OUTPUT_PLUGIN, readConfigSecret, redactSecrets, resolveWorkspacePlatformConfig, type ApprovedDestination, type PluginPlatformConfig,
  type RestrictedEgressOptions } from "@aicr/runtime";

import { mountHostedOutput } from "./hosted-output.js";
import { feedbackRepository } from "./feedback-repositories.js";

type CommentKind = NonNullable<ReviewOutputTarget["commentTargetKind"]>;
type Channel = { readonly target: ReviewOutputTarget } & (
  | { readonly plugin: Delivery }
  | { readonly hosted: () => ReturnType<typeof mountHostedOutput> | undefined }
  | { readonly forWebhook: (repository: string) => Delivery }
  | { readonly repository: string; readonly forManagedIssue: () => Delivery }
  | { readonly repository: string; readonly forComment: (targetId: string, kind: CommentKind | undefined) => Delivery }
);

const MANAGED_ISSUE_LEDGER_COLLECTION = "output_managed_issue_ledger";

interface ManagedIssueLedgerRecord {
  readonly scopeKey: string;
  readonly entries: readonly ManagedFindingLedgerEntry[];
  readonly remoteIssueRef?: string;
  readonly state: "open" | "closed";
  readonly updatedAt: number;
}

const forgeIssueComment = (repository: string, targetId: string) => `repos/${repository.split("/").map(encodeURIComponent).join("/")}/issues/${targetId}/comments`;
const forgeIssueCreate = (repository: string) => `repos/${repository.split("/").map(encodeURIComponent).join("/")}/issues`;
const commentFormats = {
  "@aicr/plugin-integration-github": { render: renderGithubReviewComment, authorization: "Bearer", accept: "application/vnd.github+json",
    maxRepositorySegments: 2, path: forgeIssueComment, issuePath: forgeIssueCreate },
  "@aicr/plugin-integration-gitea": { render: renderGiteaReviewComment, authorization: "token", accept: "application/json",
    maxRepositorySegments: 2, path: forgeIssueComment, issuePath: forgeIssueCreate },
  "@aicr/plugin-integration-gitlab": { render: renderGitlabReviewNote, authorization: "private-token", accept: "application/json",
    path(repository: string, targetId: string, kind?: CommentKind) {
      if (!kind) throw createSdkError(ErrorCode.InvalidContract, "errors.output_comment_target_invalid");
      return `projects/${encodeURIComponent(repository)}/${kind === "pull_request" ? "merge_requests" : "issues"}/${targetId}/notes`;
    },
    issuePath(repository: string) {
      return `projects/${encodeURIComponent(repository)}/issues`;
    } },
} as const;
const isCommentTarget = (target: string) => /^[1-9][0-9]{0,14}$/u.test(target);
const webhookFormats = new Map<string, {
  readonly payload: (text: string, notice?: DeliveryNotice) => Record<string, unknown>;
  readonly confirm: NonNullable<RestrictedEgressOptions["confirmResponse"]>;
}>([
  [IM_WEBHOOK_OUTPUT_PLUGIN.Slack, slackIncomingWebhook],
  [IM_WEBHOOK_OUTPUT_PLUGIN.Discord, discordIncomingWebhook],
  [IM_WEBHOOK_OUTPUT_PLUGIN.Feishu, feishuIncomingWebhook],
  [IM_WEBHOOK_OUTPUT_PLUGIN.WeCom, wecomIncomingWebhook],
]);

function resolveTarget(entry: Channel, intent: ReviewIntent): ReviewOutputTarget | undefined {
  if ("plugin" in entry) return entry.target;
  if ("hosted" in entry) {
    const hosted = entry.hosted();
    return hosted?.resolve() ? { ...entry.target, binding: digestStructured([entry.target.binding, hosted.revision]) } : undefined;
  }
  // The host supplies the admitted repository, not the caller's requested output fields.
  if ("forWebhook" in entry) return { ...entry.target, externalId: intent.repositoryId };
  if ("forManagedIssue" in entry) {
    return intent.repositoryId === entry.repository ? { ...entry.target, externalId: entry.repository } : undefined;
  }
  if (intent.repositoryId !== entry.repository || (intent.targetKind !== "pull_request" && intent.targetKind !== "issue") ||
      !isCommentTarget(intent.targetId)) return undefined;
  return { ...entry.target, externalId: intent.targetId, commentTargetKind: intent.targetKind };
}

export function configureOutputChannels(input: {
  readonly config?: PluginPlatformConfig;
  readonly configDir: string;
  readonly stateStore: StateStore;
  readonly host: PluginHost;
  readonly assertInstalled: (installationId: string, call: Call) => Promise<unknown>;
  readonly readReport: (resultRef: string, call: Call) => Promise<ReviewReportRecord>;
  readonly injectedDestination?: ApprovedDestination;
  readonly now: () => number;
}) {
  const workspaces = new Map<string, Map<string, Channel>>();
  const feedbackRepositories = new Map<string, ReturnType<typeof feedbackRepository>[]>();
  type Installed = PluginInstanceSpec & { readonly installationId: string };
  const hostedChannels: ((instances: readonly Installed[], lock: ReadonlyMap<string, PluginLockEntry>) => ReturnType<typeof mountHostedOutput>)[] = [];
  const payload = async (resultRef: string, call: Call) => JSON.stringify(await input.readReport(resultRef, call));

  // Both the feedback lookup and the managed issue ledger use these stable IDs.
  function reportNotice(report: ReviewReportRecord, workspaceUid: string, locale: "zh-CN" | "en") {
    const publicBaseUrl = input.config?.plugin_platform.admin?.public_base_url;
    return {
      workspaceUid, locale, runId: report.runId, reportId: report.reportId,
      ...(publicBaseUrl ? { publicBaseUrl } : {}),
      findings: report.findings.map((finding) => ({
        ...finding, fingerprint: digestStructured({ file: finding.file, line: finding.line, title: finding.title }).slice(0, 16),
      })),
    } satisfies DeliveryNotice;
  }

  function restricted(destination: ApprovedDestination, workspace?: string, tokenEnv?: string, options?: {
    readonly renderPayload: typeof payload;
    readonly resolveToken?: () => Promise<string>;
    readonly authorization?: "Bearer" | "token" | "private-token";
    readonly accept?: string;
    readonly confirmResponse?: NonNullable<RestrictedEgressOptions["confirmResponse"]>;
    readonly signPayload?: NonNullable<RestrictedEgressOptions["signPayload"]>;
    readonly assertCurrentDestination?: () => void;
  }) {
    return createRestrictedEgress({
      destinations: new Map([[destination.id, destination]]),
      checkAuthorized(call) {
        if (workspace !== undefined && call.scope.workspaceUid !== workspace) {
          throw createSdkError(ErrorCode.Denied, "errors.output_workspace_denied");
        }
        options?.assertCurrentDestination?.();
      },
      async resolveCredential(): Promise<Record<string, string>> {
        let token: string | undefined;
        if (options?.resolveToken) {
          token = await options.resolveToken();
        } else if (tokenEnv) {
          token = readConfigSecret(input.config, tokenEnv)?.trim();
        } else {
          return {};
        }
        if (!token) throw createSdkError(ErrorCode.Denied, "errors.output_credential_missing");
        const accept: Record<string, string> = options?.accept ? { accept: options.accept } : {};
        if (options?.authorization === "private-token") return { "private-token": token, ...accept };
        return { authorization: `${options?.authorization ?? "Bearer"} ${token}`, ...accept };
      },
      renderPayload: ({ resultRef }, call) => (options?.renderPayload ?? payload)(resultRef, call),
      ...(options?.confirmResponse ? { confirmResponse: options.confirmResponse } : {}),
      ...(options?.signPayload ? { signPayload: options.signPayload } : {}),
      stateStore: input.stateStore,
      now: input.now,
    }, destination.id);
  }

  function http(destination: ApprovedDestination, workspace?: string, tokenEnv?: string, options?: Parameters<typeof restricted>[3]) {
    return createHttpDelivery({ destination: destination.id, credential: (tokenEnv ?? "no-credential") as BindingId,
      method: "POST", template: "review-report" as BindingId }, restricted(destination, workspace, tokenEnv, options));
  }

  for (const [workspace, config] of Object.entries(input.config?.plugin_platform.workspaces ?? {})) {
    const channels = new Map<string, Channel>();
    const feedback = input.config ? resolveWorkspacePlatformConfig(input.config, workspace).feedback : undefined;
    for (const channel of config.outputs?.channels ?? []) {
      if (!channel.enabled) continue;
      if (channels.has(channel.id)) throw createSdkError(ErrorCode.Conflict, "errors.output_binding_duplicate", { args: { workspace, id: channel.id } });
      const provider = channel.plugin_id.replace(/^@aicr\/plugin-integration-/u, "");
      const tenant = provider === "feishu" || provider === "wecom" ? feedback?.tenant_ids?.[provider] : undefined;
      // Reusing an application in a different tenant must not validate an
      // earlier delivery, even if its chat and remote message IDs collide.
      const binding = digestStructured([workspace, channel, ...(tenant ? [tenant] : [])]);
      const id = channel.id;
      const application = feedback?.application_ids?.[provider];
      const target = {
        destination: id, channel: channel.plugin_id, externalId: id, binding,
        ...(application ? { feedbackAppDigest: digestStructured(application) } : {}),
        ...(channel.no_problem_policy === "skip" ? { skipWithoutFindings: true } : {}),
      };
      const webhook = channel.plugin_id === IM_WEBHOOK_OUTPUT_PLUGIN.Telegram && channel.telegram_chat_id
        ? telegramBotOutput(channel.telegram_chat_id) : webhookFormats.get(channel.plugin_id);
      if (webhook && channel.webhook_url_env) {
        const environment = channel.webhook_url_env;
        const configured = readConfigSecret(input.config, environment)?.trim();
        const signingEnv = channel.webhook_signing_secret_env;
        const signingSecret = signingEnv ? readConfigSecret(input.config, signingEnv)?.trim() : undefined;
        if (!configured || (signingEnv && !signingSecret)) {
          throw createSdkError(ErrorCode.Denied, "errors.output_credential_missing", { args: { workspace, id } });
        }
        if (!URL.canParse(configured)) throw createSdkError(ErrorCode.InvalidContract, "errors.egress_invalid_url", { args: { destination: id } });
        const url = new URL(configured);
        const local = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
        if (url.protocol !== "https:" && !(local && channel.allow_private_network && url.protocol === "http:")) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.egress_invalid_url", { args: { destination: id } });
        }
        if (channel.plugin_id === IM_WEBHOOK_OUTPUT_PLUGIN.Discord) url.searchParams.set("wait", "true");
        if (channel.telegram_chat_id && (!url.pathname.endsWith("/sendMessage") || url.search)) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.egress_invalid_url", { args: { destination: id } });
        }
        const webhookBinding = digestStructured(signingSecret ? [binding, url.href, signingSecret] : [binding, url.href]);
        const destination = httpDestination(url.href, webhookBinding);
        const locale = config.language ?? input.config?.plugin_platform.defaults.language ?? "zh-CN";
        channels.set(id, { target: { ...target, binding: webhookBinding }, forWebhook(repository) {
          return http(destination, workspace, undefined, {
            assertCurrentDestination() {
              if (readConfigSecret(input.config, environment)?.trim() !== configured ||
                  (signingEnv && readConfigSecret(input.config, signingEnv)?.trim() !== signingSecret)) {
                throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
              }
            },
            confirmResponse: webhook.confirm,
            ...(signingSecret ? { signPayload: (body: string) => feishuIncomingWebhook.sign(body, signingSecret, input.now()) } : {}),
            async renderPayload(resultRef, call) {
              const report = await input.readReport(resultRef, call);
              const text = renderImSummaryMessage({
                locale, repo: redactSecrets(repository).redacted, revision: report.revision,
                findingCount: report.findings.length, incomplete: !!report.uncoveredNodes?.length, summary: redactSecrets(report.summary).redacted,
              });
              return JSON.stringify(webhook.payload(text, reportNotice(report, workspace, locale)));
            },
          });
        } });
        continue;
      }
      if (channel.binding && channel.endpoint) {
        const selection = channel.binding;
        const destination = httpDestination(channel.endpoint);
        let hosted: ReturnType<typeof mountHostedOutput> | undefined;
        hostedChannels.push((instances, lock) => {
          const installation = instances.find((spec) => spec.workspaceId === workspace && spec.instanceId === selection.instance_id &&
            spec.manifest.id === channel.plugin_id);
          const approval = installation && lock.get(`${installation.manifest.id}@${installation.manifest.version}`);
          if (!installation || !approval) throw createSdkError(ErrorCode.Denied, "errors.output_hosted_binding_not_approved", { args: { workspace, id } });
          hosted = mountHostedOutput({ host: input.host, installation, approval, channel: id, contribution: selection.contribution_id,
            destination: destination.id, egress: restricted(destination, workspace, channel.token_env), assertInstalled: input.assertInstalled,
            timeoutMs: Math.min(destination.timeoutMs ?? 15_000, 55_000), now: input.now });
          return hosted;
        });
        channels.set(id, { target, hosted: () => hosted });
        continue;
      }
      const format = Object.hasOwn(commentFormats, channel.plugin_id)
        ? commentFormats[channel.plugin_id as keyof typeof commentFormats] : undefined;
      const usesGithubApp = channel.plugin_id === "@aicr/plugin-integration-github" && Boolean(channel.app_id && channel.private_key_env);
      if (format && channel.repository_id && channel.endpoint && (channel.token_env || usesGithubApp)) {
        const endpoint = new URL(channel.endpoint);
        const repository = channel.repository_id;
        const parts = repository.split("/");
        const local = endpoint.hostname === "127.0.0.1" || endpoint.hostname === "[::1]";
        if ((endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && local && channel.allow_private_network)) ||
            endpoint.username || endpoint.password || endpoint.search || endpoint.hash || parts.some((part) => part === "." || part === "..") ||
            ("maxRepositorySegments" in format && parts.length > format.maxRepositorySegments) ||
            (channel.reconcile_enabled && (!channel.status_endpoint || new URL(channel.status_endpoint).origin !== endpoint.origin))) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.egress_invalid_url", { args: { destination: id } });
        }
        let githubAppService: GithubAppTokenService | undefined;
        const resolveGithubAppToken = usesGithubApp
          ? async () => {
              const rawKey = readConfigSecret(input.config, channel.private_key_env!)?.trim();
              if (!rawKey) throw createSdkError(ErrorCode.Denied, "errors.output_credential_missing", { args: { workspace, id } });
              githubAppService ??= new GithubAppTokenService({
                appId: channel.app_id!,
                privateKey: decodePrivateKey(rawKey),
                baseUrl: endpoint.href,
              });
              const [owner, repoName] = parts;
              if (!owner || !repoName) throw createSdkError(ErrorCode.InvalidContract, "errors.egress_invalid_url", { args: { destination: id } });
              return githubAppService.getInstallationTokenForRepo(owner, repoName);
            }
          : undefined;
        const credentialName = channel.token_env ?? `github-app:${channel.app_id}`;
        const repositories = feedbackRepositories.get(workspace) ?? [];
        repositories.push(feedbackRepository({
          workspace, provider, repositoryId: repository,
          endpoint, allowPrivateNetwork: channel.allow_private_network,
          async credential(): Promise<Record<string, string>> {
            const token = resolveGithubAppToken ? await resolveGithubAppToken() : readConfigSecret(input.config, channel.token_env!)?.trim();
            if (!token) throw createSdkError(ErrorCode.Denied, "errors.output_credential_missing");
            return format.authorization === "private-token" ? { "private-token": token } :
              { authorization: format.authorization + " " + token, accept: format.accept };
          },
        }));
        feedbackRepositories.set(workspace, repositories);
        const locale = config.language ?? input.config?.plugin_platform.defaults.language ?? "zh-CN";
        if (channel.mode === "problem_issue") {
          const scopeKey = `${workspace}:${id}:${repository}`;
          channels.set(id, {
            target,
            repository,
            forManagedIssue() {
              const url = new URL(endpoint);
              const issuePath = format.issuePath(repository);
              url.pathname = `${url.pathname.replace(/\/+$/u, "")}/${issuePath}`;
              return http({
                id: digestStructured([binding, "problem_issue", issuePath]) as BindingId,
                url: url.href,
                allowedMethods: ["POST"],
                allowPrivateNetwork: channel.allow_private_network,
                ...(channel.timeout_ms ? { timeoutMs: channel.timeout_ms } : {}),
                ...(channel.reconcile_enabled && channel.status_endpoint ? { statusUrlTemplate: channel.status_endpoint } : {}),
              }, workspace, credentialName, {
                ...format,
                ...(resolveGithubAppToken ? { resolveToken: resolveGithubAppToken } : {}),
                async renderPayload(resultRef, call) {
                  const report = await input.readReport(resultRef, call);
                  const priorRow = await input.stateStore.read<ManagedIssueLedgerRecord>(
                    { collection: MANAGED_ISSUE_LEDGER_COLLECTION, key: scopeKey },
                    call,
                  );
                  const reconciled = reconcileManagedFindings({
                    previous: priorRow?.value.entries ?? [],
                    current: report.findings.map((finding) => ({
                      fingerprint: digestStructured({ file: finding.file, line: finding.line, title: finding.title }).slice(0, 16),
                      file: finding.file,
                      line: finding.line,
                      severity: finding.severity,
                      title: finding.title,
                    })),
                    revision: report.revision,
                    scopeKey,
                  });
                  const nextState: "open" | "closed" = reconciled.allResolved ? "closed" : "open";
                  await input.stateStore.commit({
                    preconditions: [],
                    mutations: [{
                      op: "put",
                      collection: MANAGED_ISSUE_LEDGER_COLLECTION,
                      key: scopeKey,
                      value: {
                        scopeKey,
                        entries: reconciled.entries,
                        ...(priorRow?.value.remoteIssueRef ? { remoteIssueRef: priorRow.value.remoteIssueRef } : {}),
                        state: nextState,
                        updatedAt: input.now(),
                      } satisfies ManagedIssueLedgerRecord,
                    }],
                  }, call);
                  const rendered = format.render({ ...report, ...reportNotice(report, workspace, locale) });
                  const lifecycleSummary = `opened=${reconciled.opened.length} resolved=${reconciled.resolved.length} reopened=${reconciled.reopened.length} state=${nextState}`;
                  const title = `[AICR] Managed Problem Issue — ${repository} (${report.revision.slice(0, 12)})`;
                  const body = `${rendered}\n\n${lifecycleSummary}\n${reconciled.marker}`;
                  return JSON.stringify(
                    channel.plugin_id === "@aicr/plugin-integration-gitlab"
                      ? { title, description: body, state_event: nextState === "closed" ? "close" : "reopen" }
                      : { title, body, state: nextState },
                  );
                },
              });
            },
          });
          continue;
        }
        channels.set(id, { target, repository, forComment(externalId, kind) {
          if (!isCommentTarget(externalId)) throw createSdkError(ErrorCode.InvalidContract, "errors.output_comment_target_invalid");
          const url = new URL(endpoint);
          const path = format.path(repository, externalId, kind);
          url.pathname = `${url.pathname.replace(/\/+$/u, "")}/${path}`;
          return http({
            id: digestStructured([binding, "maxRepositorySegments" in format ? externalId : path]) as BindingId,
            url: url.href, allowedMethods: ["POST"],
            allowPrivateNetwork: channel.allow_private_network,
            ...(channel.timeout_ms ? { timeoutMs: channel.timeout_ms } : {}),
            ...(channel.reconcile_enabled && channel.status_endpoint ? { statusUrlTemplate: channel.status_endpoint } : {}),
          }, workspace, credentialName, {
            ...format,
            ...(resolveGithubAppToken ? { resolveToken: resolveGithubAppToken } : {}),
            async renderPayload(resultRef, call) {
              const report = await input.readReport(resultRef, call);
              return JSON.stringify({ body: format.render({ ...report, ...reportNotice(report, workspace, locale) }) });
            },
          });
        } });
        continue;
      }
      function httpDestination(endpoint: string, destinationBinding = binding): ApprovedDestination {
        const url = new URL(endpoint);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
          throw createSdkError(ErrorCode.InvalidContract, "errors.egress_invalid_url", { args: { destination: id } });
        }
        return {
          id: destinationBinding as BindingId, url: endpoint, allowedMethods: ["POST"],
          allowPrivateNetwork: channel.allow_private_network,
          ...(channel.timeout_ms ? { timeoutMs: channel.timeout_ms } : {}),
          ...(channel.reconcile_enabled && channel.status_endpoint ? { statusUrlTemplate: channel.status_endpoint } : {}),
        };
      }
      let plugin: Delivery;
      if (channel.plugin_id === "@aicr/plugin-output-http" && channel.endpoint) {
        plugin = http(httpDestination(channel.endpoint), workspace, channel.token_env);
      } else if (channel.plugin_id === "@aicr/plugin-output-script" && channel.script_path && channel.sha256) {
        plugin = createControlledScriptDelivery({
          approvedScripts: new Map([[id, {
            scriptId: id, executable: process.execPath, args: [],
            scriptFilePath: resolve(input.configDir, channel.script_path), expectedSha256: channel.sha256,
            ...(channel.timeout_ms ? { timeoutMs: channel.timeout_ms } : {}),
            ...(channel.reconcile_enabled ? { supportsReconcile: true } : {}),
          }]]),
          resolvePayload: payload,
          now: input.now,
        });
      } else {
        throw createSdkError(ErrorCode.InvalidContract, "errors.output_plugin_not_configured", { args: { workspace, id } });
      }
      channels.set(id, { target, plugin });
    }
    workspaces.set(workspace, channels);
  }

  const injected = input.injectedDestination;
  const injectedPlugin = injected ? http(injected) : undefined;
  const injectedBinding = injected ? digestStructured(injected) : undefined;

  const resolution: Pick<ReviewPipelineOptions, "resolveOutputTargets" | "resolveOutputPlugin"> = {
    resolveOutputTargets(workspaceUid: WorkspaceUid, intent: ReviewIntent, requested?: ReviewOutputTarget) {
      const channels = workspaces.get(workspaceUid);
      if (!requested) return [...(channels?.values() ?? [])].flatMap((entry) => {
        const target = resolveTarget(entry, intent);
        return target ? [target] : [];
      });
      const entry = channels?.get(requested.destination);
      const target = entry ? resolveTarget(entry, intent) : undefined;
      if (target) return [target];
      if (injected && requested.destination === injected.id) {
        return [{ destination: injected.id, channel: "http", externalId: requested.externalId, binding: injectedBinding! }];
      }
      throw createSdkError(ErrorCode.Denied, "errors.output_target_not_authorized");
    },
    resolveOutputPlugin(workspaceUid, target) {
      const entry = workspaces.get(workspaceUid)?.get(target.destination);
      if (entry && "hosted" in entry) {
        const hosted = entry.hosted();
        return hosted && target.binding === digestStructured([entry.target.binding, hosted.revision]) ? hosted.resolve() : undefined;
      }
      if (entry && target.binding === entry.target.binding) {
        if ("plugin" in entry) return entry.plugin;
        if ("forManagedIssue" in entry) return entry.forManagedIssue();
        return "forWebhook" in entry ? entry.forWebhook(target.externalId) : entry.forComment(target.externalId, target.commentTargetKind);
      }
      return target.destination === injected?.id && target.binding === injectedBinding ? injectedPlugin : undefined;
    },
  };
  function currentFeedbackTarget(workspace: WorkspaceUid, destination: string, binding: string) {
    return !!binding && workspaces.get(workspace)?.get(destination)?.target.binding === binding;
  }
  return { resolution, feedbackRepositories, currentFeedbackTarget, mount(instances: readonly Installed[], lock: ReadonlyMap<string, PluginLockEntry>) {
    const mounted = hostedChannels.map((attach) => attach(instances, lock));
    return () => {
      if (mounted.some((channel) => !channel.resolve())) throw createSdkError(ErrorCode.InvalidContract, "errors.output_hosted_contribution_missing");
    };
  } };
}
