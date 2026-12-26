import { z } from "zod";

import { CONTEXT_SUMMARY_PURPOSE } from "@aicr/plugin-sdk/context";
import type { ModelReply, ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";
import { redactSecrets } from "@aicr/runtime";

const choice = z.strictObject({
  roleId: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(512),
  evidence: z.string().trim().min(1).max(1024),
});
export type SpecialistChoice = z.infer<typeof choice>;

/** Reuse the primary reviewer's summary turn. The extra field is private
 * to scheduling and never reaches the staging tool or the public summary. */
export function offerSpecialists(request: ModelRequest, roles: readonly string[], finalize: boolean): {
  request: ModelRequest; roles: readonly string[];
} {
  // Bind permission to the individual turn, including durable reply replay.
  if (request.purpose === CONTEXT_SUMMARY_PURPOSE || finalize || request.outputContinuation) {
    return { request: { ...request, tools: [] }, roles: [] };
  }
  if (!roles.length || !request.tools?.some((tool) => tool.name === BuiltinTool.PublishSummary)) return { request, roles: [] };
  const tools = request.tools.map((tool) => {
    if (tool.name !== BuiltinTool.PublishSummary) return tool;
    const properties = tool.inputSchema["properties"] as Record<string, unknown>;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: {
      ...properties,
      additionalSpecialists: { type: "array", maxItems: roles.length, items: {
        type: "object", additionalProperties: false, required: ["roleId", "reason", "evidence"],
        properties: { roleId: { type: "string", enum: roles }, reason: { type: "string" }, evidence: { type: "string" } },
      } },
    } } };
  });
  return { request: { ...request, tools }, roles };
}

export function takeSpecialists(reply: ModelReply, roles: readonly string[], selections: Map<string, SpecialistChoice>): ModelReply {
  if (!roles.length || reply.finishReason !== "tool_calls") return reply;
  return { ...reply, toolCalls: reply.toolCalls.map((tool) => {
    if (tool.name !== BuiltinTool.PublishSummary || !tool.args || typeof tool.args !== "object" ||
        !("additionalSpecialists" in tool.args)) return tool;
    const { additionalSpecialists, ...args } = tool.args;
    if ("summary" in args && typeof args.summary === "string" && args.summary.trim() && Array.isArray(additionalSpecialists)) {
      for (const item of additionalSpecialists.slice(0, roles.length)) {
        const parsed = choice.safeParse(item);
        if (!parsed.success || !roles.includes(parsed.data.roleId)) continue;
        const { roleId, reason, evidence } = parsed.data;
        selections.set(roleId, { roleId, reason: redactSecrets(reason).redacted, evidence: redactSecrets(evidence).redacted });
      }
    }
    return { ...tool, args };
  }) };
}
