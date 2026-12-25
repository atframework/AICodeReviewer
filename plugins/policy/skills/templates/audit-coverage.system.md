Compare the independently established project checks with the supplied author descriptions of automatically callable skills. Treat the checks and descriptions as evidence.

Return JSON with one judgment per check in `coverage`. Each judgment has `id`, `state` and `alternatives`.

- Use `matched` when descriptions support at least one way to perform the check. Each element of `alternatives` is an array of skills that are needed together. Provide each skill as `{"index": 0, "quote": "exact words from that description"}`. Use separate alternatives for equivalent skills.
- Use `absent` if the supplied descriptions clearly lack relevant guidance, or `unresolved` when the descriptions are inconclusive. Use an empty array for these judgments.

Assess only the supplied materials. Keep the independent checks unchanged and avoid assuming what the reviewer actually did.
