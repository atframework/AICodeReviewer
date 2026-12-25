import { readFileSync } from "node:fs";
import { z } from "zod";

import { createSdkError, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import { MAX_SKILL_MODEL_SOURCE_BYTES, type AuthorDescription } from "@aicr/plugin-sdk/skills";

const SYSTEM_PROMPT = readFileSync(new URL("../templates/description-evidence.system.md", import.meta.url), "utf8");
const output = z.strictObject({
  excerpts: z.array(z.strictObject({ line: z.number().int().positive(), quote: z.string().trim().min(1).max(500) })).max(12),
});

export async function selectDescriptionExcerpts(input: {
  readonly model: Pick<ModelProvider, "complete">;
  readonly modelRef: string;
  readonly author: AuthorDescription;
  readonly body: string;
}, call: Call): Promise<readonly string[]> {
  const { model, modelRef, author, body } = input;
  if (Buffer.byteLength(body) > MAX_SKILL_MODEL_SOURCE_BYTES) return [];
  const reply = await model.complete({
    purpose: "skill_description_advice", modelRef, tools: [],
    messages: [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: JSON.stringify({ author, body }) }],
    limits: { currency: "USD", maxTokens: 1_536 },
  }, call);
  const invalid = (cause?: unknown) => createSdkError(ErrorCode.InvalidContract, "errors.skill_description_evidence_invalid", { cause });
  if (reply.finishReason !== "stop" || reply.toolCalls.length || Buffer.byteLength(reply.content) > 16_384) throw invalid();
  let excerpts: z.infer<typeof output>["excerpts"];
  try {
    excerpts = output.parse(JSON.parse(reply.content)).excerpts;
  } catch (error) {
    throw invalid(error);
  }
  const lines = body.split(/\r?\n/u);
  const verified = new Set<string>();
  for (const { line, quote } of excerpts) {
    if (lines[line - 1]?.trim() !== quote || quote.startsWith("```")) throw invalid();
    verified.add(quote);
  }
  return [...verified];
}
