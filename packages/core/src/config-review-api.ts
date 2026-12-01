import { z } from "zod";

export const REVIEW_API_MAX_TOKENS = 1024;
export const reviewApiNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u);
export const reviewApiWorkspaceIdSchema = z.string().min(1).max(128)
  .refine(id => id !== "." && id !== ".." && !/[\\/*]|\p{Cc}/u.test(id));
export const reviewApiScopeSchema = z.enum(["review:create", "review:read"]);

function literalPath(path: string): boolean {
  return !/[\\\p{Cc}]/u.test(path) && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function p4Path(path: string): boolean {
  return path.startsWith("//") && !/[@#*]|\.\.\./u.test(path) && literalPath(path.slice(2));
}

const workspaceReviewApiBranchSchema = z.union([
  z.strictObject({ svn_path: z.string().max(1024).refine(literalPath) }),
  z.strictObject({ p4_depot: z.string().max(1024).refine(path => path.endsWith("/...") && p4Path(path.slice(0, -4))) }),
  z.strictObject({ p4_stream: z.string().max(1024).refine(path => p4Path(path) && path.slice(2).includes("/")) }),
]);

export type WorkspaceReviewApiBranch = z.infer<typeof workspaceReviewApiBranchSchema>;

const tokenFields = {
  id: reviewApiNameSchema,
  principal: reviewApiNameSchema,
  scopes: z.array(reviewApiScopeSchema).min(1).max(2),
  secret_env: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/u).optional(),
  secret: z.strictObject({ value: z.string().min(1).max(1024) }).optional(),
  expires_at: z.iso.datetime({ offset: true }).optional(),
  repo_refs: z.array(z.string().min(1).max(512)).min(1).max(128).optional(),
};

type TokenFields = { secret_env?: string | undefined; secret?: { value: string } | undefined; scopes: readonly string[] };

function validateToken(value: TokenFields, ctx: z.RefinementCtx): void {
  if ((value.secret_env === undefined) === (value.secret === undefined)) {
    ctx.addIssue({ code: "custom", path: ["secret"], message: "Set exactly one of secret_env or secret." });
  }
  if (new Set(value.scopes).size !== value.scopes.length) {
    ctx.addIssue({ code: "custom", path: ["scopes"], message: "Review API scopes must be unique." });
  }
}

const globalTokenSchema = z.strictObject({
  ...tokenFields,
  workspaces: z.array(z.union([reviewApiWorkspaceIdSchema, z.literal("*")])).min(1).max(128),
}).superRefine((value, ctx) => {
  validateToken(value, ctx);
  if (new Set(value.workspaces).size !== value.workspaces.length ||
    (value.workspaces.includes("*") && value.workspaces.length > 1)) {
    ctx.addIssue({ code: "custom", path: ["workspaces"], message: "List distinct workspaces or use a single * entry." });
  }
});

const workspaceTokenSchema = z.strictObject(tokenFields).superRefine(validateToken);

export const reviewApiConfigSchema = z.strictObject({
  enabled: z.boolean().optional(),
  tokens: z.array(globalTokenSchema).max(REVIEW_API_MAX_TOKENS).optional(),
});

export const workspaceReviewApiConfigSchema = z.strictObject({
  tokens: z.array(workspaceTokenSchema).max(REVIEW_API_MAX_TOKENS).optional(),
  branches: z.record(reviewApiNameSchema, workspaceReviewApiBranchSchema)
    .refine(aliases => Object.keys(aliases).length <= 128, "Review API workspaces may configure at most 128 branch aliases.").optional(),
});

export function validateReviewApiConfig(
  global: z.infer<typeof reviewApiConfigSchema> | undefined,
  workspaces: Readonly<Record<string, { review_api?: z.infer<typeof workspaceReviewApiConfigSchema> | undefined }>>,
  ctx: z.RefinementCtx,
): void {
  const ids = new Set<string>();
  let count = 0;
  const check = (token: { id: string }, path: (string | number)[]) => {
    count++;
    if (ids.has(token.id)) ctx.addIssue({ code: "custom", path: [...path, "id"], message: "Review API token IDs must be unique across all scopes." });
    ids.add(token.id);
  };
  for (const [index, token] of (global?.tokens ?? []).entries()) {
    const path = ["review_api", "tokens", index];
    check(token, path);
    for (const [scopeIndex, workspace] of token.workspaces.entries()) {
      if (workspace !== "*" && !Object.hasOwn(workspaces, workspace)) {
        ctx.addIssue({ code: "custom", path: [...path, "workspaces", scopeIndex], message: "Unknown review API workspace." });
      }
    }
  }
  for (const [workspace, definition] of Object.entries(workspaces)) {
    for (const [index, token] of (definition.review_api?.tokens ?? []).entries()) {
      check(token, ["workspaces", "instances", workspace, "review_api", "tokens", index]);
    }
  }
  if (global?.enabled === true && count === 0) {
    ctx.addIssue({ code: "custom", path: ["review_api", "tokens"], message: "An enabled review API requires at least one token." });
  }
  if (count > REVIEW_API_MAX_TOKENS) {
    ctx.addIssue({ code: "custom", path: ["review_api", "tokens"], message: `At most ${REVIEW_API_MAX_TOKENS} review API tokens may be configured.` });
  }
}
