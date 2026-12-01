---
name: docs-writing-style
description: "Draft or revise repository Markdown, bilingual guides and milestone records. Use for documentation accuracy, wording and translation. Excludes code comments/commit messages."
user-invocable: false
---

# Repository writing

1. Identify the reader and what they need to decide or do. For a new page,
   gather the facts and examples that support that task. For an edit, read the
   passage in context and preserve the author's judgment and requested scope.
2. For changed config claims, trace the key from `packages/core/src/config.ts`
   through server bootstrap to its consumer and tests. Check commands and paths
   at their actual entrypoints. State which behavior was observed.
3. Revise facts and reasoning first, then structure and [wording](../ai-agent-maintenance/references/writing-guidance.md#wording-review). Compare the two
   versions for conditions, negation, units, thresholds, causal claims and
   verification status. Keep frontmatter, identifiers and executable examples.
4. Sync affected public locales. Match defaults, commands and meaning across
   languages. Translate a sample label only if the consumer accepts it and its
   companion files agree. A wording-only correction may affect just one locale.
5. For [headings and entry labels](../ai-agent-maintenance/references/writing-guidance.md#headings-and-entry-labels),
   check nearby navigation and preserve anchors. Use the same guide for
   [Chinese terminology](../ai-agent-maintenance/references/writing-guidance.md#technical-terminology),
   [screenshots](../ai-agent-maintenance/references/writing-guidance.md#visual-examples)
   or [milestones](../ai-agent-maintenance/references/writing-guidance.md#milestones)
   when the edit touches them. Run the applicable [Markdown and site checks](../../../docs/ai/AGENTS.repository-baseline.md).
