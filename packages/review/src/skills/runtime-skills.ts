import { parseDocument } from "yaml";
import { z } from "zod";

import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import { DEFAULT_SKILL_ROUTE_CONFIG, parseSkillFrontmatter, type AutomaticSkill, type Skill, type SkillAuditCandidate } from "@aicr/plugin-sdk/skills";
import { BuiltinTool, type ToolDescriptor, type ToolProvider } from "@aicr/plugin-sdk/contracts/tool";

import type { CommittedResourceAsset } from "../resources/agent-resource-manager.js";
import { buildSeparatedSkillCatalogs, parseUpstreamSkill, resolveManualSkillSelection, type SkillCommandInput } from "./skill-governance.js";

const limits = DEFAULT_SKILL_ROUTE_CONFIG;
const MAX_GUIDANCE_BYTES = 32 * 1024;
const metadata = z.object({ policy: z.object({ allow_implicit_invocation: z.boolean().optional() }).optional() });
const permissions = z.object({
  "allowed-tools": z.union([z.array(z.string()), z.string()]).optional(),
  requires: z.array(z.string()).optional(),
});

export interface SkillResourceContent {
  readonly asset: CommittedResourceAsset;
  readonly content: string;
}

export interface SkillSelectionProjection {
  readonly forced: readonly string[];
  readonly closures: Readonly<Record<string, readonly string[]>>;
  readonly sizes: Readonly<Record<string, number>>;
}

export function projectSkillSelection(projection: SkillSelectionProjection, aliases: readonly string[]): readonly string[] | undefined {
  const selected = new Set<string>();
  for (const alias of [...projection.forced, ...aliases]) {
    const closure = projection.closures[alias];
    if (!Array.isArray(closure)) return undefined;
    for (const id of closure) selected.add(id);
  }
  if (selected.size > limits.max_optional_skills_per_node ||
    [...selected].reduce((bytes, id) => bytes + projection.sizes[id]!, 0) > MAX_GUIDANCE_BYTES) return undefined;
  return [...selected];
}

function parseYaml(text: string): unknown {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length) throw createSdkError(ErrorCode.InvalidContract, "errors.skill_yaml_invalid");
  return doc.toJS({ maxAliasCount: 0 });
}

export function parseSkillResources(resources: readonly SkillResourceContent[], toolNames?: ReadonlySet<string>) {
  const byId = new Map(resources.map((resource) => [resource.asset.id, resource.content]));
  const skills: Skill[] = [];
  const bodies = new Map<string, string>();
  const invalid = [];
  let restricted = false;
  for (const { asset, content } of resources) {
    if (asset.kind !== "skill") continue;
    try {
      const path = asset.path.toLowerCase();
      const directory = asset.path.slice(0, asset.path.lastIndexOf("/"));
      const namespace = asset.id.slice(0, asset.id.indexOf("skill:"));
      const associated = byId.get(`${namespace}skill_policy:${directory}/agents/openai.yaml`);
      const implicit = associated !== undefined ? metadata.parse(parseYaml(associated)).policy?.allow_implicit_invocation : undefined;
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)?.[1] ?? "";
      const controls = permissions.parse(parseYaml(frontmatter) ?? {});
      const declared = controls["allowed-tools"];
      const allowed = typeof declared === "string" ? declared.trim().split(/\s+/u).filter(Boolean) : declared ?? [];
      if (toolNames && allowed.some((name) => !toolNames.has(name))) {
        restricted = true;
        continue;
      }
      const skill = parseUpstreamSkill({
        id: asset.id, owner: namespace || "repository", directoryName: directory.split("/").at(-1) ?? directory,
        markdown: content, format: path.startsWith(".claude/") ? "claude" : path.startsWith(".codex/") ? "codex" : "agent-skills",
        version: asset.digest, bodyRef: asset.blobVersion, scope: "repository",
        requires: controls.requires ?? [],
        ...(implicit !== undefined ? { codexOpenAiYaml: { policy: { allow_implicit_invocation: implicit } } } : {}),
      });
      skills.push(allowed.length ? { ...skill, allowedTools: allowed } : skill);
      bodies.set(skill.id, parseSkillFrontmatter(content).body);
    } catch {
      invalid.push(asset.id);
    }
  }
  return { skills, bodies, invalid, restricted };
}

export function prepareReviewSkills(input: {
  readonly resources: readonly SkillResourceContent[];
  readonly changedPaths: readonly { readonly path: string; readonly oldPath?: string }[];
  readonly tools: readonly ToolDescriptor[];
  readonly provider: ToolProvider;
  readonly routing: boolean;
  readonly forceSkills: readonly string[];
}) {
  const { skills, bodies, invalid, restricted } = parseSkillResources(input.resources, new Set(input.tools.map(({ name }) => name)));
  const named = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const skill of skills) {
    if (named.has(skill.name)) ambiguous.add(skill.name);
    named.set(skill.name, skill.id);
  }
  if (input.forceSkills.some((name) => ambiguous.has(name))) throw createSdkError(ErrorCode.Conflict, "errors.skill_forced_name_ambiguous");
  const views = buildSeparatedSkillCatalogs({ skills, changedPaths: input.changedPaths, forceSkills: input.forceSkills });
  if (views.forceConflicts.length || input.forceSkills.some((requested) =>
    !skills.some((skill) => (skill.id === requested || skill.name === requested) && views.forcedSkillIds.includes(skill.id)))) {
    throw createSdkError(ErrorCode.Denied, "errors.skill_forced_unavailable");
  }
  const skillIds = new Map(skills.map((skill) => [skill.id, skill]));
  const eligible = new Set([...views.aliasToSkillId.values(), ...views.forcedSkillIds]);
  function resolveClosure(id: string, allowed = eligible, visiting = new Set<string>(), result = new Set<string>()): ReadonlySet<string> | undefined {
    const skill = skillIds.get(id);
    if (!skill || !allowed.has(id) || visiting.has(id) || visiting.size >= limits.max_optional_skills_per_node) return undefined;
    if (result.has(id)) return result;
    visiting.add(id);
    for (const requested of skill.requires) {
      const dep = skillIds.has(requested) ? requested : !ambiguous.has(requested) ? named.get(requested) : undefined;
      if (!dep || !resolveClosure(dep, allowed, visiting, result)) return undefined;
    }
    visiting.delete(id);
    result.add(id);
    return result;
  }

  const closures = new Map<string, ReadonlySet<string>>();
  const catalog = views.autoCatalog.filter(({ id }) => {
    const version = views.aliasToSkillId.get(id);
    const closure = version ? resolveClosure(version) : undefined;
    if (!closure) return false;
    closures.set(id, closure);
    return true;
  });
  const forced = views.forcedSkillIds.map((skillId, index) => {
    const closure = resolveClosure(skillId);
    if (!closure) throw createSdkError(ErrorCode.Denied, "errors.skill_forced_dependency_denied");
    const id = `forced-${index}`;
    closures.set(id, closure);
    return id;
  });
  const active = new Set<string>();
  const size = (id: string) => Buffer.byteLength(JSON.stringify({ name: skillIds.get(id)!.name, body: bodies.get(id)! }));
  function activate(ids: readonly string[]) {
    const selected = new Set<string>();
    for (const id of ids) {
      const closure = closures.get(id);
      if (!closure) throw createSdkError(ErrorCode.Denied, "errors.skill_alias_not_available");
      for (const dependency of closure) if (!active.has(dependency)) selected.add(dependency);
    }
    const entries = [...selected].map((id) => ({ name: skillIds.get(id)!.name, body: bodies.get(id)! }));
    if (active.size + selected.size > limits.max_optional_skills_per_node ||
      [...active, ...selected].reduce((bytes, id) => bytes + size(id), 0) > MAX_GUIDANCE_BYTES) {
      throw createSdkError(ErrorCode.QuotaExceeded, "errors.skill_activation_budget_exceeded");
    }
    for (const id of selected) active.add(id);
    return entries;
  }

  const summarize = ({ id, name, preview }: AutomaticSkill) => ({ id, name, preview: preview.slice(0, 2_048) });
  const page = (start: number) => {
    const items = [];
    let bytes = 0;
    for (const skill of catalog.slice(start, start + limits.catalog_page_max_items)) {
      const item = summarize(skill);
      const weight = Buffer.byteLength(JSON.stringify(item));
      if (bytes + weight > limits.catalog_page_max_tokens * 3) break;
      items.push(item);
      bytes += weight;
    }
    const next = start + items.length;
    return { items, ...(items.length && next < catalog.length ? { next } : {}) };
  };

  const first = page(0);
  const guidance = activate(forced);
  if (!input.routing) {
    for (const candidate of catalog) {
      if (active.size >= limits.max_optional_skills_per_node) break;
      try {
        guidance.push(...activate([candidate.id]));
      } catch { /* Leave an optional skill outside the rule budget. */ }
    }
  }
  const descriptors = new Map<string, ToolDescriptor>();
  if (input.routing && catalog.length) {
    for (const [name, description, properties] of [
      [BuiltinTool.ListSkills, "List the next page of eligible skill descriptions.", { cursor: { type: "number", minimum: 0 } }],
      [BuiltinTool.ActivateSkill, "Load relevant skill guidance by its eligible catalogue alias.", { ids: { type: "array", items: { type: "string" } } }],
    ] as const) {
      descriptors.set(name, {
        name, version: "1.0.0", description, inputSchema: { type: "object", properties, additionalProperties: false },
        effects: "read", capabilities: [], maxResultBytes: MAX_GUIDANCE_BYTES, idempotent: true,
      });
    }
  }
  const provider: ToolProvider = {
    async list(params, call) {
      const base = await input.provider.list(params, call);
      const tools = [...base.items, ...descriptors.values()];
      return { ...base, items: tools, snapshot: digestStructured(tools) };
    },
    async resolve(params, call) {
      const tool = descriptors.get(params.toolId);
      if (!tool) return input.provider.resolve(params, call);
      return {
        async describe() { return tool; },
        async *invoke(args, scope) {
          const parsed = args as { readonly ids?: unknown; readonly cursor?: unknown };
          if (params.toolId === BuiltinTool.ActivateSkill && (!Array.isArray(parsed.ids) || !parsed.ids.length || parsed.ids.some((id) => typeof id !== "string"))) {
            throw createSdkError(ErrorCode.InvalidContract, "errors.skill_selection_invalid");
          }
          const cursor = parsed.cursor === undefined ? 0 : Number(parsed.cursor);
          if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > catalog.length) throw createSdkError(ErrorCode.InvalidContract, "errors.skill_cursor_invalid");
          const result = params.toolId === BuiltinTool.ActivateSkill ? activate(parsed.ids as string[]) : page(cursor);
          const summary = JSON.stringify(result);
          yield { kind: "result", toolCallId: scope.callId, contentRef: digestStructured(summary), isError: false, summary };
        },
        async cancel(id: string, scope: Call) {
          return { id, operationId: scope.operationId, state: "confirmed", at: Date.now(), digest: digestStructured(id) };
        },
      };
    },
    dispose: (session, call) => input.provider.dispose(session, call),
  };
  return {
    provider, first, descriptors: [...descriptors.values()], guidance, invalid, eligibleCount: catalog.length,
    manualPolicies: skills.map(({ id, name, digest, requires, invocation }) => ({ id, name, digest, requires, invocation })),
    manualGuidance(selections: SkillCommandInput["selections"]) {
      // Repository skills without a declared parameter schema accept no data.
      if (selections.some(({ args }) => Object.keys(args).length)) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.skill_manual_arguments_unsupported");
      }
      const resolved = resolveManualSkillSelection(skills, selections);
      const text = JSON.stringify(resolved.map(({ id, name }) => ({ name, body: bodies.get(id)! })));
      if (Buffer.byteLength(text) > MAX_GUIDANCE_BYTES) throw createSdkError(ErrorCode.QuotaExceeded, "errors.skill_activation_budget_exceeded");
      return text;
    },
    selectionCandidates: catalog.slice(0, first.items.length).map((candidate) => ({
      candidate, skill: skillIds.get(views.aliasToSkillId.get(candidate.id)!)!,
    })),
    auditCatalog(includeSuggestionEvidence = false) {
      const permitted = new Set(skills.filter(({ invocation }) => invocation.allowModelAuto).map(({ id }) => id));
      const eligibleIds = new Set([...closures.values()].flatMap((values) => [...values]));
      const candidates: SkillAuditCandidate[] = [];
      let bytes = 0;
      for (const skill of skills) {
        if (!resolveClosure(skill.id, permitted)) continue;
        const item = { id: skill.id, description: skill.author.description, eligible: eligibleIds.has(skill.id),
          ...(includeSuggestionEvidence && !eligible.has(skill.id) && !skill.requires.length && skill.paths?.length
            ? { pathExclusion: { name: skill.name, digest: skill.digest, rules: skill.paths } } : {}),
          ...(includeSuggestionEvidence && eligibleIds.has(skill.id) && !skill.requires.length ? { descriptionVersion: skill.digest } : {}),
        };
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > 48 * 1024 || candidates.length >= 96) return { candidates, complete: false, guidanceKnown: false };
        candidates.push(item);
      }
      return { candidates, complete: true, guidanceKnown: !restricted && !invalid.length && candidates.length === skills.length };
    },
    selectionProjection(): SkillSelectionProjection {
      const resolved = [...closures].map(([alias, values]) => [alias, [...values]] as const);
      const ids = new Set(resolved.flatMap(([, values]) => values));
      return { forced, closures: Object.fromEntries(resolved), sizes: Object.fromEntries([...ids].map((id) => [id, size(id)])) };
    },
    activateInitial(ids: readonly string[]) {
      try {
        guidance.push(...activate(ids));
        return true;
      } catch (error) {
        if (error instanceof SdkError && error.code === ErrorCode.QuotaExceeded) return false;
        throw error;
      }
    },
    restoreActive(ids: readonly string[]) {
      for (const id of ids) {
        if (!eligible.has(id)) throw createSdkError(ErrorCode.Denied, "errors.skill_snapshot_mismatch");
        active.add(id);
      }
    },
    activeIds: () => [...active],
  };
}
