import { mkdir, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";

import type { ModelSpec } from "@aicr/llm";

import type { AgentAdapter, AgentCompactionOptions, AgentKind, AgentWebSearchOptions } from "./types.js";

export interface RuntimeBundleInstruction {
  readonly kind: string;
  readonly label: string;
  readonly content: string;
  readonly path?: string;
}

export interface RuntimeBundleSkill {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly path?: string;
}

export interface RuntimeBundleMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export interface RuntimeBundleMcpServer {
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface RuntimeBundleInput {
  readonly adapter: AgentAdapter;
  readonly model: ModelSpec;
  readonly workingDir: string;
  readonly instructions?: readonly RuntimeBundleInstruction[];
  readonly skills?: readonly RuntimeBundleSkill[];
  readonly mcpTools?: readonly RuntimeBundleMcpTool[];
  readonly mcpServers?: readonly RuntimeBundleMcpServer[];
  readonly extraEnvVars?: Readonly<Record<string, string>>;
  readonly compaction?: AgentCompactionOptions;
  readonly webSearch?: AgentWebSearchOptions;
  readonly runId?: string;
  /** Pre-resolved CLI major version for this run (avoids re-probing multi-version adapters). */
  readonly cliMajorVersion?: number;
}

export interface RuntimeBundleManifest {
  readonly version: 1;
  readonly createdAt: string;
  readonly agentKind: AgentKind;
  readonly model: {
    readonly providerId: string;
    readonly modelId: string;
    readonly catalogSource?: string;
    readonly metadataInjection?: "injected" | "delegated" | "not_applicable";
  };
  readonly runId?: string;
  readonly instructions: readonly {
    readonly kind: string;
    readonly label: string;
    readonly path: string;
  }[];
  readonly skills: readonly {
    readonly name: string;
    readonly description: string;
    readonly path: string;
  }[];
  readonly mcpTools: readonly string[];
  readonly envKeys: readonly string[];
  readonly contextCompaction?: {
    readonly enabled: boolean;
    readonly mode: "injected" | "delegated" | "not_applicable";
  };
  readonly webSearch?: {
    readonly enabled: boolean;
    readonly mode: "injected" | "delegated" | "not_applicable";
  };
  /**
   * CLI contract the bundle was generated for when the adapter supports several
   * (OpenCode v1/v2). Absent for adapters with a single contract.
   */
  readonly cliMajorVersion?: number;
  /**
   * Where bundle content was wired into adapter-native discovery surfaces. Makes
   * degradation auditable: adapters without a native MCP/instructions/skills surface
   * show up here as "none" instead of silently relying on prompt-only injection.
   */
  readonly nativeSurfaces?: {
    readonly instructions: readonly string[];
    readonly skills: readonly string[];
    readonly mcp: "config_file" | "cli_flag" | "extension" | "none";
  };
}

export interface RuntimeBundleResult {
  readonly manifest: RuntimeBundleManifest;
  readonly configFiles: ReadonlyMap<string, string>;
  readonly envVars: Readonly<Record<string, string>>;
  readonly workingDir: string;
  readonly manifestPath: string;
  /** CLI contract of the generated config, when the adapter supports several. */
  readonly cliMajorVersion?: number;
}

const INSTRUCTIONS_DIR = "instructions";
export const AGENTS_MD_FILE = "AGENTS.md";
const AGENTS_SKILLS_DIR = ".agents/skills";
const MANIFEST_FILE = "manifest.json";

function sanitizeFilename(label: string): string {
  return label
    .replace(/[/\\]/gu, "_")
    .replace(/[^A-Za-z0-9._-]/gu, "_")
    .replace(/_+/gu, "_")
    .replace(/^_|_$/gu, "")
    .slice(0, 120);
}

/**
 * Agent Skills discovery requires the directory name to be a lowercase,
 * hyphen-separated slug matching the frontmatter `name` (agentskills.io naming
 * rules). Skill names coming from
 * `.agents/skills/<name>/` already conform; this normalizes defensively.
 */
function sanitizeSkillDirName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .replace(/-{2,}/gu, "-");
  return slug.length > 0 ? slug : "skill";
}

function instructionFilePath(instruction: RuntimeBundleInstruction, index: number): string {
  if (instruction.path) {
    return posix.join(INSTRUCTIONS_DIR, `${index}_${sanitizeFilename(instruction.path)}`);
  }

  return posix.join(INSTRUCTIONS_DIR, `${instruction.kind}_${index}.md`);
}

/**
 * Renders the combined repository/agent instructions as a single AGENTS.md at the
 * agent working-directory root for the built-in worker.
 */
function renderAgentsMd(instructions: readonly RuntimeBundleInstruction[]): string {
  const sections = instructions.map((instruction) => {
    const sourceNote = instruction.path ? ` (source: \`${instruction.path}\`)` : "";
    return `## ${instruction.label}${sourceNote}\n\n${instruction.content.trim()}`;
  });
  return [
    "<!-- Generated by AICR materializeRuntimeBundle; do not edit. -->",
    "",
    ...sections,
    "",
  ].join("\n");
}

export async function materializeRuntimeBundle(
  input: RuntimeBundleInput,
): Promise<RuntimeBundleResult> {
  const { adapter, model, workingDir } = input;

  const materialized = await adapter.materializeConfig(model, workingDir, {
    ...(input.compaction ? { compaction: input.compaction } : {}),
    ...(input.webSearch ? { webSearch: input.webSearch } : {}),
    ...(input.cliMajorVersion !== undefined ? { cliMajorVersion: input.cliMajorVersion } : {}),
  });

  const allConfigFiles = new Map(materialized.configFiles);
  const allEnvVars: Record<string, string> = { ...materialized.envVars };

  if (input.extraEnvVars) {
    Object.assign(allEnvVars, input.extraEnvVars);
  }

  const instructionsDir = join(workingDir, INSTRUCTIONS_DIR);
  await mkdir(instructionsDir, { recursive: true });

  const instructions = input.instructions ?? [];
  const manifestInstructions: Array<{ kind: string; label: string; path: string }> = [];
  for (let i = 0; i < instructions.length; i += 1) {
    const instruction = instructions[i]!;
    const relPath = instructionFilePath(instruction, i);
    const absPath = join(workingDir, relPath);

    await mkdir(join(absPath, ".."), { recursive: true });
    await writeFile(absPath, instruction.content, "utf8");

    allConfigFiles.set(relPath, instruction.content);
    manifestInstructions.push({
      kind: instruction.kind,
      label: instruction.label,
      path: relPath,
    });
  }

  const skills = input.skills ?? [];
  const manifestSkills: Array<{ name: string; description: string; path: string }> = [];
  const materializedSkillDirs = new Set<string>();
  for (const skill of skills) {
    // The built-in worker discovers skills in the generated directory.
    const skillDir = sanitizeSkillDirName(skill.name);
    if (materializedSkillDirs.has(skillDir)) {
      throw new TypeError(`Runtime bundle skill names collide after normalization: ${skill.name}`);
    }
    materializedSkillDirs.add(skillDir);
    const relPath = posix.join(AGENTS_SKILLS_DIR, skillDir, "SKILL.md");
    const absPath = join(workingDir, relPath);

    await mkdir(join(absPath, ".."), { recursive: true });
    await writeFile(absPath, skill.content, "utf8");

    allConfigFiles.set(relPath, skill.content);

    manifestSkills.push({
      name: skill.name,
      description: skill.description,
      path: relPath,
    });
  }

  if (instructions.length > 0) {
    const agentsMdContent = renderAgentsMd(instructions);
    await writeFile(join(workingDir, AGENTS_MD_FILE), agentsMdContent, "utf8");
    allConfigFiles.set(AGENTS_MD_FILE, agentsMdContent);

  }

  const mcpToolNames = (input.mcpTools ?? []).map(tool => tool.name);

  const manifest: RuntimeBundleManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    agentKind: adapter.kind,
    model: {
      providerId: model.providerId,
      modelId: model.modelId,
      ...(model.catalogSource ? { catalogSource: model.catalogSource } : {}),
      metadataInjection: "injected",
    },
    ...(input.runId ? { runId: input.runId } : {}),
    instructions: manifestInstructions,
    skills: manifestSkills,
    mcpTools: mcpToolNames,
    envKeys: Object.keys(allEnvVars),
    contextCompaction: { enabled: input.compaction?.auto ?? true, mode: "injected" },
    webSearch: { enabled: input.webSearch?.enabled === true, mode: "injected" },
    nativeSurfaces: {
      instructions: instructions.length ? [AGENTS_MD_FILE] : [],
      skills: skills.length ? [AGENTS_SKILLS_DIR] : [],
      mcp: mcpToolNames.length ? "extension" : "none",
    },
  };

  const manifestRelPath = MANIFEST_FILE;
  const manifestAbsPath = join(workingDir, manifestRelPath);
  const manifestJson = JSON.stringify(manifest, null, 2);
  await writeFile(manifestAbsPath, manifestJson, "utf8");
  allConfigFiles.set(manifestRelPath, manifestJson);

  return {
    manifest,
    configFiles: allConfigFiles,
    envVars: allEnvVars,
    workingDir,
    manifestPath: manifestAbsPath,
  };
}
