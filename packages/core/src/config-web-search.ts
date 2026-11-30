import { z } from "zod";

/**
 * Credential providers whose omp-native env var name is verified for AICR
 * env-name indirection (omp 18.0.6, `docs/tools/web_search.md` + binary strings;
 * `packages/agents/src/oh-my-pi.ts` holds the env-name mapping and must stay in
 * sync). OAuth-stored providers (perplexity/gemini/codex OAuth) are excluded:
 * the per-run `PI_CODING_AGENT_DIR` bundle has no auth store.
 */
export const agentWebSearchCredentialProviderSchema = z.enum([
  "tavily",
  "brave",
  "exa",
  "jina",
  "kagi",
  "parallel",
  "kimi",
  "perplexity",
  "zai",
  "xai",
  "anthropic",
  "tinyfish",
  "firecrawl",
  "searxng_token",
  "searxng_basic_username",
  "searxng_basic_password",
]);

export const agentWebSearchSearxngSchema = z
  .object({
    endpoint: z.string().min(1).optional(),
    categories: z.string().min(1).optional(),
    engines: z.string().min(1).optional(),
    language: z.string().min(1).optional(),
    safesearch: z.number().int().min(0).max(2).optional(),
  })
  .strict();

/**
 * A web_search credential: either the name of an env var on the AICR host
 * (legacy string form) or a literal value object. Literals are sealed at
 * persistence boundaries and resolved before the agent bundle is built.
 */
export const agentWebSearchCredentialSchema = z.union([
  z.string().min(1),
  z.object({ value: z.string().min(1) }).strict(),
]);

export const agentWebSearchShape = {
  enabled: z.boolean(),
  providers: z.array(z.string().min(1)),
  exclude: z.array(z.string().min(1)),
  timeout_seconds: z.number().int().min(1).max(300),
  credentials: z.partialRecord(
    agentWebSearchCredentialProviderSchema,
    agentWebSearchCredentialSchema,
  ),
  searxng: agentWebSearchSearxngSchema,
};

/** Workspace Admin may replace credentials whose service destination is fixed by the adapter. */
export const workspaceWebSearchCredentialProviderSchema = agentWebSearchCredentialProviderSchema.exclude([
  "searxng_token", "searxng_basic_username", "searxng_basic_password",
]);

export const workspaceWebSearchFields = {
  enabled: agentWebSearchShape.enabled,
  providers: agentWebSearchShape.providers,
  exclude: agentWebSearchShape.exclude,
  timeout_seconds: agentWebSearchShape.timeout_seconds,
};
