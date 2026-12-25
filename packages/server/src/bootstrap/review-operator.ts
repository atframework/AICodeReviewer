import { randomUUID } from "node:crypto";

import type { LocalAuthBundle, LocalUserRecord } from "@aicr/plugin-auth-local";
import { createSdkError, ErrorCode, type Call } from "@aicr/plugin-sdk";
import { REVIEW_MANUAL_SKILL_ACTION } from "@aicr/plugin-sdk/agent";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { PluginPlatformConfig } from "@aicr/runtime";

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;

export function configuredReviewOperators(config: PluginPlatformConfig | undefined): readonly LocalUserRecord[] {
  return Object.entries(config?.plugin_platform.host.local_review_operators ?? {}).map(([username, entry]) => {
    const passwordHash = process.env[entry.password_hash_env];
    if (!passwordHash || !/^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/iu.test(passwordHash)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_operator_password_hash_invalid", { args: { username } });
    }
    return { username, passwordHash, role: "review_operator", workspaces: entry.workspaces };
  });
}

export function createReviewOperatorConfirmation(auth: LocalAuthBundle, now: () => number) {
  const attempts = new Map<string, { count: number; expiresAt: number }>();
  return async (runId: string, viewer: Principal, confirmation: unknown, call: Call): Promise<Principal> => {
    const resource = `workspace:${call.scope.workspaceId}/runs/${runId}`;
    if ((await auth.authorizer.decide({ subject: viewer, action: REVIEW_MANUAL_SKILL_ACTION, resource }, call)).effect !== "allow") {
      throw createSdkError(ErrorCode.Denied, "errors.review_input_denied");
    }
    const credentials = confirmation as { readonly username?: unknown; readonly password?: unknown } | null;
    if (!credentials || typeof credentials.username !== "string" || !credentials.username || credentials.username.length > 128 ||
        typeof credentials.password !== "string" || !credentials.password || Buffer.byteLength(credentials.password) > 1_024) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.skill_operator_confirmation_invalid");
    }
    const at = now();
    for (const [key, bucket] of attempts) if (bucket.expiresAt <= at) attempts.delete(key);
    const key = JSON.stringify([viewer.domain, viewer.externalId, credentials.username]);
    const bucket = attempts.get(key) ?? { count: 0, expiresAt: at + WINDOW_MS };
    if (bucket.count >= MAX_ATTEMPTS) throw createSdkError(ErrorCode.RateLimited, "errors.skill_operator_confirmation_limited");
    bucket.count++;
    attempts.set(key, bucket);
    const challenge = await auth.authenticator.begin({ transactionId: randomUUID(), returnTarget: "/admin" }, call);
    const result = challenge.kind === "challenge" && await auth.authenticator.respond?.({
      challengeId: challenge.challengeId, responseHandle: JSON.stringify({ username: credentials.username, password: credentials.password }),
    }, call);
    if (!result || result.kind !== "verified") throw createSdkError(ErrorCode.Denied, "errors.skill_operator_confirmation_denied");
    attempts.delete(key);
    return { ...result.principal, expiresAt: at + 5 * WINDOW_MS };
  };
}
