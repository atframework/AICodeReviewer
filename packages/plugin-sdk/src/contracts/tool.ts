import { z } from "zod";

import type { ToolEvent } from "../mcp/index.js";
import type { Call, Page, Receipt } from "../schemas/index.js";

export const BuiltinTool = {
  ReportProblem: "aicr.report_problem",
  PublishSummary: "aicr.publish_summary",
  Skip: "aicr.skip",
  GetReviewCommits: "aicr.get_review_commits",
  GetReviewContext: "aicr.get_review_context",
  FetchMoreContext: "aicr.fetch_more_context",
  TryBlame: "aicr.try_blame",
  SearchCode: "aicr.search_code",
  ListSkills: "aicr.list_skills",
  ActivateSkill: "aicr.activate_skill",
  RequestEvidenceCheck: "aicr.request_evidence_check",
  DelegateCheck: "aicr.delegate_check",
  WebSearch: "web_search",
} as const;

export type BuiltinToolName = (typeof BuiltinTool)[keyof typeof BuiltinTool];

export const CODE_SEARCH_HIT_LIMIT = { Default: 20, Max: 100 } as const;

export const findingCauseSchema = z.strictObject({
  file: z.string().min(1).max(2_048),
  line: z.number().int().positive(),
  mechanism: z.string().max(128).regex(/^[a-z][a-z0-9_]*$/u),
});
export type FindingCause = z.infer<typeof findingCauseSchema>;
export const findingCauseInputSchema = z.toJSONSchema(findingCauseSchema);

export interface ToolDescriptor {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly effects: "read" | "stage" | "write";
  readonly capabilities: readonly string[];
  readonly maxResultBytes: number;
  readonly idempotent: boolean;
}

export interface ToolDefinition {
  describe(call: Call): Promise<ToolDescriptor>;
  invoke(args: unknown, call: Call): AsyncIterable<ToolEvent>;
  cancel(toolCallId: string, call: Call): Promise<Receipt>;
}

export interface ToolProvider {
  list(input: { readonly sessionId: string; readonly cursor?: string }, call: Call): Promise<Page<ToolDescriptor>>;
  resolve(input: { readonly toolId: string; readonly version: string }, call: Call): Promise<ToolDefinition>;
  dispose(sessionId: string, call: Call): Promise<Receipt>;
}

export const ToolHookOperation = { Invoke: "tool.invoke", Present: "tool.present" } as const;

export type ToolHookOperation = (typeof ToolHookOperation)[keyof typeof ToolHookOperation];

/** Hook inputs carry limits and digests. Tool arguments and contents stay in the session. */
export type ToolHookInput = {
  readonly toolCallId: string;
  readonly toolId: string;
  readonly version: string;
  readonly effects: ToolDescriptor["effects"];
  readonly argsDigest?: string;
  readonly maxHits?: number;
  readonly resultBytes?: number;
  readonly toolReportedError?: boolean;
  readonly maxVisibleBytes?: number;
};

export type ToolHookRunner = <T>(
  operation: ToolHookOperation,
  input: ToolHookInput,
  call: Call,
  execute: (effective: ToolHookInput, scopedCall: Call) => Promise<T>,
) => Promise<T>;
