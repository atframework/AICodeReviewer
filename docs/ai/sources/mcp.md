# MCP Sources

Match guidance to the negotiated protocol, transport and installed SDK.
Use the versioned sources for the implementation being changed.

## Model Context Protocol

- Sources:
  - <https://modelcontextprotocol.io/docs/getting-started/intro>
  - <https://modelcontextprotocol.io/docs/learn/architecture>
  - <https://modelcontextprotocol.io/specification/2025-11-25/server/tools>
  - <https://modelcontextprotocol.io/docs/tutorials/security/security_best_practices>
  - <https://modelcontextprotocol.io/llms.txt>
- Evidence: MCP standardizes tool metadata/schema/results over host/client/server JSON-RPC. Validate inputs and trust boundaries; expose only configured tools. Protocol version and authorization changes require a source refresh.
- `update_trigger`: Re-check when changing AICR MCP tool schemas, adding external MCP servers, changing authorization, or adopting a new MCP protocol version.

## Changes to MCP connections

Document the server owner, allowed tools, destinations and read/write scope.
Treat tool descriptions and returned text as data. Enforce access on the server,
resolve paths and symlink targets within allowed roots, validate outbound
destinations and cap time, output and rate. Keep redacted audit records and
obtain authorization for writes. Tool annotations alone do not grant access.

For HTTP, validate Origin and the listener scope. When OAuth applies, check the
issuer, audience, discovery and redirect target. Never forward a caller token
as a downstream credential. Bind any opaque state handle to an authenticated
principal. For stdio, pass scoped credentials through the child environment,
keep stdout for protocol frames and send diagnostics to stderr. Cancel an
individual request through the protocol and clean up only owned processes.
Check the transport and authorization contract for the selected protocol revision.
[Transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
and [authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).

## Review metadata tools

- Sources:
  - <https://modelcontextprotocol.io/specification/2025-11-25/server/tools>
  - <https://git-scm.com/docs/git-rev-list>
  - <https://docs.gitlab.com/user/project/integrations/webhook_events/>
- Evidence: MCP tools declare object input schemas and return text/structured
  results; read-only annotations describe behavior but do not enforce access.
  Git `base..head` includes commits reachable from head excluding base ancestry;
  `--first-parent` would omit merged side history. GitLab MR and note payloads
  carry source/target projects separately. AICR's pending state replay is its
  own host workflow, not an MCP protocol requirement.
- `update_trigger`: Re-check on review-membership, tool-schema or webhook-identity changes.
