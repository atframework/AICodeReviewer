import { once } from "node:events";

import { runExternalScorerPlugin } from "@aicr/knowledge";
import type { PluginHost, PluginInstanceSpec } from "@aicr/plugin-host";
import { createSdkError, ErrorCode, Port, SdkError, type Call } from "@aicr/plugin-sdk";
import type { Metrics, Scorer } from "@aicr/plugin-sdk/contracts/evaluation";

type Installation = PluginInstanceSpec & { readonly installationId: string };
const SCORING_DEADLINE_MS = 30_000;

export async function scoreWithHostedPlugins(input: {
  readonly host: PluginHost;
  readonly installations: readonly Installation[];
  readonly bindings: readonly { readonly instance_id: string; readonly contribution_id: string }[];
  readonly evidence: Parameters<Scorer["score"]>[0];
  readonly assertInstalled: (installationId: string, call: Call) => Promise<unknown>;
  readonly now: () => number;
}, call: Call): Promise<readonly { readonly pluginId: string; readonly pluginVersion: string; readonly metrics: Metrics }[]> {
  const { host, installations, bindings, evidence, assertInstalled, now } = input;
  const { workspaceId } = call.scope;
  const generation = host.getActiveGeneration();
  if (!bindings.length || !generation) return [];
  const contributions = host.listContributions(Port.Scorer, { workspaceId, generation });
  const results: { pluginId: string; pluginVersion: string; metrics: Metrics }[] = [];
  for (const binding of bindings) {
    call.signal.throwIfAborted();
    const spec = installations.find(({ workspaceId: ws, instanceId }) => ws === workspaceId && instanceId === binding.instance_id);
    const scorer = spec?.manifest.evaluation?.find(({ contribution }) => contribution === binding.contribution_id);
    const entry = spec && contributions.find(({ contributionId, instanceId }) =>
      contributionId === binding.contribution_id && instanceId === spec.instanceId);
    if (!spec || !entry || !scorer || !host.isAuthorized(workspaceId, spec.instanceId)) continue;
    const pinId = "knowledge-score:" + call.callId + ":" + evidence.trial.trialId + ":" + entry.contributionId;
    const stop = new AbortController();
    let pinned = false;
    try {
      await assertInstalled(spec.installationId, call);
      const lease = host.acquireRunPin(pinId, workspaceId, generation);
      pinned = true;
      const startedAt = now();
      const deadlineMs = Math.min(call.deadlineMs, startedAt + SCORING_DEADLINE_MS);
      const signal = AbortSignal.any([call.signal, lease.signal, stop.signal, AbortSignal.timeout(Math.max(0, deadlineMs - startedAt))]);
      signal.throwIfAborted();
      const scoped = { ...call, signal, deadlineMs, scope: { ...call.scope, instanceId: spec.instanceId, generation, signal, deadlineMs } };
      const interrupted = once(signal, "abort").then(() => { throw createSdkError(ErrorCode.Cancelled, "errors.cancelled"); });
      const outcome = await Promise.race([interrupted, host.runPairedOperation("evaluation.run", { ...evidence }, scoped,
        () => runExternalScorerPlugin(entry.impl, structuredClone(evidence), {
          scorerId: scorer.contribution, metricVersion: scorer.metricVersion, points: scorer.points,
        }, scoped), { allowedPatchFields: new Set() })]);
      if (!host.isAuthorized(workspaceId, spec.instanceId)) continue;
      await assertInstalled(spec.installationId, call);
      signal.throwIfAborted();
      const reported = outcome.value;
      const points = scorer.points.map((declaration) => reported?.points.find(({ key }) => key === declaration.key) ??
        { ...declaration, numerator: 0, denominator: 0, value: null, unknownCount: 1 });
      results.push({ pluginId: spec.manifest.id, pluginVersion: spec.manifest.version, metrics: {
        trialId: evidence.trial.trialId, scorerId: scorer.contribution, metricVersion: scorer.metricVersion,
        comparable: reported?.comparable === true, points,
      } });
    } catch (error) {
      call.signal.throwIfAborted();
      if (error instanceof SdkError && error.code === ErrorCode.LostLease) throw error;
      // A scoring failure must leave the built-in audit's observations intact.
    } finally {
      stop.abort();
      if (pinned) await host.releaseRunPin(pinId);
    }
  }
  return results;
}
