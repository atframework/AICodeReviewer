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
  WebSearch: "web_search",
} as const;

export type BuiltinToolName = (typeof BuiltinTool)[keyof typeof BuiltinTool];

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
