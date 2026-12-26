import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

import { createSdkError, definePlugin, digestStructured, ErrorCode, Port, type BindingId, type BodyRef, type Call, type ContributionId } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import { MAX_SKILL_MODEL_SOURCE_BYTES, parseSkillFrontmatter, type SkillSelector, type SkillSummarizer } from "@aicr/plugin-sdk/skills";

export { checkSkillAuditCoverage } from "./audit-coverage.js";
export { generateMissingSkillDraft } from "./missing-skill-draft.js";
export { selectDescriptionExcerpts } from "./description-evidence.js";

const summaryOutput = z.strictObject({
  summary: z.string().min(1).max(2_048),
  applicableConditions: z.array(z.string().min(1).max(300)).max(24),
  nonApplicableConditions: z.array(z.string().min(1).max(300)).max(24),
  keywords: z.array(z.string().min(1).max(100)).max(32),
  lineCitations: z.array(z.strictObject({
    claim: z.string().min(1).max(300),
    lineStart: z.number().int().positive(),
    lineEnd: z.number().int().positive(),
  })).min(1).max(32),
});

const SUMMARY_PROMPT = readFileSync(new URL("../templates/summary.system.md", import.meta.url), "utf8");
const SELECTION_PROMPT = readFileSync(new URL("../templates/selection.system.md", import.meta.url), "utf8");
const selectionOutput = z.strictObject({ ids: z.array(z.string().min(1)).max(24) });
export const SKILL_SUMMARY_PROMPT_VERSION = digestStructured(SUMMARY_PROMPT);

const SKILL_POLICY_TEMPLATE_NAMES = [
  "summary",
  "selection",
  "audit-coverage",
  "description-evidence",
  "missing-skill-draft",
] as const;

export function listSkillPolicyTemplates(): readonly {
  readonly owner: string;
  readonly name: string;
  readonly locales: readonly string[];
  readonly parityOk: boolean;
  readonly previews: Readonly<Record<string, string>>;
}[] {
  return SKILL_POLICY_TEMPLATE_NAMES.map((name) => {
    const locales: string[] = [];
    const previews: Record<string, string> = {};
    const zhUrl = new URL(`../templates/${name}.zh-CN.system.md`, import.meta.url);
    const enUrl = new URL(`../templates/${name}.system.md`, import.meta.url);
    if (existsSync(zhUrl)) {
      const text = readFileSync(zhUrl, "utf8").trim();
      if (text) {
        locales.push("zh-CN");
        previews["zh-CN"] = text;
      }
    }
    if (existsSync(enUrl)) {
      const text = readFileSync(enUrl, "utf8").trim();
      if (text) {
        locales.push("en");
        previews["en"] = text;
      }
    }
    return {
      owner: "aicr.policy.skills",
      name,
      locales,
      parityOk: locales.includes("zh-CN") && locales.includes("en"),
      previews,
    };
  });
}

export function createHintSkillSelector(config: {
  readonly model: Pick<ModelProvider, "complete">;
  readonly modelBinding: string;
  readonly readTask: (ref: BodyRef, call: Call) => Promise<string>;
}): SkillSelector {
  return {
    async match({ taskRef, catalog }, call) {
      const task = await config.readTask(taskRef, call);
      const allowed = new Set(catalog.map(({ id }) => id));
      const reply = await config.model.complete({
        purpose: "skill_selection", modelRef: config.modelBinding, tools: [], limits: { currency: "USD", maxTokens: 512 },
        messages: [{ role: "system", content: SELECTION_PROMPT }, {
          role: "user", content: JSON.stringify({ task, catalog: catalog.map(({ id, name, preview }) => ({ id, name, preview })) }),
        }],
      }, call);
      try {
        if (reply.finishReason !== "stop" || reply.toolCalls.length || Buffer.byteLength(reply.content) > 4096) throw Error("selection_output");
        const ids = selectionOutput.parse(JSON.parse(reply.content)).ids;
        if (ids.some((id) => !allowed.has(id))) throw Error("selection_alias");
        return [...new Set(ids)].map((id, index) => ({ id, rank: index + 1, reasonCode: "selected_by_model" }));
      } catch {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_selection_result_invalid");
      }
    },
  };
}

export function createSkillSummarizer(config: {
  readonly model: Pick<ModelProvider, "complete">;
  readonly readBody: (ref: BodyRef, call: Call) => Promise<string>;
}): SkillSummarizer {
  return {
    async generate(input, call) {
      if (input.workspaceUid !== (call.scope.workspaceUid ?? call.scope.workspaceId)) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_workspace_denied");
      }
      if (!input.bodyRef.scope.startsWith(`resources:${encodeURIComponent(input.workspaceUid)}:`)) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_summary_source_denied");
      }
      if (input.bodyRef.byteLength > MAX_SKILL_MODEL_SOURCE_BYTES) throw createSdkError(ErrorCode.QuotaExceeded, "errors.skill_summary_source_too_large");
      const { body } = parseSkillFrontmatter(await config.readBody(input.bodyRef, call));
      if (!body.trim() || Buffer.byteLength(body) > MAX_SKILL_MODEL_SOURCE_BYTES) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_summary_source_invalid");
      }
      const reply = await config.model.complete({
        purpose: "skill_summary", modelRef: input.modelBinding, tools: [], limits: { currency: "USD", maxTokens: 1_536 },
        messages: [
          { role: "system", content: SUMMARY_PROMPT },
          { role: "user", content: JSON.stringify({ locale: input.locale, author: input.author, body }) },
        ],
      }, call);
      if (reply.finishReason !== "stop" || reply.toolCalls.length || Buffer.byteLength(reply.content) > 16_384) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_summary_result_invalid");
      }
      try {
        return { ...summaryOutput.parse(JSON.parse(reply.content)), sourceVersion: input.sourceVersion };
      } catch {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_summary_result_invalid");
      }
    },
  };
}

export default definePlugin<{ readonly model: BindingId; readonly blobs: BindingId; readonly selectionModel?: string }>({
  async activate(ctx) {
    const blobs = ctx.use(Port.BlobStore, ctx.config.blobs);
    const model = ctx.use(Port.ModelProvider, ctx.config.model);
    async function readBody(ref: BodyRef, call: Call) {
      const stored = await blobs.head(ref.id, call);
      if (stored?.scope !== ref.scope || stored.digest !== ref.digest || stored.byteLength !== ref.byteLength) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_summary_source_denied");
      }
      const chunks: Uint8Array[] = [];
      for await (const chunk of blobs.read({ version: ref.id }, call)) chunks.push(chunk);
      return Buffer.concat(chunks).toString("utf8");
    }
    ctx.provide(Port.SkillSummarizer, "author-hints" as ContributionId, createSkillSummarizer({
      model, readBody,
    }));
    if (ctx.config.selectionModel) {
      ctx.provide(Port.SkillSelector, "hint-selection" as ContributionId, createHintSkillSelector({
        model, modelBinding: ctx.config.selectionModel, readTask: readBody,
      }));
    }
  },
});
