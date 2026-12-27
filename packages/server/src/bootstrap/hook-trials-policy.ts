import { HookRunner, type HookStep } from "@aicr/plugin-host";
import { Decision, digestStructured, type BeforeHandler, type Call, type Outcome } from "@aicr/plugin-sdk";
import type { HookTrialConfig, HookTrialDetail, HookTrialGap, HookTrialRule } from "@aicr/plugin-sdk/browser";
import type { PresentationLimits } from "@aicr/plugin-sdk/contracts/output";
import type { ReviewHookInput, ReviewHookResult, ReviewOperation } from "@aicr/review";
import { validatePresentationPatch } from "./result-delivery-hooks.js";

const fields = new Set(["maxMessages", "maxBodyBytes", "maxImageBytes", "formats"]);
type Limits = Partial<PresentationLimits>;

export interface HookTrialObservation {
  readonly operation: ReviewOperation;
  readonly input: ReviewHookInput;
  readonly outcome: Outcome<ReviewHookResult>;
  readonly executed: boolean;
  readonly steps?: readonly HookStep[];
  readonly operationId?: string;
  readonly parentId?: string;
  readonly attemptId?: string;
  readonly startedAt?: number;
}

function limits(input: Readonly<Record<string, unknown>>): Limits {
  const { maxMessages, maxBodyBytes, maxImageBytes, formats } = input;
  return {
    ...(typeof maxMessages === "number" && { maxMessages }),
    ...(typeof maxBodyBytes === "number" && { maxBodyBytes }),
    ...(typeof maxImageBytes === "number" && { maxImageBytes }),
    ...(Array.isArray(formats) && { formats: formats.filter((item) => ["png", "ascii", "mermaid"].includes(item)) }),
  };
}

function signature(step: HookStep) {
  return { instanceId: step.instanceId, digest: digestStructured([step.decision, limits(step.changes ?? {})]) };
}

/** Drop payloads, references and free-form errors before the comparison enters the queue. */
export function capture({ operation, input, outcome, executed, steps, operationId, parentId, attemptId, startedAt }: HookTrialObservation) {
  const { runId, channel, destination, findingCount, coverageGapCount, targetCount } = input;
  const part = "part" in input && (input.part === "upload" || input.part === "image") ? input.part : undefined;
  const before = steps?.filter((s) => s.phase === "before" && s.decision !== "skipped") ?? [];
  const formal = outcome.state === "denied" ? "deny" as const : executed ? "allow" as const : null;
  const receipt = outcome.state === "ok" ? outcome.value.receiptState : undefined;
  const initial = limits(input);
  const formalLimits = before.reduce((prev, step) => step.decision === "patch"
    ? { ...prev, ...limits(step.changes ?? {}) } : prev, initial);
  return {
    runId, operation, formal, formalLimits, original: { findingCount, coverageGapCount, ...initial },
    chain: before.filter((s) => s.decision !== "pass").map(signature),
    channel: channel ?? null, target: digestStructured(destination ?? null),
    targetCount, part, pendingImage: outcome.state === "ok" && outcome.value.pendingImage === true,
    ok: outcome.state === "ok", uncertain: outcome.state === "unknown" || receipt === "unknown",
    operationId: operationId ?? digestStructured([runId, operation, destination ?? null, part ?? "body"]),
    ...(attemptId && { attemptId }), ...(parentId && { parentId }), ...(startedAt !== undefined && { startedAt }),
  };
}

export type Capture = ReturnType<typeof capture>;

// The only executable code is this host-owned interpreter. A candidate cannot
// load a module, use a port, obtain a credential, or invoke an output callback.
function interpret(rule: HookTrialRule): BeforeHandler {
  return async (input) => {
    if (Number(input.findingCount) < (rule.minFindings ?? 0) || Number(input.coverageGapCount) < (rule.minCoverageGaps ?? 0)) {
      return { action: Decision.Pass };
    }
    if (rule.action === "deny") return { action: Decision.Deny, reasonCode: "trial_denied" };
    if (!rule.limits) return { action: Decision.Pass };
    const changes: Record<string, unknown> = {};
    for (const field of ["maxMessages", "maxBodyBytes", "maxImageBytes"] as const) {
      const bound = rule.limits[field];
      if (bound !== undefined && (typeof input[field] !== "number" || bound < input[field])) changes[field] = bound;
    }
    if (rule.limits.formats) {
      const allow = rule.limits.formats;
      const formats = Array.isArray(input.formats) ? input.formats.filter((item) => allow.includes(item)) : [];
      if (!Array.isArray(input.formats) || formats.length !== input.formats.length) changes.formats = formats;
    }
    return Object.keys(changes).length
      ? { action: Decision.Patch, expectedDigest: input.digest, changes } : { action: Decision.Pass };
  };
}

export function candidateRunner(config: HookTrialConfig, workspaceUid: string) {
  const runner = new HookRunner();
  for (const rule of config.rules) {
    runner.register({
      id: rule.operation + ":" + rule.instanceId, instanceId: rule.instanceId, workspaceId: workspaceUid,
      version: config.candidateVersion, hook: `${rule.operation}.before`, order: rule.order ?? 0,
      before: rule.before ?? [], after: rule.after ?? [], timeoutMs: rule.timeoutMs ?? 50,
      required: rule.required ?? true, composable: rule.composable ?? false, handler: interpret(rule),
    });
  }
  return runner;
}

export function gapDetail(item: Capture, gap: HookTrialGap): HookTrialDetail {
  return {
    runId: item.runId, operationId: item.operationId, ...(item.attemptId && { attemptId: item.attemptId }),
    operation: item.operation, channel: item.channel, formal: item.formal, candidate: null, decision: "incomparable", gap,
    ...(item.part && { part: item.part }),
  };
}

export async function compareCandidate(item: Capture, config: HookTrialConfig, workspaceUid: string): Promise<HookTrialDetail> {
  if (!item.formal) return gapDetail(item, "failed");
  if (config.rules.some((rule) => rule.operation === item.operation && rule.limits &&
      Object.keys(rule.limits).some((key) => !Object.hasOwn(item.original, key)))) return gapDetail(item, "unsupported");
  const runner = candidateRunner(config, workspaceUid);
  const signal = AbortSignal.timeout(100);
  const deadlineMs = Date.now() + 100;
  const call: Call = {
    operationId: item.operationId, attemptId: "trial", callId: "trial", logicalCallId: "trial",
    signal, deadlineMs, permissionHandle: "none", fence: 0,
    scope: { workspaceId: workspaceUid, instanceId: "trial", generation: "trial", signal, deadlineMs },
  };
  const steps: HookStep[] = [];
  const result = await runner.runPaired(item.operation, item.original, call, async () => undefined, {
    allowedPatchFields: item.operation === "delivery.prepare" ? fields : new Set(),
    validatePatch: (previous, next) => validatePresentationPatch(
      { ...previous, runId: "", reportId: "", resultVersion: "" },
      { ...next, runId: "", reportId: "", resultVersion: "" },
    ),
    onStep: (step) => steps.push(step),
  });
  if (result.state === "timed_out" || signal.aborted) return gapDetail(item, "timeout");
  if (result.state !== "ok" && result.state !== "denied") return gapDetail(item, "failed");
  const candidate = result.state === "denied" ? "deny" : "allow";
  const candidateLimits = limits(result.effectiveInput);
  const changed = item.formal === "allow" && candidate === "allow" &&
    digestStructured(candidateLimits) !== digestStructured(item.formalLimits);
  const decision = changed ? "limits_changed" : item.formal === candidate ? "same" :
    candidate === "deny" ? "added_denial" : "lifted_denial";
  const chain = steps.filter((step) => step.decision !== "skipped" && step.decision !== "pass").map(signature);
  const index = Math.max(chain.length, item.chain.length);
  let firstDifference: string | undefined;
  for (let i = 0; decision !== "same" && i < index; i++) {
    if (chain[i]?.instanceId !== item.chain[i]?.instanceId || chain[i]?.digest !== item.chain[i]?.digest) {
      firstDifference = chain[i]?.instanceId ?? item.chain[i]?.instanceId;
      break;
    }
  }
  return {
    runId: item.runId, operationId: item.operationId, ...(item.attemptId && { attemptId: item.attemptId }),
    operation: item.operation, channel: item.channel, formal: item.formal, candidate, decision,
    ...(item.part && { part: item.part }),
    ...(firstDifference && { firstDifference }), ...(changed && { formalLimits: item.formalLimits, candidateLimits }),
  };
}
