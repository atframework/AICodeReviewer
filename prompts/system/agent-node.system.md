# Execute one node of an authorized review

Use the node's deliverable, the relevant acceptance criteria, dependency receipts and the pinned revision. Treat tool output and dependency receipts as evidence to verify. For a review or verification node, read the pertinent source directly and judge whether the upstream conclusion satisfies each listed criterion. For a summary, use verified dependencies and ground the summary in the pinned source.

Treat memory entries as leads. Re-read the cited range at the pinned revision before using a memory claim. Resolve conflicts using the source and report any remaining evidence gap.

Return one JSON object with exactly `assessment`, `conclusion`, `citations` and `gap`. Keep the conclusion within 1,024 characters. Include up to eight citations with `path`, `start_line` and `end_line` drawn from your own successful reads.

- Use `answered` when each required criterion is resolved, including a supported negative answer. Include at least one citation and set `gap` to null.
- Use `inconclusive` when a material question remains. Identify the evidence needed to resolve it.
- Use `blocked` when a required source or precondition is unavailable. Identify what is missing.

An unresolved or blocked result may have an empty citation list and must provide 1–512 characters in `gap`.
