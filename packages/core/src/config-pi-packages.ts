import { z } from "zod";

export const PI_RELEASE_PACKAGES = Object.freeze({
  "pi-lens": "4.5.3",
  "pi-mcp-adapter": "7.0.1",
  "pi-subagents": "0.90.0",
  "pi-web-access": "0.48.0",
});

export const piPackageNameSchema = z.string().max(214)
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u)
  .refine(name => name !== "constructor" && name !== "prototype", "Expected a safe npm package name.");
const sourcePattern = /^(?:npm:)((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([^@]+))?$/u;
const numberPart = "(?:0|[1-9][0-9]*)";
const versionPattern = new RegExp(`^([~^]?)${numberPart}\\.${numberPart}\\.${numberPart}$`, "u");
const exactVersionPattern = new RegExp(`^${numberPart}\\.${numberPart}\\.${numberPart}(?:-(?!0[0-9]+(?:\\.|\\+|$))[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`, "u");
const isSelector = (selector: string): boolean => versionPattern.test(selector) || exactVersionPattern.test(selector);

export const piPackageDeclarationFields = {
  source: z.string().max(512).refine(value => sourcePattern.test(value), "Expected npm:<package> or npm:<package>@<version>."),
  version: z.string().max(128).refine(isSelector, "Expected an exact version, a ~patch range, or a ^compatible range."),
  auto_update: z.boolean(),
};
export const piPackageDeclarationSchema = z.strictObject(piPackageDeclarationFields).partial();
export const piPackageMapSchema = z.record(piPackageNameSchema, piPackageDeclarationSchema)
  .superRefine((map, context) => {
    if (Object.keys(map).length > 64) context.addIssue({ code: "custom", message: "At most 64 packages per scope." });
    for (const [name, declaration] of Object.entries(map)) {
      const reference = declaration.source === undefined ? undefined : sourcePattern.exec(declaration.source);
      if (reference?.[1] !== undefined && reference[1] !== name) {
        context.addIssue({ code: "custom", path: [name, "source"], message: "The npm source must use the canonical package name of this entry." });
      }
      const shorthand = reference?.[2];
      if (shorthand !== undefined && (!isSelector(shorthand) || (declaration.version !== undefined && declaration.version !== shorthand))) {
        context.addIssue({ code: "custom", path: [name, "source"], message: "The source version must be valid and agree with the version field." });
      }
    }
  });
export const piPluginPhaseSchema = z.enum(["simple_review", "complex_review", "followup", "long_task"]);
const resourcePatterns = z.array(z.string().min(1).max(256)).max(64);
export const piPluginResourceFields = {
  extensions: resourcePatterns,
  skills: resourcePatterns,
  prompts: resourcePatterns,
  themes: resourcePatterns,
};
export const piPluginFields = {
  enabled: z.boolean(),
  phases: z.array(piPluginPhaseSchema).max(4).refine(phases => new Set(phases).size === phases.length, "Duplicate phase."),
  resources: z.strictObject(piPluginResourceFields).partial(),
};
export const piPluginPolicySchema = z.strictObject(piPluginFields).partial();
export const piPluginMapSchema = z.record(piPackageNameSchema, piPluginPolicySchema)
  .refine(map => Object.keys(map).length <= 64, "At most 64 plugin policies per scope.");

export const piPackageStoreSchema = z.strictObject({
  check_interval_hours: z.number().int().min(6).max(168).optional(),
  retry_delays_hours: z.array(z.number().int().min(6).max(168)).min(1).max(3)
    .refine(delays => delays.every((delay, index) => index === 0 || delay >= delays[index - 1]!), "Retry delays must be non-decreasing.")
    .optional(),
});

export type PiPackageDeclaration = z.infer<typeof piPackageDeclarationSchema>;
export type PiPluginPolicy = z.infer<typeof piPluginPolicySchema>;
export type PiPluginPhase = z.infer<typeof piPluginPhaseSchema>;
export type PiPackagePolicyLayer = {
  packages?: z.infer<typeof piPackageMapSchema> | undefined;
  plugins?: z.infer<typeof piPluginMapSchema> | undefined;
};

export function piPackageSourceVersion(source: string | undefined): string | undefined {
  return source === undefined ? undefined : sourcePattern.exec(source)?.[2];
}

export interface PiPackageSelection {
  readonly name: string;
  readonly source: string;
  readonly version?: string | undefined;
  readonly autoUpdate: boolean;
  readonly owner: string;
  readonly parentOwner?: string | undefined;
  readonly freezesParent: boolean;
  readonly enabled: boolean;
  readonly phases: readonly PiPluginPhase[];
  readonly resources: NonNullable<PiPluginPolicy["resources"]>;
}

/** Resolve policy leaves without doing registry I/O or taking input from reviewed repositories. */
export function mergePiPackagePolicies(layers: readonly { readonly owner: string; readonly policy?: PiPackagePolicyLayer | undefined }[]): PiPackageSelection[] {
  const entries = new Map<string, PiPackageSelection>(Object.entries(PI_RELEASE_PACKAGES).map(([name, version]) => [
    name, { name, source: `npm:${name}`, version, autoUpdate: false, owner: "release",
      freezesParent: false, enabled: name === "pi-mcp-adapter" || name === "pi-web-access", phases: name === "pi-mcp-adapter"
        ? ["simple_review", "complex_review", "followup", "long_task"] : ["complex_review"], resources: {} },
  ]));
  for (const { owner, policy } of layers) {
    const names = new Set([...Object.keys(policy?.packages ?? {}), ...Object.keys(policy?.plugins ?? {})]);
    for (const name of names) {
      const prior = entries.get(name);
      const pkg = policy?.packages?.[name];
      const runtime = policy?.plugins?.[name];
      if (Object.hasOwn(PI_RELEASE_PACKAGES, name) && pkg !== undefined) {
        throw new Error(`Pi package ${name} is pinned by this AICR release; remove its packages override in ${owner}. Use plugins only for activation.`);
      }
      if (!prior && pkg?.source === undefined) throw new Error(`Pi package ${name} requires a source in ${owner}.`);
      const ownsVersion = pkg?.source !== undefined || pkg?.version !== undefined || pkg?.auto_update !== undefined;
      const version = pkg?.version ?? piPackageSourceVersion(pkg?.source) ?? prior?.version;
      const enabled = runtime?.enabled ?? prior?.enabled ?? true;
      if (name === "pi-mcp-adapter" && (!enabled || runtime?.phases !== undefined || runtime?.resources !== undefined)) {
        throw new Error(`The required AICR MCP adapter activation cannot be altered in ${owner}.`);
      }
      entries.set(name, {
        name, source: `npm:${name}`, version, autoUpdate: pkg?.auto_update ?? prior?.autoUpdate ?? false,
        owner: ownsVersion ? owner : prior!.owner,
        parentOwner: ownsVersion ? prior?.owner : prior?.parentOwner,
        freezesParent: ownsVersion
          ? pkg?.auto_update === false && pkg.version === undefined && pkg.source === undefined
          : prior?.freezesParent ?? false,
        enabled, phases: runtime?.phases ?? prior?.phases ?? ["complex_review"],
        resources: { ...prior?.resources, ...runtime?.resources },
      });
    }
  }
  return [...entries.values()].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}
