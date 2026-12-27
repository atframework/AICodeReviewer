import type { AgentEngine, LoopPolicy, ProgressPolicy, RetryPolicy } from "../agent/index.js";
import type { ResourceDiscovery, ResourceLifecycle, ResourceMaterializer, ResourceResolver, ResourceSnapshot } from "../agent-resources/index.js";
import type { Compactor, ContextContributor, ContextPolicy, PrefixPolicy, SessionMemory, ToolPresenter } from "../context/index.js";
import type { Decision, HookName, Port } from "../events/index.js";
import type { McpConnector } from "../mcp/index.js";
import type { Call, Outcome } from "../schemas/index.js";
import type { SkillIndex, SkillSelector, SkillSource, SkillSummarizer, SkillSummaryRetention } from "../skills/index.js";
import type { Authenticator, Authorizer, Directory, SessionStore } from "./auth.js";
import type { Evaluator, Scorer } from "./evaluation.js";
import type { Feedback, Improvement, Quality } from "./feedback.js";
import type { RequestBodyReader, RequestVerifier, Subscription, Trigger } from "./ingress.js";
import type { Embedding, Extractor, FusionPolicy, Inspection, Judge, KnowledgeIndexer, KnowledgeSource, KnowledgeStore, Reranker, Retriever } from "./knowledge.js";
import type { LiveAction, LiveAdvisor, LiveObserver, LiveProjection } from "./live.js";
import type { ChainPolicy, CredentialSource, ModelCatalog, ModelProvider } from "./model.js";
import type { Delivery, Egress } from "./output.js";
import type { ReportDiagram } from "./diagram.js";
import type { PromptPatch, PromptSource } from "./prompt.js";
import type { Joiner, Planner, RoutePolicy, Specialist } from "./routing.js";
import type { Indexer, RevisionSource, Sandbox, Search, SourceLease } from "./source.js";
import type { BlobStore, Cache, ConfigStore, DataMigration, Queue, StateStore } from "./storage.js";
import type { AdminContribution, Backup, Pricing, Quota, Redactor, Retention, Telemetry } from "./telemetry.js";
import type { ToolDefinition, ToolProvider } from "./tool.js";

/**
 * Strongly typed mapping from every SDK Port constant to its runtime interface.
 */
export interface Ports {
  readonly [Port.ModelCatalog]: ModelCatalog;
  readonly [Port.ModelProvider]: ModelProvider;
  readonly [Port.CredentialSource]: CredentialSource;
  readonly [Port.ChainPolicy]: ChainPolicy;
  readonly [Port.AgentEngine]: AgentEngine;
  readonly [Port.LoopPolicy]: LoopPolicy;
  readonly [Port.ProgressPolicy]: ProgressPolicy;
  readonly [Port.RetryPolicy]: RetryPolicy;

  readonly [Port.Trigger]: Trigger;
  readonly [Port.Subscription]: Subscription;
  readonly [Port.RequestVerifier]: RequestVerifier;
  readonly [Port.RequestBodyReader]: RequestBodyReader;
  readonly [Port.Authenticator]: Authenticator;
  readonly [Port.Directory]: Directory;
  readonly [Port.Authorizer]: Authorizer;
  readonly [Port.SessionStore]: SessionStore;

  readonly [Port.RevisionSource]: RevisionSource;
  readonly [Port.ResourceDiscovery]: ResourceDiscovery;
  readonly [Port.ResourceResolver]: ResourceResolver;
  readonly [Port.ResourceSnapshot]: ResourceSnapshot;
  readonly [Port.ResourceMaterializer]: ResourceMaterializer;
  readonly [Port.ResourceLifecycle]: ResourceLifecycle;
  readonly [Port.SourceLease]: SourceLease;
  readonly [Port.Indexer]: Indexer;
  readonly [Port.Search]: Search;
  readonly [Port.Sandbox]: Sandbox;

  readonly [Port.RoutePolicy]: RoutePolicy;
  readonly [Port.Specialist]: Specialist;
  readonly [Port.Planner]: Planner;
  readonly [Port.Joiner]: Joiner;
  readonly [Port.PromptSource]: PromptSource;
  readonly [Port.PromptPatch]: PromptPatch;
  readonly [Port.SkillSource]: SkillSource;
  readonly [Port.SkillSelector]: SkillSelector;
  readonly [Port.SkillSummarizer]: SkillSummarizer;
  readonly [Port.SkillIndex]: SkillIndex;
  readonly [Port.SkillSummaryRetention]: SkillSummaryRetention;
  readonly [Port.ContextContributor]: ContextContributor;
  readonly [Port.ContextPolicy]: ContextPolicy;
  readonly [Port.ToolPresenter]: ToolPresenter;
  readonly [Port.Compactor]: Compactor;
  readonly [Port.SessionMemory]: SessionMemory;
  readonly [Port.PrefixPolicy]: PrefixPolicy;
  readonly [Port.ToolProvider]: ToolProvider;
  readonly [Port.ToolDefinition]: ToolDefinition;
  readonly [Port.McpConnector]: McpConnector;

  readonly [Port.KnowledgeSource]: KnowledgeSource;
  readonly [Port.KnowledgeStore]: KnowledgeStore;
  readonly [Port.KnowledgeIndexer]: KnowledgeIndexer;
  readonly [Port.Retriever]: Retriever;
  readonly [Port.Inspection]: Inspection;
  readonly [Port.FusionPolicy]: FusionPolicy;
  readonly [Port.Embedding]: Embedding;
  readonly [Port.Reranker]: Reranker;
  readonly [Port.Extractor]: Extractor;
  readonly [Port.Judge]: Judge;
  readonly [Port.Evaluator]: Evaluator;
  readonly [Port.Scorer]: Scorer;

  readonly [Port.Output]: Delivery;
  readonly [Port.ReportDiagram]: ReportDiagram;
  readonly [Port.Egress]: Egress;
  readonly [Port.Feedback]: Feedback;
  readonly [Port.Quality]: Quality;
  readonly [Port.Improvement]: Improvement;
  readonly [Port.LiveObserver]: LiveObserver;
  readonly [Port.LiveProjection]: LiveProjection;
  readonly [Port.LiveAdvisor]: LiveAdvisor;
  readonly [Port.LiveAction]: LiveAction;

  readonly [Port.StateStore]: StateStore;
  readonly [Port.DataMigration]: DataMigration;
  readonly [Port.ConfigStore]: ConfigStore;
  readonly [Port.Queue]: Queue;
  readonly [Port.Cache]: Cache;
  readonly [Port.BlobStore]: BlobStore;
  readonly [Port.Telemetry]: Telemetry;
  readonly [Port.Redactor]: Redactor;
  readonly [Port.Quota]: Quota;
  readonly [Port.Pricing]: Pricing;
  readonly [Port.Retention]: Retention;
  readonly [Port.Backup]: Backup;
  readonly [Port.AdminContribution]: AdminContribution;
}

export type BeforeResult<P = Record<string, unknown>> =
  | { readonly action: typeof Decision.Pass }
  | { readonly action: typeof Decision.Deny; readonly reasonCode: string }
  | { readonly action: typeof Decision.Patch; readonly expectedDigest: string; readonly changes: P };

export type BeforeHookInput<I = Record<string, unknown>> = Readonly<I> & { readonly digest: string };

export type BeforeHandler<I = Record<string, unknown>, P = Partial<I>> = (
  input: BeforeHookInput<I>,
  call: Call,
) => Promise<BeforeResult<P>>;

export interface AfterHookEvent<O = unknown> {
  readonly operationId: string;
  readonly attemptId: string;
  readonly inputDigest: string;
  readonly outcome: Outcome<O>;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly receiptRef?: string;
}

export type AfterHandler<O = unknown> = (event: Readonly<AfterHookEvent<O>>, call: Call) => Promise<void>;

export type HookHandler<H extends HookName> = H extends `${string}.before`
  ? BeforeHandler
  : AfterHandler;

export type Hooks = {
  readonly [K in HookName]: HookHandler<K>;
};

export * from "./auth.js";
export * from "./evaluation.js";
export * from "./feedback.js";
export * from "./ingress.js";
export * from "./knowledge.js";
export * from "./live.js";
export * from "./model.js";
export * from "./output.js";
export * from "./diagram.js";
export * from "./prompt.js";
export * from "./routing.js";
export * from "./source.js";
export * from "./storage.js";
export * from "./telemetry.js";
export * from "./tool.js";
