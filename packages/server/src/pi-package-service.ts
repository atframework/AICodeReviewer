import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isPlainObject, mergePiPackagePolicies, PI_RELEASE_PACKAGES, type EffectiveConfigV2, type ConfigStore, type PiPackageSelection } from "@aicr/core";
import type { BuiltinPiPackage } from "@aicr/agents";
import { createPiPackagePreparer } from "./pi-package-artifact.js";
import { createPiPackageUpdater, type PiUpdateJob } from "./pi-package-updates.js";
import { gt } from "semver";

export type PiPackageAction = "retry" | "rollback" | "resume";

function scopedPolicies(config: EffectiveConfigV2, workspaceId?: string) {
  const layers = [
    { owner: "global", policy: config.agent },
    { owner: "workspace-defaults", policy: config.workspaces.defaults.agent },
  ] as Parameters<typeof mergePiPackagePolicies>[0][number][];
  if (workspaceId && Object.hasOwn(config.workspaces.instances, workspaceId)) {
    layers.push({ owner: `workspace:${workspaceId}`, policy: config.workspaces.instances[workspaceId]?.agent });
  }
  const parents = mergePiPackagePolicies(layers.slice(0, -1));
  const releases = mergePiPackagePolicies(layers.slice(0, 1));
  return mergePiPackagePolicies(layers).map(selection => ({ selection, parent: parents.find(entry =>
    entry.name === selection.name && entry.owner === selection.parentOwner) ?? releases.find(entry =>
    entry.name === selection.name && entry.owner === selection.parentOwner) }));
}

export interface RuntimePiPackage extends BuiltinPiPackage {
  readonly root: string;
}

async function verifyPreparedPackage(root: string, platform: string, item: BuiltinPiPackage): Promise<RuntimePiPackage | undefined> {
  if (item.platform !== platform || !/^[0-9a-f]{64}$/u.test(item.id)) return undefined;
  const artifactRoot = join(root, item.id);
  const [base, physical, receipt] = await Promise.all([
    realpath(root).catch(() => undefined),
    realpath(artifactRoot).catch(() => undefined),
    readFile(join(artifactRoot, "verified.json"), "utf8").then(raw => JSON.parse(raw) as unknown).catch(() => undefined),
  ]);
  if (!base || !physical || !isPlainObject(receipt) || receipt.id !== item.id || receipt.name !== item.name ||
    receipt.version !== item.version || receipt.platform !== item.platform) return undefined;
  const inside = relative(base, physical);
  if (inside === "" || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) return undefined;
  return { ...item, root: physical };
}

function activeReviewPackages(config: EffectiveConfigV2, workspaceId?: string) {
  return scopedPolicies(config, workspaceId).map(job => job.selection)
    .filter(selection => allowed(selection) && selection.phases.includes("complex_review"));
}

function allowed(selection: PiPackageSelection): boolean {
  return selection.enabled && selection.phases.length > 0 && selection.owner !== "release" && !Object.hasOwn(PI_RELEASE_PACKAGES, selection.name);
}

export function piPackageJobs(config: EffectiveConfigV2): PiUpdateJob[] {
  const configured: PiUpdateJob[] = [];
  if ((config.workspaces.defaults.agent?.default ?? config.agent.default) === "builtin") configured.push(...scopedPolicies(config));
  for (const [id, { agent }] of Object.entries(config.workspaces.instances)) {
    if ((agent?.default ?? config.workspaces.defaults.agent?.default ?? config.agent.default) === "builtin") configured.push(...scopedPolicies(config, id));
  }
  for (const rule of config.routing?.rules ?? []) {
    if (rule.enabled && rule.analysis?.agent?.default === "builtin" && Object.hasOwn(config.workspaces.instances, rule.workspace)) {
      configured.push(...scopedPolicies(config, rule.workspace));
    }
  }
  return configured.filter(job => allowed(job.selection));
}

export function createPiPackageService(options: {
  readonly root: string;
  readonly store: ConfigStore;
  readonly namespace: string;
  readonly readConfig: () => Promise<EffectiveConfigV2>;
  readonly fetcher?: typeof fetch;
}) {
  const { root, store, namespace, readConfig } = options;
  const jobs = piPackageJobs;
  const preparer = createPiPackagePreparer({ root, sdkVersion: "1.7.0", ...(options.fetcher ? { fetcher: options.fetcher } : {}) });
  const updater = createPiPackageUpdater({ store, namespace, preparer, async isDesired(selection) {
    const key = updater.keyOf(selection);
    return jobs(await readConfig()).some(job => updater.keyOf(job.selection) === key && job.selection.autoUpdate === selection.autoUpdate);
  } });
  const abort = new AbortController();
  let work: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const tick = (): Promise<void> => {
    if (work || abort.signal.aborted) return work ?? Promise.resolve();
    work = readConfig().then(config => updater.tick(jobs(config), config.agent.package_store, abort.signal)).finally(() => { work = undefined; });
    return work;
  };
  return {
    tick,
    start() {
      if (timer || abort.signal.aborted) return;
      const schedule = () => void tick().catch(() => {
        console.warn(JSON.stringify({ level: "warn", msg: "Pi package preparation could not read its scheduling state." }));
      });
      timer = setInterval(schedule, 60_000);
      timer.unref();
      schedule();
    },
    async close() {
      if (timer) clearInterval(timer);
      abort.abort();
      await work?.catch(() => {});
    },
    async status(selection: PiPackageSelection) {
      if (Object.hasOwn(PI_RELEASE_PACKAGES, selection.name)) return {
        status: "bundled", preparedVersion: PI_RELEASE_PACKAGES[selection.name as keyof typeof PI_RELEASE_PACKAGES],
      };
      const record = await updater.readWithVersion(selection);
      if (!record) return { status: "unprepared" };
      const { state, version } = record;
      return {
        status: state.active ? "prepared" : state.target?.attempt.exhausted || state.discovery?.exhausted ? "exhausted"
          : (state.leaseUntil ?? 0) > Date.now() ? "preparing" : "pending",
        preparedVersion: state.active?.version, nextCheck: state.nextCheck || undefined,
        target: state.target, discovery: state.discovery,
        ...(state.rollbackPin ? { rollbackPinned: true, ...(selection.autoUpdate ? { resumeVersion: version } : {}) } : {}),
        ...(!state.rollbackPin && (state.target?.attempt.exhausted || state.discovery?.exhausted) ? { retryVersion: version } : {}),
        ...(!state.rollbackPin && state.previous && state.active && gt(state.active.version, state.previous.version)
          ? { rollbackVersion: version, previousVersion: state.previous.version } : {}),
      };
    },
    async control(action: PiPackageAction, input: {
      readonly owner: string; readonly name: string; readonly expectedVersion: number; readonly operationId: string;
    }) {
      const match = jobs(await readConfig()).find(({ selection }) => selection.owner === input.owner && selection.name === input.name);
      if (!match) return "unavailable" as const;
      return action === "retry" ? updater.retry(match.selection, input.expectedVersion, input.operationId)
        : updater.changeVersion(match.selection, input.expectedVersion, input.operationId, action);
    },
    async select(config: EffectiveConfigV2, workspaceId?: string): Promise<RuntimePiPackage[]> {
      if (process.platform !== "linux") return [];
      const selected: RuntimePiPackage[] = [];
      for (const selection of activeReviewPackages(config, workspaceId)) {
        const state = await updater.read(selection);
        const active = state?.active;
        if (!active || active.name !== selection.name) continue;
        const verified = await verifyPreparedPackage(root, preparer.platform, { ...active, resources: selection.resources });
        if (verified) selected.push(verified);
      }
      return selected;
    },
    async restorePinned(packages: readonly BuiltinPiPackage[], workspaceId?: string): Promise<RuntimePiPackage[]> {
      if (packages.length === 0) return [];
      const allowed = new Set(activeReviewPackages(await readConfig(), workspaceId).map(item => item.name));
      return Promise.all(packages.map(async item => {
        if (!allowed.has(item.name)) throw new Error("A pinned Pi package from the saved review is no longer allowed.");
        const verified = await verifyPreparedPackage(root, preparer.platform, item);
        if (!verified) throw new Error("A pinned Pi package from the saved review is unavailable on this host.");
        return verified;
      }));
    },
  };
}
