---
name: compare-performance
description: "Compare latency, throughput or resource use between versions or configurations and verify a suspected performance regression. For a single slow request, trace that request first."
---

# Comparable performance measurements

Specify the claim, timing boundary, unit, completion signal and versions. Trace
the measured path through consumption. Await asynchronous completion, exhaust
lazy output and validate success/error counts and the resulting artifact.

1. Fix the input, build mode, concurrency, resource cap and cache state. Record
   differing defaults when those defaults are the subject of the comparison.
   For search, run the same queries over the same snapshot, verify matching
   paths/counts, and measure index construction separately from warm queries.
2. Interleave baseline and candidate runs. Restore the prescribed cold state
   before each cold sample. Keep per-run samples, error counts and units,
   including whether percentiles describe requests or whole batches.
3. Check for skipped work, an overloaded driver or unequal cache hits. Investigate
   with a separate diagnostic run. An incomplete result invalidates that sample.
   When the difference falls within run-to-run variation, report the uncertainty.

Deliver the workload, environment, results, sample counts, variation, and rerun
command. Label a single observation accordingly. For a component measurement,
state which portion of the user-visible path it covers.
