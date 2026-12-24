import type { Call, Page, Resource } from "../schemas/index.js";

export interface PromptBlock {
  readonly blockId: string;
  readonly content: string;
  readonly digest: string;
  readonly protected: boolean;
}

export interface RenderedPrompt {
  readonly rendered: string;
  readonly digest: string;
  readonly unboundVariables: readonly string[];
  readonly estimatedTokens: number;
}

export interface PromptSource {
  list(input: { readonly owner?: string; readonly cursor?: string }, call: Call): Promise<Page<Resource>>;
  resolve(input: { readonly resource: string; readonly version: string; readonly locale: string }, call: Call): Promise<Resource>;
  preview(input: { readonly resource: string; readonly vars: Readonly<Record<string, unknown>> }, call: Call): Promise<RenderedPrompt>;
}

export interface PromptPatch {
  apply(
    input: {
      readonly blockId: string;
      readonly baseDigest: string;
      readonly op: "prepend" | "append" | "replace" | "remove";
      readonly content?: string;
    },
    call: Call,
  ): Promise<PromptBlock>;
}
