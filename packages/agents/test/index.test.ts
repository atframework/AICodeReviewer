import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentPackageName, builtinCompactionThreshold, createOpenAICompatibleTranslator, createAnthropicTranslator,
  createVertexAiTranslator, createBedrockTranslator, createAgentAdapter, materializeRuntimeBundle,
  type RuntimeBundleInstruction, type RuntimeBundleSkill, type RuntimeBundleMcpTool,
} from "../src/index.js";
import { builtinCompactionReserve, builtinRequestExceedsContext, builtinSettlementSucceeded } from "../src/builtin.js";

describe("@aicr/agents", () => {
  it("uses the lowest of the model window, token setting and percentage for built-in compaction", () => {
    expect(builtinCompactionThreshold(131_072)).toBe(98_304);
    expect(builtinCompactionThreshold(1_048_576)).toBe(262_144);
    expect(builtinCompactionThreshold(131_072, { auto: true, thresholdTokens: 60_000, thresholdPercent: 82 })).toBe(60_000);
    expect(builtinCompactionThreshold(16_000, { auto: true, thresholdTokens: 50_000, thresholdPercent: 100 })).toBe(16_000);
  });
  it("does not let a normal assistant stop overwrite aborted settlement", () => {
    expect(builtinSettlementSucceeded(true, true, "stop")).toBe(false);
    expect(builtinSettlementSucceeded(true, false, "stop")).toBe(true);
    expect(builtinSettlementSucceeded(false, false, "stop")).toBe(false);
  });
  it("covers output reserve and preserves trigger equality when threshold reserve dominates", () => {
    const outputReserve = builtinCompactionReserve(1_000, 700, 400);
    expect(outputReserve).toBe(400);
    expect(600 > 1_000 - outputReserve).toBe(false);
    expect(601 > 1_000 - outputReserve).toBe(true);
    const thresholdReserve = builtinCompactionReserve(1_000, 700, 100);
    expect(thresholdReserve).toBe(301);
    expect(699 > 1_000 - thresholdReserve).toBe(false);
    expect(700 > 1_000 - thresholdReserve).toBe(true);
    expect(701 > 1_000 - thresholdReserve).toBe(true);
  });
  it("allows the exact context budget and rejects one estimated token over it", () => {
    expect(builtinRequestExceedsContext("a".repeat(39 * 4), 50, 11)).toBe(false);
    expect(builtinRequestExceedsContext("a".repeat(40 * 4), 50, 10)).toBe(false);
    expect(builtinRequestExceedsContext("a".repeat(41 * 4), 50, 10)).toBe(true);
  });
  it("exports the package name", () => {
    expect(agentPackageName).toBe("@aicr/agents");
  });
});

describe("createAgentAdapter", () => {
  it("creates the built-in adapter", () => {
    expect(createAgentAdapter({ kind: "builtin" }).kind).toBe("builtin");
  });

  it.each(["kilo", "opencode", "zoo", "copilot-cli", "claude-code", "pi", "oh-my-pi"] as const)(
    "rejects the retired %s Agent launcher",
    (kind) => expect(() => createAgentAdapter({ kind })).toThrow("External Agent execution is retired"),
  );
});

describe("createOpenAICompatibleTranslator", () => {
  it("translates ModelSpec to ModelConfigTranslation", () => {
    const translator = createOpenAICompatibleTranslator("my-provider");
    const result = translator.translate({
      providerKind: "openai_compatible",
      providerId: "my-provider",
      modelId: "gpt-4o",
      baseUrl: "https://api.openai.com/v1",
    });

    expect(result.providerId).toBe("my-provider");
    expect(result.modelId).toBe("gpt-4o");
    expect(result.cliFlags).toContain("--provider");
    expect(result.cliFlags).toContain("my-provider");
    expect(result.cliFlags).toContain("--model");
    expect(result.cliFlags).toContain("gpt-4o");

    const config = JSON.parse(result.configJson);
    expect(config.id).toBe("my-provider");
    expect(config.baseUrl).toBe("https://api.openai.com/v1");
  });

  it("uses options baseUrl as fallback", () => {
    const translator = createOpenAICompatibleTranslator("p", {
      baseUrl: "https://fallback.example.com/v1",
    });
    const result = translator.translate({
      providerKind: "openai_compatible",
      providerId: "p",
      modelId: "m",
    });

    const config = JSON.parse(result.configJson);
    expect(config.baseUrl).toBe("https://fallback.example.com/v1");
  });

  it("prefers model baseUrl over options baseUrl", () => {
    const translator = createOpenAICompatibleTranslator("p", {
      baseUrl: "https://fallback.example.com/v1",
    });
    const result = translator.translate({
      providerKind: "openai_compatible",
      providerId: "p",
      modelId: "m",
      baseUrl: "https://primary.example.com/v1",
    });

    const config = JSON.parse(result.configJson);
    expect(config.baseUrl).toBe("https://primary.example.com/v1");
  });

  it("includes extraParams in config", () => {
    const translator = createOpenAICompatibleTranslator("p");
    const result = translator.translate({
      providerKind: "openai_compatible",
      providerId: "p",
      modelId: "m",
      extraParams: { temperature: 0.7, top_p: 0.9 },
    });

    const config = JSON.parse(result.configJson);
    expect(config.temperature).toBe(0.7);
    expect(config.top_p).toBe(0.9);
  });

  it("includes organization when present", () => {
    const translator = createOpenAICompatibleTranslator("p");
    const result = translator.translate({
      providerKind: "openai_compatible",
      providerId: "p",
      modelId: "m",
      organization: "org-abc",
    });

    const config = JSON.parse(result.configJson);
    expect(config.organization).toBe("org-abc");
  });

  it("uses options apiKeyEnv when model does not override it", () => {
    const translator = createOpenAICompatibleTranslator("p", {
      apiKeyEnv: "OPENAI_API_KEY",
    });
    const result = translator.translate({
      providerKind: "openai_compatible",
      providerId: "p",
      modelId: "m",
    });

    expect(result.envVars.OPENAI_API_KEY).toBe("${OPENAI_API_KEY}");
  });
});

describe("createAnthropicTranslator", () => {
  it("translates Anthropic ModelSpec with API key env vars", () => {
    const translator = createAnthropicTranslator("anthropic-prod");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "anthropic-prod",
      modelId: "claude-sonnet-4",
      apiKeyEnv: "MY_ANTHROPIC_KEY",
      baseUrl: "https://api.anthropic.com",
    });

    expect(result.providerId).toBe("anthropic-prod");
    expect(result.modelId).toBe("claude-sonnet-4");
    expect(result.envVars.ANTHROPIC_API_KEY).toBe("${MY_ANTHROPIC_KEY}");
    expect(result.envVars.ANTHROPIC_BASE_URL).toBe("https://api.anthropic.com");
    expect(result.cliFlags).toContain("--model");
    expect(result.cliFlags).toContain("claude-sonnet-4");
  });

  it("defaults API key to ANTHROPIC_API_KEY when not specified", () => {
    const translator = createAnthropicTranslator("p");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
    });

    expect(result.envVars.ANTHROPIC_API_KEY).toBe("${ANTHROPIC_API_KEY}");
  });

  it("uses options baseUrl as fallback", () => {
    const translator = createAnthropicTranslator("p", {
      baseUrl: "https://proxy.example.com",
    });
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
    });

    expect(result.envVars.ANTHROPIC_BASE_URL).toBe("https://proxy.example.com");
  });

  it("prefers model baseUrl over options baseUrl", () => {
    const translator = createAnthropicTranslator("p", {
      baseUrl: "https://proxy.example.com",
    });
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
      baseUrl: "https://api.anthropic.com",
    });

    expect(result.envVars.ANTHROPIC_BASE_URL).toBe("https://api.anthropic.com");
  });

  it("does not translate anthropicVersion (no such Claude Code env override)", () => {
    const translator = createAnthropicTranslator("p");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
      anthropicVersion: "2025-01-01",
    });

    expect(result.envVars.ANTHROPIC_VERSION).toBeUndefined();
  });

  it("includes anthropicBeta as comma-separated ANTHROPIC_BETAS", () => {
    const translator = createAnthropicTranslator("p");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
      anthropicBeta: ["prompt-caching-tool", "output-128k"],
    });

    expect(result.envVars.ANTHROPIC_BETAS).toBe("prompt-caching-tool,output-128k");
  });

  it("includes thinking budget via MAX_THINKING_TOKENS and pins adaptive thinking off", () => {
    const translator = createAnthropicTranslator("p");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
      thinking: { enabled: true, budgetTokens: 4096 },
    });

    expect(result.envVars.MAX_THINKING_TOKENS).toBe("4096");
    expect(result.envVars.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBe("1");
    expect(result.cliFlags).not.toContain("--thinking");
  });

  it("includes max_tokens from extraParams as CLAUDE_CODE_MAX_OUTPUT_TOKENS", () => {
    const translator = createAnthropicTranslator("p");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
      extraParams: { max_tokens: 8192, temperature: 0.7 },
    });

    expect(result.envVars.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("8192");

    const config = JSON.parse(result.configJson);
    expect(config.temperature).toBe(0.7);
    expect(config.max_tokens).toBe(8192);
  });

  it("derives Claude Code limits and standalone thinking budget from ModelSpec", () => {
    const translator = createAnthropicTranslator("p");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "claude-sonnet-4",
      maxOutputTokens: 64_000,
      contextWindow: 200_000,
      thinkingBudgetTokens: 8_192,
    });

    expect(result.envVars.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("64000");
    expect(result.envVars.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("200000");
    expect(result.envVars.MAX_THINKING_TOKENS).toBe("8192");
    expect(result.envVars.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBe("1");
  });

  it("does not include thinking env when thinking is not enabled", () => {
    const translator = createAnthropicTranslator("p");
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
      thinking: { enabled: false, budgetTokens: 4096 },
    });

    expect(result.envVars.MAX_THINKING_TOKENS).toBeUndefined();
    expect(result.envVars.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING).toBeUndefined();
    expect(result.cliFlags).not.toContain("--thinking");
  });

  it("uses options apiKeyEnv when model does not override it", () => {
    const translator = createAnthropicTranslator("p", {
      apiKeyEnv: "CUSTOM_KEY",
    });
    const result = translator.translate({
      providerKind: "anthropic",
      providerId: "p",
      modelId: "m",
    });

    expect(result.envVars.ANTHROPIC_API_KEY).toBe("${CUSTOM_KEY}");
  });
});

describe("createVertexAiTranslator", () => {
  it("translates Vertex AI ModelSpec with default credentials env", () => {
    const translator = createVertexAiTranslator("vertex-prod");
    const result = translator.translate({
      providerKind: "vertex_ai",
      providerId: "vertex-prod",
      modelId: "gemini-2.0-flash",
      vertexProject: "my-project",
      vertexLocation: "us-central1",
    });

    expect(result.providerId).toBe("vertex-prod");
    expect(result.modelId).toBe("gemini-2.0-flash");
    expect(result.envVars.GOOGLE_APPLICATION_CREDENTIALS).toBe("${GOOGLE_APPLICATION_CREDENTIALS}");
    expect(result.envVars.GOOGLE_CLOUD_PROJECT).toBe("my-project");
    expect(result.envVars.GOOGLE_CLOUD_LOCATION).toBe("us-central1");
    expect(result.cliFlags).toContain("--project");
    expect(result.cliFlags).toContain("my-project");
    expect(result.cliFlags).toContain("--location");
    expect(result.cliFlags).toContain("us-central1");
  });

  it("uses custom credentials env var", () => {
    const translator = createVertexAiTranslator("p");
    const result = translator.translate({
      providerKind: "vertex_ai",
      providerId: "p",
      modelId: "m",
      googleApplicationCredentialsEnv: "MY_CREDS",
    });

    expect(result.envVars.GOOGLE_APPLICATION_CREDENTIALS).toBe("${MY_CREDS}");
  });

  it("includes extraParams in config", () => {
    const translator = createVertexAiTranslator("p");
    const result = translator.translate({
      providerKind: "vertex_ai",
      providerId: "p",
      modelId: "m",
      extraParams: { temperature: 0.5 },
    });

    const config = JSON.parse(result.configJson);
    expect(config.temperature).toBe(0.5);
  });

  it("does not include project/location flags when not provided", () => {
    const translator = createVertexAiTranslator("p");
    const result = translator.translate({
      providerKind: "vertex_ai",
      providerId: "p",
      modelId: "m",
    });

    expect(result.cliFlags).not.toContain("--project");
    expect(result.cliFlags).not.toContain("--location");
  });
});

describe("createBedrockTranslator", () => {
  it("translates Bedrock ModelSpec with AWS env vars", () => {
    const translator = createBedrockTranslator("bedrock-prod");
    const result = translator.translate({
      providerKind: "bedrock",
      providerId: "bedrock-prod",
      modelId: "claude-v3",
      awsRegion: "us-west-2",
      awsAccessKeyEnv: "AWS_KEY",
      awsSecretKeyEnv: "AWS_SECRET",
      awsSessionTokenEnv: "AWS_SESSION",
      awsProfile: "my-profile",
    });

    expect(result.providerId).toBe("bedrock-prod");
    expect(result.modelId).toBe("claude-v3");
    expect(result.envVars.AWS_REGION).toBe("us-west-2");
    expect(result.envVars.AWS_ACCESS_KEY_ID).toBe("${AWS_KEY}");
    expect(result.envVars.AWS_SECRET_ACCESS_KEY).toBe("${AWS_SECRET}");
    expect(result.envVars.AWS_SESSION_TOKEN).toBe("${AWS_SESSION}");
    expect(result.envVars.AWS_PROFILE).toBe("my-profile");
    expect(result.cliFlags).toContain("--region");
    expect(result.cliFlags).toContain("us-west-2");
  });

  it("includes baseUrl as AWS_ENDPOINT_URL", () => {
    const translator = createBedrockTranslator("p");
    const result = translator.translate({
      providerKind: "bedrock",
      providerId: "p",
      modelId: "m",
      baseUrl: "https://bedrock-runtime.custom.example.com",
    });

    expect(result.envVars.AWS_ENDPOINT_URL).toBe("https://bedrock-runtime.custom.example.com");
  });

  it("includes extraParams in config", () => {
    const translator = createBedrockTranslator("p");
    const result = translator.translate({
      providerKind: "bedrock",
      providerId: "p",
      modelId: "m",
      extraParams: { max_tokens: 4096 },
    });

    const config = JSON.parse(result.configJson);
    expect(config.max_tokens).toBe(4096);
  });

  it("does not include region flag when awsRegion is not provided", () => {
    const translator = createBedrockTranslator("p");
    const result = translator.translate({
      providerKind: "bedrock",
      providerId: "p",
      modelId: "m",
    });

    expect(result.cliFlags).not.toContain("--region");
  });

  it("does not include env vars for missing credentials", () => {
    const translator = createBedrockTranslator("p");
    const result = translator.translate({
      providerKind: "bedrock",
      providerId: "p",
      modelId: "m",
    });

    expect(result.envVars.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(result.envVars.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(result.envVars.AWS_SESSION_TOKEN).toBeUndefined();
  });
});

describe("materializeRuntimeBundle", () => {
  const baseModel = {
    providerKind: "openai_compatible" as const,
    providerId: "test-provider",
    modelId: "gpt-4o",
    baseUrl: "https://api.openai.com/v1",
  };

  it("materializes agent config without instructions or skills", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-minimal-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
      });

      expect(result.workingDir).toBe(tempDir);
      expect(result.configFiles.size).toBe(1);
      expect(result.configFiles.has("manifest.json")).toBe(true);
      expect(result.manifest.version).toBe(1);
      expect(result.manifest.agentKind).toBe("builtin");
      expect(result.manifest.model.providerId).toBe("test-provider");
      expect(result.manifest.model.modelId).toBe("gpt-4o");
      expect(result.manifest.instructions).toHaveLength(0);
      expect(result.manifest.skills).toHaveLength(0);
      expect(result.manifest.mcpTools).toHaveLength(0);

      const manifestContent = await readFile(result.manifestPath, "utf8");
      const parsed = JSON.parse(manifestContent);
      expect(parsed.version).toBe(1);
      expect(parsed.agentKind).toBe("builtin");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("materializes instructions as files in the instructions directory", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-instr-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const instructions: RuntimeBundleInstruction[] = [
        { kind: "nearest_agents", label: "src/AGENTS.md", content: "# Rules\nNo console.log", path: "src/AGENTS.md" },
        { kind: "root_agents", label: "AGENTS.md", content: "# Root rules" },
      ];

      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
        instructions,
      });

      expect(result.manifest.instructions).toHaveLength(2);
      expect(result.manifest.instructions[0]?.kind).toBe("nearest_agents");
      expect(result.manifest.instructions[1]?.kind).toBe("root_agents");

      const instrFile = await readFile(join(tempDir, "instructions", "0_src_AGENTS.md"), "utf8");
      expect(instrFile).toBe("# Rules\nNo console.log");

      const rootInstrFile = await readFile(join(tempDir, "instructions", "root_agents_1.md"), "utf8");
      expect(rootInstrFile).toBe("# Root rules");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("materializes skills in the canonical .agents/skills/<name>/SKILL.md layout", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-skills-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const skills: RuntimeBundleSkill[] = [
        {
          name: "repository-baseline-validation",
          description: "Validate repo baseline conventions",
          content: "---\nname: repository-baseline-validation\n---\n\n# Skill content",
          path: ".agents/skills/repository-baseline-validation/SKILL.md",
        },
        {
          name: "plan-audit",
          description: "Audit plan vs implementation",
          content: "---\nname: plan-audit\n---\n\n# Plan audit skill",
        },
      ];

      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
        skills,
      });

      expect(result.manifest.skills).toHaveLength(2);
      expect(result.manifest.skills[0]?.name).toBe("repository-baseline-validation");
      expect(result.manifest.skills[0]?.path).toBe(
        ".agents/skills/repository-baseline-validation/SKILL.md",
      );
      expect(result.manifest.skills[1]?.path).toBe(".agents/skills/plan-audit/SKILL.md");

      const skillFile = await readFile(
        join(tempDir, ".agents", "skills", "repository-baseline-validation", "SKILL.md"),
        "utf8",
      );
      expect(skillFile).toContain("repository-baseline-validation");

      expect(result.manifest.nativeSurfaces?.skills).toContain(".agents/skills");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects skill names that would overwrite the same normalized directory", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-skill-collision-"));

    try {
      await expect(materializeRuntimeBundle({
        adapter: createAgentAdapter({ kind: "builtin" }),
        model: baseModel,
        workingDir: tempDir,
        skills: [
          { name: "Review Helper", description: "first", content: "first" },
          { name: "review-helper", description: "second", content: "second" },
        ],
      })).rejects.toThrow(/collide after normalization/iu);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("materializes one combined AGENTS.md instruction surface for the built-in agent", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-agentsmd-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const instructions: RuntimeBundleInstruction[] = [
        { kind: "nearest_agents", label: "src/AGENTS.md", content: "# Rules\nNo console.log", path: "src/AGENTS.md" },
        { kind: "root_agents", label: "AGENTS.md", content: "# Root rules" },
      ];

      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
        instructions,
      });

      const agentsMd = await readFile(join(tempDir, "AGENTS.md"), "utf8");
      expect(agentsMd).toContain("## src/AGENTS.md (source: `src/AGENTS.md`)");
      expect(agentsMd).toContain("# Rules\nNo console.log");
      expect(agentsMd).toContain("## AGENTS.md");
      expect(agentsMd).toContain("# Root rules");

      const kiloJson = JSON.parse(result.configFiles.get(".kilo/kilo.json") ?? "{}");
      expect(kiloJson.instructions).toBeUndefined();
      expect(result.manifest.nativeSurfaces?.instructions).toEqual(["AGENTS.md"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("materializes MCP tool names in manifest", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-mcp-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const mcpTools: RuntimeBundleMcpTool[] = [
        { name: "aicr.report_problem", description: "Report a code review problem" },
        { name: "aicr.publish_summary", description: "Publish review summary" },
        { name: "aicr.skip", description: "Skip output" },
        { name: "aicr.fetch_more_context", description: "Fetch more source context" },
        { name: "aicr.try_blame", description: "Fetch VCS attribution" },
      ];

      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
        mcpTools,
      });

      expect(result.manifest.mcpTools).toHaveLength(5);
      expect(result.manifest.mcpTools).toContain("aicr.report_problem");
      expect(result.manifest.mcpTools).toContain("aicr.publish_summary");
      expect(result.manifest.mcpTools).toContain("aicr.skip");
      expect(result.manifest.mcpTools).toContain("aicr.fetch_more_context");
      expect(result.manifest.mcpTools).toContain("aicr.try_blame");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("merges extra env vars with adapter env vars", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-env-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const result = await materializeRuntimeBundle({
        adapter,
        model: { ...baseModel, apiKeyEnv: "OPENAI_API_KEY" },
        workingDir: tempDir,
        extraEnvVars: {
          AICR_RUN_ID: "run-123",
          AICR_WORKSPACE_ID: "ws-main",
        },
      });

      expect(result.envVars.AICR_RUN_ID).toBe("run-123");
      expect(result.envVars.AICR_WORKSPACE_ID).toBe("ws-main");
      expect(result.manifest.envKeys).toContain("PI_OFFLINE");
      expect(result.manifest.envKeys).not.toContain("OPENAI_API_KEY");
      expect(result.manifest.envKeys).toContain("AICR_RUN_ID");
      expect(result.manifest.envKeys).toContain("AICR_WORKSPACE_ID");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("includes runId in manifest when provided", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-runid-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
        runId: "run-abc-456",
      });

      expect(result.manifest.runId).toBe("run-abc-456");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("omits runId from manifest when not provided", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-norunid-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
      });

      expect(result.manifest.runId).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("records contextCompaction in the manifest with compaction enabled", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-compaction-"));

    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const result = await materializeRuntimeBundle({
        adapter,
        model: baseModel,
        workingDir: tempDir,
        compaction: { auto: true, thresholdPercent: 80, prune: true },
      });

      expect(result.manifest.contextCompaction).toEqual({ enabled: true, mode: "injected" });
      expect(result.configFiles.size).toBe(1);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("records builtin web search and only its actual host-tool MCP extension", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "aicr-bundle-builtin-manifest-"));
    try {
      const adapter = createAgentAdapter({ kind: "builtin" });
      const withoutTools = await materializeRuntimeBundle({
        adapter, model: baseModel, workingDir: join(tempDir, "without-tools"),
        webSearch: { enabled: true, providers: [] },
        mcpServers: [{ name: "unused", config: { type: "local", command: ["unused"] } }],
      });
      expect(withoutTools.manifest.webSearch).toEqual({ enabled: true, mode: "injected" });
      expect(withoutTools.manifest.nativeSurfaces?.mcp).toBe("none");
      const withTools = await materializeRuntimeBundle({
        adapter, model: baseModel, workingDir: join(tempDir, "with-tools"),
        mcpTools: [{ name: "aicr.get_review_context", description: "host tool" }],
      });
      expect(withTools.manifest.nativeSurfaces?.mcp).toBe("extension");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
