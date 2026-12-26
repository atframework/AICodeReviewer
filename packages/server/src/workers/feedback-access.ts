import { randomBytes } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode, SdkError, type Call, type WorkspaceUid } from "@aicr/plugin-sdk";
import { feedbackAccessSchema, type FeedbackPermission, type InboundFeedbackEvent } from "@aicr/plugin-sdk/contracts/feedback";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateMutation, StatePrecondition, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { redactSecrets, type EffectiveWorkspacePlatformConfig } from "@aicr/runtime";

import { auditMutation } from "../bootstrap/diagnostics.js";

const GRANTS = "feedback_member_grants";
const LINKS = "feedback_identity_links";
const CHALLENGES = "feedback_binding_challenges";
const forbidden = () => createSdkError(ErrorCode.Denied, "errors.feedback_denied");
const conflict = () => createSdkError(ErrorCode.Conflict, "errors.feedback_version_changed");
const invalid = () => createSdkError(ErrorCode.InvalidContract, "errors.feedback_invalid");
const randomId = () => randomBytes(20).toString("hex");

export interface FeedbackRepository {
  provider: string;
  instance: string;
  repositoryId: string;
  permission: (externalId: string, call: Call) => Promise<FeedbackPermission>;
}

interface Identity {
  provider: string;
  instance: string;
  externalId: string;
}

interface Grant extends Identity {
  workspace: WorkspaceUid;
  repositoryId: string;
  reason: string;
  expiresAt: number;
  actor: string;
  active: boolean;
}

interface Link extends Identity {
  imProvider: string;
  imExternalId: string;
  tenantId: string;
  applicationId: string;
  active: boolean;
}

interface Challenge {
  workspace: WorkspaceUid;
  repositoryId: string;
  actor: string;
  link: Link;
  linkVersion: number | null;
  vcsApp: string;
  expiresAt: number;
  imProof: string | null;
  vcsProof: string | null;
}

export interface FeedbackActor {
  provider: string;
  externalId: string;
  app: string;
  tenantId?: string;
  sourceProvider?: string;
  repositoryOrigin?: string;
}

export interface PermissionDecision {
  status: "allowed" | "denied" | "pending";
  member: string;
  guards: StatePrecondition[];
  linkVersion?: number;
}

interface Options {
  readonly stateStore: StateStore;
  readonly now: () => number;
  readonly refreshConfig: () => Promise<void>;
  readonly resolveConfig: (workspace: string) => EffectiveWorkspacePlatformConfig | undefined;
  readonly authorizeRepository: (workspace: WorkspaceUid, provider: string, repositoryId: string) => boolean;
  readonly repositories: (workspace: WorkspaceUid) => readonly FeedbackRepository[];
}

const tenant = (provider: string, config?: EffectiveWorkspacePlatformConfig) =>
  provider === "feishu" || provider === "wecom" ? config?.feedback.tenant_ids?.[provider] : undefined;
const isIm = (provider: string) => provider === "feishu" || provider === "wecom";
const linkKey = (link: Omit<Link, "active" | "externalId">) => digestStructured([
  link.imProvider, link.tenantId, link.applicationId, link.imExternalId, link.provider, link.instance,
]);
const grantKey = (workspace: WorkspaceUid, repository: FeedbackRepository, externalId: string) =>
  digestStructured([workspace, repository.provider, repository.instance, repository.repositoryId, externalId]);
const matchWorkspace = (workspace: WorkspaceUid, call: Call) => workspace === (call.scope.workspaceUid ?? call.scope.workspaceId);

export function configureFeedbackAccess(options: Options) {
  const { stateStore, authorizeRepository, now } = options;
  const repositories = (workspace: WorkspaceUid) => {
    const unique = new Map<string, FeedbackRepository>();
    for (const repo of options.repositories(workspace)) {
      if (!authorizeRepository(workspace, repo.provider, repo.repositoryId)) continue;
      unique.set(digestStructured([repo.provider, repo.instance, repo.repositoryId]), repo);
    }
    return [...unique.values()];
  };
  function findRepository(workspace: WorkspaceUid, provider: string, repositoryId: string) {
    const matches = repositories(workspace).filter((repo) => repo.provider === provider && repo.repositoryId === repositoryId);
    // Two instances serving the same path and callback route are ambiguous.
    return matches.length === 1 ? matches[0] : undefined;
  }

  async function membership(workspace: WorkspaceUid, repo: FeedbackRepository, externalId: string, call: Call) {
    const level = await repo.permission(externalId, call);
    await options.refreshConfig();
    return findRepository(workspace, repo.provider, repo.repositoryId)?.instance === repo.instance ? level : "none";
  }

  function activeLinkSource(workspace: WorkspaceUid, repositoryId: string, link: Link, vcsApp: string) {
    const config = options.resolveConfig(workspace);
    return authorizeRepository(workspace, link.imProvider, repositoryId) &&
      config?.feedback.application_ids?.[link.imProvider] === link.applicationId &&
      tenant(link.imProvider, config) === link.tenantId && config.feedback.application_ids[link.provider] === vcsApp;
  }

  function admin(workspace: WorkspaceUid, user: Principal, call: Call, platformOnly = false) {
    const scopes = new Set(user.scopes);
    if (!matchWorkspace(workspace, call) || (user.expiresAt !== undefined && user.expiresAt <= now()) ||
        !(scopes.has("platform_admin") || (!platformOnly && scopes.has("workspace_admin") &&
          (scopes.has("workspace:*") || scopes.has("workspace:" + workspace))))) throw forbidden();
    return user.domain + ":" + user.externalId;
  }

  async function* scan<T>(collection: string, call: Call) {
    let cursor: string | undefined;
    do {
      call.signal.throwIfAborted();
      const page = await stateStore.scan<T>({ collection, limit: 100, ...(cursor ? { cursor } : {}) }, call);
      yield* page.items;
      cursor = page.next;
    } while (cursor);
  }

  async function view(workspace: WorkspaceUid, user: Principal, call: Call) {
    await options.refreshConfig();
    admin(workspace, user, call);
    const config = options.resolveConfig(workspace);
    const feedback = config?.feedback;
    const repos = repositories(workspace);
    const grants = [];
    for await (const { key: id, version, value } of scan<Grant>(GRANTS, call)) {
      if (!value.active || value.workspace !== workspace || value.expiresAt <= now()) continue;
      grants.push({ id, version, ...value });
    }
    const bindings = [];
    if (user.scopes.includes("platform_admin")) {
      for await (const { key: id, version, value } of scan<Link>(LINKS, call)) {
        if (value.active) bindings.push({ id, version, ...value });
      }
    }
    const applications = Object.entries(feedback?.application_ids ?? {}).map(([provider, applicationId]) => ({
      provider, applicationId, tenantId: tenant(provider, config),
      canReceive: repos.some((repo) => isIm(provider) ? !!tenant(provider, config) &&
        authorizeRepository(workspace, provider, repo.repositoryId) : provider === repo.provider),
    }));
    const legacy = Object.entries(feedback?.authorized_members ?? {}).flatMap(([provider, members]) =>
      Object.keys(members).map((externalId) => ({ provider, externalId })));
    return { repositories: repos.map(({ provider, repositoryId, instance }) => ({ provider, repositoryId, instance })),
      applications, grants, bindings, legacy };
  }

  async function change(workspace: WorkspaceUid, request: unknown, user: Principal, call: Call) {
    await options.refreshConfig();
    const parsed = feedbackAccessSchema.safeParse(request);
    if (!parsed.success) throw invalid();
    const data = parsed.data;
    const actor = admin(workspace, user, call, data.action === "challenge" || data.action === "unlink");
    const save = async (item: StateMutation) => {
      const audit = auditMutation({ workspaceUid: workspace, type: "feedback", actor, action: data.action, target: item.key },
        now(), randomId());
      await stateStore.commit({ preconditions: [], mutations: [item, audit] }, call);
    };
    if (data.action === "unlink" || data.action === "revoke") {
      const key = { collection: data.action === "unlink" ? LINKS : GRANTS, key: data.id };
      const row = await stateStore.read<Grant | Link>(key, call);
      if (!row || ("workspace" in row.value && row.value.workspace !== workspace)) throw forbidden();
      if (!row.value.active || row.version !== data.expectedVersion) throw conflict();
      await save({ ...key, op: "put", expectedVersion: data.expectedVersion, value: { ...row.value, active: false } });
      return { id: data.id, version: row.version + 1 };
    }

    const { provider, repositoryId, externalId } = data;
    const repo = findRepository(workspace, provider, repositoryId);
    if (!repo) throw forbidden();
    const { instance } = repo;
    if (data.action === "grant") {
      if (data.expiresAt <= now()) throw invalid();
      const key = { collection: GRANTS, key: grantKey(workspace, repo, externalId) };
      const prior = await stateStore.read<Grant>(key, call);
      if (prior?.value.active && prior.value.expiresAt > now()) throw conflict();
      if (await membership(workspace, repo, externalId, call) !== "read" || data.expiresAt <= now()) throw forbidden();
      admin(workspace, user, call);
      const value: Grant = { workspace, provider, instance, repositoryId, externalId, actor, active: true,
        reason: redactSecrets(data.reason).redacted, expiresAt: data.expiresAt };
      await save({ ...key, op: "put", expectedVersion: prior?.version ?? null, value });
      return { id: key.key, version: (prior?.version ?? 0) + 1 };
    }

    const { imProvider, imExternalId, tenantId } = data;
    const config = options.resolveConfig(workspace);
    const applicationId = config?.feedback.application_ids?.[imProvider];
    const vcsApp = config?.feedback.application_ids?.[provider];
    if (!applicationId || !vcsApp || tenantId !== tenant(imProvider, config) ||
        !authorizeRepository(workspace, imProvider, repositoryId)) throw forbidden();
    const link: Link = { imProvider, imExternalId, tenantId, applicationId, provider, instance, externalId, active: true };
    const prior = await stateStore.read<Link>({ collection: LINKS, key: linkKey(link) }, call);
    if (prior?.value.active) throw conflict();
    const level = await membership(workspace, repo, externalId, call);
    if ((level !== "write" && level !== "read") || !activeLinkSource(workspace, repositoryId, link, vcsApp)) throw forbidden();
    admin(workspace, user, call, true);
    const id = randomId();
    const imCode = "AICR-LINK-" + id + "-" + randomId();
    const vcsCode = "AICR-LINK-" + id + "-" + randomId();
    const expiresAt = now() + 300_000;
    const value: Challenge = { workspace, actor, expiresAt, link, linkVersion: prior?.version ?? null, repositoryId, vcsApp,
      imProof: digestStructured(imCode), vcsProof: digestStructured(vcsCode) };
    await save({ collection: CHALLENGES, key: id, op: "put", expectedVersion: null, value });
    return { imCode, vcsCode, expiresAt };
  }

  async function prove(workspace: WorkspaceUid, event: InboundFeedbackEvent, call: Call): Promise<boolean> {
    const code = event.text?.trim();
    const match = code && /^AICR-LINK-([a-f0-9]{40})-[a-f0-9]{40}$/u.exec(code);
    if (!match || !matchWorkspace(workspace, call) || event.action !== "comment" ||
        !["token", "signature"].includes(event.actor.authStrength)) return false;
    const key = { collection: CHALLENGES, key: match[1]! };
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await stateStore.read<Challenge>(key, call);
      if (!row || row.value.workspace !== workspace || row.value.expiresAt <= now()) return false;
      const { link, repositoryId, vcsApp } = row.value;
      const repo = findRepository(workspace, link.provider, repositoryId);
      if (!repo || repo.instance !== link.instance || !activeLinkSource(workspace, repositoryId, link, vcsApp)) return false;
      const im = event.actor.domain === link.imProvider;
      if (im ? !event.chatId || !event.replyToId || event.actor.externalId !== link.imExternalId || event.tenantId !== link.tenantId :
        event.actor.domain !== link.provider || event.actor.externalId !== link.externalId || event.repositoryId !== repositoryId ||
        event.repositoryOrigin && event.repositoryOrigin !== new URL(repo.instance).origin) return false;
      const proof = im ? "imProof" : "vcsProof";
      if (digestStructured(code) !== row.value[proof]) return false;
      const value: Challenge = { ...row.value, [proof]: null };
      const mutations: StateMutation[] = [{ ...key, op: "put", expectedVersion: row.version, value }];
      if (!value.imProof && !value.vcsProof) {
        const level = await membership(workspace, repo, link.externalId, call);
        if ((level !== "write" && level !== "read") || value.expiresAt <= now() ||
            !activeLinkSource(workspace, repositoryId, link, vcsApp)) return false;
        const target = linkKey(link);
        mutations.push({ collection: LINKS, key: target, op: "put", expectedVersion: value.linkVersion, value: link },
          auditMutation({ workspaceUid: workspace, type: "feedback", actor: value.actor, action: "link", target }, now(), key.key));
      }
      try {
        await stateStore.commit({ preconditions: [], mutations }, call);
        return true;
      } catch (error) {
        if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
      }
    }
    return false;
  }

  async function permission(workspace: WorkspaceUid, actor: FeedbackActor, repositoryId: string, call: Call): Promise<PermissionDecision> {
    const refused: PermissionDecision = { status: "denied", member: "", guards: [] };
    const config = options.resolveConfig(workspace);
    const applicationId = config?.feedback.application_ids?.[actor.provider];
    if (!matchWorkspace(workspace, call) || !applicationId || digestStructured(applicationId) !== actor.app ||
        !authorizeRepository(workspace, actor.provider, repositoryId)) return refused;
    const guards: StatePrecondition[] = [];
    let externalId = actor.externalId;
    let repo: FeedbackRepository | undefined;
    let linkVersion: number | undefined;
    if (isIm(actor.provider)) {
      if (!actor.tenantId || actor.tenantId !== tenant(actor.provider, config)) return refused;
      for (const candidate of repositories(workspace)) {
        if (candidate.repositoryId !== repositoryId || actor.sourceProvider && candidate.provider !== actor.sourceProvider ||
            !config?.feedback.application_ids?.[candidate.provider]) continue;
        const key = { collection: LINKS, key: linkKey({ provider: candidate.provider, instance: candidate.instance,
          imProvider: actor.provider, tenantId: actor.tenantId, imExternalId: actor.externalId, applicationId }) };
        const row = await stateStore.read<Link>(key, call);
        guards.push({ ...key, expectedVersion: row?.version ?? null });
        if (!row?.value.active) continue;
        if (repo || !findRepository(workspace, candidate.provider, repositoryId)) return refused;
        repo = candidate;
        externalId = row.value.externalId;
        linkVersion = row.version;
      }
    } else {
      if (actor.sourceProvider && actor.sourceProvider !== actor.provider) return refused;
      repo = findRepository(workspace, actor.provider, repositoryId);
    }
    if (!repo || !/^[1-9]\d{0,15}$/u.test(externalId) ||
        actor.repositoryOrigin && actor.repositoryOrigin !== new URL(repo.instance).origin) return refused;
    const member = digestStructured([workspace, repo.provider, repo.instance, externalId]);
    const level = await membership(workspace, repo, externalId, call);
    if (level === "none") return refused;
    let expiresAt: number | undefined;
    if (level === "read") {
      const key = { collection: GRANTS, key: grantKey(workspace, repo, externalId) };
      const row = await stateStore.read<Grant>(key, call);
      if (!row?.value.active || row.value.expiresAt <= now()) return refused;
      expiresAt = row.value.expiresAt;
      guards.push({ ...key, expectedVersion: row.version });
    }
    // A second replica can revoke a link during the VCS request. A model
    // dispatch or live metric has no later business write to fence it.
    if (guards.length) {
      try {
        await stateStore.commit({ preconditions: guards, mutations: [] }, call);
      } catch (error) {
        if (error instanceof SdkError && error.code === ErrorCode.Conflict) return refused;
        throw error;
      }
    }
    const fresh = options.resolveConfig(workspace);
    if (findRepository(workspace, repo.provider, repositoryId)?.instance !== repo.instance ||
        fresh?.feedback.application_ids?.[actor.provider] !== applicationId ||
        (isIm(actor.provider) && (tenant(actor.provider, fresh) !== actor.tenantId ||
          fresh.feedback.application_ids?.[repo.provider] !== config?.feedback.application_ids?.[repo.provider])) ||
        (expiresAt !== undefined && expiresAt <= now()) || !authorizeRepository(workspace, actor.provider, repositoryId)) return refused;
    return { status: level === "unknown" ? "pending" : "allowed", member, guards,
      ...(linkVersion !== undefined ? { linkVersion } : {}) };
  }

  return { view, change, prove, permission };
}
