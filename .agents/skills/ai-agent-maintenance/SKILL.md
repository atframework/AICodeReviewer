---
name: ai-agent-maintenance
description: "Maintain repository agent instructions, skills and client bridges. Use for rule ownership, missing guidance or skill selection. For bundle generation use agent-runtime-integration."
user-invocable: false
---

# AI agent maintenance

## Instruction ownership

1. Trace an affected task from discovery to the instructions it actually reads.
   Inspect the existing entrypoint, relevant skills, references and callers.
   For a client or format claim, check the matching [source record](../../../docs/ai/source-index.md)
   against the upstream specification and the version in use. Keep the current contract, version conditions and primary source. Replace
   superseded conclusions in place. Distinguish documented support from observed loading.
2. Keep one owner for each rule. Put shared invariants in `AGENTS.md`, procedures
   in the matching skill and conditional details in a directly linked reference.
   Use functional `AGENTS.*.md` names for AI topic guides linked from the root.
   Merge overlapping rules at their owner. Keep the conditions, exceptions and
   regression checks that affect a decision.
3. Match the skill directory and frontmatter `name`. Describe the user's task
   and its nearest ambiguous case. Preserve invocation settings. A common task
   should be possible from the body alone. When a reference is needed, name the
   condition and check the path from the consuming client. Before adopting an
   external skill, inspect the pinned bundle's scripts, hooks, dependencies and
   outbound access against the task's permissions.
4. For initialization or a full audit, use the [coverage and acceptance procedure](references/initialization.md).
   For a focused edit, verify its affected requirements at their existing owners.

## Skill routing

Start with the result of a real request and a similar request that expects a
different result. When the existing skill delivers the same artifact, extend
its steps and preserve callers. When requests reach the wrong owner, change
the description and test both intents. If the client never lists the skill,
check discovery, shadowing and the resolved path first. Create a separate
skill only for a distinct workflow and exit condition. Update the fallback
index and verify old links when moving an entry. Use the project's own inputs,
failure cases and acceptance examples when adopting an external workflow.

## Verification

- Check frontmatter, relative links, anchors, bridge targets and Markdown
  discovery. Trace an ordinary task and a close non-match through the edited
  routes. Compare required reads and bytes when reducing context.
- For a changed trigger, test realistic requests in the target client and inspect
  actual skill calls. To evaluate the result, compare artifacts on identical
  inputs with the old skill or without it. Include a fresh case. Report static
  checks, observed calls and output comparisons separately.
- For runtime prompt edits, follow [runtime integration](../agent-runtime-integration/SKILL.md).
  Preserve placeholders, tool interfaces and independent triage, repair and
  resolution contracts. Keep required output and security rules in the delivered
  prompt. The review bundle copies skill bodies only.
- For editorial changes to prompts or bridges, use the relevant section of the
  [writing guide](references/writing-guidance.md). For a milestone, use its
  [milestone rules](references/writing-guidance.md#milestones). Retire a completed
  plan after validating the result and preserving durable decisions.
