export interface RoutingStratumCounts {
  readonly assigned: "simple" | "complex";
  readonly eligible: number;
  readonly selected: number;
  readonly referenceSimple: number;
  readonly referenceComplex: number;
}

const confidence = 0.95;

/** Sum masses relative to the mode so the CDF avoids underflow for large populations. */
function tailProbability(population: number, sample: number, positives: number, threshold: number, upper: boolean) {
  const negatives = population - positives;
  const low = Math.max(0, sample - negatives);
  const high = Math.min(sample, positives);
  const mode = Math.max(low, Math.min(high, Math.floor((sample + 1) * ((positives + 1) / (population + 2)))));
  const includes = (count: number) => upper ? count <= threshold : count >= threshold;
  let mass = 1;
  let tail = Number(includes(mode));

  let scaled = 1;
  for (let x = mode; x > low; x--) {
    scaled *= (x / (positives - x + 1)) * ((negatives - sample + x) / (sample - x + 1));
    if (!scaled) break;
    mass += scaled;
    if (includes(x - 1)) tail += scaled;
  }
  scaled = 1;
  for (let x = mode; x < high; x++) {
    scaled *= ((positives - x) / (x + 1)) * ((sample - x) / (negatives - sample + x + 1));
    if (!scaled) break;
    mass += scaled;
    if (includes(x + 1)) tail += scaled;
  }
  return tail / mass;
}

/** Invert the two-sided hypergeometric test over feasible population counts. */
function populationBound(n: number, sample: number, observed: number, upper: boolean, sideRisk: number) {
  let low = observed;
  let high = n - sample + observed;
  // A tiny inward rounding of the rejection threshold retains borderline counts.
  const reject = Math.max(0, sideRisk - 1e-12);
  while (low < high) {
    const estimate = low + Math.floor((high - low + Number(upper)) / 2);
    const plausible = tailProbability(n, sample, estimate, observed, upper) >= reject;
    if (upper) {
      if (plausible) low = estimate;
      else high = estimate - 1;
    } else {
      if (plausible) high = estimate;
      else low = estimate + 1;
    }
  }
  return low;
}

export interface ConfusionCounts { tn: number; fn: number; fp: number; tp: number }

export function summarizeRoutingEvaluation(strata: readonly RoutingStratumCounts[], minEffectivePerTier: number) {
  const adjustedTail = (1 - confidence) / (2 * Math.max(1, strata.filter(({ selected, eligible }) => 0 < selected && selected < eligible).length));
  const raw: ConfusionCounts = { tn: 0, fn: 0, fp: 0, tp: 0 };
  const weighted: ConfusionCounts = { ...raw };
  const perTier = {
    simple: { population: 0, selected: 0, unknown: 0, weight: 0, weightSquared: 0 },
    complex: { population: 0, selected: 0, unknown: 0, weight: 0, weightSquared: 0 },
  };
  let lower = 0;
  let upper = 0;
  let allSampled = true;
  for (const { assigned, eligible, selected, referenceSimple, referenceComplex } of strata) {
    const decisive = referenceSimple + referenceComplex;
    if (![eligible, selected, referenceSimple, referenceComplex].every(x => Number.isSafeInteger(x) && x >= 0) || decisive > selected || selected > eligible) {
      throw new RangeError("Invalid routing evaluation counts.");
    }
    if (!eligible) continue;
    const unknown = selected - decisive;
    const scope = perTier[assigned];
    scope.population += eligible;
    scope.selected += selected;
    scope.unknown += unknown;
    const simpleCell = assigned === "simple" ? "tn" : "fp";
    const complexCell = assigned === "simple" ? "fn" : "tp";
    raw[simpleCell] += referenceSimple;
    raw[complexCell] += referenceComplex;
    if (!selected) {
      allSampled = false;
      upper += eligible;
      continue;
    }
    const weight = eligible / selected;
    scope.weight += weight * decisive;
    scope.weightSquared += weight * weight * decisive;
    if (!unknown) {
      weighted[simpleCell] += referenceSimple * weight;
      weighted[complexCell] += referenceComplex * weight;
    }
    const wrong = assigned === "simple" ? referenceComplex : referenceSimple;
    lower += populationBound(eligible, selected, wrong, false, adjustedTail);
    upper += populationBound(eligible, selected, wrong + unknown, true, adjustedTail);
  }
  const forTier = (tier: keyof typeof perTier) => {
    const { population, selected, unknown, weight, weightSquared } = perTier[tier];
    return { eligible: population, selected, unknown, decisive: selected - unknown,
      effectiveSampleSize: weightSquared ? weight * weight / weightSquared : 0 };
  };
  const simple = forTier("simple");
  const complex = forTier("complex");
  const eligible = simple.eligible + complex.eligible;
  const canEstimate = eligible > 0 && allSampled && [simple, complex].every(tier =>
    tier.eligible === 0 || (tier.unknown === 0 && tier.effectiveSampleSize + 1e-9 >= minEffectivePerTier));
  const ratio = (numerator: number, denominator: number) => denominator > 0 ? numerator / denominator : null;
  return { eligible, selected: simple.selected + complex.selected, decisive: simple.decisive + complex.decisive,
    unknown: simple.unknown + complex.unknown, simple, complex, rawCounts: raw, estimatedCounts: canEstimate ? weighted : null,
    misrouteRate: canEstimate ? ratio(weighted.fn + weighted.fp, eligible) : null,
    simpleSampleMissRate: ratio(raw.fn, simple.decisive), complexSampleOveruseRate: ratio(raw.fp, complex.decisive),
    referenceComplexMissRate: canEstimate ? ratio(weighted.fn, weighted.fn + weighted.tp) : null,
    misrouteInterval: eligible ? { confidence, lower: lower / eligible, upper: upper / eligible } : null };
}
