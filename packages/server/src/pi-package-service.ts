import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isPlainObject, mergePiPackagePolicies, PI_RELEASE_PACKAGES, type EffectiveConfigV2, type ConfigStore, type PiPackageSelection } from "@aicr/core";
import type { BuiltinPiPackage } from "@aicr/agents";
import { createPiPackagePreparer } from "./pi-package-artifact.js";
import { createPiPackageUpdater, type PiUpdateJob } from "./pi-package-updates.js";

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
      const state = await updater.read(selection);
      if (!state) return { status: "unprepared" };
      return {
        status: state.active ? "prepared" : state.target?.attempt.exhausted || state.discovery?.exhausted ? "exhausted"
          : (state.leaseUntil ?? 0) > Date.now() ? "preparing" : "pending",
        preparedVersion: state.active?.version, nextCheck: state.nextCheck || undefined,
        target: state.target, discovery: state.discovery,
      };
    },
    async select(config: EffectiveConfigV2, workspaceId?: string): Promise<RuntimePiPackage[]> {
      if (process.platform !== "linux") return [];
      const selected: RuntimePiPackage[] = [];
      for (const { selection } of scopedPolicies(config, workspaceId)) {
        if (!allowed(selection) || !selection.phases.includes("complex_review")) continue;
        const state = await updater.read(selection);
        const active = state?.active;
        if (!active || active.platform !== preparer.platform || !/^[0-9a-f]{64}$/u.test(active.id) || active.name !== selection.name) continue;
        const artifactRoot = join(root, active.id);
        const [base, physical, receipt] = await Promise.all([
          realpath(root).catch(() => undefined),
          realpath(artifactRoot).catch(() => undefined),
          readFile(join(artifactRoot, "verified.json"), "utf8").then(raw => JSON.parse(raw) as unknown).catch(() => undefined),
        ]);
        if (!base || !physical || !isPlainObject(receipt) || receipt.id !== active.id || receipt.name !== active.name ||
          receipt.version !== active.version || receipt.platform !== active.platform) continue;
        const inside = relative(base, physical);
        if (inside === "" || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) continue;
        selected.push({ ...active, root: physical, resources: selection.resources });
      }
      return selected;
    },
  };
}
