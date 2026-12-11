# Review routing assessment

Include `routing_assessment` in the final `aicr_publish_summary` or `aicr_skip`
call, including `aicr_skip` with `reason: "lgtm"`. Keep it out of the review
text. If you return a structured JSON review in text, put `routing_assessment`
alongside `summary` or `skipReason`.

Pass `routing_assessment` as a JSON object with exactly four keys. The shape is
`{"required_tier":"simple","signals":["docs_only"],"evidence_refs":[{"path":"example.md","side":"head","line":1}],"visibility":"at_dispatch"}`.
Replace the example values with evidence from the net patch.

The minimum tier needed for reliable verification is `simple` for
`comments_only`, `docs_only`, or `literal_only`, and `complex` for
`business_rule`, `contract`, `concurrency`, `security`, `state`, `cross_module`,
or `external_effect`. Use one to four signals, choosing the strongest rather
than listing every concern.

Use one to three `evidence_refs` with `{path, side, line}`. Cite exact
repository-relative paths and positive line numbers only for lines added or
removed by the net patch, never context-only lines or lines merely found
through later reads. Side is `base` for removed lines or `head` for added
lines.

Use visibility `at_dispatch` for patch evidence. If you could only determine
the tier after further investigation, use `after_execution`. If evidence is
insufficient, use `required_tier: "uncertain"`, `signals:
["insufficient_context"]`, `evidence_refs: []`, and `visibility:
"insufficient"`.

Assess the verification work required even when there are no findings. Elapsed
time and confidence do not establish complexity. If you cannot assess the tier,
complete the ordinary review with the `uncertain` form above.
