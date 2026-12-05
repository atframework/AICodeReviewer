import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentAdapter, materializeRuntimeBundle } from "../src/index.js";
import { createAnthropicTranslator, createBedrockTranslator } from "../src/model-translator.js";

describe("literal provider keys", () => {
  it("injects a literal key for the anthropic translator instead of an env reference", () => {
    const translated = createAnthropicTranslator("anthropic-main").translate({
      providerKind: "anthropic",
      providerId: "anthropic-main",
      modelId: "claude-sonnet-4-5",
      apiKey: "sk-ant-literal",
      contextWindow: 200000,
      maxOutputTokens: 64000,
    });
    expect(translated.envVars.ANTHROPIC_API_KEY).toBe("sk-ant-literal");
  });

  it("injects bedrock literals for the bedrock translator", () => {
    const translated = createBedrockTranslator("bedrock-main").translate({
      providerKind: "bedrock",
      providerId: "bedrock-main",
      modelId: "anthropic.claude-3-5-sonnet",
      awsAccessKey: "AKIA_LITERAL",
      awsSecretKey: "aws-secret-literal",
      contextWindow: 200000,
      maxOutputTokens: 8192,
    });
    expect(translated.envVars.AWS_ACCESS_KEY_ID).toBe("AKIA_LITERAL");
    expect(translated.envVars.AWS_SECRET_ACCESS_KEY).toBe("aws-secret-literal");
  });

  it("keeps a literal key out of the built-in worker bundle", async () => {
    const workingDir = await mkdtemp(join(tmpdir(), "aicr-builtin-literal-"));
    try {
      const result = await materializeRuntimeBundle({
        adapter: createAgentAdapter({ kind: "builtin" }), workingDir,
        model: { providerKind: "openai_compatible", providerId: "fixture", modelId: "fixture",
          apiKey: "fixture-key-literal" },
        webSearch: { enabled: true, credentials: { brave: { value: "fixture-search-literal" } } },
      });
      expect(JSON.stringify([...result.configFiles])).not.toContain("fixture-key-literal");
      expect(JSON.stringify(result.envVars)).not.toContain("fixture-key-literal");
      expect(JSON.stringify(result.envVars)).not.toContain("fixture-search-literal");
    } finally {
      await rm(workingDir, { recursive: true, force: true });
    }
  });
});
