import { readFileSync } from "node:fs";
import { z } from "zod";

import { createSdkError, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";

const SYSTEM_PROMPT = readFileSync(new URL("../templates/missing-skill-draft.system.md", import.meta.url), "utf8");
const MAX_OUTPUT_BYTES = 12 * 1024;
const line = z.string().trim().min(1).max(500).refine((value) => [...value].every((character) => character.charCodeAt(0) >= 32));
const outputSchema = z.strictObject({
  name: z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  description: line,
  relevance: line,
  whenToUse: z.array(line).min(1).max(6),
  exclusions: z.array(line).min(1).max(6),
  checks: z.array(line).min(2).max(12),
  evidence: z.array(line).min(1).max(6),
  positiveExample: line,
  negativeExample: line,
});

export async function generateMissingSkillDraft(input: {
  readonly model: Pick<ModelProvider, "complete">;
  readonly modelRef: string;
  readonly locale: "zh-CN" | "en";
  readonly checks: readonly { readonly question: string; readonly expectedFact: string }[];
  readonly paths: readonly string[];
}, call: Call) {
  const reply = await input.model.complete({
    purpose: "missing_skill_draft", modelRef: input.modelRef, tools: [],
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify({ locale: input.locale, examples: input.checks, applicablePaths: input.paths }) },
    ],
    limits: { currency: "USD", maxTokens: 3_072 },
  }, call);
  const invalid = (cause?: unknown) => createSdkError(ErrorCode.InvalidContract, "errors.skill_draft_result_invalid", { cause });
  if (reply.finishReason !== "stop" || reply.toolCalls.length || Buffer.byteLength(reply.content) > MAX_OUTPUT_BYTES) throw invalid();
  try {
    const result = outputSchema.parse(JSON.parse(reply.content));
    if (/[`<>]|https?:\/\//iu.test(Object.values(result).flat().join("\n"))) throw invalid();
    const sections = input.locale === "zh-CN"
      ? ["适用条件", "排除条件", "检查步骤", "所需依据", "正例和反例"]
      : ["When to use", "Exclusions", "Review steps", "Evidence to verify", "Positive and negative examples"];
    const entries = [result.whenToUse, result.exclusions, result.checks, result.evidence, [result.positiveExample, result.negativeExample]];
    const lines = ["---", `name: ${JSON.stringify(result.name)}`, `description: ${JSON.stringify(result.description)}`,
      ...(input.paths.length ? [`paths: ${JSON.stringify(input.paths)}`] : []), "---", "", `# ${result.name}`, ""];
    for (const [index, section] of sections.entries()) {
      lines.push(`## ${section}`, "", ...entries[index]!.map((value) => `- ${value}`), "");
    }
    return { name: result.name, rationale: result.relevance, markdown: lines.join("\n") };
  } catch (error) {
    throw invalid(error);
  }
}
