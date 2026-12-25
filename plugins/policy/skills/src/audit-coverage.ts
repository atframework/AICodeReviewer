import { readFileSync } from "node:fs";
import { z } from "zod";

import { createSdkError, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { SkillAuditCandidate } from "@aicr/plugin-sdk/skills";

const SYSTEM_PROMPT = readFileSync(new URL("../templates/audit-coverage.system.md", import.meta.url), "utf8");
const citedSkill = z.strictObject({ index: z.number().int().nonnegative(), quote: z.string().trim().min(1).max(512) });
const solution = z.array(citedSkill).min(1).max(8);
const coverageOutput = z.strictObject({ coverage: z.array(z.discriminatedUnion("state", [
  z.strictObject({ id: z.string(), state: z.literal("matched"), alternatives: z.array(solution).min(1).max(8) }),
  z.strictObject({ id: z.string(), state: z.enum(["absent", "unresolved"]), alternatives: z.tuple([]) }),
])).max(24) });

export async function checkSkillAuditCoverage(input: {
  readonly model: Pick<ModelProvider, "complete">;
  readonly modelRef: string;
  readonly checks: readonly KnowledgeObligation[];
  readonly catalog: readonly SkillAuditCandidate[];
}, call: Call) {
  if (!input.checks.length) return [];
  if (!input.catalog.length) return input.checks.map(({ id }) => ({ id, state: "absent" as const, alternatives: [] }));
  const reply = await input.model.complete({
    purpose: "skill_audit_coverage", modelRef: input.modelRef, tools: [],
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify({
        checks: input.checks.map(({ id, question, expectedFact }) => ({ id, question, expectedFact })),
        catalog: input.catalog.map(({ description }, index) => ({ index, description })),
      }) },
    ],
    limits: { currency: "USD", maxTokens: 4_096 },
  }, call);
  const invalid = (cause?: unknown) => createSdkError(ErrorCode.InvalidContract, "errors.skill_audit_coverage_invalid", { cause });
  if (reply.finishReason !== "stop" || reply.toolCalls.length || Buffer.byteLength(reply.content) > 40 * 1024) throw invalid();
  const remaining = new Set(input.checks.map(({ id }) => id));
  try {
    const results = coverageOutput.parse(JSON.parse(reply.content)).coverage.map(({ id, state, alternatives }) => {
      if (!remaining.delete(id)) throw invalid();
      return { id, state, alternatives: alternatives.map((set) => [...new Set(set.map(({ index, quote }) => {
        const skill = input.catalog[index];
        if (!skill?.description.includes(quote)) throw invalid();
        return skill.id;
      }))]) };
    });
    if (remaining.size) throw invalid();
    return results;
  } catch (error) {
    throw invalid(error);
  }
}
