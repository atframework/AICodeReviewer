import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Resource,
} from "@aicr/plugin-sdk";
import type { PromptSource } from "@aicr/plugin-sdk/contracts/prompt";
import {
  renderSafeSinglePass,
  validateBilingualParity,
  type BilingualParityReport,
} from "@aicr/plugin-sdk/resources";

export const IM_RENDER_LOCALES = {
  "zh-CN": {
    "im.summary.header": "[AICR 代码评审] {{repo}} ({{revision}})",
    "im.summary.counts": "发现问题：{{findingCount}} 项 | 摘要：{{summary}}",
    "im.summary.partial": "评审覆盖不完整。",
    "im.summary.clean": "未发现需要拦截的问题。摘要：{{summary}}",
    "im.summary.mentions": "相关成员：{{mentions}}",
  },
  en: {
    "im.summary.header": "[AICR Code Review] {{repo}} ({{revision}})",
    "im.summary.counts": "Findings: {{findingCount}} | Summary: {{summary}}",
    "im.summary.partial": "Review coverage is incomplete.",
    "im.summary.clean": "No blocking issues found. Summary: {{summary}}",
    "im.summary.mentions": "Mentions: {{mentions}}",
  },
} as const;

export interface ImSummaryPayload {
  readonly locale: "zh-CN" | "en";
  readonly repo: string;
  readonly revision: string;
  readonly findingCount: number;
  readonly incomplete?: boolean;
  readonly summary: string;
  readonly mentions?: readonly string[];
}

/**
 * Shared IM summary renderer decoupled from WeCom (fixes P01 WeCom template coupling!).
 * Disabling WeCom plugin NEVER breaks Slack, Discord, Telegram, or Feishu rendering.
 */
export function renderImSummaryMessage(input: ImSummaryPayload): string {
  const dict = IM_RENDER_LOCALES[input.locale] ?? IM_RENDER_LOCALES.en;
  // Canonical reports already carry a warning in the review locale, which
  // need not match the destination locale. Direct callers may omit it.
  const warned = Object.values(IM_RENDER_LOCALES).some((locale) => input.summary.trimStart().startsWith(locale["im.summary.partial"]));
  const summary = input.incomplete && !warned ? dict["im.summary.partial"] + "\n" + input.summary : input.summary;
  const vars: Record<string, string> = {
    repo: input.repo,
    revision: input.revision.slice(0, 12),
    findingCount: String(input.findingCount),
    summary,
    mentions: (input.mentions ?? []).join(" "),
  };
  const lines = [
    renderSafeSinglePass(dict["im.summary.header"], vars).rendered,
    input.findingCount > 0 ? renderSafeSinglePass(dict["im.summary.counts"], vars).rendered
      : input.incomplete ? summary : renderSafeSinglePass(dict["im.summary.clean"], vars).rendered,
  ];
  if (input.mentions && input.mentions.length > 0) {
    lines.push(renderSafeSinglePass(dict["im.summary.mentions"], vars).rendered);
  }
  return lines.join("\n");
}

export function verifyImRenderLocaleParity(): BilingualParityReport {
  return validateBilingualParity(IM_RENDER_LOCALES["zh-CN"], IM_RENDER_LOCALES.en);
}

export function listImRenderTemplates(): readonly {
  readonly owner: string;
  readonly name: string;
  readonly locales: readonly string[];
  readonly parityOk: boolean;
  readonly previews: Readonly<Record<string, string>>;
}[] {
  const parity = verifyImRenderLocaleParity();
  return [
    {
      owner: "@aicr/plugin-output-im-render",
      name: "im-summary",
      locales: ["zh-CN", "en"],
      parityOk: parity.ok,
      previews: {
        "zh-CN": Object.entries(IM_RENDER_LOCALES["zh-CN"]).map(([k, v]) => `${k}: ${v}`).join("\n"),
        en: Object.entries(IM_RENDER_LOCALES.en).map(([k, v]) => `${k}: ${v}`).join("\n"),
      },
    },
  ];
}

export function createImRenderPromptSource(): PromptSource {
  const resources: Resource[] = [
    { owner: "aicr.output.im-render", kind: "template", name: "im-summary", version: "1.0.0", locale: "zh-CN", digest: digestStructured(IM_RENDER_LOCALES["zh-CN"]), bodyRef: "im-summary:zh-CN" },
    { owner: "aicr.output.im-render", kind: "template", name: "im-summary", version: "1.0.0", locale: "en", digest: digestStructured(IM_RENDER_LOCALES.en), bodyRef: "im-summary:en" },
  ];
  return {
    async list() {
      return { items: resources, snapshot: "im-render:1.0.0", truncated: false };
    },
    async resolve(input) {
      const found = resources.find((r) => r.name === input.resource && r.locale === input.locale);
      if (!found) throw createSdkError(ErrorCode.NotFound, "errors.template_not_found");
      return found;
    },
    async preview(input) {
      const rendered = renderImSummaryMessage({
        locale: input.vars["locale"] === "en" ? "en" : "zh-CN",
        repo: String(input.vars["repo"] ?? "org/repo"),
        revision: String(input.vars["revision"] ?? "0000000"),
        findingCount: Number(input.vars["findingCount"] ?? 0),
        summary: String(input.vars["summary"] ?? ""),
      });
      return { rendered, digest: digestStructured({ rendered }), unboundVariables: [], estimatedTokens: Math.ceil(rendered.length / 4) };
    },
  };
}

export default definePlugin({
  async activate(ctx) {
    ctx.provide(Port.PromptSource, "im-summary" as ContributionId, createImRenderPromptSource());
  },
});
