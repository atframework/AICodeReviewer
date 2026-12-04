import { isPlainObject, stableConfigHash, type ConfigStore, type PiPackageSelection } from "@aicr/core";
import { gt, satisfies, valid } from "semver";
import { PiArtifactError, type PiPreparedArtifact } from "./pi-package-artifact.js";

const HOUR = 3_600_000;
const LEASE_MS = 240_000;
const MAX_CANDIDATES_PER_TICK = 8;

type ActiveArtifact = Omit<PiPreparedArtifact, "path">;

export interface PiPackageAttempt {
  readonly count: number;
  readonly nextAt: number;
  readonly exhausted: boolean;
  readonly lastError?: string | undefined;
}

interface PackageState {
  readonly name: string;
  readonly owner: string;
  readonly policy: string;
  readonly active?: ActiveArtifact | undefined;
  readonly previous?: ActiveArtifact | undefined;
  readonly target?: { readonly version: string; readonly attempt: PiPackageAttempt; readonly recoveryAt?: number } | undefined;
  readonly discovery?: PiPackageAttempt | undefined;
  readonly nextCheck: number;
  readonly leaseUntil?: number | undefined;
  readonly suspended?: boolean | undefined;
  readonly manualRetry?: { readonly operationId: string; readonly requestedAt: number;
    readonly actor: "admin-api"; readonly targetVersion?: string } | undefined;
  readonly rollbackPin?: boolean | undefined;
  readonly manualVersionChange?: { readonly operationId: string; readonly action: "rollback" | "resume";
    readonly requestedAt: number; readonly actor: "admin-api" } | undefined;
}

export interface PiUpdateJob {
  readonly selection: PiPackageSelection;
  readonly parent?: PiPackageSelection | undefined;
}

interface PreparePiArtifact {
  readonly platform: string;
  readonly sdkVersion?: string;
  resolveVersion(name: string, selector: string | undefined, signal?: AbortSignal): Promise<string>;
  prepare(name: string, version: string, signal?: AbortSignal): Promise<PiPreparedArtifact>;
  recover?(name: string, version: string): Promise<PiPreparedArtifact | undefined>;
}

function readState(input: unknown): PackageState | undefined {
  if (!isPlainObject(input) || typeof input.name !== "string" || typeof input.owner !== "string" ||
    typeof input.policy !== "string" || !Number.isFinite(input.nextCheck)) return undefined;
  return input as unknown as PackageState;
}

function failure(error: unknown): { outcome: string; permanent: boolean } {
  if (error instanceof PiArtifactError) {
    return { outcome: error.code, permanent: error.code === "integrity_failed" || error.code === "not_compatible" };
  }
  return { outcome: "prepare_failed", permanent: false };
}

export function createPiPackageUpdater(input: {
  readonly store: ConfigStore;
  readonly namespace: string;
  readonly preparer: PreparePiArtifact;
  readonly now?: () => number;
  readonly jitterMs?: (key: string) => number;
  /** Re-read effective policy after long I/O before activating a result. */
  readonly isDesired: (selection: PiPackageSelection) => Promise<boolean>;
}) {
  const { store, namespace, preparer } = input;
  const now = input.now ? async () => input.now!() : async () => await store.currentTime?.() ?? Date.now();
  const keyOf = (selection: PiPackageSelection) => `pi-package/${stableConfigHash([
    preparer.platform, preparer.sdkVersion ?? null, selection.owner, selection.name, selection.source, selection.version ?? null,
  ])}`;
  const jitter = input.jitterMs ?? (key => Number.parseInt(key.slice(-6), 16) % 600_000);
  let busy = false;
  let cursor = 0;
  const write = async (key: string, expectedVersion: number | null, value: PackageState) =>
    store.writeRuntimeState({ namespace, key, expectedVersion, snapshotId: null, value, now: await now() });
  const readWithVersion = async (selection: PiPackageSelection) => {
    const record = await store.readRuntimeState(namespace, keyOf(selection));
    const state = readState(record?.value);
    return record && state ? { state, version: record.version } : undefined;
  };
  const read = async (selection: PiPackageSelection) => (await readWithVersion(selection))?.state;
  const pickTime = async (key: string, hours: number) => await now() + hours * HOUR + Math.max(0, jitter(key));
  const tryOnce = async (key: string, prior: PiPackageAttempt | undefined, delays: readonly number[]): Promise<PiPackageAttempt> => {
    const count = (prior?.count ?? 0) + 1;
    const delay = delays[count - 1];
    return { count, nextAt: delay === undefined ? await now() : await pickTime(key, delay), exhausted: delay === undefined };
  };
  const scheduleFailure = async (key: string, attempt: PiPackageAttempt, delays: readonly number[], error: unknown): Promise<PiPackageAttempt> => {
    const { outcome, permanent } = failure(error);
    const retryAfter = error instanceof PiArtifactError ? error.retryAfterMs ?? 0 : 0;
    const configuredDelay = delays[attempt.count - 1];
    return {
      ...attempt,
      nextAt: Math.max(attempt.nextAt, configuredDelay === undefined ? 0 : await pickTime(key, configuredDelay),
        retryAfter > 0 ? await now() + retryAfter + Math.max(0, jitter(key)) : 0),
      exhausted: attempt.exhausted || permanent, lastError: outcome,
    };
  };
  const matchesLease = (prepared: PiPreparedArtifact, name: string, version: string) =>
    prepared.name === name && prepared.version === version && prepared.platform === preparer.platform;

  async function advance(job: PiUpdateJob, delays: readonly number[], checkHours: number, signal?: AbortSignal): Promise<void> {
    const { selection, parent } = job;
    if (selection.owner === "release" || !selection.enabled || selection.phases.length === 0 || signal?.aborted) return;
    const key = keyOf(selection);
    let entry = await store.readRuntimeState(namespace, key);
    let state = readState(entry?.value) ?? { name: selection.name, owner: selection.owner, policy: key, nextCheck: 0 };
    const leaseBusy = async () => (state.leaseUntil ?? 0) > await now();
    if (await leaseBusy()) return;
    if (state.rollbackPin) return;

    if (!selection.autoUpdate && state.target?.attempt.count === 0 && state.manualRetry?.targetVersion !== state.target.version) {
      const cleared = await write(key, entry?.version ?? null, { ...state, target: undefined });
      if (!cleared) return;
      entry = cleared;
      state = { ...state, target: undefined };
    }
    const resumeFrozen = state.suspended === true && selection.freezesParent;
    if (state.suspended) {
      const resumed = await write(key, entry?.version ?? null, { ...state, suspended: undefined });
      if (!resumed) return;
      entry = resumed;
      state = { ...state, suspended: undefined };
    }

    const exhausted = state.target?.attempt.exhausted ? state.target : undefined;
    if (exhausted && preparer.recover && (exhausted.recoveryAt ?? 0) <= await now()) {
      if (!await input.isDesired(selection)) return;
      const target = { ...exhausted, recoveryAt: await pickTime(key, checkHours) };
      const claim = await write(key, entry?.version ?? null, { ...state, target, leaseUntil: await now() + LEASE_MS });
      if (!claim) return;
      let recovered: PiPreparedArtifact | undefined;
      let recoveryError: string | undefined;
      try {
        recovered = await preparer.recover(selection.name, target.version);
        if (recovered && !matchesLease(recovered, selection.name, target.version)) {
          recovered = undefined;
          throw new PiArtifactError("integrity_failed", "The recovered artifact does not match the exhausted package target.");
        }
      } catch (error) {
        recoveryError = failure(error).outcome;
      }
      if (recovered && !signal?.aborted && await input.isDesired(selection)) {
        await write(key, claim.version, { ...state, target: undefined, leaseUntil: undefined,
          active: { id: recovered.id, name: recovered.name, version: recovered.version, platform: recovered.platform },
          previous: state.active?.id === recovered.id ? state.previous : state.active ?? state.previous,
          nextCheck: await pickTime(key, checkHours) });
        return;
      }
      state = { ...state, leaseUntil: undefined,
        target: recoveryError ? { ...target, attempt: { ...target.attempt, lastError: recoveryError } } : target };
      entry = await write(key, claim.version, state);
      if (!entry) return;
    }

    const movable = selection.autoUpdate && (!selection.version || !valid(selection.version));
    if (state.active && !movable && !state.target && !resumeFrozen) return;

    if (selection.freezesParent && (resumeFrozen || !state.active) && parent && !state.target) {
      const inherited = await read(parent);
      if (inherited?.active && (!selection.version || satisfies(inherited.active.version, selection.version))) {
        if (await input.isDesired(selection)) await write(key, entry?.version ?? null, { ...state, active: inherited.active });
        return;
      }
    }

    // Resolve a version at the normal check cadence; if that exact candidate
    // is cooling down, retry it directly without another discovery request.
    if (!state.target || state.target.attempt.exhausted) {
      if (state.discovery?.exhausted || Math.max(state.nextCheck, state.discovery?.nextAt ?? 0) > await now()) return;
      if (state.target?.attempt.exhausted && !movable) return;
      if (!await input.isDesired(selection)) return;
      const attempt = await tryOnce(key, state.discovery, delays);
      const claim = await write(key, entry?.version ?? null, { ...state, discovery: attempt, leaseUntil: await now() + LEASE_MS });
      if (!claim) return;
      try {
        const version = await preparer.resolveVersion(selection.name, selection.version, signal);
        if (!valid(version)) throw new PiArtifactError("not_compatible", "The registry did not select a valid version.");
        const newer = !state.active || gt(version, state.active.version);
        const newTarget = newer && (!state.target || gt(version, state.target.version));
        state = { ...state, discovery: undefined, leaseUntil: undefined, nextCheck: await pickTime(key, checkHours),
          ...(newTarget ? { target: { version, attempt: { count: 0, nextAt: 0, exhausted: false } } } : {}) };
      } catch (error) {
        await write(key, claim.version, { ...state, leaseUntil: undefined,
          discovery: await scheduleFailure(key, attempt, delays, error) });
        return;
      }
      entry = await write(key, claim.version, state);
      if (!entry) return;
    }

    const target = state.target;
    if (!target || target.attempt.exhausted || target.attempt.nextAt > await now() || signal?.aborted ||
      !await input.isDesired(selection)) return;
    const attempt = await tryOnce(key, target.attempt, delays);
    const claim = await write(key, entry?.version ?? null, { ...state,
      target: { version: target.version, attempt }, leaseUntil: await now() + LEASE_MS });
    if (!claim) return;
    try {
      const { id, name, version, platform } = await preparer.prepare(selection.name, target.version, signal);
      const prepared = { id, name, version, platform, path: "" };
      if (!matchesLease(prepared, selection.name, target.version)) {
        throw new PiArtifactError("integrity_failed", "The prepared artifact does not match the leased package.");
      }
      // Policy changes are scoped by key. An obsolete worker can never
      // activate its result for an owner/version policy that has changed.
      if (!signal?.aborted && await input.isDesired(selection)) await write(key, claim.version, {
        ...state, target: undefined, leaseUntil: undefined, active: { id, name, version, platform }, nextCheck: await pickTime(key, checkHours),
        previous: state.active?.id === id ? state.previous : state.active ?? state.previous,
      });
    } catch (error) {
      await write(key, claim.version, { ...state, leaseUntil: undefined,
        target: { version: target.version, attempt: await scheduleFailure(key, attempt, delays, error) } });
    }
  }

  return {
    keyOf,
    read,
    readWithVersion,
    async retry(selection: PiPackageSelection, expectedVersion: number, operationId: string) {
      if (!await input.isDesired(selection)) return "unavailable" as const;
      const record = await readWithVersion(selection);
      if (!record) return "unavailable" as const;
      const { state, version } = record;
      if (state.manualRetry?.operationId === operationId) return "accepted" as const;
      const requestedAt = await now();
      if (expectedVersion !== version || state.rollbackPin || (state.leaseUntil ?? 0) > requestedAt) return "changed" as const;
      const target = state.target?.attempt.exhausted ? state.target : undefined;
      if (!target && !state.discovery?.exhausted) return "changed" as const;
      const manualRetry = { operationId, requestedAt, actor: "admin-api" as const, ...(target ? { targetVersion: target.version } : {}) };
      const ready = await write(keyOf(selection), version, target
        ? { ...state, target: { version: target.version, attempt: { count: 0, nextAt: requestedAt, exhausted: false } }, manualRetry }
        : { ...state, nextCheck: requestedAt, discovery: undefined, manualRetry });
      if (ready) return "accepted" as const;
      const latest = await read(selection);
      return latest?.manualRetry?.operationId === operationId ? "accepted" as const : "changed" as const;
    },
    async changeVersion(selection: PiPackageSelection, expectedVersion: number, operationId: string, action: "rollback" | "resume") {
      if (!await input.isDesired(selection)) return "unavailable" as const;
      const record = await readWithVersion(selection);
      if (!record) return "unavailable" as const;
      const { state, version } = record;
      if (state.manualVersionChange?.operationId === operationId) {
        return state.manualVersionChange.action === action ? "accepted" as const : "changed" as const;
      }
      const requestedAt = await now();
      if (expectedVersion !== version || (state.leaseUntil ?? 0) > requestedAt) return "changed" as const;
      const key = keyOf(selection);
      const manualVersionChange = { operationId, requestedAt, action, actor: "admin-api" as const };
      if (action === "resume") {
        if (!state.rollbackPin || !selection.autoUpdate) return "changed" as const;
        return await write(key, version, { ...state, rollbackPin: undefined, discovery: undefined, manualVersionChange, nextCheck: requestedAt })
          ? "accepted" as const : "changed" as const;
      }
      if (state.rollbackPin || !state.active || !state.previous || !preparer.recover ||
        !gt(state.active.version, state.previous.version)) return "changed" as const;
      const claim = await write(key, version, { ...state, leaseUntil: requestedAt + LEASE_MS });
      if (!claim) return "changed" as const;
      let selected: PiPreparedArtifact | undefined;
      try {
        const previous = state.previous;
        const artifact = await preparer.recover(selection.name, previous.version);
        if (artifact?.id === previous.id && matchesLease(artifact, previous.name, previous.version) &&
          (!selection.version || satisfies(previous.version, selection.version)) && await input.isDesired(selection)) selected = artifact;
      } catch {
        await write(key, claim.version, { ...state, leaseUntil: undefined });
        return "unavailable" as const;
      }
      if (!selected) {
        await write(key, claim.version, { ...state, leaseUntil: undefined });
        return "unavailable" as const;
      }
      const { id, name, version: targetVersion, platform } = selected;
      return await write(key, claim.version, { ...state, leaseUntil: undefined, rollbackPin: true, target: undefined,
        active: { id, name, version: targetVersion, platform }, previous: state.active, manualVersionChange })
        ? "accepted" as const : "changed" as const;
    },
    async tick(jobs: readonly PiUpdateJob[], policy?: { check_interval_hours?: number | undefined; retry_delays_hours?: readonly number[] | undefined },
      signal?: AbortSignal): Promise<void> {
      if (busy) return;
      busy = true;
      try {
        const unique = [...new Map(jobs.map(job => [keyOf(job.selection), job])).values()];
        const current = new Set(unique.map(job => keyOf(job.selection)));
        const stored = await store.listRuntimeStates(namespace);
        for (const record of stored) {
          const state = readState(record.value);
          if (!record.key.startsWith("pi-package/") || current.has(record.key) || !state || state.suspended) continue;
          await write(record.key, record.version, { ...state, suspended: true });
        }
        const count = Math.min(unique.length, MAX_CANDIDATES_PER_TICK);
        for (let i = 0; i < count && !signal?.aborted; i++) {
          const job = unique[cursor++ % unique.length]!;
          await advance(job, policy?.retry_delays_hours ?? [24, 72], policy?.check_interval_hours ?? 24, signal);
        }
      } finally {
        busy = false;
      }
    },
  };
}
