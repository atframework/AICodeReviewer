import {
  compileWeeklySchedule,
  type CompiledWeeklySchedule,
  type ScheduleRuleGroupInput,
} from "./weekly-schedule.js";

export interface PullRequestScheduleConfig {
  readonly timezone?: string | undefined;
  readonly rules?: readonly ScheduleRuleGroupInput[] | undefined;
}

export interface PullRequestPolicyConfig {
  readonly schedule?: PullRequestScheduleConfig | undefined;
  readonly include_target_branches?: readonly string[] | undefined;
}

const scheduleCache = new Map<string, CompiledWeeklySchedule>();
const SCHEDULE_COMPILE_CACHE_LIMIT = 256;

export function resolvePullRequestSchedule(
  globalPullRequest: PullRequestPolicyConfig | undefined,
  defaultsPullRequest: PullRequestPolicyConfig | undefined,
  instancePullRequest: PullRequestPolicyConfig | undefined,
): CompiledWeeklySchedule | undefined {
  const scheduleConfig =
    instancePullRequest?.schedule ?? defaultsPullRequest?.schedule ?? globalPullRequest?.schedule;
  if (!scheduleConfig) return undefined;

  const cacheKey = `${scheduleConfig.timezone ?? "UTC"}|${JSON.stringify(scheduleConfig.rules ?? [])}`;
  const hit = scheduleCache.get(cacheKey);
  if (hit !== undefined) return hit;

  const compiled = compileWeeklySchedule({
    timezone: scheduleConfig.timezone ?? "UTC",
    rules: scheduleConfig.rules ?? [],
  });
  if (scheduleCache.size >= SCHEDULE_COMPILE_CACHE_LIMIT) scheduleCache.clear();
  scheduleCache.set(cacheKey, compiled);
  return compiled;
}

export function resolvePullRequestTargetBranches(
  globalPullRequest: PullRequestPolicyConfig | undefined,
  defaultsPullRequest: PullRequestPolicyConfig | undefined,
  instancePullRequest: PullRequestPolicyConfig | undefined,
): readonly string[] | undefined {
  const branches =
    instancePullRequest?.include_target_branches ??
    defaultsPullRequest?.include_target_branches ??
    globalPullRequest?.include_target_branches;
  if (!branches || branches.length === 0) return undefined;
  return Object.freeze([...branches]);
}
