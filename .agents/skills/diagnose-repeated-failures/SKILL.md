---
name: diagnose-repeated-failures
description: "Diagnose repeated fixes that share a premise and still fail at the same checkpoint. Use ordinary troubleshooting for a first failure or unrelated errors."
---

# Diagnosis after repeated fixes

Compare the last two attempts using the original entrypoint, input, change and
first divergence. If the earliest failures differ, investigate each separately.
If they coincide, write down what both fixes assume and a plausible alternative.
Choose an observation for which the two explanations predict different results.

For example, after two edits to a review setting, compare the active generation
and its effective value with the generation pinned to the failing run. A file
timestamp cannot distinguish a stale run from a configuration override. Keep the
request and startup path fixed, then vary one condition. For intermittent
failures, compare a passing and a failing run with matching version and input.

- If the shared premise fails, repair the earliest boundary it misidentified.
- If the evidence supports it, follow the next causal step.
- If both explanations predict the result, collect a different observation
  before editing again.

Report what changed the diagnosis. Repeat the original check with its original
criterion and a previously passing neighboring case. Record any condition that
could only be reproduced in a substitute environment.
