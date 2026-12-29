import { resolve } from "node:path";
import { createHash } from "node:crypto";

import { discordIncomingWebhook } from "@aicr/plugin-integration-discord";
import { confirmFeishuApp, FEISHU_CARD_BYTES, feishuDiagramCard, feishuIncomingWebhook } from "@aicr/plugin-integration-feishu";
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
import { createSdkError, digestStructured, ErrorCode, Port, type BindingId, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import type { ReviewIntent } from "@aicr/plugin-sdk/contracts/ingress";
import { REVIEW_COMMENT_BYTES, type Delivery, type DeliveryNotice } from "@aicr/plugin-sdk/contracts/output";
import type { PluginLockEntry } from "@aicr/plugin-sdk/manifest";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import {
  DIAGRAM_VERSION,
  DIAGRAM_ASSETS,
  withoutLegacyDiagrams,
  type DiagramPolicy,
  reconcileManagedReport,
  reportFindingId,
  type ManagedFindingLedgerEntry,
  type ReviewOutputTarget,
  type ReviewPipelineOptions,
  type ReviewReportRecord,
} from "@aicr/review";
import { createRestrictedEgress, IM_WEBHOOK_OUTPUT_PLUGIN, readConfigSecret, redactSecrets, resolveWorkspacePlatformConfig, type ApprovedDestination, type PluginPlatformConfig,
  type RestrictedEgressOptions } from "@aicr/runtime";

import { mountHostedOutput } from "./hosted-output.js";
import { feedbackRepository } from "./feedback-repositories.js";
import { createFeishuDiagramUpload, feishuAppToken, feishuAuthRoutes } from "./feishu-diagram-upload.js";
import { presentReview, type NoticeExtra } from "./present-review.js";

type CommentKind = NonNullable<ReviewOutputTarget["commentTargetKind"]>;
type Channel = { readonly target: ReviewOutputTarget } & (
  | { readonly plugin: Delivery }
  | { readonly hosted: () => ReturnType<typeof mountHostedOutput> | undefined }
  | { readonly forWebhook: (repository: string, extra?: NoticeExtra) => Delivery; readonly upload?: Delivery;
      readonly rateKey: string; readonly uploadRateKey?: string }
  | { readonly repository: string; readonly forManagedIssue: (extra?: NoticeExtra) => Delivery }
  | { readonly repository: string; readonly forComment: (targetId: string, kind: CommentKind | undefined, extra?: NoticeExtra) => Delivery }
);

function supplemented(body: string, text: string | undefined, budget: number) {
  if (!text) return body;
  const joined = body + "\n\n" + text;
  if (Buffer.byteLength(joined) > budget) throw createSdkError(ErrorCode.Denied, "errors.diagram_budget_exceeded");
  return joined;
}

const MANAGED_ISSUE_LEDGER_COLLECTION = "output_managed_issue_ledger";

interface ManagedIssueLedgerRecord {
  readonly scopeKey: string;
  readonly causeKeys?: true;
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
type WebhookPayload = { text: string | { content: string } } | { content: string | { text: string } };
function webhookText(payload: WebhookPayload) {
  if ("text" in payload) return typeof payload.text === "string" ? payload.text : payload.text.content;
  return typeof payload.content === "string" ? payload.content : payload.content.text;
}
const webhookFormats = new Map<string, {
  readonly maxBodyBytes: number;
  readonly payload: (text: string, notice?: DeliveryNotice) => WebhookPayload;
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
    return intent.repositoryId === entry.repository ? { ...entry.target, externalId: entry.repository, managedIssue: true } : undefined;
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
  readonly transport?: Pick<RestrictedEgressOptions, "fetchImpl" | "dnsLookup">;
  readonly now: () => number;
}) {
  const workspaces = new Map<string, Map<string, Channel>>();
  const feedbackRepositories = new Map<string, ReturnType<typeof feedbackRepository>[]>();
  type Installed = PluginInstanceSpec & { readonly installationId: string };
  const hostedChannels: ((instances: readonly Installed[], lock: ReadonlyMap<string, PluginLockEntry>) => ReturnType<typeof mountHostedOutput>)[] = [];
  const payload = async (resultRef: string, call: Call) => JSON.stringify(await input.readReport(resultRef, call));

  // Notices use the published report IDs. The managed issue ledger tracks causes across reports.
  function reportNotice(report: ReviewReportRecord, workspaceUid: string, locale: "zh-CN" | "en", maxBodyBytes?: number) {
    const publicBaseUrl = input.config?.plugin_platform.admin?.public_base_url;
    return {
      workspaceUid, locale, runId: report.runId, reportId: report.reportId,
      ...(report.uncoveredNodes?.length ? { uncoveredNodes: report.uncoveredNodes } : {}),
      ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
      ...(publicBaseUrl ? { publicBaseUrl } : {}),
      findings: report.findings.map((finding, index) => ({
        ...finding, fingerprint: reportFindingId(report, index),
      })),
    } satisfies DeliveryNotice;
  }

  function restricted(destination: ApprovedDestination, workspace?: string, tokenEnv?: string, options?: {
    readonly maxRequestBytes?: number;
    readonly maxBodyBytes: number;
    readonly renderPayload: RestrictedEgressOptions["renderPayload"];
    readonly resolveToken?: () => Promise<string>;
    readonly resolveCredential?: RestrictedEgressOptions["resolveCredential"];
    readonly authorization?: "Bearer" | "token" | "private-token";
    readonly accept?: string;
    readonly confirmResponse?: NonNullable<RestrictedEgressOptions["confirmResponse"]>;
    readonly signPayload?: NonNullable<RestrictedEgressOptions["signPayload"]>;
    readonly assertCurrentDestination?: () => void;
  }) {
    return createRestrictedEgress({
      ...input.transport,
      destinations: new Map([[destination.id, destination]]),
      ...(options?.maxRequestBytes && { maxRequestBytes: options.maxRequestBytes }),
      checkAuthorized(call) {
        if (workspace !== undefined && call.scope.workspaceUid !== workspace) {
          throw createSdkError(ErrorCode.Denied, "errors.output_workspace_denied");
        }
        options?.assertCurrentDestination?.();
      },
      async resolveCredential(credential, purpose, id, request): Promise<Record<string, string>> {
        if (options?.resolveCredential) return options.resolveCredential(credential, purpose, id, request);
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
      renderPayload: options?.renderPayload ?? (({ resultRef }, call) => payload(resultRef, call)),
      ...(options?.confirmResponse ? { confirmResponse: options.confirmResponse } : {}),
      ...(options?.signPayload ? { signPayload: options.signPayload } : {}),
      stateStore: input.stateStore,
      now: input.now,
    }, destination.id);
  }

  function http(destination: ApprovedDestination, workspace?: string, tokenEnv?: string, options?: Parameters<typeof restricted>[3]) {
    return createHttpDelivery({ destination: destination.id, credential: (tokenEnv ?? "no-credential") as BindingId,
      method: "POST", template: "review-report" as BindingId }, restricted(destination, workspace, tokenEnv, options), options?.maxBodyBytes);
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
      const { diagram: settings, ...endpoint } = channel;
      const binding = digestStructured([workspace, endpoint, ...(tenant ? [tenant] : [])]);
      const isRepository = ["github", "gitea", "gitlab"].includes(provider);
      const supported = isRepository || Object.values(IM_WEBHOOK_OUTPUT_PLUGIN).some((id) => id === channel.plugin_id);
      const upload = settings?.feishu_upload;
      const diagram: DiagramPolicy | undefined = !channel.binding && supported && settings?.mode !== "off" ? {
        mode: settings?.mode ?? "auto", labels: settings?.labels ?? "symbols",
        locale: config.language ?? input.config?.plugin_platform.defaults.language ?? "zh-CN",
        maxMessages: settings?.max_messages ?? (provider === "wecom" ? 2 : 1), version: DIAGRAM_VERSION,
        ...(upload && { uploadBinding: digestStructured([workspace, upload]) }),
      } : undefined;
      const id = channel.id;
      const app = channel.feishu_app;
      const application = feedback?.application_ids?.[provider];
      if (app && ((tenant && tenant !== app.tenant_id) || (application && application !== app.app_id))) {
        throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
      }
      const target = {
        destination: id, channel: channel.plugin_id, externalId: id, binding,
        ...(diagram && { diagram }),
        ...(application ? { feedbackAppDigest: digestStructured(application) } : {}),
        ...(channel.no_problem_policy === "skip" ? { skipWithoutFindings: true } : {}),
      };
      const webhook = channel.plugin_id === IM_WEBHOOK_OUTPUT_PLUGIN.Telegram && channel.telegram_chat_id
        ? telegramBotOutput(channel.telegram_chat_id) : webhookFormats.get(channel.plugin_id);
      if (webhook && (channel.webhook_url_env || app)) {
        const environment = channel.webhook_url_env;
        const configured = app ? "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id"
          : readConfigSecret(input.config, environment!)?.trim();
        const appSecret = app && readConfigSecret(input.config, app.app_secret_env)?.trim();
        if (app && !appSecret) throw createSdkError(ErrorCode.Denied, "errors.output_credential_missing", { args: { workspace, id } });
        function assertDestination() {
          if ((environment && readConfigSecret(input.config, environment)?.trim() !== configured) ||
              (app && readConfigSecret(input.config, app.app_secret_env)?.trim() !== appSecret)) {
            throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
          }
        }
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
        const destination = { ...httpDestination(url.href, webhookBinding), ...(app && { credentialRoutes: feishuAuthRoutes(app.chat_id) }) };
        const locale = config.language ?? input.config?.plugin_platform.defaults.language ?? "zh-CN";
        const uploader = upload && input.config && readConfigSecret(input.config, upload.app_secret_env)?.trim() && (!tenant || tenant === upload.tenant_id)
          ? createFeishuDiagramUpload({
            workspace, appId: upload.app_id, tenantId: upload.tenant_id, scope: upload.scope,
            ...(app && { chatId: app.chat_id }),
            getSecret: () => readConfigSecret(input.config, upload.app_secret_env)?.trim(),
            store: input.stateStore, now: input.now, binding: digestStructured([webhookBinding, diagram?.uploadBinding]),
            ...input.transport,
            assertCurrentDestination: assertDestination,
          }) : undefined;
        channels.set(id, { target: { ...target, binding: webhookBinding }, rateKey: digestStructured(app ? [provider, app.app_id, app.chat_id] : [provider, url.href]),
          ...(uploader && upload && { upload: uploader, uploadRateKey: digestStructured([provider, upload.tenant_id, upload.app_id]) }),
          forWebhook(repository, extra) {
          return http(destination, workspace, undefined, {
            ...(app && appSecret && {
              async resolveCredential(_credential, purpose, targetId, request) {
                if (!request || purpose !== "delivery.send" || targetId !== destination.id) {
                  throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
                }
                try {
                  return { authorization: "Bearer " + await feishuAppToken(request, app.app_id, app.tenant_id, appSecret, app.chat_id) };
                } catch {
                  throw createSdkError(ErrorCode.Denied, "errors.egress_invalid_credential");
                }
              },
            }),
            assertCurrentDestination() {
              assertDestination();
              if (signingEnv && readConfigSecret(input.config, signingEnv)?.trim() !== signingSecret) {
                throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
              }
            },
            confirmResponse(status, response, requestBytes) {
              if (app) return confirmFeishuApp(status, response, app.app_id, app.chat_id);
              const proof = webhook.confirm(status, response, requestBytes);
              if (provider === "feishu" && (!proof || "rejected" in proof || "unverified" in proof)) {
                // Never log the URL, signature, report, or provider's free-form error message.
                console.warn("feishu_webhook_receipt", {
                  status, requestBytes, reasonCode: proof?.reasonCode ?? "response_unverified",
                });
              }
              return proof;
            },
            ...(provider === "feishu" && { maxRequestBytes: FEISHU_CARD_BYTES }),
            ...(provider === "wecom" && { maxRequestBytes: 2_401_024 }),
            maxBodyBytes: webhook.maxBodyBytes,
            ...(signingSecret ? { signPayload: (body: string) => feishuIncomingWebhook.sign(body, signingSecret, input.now()) } : {}),
            async renderPayload({ resultRef, maxBodyBytes }, call) {
              if (extra?.png) {
                if (provider !== "wecom" || extra.png.length > 1_800_000) throw createSdkError(ErrorCode.Denied, "errors.diagram_budget_exceeded");
                const image = { base64: extra.png.toString("base64"), md5: createHash("md5").update(extra.png).digest("hex") };
                return { serializedBody: JSON.stringify({ msgtype: "image", image }), text: "" };
              }
              const report = await input.readReport(resultRef, call);
              const text = renderImSummaryMessage({
                locale, repo: redactSecrets(repository).redacted, revision: report.revision,
                findingCount: report.findings.length, incomplete: !!report.uncoveredNodes?.length,
                summary: redactSecrets(extra ? withoutLegacyDiagrams(report.summary) : report.summary).redacted,
              });
              const message = webhook.payload(text, reportNotice(report, workspace, locale, maxBodyBytes));
              // Append only to the escaped text field, after the mandatory notice has been budgeted.
              const body = supplemented(webhookText(message), extra?.text, Math.min(maxBodyBytes ?? Infinity, webhook.maxBodyBytes));
              extra?.capture?.(webhookText(message));
              const full = extra?.imageKey ? feishuDiagramCard(body, extra.imageKey, extra.alt ?? "AICR") :
                "text" in message ? { ...message, text: typeof message.text === "string" ? body : { ...message.text, content: body } }
                  : { ...message, content: typeof message.content === "string" ? body : { ...message.content, text: body } };
              // App messages use a stringified content field and a fixed chat.
              // The provider's dedup ID must survive a restart of the same dispatch.
              const serializedBody = JSON.stringify(app ? {
                receive_id: app.chat_id,
                uuid: digestStructured([workspace, id, report.reportId, webhookBinding]).slice(0, 48),
                msg_type: "card" in full ? "interactive" : "text",
                content: JSON.stringify("card" in full ? full.card : { text: body }),
              } : full);
              if (provider === "feishu" && Buffer.byteLength(signingSecret
                ? feishuIncomingWebhook.sign(serializedBody, signingSecret, input.now()) : serializedBody) > FEISHU_CARD_BYTES) {
                throw createSdkError(ErrorCode.Denied, "errors.diagram_budget_exceeded");
              }
              return { serializedBody, text: body };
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
            forManagedIssue(extra) {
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
                maxBodyBytes: REVIEW_COMMENT_BYTES,
                ...(resolveGithubAppToken ? { resolveToken: resolveGithubAppToken } : {}),
                async renderPayload({ resultRef, maxBodyBytes }, call) {
                  const report = await input.readReport(resultRef, call);
                  const title = `[AICR] Managed Problem Issue — ${repository} (${report.revision.slice(0, 12)})`;
                  const issueBody = (body: string, state: "open" | "closed") => JSON.stringify(
                    channel.plugin_id === "@aicr/plugin-integration-gitlab"
                      ? { title, description: body, state_event: state === "closed" ? "close" : "reopen" }
                      : { title, body, state },
                  );
                  if (extra?.restore) {
                    // The first prepare already advanced the managed-issue ledger.
                    // Reuse its exact protected footer instead of reconciling twice.
                    const saved = await input.stateStore.read<{ workspaceUid: string; text: string; issueState: "open" | "closed" }>({
                      collection: DIAGRAM_ASSETS, key: extra.restore + ":notice",
                    }, call);
                    const text = saved?.value.text;
                    const state = saved?.value.issueState;
                    if (saved?.value.workspaceUid !== workspace || !text || (state !== "open" && state !== "closed")) {
                      throw createSdkError(ErrorCode.Denied, "errors.diagram_notice_unavailable");
                    }
                    extra.capture?.(text, state);
                    return { text, serializedBody: issueBody(text, state) };
                  }
                  const priorRow = await input.stateStore.read<ManagedIssueLedgerRecord>(
                    { collection: MANAGED_ISSUE_LEDGER_COLLECTION, key: scopeKey },
                    call,
                  );
                  const reconciled = reconcileManagedReport({
                    previous: priorRow?.value.entries ?? [],
                    legacy: !priorRow?.value.causeKeys,
                    findings: report.findings,
                    partial: Boolean(report.skippedReason || report.coverageGaps?.length || report.uncoveredNodes?.length),
                    revision: report.revision,
                    scopeKey,
                  });
                  const nextState: "open" | "closed" = reconciled.allResolved ? "closed" : "open";
                  const lifecycleSummary = `opened=${reconciled.opened.length} resolved=${reconciled.resolved.length} reopened=${reconciled.reopened.length} state=${nextState}`;
                  const tail = `\n\n${lifecycleSummary}\n${reconciled.marker}`;
                  const available = Math.min(maxBodyBytes ?? REVIEW_COMMENT_BYTES, REVIEW_COMMENT_BYTES) - Buffer.byteLength(tail);
                  const main = format.render({ ...report, ...reportNotice(report, workspace, locale, available),
                    ...(extra && { summary: withoutLegacyDiagrams(report.summary) }) });
                  extra?.capture?.(main + tail, nextState);
                  const body = supplemented(main, extra?.text, available) + tail;
                  const key = { collection: MANAGED_ISSUE_LEDGER_COLLECTION, key: scopeKey };
                  const value: ManagedIssueLedgerRecord = {
                    scopeKey, causeKeys: true, entries: reconciled.entries,
                    ...(priorRow?.value.remoteIssueRef ? { remoteIssueRef: priorRow.value.remoteIssueRef } : {}),
                    state: nextState, updatedAt: input.now(),
                  };
                  return {
                    text: body,
                    serializedBody: issueBody(body, nextState),
                    // Do not advance the ledger until the exact prepared intent is recorded.
                    transaction: {
                      preconditions: [{ ...key, expectedVersion: priorRow?.version ?? null }],
                      mutations: [{ ...key, op: "put", value }],
                    },
                  };
                },
              });
            },
          });
          continue;
        }
        channels.set(id, { target, repository, forComment(externalId, kind, extra) {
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
            maxBodyBytes: REVIEW_COMMENT_BYTES,
            ...(resolveGithubAppToken ? { resolveToken: resolveGithubAppToken } : {}),
            async renderPayload({ resultRef, maxBodyBytes }, call) {
              const report = await input.readReport(resultRef, call);
              const main = format.render({ ...report, ...reportNotice(report, workspace, locale, maxBodyBytes),
                ...(extra && { summary: withoutLegacyDiagrams(report.summary) }) });
              extra?.capture?.(main);
              const body = supplemented(main, extra?.text, Math.min(maxBodyBytes ?? Infinity, REVIEW_COMMENT_BYTES));
              return { serializedBody: JSON.stringify({ body }), text: body };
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
      const pinned = (target: ReviewOutputTarget) => {
        if (!target.diagram) return target;
        const rendererRevision = input.host.listContributions(Port.ReportDiagram, { workspaceId: String(workspaceUid) })
          .find((item) => item.instanceId === "review-diagram" && item.contributionId === "review-diagram")?.installationRevision;
        return { ...target, diagram: { ...target.diagram, ...(rendererRevision && { rendererRevision }) } };
      };
      if (!requested) return [...(channels?.values() ?? [])].flatMap((entry) => {
        const target = resolveTarget(entry, intent);
        return target ? [pinned(target)] : [];
      });
      const entry = channels?.get(requested.destination);
      const target = entry ? resolveTarget(entry, intent) : undefined;
      if (target) return [pinned(target)];
      if (injected && requested.destination === injected.id) {
        return [{ destination: injected.id, channel: "http", externalId: requested.externalId, binding: injectedBinding! }];
      }
      throw createSdkError(ErrorCode.Denied, "errors.output_target_not_authorized");
    },
    resolveOutputPlugin(workspaceUid, target, record) {
      const entry = workspaces.get(workspaceUid)?.get(target.destination);
      if (entry && "hosted" in entry) {
        const hosted = entry.hosted();
        return hosted && target.binding === digestStructured([entry.target.binding, hosted.revision]) ? hosted.resolve() : undefined;
      }
      if (entry && target.binding === entry.target.binding) {
        if ("plugin" in entry) return entry.plugin;
        const create = (extra?: NoticeExtra) => "forManagedIssue" in entry ? entry.forManagedIssue(extra)
          : "forWebhook" in entry ? entry.forWebhook(target.externalId, extra) : entry.forComment(target.externalId, target.commentTargetKind, extra);
        if (!record || !target.diagram) return create();
        return presentReview({ host: input.host, store: input.stateStore, now: input.now, workspaceUid, record, create,
          current: entry.target.diagram ?? { ...target.diagram, version: "" }, admitted: target.diagram,
          ...("forWebhook" in entry && { rateKey: entry.rateKey, ...(entry.upload && { upload: entry.upload, uploadRateKey: entry.uploadRateKey! }) }) });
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
