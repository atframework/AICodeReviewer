import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import { computeDeterministicSlot, isSlotInPercentage } from "@aicr/plugin-sdk/skills";

const OPTIMIZE_PERCENT = 60;
const OPTIMIZE_AND_VALIDATE_PERCENT = 80;
const FAMILY_SPLIT_SEED = "strategy-validation-v1";

export function evaluationFamilyGroup(familyId: string, seed = FAMILY_SPLIT_SEED): "optimize" | "validate" | "holdout" {
  // Adding or removing another family cannot move this case across the holdout boundary.
  const slot = computeDeterministicSlot(JSON.stringify([seed, familyId]));
  if (isSlotInPercentage(slot, OPTIMIZE_PERCENT)) return "optimize";
  return isSlotInPercentage(slot, OPTIMIZE_AND_VALIDATE_PERCENT) ? "validate" : "holdout";
}

export interface FamilySample {
  readonly sampleId: string;
  readonly familyId: string;
  readonly isPositive: boolean;
}

export function splitSamplesByFamily(samples: readonly FamilySample[], seed = FAMILY_SPLIT_SEED): {
  readonly optimize: readonly FamilySample[];
  readonly validate: readonly FamilySample[];
  readonly holdout: readonly FamilySample[];
} {
  const optimize: FamilySample[] = [];
  const validate: FamilySample[] = [];
  const holdout: FamilySample[] = [];
  const buckets = { optimize, validate, holdout };
  const seen = new Map<string, FamilySample>();
  for (const sample of samples) {
    const prior = seen.get(sample.sampleId);
    if (prior) {
      if (prior.familyId !== sample.familyId || prior.isPositive !== sample.isPositive) {
        throw createSdkError(ErrorCode.Conflict, "errors.evaluation_sample_identity_changed");
      }
      continue;
    }
    seen.set(sample.sampleId, sample);
    buckets[evaluationFamilyGroup(sample.familyId, seed)].push(sample);
  }
  return { optimize, validate, holdout };
}
