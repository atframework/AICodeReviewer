import type { PluginHost } from "@aicr/plugin-host";
import { createSdkError, ErrorCode, SdkError, type GenerationId, type PermissionHandle, type WorkspaceId } from "@aicr/plugin-sdk";
import { ToolHookOperation, type ToolHookInput, type ToolHookRunner } from "@aicr/plugin-sdk/contracts/tool";

const OPERATIONS = Object.values(ToolHookOperation);
const LIMIT_FIELDS = new Set(["maxHits", "maxVisibleBytes"]);

function validatePatch(previous: ToolHookInput, effective: ToolHookInput) {
  for (const key of ["maxHits", "maxVisibleBytes"] as const) {
    const before = previous[key];
    const after = effective[key];
    if (before === after) continue;
    if (after === undefined || before === undefined || !Number.isSafeInteger(after) || after < 1 || after > before) {
      throw createSdkError(ErrorCode.HookInvalidPatch, "errors.tool_hook_limit_outside_scope", { args: { field: key } });
    }
  }
}

export function configureReviewToolHooks(host: PluginHost) {
  return {
    pin(workspace: WorkspaceId, generation?: GenerationId) {
      return host.getHookGeneration(workspace, OPERATIONS, generation);
    },
    open(runId: string, workspace: WorkspaceId, generation: GenerationId, fence: number) {
      const pinId = `${runId}/tool-hooks/f${fence}`;
      const pin = host.acquireRunPin(pinId, workspace, generation);
      const run: ToolHookRunner = async (operation, input, call, execute) => {
        const signal = AbortSignal.any([call.signal, pin.signal]);
        const scoped = { ...call, operationId: `${call.callId}/${operation}`, signal,
          scope: { ...call.scope, signal, generation: pin.generation, revocationSeq: pin.revocationSeq } };
        const { queueLease: _lease, ...hookCall } = scoped;
        signal.throwIfAborted();
        let value: Awaited<ReturnType<typeof execute>> | undefined;
        const outcome = await host.runPairedOperation(operation, input, { ...hookCall, scope: { ...scoped.scope },
          permissionHandle: "perm-review-tool-hook" as PermissionHandle }, async (effective) => {
          signal.throwIfAborted();
          value = await execute(effective, scoped);
          // Observer plugins receive completion metadata, never the raw tool body.
          return { toolId: input.toolId, toolCallId: input.toolCallId };
        }, { allowedPatchFields: LIMIT_FIELDS, validatePatch });
        signal.throwIfAborted();
        if (outcome.error) throw new SdkError(outcome.error);
        if (outcome.state !== "ok") throw createSdkError(ErrorCode.InternalError, "errors.tool_hook_outcome_missing");
        return value!;
      };
      return { run, signal: pin.signal, close: () => host.releaseRunPin(pinId) };
    },
  };
}
