import { once } from "node:events";

import type { PluginHost, PluginInstanceSpec } from "@aicr/plugin-host";
import { createSdkError, digestStructured, ErrorCode, Port, type BindingId, type Call, type ContributionId, type Receipt } from "@aicr/plugin-sdk";
import { deliveryBodyBudget, singleMessageLimits, type Delivery, type Egress, type Intent, type StagePreparation, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";
import type { PluginLockEntry } from "@aicr/plugin-sdk/manifest";

type Installed = PluginInstanceSpec & { readonly installationId: string };
type OutputOperation =
  | { readonly phase: "prepare"; readonly resultRef: string; readonly maxBodyBytes?: number;
      readonly stage: StagePreparation | undefined; prepared?: Intent; used?: boolean }
  | { readonly phase: "send" | "reconcile"; readonly intent: StoredIntent; receipt?: Receipt; used?: boolean };

export function mountHostedOutput(options: {
  readonly host: PluginHost;
  readonly installation: Installed;
  readonly approval: PluginLockEntry;
  readonly channel: string;
  readonly contribution: string;
  readonly destination: BindingId;
  readonly egress: Egress;
  readonly timeoutMs: number;
  readonly now: () => number;
  readonly assertInstalled: (installationId: string, call: Call) => Promise<unknown>;
}) {
  const { host, installation, approval, channel, destination, egress } = options;
  const { workspaceId, instanceId, installationId, manifest } = installation;
  const id = options.contribution as ContributionId;
  const binding = channel as BindingId;
  const revision = digestStructured([installationId, installation.digest, installation.config ?? {}]);
  const denied = () => createSdkError(ErrorCode.Denied, "errors.output_hosted_operation_denied");
  if (!approval.allowedDestinations.includes(channel) ||
      !manifest.requires.some(({ port }) => port === Port.Egress) ||
      !manifest.provides.some(({ port, id: provided }) => port === Port.Output && provided === id)) {
    throw createSdkError(ErrorCode.Denied, "errors.output_hosted_binding_not_approved", { args: { channel, instanceId } });
  }

  // A granted binding can act only for the current callback, report and stored intent.
  const grants = new WeakMap<Call, OutputOperation>();
  function claim(call: Call) {
    const grant = grants.get(call);
    if (!grant || grant.used || call.signal.aborted || !host.isAuthorized(workspaceId, instanceId)) throw denied();
    grant.used = true;
    return grant;
  }
  async function finish(phase: "send" | "reconcile", key: Parameters<Egress["dispatch"]>[0], call: Call) {
    const grant = claim(call);
    if (grant.phase !== phase || grant.intent.id !== key.intentId || grant.intent.digest !== key.digest) throw denied();
    grant.receipt = await (phase === "send" ? egress.dispatch(key, call) : egress.status!(key, call));
    return structuredClone(grant.receipt);
  }
  host.registerHostBinding({ workspaceId, instanceId, port: Port.Egress, binding, version: 1, impl: {
    async prepare(input, call) {
      const grant = claim(call);
      if (grant.phase !== "prepare" || grant.resultRef !== input.resultRef || input.destination !== binding ||
          input.credential !== binding || input.body !== undefined) throw denied();
      // Only the host can supply the narrowed budget or stage writes in the delivery transaction.
      const intent = await egress.prepare({
        resultRef: grant.resultRef, method: input.method, template: input.template, destination, credential: destination,
        ...(grant.maxBodyBytes !== undefined ? { maxBodyBytes: grant.maxBodyBytes } : {}),
      }, call, grant.stage);
      grant.prepared = intent;
      return structuredClone(intent);
    },
    dispatch: (key, call) => finish("send", key, call),
    ...(egress.status ? { status: (key: Parameters<Egress["dispatch"]>[0], call: Call) => finish("reconcile", key, call) } : {}),
  } });

  function resolve() {
    const generation = host.getActiveGeneration();
    if (!generation) return undefined;
    const contribution = host.listContributions(Port.Output, { workspaceId, generation })
      .find((entry) => entry.contributionId === id && entry.instanceId === instanceId && entry.installationRevision === revision);
    if (!contribution) return undefined;
    const impl = contribution.impl;
    async function invoke<T>(call: Call, operation: OutputOperation, run: (scoped: Call) => Promise<T>): Promise<T> {
      if (call.scope.workspaceId !== workspaceId || !host.isAuthorized(workspaceId, instanceId)) throw denied();
      await options.assertInstalled(installationId, call);
      const pin = `output:${call.callId}`;
      const { signal: revocation } = host.acquireRunPin(pin, workspaceId, generation!);
      const scopeEnd = new AbortController();
      const now = options.now();
      const deadlineMs = Math.min(call.deadlineMs, now + options.timeoutMs);
      const signal = AbortSignal.any([call.signal, revocation, scopeEnd.signal, AbortSignal.timeout(Math.max(0, deadlineMs - now))]);
      const scoped = { ...call, signal, deadlineMs, scope: { ...call.scope, instanceId, generation: generation!, signal, deadlineMs } };
      grants.set(scoped, operation);
      try {
        if (signal.aborted || deadlineMs <= now) throw denied();
        const interrupted = once(signal, "abort").then(() => { throw createSdkError(ErrorCode.Cancelled, "errors.cancelled"); });
        return await Promise.race([interrupted, run(scoped)]);
      } finally {
        grants.delete(scoped);
        scopeEnd.abort();
        await host.releaseRunPin(pin);
      }
    }
    async function execute(phase: "send" | "reconcile", intent: StoredIntent, call: Call) {
      const grant: OutputOperation = { phase, intent };
      await invoke(call, grant, (scoped) => phase === "send" ? impl.send(structuredClone(intent), scoped) : impl.reconcile!(structuredClone(intent), scoped));
      if (!grant.receipt) throw denied();
      return grant.receipt;
    }
    const delivery: Delivery = {
      getPresentationLimits: () => singleMessageLimits(),
      async prepare(input, call, stage): Promise<Intent> {
        const grant: OutputOperation = { phase: "prepare", resultRef: input.resultRef, ...deliveryBodyBudget(input.policy), stage };
        const intent = await invoke(call, grant, (scoped) => impl.prepare(structuredClone(input), scoped));
        if (!grant.prepared || digestStructured(grant.prepared) !== digestStructured(intent)) throw denied();
        return grant.prepared;
      },
      send: (intent, call) => execute("send", intent, call),
      ...(egress.status && impl.reconcile ? { reconcile: (intent: StoredIntent, call: Call) => execute("reconcile", intent, call) } : {}),
    };
    return delivery;
  }
  return { resolve, revision };
}

