import { compileExecutionGraph, ConfigError, resolveAnalysisSelection, type AppConfig, type EffectiveConfigV2 } from "@aicr/core";

export function assertV2RuntimePolicy(config: AppConfig) {
  const effective = config as EffectiveConfigV2;
  function validate(selection: ReturnType<typeof resolveAnalysisSelection>, path: string[]) {
    const profile = selection.reviewRouting.orchestration;
    if (profile?.enabled !== true || profile.mode !== "execute") {
      throw new ConfigError("routing_invalid", "V2-only operation requires an enabled v2 execution profile.", { path });
    }
  }

  validate(resolveAnalysisSelection(config, ""), ["review", "routing"]);
  for (const [id, workspace] of Object.entries(config.workspaces.instances)) {
    if (workspace.enabled !== false) validate(resolveAnalysisSelection(config, id), ["workspaces", "instances", id]);
  }
  for (const route of compileExecutionGraph(effective).rules) {
    validate(resolveAnalysisSelection(config, route.workspace, route), ["routing", "rules", route.id]);
  }
}
