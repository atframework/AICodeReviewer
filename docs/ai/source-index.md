# AI Source Map

Use the matching record before changing an external compatibility contract.
Do not read all source files as startup context. Each record retains its own
`last_checked`, `next_review`, and `update_trigger`; a past check is evidence
for that date/version, not proof of current behavior. Refresh only affected
records from primary sources and mark unavailable claims unverified.

| Change | Source records |
| --- | --- |
| AGENTS, skill descriptions, progressive disclosure, review prompt design, editorial guidance | [Authoring](sources/authoring.md) |
| Claude/Copilot editor instructions, optional client bridges | [Clients](sources/clients.md) |
| Kilo/Zoo, OpenCode or Copilot CLI flags/config/skills | [CLI adapters](sources/cli-adapters.md) |
| pi/omp models, MCP, trust, events or search | [pi family](sources/pi-family.md) |
| Embedded Pi SDK, plugin search policy, review routing evaluation, tgrep metrics, OTLP or machine trigger design | [Embedded agent research](sources/builtin-agent.md) |
| Model catalog, quota classification, completed/live usage | [Models and usage](sources/models-and-usage.md) |
| LLM provider presets (China platforms, Anthropic-compatible endpoints) | [Models and usage](sources/models-and-usage.md) § China platform endpoints |
| MCP schemas, transport or authorization | [MCP](sources/mcp.md) |
| Feishu application bot, contacts, member pagination or card envelopes | [Feishu](sources/feishu.md) |
| WeCom applications/API bots, IM callbacks, file members or review commands | [IM integration research](sources/im-integrations.md), including protocol samples and evidence limits |
| Slack/Discord/Telegram sends, command callbacks, authentication or delivery recovery | [Official protocol research](sources/slack-discord-telegram.md); Bot API/HTTP implementation, live-platform acceptance tracked separately |
| Automatic batch publisher queries, remote receipts or idempotency | [Publication reconciliation](sources/publication-reconciliation.md) |
| PowerShell or runtime image tools/releases | [Shell and tooling](sources/shell-and-tooling.md) |
| Node runtime HTTP proxy and bypass settings | [Shell and tooling](sources/shell-and-tooling.md#node-runtime-http-proxy) |

The 2026-09-12 authoring refresh covers concise instructions, conditional
reference loading, skill metadata, the Claude import bridge, and PowerShell 7
pipeline chains. Other dated records were condensed with their evidence scope
preserved; adapter implementations were not changed by this layout pass.
