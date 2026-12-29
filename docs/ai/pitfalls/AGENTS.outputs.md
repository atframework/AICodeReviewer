# Output and Markdown Contracts

Read for publication, templates, Markdown repair, or lifecycle changes. Follow
only the matching references in the
[output skill](../../../.agents/skills/output-channel-contracts/SKILL.md).

A Windows handle on the delivery policy test fixture can cause EPERM
while renaming its freshly inspected directory. Copy the fixture to the
digest path before writing the lock and starting the host. This ordering
is specific to `deploy-delivery-policy.ts`.

When Feishu stops after a migration, compare the former channel kind with the
active binding before changing bot permissions. Replacing an app with a webhook
changes the sender and receipt protocol. Restore the verified app and internal
chat together. Check the business code, chat, message ID and image receipt with
`feishu-app-delivery.test.ts` and `feishu-diagram-upload.test.ts`.

Sources: `packages/outputs/src/index.ts`, `template-engine.ts`, `im-markdown.ts`,
`packages/core/src/markdown-fixer.ts`, server bootstrap/orchestrator, and tests.

- Preview the inferred diagram policy and capture the actual delivery. Missing
  labels default to `symbols` for both IM and repositories. Check qualified
  names and table fields, explicit masking, and a stricter admission policy.
  Keep the symbol filter and never use arbitrary report text as a diagram
  label. Cover both modes in `review-diagram-delivery.test.ts`.
- Feishu 19007 is a rejected delivery. If the diagnosis stage falls back to
  `other`, check the safe stage list in `issue-diagnosis.ts` and retain only
  the code. Verify the prompt in `issue-diagnosis.test.ts`.
- Keep the Feishu upload and first card separate. An upload 429 delays the
  first card until `Retry-After`. It never authorizes another image POST.
  Verify both request counts in `review-diagram-delivery.test.ts`.
- A stored `unknown` guard can precede the final authorization check. Only
  clear it when the provider was never invoked or supplied a receipt. Pin
  cleanup and optional diagram metadata failures cannot undo confirmation.
  See `delivery-resilience.test.ts` and `result-delivery-hooks.test.ts`.
- In a resumed dispatch, confirming a managed issue creation can change the
  publisher's next branch from create to update. Reuse the restored receipt for
  that exact issue and let independent issues continue. Verify both POST and
  PATCH/PUT counts in `publication-journal.test.ts`.
- Keep authorization and publisher inheritance aligned: an unpinned channel
  uses the accepting event's compatible trigger, so secret-policy collection
  must cover every possible profile. Resolve GitHub App tokens for the output
  trigger and target repo, including explicit cross-repo channels. Assert raw
  request host, auth and count (`config-secret-policy.test.ts`,
  `config-e2e-publish-review.test.ts`).
- GitLab project paths can contain multiple namespace segments. MR publication
  needs the full target path and project-local `iid`; Note Hooks carry the MR
  at the payload root. Never fall back to the note or global MR ID; cover absent
  and invalid identifiers (`config-e2e-publish-review.test.ts` E05).
- GitLab CE silently drops assignees at issue create (HTTP 201, empty
  assignees) in three cases: the plural `assignee_ids` field (Premium feature —
  send a single assignee via `assignee_id` instead), non-project-member users,
  and members added moments ago (`ProjectTeam#member?` reads the asynchronously
  populated `project_authorizations` table). Push-review authors are rebuilt
  from git evidence, so map commit emails to GitLab usernames via
  `outputs.author_resolution.email_mappings`; MR reviews can use the webhook
  actor. See `gitlab-assignment-live.test.ts` and `gitlab-flow-live.test.ts`.

- Apply `no_problems` per channel with workspace overrides. Errors bypass normal
  empty-result suppression. `dryRun: false` must not become `dry_run` just because
  no publisher exists; bootstrap must not force dry-run when outputs are configured.
- PR dispatch buffers `publishProblem`, then flushes once in `publishSummary`.
  Hosted v2 delivery must settle that buffer only when a later result for the
  same channel is genuinely published (not merely locally collected). An early
  failed dispatch is never hidden by a later summary (`review-run-dag.test.ts`).
  Text output accepts `aicr.*`, direct `aicr_*`, and prefixed `*_aicr_*` aliases;
  unknown names remain rejected instead of widening the registered tool set.
  Keep line-comments-only flushing and summary-only `allProblems` fallback.
  Multiple summaries cannot republish the same buffered set. Configured review
  mode/event must flow through bootstrap; preserve review API → issue-comment
  fallback for supported 403/422 cases.
- Managed PR updates use issue-comment list/PATCH/POST APIs with managed/scope/
  fingerprint markers. Regenerate current fingerprints, preserve resolved IDs,
  and round-trip diagnostic metadata (`aicr:problem-meta`) with line ranges.
  Render readable legacy labels, not raw hashes.
- Collector, orchestration, publisher input, and bootstrap once-per-review guards
  each prevent a different duplicate path. Keep all four; do not remove one on
  the assumption another layer handles it.
- Auditing only `succeeded` runs loses clean reviews because the publisher
  records a skipped delivery. Include zero findings with `lgtm` or
  `no_problems_suppressed` on both read and write. Other skips may have no
  reviewable code. See `packages/server/test/review-feedback-store.test.ts`.
- Failure notices are not successful empty reviews: `skipReconcile: true` must
  bypass managed lifecycle updates without consuming the reconciled flag. Missing
  fingerprints need reviewed-file/ancestry guards and model confirmation, not
  automatic closure. Full rules: [managed issues](../../../.agents/skills/output-channel-contracts/references/managed-problem-issues.md).
- `renderMarkdownCodeFence(content, language?)` takes source first. Markdown list
  repair must preserve bold/bold-italic markers and thematic breaks; use horizontal
  whitespace rather than `\s` across lines. MD022 heading repair skips fenced code.
  Telegram heading removal must also tokenize fenced/inline code first; a global
  heading regex strips source comments and changes entity offsets. Assert exact
  code text and UTF-16 entities in outputs `social-im.test.ts`.
  For social IM reports, normalize CRLF before collapsing prose blank lines and
  remove `aicr:` comments only outside code. Keep Git bookkeeping intact. Use
  actual shipped `.hbs` assets in `social-im-publishing.test.ts` and compare them
  with inline fallbacks in `template-engine.test.ts`; hand-written strings miss
  deployed-template line breaks. Keep Markdown-producing `templates/**/*.hbs`
  in `.prettierignore`: the Glimmer formatter splits inline problem labels and
  indents conditional content. Telegram bold must exclude code/pre spans.
- Reused table regexes with `.test()` must not have the stateful `g` flag. IM
  dispatchers apply their platform transformer. Feishu JSON 2.0 preserves headings,
  tables, blockquotes and code: use `card.body.elements`, including appended mentions.
  If both Feishu and WeCom omit the same chart, check the parser before
  investigating upload permissions. Long C++ names exceeded the old 44-character
  limit and `->` in labels tripped the markup filter. Normalize labels separately
  from edges, escape SVG text and preserve safe fallback relationships. Replay
  the eight-node regression in `packages/outputs/test/report-diagram.test.ts`.
  Text like `--["missing"]-->` can be the IM conversion of a Mermaid edge.
  Separate tokenizers used to reject dotted edges and database nodes in the
  PNG path alone. Share node and edge parsing, unquote captions before validation
  and replay both the source and the six-edge compact projection in that test.
  A full Feishu card with text arrows can come from conflicting tool guidance,
  missing application image permission or a renderer limit. Keep the shared
  `aicr.publish_summary` description aligned with Output surface. Check the
  channel diagram outcome before inferring the cause from a successful message.
  Cover the prompt and delivery paths in `prompt-assets.test.ts` and
  `report-diagram.test.ts`. Extract the diagram before the IM transformers
  degrade remaining fenced `mermaid` blocks into compact plain-text
  flows (`degradeMermaidBlocksToText`; WeCom uses blockquotes, others use `text`
  code/pre blocks; sequence participant IDs must not consume trailing `-` before
  `-->>` arrows). Details: [IM message rules](../../../.agents/skills/output-channel-contracts/references/im-bot-message-contracts.md).
- IM status and broad query lists must use the authorized binding plus the
  original actor, connection and conversation; a connection-wide project
  lookup can expose other bindings' repositories (`im-command-service.test.ts`).
  Registered repository queries must filter the complete workspace, trigger,
  and repo identity, including project lists, run details, trigger events and
  queued deferrals; a shared workspace/repo can have a different trigger.
  WeCom proactive notifications share the subscribed socket and wait for its
  send acknowledgement before the outbox marks delivery
  (`im-long-connection-service.test.ts`).
