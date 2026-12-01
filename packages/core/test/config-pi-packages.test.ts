import { describe, expect, it } from "vitest";
import {
  applyConfigChangeset, collectFileEntityIds, mergeConfigSources, mergePiPackagePolicies, minimumDatabaseFormatForChangeset,
  parseConfigDocumentText, parseEffectiveConfig, PI_RELEASE_PACKAGES, validateDatabaseDocument, workspaceConfigFileSchema,
} from "../src/index.js";

const file = parseConfigDocumentText(`
agent:
  default: builtin
  packages:
    "@example/review": { source: "npm:@example/review", version: "^2.1.0", auto_update: true }
  plugins:
    "@example/review": { resources: { extensions: ["+extensions/review.ts"], skills: ["skills"] } }
workspaces:
  defaults:
    agent:
      plugins:
        "@example/review": { phases: [complex_review, followup] }
  instances:
    payments:
      agent:
        plugins:
          "@example/review": { resources: { skills: [] } }
    docs: {}
`).document;

describe("Pi package configuration", () => {
  const path = (workspace: string, ...suffix: string[]) => ["workspaces", "instances", workspace, "agent", ...suffix];
  const id = "@example/review";
  it("overlays individual DB leaves onto YAML, keeps source ownership independent, and resets back to YAML", () => {
    const operations = [
      { op: "set", path: path("payments", "packages", id, "auto_update"), value: false },
      { op: "set", path: path("docs", "plugins", id, "enabled"), value: false },
      { op: "set", path: ["workspaces", "defaults", "agent", "plugins", id, "phases"], value: ["complex_review"] },
    ] as const;
    const fileEntityIds = collectFileEntityIds(file);
    expect(minimumDatabaseFormatForChangeset(operations)).toBe(4);
    const database = applyConfigChangeset({}, operations, { fileEntityIds, formatVersion: 4 });
    expect(() => validateDatabaseDocument(database, 3)).toThrow(/format 4/u);
    const resolve = (workspace: string, stored: typeof database) => {
      const config = parseEffectiveConfig(mergeConfigSources({ file, database: stored, formatVersion: 4 }).document, 4);
      return mergePiPackagePolicies([
        { owner: "global", policy: config.agent },
        { owner: "workspace-defaults", policy: config.workspaces.defaults.agent },
        { owner: `workspace:${workspace}`, policy: config.workspaces.instances[workspace]!.agent },
      ]).find(entry => entry.name === id);
    };
    expect(resolve("payments", database)).toMatchObject({
      owner: "workspace:payments", parentOwner: "global", freezesParent: true, version: "^2.1.0", autoUpdate: false,
      enabled: true, phases: ["complex_review"], resources: { extensions: ["+extensions/review.ts"], skills: [] },
    });
    expect(resolve("docs", database)).toMatchObject({ owner: "global", enabled: false, autoUpdate: true });
    const reset = applyConfigChangeset(database, operations.map(operation => ({ op: "unset", path: operation.path })), { fileEntityIds, formatVersion: 4 });
    expect(resolve("payments", reset)).toMatchObject({ owner: "global", phases: ["complex_review", "followup"], resources: { skills: [] } });
    expect(resolve("docs", reset)).toMatchObject({ owner: "global", enabled: true, autoUpdate: true });
  });

  it("allows scoped npm names, refuses alternate identities and protects the required MCP policy", () => {
    expect(parseConfigDocumentText(`
agent:
  packages:
    "@one/review": { source: "npm:@one/review@~1.2.3" }
    "@two/review": { source: "npm:@two/review", version: "2.0.0" }`).config.agent.packages).toBeDefined();
    expect(() => parseConfigDocumentText(`
agent:
  packages:
    "@one/review": { source: "npm:@two/review" }`)).toThrow(/canonical package name/u);
    expect(() => parseConfigDocumentText(`
agent:
  plugins:
    pi-mcp-adapter: { enabled: false }`)).toThrow(/required AICR MCP/u);
    expect(() => parseConfigDocumentText(`
agent:
  package_store: { retry_delays_hours: [24, 6] }`)).toThrow(/non-decreasing/u);
    expect(workspaceConfigFileSchema.safeParse({ agent: { packages: { "pi-lens": { version: "4.5.3" } } } }).success).toBe(false);
  });

  it.each(Object.keys(PI_RELEASE_PACKAGES))("pins release package %s while allowing plugin-only activation", (name) => {
    const declarations = [
      { version: "1.2.3" },
      { source: `npm:${name}` },
      { source: `npm:${name}@^1.2.3` },
      { auto_update: true },
    ];
    for (const owner of ["global", "workspace-defaults", "workspace:ws"]) {
      for (const declaration of declarations) {
        expect(() => mergePiPackagePolicies([{ owner, policy: { packages: { [name]: declaration } } }]))
          .toThrow(new RegExp(`${name}.*pinned.*${owner}`, "u"));
      }
    }
    const selected = mergePiPackagePolicies([
      { owner: "workspace:ws", policy: { plugins: { [name]: { enabled: true } } } },
    ]).find(entry => entry.name === name);
    expect(selected).toMatchObject({ name, owner: "release", version: PI_RELEASE_PACKAGES[name as keyof typeof PI_RELEASE_PACKAGES], enabled: true });
  });

  it("rejects a leading zero in a numeric prerelease but accepts other prerelease identifiers", () => {
    const declaration = (version: string) => parseConfigDocumentText(`
agent:
  packages:
    "pi-review": { source: "npm:pi-review", version: "${version}" }`);
    expect(() => declaration("1.2.3-01")).toThrow(/exact version/u);
    expect(declaration("1.2.3-1").config.agent.packages?.["pi-review"]?.version).toBe("1.2.3-1");
    expect(declaration("1.2.3-alpha.01").config.agent.packages?.["pi-review"]?.version).toBe("1.2.3-alpha.01");
    expect(() => parseConfigDocumentText(`
agent:
  packages:
    "pi-review": { source: "npm:pi-review@1.2.3-01" }`)).toThrow(/source version must be valid/u);
  });
});
