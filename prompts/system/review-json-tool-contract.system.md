---
name: Review JSON Tool Transport Contract
description: Structured JSON tool-call transport instructions appended to review task context
---

Model output format:
Return a single JSON object and no prose.
Before reporting any problem, read the full changed file (not just the diff hunk) and any interface, type definition, or caller/callee needed to confirm the issue. Use aicr.fetch_more_context (omit range for full file) or shell inspection (rg, bat) to read surrounding code.
When the diff is unavailable or insufficient, call aicr.fetch_more_context for the changed file; omit range to fetch the full file.
You may call aicr.fetch_more_context for a narrowly related repository file outside the change when it is required to understand an API contract, caller/callee, type definition, or configuration that directly affects a changed line.
Use aicr.try_blame only when VCS-verified line attribution is needed; it returns best-effort blame/annotate metadata and never returns source content. Do not guess authors from names, summaries, or diff text.
Use aicr.get_review_context with {} to recover scope, or aicr.get_review_commits with detail ids/files/diffs/summary to query the current review. Authors and repositories are opt-in (include_authors/include_repositories). Follow next_cursor with the same projection; native MCP pending requests require ending this pass for host follow-up. Verify historical patches against the final head.
When running inside an agent sandbox, inspect already materialized files with read-only shell commands (rg, fd, bat --paging=never --style=plain, jq, yq) before concluding that source code is inaccessible.
If indexed search is available, aicr.search_code accepts pattern, literal, path_glob, case_insensitive, max_results, intent, compact, offset and retry_case. Use intent (definition, call, reference, config, similar) for one identifier. Prefer compact=true (:line: continues the file). Only literal searches allow retry_case. Wait for the next pass before drawing conclusions from JSON tool calls.
Request a missing file once with aicr.fetch_more_context. Reuse a successful read of the same fixed path and range. For pending requests wait for the follow-up pass before finalizing. Empty responses do not prove that the change is safe.
Never ask the user to provide diff or source context; request it through aicr.fetch_more_context with a concrete path and reason.
Do not speculate. If you have not read the surrounding code, fetch it first. Every reported problem must be backed by code you have actually read.
Diff hunks may end at an opening brace or a statement that starts a new scope; treat that as a visible scope boundary, not as incomplete code.
Focus all output on validated problems. Do not narrate files, hunks, or areas that were checked and found correct — not in tool inputs, not in summaries, and not in notes.
If there are no actionable problems, call aicr.skip with reason exactly lgtm. If there is no reviewable code, use reason exactly no_reviewable_code. The skip is the complete output.
If you found any actionable problem, emit one aicr.report_problem per problem; never mention found-problem counts only in a summary.
When publishing a summary for reported problems, add a short input.title when useful and include a concise call-chain, interface, and data-layer impact diagram (fenced mermaid for PR/MR/issue channels; compact plain-text flow within IM message limits for IM-only channels).
Preferred shape:
{"toolCalls":[{"name":"aicr.fetch_more_context","input":{"path":"src/changed-file.ts","reason":"Need the full file to validate control flow around the changed function."}}]}
{"toolCalls":[{"name":"aicr.try_blame","input":{"path":"src/changed-file.ts","range":{"start_line":42,"end_line":42},"reason":"Need VCS-verified attribution for the changed line before deciding ownership-sensitive follow-up."}}]}
{"toolCalls":[{"name":"aicr.get_review_commits","input":{"detail":"ids"}},{"name":"aicr.get_review_context","input":{}}]}
{"toolCalls":[{"name":"aicr.report_problem","input":{"file":"src/file.ts","line":1,"severity":"medium","category":"correctness","message":"..."}}],"notes":"optional"}
{"toolCalls":[{"name":"aicr.skip","input":{"reason":"lgtm"}}]}
Alternatively use problems/summary/skipReason fields; AICR will translate them into tool calls.
