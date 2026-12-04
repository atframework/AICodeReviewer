# Instruction and Skill Authoring Sources

Use these sources when changing repository instructions, skill routing or editorial policy.
Keep the applicable contract and the conditions under which it holds.

## AGENTS.md standard

- Sources:
  - <https://agents.md/>
  - <https://learn.chatgpt.com/docs/agent-configuration/agents-md>
- Evidence: Keep repository guidance concise and scoped. AGENTS-aware clients discover repository instructions; Codex layers directory guidance. Check the client-specific source before assuming another client has identical discovery.
- `update_trigger`: Re-check when changing repository-wide instruction loading, adding nested instruction files, or adding support for a new AGENTS-aware client.

## Agent Skills open standard

- The [specification](https://agentskills.io/specification) defines required
  metadata and directory naming. [Authoring practices](https://agentskills.io/skill-creation/best-practices)
  recommend keeping common steps in the body and loading details on demand.
- The [description guide](https://agentskills.io/skill-creation/optimizing-descriptions)
  tests selection with positive requests and close non-matches in a client.
  The [output evaluation guide](https://agentskills.io/skill-creation/evaluating-skills)
  compares artifacts on the same input. These checks answer different questions.
- [Claude Code invocation settings](https://code.claude.com/docs/en/skills)
  include `user-invocable`. Skills that set it to `false` stay available for
  automatic invocation and are hidden from the user's slash menu. Parsers
  restricted to the portable fields can flag this key.
- `update_trigger`: Changes to skill format, description, supporting resources
  or how the project evaluates routing and results.

## Code review agent design (Augment, Claude Code, OpenAI Codex, Qodo)

- Sources:
  - <https://www.augmentcode.com/blog/how-we-built-high-quality-ai-code-review-agent>
  - <https://code.claude.com/docs/en/best-practices>
  - <https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts>
  - <https://www.anthropic.com/engineering/writing-tools-for-agents>
  - <https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/review/rubric.md>
  - <https://github.com/The-PR-Agent/pr-agent/blob/main/pr_agent/settings/pr_reviewer_prompts.toml>
- Evidence: Prioritize concrete defects, small line ranges, targeted context and precise tool contracts. Verify applicable repository rules and cite their source when they support a finding. Empty findings are valid.
- `update_trigger`: Re-check before changing the default review system prompt, `buildJsonToolContract()`, MCP tool descriptions, or the review eval fixtures.

## Karpathy-inspired coding-agent behavior

- Sources:
  - <https://x.com/karpathy/status/2015883857489522876>
  - <https://github.com/multica-ai/andrej-karpathy-skills>
  - <https://github.com/multica-ai/andrej-karpathy-skills/blob/main/skills/karpathy-guidelines/SKILL.md>
  - <https://github.com/multica-ai/andrej-karpathy-skills/blob/main/README.zh.md>
- Evidence: Community guidance on explicit assumptions, minimal scope and verifiable outcomes. Repository requirements are canonical; this record adds no independent mandatory workflow.
- `update_trigger`: Re-check when changing broad agent behavior guardrails, adding tool-specific behavioral bridges, or adopting a new external behavioral-guidance source.

## Context routing and current authoring checks

- [Claude Code memory](https://code.claude.com/docs/en/memory#import-additional-files)
  documents relative `@` imports and their expansion into context. The tracked
  `CLAUDE.md` imports the root guide. A Markdown navigation link can direct a
  later read. Measure loaded files separately from repository size.
- `update_trigger`: Changes to shared entrypoints, Claude imports or client discovery.

## Editorial guidance

- The project adapts *AI Agent 与 Skills 初始化提示词* and *AI 写作规范：准确、自然，保留作者声音*.
  The former supplies the full-audit procedure and task workflows, the latter
  supplies semantic comparison, author voice and bilingual example handling.
  Their local entrypoints are the [skill index](../../../.agents/skills/README.md)
  and [writing guidance](../../../.agents/skills/ai-agent-maintenance/references/writing-guidance.md).
  Workflow influences include [pstack](https://github.com/backnotprop/pstack/blob/main/skills/poteto-mode/SKILL.md),
  [Addy Osmani's agent skills](https://github.com/addyosmani/agent-skills) and
  [Matt Pocock's skills](https://github.com/mattpocock/skills).
- [Google Technical Writing: Self-editing](https://developers.google.com/tech-writing/two/editing)
  uses the reader's background and a separate editing pass to check a draft.
  Google's [global audience guide](https://developers.google.com/style/translation)
  recommends consistent terminology and clear references across languages.
- Editorial references:
  - [Google: Voice and tone](https://developers.google.com/style/tone), use direct, useful technical prose; repeated openings,
    fragmented sentences and unsupported ease claims need review.
  - [Microsoft: Headings](https://learn.microsoft.com/en-us/style-guide/scannable-content/headings):
    short, specific, parallel headings and responsive line breaks. Its general
    guide permits task-oriented verbs; this repository's noun-phrase heading
    rule is the user's stricter editorial preference.
  - [Wikipedia: Signs of AI writing](https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing):
    reviewed caveats and current/historical indicators. This changing community
    advice is descriptive, not policy or an authorship test; individual words,
    punctuation and templates are not sufficient evidence of provenance.
  - [Sourati et al.: The shrinking landscape of linguistic diversity](https://pubmed.ncbi.nlm.nih.gov/42637911/),
    Nature Human Behaviour, 2026: read the indexed author abstract. Its findings
    motivate preserving author differences during editing; the paywalled
    methods were not reviewed and its effect sizes are not repository targets.
  - [Shan et al.: AI Writers Have a Consistent Stylometric Footprint, but AI Editors Do Not](https://arxiv.org/abs/2608.27855v2),
    version 2, 2026-09-22: read the abstract distinguishing generation from
    editing. No blanket detector threshold or cross-language word list follows.
    Publication status was not independently verified beyond this arXiv version.
  - [Morgenstern et al.: Contextuality and Contradictions](https://arxiv.org/abs/2611.08704v1),
    preprint, 2026-11-05: read the abstract about contextual and contradictory
    AI identifications among Wikipedia editors and students. This is recent
    exploratory evidence, not a universal technical-writing specification.
- Use task-aware revision, semantic comparison and author-voice
  preservation in the shared writing guide. Treat wording patterns as review
  cues; retain the existing site style checks without changing their gates.
  Noun headings and content-shaped screenshot previews are explicit project
  choices, not experimentally established guarantees.
- Validation limits: local source, link, metadata, rendering and repository
  checks do not establish a model-quality improvement. No controlled multi-model
  writing comparison, reader blind evaluation or detector benchmark was run.
- `update_trigger`: Repeated loss of meaning or author voice, new language or
  genre, changed official editorial guidance, or materially different research.
