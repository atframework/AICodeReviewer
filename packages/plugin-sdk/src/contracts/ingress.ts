import type { BodyRef, Call, Receipt } from "../schemas/index.js";

export interface Route {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly contentTypes: readonly string[];
  readonly maxBodyBytes: number;
  readonly authMode: "signature" | "token" | "none";
  readonly timeoutMs: number;
}

export interface Envelope {
  readonly sourceInstanceId: string;
  readonly eventId?: string;
  readonly receivedAt: number;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyRef: BodyRef;
  readonly remoteAddress?: string;
}

export interface Principal {
  readonly domain: string;
  readonly externalId: string;
  readonly displayName?: string;
  readonly authStrength: "password" | "token" | "signature" | "sso" | "emergency";
  readonly expiresAt?: number;
  readonly scopes: readonly string[];
}

export interface ReviewIntent {
  readonly sourceInstanceId: string;
  readonly sourceEventId: string;
  readonly operationId?: string;
  readonly workspaceId: string;
  readonly repositoryId: string;
  readonly sourceRepositoryId?: string;
  readonly targetKind: "pull_request" | "push" | "commit" | "issue" | "manual" | "scheduled";
  readonly targetId: string;
  readonly changeOpenSeq?: number;
  readonly baseRef?: string;
  readonly headRef: string;
  readonly branch?: string;
  readonly targetBranch?: string;
  readonly action: "review" | "rereview" | "triage" | "cancel";
  readonly committer?: { readonly username?: string; readonly email?: string; readonly displayName?: string };
  readonly operator?: Principal;
  readonly outputPolicy?: string;
  readonly isFork?: boolean;
  readonly payloadDigest: string;
}

export interface ProtocolReply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface Trigger {
  routes(call: Call): Promise<readonly Route[]>;
  normalize(input: { readonly envelope: Envelope; readonly principal: Principal }, call: Call): Promise<readonly ReviewIntent[]>;
  ack(receipt: Receipt, call: Call): Promise<ProtocolReply>;
}

export interface Subscription {
  open(input: { readonly binding: string; readonly checkpoint?: string }, call: Call): AsyncIterable<Envelope>;
  ack(input: { readonly cursor: string; readonly receipt: Receipt }, call: Call): Promise<{ readonly offset: string }>;
  close(reason: string, call: Call): Promise<Receipt>;
}

export interface RequestVerifier {
  verifyRaw?(input: { readonly bodyRef: BodyRef; readonly headers: Readonly<Record<string, string>>; readonly at: number }, call: Call): Promise<Principal>;
  verifyToken?(input: { readonly tokenHandle: string; readonly audience: string }, call: Call): Promise<Principal>;
  replayKey(envelope: Envelope, call: Call): Promise<{ readonly key: string; readonly expiresAt: number }>;
}
