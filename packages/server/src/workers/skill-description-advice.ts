import { selectDescriptionExcerpts } from "@aicr/plugin-policy-skills";
import { ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import type { ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import { parseSkillResources, type AgentResourceManager, type ReviewRunRecord } from "@aicr/review";
import { redactSecrets } from "@aicr/runtime";

import type { DescriptionAdviceEvidence } from "./skill-audit.js";

const DESCRIPTION_LIMIT = 1024;
const DESCRIPTION_REASON = {
  "zh-CN": "{skill} 的正文已说明适用条件，可纳入描述。",
  en: "Use the existing instructions to clarify when {skill} applies.",
} as const;
const singleLine = (text: string) => text.trim().replace(/\s+/gu, " ");

export async function suggestSkillDescription(input: {
  readonly evidence: DescriptionAdviceEvidence;
  readonly run: ReviewRunRecord;
  readonly resources: AgentResourceManager;
  readonly model: Pick<ModelProvider, "complete">;
  readonly modelRef: string;
  readonly locale: "zh-CN" | "en";
}, call: Call) {
  const { evidence, run, resources, model, modelRef, locale } = input;
  const snapshot = run.resourceSnapshot;
  const asset = snapshot?.assets.find((entry) => entry.kind === "skill" && entry.id === evidence.id);
  if (!snapshot || !asset) return undefined;
  const directory = asset.path.slice(0, asset.path.lastIndexOf("/"));
  const policy = snapshot.assets.find((entry) => entry.kind === "skill_policy" && entry.path === directory + "/agents/openai.yaml");
  const assetIds = [asset.id, ...(policy ? [policy.id] : [])];
  const records = await resources.loadAssets({ workspaceUid: run.workspaceUid, manifestId: snapshot.manifest.id, assetIds }, call);
  const raw = records.find((entry) => entry.asset.id === asset.id)?.content;
  if (!raw || redactSecrets(raw).classes.length) return undefined;
  const { skills, bodies } = parseSkillResources(records);
  const skill = skills.find((candidate) => candidate.id === evidence.id && candidate.digest === evidence.digest);
  const body = bodies.get(evidence.id);
  if (!skill?.invocation.allowModelAuto || skill.requires.length || !body) return undefined;
  let excerpts: readonly string[];
  try {
    excerpts = await selectDescriptionExcerpts({ model, modelRef, author: skill.author, body }, call);
  } catch (error) {
    if (error instanceof SdkError && error.code === ErrorCode.InvalidContract) return undefined;
    throw error;
  }
  // A description suggestion must carry the source's explicit restrictions along with its applicability text.
  const guards = /^\s*(?:[-*]\s+)?(?:only\b|unless\b|do not\b|never\b|仅|不得|禁止|不要)/iu;
  if (body.split(/\r?\n/u).some((line) => guards.test(line) && !excerpts.includes(line.trim()))) return undefined;
  const additions = excerpts.map(singleLine).filter((line) => !singleLine(skill.author.description).includes(line));
  if (!additions.length) return undefined;
  const description = singleLine(skill.author.description + " " + additions.join(" "));
  if (description.length > DESCRIPTION_LIMIT) return undefined;
  const markdown = [
    "--- description: " + JSON.stringify(skill.author.description),
    "+++ description: " + JSON.stringify(description),
  ].join("\n");
  const rationale = DESCRIPTION_REASON[locale].replace("{skill}", () => skill.name);
  return { rationale, markdown };
}
