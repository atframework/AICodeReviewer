import { describe, expect, it } from "vitest";

import { parseEffectiveConfig } from "../src/config.js";
import { mergeConfigSources, minimumDatabaseFormatForChangeset, validateDatabaseDocument } from "../src/config-source.js";
import { prepareConfigPublication } from "../src/config-publish.js";

describe("configuration reader/writer window", () => {
  it.each([0, -1, 1.5, 5, Number.NaN, Number.POSITIVE_INFINITY])("rejects unsupported format %s before reading or preparing a write", (formatVersion) => {
    for (const run of [
      () => validateDatabaseDocument({}, formatVersion),
      () => parseEffectiveConfig({}, formatVersion),
      () => prepareConfigPublication({ namespace: "test", baseRevision: null, operationId: "bad-version", actor: "test",
        fileDigest: "a".repeat(64), current: {}, operations: [], formatVersion }),
    ]) {
      expect(run).toThrowError(expect.objectContaining({ code: "unsupported_config_version" }));
    }
  });

  it.each([1, 2, 3, 4])("preserves supported document format %s", (version) => {
    expect(validateDatabaseDocument({}, version)).toEqual({});
  });

  it.each([
    { globals: { agent: { default: "builtin" } } },
    { workspaceOverrides: { ws: { trigger_tokens: 80_000 } } },
  ])("fences new Agent settings from pre-v4 readers", (document) => {
    expect(() => validateDatabaseDocument(document, 3)).toThrowError(expect.objectContaining({ code: "unsupported_config_version" }));
    expect(validateDatabaseDocument(document, 4)).toEqual(document);
  });

  it.each([
    ["default", ["workspaces", "defaults", "agent", "default"], "builtin"],
    ["compaction leaf", ["workspaces", "defaults", "agent", "context_compaction", "trigger_tokens"], 100_000],
    ["compaction object", ["workspaces", "defaults", "agent", "context_compaction"], { trigger_tokens: 100_000 }],
    ["agent object", ["workspaces", "defaults", "agent"], { default: "builtin" }],
  ] as const)("requires format 4 for default agent %s writes", (_name, path, value) => {
    expect(minimumDatabaseFormatForChangeset([{ op: "set", path, value }])).toBe(4);
  });

  it("keeps defaults, database workspaces and routes with SearXNG readable at format 3", () => {
    const web_search = { searxng: { endpoint: "https://search.example" }, credentials: { searxng_token: "SEARCH_KEY" } };
    const document = {
      globals: { workspaces: { defaults: { agent: { web_search } } } },
      entities: {
        workspaces: { ws: { id: "ws", name: "ws", enabled: true, value: { agent: { web_search } } } },
        routes: { restore: { id: "restore", name: "restore", enabled: true,
          value: { id: "restore", workspace: "ws", analysis: { agent: { web_search } } } } },
      },
    };
    // These generic agent fields predate v4; only file-owned workspaceOverrides need the newer gate.
    expect(validateDatabaseDocument(document, 3)).toEqual(document);
    const merged = mergeConfigSources({ database: document, formatVersion: 3 });
    const effective = parseEffectiveConfig(merged.document, 3);
    expect(effective.workspaces.defaults.agent?.web_search).toEqual(web_search);
    expect(effective.workspaces.instances.ws?.agent?.web_search).toEqual(web_search);
    expect(effective.routing?.rules[0]?.analysis?.agent?.web_search).toEqual(web_search);
  });

  it("keeps legacy changesets at format 2", () => {
    expect(minimumDatabaseFormatForChangeset([{ op: "set", path: ["review", "max_files"], value: 25 }])).toBe(2);
  });
});
