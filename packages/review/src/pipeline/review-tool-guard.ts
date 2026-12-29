import { createSdkError, digestStructured, ErrorCode, type Call, type Ref } from "@aicr/plugin-sdk";
import type { ToolEvent } from "@aicr/plugin-sdk/mcp";
import { BuiltinTool, type ToolDescriptor, type ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import { detectPeriodicToolLoop } from "@aicr/runtime";
import { visibleDiff, visibleLine, type EvidenceRow } from "./review-diagram.js";

type Result = Extract<ToolEvent, { kind: "result" }>;
type Action = Parameters<typeof detectPeriodicToolLoop>[0][number];
interface ToolGuardState {
  readonly diffLines?: readonly EvidenceRow[];
  readonly evidence: readonly string[];
  readonly ranges: readonly EvidenceRow[];
  readonly recent: readonly Action[];
  readonly madeProgress: boolean;
}
const PURPOSE = "pinned_review";
const PINNED_READS = new Set<string>([BuiltinTool.GetReviewContext, BuiltinTool.FetchMoreContext, BuiltinTool.TryBlame]);

export type EvidenceCheck = Ref & { readonly line: number; readonly roleId?: string; readonly dependsOn?: readonly string[] };
export const EVIDENCE_CHECK_TOOL: ToolDescriptor = {
  name: BuiltinTool.RequestEvidenceCheck,
  version: "1.0.0",
  description: "Request an independent check only for a concrete unresolved question after reading the changed line. This schedules a new review pass. Use fetch_more_context for ordinary verification.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      line: { type: "integer", minimum: 1 },
      roleId: { type: "string" },
      dependsOn: { type: "array", items: { type: "string" } },
    },
    required: ["path", "line"], additionalProperties: false,
  },
  effects: "stage", capabilities: [], maxResultBytes: 1024, idempotent: true,
};

export function delegationTool(roles: readonly string[]): ToolDescriptor {
  return {
    ...EVIDENCE_CHECK_TOOL,
    name: BuiltinTool.DelegateCheck,
    description: "Ask a specialist to check one already-read line of the change and return a scoped result.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, line: { type: "integer", minimum: 1 }, role: { type: "string", enum: roles },
        question: { type: "string", maxLength: 256 } },
      required: ["path", "line", "role"], additionalProperties: false,
    },
    maxResultBytes: 8_192,
  };
}

function resultEvidence(name: string, raw: string): unknown {
  // The read tools echo request arguments. New arguments alone do not count as new evidence.
  let value: { readonly diff?: string; readonly content?: string; readonly lines?: unknown[]; readonly path?: string };
  try {
    value = JSON.parse(raw) as typeof value;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  if (name === BuiltinTool.GetReviewContext) return value.diff ?? "";
  if (name === BuiltinTool.FetchMoreContext) return { path: value.path, content: value.content ?? "" };
  return value.lines ?? [];
}

export function createReviewToolGuard(input: {
  readonly collectImpact?: boolean;
  readonly tools: readonly ToolDescriptor[];
  readonly provider: ToolProvider;
  readonly beforeInvoke: (call: Call) => Promise<void>;
  readonly readResult?: (ref: string) => string | undefined;
  readonly initial?: ToolGuardState;
  readonly sourcePath?: string;
  readonly sourceLine?: number;
  readonly check?: {
    readonly scope: string;
    readonly revision: string;
    readonly paths: ReadonlySet<string>;
    readonly maxRequests: number;
    readonly roles?: ReadonlySet<string>;
    readonly initial?: readonly EvidenceCheck[];
  };
  readonly delegate?: {
    readonly descriptor: ToolDescriptor;
    readonly roles: readonly string[];
    readonly scope: string;
    readonly revision: string;
    readonly paths: ReadonlySet<string>;
    invoke(role: string, ref: EvidenceCheck, question: string, call: Call): Promise<string>;
  };
}) {
  const cache = new Map<string, Promise<Result | undefined>>();
  const seenEvidence = new Set(input.initial?.evidence);
  const ranges = [...(input.initial?.ranges ?? [])];
  const diffLines = [...(input.initial?.diffLines ?? [])];
  const recent = [...(input.initial?.recent ?? [])];
  let madeProgress = input.initial?.madeProgress ?? false;
  const checks = new Map(input.check?.initial?.map((ref) => [ref.id, ref]));
  function hasRead(path: string, revision: string, line: number) {
    return ranges.some((range) => range.path === path && range.revision === revision && range.first <= line && line <= range.last);
  }

  const provider: ToolProvider = {
    async list(params, call) {
      const page = await input.provider.list(params, call);
      if (!input.check && !input.delegate) return page;
      const items = [...page.items, ...(input.check ? [EVIDENCE_CHECK_TOOL] : []), ...(input.delegate ? [input.delegate.descriptor] : [])];
      return { ...page, items, snapshot: digestStructured(items) };
    },
    dispose: (sessionId, call) => input.provider.dispose(sessionId, call),
    async resolve(params, call) {
      const delegation = input.delegate;
      if (delegation && params.toolId === delegation.descriptor.name && params.version === delegation.descriptor.version) {
        return {
          async describe() { return delegation.descriptor; },
          async cancel(id, scope) {
            return { id, operationId: scope.operationId, state: "confirmed", at: Date.now(), digest: digestStructured(id) };
          },
          async *invoke(value, scope) {
            await input.beforeInvoke(scope);
            const { path, line, role, question = "" } = (value ?? {}) as { path?: unknown; line?: unknown; role?: unknown; question?: unknown };
            if (typeof path !== "string" || typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 ||
              typeof role !== "string" || !delegation.roles.includes(role) || typeof question !== "string" || question.length > 256 ||
              !delegation.paths.has(path) || !hasRead(path, delegation.revision, line)) {
              throw createSdkError(ErrorCode.Denied, "errors.delegation_scope_denied");
            }
            const id = digestStructured([delegation.scope, delegation.revision, path, line, role, question]);
            const ref = { id, digest: id, kind: "review_line", path, line, revision: delegation.revision,
              scope: delegation.scope, byteLength: 0, mediaType: "text/plain" };
            const summary = await delegation.invoke(role, ref, question, scope);
            await input.beforeInvoke(scope);
            if (!seenEvidence.has(id)) {
              seenEvidence.add(id);
              madeProgress = true;
            }
            yield { kind: "result", toolCallId: scope.callId, contentRef: id, isError: false, summary };
          },
        };
      }
      const check = input.check;
      if (params.toolId === EVIDENCE_CHECK_TOOL.name && params.version === EVIDENCE_CHECK_TOOL.version && check) {
        return {
          async describe() { return EVIDENCE_CHECK_TOOL; },
          async cancel(id, scope) {
            return { id, operationId: scope.operationId, state: "confirmed", at: Date.now(), digest: digestStructured(id) };
          },
          async *invoke(value, scope) {
            await input.beforeInvoke(scope);
            const args = value as { readonly path?: unknown; readonly line?: unknown; readonly roleId?: unknown; readonly dependsOn?: unknown } | null;
            const { path, line, roleId, dependsOn } = args ?? {};
            if (typeof path !== "string" || typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 ||
                !check.paths.has(path) || !hasRead(path, check.revision, line)) {
              throw createSdkError(ErrorCode.Denied, "errors.evidence_check_source_not_read");
            }
            const cleanRole = typeof roleId === "string" && roleId.trim().length > 0 ? roleId.trim() : undefined;
            if (cleanRole && check.roles && !check.roles.has(cleanRole)) {
              throw createSdkError(ErrorCode.Denied, "errors.graph_node_denied");
            }
            const cleanDeps = Array.isArray(dependsOn) && dependsOn.every((d): d is string => typeof d === "string" && d.length > 0)
              ? [...new Set(dependsOn)]
              : undefined;
            const id = digestStructured([check.scope, check.revision, path, line, ...(cleanRole ? [cleanRole] : [])]);
            if (!checks.has(id)) {
              if (checks.size >= check.maxRequests) throw createSdkError(ErrorCode.QuotaExceeded, "errors.evidence_check_limit");
              checks.set(id, {
                id, digest: id, kind: "review_line", path, line, revision: check.revision, scope: check.scope, byteLength: 0, mediaType: "text/plain",
                ...(cleanRole ? { roleId: cleanRole } : {}),
                ...(cleanDeps?.length ? { dependsOn: cleanDeps } : {}),
              });
              madeProgress = true;
            }
            yield { kind: "result", toolCallId: scope.callId, contentRef: id, isError: false, summary: JSON.stringify({ evidenceCheckId: id }) };
          },
        };
      }
      const tool = await input.provider.resolve(params, call);
      const descriptor = input.tools.find((entry) => entry.name === params.toolId && entry.version === params.version);
      return guardDefinition(tool, params, descriptor, false);
    },
  };

  function guardDefinition(
    tool: Awaited<ReturnType<ToolProvider["resolve"]>>,
    params: Parameters<ToolProvider["resolve"]>[0],
    descriptor: ToolDescriptor | undefined,
    sessionRead: boolean,
  ): Awaited<ReturnType<ToolProvider["resolve"]>> {
    const pinnedRead = descriptor?.effects === "read" && descriptor.idempotent && PINNED_READS.has(params.toolId);
    return {
      describe: (scope) => tool.describe(scope),
      cancel: (id, scope) => tool.cancel(id, scope),
      async *invoke(args, scope) {
        await input.beforeInvoke(scope);
        if (input.sourcePath && params.toolId === BuiltinTool.FetchMoreContext &&
            (args as { readonly path?: string } | null)?.path !== input.sourcePath) {
          throw createSdkError(ErrorCode.Denied, "errors.evidence_check_source_outside_scope");
        }
        if (input.sourceLine !== undefined && params.toolId === BuiltinTool.FetchMoreContext) {
          const { startLine, endLine } = (args ?? {}) as { startLine?: number; endLine?: number };
          if (startLine === undefined || endLine === undefined || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
            startLine < Math.max(1, input.sourceLine - 32) || endLine > input.sourceLine + 32 || endLine < startLine) {
            throw createSdkError(ErrorCode.Denied, "errors.delegation_source_outside_scope");
          }
        }
        const intentKey = digestStructured({ tool: params, args });
        if (!pinnedRead && !sessionRead) {
          for await (const event of tool.invoke(args, scope)) {
            if (event.kind === "result" && !event.isError) {
              const observed = descriptor?.effects === "stage" ? intentKey
                : descriptor?.effects === "read" ? digestStructured([params, input.readResult?.(event.contentRef) ?? event.summary]) : undefined;
              if (observed && !seenEvidence.has(observed)) {
                seenEvidence.add(observed);
                madeProgress = true;
              }
            }
            yield event;
          }
          return;
        }
        const cycle = detectPeriodicToolLoop(recent, intentKey, PURPOSE);
        if (cycle.loopDetected) {
          yield {
            kind: "result", toolCallId: scope.callId, contentRef: "", isError: true,
            summary: JSON.stringify({ code: "tool_loop_detected", period: cycle.period }),
          };
          return;
        }
        const read = async () => {
          let result: Result | undefined;
          for await (const event of tool.invoke(args, scope)) if (event.kind === "result") result = event;
          return result;
        };
        let result: Result | undefined;
        // Session reads must see the current branch and recheck its authority.
        if (sessionRead) result = await read();
        else {
          const running = cache.get(intentKey) ?? read();
          cache.set(intentKey, running);
          try {
            result = await running;
          } finally {
            if (!result || result.isError) cache.delete(intentKey);
          }
        }
        await input.beforeInvoke(scope);
        if (!result) return;
        const raw = input.readResult?.(result.contentRef) ?? result.summary;
        const evidence = result.isError ? null : sessionRead ? raw : resultEvidence(params.toolId, raw);
        const resultKey = digestStructured(evidence ?? raw);
        const newEvidence = evidence !== null && !seenEvidence.has(resultKey);
        if (newEvidence) seenEvidence.add(resultKey);
        madeProgress ||= newEvidence;
        recent.push({ intentKey, resultKey, obligationId: PURPOSE, madeProgress: newEvidence });
        if (recent.length > 32) recent.shift();
        yield { ...result, toolCallId: scope.callId };
      },
    };
  }
  return {
    provider,
    scopeSessionTools(sessionProvider: ToolProvider): ToolProvider {
      return {
        list: (params, call) => sessionProvider.list(params, call),
        dispose: (sessionId, call) => sessionProvider.dispose(sessionId, call),
        async resolve(params, call) {
          const tool = await sessionProvider.resolve(params, call);
          const descriptor = await tool.describe(call);
          return guardDefinition(tool, params, descriptor, descriptor.effects === "read");
        },
      };
    },
    recordVisibleResult(name: string, content: string) {
      if (input.collectImpact && name === BuiltinTool.GetReviewContext && diffLines.length < 4096) {
        const view = JSON.parse(content) as { revision: string; baseRevision?: string; diff?: string };
        if (view.diff) {
          let remaining = 4096 - diffLines.reduce((count, row) => count + (row.digests?.length ?? 0), 0);
          for (const row of visibleDiff(view.diff, view.revision, view.baseRevision)) {
            if (diffLines.length === 4096) break;
            const digests = row.digests?.slice(0, remaining) ?? [];
            diffLines.push({ ...row, digests });
            remaining -= digests.length;
          }
        }
      }
      if (name !== BuiltinTool.FetchMoreContext) return;
      const result = JSON.parse(content) as { path: string; revision: string; startLine: number; endLine: number; content?: string };
      if (result.startLine <= result.endLine && !ranges.some((range) => range.path === result.path &&
          range.revision === result.revision && range.first === result.startLine && range.last === result.endLine)) {
        const room = 4096 - ranges.reduce((total, row) => total + (row.digests?.length ?? 0), 0);
        ranges.push({ path: result.path, revision: result.revision, first: result.startLine, last: result.endLine,
          ...(input.collectImpact && result.content && room > 0 && { digests: result.content.split(/\r?\n/u, room).map((line) => digestStructured(line)) }) });
      }
    },
    snapshot(): ToolGuardState {
      return { evidence: [...seenEvidence], ranges, recent, madeProgress, ...(diffLines.length && { diffLines }) };
    },
    seenForImpact(path: string, revision: string, line: number) {
      return visibleLine(diffLines, path, revision, line) || visibleLine(ranges, path, revision, line);
    },
    hasRead,
    evidenceChecks: () => [...checks.values()],
    consumeProgress() {
      const progress = madeProgress;
      madeProgress = false;
      return progress;
    },
  };
}
