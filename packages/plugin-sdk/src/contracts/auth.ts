import type { Call, Page, Receipt } from "../schemas/index.js";
import type { Envelope, Principal } from "./ingress.js";

export interface LoginMethods {
  readonly methods: readonly { readonly id: string; readonly kind: "password" | "oidc" | "saml" | "ldap"; readonly labelKey: string }[];
}

export type LoginStep =
  | { readonly kind: "challenge"; readonly challengeId: string; readonly promptKey: string }
  | { readonly kind: "redirect"; readonly url: string; readonly transactionId: string }
  | { readonly kind: "verified"; readonly principal: Principal; readonly groups: readonly string[] }
  | { readonly kind: "denied"; readonly reasonCode: string };

export interface LogoutAction {
  readonly localRevoked: boolean;
  readonly redirectUrl?: string;
}

export interface Authenticator {
  discover(binding: string, call: Call): Promise<LoginMethods>;
  begin(input: { readonly returnTarget: string; readonly transactionId: string }, call: Call): Promise<LoginStep>;
  respond?(input: { readonly challengeId: string; readonly responseHandle: string }, call: Call): Promise<LoginStep>;
  callback?(input: { readonly transactionId: string; readonly envelope: Envelope }, call: Call): Promise<LoginStep>;
  refresh?(grantHandle: string, call: Call): Promise<LoginStep>;
  logout(input: { readonly sessionId: string; readonly returnTarget?: string }, call: Call): Promise<LogoutAction>;
}

export interface Member {
  readonly domain: string;
  readonly externalId: string;
  readonly username: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly disabled: boolean;
}

export interface Directory {
  lookup(externalId: string, call: Call): Promise<Member | null>;
  groups(input: { readonly member: Member; readonly cursor?: string }, call: Call): Promise<Page<string>>;
  delta(input: { readonly watermark?: string; readonly cursor?: string }, call: Call): Promise<Page<Member>>;
  disable(input: { readonly member: Member; readonly reason: string }, call: Call): Promise<{ readonly invalidationId: string }>;
}

export interface AuthDecision {
  readonly effect: "allow" | "deny";
  readonly scopes: readonly string[];
  readonly obligations?: readonly string[];
  readonly expiresAt?: number;
  readonly reasonCode: string;
}

export interface Authorizer {
  decide(
    input: {
      readonly subject: Principal;
      readonly action: string;
      readonly resource: string;
      readonly environment?: Readonly<Record<string, unknown>>;
    },
    call: Call,
  ): Promise<AuthDecision>;
}

export interface SessionRef {
  readonly sessionId: string;
  readonly principal: Principal;
  readonly version: number;
  readonly expiresAt: number;
}

export interface SessionStore {
  issue(input: { readonly principal: Principal; readonly expiresAt: number }, call: Call): Promise<SessionRef>;
  rotate(input: { readonly sessionId: string; readonly expectedVersion: number; readonly expiresAt: number }, call: Call): Promise<SessionRef>;
  revoke(sessionId: string, call: Call): Promise<Receipt>;
  invalidatePrincipal(principalKey: string, call: Call): Promise<Receipt>;
  sweep(beforeMs: number, call: Call): Promise<Receipt>;
}
