import { createSdkError, digestStructured, ErrorCode, SdkError, type Call } from "@aicr/plugin-sdk";
import { ReviewInputKind } from "@aicr/plugin-sdk/agent";
import type { Principal } from "@aicr/plugin-sdk/contracts/ingress";
import type { StateCommit, StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { redactSecrets, type TimelineStore } from "@aicr/runtime";

import { resolveManualSkillSelection, type ManualSkillPolicy, type SkillCommandInput } from "../skills/skill-governance.js";

export const REVIEW_INPUT_COLLECTION = "review_input";
const CONFLICT_RETRIES = 8;
const INPUT_LIFETIME_MS = 30 * 60_000;
const MAX_INPUT_BYTES = 32_768;
const MAX_INPUTS_PER_NODE = 256;

interface ReviewInputAddress {
  readonly nodeId: string;
  readonly planVersion: number;
  readonly expectedLeaf: string;
  readonly operationId: string;
}

export interface ReviewInputCommand extends ReviewInputAddress {
  readonly kind: typeof ReviewInputKind.Steer | typeof ReviewInputKind.FollowUp;
  readonly text: string;
}

export interface ManualReviewInputCommand extends ReviewInputAddress {
  readonly kind: typeof ReviewInputKind.ManualSkill;
  readonly selections: SkillCommandInput["selections"];
}

type InputCommand = ReviewInputCommand | ManualReviewInputCommand;

export interface ReviewInputTarget {
  readonly runId: string;
  readonly planVersion: number;
  readonly nodeId: string;
}

interface AcceptedInput {
  readonly operationId: string;
  readonly kind: ReviewInputKind;
  readonly actor: string;
  readonly artifactKey: string;
  readonly payloadDigest: string;
  readonly acceptedAt: number;
  readonly expiresAt: number;
  readonly expectedLeaf?: string;
  readonly consumedAt?: number;
  readonly discardedAt?: number;
  readonly reason?: "expired" | "denied" | "failed" | "revoked";
}

interface InputState {
  readonly leaf: string;
  readonly closed: boolean;
  readonly entries: readonly AcceptedInput[];
  readonly manualSkills?: readonly ManualSkillPolicy[];
}

export interface ManualSkillMenuItem {
  readonly id: string;
  readonly name: string;
  readonly digest: string;
  readonly requires: readonly string[];
}

function validAddress<T extends Partial<ReviewInputAddress>>(input: T | null): input is T & ReviewInputAddress {
  return Boolean(input && typeof input.nodeId === "string" && input.nodeId && input.nodeId.length <= 128 &&
    Number.isSafeInteger(input.planVersion) && input.planVersion! >= 1 &&
    typeof input.expectedLeaf === "string" && input.expectedLeaf && input.expectedLeaf.length <= 128 &&
    typeof input.operationId === "string" && /^[A-Za-z0-9_.-]{1,128}$/u.test(input.operationId));
}

export function parseReviewInput(value: unknown): ReviewInputCommand {
  const input = value as Partial<ReviewInputCommand> | null;
  if (!validAddress(input) ||
      (input.kind !== ReviewInputKind.Steer && input.kind !== ReviewInputKind.FollowUp) ||
      typeof input.text !== "string" || !input.text.trim() || input.text.trimStart().startsWith("/") || Buffer.byteLength(input.text) > MAX_INPUT_BYTES) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.review_input_invalid");
  }
  return input as ReviewInputCommand;
}

export function parseManualReviewInput(value: unknown): ManualReviewInputCommand {
  const input = value as Partial<ManualReviewInputCommand> | null;
  if (!validAddress(input) || !Array.isArray(input.selections) || !input.selections.length ||
      Buffer.byteLength(JSON.stringify(input.selections)) > MAX_INPUT_BYTES ||
      input.selections.some((entry) => !entry || typeof entry.id !== "string" || typeof entry.digest !== "string" ||
        !entry.args || typeof entry.args !== "object" || Array.isArray(entry.args) || Object.keys(entry.args).length)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_selection_invalid");
  }
  return { nodeId: input.nodeId, planVersion: input.planVersion, expectedLeaf: input.expectedLeaf, operationId: input.operationId,
    kind: ReviewInputKind.ManualSkill, selections: input.selections.map(({ id, digest, args }) => ({ id, digest, args })) };
}

const stateKey = ({ runId, planVersion, nodeId }: ReviewInputTarget) =>
  ({ collection: REVIEW_INPUT_COLLECTION, key: `${runId}:${planVersion}:${nodeId}` });
const pending = (input: AcceptedInput) => input.consumedAt === undefined && input.discardedAt === undefined;
const receipt = ({ operationId, kind, actor, acceptedAt, consumedAt, discardedAt, reason }: AcceptedInput) =>
  ({ operationId, kind, actor, acceptedAt, consumedAt, discardedAt, reason,
    state: discardedAt !== undefined ? "discarded" : consumedAt !== undefined ? "consumed" : "accepted" });

/** The journal and node checkpoint share the host's fenced state transaction. */
export class ReviewInputQueue {
  constructor(
    private readonly store: StateStore,
    private readonly timeline: TimelineStore,
    private readonly now: () => number,
  ) {}

  private async update<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < CONFLICT_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (!(error instanceof SdkError) || error.code !== ErrorCode.Conflict) throw error;
        if (attempt === CONFLICT_RETRIES - 1) throw error;
      }
    }
    throw createSdkError(ErrorCode.Conflict, "errors.review_input_conflict");
  }

  async list(runId: string, planVersion: number, call: Call) {
    const prefix = `${runId}:${planVersion}:`;
    const rows = await this.store.scan<InputState>({ collection: REVIEW_INPUT_COLLECTION, prefix, limit: 256 }, call);
    return rows.items.map(({ key, value }) => ({
      nodeId: key.slice(prefix.length), planVersion, leaf: value.leaf, open: !value.closed,
      entries: value.entries.map(receipt),
    }));
  }

  async hasInputs(runId: string, call: Call): Promise<boolean> {
    let cursor: string | undefined;
    do {
      const page = await this.store.scan<InputState>({ collection: REVIEW_INPUT_COLLECTION, prefix: `${runId}:`, limit: 128,
        ...(cursor ? { cursor } : {}) }, call);
      if (page.items.some(({ value }) => value.entries.length)) return true;
      cursor = page.next;
    } while (cursor);
    return false;
  }

  async enqueue(
    target: ReviewInputTarget,
    input: InputCommand,
    principal: Principal,
    assertRunning: () => Promise<StateCommit["preconditions"][number] | undefined>,
    call: Call,
  ) {
    const key = stateKey(target);
    const actor = `${principal.domain}:${principal.externalId}`;
    const payload = input.kind === ReviewInputKind.ManualSkill ? { selections: input.selections } : { text: redactSecrets(input.text).redacted };
    const payloadDigest = digestStructured([input.kind, input.expectedLeaf, "text" in payload ? payload.text : payload.selections, actor]);
    const artifactKey = digestStructured(["review-input", target, input.operationId, payloadDigest]);
    const accepted = await this.update(async () => {
      const row = await this.store.read<InputState>(key, call);
      const previous = row?.value.entries.find(({ operationId }) => operationId === input.operationId);
      if (previous) {
        if (previous.payloadDigest !== payloadDigest) throw createSdkError(ErrorCode.Conflict, "errors.review_input_duplicate");
        return previous;
      }
      if (!row || row.value.closed || row.value.leaf !== input.expectedLeaf || row.value.entries.length >= MAX_INPUTS_PER_NODE) return undefined;
      const running = await assertRunning();
      if (!running) return undefined;
      if (input.kind === ReviewInputKind.ManualSkill) {
        resolveManualSkillSelection(row.value.manualSkills ?? [], input.selections);
      }
      await this.timeline.savePrivateArtifact(target.runId, artifactKey, JSON.stringify({ ...payload, principal }), call);
      const acceptedAt = this.now();
      const entry: AcceptedInput = {
        operationId: input.operationId, kind: input.kind, actor, artifactKey, payloadDigest,
        acceptedAt, expiresAt: acceptedAt + INPUT_LIFETIME_MS,
        ...(input.kind === ReviewInputKind.ManualSkill ? { expectedLeaf: input.expectedLeaf } : {}),
      };
      await this.store.commit({
        preconditions: [running, { ...key, expectedVersion: row.version }],
        mutations: [{ ...key, op: "put", value: { ...row.value, entries: [...row.value.entries, entry] } }],
      }, call);
      return entry;
    });
    if (!accepted) throw createSdkError(ErrorCode.Conflict, "errors.review_input_target_changed");
    return receipt(accepted);
  }

  async manualMenu(target: ReviewInputTarget, expectedLeaf: string, call: Call): Promise<readonly ManualSkillMenuItem[]> {
    const row = await this.store.read<InputState>(stateKey(target), call);
    if (!row || row.value.closed || row.value.leaf !== expectedLeaf) throw createSdkError(ErrorCode.Conflict, "errors.review_input_target_changed");
    return (row.value.manualSkills ?? []).filter(({ invocation }) => invocation.allowUserManual)
      .map(({ id, name, digest, requires }) => ({ id, name, digest, requires }));
  }

  async revokeManual(target: ReviewInputTarget, operationId: string, call: Call) {
    const key = stateKey(target);
    return this.update(async () => {
      const row = await this.store.read<InputState>(key, call);
      const entry = row?.value.entries.find((item) => item.kind === ReviewInputKind.ManualSkill && item.operationId === operationId);
      if (!row || !entry) throw createSdkError(ErrorCode.NotFound, "errors.skill_invocation_missing");
      if (entry.discardedAt !== undefined) return receipt(entry);
      const revoked: AcceptedInput = { ...entry, discardedAt: this.now(), reason: "revoked" };
      await this.store.commit({
        preconditions: [{ ...key, expectedVersion: row.version }],
        mutations: [{ ...key, op: "put", value: { ...row.value, entries: row.value.entries.map((item) => item === entry ? revoked : item) } }],
      }, call);
      return receipt(revoked);
    });
  }

  async assertManualActive(target: ReviewInputTarget, ids: ReadonlySet<string>, authorize: (principal: Principal) => Promise<boolean>, call: Call) {
    if (!ids.size) return;
    const key = stateKey(target);
    const row = await this.store.read<InputState>(key, call);
    if (!row) throw createSdkError(ErrorCode.Denied, "errors.skill_manual_revoked");
    for (const id of ids) {
      const entry = row.value.entries.find(({ operationId, kind }) => operationId === id && kind === ReviewInputKind.ManualSkill);
      if (!entry || entry.discardedAt !== undefined || entry.expiresAt <= this.now()) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_manual_revoked");
      }
      const body = await this.timeline.readPrivateArtifact(target.runId, entry.artifactKey, call);
      if (!body || !await authorize((JSON.parse(body) as { principal: Principal }).principal)) {
        throw createSdkError(ErrorCode.Denied, "errors.skill_manual_revoked");
      }
    }
    return { ...key, expectedVersion: row.version };
  }

  async saveBoundary(target: ReviewInputTarget, leaf: string, consumed: readonly string[], checkpoint: StateCommit, call: Call,
    manualSkills?: readonly ManualSkillPolicy[]): Promise<void> {
    const key = stateKey(target);
    await this.update(async () => {
      const row = await this.store.read<InputState>(key, call);
      const consumedAt = this.now();
      const entries = (row?.value.entries ?? []).map((entry) =>
        pending(entry) && consumed.includes(entry.operationId) ? { ...entry, consumedAt } : entry);
      await this.store.commit({
        preconditions: [...checkpoint.preconditions, { ...key, expectedVersion: row?.version ?? null }],
        mutations: [...checkpoint.mutations, { ...key, op: "put", value: {
          ...row?.value, leaf, entries, closed: row?.value.closed ?? false, ...(manualSkills ? { manualSkills } : {}),
        } }],
      }, call);
    });
  }

  async next(
    target: ReviewInputTarget,
    boundary: "idle" | "turn",
    reauthorize: (principal: Principal, kind: ReviewInputKind) => Promise<boolean>,
    call: Call,
    resolveManual?: (selections: SkillCommandInput["selections"]) => string,
  ) {
    const key = stateKey(target);
    return this.update(async () => {
      for (;;) {
        const row = await this.store.read<InputState>(key, call);
        if (!row || row.value.closed) return undefined;
        const entries = row.value.entries.filter(pending);
        const selected = entries.find(({ kind }) => kind === ReviewInputKind.Steer || kind === ReviewInputKind.ManualSkill) ??
          (boundary === "idle" ? entries[0] : undefined);
        if (!selected) return undefined;
        let reason: AcceptedInput["reason"] = "expired";
        if (selected.expiresAt > this.now()) {
          const body = await this.timeline.readPrivateArtifact(target.runId, selected.artifactKey, call);
          if (!body) throw createSdkError(ErrorCode.NotFound, "errors.review_input_body_missing");
          const { text, selections, principal } = JSON.parse(body) as { text?: string; selections?: SkillCommandInput["selections"]; principal: Principal };
          if (await reauthorize(principal, selected.kind)) {
            if (selected.kind !== ReviewInputKind.ManualSkill && text !== undefined) {
              return { operationId: selected.operationId, kind: selected.kind, text };
            }
            if (resolveManual && selections && selected.expectedLeaf === row.value.leaf) {
              try {
                return { operationId: selected.operationId, kind: selected.kind, text: resolveManual(selections) };
              } catch (error) {
                if (!(error instanceof SdkError)) throw error;
              }
            }
          }
          reason = "denied";
        }
        const discarded = { ...selected, discardedAt: this.now(), reason };
        await this.store.commit({
          preconditions: [{ ...key, expectedVersion: row.version }],
          mutations: [{ ...key, op: "put", value: { ...row.value, entries: row.value.entries.map((entry) => entry === selected ? discarded : entry) } }],
        }, call);
      }
    });
  }

  async close(target: ReviewInputTarget, call: Call, failure?: "failed"): Promise<boolean> {
    const key = stateKey(target);
    return this.update(async () => {
      const row = await this.store.read<InputState>(key, call);
      if (!row || row.value.closed) return true;
      if (!failure && row.value.entries.some(pending)) return false;
      const entries = failure ? row.value.entries.map((entry) => pending(entry)
        ? { ...entry, discardedAt: this.now(), reason: failure } : entry) : row.value.entries;
      await this.store.commit({
        preconditions: [{ ...key, expectedVersion: row.version }],
        mutations: [{ ...key, op: "put", value: { ...row.value, closed: true, entries } }],
      }, call);
      return true;
    });
  }
}
