---
name: implement-verified-slice
description: "Implement an agreed behavior across interfaces and verify the result at a real caller. Use when a feature crosses layers or produces an artifact another system consumes."
---

# Implementation through a caller

Choose one acceptance case. Name its entrypoint, input and observable result.
Trace the path from configuration or request through the consumer. Identify the
interfaces and compatibility cases that must survive the change.

1. Derive the expected result from the contract, a worked example or a separate
   reader. Run the original input before editing. For a defect, capture the
   earliest observable failure. For existing behavior, save a baseline.
2. Implement the smallest complete case. For an AICR report export, invoke the
   exporter, open its output with the consuming reader and check the record
   count, identifiers and an empty field. A successful exit can hide truncation.
3. Add the next boundary separately, such as a record containing a delimiter.
   Check the delivered result after each change. If it differs, return to the
   last passing input and find the first interface that changes its meaning.
   Assert private call order only when the public contract requires that order.

Deliver the entrypoint, inputs, expected and observed results, and a command
that reproduces them. When an external consumer is unavailable, identify where
the local check ends and which acceptance case remains open.
