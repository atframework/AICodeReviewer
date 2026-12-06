# Client Instruction and Skill Sources

For repository development, use the checked-in root guide and skill index.
Check the client's effective paths, settings and version before enabling another
bridge. The built-in AICR review bundle follows the [runtime integration workflow](../../../.agents/skills/agent-runtime-integration/SKILL.md).

## VS Code Copilot customization

- Sources:
  - <https://code.visualstudio.com/docs/agent-customization/custom-instructions>
  - <https://code.visualstudio.com/docs/agent-customization/agent-skills>
  - <https://code.visualstudio.com/docs/agent-customization/custom-agents>
  - <https://code.visualstudio.com/docs/agent-customization/prompt-files>
- The repository can use the shared `.agents/skills/` directory. Check the
  selected agent type and nested-instructions setting before relying on
  directory-specific rules. The tracked project uses the shared index.
- `update_trigger`: Re-check when adding `.github/instructions/*.instructions.md`, `.prompt.md`, `.agent.md`, or VS Code-specific skill placement.

## Claude Code

- Sources:
  - <https://code.claude.com/docs/en/skills>
  - <https://code.claude.com/docs/en/memory>
  - <https://code.claude.com/docs/en/cli-reference>
  - <https://code.claude.com/docs/en/env-vars>
  - <https://code.claude.com/llms.txt>
  - <https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills>
- Repository rules enter through the tracked `CLAUDE.md` import of `@AGENTS.md`.
  Native `AGENTS.md` loading depends on Claude Code v2.1.277+, the built-in
  plugin and session settings. Keep the import for mixed sessions. Inspect
  loaded files with `/context` and check local overrides. For skills, use the
  root guide's fallback index if native discovery omits the project directory.
  A link in the index guides an explicit read.
- A11 tracks an optional compatibility check for developers using Claude Code
  in this repository. Open a session from the repository root and a subdirectory,
  inspect the loaded instructions with `/context`, and verify where skills
  load from, whether they can be invoked, and which permissions apply.
  The earlier audit verified the import in the file. The live check remains
  open because `claude` was unavailable in that environment.
- `update_trigger`: Re-check when changing `CLAUDE.md`, adding `.claude/` assets, or relying on Claude-specific frontmatter or plugin behavior.

## Windsurf

- Sources:
  - <https://docs.windsurf.com/windsurf/cascade/agents-md>
  - <https://docs.windsurf.com/windsurf/cascade/memories>
  - <https://docs.windsurf.com/windsurf/cascade/skills>
  - <https://docs.windsurf.com/llms.txt>
- Evidence: Windsurf distinguishes AGENTS, rules/memories and skills. Recheck its native scope/discovery before adding a client-specific file.
- `update_trigger`: Re-check when adding Windsurf-specific rules, memories, workflows, or skill path assumptions.

## OpenClaw and ClawHub

- Sources:
  - <https://docs.openclaw.ai/llms.txt>
  - <https://docs.openclaw.ai/concepts/agent-workspace.md>
  - <https://docs.openclaw.ai/gateway/config-agents.md>
  - <https://docs.openclaw.ai/tools/skills>
  - <https://docs.openclaw.ai/plugins/skill-workshop.md>
  - <https://docs.openclaw.ai/clawhub/index.md>
  - <https://docs.openclaw.ai/clawhub/skill-format.md>
  - <https://docs.openclaw.ai/clawhub/http-api.md>
  - <https://docs.openclaw.ai/clawhub/cli.md>
  - <https://docs.openclaw.ai/clawhub/acceptable-usage.md>
- Evidence: Optional compatibility evidence: OpenClaw skills/bootstrap and ClawHub registry trust/install metadata are separate surfaces. Recheck before using them; no repository integration is implied.
- `update_trigger`: Re-check when relying on OpenClaw workspace bootstrap, skill precedence, ClawHub security metadata, skill publishing, or OpenClaw runtime compatibility.

## Hermes Agent

- Sources:
  - <https://github.com/NousResearch/hermes-agent>
  - <https://hermes-agent.nousresearch.com/docs/user-guide/features/context-files>
  - <https://hermes-agent.nousresearch.com/docs/user-guide/features/skills>
  - <https://hermes-agent.nousresearch.com/docs/user-guide/features/curator>
  - <https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp>
- Evidence: Optional compatibility evidence: Hermes separates context, skills, memory and MCP configuration. Recheck skill discovery and credential handling before adding integration.
- `update_trigger`: Re-check when adding Hermes-specific context assumptions, external skill directory guidance, MCP integration, or auto skill-management behavior.

## Google Antigravity

- Sources:
  - <https://antigravity.google/docs/home>
  - <https://antigravity.google/docs/rules-workflows>
  - <https://antigravity.google/docs/skills>
  - <https://antigravity.google/docs/mcp>
  - <https://antigravity.google/docs/knowledge>
- Evidence: Optional compatibility evidence: Antigravity separates rules, workflows, skills, MCP and knowledge. User-local credentials/memory are not committed prompt assets; recheck native discovery before use.
- `update_trigger`: Re-check when adding Antigravity rules/workflows/skills, MCP setup guidance, or knowledge-memory assumptions.
