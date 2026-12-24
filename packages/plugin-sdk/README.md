# `@aicr/plugin-sdk`

Standalone SDK for developing, validating, and testing AICodeReviewer plugins without checking out or depending on AICR server source code.

## Subpath Exports

- `@aicr/plugin-sdk` — `definePlugin`, `Port`, `Hook`, `Decision`, `ErrorCode`, shared core types.
- `@aicr/plugin-sdk/manifest` — `aicr.plugin.json` & lockfile validation, contribution constant generation.
- `@aicr/plugin-sdk/agent` — Session loop, turn policy, progress & retry policies.
- `@aicr/plugin-sdk/agent-resources` — Pre-review resource discovery, resolution, snapshot & lifecycle.
- `@aicr/plugin-sdk/skills` — Skill source, routing, frontmatter `paths` parsing, summarization & retention.
- `@aicr/plugin-sdk/mcp` — MCP 2025-11-25 protocol bridge contracts.
- `@aicr/plugin-sdk/context` — Context segments, tool presentation, compaction & session memory.
- `@aicr/plugin-sdk/contracts/*` — Domain port contracts (`model`, `ingress`, `auth`, `source`, `routing`, `prompt`, `tool`, `knowledge`, `evaluation`, `output`, `feedback`, `live`, `storage`, `telemetry`).
- `@aicr/plugin-sdk/transport` — Wire v1 framed bidirectional RPC protocol.
- `@aicr/plugin-sdk/resources` — Resource IDs, bilingual parity validation & safe single-pass rendering.
- `@aicr/plugin-sdk/browser` — Zero-Node browser-safe Admin UI & localization contracts.
- `@aicr/plugin-sdk/testing` — Offline `TestHost`, `FakeClock`, `RecordingReceiver` & conformance suites.
