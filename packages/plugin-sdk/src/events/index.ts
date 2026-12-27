/**
 * Single source of truth for SDK v1 Port IDs, Hook names, Decision constants,
 * and Operation names. All consumers import these constants rather than
 * hand-typing string literals.
 */

export const Port = {
  // model & engine
  ModelCatalog: "modelCatalog",
  ModelProvider: "modelProvider",
  CredentialSource: "credentialSource",
  ChainPolicy: "chainPolicy",
  AgentEngine: "agentEngine",
  LoopPolicy: "loopPolicy",
  ProgressPolicy: "progressPolicy",
  RetryPolicy: "retryPolicy",

  // ingress & auth
  Trigger: "trigger",
  Subscription: "subscription",
  RequestVerifier: "requestVerifier",
  RequestBodyReader: "requestBodyReader",
  Authenticator: "authenticator",
  Directory: "directory",
  Authorizer: "authorizer",
  SessionStore: "sessionStore",

  // source, agent-resources, search & sandbox
  RevisionSource: "revisionSource",
  ResourceDiscovery: "resourceDiscovery",
  ResourceResolver: "resourceResolver",
  ResourceSnapshot: "resourceSnapshot",
  ResourceMaterializer: "resourceMaterializer",
  ResourceLifecycle: "resourceLifecycle",
  SourceLease: "sourceLease",
  Indexer: "indexer",
  Search: "search",
  Sandbox: "sandbox",

  // routing, agent, prompt, skills, context & tool
  RoutePolicy: "routePolicy",
  Specialist: "specialist",
  Planner: "planner",
  Joiner: "joiner",
  PromptSource: "promptSource",
  PromptPatch: "promptPatch",
  SkillSource: "skillSource",
  SkillSelector: "skillSelector",
  SkillSummarizer: "skillSummarizer",
  SkillIndex: "skillIndex",
  SkillSummaryRetention: "skillSummaryRetention",
  ContextContributor: "contextContributor",
  ContextPolicy: "contextPolicy",
  ToolPresenter: "toolPresenter",
  Compactor: "compactor",
  SessionMemory: "sessionMemory",
  PrefixPolicy: "prefixPolicy",
  ToolProvider: "toolProvider",
  ToolDefinition: "toolDefinition",
  McpConnector: "mcpConnector",

  // knowledge & evaluation
  KnowledgeSource: "knowledgeSource",
  KnowledgeStore: "knowledgeStore",
  KnowledgeIndexer: "knowledgeIndexer",
  Retriever: "retriever",
  Inspection: "inspection",
  FusionPolicy: "fusionPolicy",
  Embedding: "embedding",
  Reranker: "reranker",
  Extractor: "extractor",
  Judge: "judge",
  Evaluator: "evaluator",
  Scorer: "scorer",

  // output, feedback & live
  Output: "output",
  ReportDiagram: "report.diagram",
  Egress: "egress",
  Feedback: "feedback",
  Quality: "quality",
  Improvement: "improvement",
  LiveObserver: "liveObserver",
  LiveProjection: "liveProjection",
  LiveAdvisor: "liveAdvisor",
  LiveAction: "liveAction",

  // storage, telemetry & operations
  StateStore: "stateStore",
  DataMigration: "dataMigration",
  ConfigStore: "configStore",
  Queue: "queue",
  Cache: "cache",
  BlobStore: "blobStore",
  Telemetry: "telemetry",
  Redactor: "redactor",
  Quota: "quota",
  Pricing: "pricing",
  Retention: "retention",
  Backup: "backup",
  AdminContribution: "adminContribution",
} as const;

export type PortName = (typeof Port)[keyof typeof Port];

export const ALL_PORTS: readonly PortName[] = Object.values(Port);

export const Decision = {
  Pass: "pass",
  Deny: "deny",
  Patch: "patch",
} as const;

export type Decision = (typeof Decision)[keyof typeof Decision];

/**
 * Paired before/after hook operations defined in docs/design/plugin-platform/sdk.md.
 */
export const HOOK_OPERATIONS = [
  "ingress.receive", "ingress.verify", "ingress.normalize", "ingress.accept",
  "auth.begin", "auth.respond", "auth.callback", "auth.refresh", "auth.logout", "auth.decide",
  "route.admit", "route.scope", "route.evidence", "route.classify", "route.plan", "route.score",
  "route.select", "route.reserve", "route.escalate", "route.retry", "route.verify", "route.deliver",
  "route.assess", "route.shadow",
  "source.resolve", "source.lease", "source.listTree", "source.statMany", "source.readMany",
  "source.materialize", "source.release",
  "search.index", "search.query", "search.expand", "search.rerank",
  "resource.discover", "resource.resolve", "resource.snapshot", "resource.load",
  "resource.release", "resource.reconcile", "resource.invalidate",
  "sandbox.prepare", "sandbox.spawn", "sandbox.collect", "sandbox.dispose",
  "specialist.match", "specialist.prepare", "specialist.parse",
  "task.plan", "task.dispatch", "task.join", "task.verify", "task.compose",
  "session.open", "session.resume", "session.checkpoint", "session.close",
  "skill.discover", "skill.select", "skill.activate", "skill.read", "skill.deactivate",
  "skill.summarize", "skill.publish", "skill.index", "skill.search", "skill.describe",
  "skill.invalidate", "skill.purge", "skill.verify", "skill.invoke", "skill.revoke",
  "mcp.connect", "mcp.discover", "mcp.call", "mcp.cancel", "mcp.close",
  "prompt.resolve", "prompt.patch",
  "context.collect", "context.retrieve", "context.filter", "context.rank", "context.pack",
  "context.compact", "context.restore", "context.extract", "context.expire",
  "context.measure", "context.cut", "context.validate", "context.checkpoint", "context.fork", "context.recall",
  "input.steer", "input.followUp", "input.consume", "loop.decide",
  "model.prepare", "model.request", "model.settle",
  "loop.run", "turn.run", "loop.settle",
  "loop.guard", "model.retry",
  "tool.invoke", "tool.present",
  "knowledge.pin", "knowledge.search", "knowledge.probe", "knowledge.extract",
  "knowledge.judge", "knowledge.commit", "knowledge.verify", "knowledge.cycle",
  "result.validate", "result.commit",
  "delivery.prepare", "delivery.send", "delivery.reconcile",
  "live.action", "feedback.apply", "evaluation.run", "retention.purge",
] as const;

export type HookOperation = (typeof HOOK_OPERATIONS)[number];

export type HookPhase = "before" | "after";

export type HookName = `${HookOperation}.${HookPhase}`;

export const Hook = {
  IngressReceiveBefore: "ingress.receive.before",
  IngressReceiveAfter: "ingress.receive.after",
  IngressVerifyBefore: "ingress.verify.before",
  IngressVerifyAfter: "ingress.verify.after",
  IngressNormalizeBefore: "ingress.normalize.before",
  IngressNormalizeAfter: "ingress.normalize.after",
  IngressAcceptBefore: "ingress.accept.before",
  IngressAcceptAfter: "ingress.accept.after",
  AuthDecideBefore: "auth.decide.before",
  AuthDecideAfter: "auth.decide.after",
  ResourceDiscoverBefore: "resource.discover.before",
  ResourceDiscoverAfter: "resource.discover.after",
  ResourceSnapshotBefore: "resource.snapshot.before",
  ResourceSnapshotAfter: "resource.snapshot.after",
  ResourceLoadBefore: "resource.load.before",
  ResourceLoadAfter: "resource.load.after",
  SkillActivateBefore: "skill.activate.before",
  SkillActivateAfter: "skill.activate.after",
  SkillSelectBefore: "skill.select.before",
  SkillSelectAfter: "skill.select.after",
  SkillInvalidateBefore: "skill.invalidate.before",
  SkillInvalidateAfter: "skill.invalidate.after",
  ModelPrepareBefore: "model.prepare.before",
  ModelPrepareAfter: "model.prepare.after",
  ModelRequestBefore: "model.request.before",
  ModelRequestAfter: "model.request.after",
  ModelSettleBefore: "model.settle.before",
  ModelSettleAfter: "model.settle.after",
  ToolInvokeBefore: "tool.invoke.before",
  ToolInvokeAfter: "tool.invoke.after",
  ToolPresentBefore: "tool.present.before",
  ToolPresentAfter: "tool.present.after",
  DeliveryPrepareBefore: "delivery.prepare.before",
  DeliveryPrepareAfter: "delivery.prepare.after",
  DeliverySendBefore: "delivery.send.before",
  DeliverySendAfter: "delivery.send.after",
  DeliveryReconcileBefore: "delivery.reconcile.before",
  DeliveryReconcileAfter: "delivery.reconcile.after",
  ResultValidateBefore: "result.validate.before",
  ResultValidateAfter: "result.validate.after",
  ResultCommitBefore: "result.commit.before",
  ResultCommitAfter: "result.commit.after",
  KnowledgeCommitBefore: "knowledge.commit.before",
  KnowledgeCommitAfter: "knowledge.commit.after",
  RetentionPurgeBefore: "retention.purge.before",
  RetentionPurgeAfter: "retention.purge.after",
} as const satisfies Record<string, HookName>;

/**
 * Operations whose before-hooks are strictly read-only / non-vetoable
 * (compliance deletion, revocation, cleanup, release).
 */
export const NON_VETOABLE_OPERATIONS: ReadonlySet<HookOperation> = new Set<HookOperation>([
  "source.release",
  "resource.release",
  "resource.invalidate",
  "sandbox.dispose",
  "session.close",
  "skill.deactivate",
  "skill.invalidate",
  "skill.purge",
  "skill.verify",
  "skill.revoke",
  "mcp.cancel",
  "mcp.close",
  "context.expire",
  "retention.purge",
]);

/**
 * Fields that no before-hook patch may ever modify (security/identity invariants).
 */
export const PROTECTED_HOOK_FIELDS: ReadonlySet<string> = new Set([
  "workspaceId",
  "workspaceUid",
  "instanceId",
  "generation",
  "runId",
  "rootRunId",
  "executionId",
  "attemptId",
  "fence",
  "operationId",
  "scopeRef",
  "revocationSeq",
  "targetPath",
  "hardLimit",
  "maxLimit",
]);

export const StreamProgressType = {
  MessageDelta: "message.delta",
  ToolProgress: "tool.progress",
  UsageSample: "usage.sample",
  Heartbeat: "heartbeat",
} as const;

export type StreamProgressType = (typeof StreamProgressType)[keyof typeof StreamProgressType];

export const EventKind = {
  Select: "select",
  Transform: "transform",
  Authorize: "authorize",
  Observe: "observe",
  DurableOutbox: "durable_outbox",
} as const;

export type EventKind = (typeof EventKind)[keyof typeof EventKind];

export function isValidHookName(value: string): value is HookName {
  const lastDot = value.lastIndexOf(".");
  if (lastDot <= 0) return false;
  const op = value.slice(0, lastDot);
  const phase = value.slice(lastDot + 1);
  return (phase === "before" || phase === "after") && (HOOK_OPERATIONS as readonly string[]).includes(op);
}

export function splitHookName(hook: HookName): { readonly operation: HookOperation; readonly phase: HookPhase } {
  const lastDot = hook.lastIndexOf(".");
  return {
    operation: hook.slice(0, lastDot) as HookOperation,
    phase: hook.slice(lastDot + 1) as HookPhase,
  };
}
