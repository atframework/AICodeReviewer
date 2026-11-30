# AICodeReviewer Agent Guidelines

## Working rules

- Inspect the current diff, relevant code, config, tests and decisions before
  choosing a solution. Verify changing external requirements against primary
  sources. Before editing, state the scope, assumptions, tradeoffs and checks.
  Ask when an unresolved choice changes the implementation. Preserve unrelated work.
- Trace behavior through configuration, its consumer and observable results.
  When behavior changes, sync the affected docs, both public locales, examples,
  AI guidance and roadmap in the same change. Explain any unaffected surface.
- After the final edit, run every applicable [baseline gate](docs/ai/AGENTS.repository-baseline.md).
  Confirm discovery. Report failed, blocked or unrun checks and claim completion
  only when the required gates pass. Keep the gates intact.
- Put temporary helpers and data in `build/tmp/`, logs in `build/logs/` and
  deployment staging in `build/deploy/`. Create the directory first. Reserve
  `eval/` for permanent fixtures.
- On Windows use PowerShell 7+ (`pwsh.exe -NoLogo -NoProfile`). Prefer installed
  modern CLI tools, including `rg` for text search. Probe host availability with
  `Get-Command` (POSIX `command -v`). The baseline lists native Node entrypoints
  for blocked PowerShell shims.

## Task references

Select skills by description. Use the [skill index](.agents/skills/README.md)
when discovery is unavailable. For implementation or review, consult the
[pitfall map](docs/ai/AGENTS.known-pitfalls.md). For unfamiliar or cross-module
work, locate the relevant code and design in the [documentation map](docs/ai/index.md).
Read the sections that bear on the task.

Keep shared project rules here, reusable workflows in skills and client-specific
differences in thin bridges. For changes to these layers, use the
[AI maintenance skill](.agents/skills/ai-agent-maintenance/SKILL.md).
Keep the roadmap in `docs/ai/index.md` forward-looking, stable decisions in topic
docs and completed history in `docs/ai/milestones/`. Preserve unfinished plans.
Record a recurring failure in the closest skill or pitfall topic with its trigger,
cause, fix and source or regression check.

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` or `npx @colbymchenry/codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->
