import { z } from "zod";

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
export function offerSpecialists(request: ModelRequest, roles: readonly string[]): ModelRequest {
  if (!roles.length || !request.tools) return request;
  return { ...request, tools: request.tools.map((tool) => {
    if (tool.name !== BuiltinTool.PublishSummary) return tool;
    const properties = tool.inputSchema["properties"] as Record<string, unknown>;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: {
      ...properties,
      additionalSpecialists: { type: "array", maxItems: roles.length, items: {
        type: "object", additionalProperties: false, required: ["roleId", "reason", "evidence"],
        properties: { roleId: { type: "string", enum: roles }, reason: { type: "string" }, evidence: { type: "string" } },
      } },
    } } };
  }) };
}

export function takeSpecialists(reply: ModelReply, roles: readonly string[], selections: Map<string, SpecialistChoice>): ModelReply {
  if (!roles.length) return reply;
  return { ...reply, toolCalls: reply.toolCalls.map((tool) => {
    if (tool.name !== BuiltinTool.PublishSummary || !tool.args || typeof tool.args !== "object" ||
        !("additionalSpecialists" in tool.args)) return tool;
    const { additionalSpecialists, ...args } = tool.args;
    if (Array.isArray(additionalSpecialists)) {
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
