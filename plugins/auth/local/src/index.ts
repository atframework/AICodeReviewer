import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

import {
  createSdkError,
  definePlugin,
  ErrorCode,
  Port,
  type ContributionId,
} from "@aicr/plugin-sdk";
import { REVIEW_MANUAL_SKILL_ACTION } from "@aicr/plugin-sdk/agent";
import type { AuthDecision, Authenticator, Authorizer, LoginStep } from "@aicr/plugin-sdk/contracts/auth";
import type { Principal, RequestVerifier } from "@aicr/plugin-sdk/contracts/ingress";

export interface LocalUserRecord {
  readonly username: string;
  readonly passwordHash: string;
  readonly role: "platform_admin" | "workspace_admin" | "workspace_viewer" | "review_operator";
  readonly workspaces: readonly string[];
  readonly disabled?: boolean;
}

export interface ScopedApiTokenRecord {
  readonly tokenId: string;
  readonly tokenSha256: string;
  readonly audience: string;
  readonly workspaces: readonly string[];
  readonly scopes: readonly string[];
  readonly expiresAt?: number;
  readonly revoked?: boolean;
}

export interface LocalAuthConfig {
  readonly users: readonly LocalUserRecord[];
  readonly apiTokens?: readonly ScopedApiTokenRecord[];
  readonly webhookSecrets?: Readonly<Record<string, string>>;
  readonly now?: () => number;
  readonly readRawBody?: (bodyId: string) => Uint8Array | undefined;
}

export function hashPassword(password: string, saltHex = randomBytes(16).toString("hex")): string {
  if (!password) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.empty_password_rejected");
  }
  const derived = scryptSync(password, saltHex, 32).toString("hex");
  return `scrypt:${saltHex}:${derived}`;
}

export function verifyPasswordHash(password: string, encoded: string): boolean {
  if (!password) return false;
  const parts = encoded.split(":");
  if (parts.length === 2 && parts[0] === "sha256" && parts[1] && /^[a-f0-9]{64}$/iu.test(parts[1])) {
    const derived = createHash("sha256").update(password, "utf8").digest();
    const expected = Buffer.from(parts[1], "hex");
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  }
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, expectedHex] = parts;
  if (!saltHex || !expectedHex) return false;
  const derived = scryptSync(password, saltHex, 32);
  const expected = Buffer.from(expectedHex, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function hashApiToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export interface LocalAuthBundle {
  readonly authenticator: Authenticator;
  readonly requestVerifier: RequestVerifier;
  readonly authorizer: Authorizer;
  revokePrincipal(principalKey: string): void;
  revokeToken(tokenId: string): void;
  isPrincipalRevoked(principalKey: string): boolean;
  getUserStatus(username: string): { readonly active: boolean; readonly credentialDigest: string } | null;
}

export function createLocalAuthBundle(config: LocalAuthConfig): LocalAuthBundle {
  const now = config.now ?? Date.now;
  const usersByName = new Map(config.users.map((u) => [u.username, u]));
  const tokensByHash = new Map((config.apiTokens ?? []).map((t) => [t.tokenSha256, t]));
  const revokedPrincipals = new Set<string>();
  const revokedTokenIds = new Set<string>();
  const pendingChallenges = new Map<string, { readonly expiresAt: number }>();

  const authenticator: Authenticator = {
    async discover() {
      return {
        methods: [{ id: "local-password", kind: "password", labelKey: "auth.local.password" }],
      };
    },
    async begin(input): Promise<LoginStep> {
      const expiresAt = now() + 300_000;
      pendingChallenges.set(input.transactionId, { expiresAt });
      return {
        kind: "challenge",
        challengeId: input.transactionId,
        promptKey: "auth.local.enter_credentials",
      };
    },
    async respond(input): Promise<LoginStep> {
      const tx = pendingChallenges.get(input.challengeId);
      pendingChallenges.delete(input.challengeId);
      if (!tx || now() > tx.expiresAt) {
        return { kind: "denied", reasonCode: "login_transaction_expired" };
      }
      let creds: { readonly username?: string; readonly password?: string };
      try {
        creds = JSON.parse(input.responseHandle) as { readonly username?: string; readonly password?: string };
      } catch {
        return { kind: "denied", reasonCode: "invalid_credentials_payload" };
      }
      if (!creds.username || !creds.password) {
        return { kind: "denied", reasonCode: "empty_credentials" };
      }
      const user = usersByName.get(creds.username);
      if (!user || user.disabled || revokedPrincipals.has(`local:${user.username}`)) {
        return { kind: "denied", reasonCode: "user_disabled_or_missing" };
      }
      if (!verifyPasswordHash(creds.password, user.passwordHash)) {
        return { kind: "denied", reasonCode: "invalid_password" };
      }
      const principal: Principal = {
        domain: "local",
        externalId: user.username,
        displayName: user.username,
        authStrength: "password",
        scopes: [user.role, ...user.workspaces.map((ws) => `workspace:${ws}`)],
      };
      return { kind: "verified", principal, groups: [user.role] };
    },
    async logout() {
      return { localRevoked: true };
    },
  };

  const requestVerifier: RequestVerifier = {
    async verifyToken(input): Promise<Principal> {
      if (!input.tokenHandle) {
        throw createSdkError(ErrorCode.Denied, "errors.token_missing");
      }
      const digestHex = hashApiToken(input.tokenHandle);
      const token = tokensByHash.get(digestHex);
      if (!token) {
        throw createSdkError(ErrorCode.Denied, "errors.token_invalid");
      }
      if (token.revoked || revokedTokenIds.has(token.tokenId) || revokedPrincipals.has(`api_token:${token.tokenId}`)) {
        throw createSdkError(ErrorCode.Denied, "errors.token_revoked");
      }
      if (token.audience !== input.audience) {
        throw createSdkError(ErrorCode.Denied, "errors.token_audience_mismatch");
      }
      if (token.expiresAt !== undefined && now() >= token.expiresAt) {
        throw createSdkError(ErrorCode.Expired, "errors.token_expired");
      }
      return {
        domain: "api_token",
        externalId: token.tokenId,
        authStrength: "token",
        ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
        scopes: [...token.scopes, ...token.workspaces.map((ws) => `workspace:${ws}`)],
      };
    },

    async verifyRaw(input): Promise<Principal> {
      const sigHeader =
        input.headers["x-hub-signature-256"] ??
        input.headers["x-gitea-signature"] ??
        input.headers["x-aicr-signature-256"];
      const sourceId = input.headers["x-aicr-source-id"] ?? "default";
      const secret = config.webhookSecrets?.[sourceId];
      if (!sigHeader || !secret) {
        throw createSdkError(ErrorCode.Denied, "errors.webhook_signature_missing");
      }
      const rawBytes = config.readRawBody?.(input.bodyRef.id);
      if (!rawBytes) {
        throw createSdkError(ErrorCode.InvalidContract, "errors.webhook_raw_body_missing");
      }
      const normalized = sigHeader.startsWith("sha256=") ? sigHeader.slice(7) : sigHeader;
      const expected = createHmac("sha256", secret).update(rawBytes).digest("hex");
      const a = Buffer.from(normalized, "utf8");
      const b = Buffer.from(expected, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw createSdkError(ErrorCode.Denied, "errors.webhook_signature_invalid");
      }
      return {
        domain: "webhook",
        externalId: sourceId,
        authStrength: "signature",
        scopes: ["ingress:webhook"],
      };
    },

    async replayKey(envelope) {
      const deliveryId =
        envelope.headers["x-github-delivery"] ??
        envelope.headers["x-gitea-delivery"] ??
        envelope.headers["idempotency-key"] ??
        envelope.eventId ??
        envelope.bodyRef.digest;
      return {
        key: `${envelope.sourceInstanceId}:${deliveryId}`,
        expiresAt: now() + 86_400_000,
      };
    },
  };

  const authorizer: Authorizer = {
    async decide(input): Promise<AuthDecision> {
      const principalKey = `${input.subject.domain}:${input.subject.externalId}`;
      if (revokedPrincipals.has(principalKey)) {
        return { effect: "deny", scopes: [], reasonCode: "principal_revoked" };
      }
      if (input.subject.expiresAt !== undefined && now() >= input.subject.expiresAt) {
        return { effect: "deny", scopes: [], reasonCode: "principal_expired" };
      }

      const confirmLocal = input.action === REVIEW_MANUAL_SKILL_ACTION && input.subject.domain === "local";
      const localUser = confirmLocal ? usersByName.get(input.subject.externalId) : undefined;
      if (confirmLocal && (!localUser || localUser.disabled)) {
        return { effect: "deny", scopes: [], reasonCode: "user_disabled_or_missing" };
      }
      const scopes = new Set(localUser ? [localUser.role, ...localUser.workspaces.map((workspace) => `workspace:${workspace}`)] : input.subject.scopes);
      // Platform admin cannot be granted by workspace-scoped tokens/roles.
      if (input.action.startsWith("platform:")) {
        if (scopes.has("platform_admin")) {
          return { effect: "allow", scopes: ["*"], reasonCode: "platform_admin" };
        }
        return { effect: "deny", scopes: [], reasonCode: "platform_admin_required" };
      }

      // Extract workspace from resource prefix `workspace:<wsId>/...`
      const wsMatch = /^workspace:([^/]+)/u.exec(input.resource);
      const workspaceId = wsMatch?.[1];
      if (workspaceId && !scopes.has("platform_admin") && !scopes.has("workspace:*") && !scopes.has(`workspace:${workspaceId}`)) {
        return { effect: "deny", scopes: [], reasonCode: "workspace_scope_denied" };
      }

      // Viewers cannot execute mutating actions (steer, cancel, config publish, plugin admin).
      const isWriteAction =
        input.action.includes(":write") ||
        input.action.includes(":cancel") ||
        input.action.includes(":publish") ||
        input.action.includes(":steer") ||
        input.action.includes(":followUp") ||
        input.action === REVIEW_MANUAL_SKILL_ACTION ||
        input.action.includes(":uninstall") ||
        input.action.includes(":create");

      if (scopes.has("platform_admin") || scopes.has("workspace_admin")) {
        return { effect: "allow", scopes: [...scopes], reasonCode: "admin_authorized" };
      }
      if (scopes.has(input.action)) {
        return { effect: "allow", scopes: [...scopes], reasonCode: "explicit_scope_authorized" };
      }
      if (scopes.has("review_operator") && (input.action === REVIEW_MANUAL_SKILL_ACTION || input.action === "review:read")) {
        return { effect: "allow", scopes: [...scopes], reasonCode: "review_operator_authorized" };
      }
      if (!isWriteAction && scopes.has("workspace_viewer")) {
        return { effect: "allow", scopes: [...scopes], reasonCode: "viewer_read_authorized" };
      }

      return { effect: "deny", scopes: [], reasonCode: "default_deny" };
    },
  };

  return {
    authenticator,
    requestVerifier,
    authorizer,
    revokePrincipal(principalKey: string) {
      revokedPrincipals.add(principalKey);
    },
    revokeToken(tokenId: string) {
      revokedTokenIds.add(tokenId);
      revokedPrincipals.add(`api_token:${tokenId}`);
    },
    isPrincipalRevoked(principalKey: string) {
      return revokedPrincipals.has(principalKey);
    },
    getUserStatus(username: string) {
      const user = usersByName.get(username);
      if (!user) return null;
      return {
        active: !user.disabled && !revokedPrincipals.has(`local:${user.username}`),
        credentialDigest: createHash("sha256").update(user.passwordHash, "utf8").digest("hex"),
      };
    },
  };
}

export default definePlugin<LocalAuthConfig>({
  async activate(ctx) {
    const bundle = createLocalAuthBundle(ctx.config);
    ctx.provide(Port.Authenticator, "local" as ContributionId, bundle.authenticator);
    ctx.provide(Port.RequestVerifier, "local" as ContributionId, bundle.requestVerifier);
    ctx.provide(Port.Authorizer, "local" as ContributionId, bundle.authorizer);
  },
});
