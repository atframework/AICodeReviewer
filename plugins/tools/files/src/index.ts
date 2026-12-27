import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { RevisionSet, RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import { BuiltinTool, findingCauseInputSchema, findingCauseSchema, findingImpactInputSchema, parseFindingImpact, type FindingImpact,
  type FindingCause, type ToolDefinition, type ToolDescriptor, type ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import type { ToolEvent } from "@aicr/plugin-sdk/mcp";

export interface PinnedFileToolsOptions {
  readonly collectImpact?: boolean;
  readonly source: RevisionSource;
  readonly revisions: RevisionSet;
  readonly readBody: (bodyId: string) => Buffer | undefined;
  readonly maxResultBytes?: number;
}

export interface StagedReviewFinding {
  readonly file: string;
  readonly line: number;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly title: string;
  readonly description: string;
  readonly suggestion?: string;
  readonly cause?: FindingCause;
  readonly impact?: FindingImpact;
}

export interface PinnedFileToolsBundle {
  readonly provider: ToolProvider;
  readonly descriptors: readonly ToolDescriptor[];
  readonly stagedFindings: StagedReviewFinding[];
  readonly stagedSummaries: string[];
  readonly skipReasons: string[];
  readToolResult(contentRef: string): string | undefined;
}

export function createPinnedFileTools(options: PinnedFileToolsOptions): PinnedFileToolsBundle {
  const maxBytes = options.maxResultBytes ?? 64 * 1024;
  const repository = {
    repo: options.revisions.repositoryId,
    ...(options.revisions.repositoryPath ? { repositoryPath: options.revisions.repositoryPath } : {}),
  };
  const stagedFindings: StagedReviewFinding[] = [];
  const stagedSummaries: string[] = [];
  const skipReasons: string[] = [];
  const resultStore = new Map<string, string>();

  function emitResult(toolCallId: string, data: unknown): ToolEvent {
    const serialized = JSON.stringify(data);
    const ref = `toolres-${digestStructured({ toolCallId, serialized }).slice(0, 20)}`;
    resultStore.set(ref, serialized);
    return {
      kind: "result",
      toolCallId,
      contentRef: ref,
      isError: false,
      summary: serialized.slice(0, maxBytes),
    };
  }

  const getContextTool: ToolDefinition = {
    async describe(): Promise<ToolDescriptor> {
      return descriptors[0]!;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const req = (args ?? {}) as { readonly maxBytes?: number };
      const limitBytes = Math.min(req.maxBytes ?? maxBytes, maxBytes);
      const changes = await options.source.listChanges(
        {
          ...repository,
          ...(options.revisions.baseRevision ? { base: options.revisions.baseRevision } : {}),
          head: options.revisions.headRevision,
        },
        call,
      );
      const diffRef = await options.source.diff(
        {
          ...repository,
          ...(options.revisions.baseRevision ? { base: options.revisions.baseRevision } : {}),
          head: options.revisions.headRevision,
          limit: { currency: "USD", maxBytes: limitBytes },
        },
        call,
      );
      const diffText = options.readBody(diffRef.id)?.toString("utf8") ?? "";
      yield emitResult(call.callId, {
        revision: options.revisions.headRevision,
        baseRevision: options.revisions.baseRevision,
        changedFiles: changes.items,
        diff: diffText,
      });
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ toolCallId }) };
    },
  };

  const fetchMoreTool: ToolDefinition = {
    async describe(): Promise<ToolDescriptor> {
      return descriptors[1]!;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const req = (args ?? {}) as { readonly path?: string; readonly startLine?: number; readonly endLine?: number; readonly side?: "head" | "base"; readonly maxBytes?: number };
      if (!req.path) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.tool_missing_path");
      }
      const rev = req.side === "base" && options.revisions.baseRevision ? options.revisions.baseRevision : options.revisions.headRevision;
      const start = Math.max(1, req.startLine ?? 1);
      const end = Math.max(start, req.endLine ?? start + 200);
      const ref = await options.source.readRange(
        { ...repository, revision: rev, path: req.path, range: { start, end, unit: "lines" } },
        call,
      );
      const raw = options.readBody(ref.id) ?? Buffer.alloc(0);
      const limit = Math.min(maxBytes, Math.max(1, req.maxBytes ?? maxBytes));
      const truncated = raw.length > limit;
      const preview = raw.subarray(0, limit);
      // A partial line cannot substantiate a finding. Keep the next line address
      // so the model can request the omitted portion from the pinned source.
      const boundary = preview.lastIndexOf(10);
      const complete = truncated ? preview.subarray(0, Math.max(0, boundary)) : preview;
      const content = complete.toString("utf8");
      const lineCount = truncated
        ? boundary >= 0 ? content.split(/\r?\n/u).length : 0
        : content ? content.replace(/\r?\n$/u, "").split(/\r?\n/u).length : 0;
      yield emitResult(call.callId, {
        revision: rev, path: req.path, startLine: start, endLine: start + lineCount - 1, truncated, content,
        ...(truncated ? { nextLine: start + lineCount, omittedBytes: raw.length - complete.length } : {}),
      });
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ toolCallId }) };
    },
  };

  const blameTool: ToolDefinition = {
    async describe(): Promise<ToolDescriptor> {
      return descriptors[2]!;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const req = (args ?? {}) as { readonly path?: string; readonly startLine?: number; readonly endLine?: number };
      if (!req.path || !options.source.blame) {
        yield emitResult(call.callId, { supported: false, lines: [] });
        return;
      }
      const res = await options.source.blame(
        {
          ...repository,
          revision: options.revisions.headRevision,
          path: req.path,
          range: { start: req.startLine ?? 1, end: req.endLine ?? 50, unit: "lines" },
        },
        call,
      );
      yield emitResult(call.callId, { supported: true, lines: res.items });
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ toolCallId }) };
    },
  };

  const reportProblemTool: ToolDefinition = {
    async describe(): Promise<ToolDescriptor> {
      return descriptors[3]!;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const f = args as StagedReviewFinding;
      if (!f?.file || typeof f.line !== "number" || !f.title) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_finding_payload");
      }
      if (f.cause !== undefined && !findingCauseSchema.safeParse(f.cause).success) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_finding_cause");
      }
      const { impact: submitted, ...finding } = f;
      const impact = options.collectImpact ? parseFindingImpact(submitted) : undefined;
      stagedFindings.push(impact ? { ...finding, impact } : finding);
      yield emitResult(call.callId, { staged: true, findingCount: stagedFindings.length });
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ toolCallId }) };
    },
  };

  const publishSummaryTool: ToolDefinition = {
    async describe(): Promise<ToolDescriptor> {
      return descriptors[4]!;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const req = args as { readonly summary?: string };
      if (!req?.summary) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.empty_summary");
      }
      stagedSummaries.push(req.summary);
      yield emitResult(call.callId, { staged: true });
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ toolCallId }) };
    },
  };

  const skipTool: ToolDefinition = {
    async describe(): Promise<ToolDescriptor> {
      return descriptors[5]!;
    },
    async *invoke(args, call): AsyncIterable<ToolEvent> {
      const req = args as { readonly reason?: string };
      skipReasons.push(req?.reason ?? "skipped");
      yield emitResult(call.callId, { skipped: true });
    },
    async cancel(toolCallId, call): Promise<Receipt> {
      return { id: toolCallId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ toolCallId }) };
    },
  };

  const descriptors: ToolDescriptor[] = [
    {
      name: BuiltinTool.GetReviewContext,
      version: "1.0.0",
      description: "Get the pinned diff and changed file list for this review revision set.",
      inputSchema: { type: "object", properties: { maxBytes: { type: "number" } }, additionalProperties: false },
      effects: "read",
      capabilities: ["vcs:read_pinned"],
      maxResultBytes: maxBytes,
      idempotent: true,
    },
    {
      name: BuiltinTool.FetchMoreContext,
      version: "1.0.0",
      description: "Read a line range of a repository file at the pinned head or base revision.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 },
          side: { type: "string", enum: ["head", "base"] }, maxBytes: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
      },
      effects: "read",
      capabilities: ["vcs:read_pinned"],
      maxResultBytes: maxBytes,
      idempotent: true,
    },
    {
      name: BuiltinTool.TryBlame,
      version: "1.0.0",
      description: "Retrieve pinned line attribution for a file range.",
      inputSchema: {
        type: "object",
        required: ["path", "startLine", "endLine"],
        properties: { path: { type: "string" }, startLine: { type: "number" }, endLine: { type: "number" } },
        additionalProperties: false,
      },
      effects: "read",
      capabilities: ["vcs:read_pinned"],
      maxResultBytes: maxBytes,
      idempotent: true,
    },
    {
      name: BuiltinTool.ReportProblem,
      version: "1.0.0",
      description: "Stage a finding at a pinned file and line. If a different changed line causes the symptom, provide its file, line, and a short mechanism identifier in cause.",
      inputSchema: {
        type: "object",
        required: ["file", "line", "severity", "title", "description"],
        properties: {
          file: { type: "string" },
          line: { type: "number" },
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          title: { type: "string" },
          description: { type: "string" },
          suggestion: { type: "string" },
          cause: findingCauseInputSchema,
          ...(options.collectImpact && { impact: findingImpactInputSchema }),
        },
        additionalProperties: false,
      },
      effects: "stage",
      capabilities: ["review:stage_finding"],
      maxResultBytes: 8192,
      idempotent: false,
    },
    {
      name: BuiltinTool.PublishSummary,
      version: "1.0.0",
      description: "Stage the final review summary.",
      inputSchema: { type: "object", required: ["summary"], properties: { summary: { type: "string" } }, additionalProperties: false },
      effects: "stage",
      capabilities: ["review:stage_summary"],
      maxResultBytes: 16384,
      idempotent: false,
    },
    {
      name: BuiltinTool.Skip,
      version: "1.0.0",
      description: "Stage an explicit skip decision when no actionable review is required.",
      inputSchema: { type: "object", required: ["reason"], properties: { reason: { type: "string" } }, additionalProperties: false },
      effects: "stage",
      capabilities: ["review:stage_summary"],
      maxResultBytes: 4096,
      idempotent: true,
    },
  ];

  const defs = new Map<string, ToolDefinition>([
    [BuiltinTool.GetReviewContext, getContextTool],
    [BuiltinTool.FetchMoreContext, fetchMoreTool],
    [BuiltinTool.TryBlame, blameTool],
    [BuiltinTool.ReportProblem, reportProblemTool],
    [BuiltinTool.PublishSummary, publishSummaryTool],
    [BuiltinTool.Skip, skipTool],
  ]);

  const provider: ToolProvider = {
    async list(input) {
      return { items: descriptors, snapshot: `tools:${input.sessionId}`, truncated: false };
    },
    async resolve(input) {
      const def = defs.get(input.toolId);
      if (!def) {
        throw createSdkError(ErrorCode.NotFound, "errors.tool_not_found", { args: { toolId: input.toolId } });
      }
      return def;
    },
    async dispose(sessionId, call): Promise<Receipt> {
      return { id: `tools-dispose-${sessionId}`, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured({ sessionId }) };
    },
  };

  return {
    provider,
    descriptors,
    stagedFindings,
    stagedSummaries,
    skipReasons,
    readToolResult: (ref) => resultStore.get(ref),
  };
}

export default definePlugin<PinnedFileToolsOptions>({
  async activate(ctx) {
    const bundle = createPinnedFileTools(ctx.config);
    ctx.provide(Port.ToolProvider, "files" as ContributionId, bundle.provider);
  },
});
