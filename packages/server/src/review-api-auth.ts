import { createHash, timingSafeEqual } from "node:crypto";

import { ConfigError, type AppConfig } from "@aicr/core";

type GlobalToken = NonNullable<NonNullable<AppConfig["review_api"]>["tokens"]>[number];
type Token = Omit<GlobalToken, "workspaces">;
export type ReviewApiScope = Token["scopes"][number];

const SECRET = /^[A-Za-z0-9_-]{43}$/u;
const BEARER = /^Bearer aicr_v1\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.([A-Za-z0-9_-]{43})$/iu;
const DUMMY_DIGEST = Buffer.alloc(32);

export interface ReviewApiPrincipal {
  readonly id: string;
  readonly keyId: string;
  readonly scopes: ReadonlySet<ReviewApiScope>;
  readonly workspaces: ReadonlySet<string>;
  readonly repoRefs: ReadonlySet<string> | undefined;
}

interface TokenRecord {
  readonly digest: Buffer;
  readonly principal: ReviewApiPrincipal;
  readonly expiresAt: number;
}

function matchesWorkspace(principal: ReviewApiPrincipal, workspace: string): boolean {
  return principal.workspaces.has("*") || principal.workspaces.has(workspace);
}

export function permitsReviewApiTarget(principal: ReviewApiPrincipal, workspace: string, repoRef?: string): boolean {
  return matchesWorkspace(principal, workspace) && (repoRef === undefined ||
    principal.repoRefs === undefined || principal.repoRefs.has(repoRef));
}

export interface ReviewApiTokenIndex {
  authenticate(authorization: string | null, now: number): ReviewApiPrincipal | undefined;
  authorizes(principalId: string, scope: ReviewApiScope, workspace: string, repoRef: string, now: number): boolean;
}

export function compileReviewApiTokenIndex(
  config: AppConfig,
  namespace: string,
  resolveEnv: (name: string) => string | undefined = name => process.env[name],
): ReviewApiTokenIndex | undefined {
  if (config.review_api?.enabled !== true) return undefined;
  const records = new Map<string, TokenRecord>();
  const digests = new Set<string>();
  const add = (token: Token, workspace: string | undefined, workspaces: readonly string[], path: readonly string[]) => {
    const isEnv = token.secret_env !== undefined;
    const secret = isEnv ? resolveEnv(token.secret_env!) : token.secret?.value;
    if (!secret || !SECRET.test(secret) || Buffer.from(secret, "base64url").toString("base64url") !== secret) {
      throw new ConfigError("invalid_secret_env", "Review API secrets must encode 32 random bytes as unpadded base64url.", {
        path: [...path, isEnv ? "secret_env" : "secret"],
      });
    }
    const digest = createHash("sha256").update(secret).digest();
    const fingerprint = digest.toString("hex");
    if (digests.has(fingerprint) || records.has(token.id)) {
      throw new ConfigError("invalid_secret_env", "Review API credentials require unique IDs and secrets.", { path });
    }
    digests.add(fingerprint);
    records.set(token.id, {
      digest,
      expiresAt: token.expires_at === undefined ? Infinity : Date.parse(token.expires_at),
      principal: {
        id: JSON.stringify([namespace, workspace ?? null, token.principal]),
        keyId: token.id,
        scopes: new Set(token.scopes),
        workspaces: new Set(workspaces),
        repoRefs: token.repo_refs === undefined ? undefined : new Set(token.repo_refs),
      },
    });
  };
  for (const token of config.review_api.tokens ?? []) {
    add(token, undefined, token.workspaces, ["review_api", "tokens", token.id]);
  }
  for (const [workspace, definition] of Object.entries(config.workspaces.instances)) {
    for (const token of definition.review_api?.tokens ?? []) {
      add(token, workspace, [workspace], ["workspaces", "instances", workspace, "review_api", "tokens", token.id]);
    }
  }
  const grants = new Map<string, TokenRecord[]>();
  for (const record of records.values()) {
    const matching = grants.get(record.principal.id) ?? [];
    matching.push(record);
    grants.set(record.principal.id, matching);
  }
  return {
    authenticate(authorization, now) {
      if (authorization === null || authorization.length > 125) return undefined;
      const match = BEARER.exec(authorization);
      if (match === null) return undefined;
      const record = records.get(match[1]!);
      const digest = createHash("sha256").update(match[2]!).digest();
      const matches = timingSafeEqual(record?.digest ?? DUMMY_DIGEST, digest);
      return matches && record && now < record.expiresAt ? record.principal : undefined;
    },
    authorizes(principalId, scope, workspace, repoRef, now) {
      return grants.get(principalId)?.some(({ principal, expiresAt }) =>
        now < expiresAt && principal.scopes.has(scope) && permitsReviewApiTarget(principal, workspace, repoRef)) ?? false;
    },
  };
}
