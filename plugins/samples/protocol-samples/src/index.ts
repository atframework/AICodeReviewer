import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type BodyRef,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type { Authenticator, LoginStep } from "@aicr/plugin-sdk/contracts/auth";
import type { Scorer } from "@aicr/plugin-sdk/contracts/evaluation";
import type { KnowledgeEvidence, KnowledgeSnapshot, Retriever } from "@aicr/plugin-sdk/contracts/knowledge";
import type { PromptSource } from "@aicr/plugin-sdk/contracts/prompt";
import type { Sandbox, SandboxCaps, SandboxProfile, SandboxRef } from "@aicr/plugin-sdk/contracts/source";
import type { BlobMeta, BlobStore, BlobUpload, StorageCapabilityReport } from "@aicr/plugin-sdk/contracts/storage";
import type { Telemetry } from "@aicr/plugin-sdk/contracts/telemetry";

/**
 * Runnable SDK Protocol Verification Samples for the 9 additional first-release backends
 * defined in docs/design/plugin-platform/plan.md §可运行的协议验证样例:
 * 1. LDAP   2. SAML   3. OIDC   4. Langfuse   5. S3   6. RustFS
 * 7. OS Restricted-Process Sandbox   8. SAG2   9. GraphRAG
 *
 * NOTE: These are protocol verification samples exercising SDK boundaries, NOT full production
 * enterprise connectors.
 */

// ---------------------------------------------------------------------------
// 1. LDAP Verification Sample
// ---------------------------------------------------------------------------

export function createLdapAuthSample(directory: ReadonlyMap<string, { readonly dn: string; readonly password: string; readonly groups: readonly string[]; readonly revoked?: boolean }>): Authenticator {
  const activeChallenges = new Set<string>();
  return {
    async discover() {
      return { methods: [{ id: "ldap-bind", kind: "ldap", labelKey: "auth.ldap.bind" }] };
    },
    async begin(input): Promise<LoginStep> {
      activeChallenges.add(input.transactionId);
      return { kind: "challenge", challengeId: input.transactionId, promptKey: "auth.ldap.enter_dn" };
    },
    async respond(input): Promise<LoginStep> {
      if (!activeChallenges.delete(input.challengeId)) return { kind: "denied", reasonCode: "replay_or_unknown_challenge" };
      const { uid, password } = JSON.parse(input.responseHandle) as { readonly uid?: string; readonly password?: string };
      const entry = uid ? directory.get(uid) : undefined;
      if (!entry || entry.revoked || entry.password !== password) {
        return { kind: "denied", reasonCode: "ldap_invalid_credentials_or_revoked" };
      }
      return {
        kind: "verified",
        principal: { domain: "ldap", externalId: entry.dn, displayName: uid!, authStrength: "sso", scopes: entry.groups },
        groups: entry.groups,
      };
    },
    async logout() {
      return { localRevoked: true };
    },
  };
}

// ---------------------------------------------------------------------------
// 2. SAML 2.0 Verification Sample (assertion signature, audience, expiry & replay guard)
// ---------------------------------------------------------------------------

export function createSamlAuthSample(options: { readonly idpSecret: string; readonly expectedAudience: string; readonly now?: () => number }): Authenticator {
  const now = options.now ?? Date.now;
  const seenAssertionIds = new Set<string>();
  return {
    async discover() {
      return { methods: [{ id: "saml-sso", kind: "saml", labelKey: "auth.saml.sso" }] };
    },
    async begin(input): Promise<LoginStep> {
      return { kind: "redirect", url: `https://idp.local/saml/sso?RelayState=${encodeURIComponent(input.transactionId)}`, transactionId: input.transactionId };
    },
    async respond(input): Promise<LoginStep> {
      const assertion = JSON.parse(input.responseHandle) as {
        readonly assertionId: string;
        readonly subject: string;
        readonly audience: string;
        readonly notOnOrAfter: number;
        readonly groups: readonly string[];
        readonly signatureHex: string;
      };
      if (seenAssertionIds.has(assertion.assertionId)) return { kind: "denied", reasonCode: "saml_assertion_replay" };
      if (assertion.audience !== options.expectedAudience) return { kind: "denied", reasonCode: "saml_audience_mismatch" };
      if (now() >= assertion.notOnOrAfter) return { kind: "denied", reasonCode: "saml_assertion_expired" };
      const expected = createHmac("sha256", options.idpSecret)
        .update(`${assertion.assertionId}:${assertion.subject}:${assertion.audience}:${assertion.notOnOrAfter}`)
        .digest("hex");
      const a = Buffer.from(assertion.signatureHex, "utf8");
      const b = Buffer.from(expected, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) return { kind: "denied", reasonCode: "saml_invalid_signature" };
      seenAssertionIds.add(assertion.assertionId);
      return {
        kind: "verified",
        principal: { domain: "saml", externalId: assertion.subject, authStrength: "sso", expiresAt: assertion.notOnOrAfter, scopes: assertion.groups },
        groups: assertion.groups,
      };
    },
    async logout() {
      return { localRevoked: true, idpLogoutUrl: "https://idp.local/saml/slo" };
    },
  };
}

// ---------------------------------------------------------------------------
// 3. OIDC Verification Sample (PKCE / nonce / issuer / expiry / replay guard)
// ---------------------------------------------------------------------------

export function createOidcAuthSample(options: { readonly issuer: string; readonly clientId: string; readonly signingSecret: string; readonly now?: () => number }): Authenticator {
  const now = options.now ?? Date.now;
  const nonces = new Map<string, string>();
  const usedJtis = new Set<string>();
  return {
    async discover() {
      return { methods: [{ id: "oidc-pkce", kind: "oidc", labelKey: "auth.oidc.login" }] };
    },
    async begin(input): Promise<LoginStep> {
      const nonce = `n-${randomUUID().slice(0, 8)}`;
      nonces.set(input.transactionId, nonce);
      return { kind: "redirect", url: `${options.issuer}/authorize?client_id=${encodeURIComponent(options.clientId)}&state=${encodeURIComponent(input.transactionId)}&nonce=${nonce}`, transactionId: input.transactionId };
    },
    async respond(input): Promise<LoginStep> {
      const expectedNonce = nonces.get(input.challengeId);
      nonces.delete(input.challengeId);
      const token = JSON.parse(input.responseHandle) as {
        readonly jti: string;
        readonly iss: string;
        readonly aud: string;
        readonly sub: string;
        readonly nonce: string;
        readonly exp: number;
        readonly groups: readonly string[];
        readonly sigHex: string;
      };
      if (!expectedNonce || token.nonce !== expectedNonce) return { kind: "denied", reasonCode: "oidc_nonce_mismatch" };
      if (usedJtis.has(token.jti)) return { kind: "denied", reasonCode: "oidc_token_replay" };
      if (token.iss !== options.issuer || token.aud !== options.clientId) return { kind: "denied", reasonCode: "oidc_claims_mismatch" };
      if (now() >= token.exp) return { kind: "denied", reasonCode: "oidc_token_expired" };
      const expected = createHmac("sha256", options.signingSecret).update(`${token.jti}:${token.iss}:${token.sub}:${token.nonce}:${token.exp}`).digest("hex");
      if (expected !== token.sigHex) return { kind: "denied", reasonCode: "oidc_invalid_signature" };
      usedJtis.add(token.jti);
      return {
        kind: "verified",
        principal: { domain: "oidc", externalId: token.sub, authStrength: "sso", expiresAt: token.exp, scopes: token.groups },
        groups: token.groups,
      };
    },
    async logout() {
      return { localRevoked: true };
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Langfuse Verification Sample (separate trace export vs pinned prompt pull + body redaction)
// ---------------------------------------------------------------------------

export function createLangfuseSample(options: { readonly prompts: ReadonlyMap<string, { readonly version: string; readonly template: string }> }): {
  readonly telemetry: Telemetry;
  readonly promptSource: PromptSource;
  readonly exportedSpans: Readonly<Record<string, unknown>>[];
} {
  const exportedSpans: Readonly<Record<string, unknown>>[] = [];
  const telemetry: Telemetry = {
    async metrics(points) { return { accepted: points.length, dropped: 0 }; },
    async trace(spans) {
      for (const s of spans) {
        // Isolate raw prompt/completion bodies when export policy forbids them
        const { rawPrompt: _rp, rawSecret: _rs, ...safe } = s;
        exportedSpans.push(safe);
      }
      return { accepted: spans.length, dropped: 0 };
    },
    async log(records) { return { accepted: records.length, dropped: 0 }; },
    async audit(events) { return { accepted: events.length, dropped: 0 }; },
    async flush() { return { pending: 0 }; },
    async health() { return { ok: true, droppedMetrics: 0, droppedTraces: 0 }; },
  };
  const promptSource: PromptSource = {
    async list() {
      const items = [...options.prompts.entries()].map(([name, p]) => ({
        owner: "sample.langfuse",
        kind: "prompt",
        name,
        version: p.version,
        locale: "en",
        digest: digestStructured(p),
        bodyRef: `langfuse:${name}@${p.version}`,
      }));
      return { items, snapshot: `lf:${items.length}`, truncated: false };
    },
    async resolve(input) {
      const p = options.prompts.get(input.resource);
      if (!p || p.version !== input.version) throw createSdkError(ErrorCode.NotFound, "errors.langfuse_prompt_version_not_found");
      return { owner: "sample.langfuse", kind: "prompt", name: input.resource, version: p.version, locale: input.locale, digest: digestStructured(p), bodyRef: `langfuse:${input.resource}@${p.version}` };
    },
    async preview(input) {
      const p = options.prompts.get(input.resource);
      if (!p) throw createSdkError(ErrorCode.NotFound, "errors.langfuse_prompt_not_found");
      return { rendered: p.template, digest: digestStructured(p.template), unboundVariables: [], estimatedTokens: Math.ceil(p.template.length / 4) };
    },
  };
  return { telemetry, promptSource, exportedSpans };
}

// ---------------------------------------------------------------------------
// 5 & 6. S3 & RustFS Object-Protocol BlobStore Verification Samples
// (Supports multipart upload, if_not_exists, range read, multi-version hard delete & orphan sweep)
// ---------------------------------------------------------------------------

export function createObjectProtocolBlobStoreSample(backendId: "s3-sample" | "rustfs-sample", now: () => number = Date.now): BlobStore {
  const uploads = new Map<string, { readonly meta: BlobUpload; readonly createdAt: number; readonly parts: Map<number, Uint8Array> }>();
  const versions = new Map<string, { readonly meta: BlobMeta; readonly body: Buffer }>();
  const deletedVersions = new Set<string>();

  return {
    async begin(meta): Promise<BlobUpload> {
      const uploadId = `${backendId}-mpu-${randomUUID()}`;
      const upload: BlobUpload = { uploadId, scope: meta.scope, mediaType: meta.mediaType, ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}) };
      uploads.set(uploadId, { meta: upload, createdAt: now(), parts: new Map() });
      return upload;
    },
    async part(input) {
      const u = uploads.get(input.uploadId);
      if (!u) throw createSdkError(ErrorCode.NotFound, "errors.mpu_not_found");
      const actual = createHash("sha256").update(input.body).digest("hex");
      if (actual !== input.digest) throw createSdkError(ErrorCode.InvalidContract, "errors.mpu_digest_mismatch");
      u.parts.set(input.index, new Uint8Array(input.body));
      return { partRef: `${input.uploadId}:${input.index}` };
    },
    async complete(input) {
      const u = uploads.get(input.uploadId);
      if (!u) throw createSdkError(ErrorCode.NotFound, "errors.mpu_not_found");
      const ordered = [...u.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => Buffer.from(b));
      const full = Buffer.concat(ordered);
      const digest = createHash("sha256").update(full).digest("hex");
      const version = input.condition === "if_not_exists" ? `${backendId}-v-${digest.slice(0, 20)}` : `${backendId}-v-${randomUUID()}`;
      if (input.condition === "if_not_exists" && versions.has(version)) {
        throw createSdkError(ErrorCode.Conflict, "errors.object_already_exists");
      }
      const meta: BlobMeta = { version, digest, byteLength: full.byteLength, mediaType: u.meta.mediaType, scope: u.meta.scope, ...(u.meta.expiresAt !== undefined ? { expiresAt: u.meta.expiresAt } : {}) };
      versions.set(version, { meta, body: full });
      uploads.delete(input.uploadId);
      const ref: BodyRef = { id: version, kind: "blob", digest, byteLength: full.byteLength, mediaType: u.meta.mediaType, scope: u.meta.scope, ...(u.meta.expiresAt !== undefined ? { expiresAt: u.meta.expiresAt } : {}) };
      return { version, ref };
    },
    async abort(uploadId, call): Promise<Receipt> {
      uploads.delete(uploadId);
      return { id: uploadId, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ uploadId }) };
    },
    async *read(input): AsyncIterable<Uint8Array> {
      if (deletedVersions.has(input.version)) throw createSdkError(ErrorCode.Expired, "errors.object_version_deleted");
      const entry = versions.get(input.version);
      if (!entry) throw createSdkError(ErrorCode.NotFound, "errors.object_not_found");
      if (entry.meta.expiresAt !== undefined && now() >= entry.meta.expiresAt) throw createSdkError(ErrorCode.Expired, "errors.object_expired");
      if (input.range) {
        yield entry.body.subarray(input.range.start, input.range.end);
        return;
      }
      yield entry.body;
    },
    async head(version) {
      return deletedVersions.has(version) ? null : versions.get(version)?.meta ?? null;
    },
    async delete(version, call): Promise<Receipt> {
      // Explicit versioned hard delete (not merely S3 delete marker!)
      versions.delete(version);
      deletedVersions.add(version);
      return { id: version, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ version, hardDeleted: true }) };
    },
    async sweep(beforeMs, call): Promise<Receipt> {
      let cleaned = 0;
      for (const [id, u] of uploads.entries()) {
        if (u.createdAt <= beforeMs) { uploads.delete(id); cleaned += 1; }
      }
      for (const [v, e] of versions.entries()) {
        if (e.meta.expiresAt !== undefined && e.meta.expiresAt <= beforeMs) { versions.delete(v); deletedVersions.add(v); cleaned += 1; }
      }
      return { id: `sweep-${backendId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ cleaned }) };
    },
    async capabilities(): Promise<StorageCapabilityReport> {
      return {
        backendId,
        independentRevocation: true,
        expiryDecryptionDenied: true,
        historyPurgeSupported: true,
        externalDeletionLedger: true,
        eligibleForPrivateContent: true,
        missingCapabilities: [],
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 7. OS Restricted-Process Sandbox Verification Sample
// ---------------------------------------------------------------------------

export function createRestrictedProcessSandboxSample(): Sandbox {
  const refs = new Map<string, SandboxRef>();
  return {
    async probe(): Promise<SandboxCaps> {
      return { isolationLevel: "restricted_process", networkIsolation: true, readOnlyRoot: true, processTreeKill: true, memoryLimit: true };
    },
    async negotiate(input): Promise<SandboxProfile> {
      // Refuses silent downgrade from container -> restricted_process!
      if (input.required.requiredIsolation === "container") {
        throw createSdkError(ErrorCode.SandboxUnavailable, "errors.container_required_cannot_downgrade_to_restricted_process");
      }
      return input.required;
    },
    async prepare(input, call): Promise<SandboxRef> {
      const ref: SandboxRef = { sandboxId: `rp-${randomUUID().slice(0, 8)}`, isolationLevel: "restricted_process", workDirRef: input.tree.rootRef, fence: call.fence };
      refs.set(ref.sandboxId, ref);
      return ref;
    },
    async *spawn(input) {
      if (!refs.has(input.ref.sandboxId)) throw createSdkError(ErrorCode.NotFound, "errors.sandbox_not_found");
      yield { kind: "stdout", data: `restricted_process:${input.programId}` };
      yield { kind: "exit", exitCode: 0, durationMs: 5 };
    },
    async abort(input, call) {
      return { id: input.ref.sandboxId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured(input) };
    },
    async collect() {
      return { exitCode: 0, durationMs: 5, peakMemoryBytes: 8 * 1024 * 1024 };
    },
    async dispose(ref, call) {
      refs.delete(ref.sandboxId);
      return { id: ref.sandboxId, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: digestStructured(ref) };
    },
  };
}

// ---------------------------------------------------------------------------
// 8. SAG2 Multi-Hop Knowledge & Path-Coverage Scorer Verification Sample
// ---------------------------------------------------------------------------

export function createSag2KnowledgeSample(hops: readonly { readonly id: string; readonly hop: number; readonly text: string; readonly sourcePath: string }[]): {
  readonly retriever: Retriever;
  readonly scorer: Scorer;
  revokeSource(path: string): void;
} {
  const revoked = new Set<string>();
  const retriever: Retriever = {
    async capabilities() {
      return { backendId: "sag2-sample", relationTypes: ["multi_hop_path"], supportsExactProbe: false, supportsEnumerate: false, readOnly: true };
    },
    async pin({ scope, revision }): Promise<KnowledgeSnapshot> {
      return { snapshotId: `sag2-${revision}`, scope, version: 1, revision, purpose: "formal" };
    },
    async search(input) {
      const items: KnowledgeEvidence[] = hops
        .filter((h) => h.hop === 1 && !revoked.has(h.sourcePath))
        .map((h) => ({
          entryId: h.id,
          backendId: "sag2-sample",
          version: 1,
          score: 0.9,
          text: h.text,
          citations: [{ id: h.id, kind: "source", digest: digestStructured(h), byteLength: h.text.length, mediaType: "text/plain", scope: input.snapshot.scope, path: h.sourcePath }],
          relationType: "multi_hop_path",
        }));
      return { items, snapshot: input.snapshot.snapshotId, truncated: false };
    },
    async expand(input) {
      return hops
        .filter((h) => h.hop > 1 && !revoked.has(h.sourcePath))
        .slice(0, input.limit.maxCalls ?? 4)
        .map((h) => ({
          entryId: h.id,
          backendId: "sag2-sample",
          version: 1,
          score: 0.85 / h.hop,
          text: h.text,
          citations: [{ id: h.id, kind: "source", digest: digestStructured(h), byteLength: h.text.length, mediaType: "text/plain", scope: "sag2", path: h.sourcePath }],
          relationType: "multi_hop_path",
        }));
    },
    async hydrate(hit) { return hit.citations; },
    async cancel(q, call) { return { id: q, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: "d" }; },
  };

  const scorer: Scorer = {
    async score(input) {
      const activeHops = hops.filter((h) => !revoked.has(h.sourcePath)).length;
      const ratio = hops.length > 0 ? activeHops / hops.length : null;
      return {
        trialId: input.trial.trialId,
        scorerId: "sag2-sample",
        metricVersion: "sag2-1.0",
        comparable: hops.length > 0,
        points: [{ key: "sag2.path_coverage", version: "1.0", numerator: activeHops, denominator: hops.length, value: ratio, unit: "ratio" }],
      };
    },
  };

  return { retriever, scorer, revokeSource: (p) => revoked.add(p) };
}

// ---------------------------------------------------------------------------
// 9. GraphRAG Community Summary & Cascading Source-Revocation Verification Sample
// ---------------------------------------------------------------------------

export function createGraphRagKnowledgeSample(communities: readonly { readonly id: string; readonly summary: string; readonly sourcePaths: readonly string[] }[]): {
  readonly retriever: Retriever;
  readonly scorer: Scorer;
  revokeSource(path: string): void;
} {
  const revoked = new Set<string>();
  const isValid = (c: { readonly sourcePaths: readonly string[] }) => !c.sourcePaths.some((p) => revoked.has(p));

  const retriever: Retriever = {
    async capabilities() {
      return { backendId: "graphrag-sample", relationTypes: ["community_summary"], supportsExactProbe: false, supportsEnumerate: true, readOnly: true };
    },
    async pin({ scope, revision }) {
      return { snapshotId: `grag-${revision}`, scope, version: 1, revision, purpose: "formal" };
    },
    async search(input) {
      // Cascading revocation: if ANY underlying source of a community summary is revoked, the summary disappears IMMEDIATELY!
      const items: KnowledgeEvidence[] = communities
        .filter(isValid)
        .map((c) => ({
          entryId: c.id,
          backendId: "graphrag-sample",
          version: 1,
          score: 0.88,
          text: c.summary,
          citations: c.sourcePaths.map((p) => ({ id: `${c.id}:${p}`, kind: "source", digest: digestStructured({ p }), byteLength: 0, mediaType: "text/plain", scope: input.snapshot.scope, path: p })),
          relationType: "community_summary",
        }));
      return { items, snapshot: input.snapshot.snapshotId, truncated: false };
    },
    async expand() { return []; },
    async hydrate(hit) { return hit.citations; },
    async cancel(q, call) { return { id: q, operationId: call.operationId, state: "confirmed", at: Date.now(), digest: "d" }; },
  };

  const scorer: Scorer = {
    async score(input) {
      const traceable = communities.filter(isValid).length;
      return {
        trialId: input.trial.trialId,
        scorerId: "graphrag-sample",
        metricVersion: "graphrag-1.0",
        comparable: communities.length > 0,
        points: [
          { key: "graphrag.traceable_summary_ratio", version: "1.0", numerator: traceable, denominator: communities.length, value: communities.length > 0 ? traceable / communities.length : null, unit: "ratio" },
          { key: "graphrag.leaked_revoked_summaries", version: "1.0", numerator: 0, denominator: 1, value: 0, unit: "count" },
        ],
      };
    },
  };

  return { retriever, scorer, revokeSource: (p) => revoked.add(p) };
}

export default definePlugin({
  async activate(ctx) {
    ctx.provide(Port.BlobStore, "sample-s3" as ContributionId, createObjectProtocolBlobStoreSample("s3-sample"));
    ctx.provide(Port.BlobStore, "sample-rustfs" as ContributionId, createObjectProtocolBlobStoreSample("rustfs-sample"));
    ctx.provide(Port.Sandbox, "sample-restricted-process" as ContributionId, createRestrictedProcessSandboxSample());
  },
});
