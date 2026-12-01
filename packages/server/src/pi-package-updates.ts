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
  readonly target?: { readonly version: string; readonly attempt: PiPackageAttempt } | undefined;
  readonly discovery?: PiPackageAttempt | undefined;
  readonly nextCheck: number;
  readonly leaseUntil?: number | undefined;
}

export interface PiUpdateJob {
  readonly selection: PiPackageSelection;
  readonly parent?: PiPackageSelection | undefined;
}

interface PreparePiArtifact {
  readonly platform: string;
  resolveVersion(name: string, selector: string | undefined, signal?: AbortSignal): Promise<string>;
  prepare(name: string, version: string, signal?: AbortSignal): Promise<PiPreparedArtifact>;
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
  const now = input.now ?? Date.now;
  const keyOf = (selection: PiPackageSelection) => `pi-package/${stableConfigHash([
    preparer.platform, selection.owner, selection.name, selection.source, selection.version ?? null, selection.autoUpdate,
  ])}`;
  const jitter = input.jitterMs ?? (key => Number.parseInt(key.slice(-6), 16) % 600_000);
  let busy = false;
  let cursor = 0;
  const write = (key: string, expectedVersion: number | null, value: PackageState) =>
    store.writeRuntimeState({ namespace, key, expectedVersion, snapshotId: null, value, now: now() });
  const read = async (selection: PiPackageSelection) => readState((await store.readRuntimeState(namespace, keyOf(selection)))?.value);
  const pickTime = (key: string, hours: number) => now() + hours * HOUR + Math.max(0, jitter(key));
  const tryOnce = (key: string, prior: PiPackageAttempt | undefined, delays: readonly number[]): PiPackageAttempt => {
    const count = (prior?.count ?? 0) + 1;
    const delay = delays[count - 1];
    return { count, nextAt: delay === undefined ? now() : pickTime(key, delay), exhausted: delay === undefined };
  };
  const scheduleFailure = (key: string, attempt: PiPackageAttempt, delays: readonly number[], error: unknown): PiPackageAttempt => {
    const { outcome, permanent } = failure(error);
    const retryAfter = error instanceof PiArtifactError ? error.retryAfterMs ?? 0 : 0;
    const configuredDelay = delays[attempt.count - 1];
    return {
      ...attempt,
      nextAt: Math.max(attempt.nextAt, configuredDelay === undefined ? 0 : pickTime(key, configuredDelay),
        retryAfter > 0 ? now() + retryAfter + Math.max(0, jitter(key)) : 0),
      exhausted: attempt.exhausted || permanent, lastError: outcome,
    };
  };

  async function advance(job: PiUpdateJob, delays: readonly number[], checkHours: number, signal?: AbortSignal): Promise<void> {
    const { selection, parent } = job;
    if (selection.owner === "release" || !selection.enabled || selection.phases.length === 0 || signal?.aborted) return;
    const key = keyOf(selection);
    let entry = await store.readRuntimeState(namespace, key);
    let state = readState(entry?.value) ?? { name: selection.name, owner: selection.owner, policy: key, nextCheck: 0 };
    const leaseBusy = () => (state.leaseUntil ?? 0) > now();
    if (leaseBusy()) return;
    const movable = selection.autoUpdate && (!selection.version || !valid(selection.version));
    if (state.active && !movable && !state.target) return;

    if (selection.freezesParent && !state.active && parent && !state.target) {
      const inherited = await read(parent);
      if (inherited?.active && (!selection.version || satisfies(inherited.active.version, selection.version))) {
        if (await input.isDesired(selection)) await write(key, entry?.version ?? null, { ...state, active: inherited.active });
        return;
      }
    }

    // Resolve a version at the normal check cadence; if that exact candidate
    // is cooling down, retry it directly without another discovery request.
    if (!state.target || state.target.attempt.exhausted) {
      if (state.discovery?.exhausted || Math.max(state.nextCheck, state.discovery?.nextAt ?? 0) > now()) return;
      if (state.target?.attempt.exhausted && !movable) return;
      if (!await input.isDesired(selection)) return;
      const attempt = tryOnce(key, state.discovery, delays);
      const claim = await write(key, entry?.version ?? null, { ...state, discovery: attempt, leaseUntil: now() + LEASE_MS });
      if (!claim) return;
      try {
        const version = await preparer.resolveVersion(selection.name, selection.version, signal);
        if (!valid(version)) throw new PiArtifactError("not_compatible", "The registry did not select a valid version.");
        const newer = !state.active || gt(version, state.active.version);
        const newTarget = newer && (!state.target || gt(version, state.target.version));
        state = { ...state, discovery: undefined, leaseUntil: undefined, nextCheck: pickTime(key, checkHours),
          ...(newTarget ? { target: { version, attempt: { count: 0, nextAt: 0, exhausted: false } } } : {}) };
      } catch (error) {
        await write(key, claim.version, { ...state, leaseUntil: undefined,
          discovery: scheduleFailure(key, attempt, delays, error) });
        return;
      }
      entry = await write(key, claim.version, state);
      if (!entry) return;
    }

    const target = state.target;
    if (!target || target.attempt.exhausted || target.attempt.nextAt > now() || signal?.aborted ||
      !await input.isDesired(selection)) return;
    const attempt = tryOnce(key, target.attempt, delays);
    const claim = await write(key, entry?.version ?? null, { ...state,
      target: { version: target.version, attempt }, leaseUntil: now() + LEASE_MS });
    if (!claim) return;
    try {
      const { id, name, version, platform } = await preparer.prepare(selection.name, target.version, signal);
      if (name !== selection.name || version !== target.version || platform !== preparer.platform) {
        throw new PiArtifactError("integrity_failed", "The prepared artifact does not match the leased package.");
      }
      // Policy changes are scoped by key. An obsolete worker can never
      // activate its result for an owner/version policy that has changed.
      if (!signal?.aborted && await input.isDesired(selection)) await write(key, claim.version, {
        ...state, target: undefined, leaseUntil: undefined, active: { id, name, version, platform }, nextCheck: pickTime(key, checkHours),
      });
    } catch (error) {
      await write(key, claim.version, { ...state, leaseUntil: undefined,
        target: { version: target.version, attempt: scheduleFailure(key, attempt, delays, error) } });
    }
  }

  return {
    keyOf,
    read,
    async tick(jobs: readonly PiUpdateJob[], policy?: { check_interval_hours?: number | undefined; retry_delays_hours?: readonly number[] | undefined },
      signal?: AbortSignal): Promise<void> {
      if (busy || jobs.length === 0) return;
      busy = true;
      try {
        const unique = [...new Map(jobs.map(job => [keyOf(job.selection), job])).values()];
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
