import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MODEL_PROVIDER_PRESETS, getModelCatalogBundledSnapshotPath,
  parseModelsDevApiJson, mapCatalogEntryToModelSpecFields, type ModelSpec,
} from "@aicr/llm";
import { createAgentAdapter, materializeRuntimeBundle } from "../src/index.js";

const catalog = parseModelsDevApiJson(JSON.parse(await readFile(getModelCatalogBundledSnapshotPath(), "utf8")));
let root: string;
beforeAll(async () => {
  const parent = resolve("build/tmp");
  await mkdir(parent, { recursive: true });
  root = await mkdtemp(join(parent, "provider-bundles-"));
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

describe.each(MODEL_PROVIDER_PRESETS)("$id runtime configuration", preset => {
  const modelId = preset.suggestedModels[0]!;
  const entry = catalog.get(`${preset.catalogProvider}/${modelId}`)!;
  const model: ModelSpec = {
    ...mapCatalogEntryToModelSpecFields(entry, "bundled"),
    providerId: `custom-${preset.id}`, providerKind: preset.kind, modelId,
    baseUrl: preset.baseUrl, apiKeyEnv: preset.apiKeyEnv,
    extraHeaders: { "X-Review-Tenant": "fixture" },
  };
  it("keeps provider credentials on the host with the built-in runtime", async () => {
    const workingDir = join(root, preset.id);
    const bundle = await materializeRuntimeBundle({ adapter: createAgentAdapter({ kind: "builtin" }), model, workingDir });
    expect(bundle.manifest.agentKind).toBe("builtin");
    expect(bundle.manifest.model).toMatchObject({ providerId: model.providerId, modelId, catalogSource: "bundled", metadataInjection: "injected" });
    expect(bundle.manifest.envKeys).not.toContain(preset.apiKeyEnv);
    expect(bundle.configFiles.has("manifest.json")).toBe(true);
    expect(bundle.configFiles.size).toBe(1);
  });
});
