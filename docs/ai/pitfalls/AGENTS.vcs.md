# VCS Context and Batch Diffs

Read for Git/SVN/P4 context, attribution, or diff changes. Sources and tests:
`packages/vcs/src/{git,svn,p4}.ts`, `packages/vcs/test/`, and orchestrator context tests.

## Perforce submission latency

When an authorized hook times out but polling picks up the same CL, time
the preceding submitted CL query separately from `describe`. Even with
`-m 1`, a range starting at CL 1 can scan years of history. Try the newest
interval first and keep a full lookup on a miss. Never assume the previous
number belongs to the stream. See `plugins/vcs/p4/test/inventory.test.ts`.

## Auxiliary SVN exports

`materializeContextRepositories` creates the alias directory before invoking
SVN. A real `svn export` rejects even an empty existing directory with E155000;
clear the per-run directory before every attempt and use `--force`. Resolve
unpinned HEAD before export, then export that revision so a concurrent commit
cannot change only the reported revision. Keep the network regression in
`svn-context-live.test.ts` and partial-export retry checks in `context-repos.test.ts`.

## Concurrent pinned searches

A 256-file Git search page can start two processes per file. Use batch
metadata to resolve each pinned path before reading bounded blobs. Check
the frame and byte limit for each item, including empty and binary files.
Share pending reads only within the same authority and deadline. Test
`push-fetch.test.ts` and `pinned-search-coverage.test.ts` for framing,
cancellation and independence of search results.

## Git and attribution

- A branch fetch can time out while a sibling push installs the same commits.
  Throwing the shared abort signal's native reason masks the SDK error and
  skips the local read. Keep caller cancellation separate from the fetch
  deadline. Recheck only immutable IDs and never bypass a missing tag's
  verification. See `plugins/vcs/git/test/push-fetch.test.ts` and the signed
  S01 cases in `packages/server/test/v121-source.test.ts`.
- A moved tag used to trigger three fetches when the admission loop matched
  `conflict` in any exception message. Keep retries at the admission write and
  configuration check. S01 counts the tag fetch and exercises a competing
  write to the source event mapping.
- Scoped fetch materializes changed files only. Missing related files need
  `git show <headRevision>:<path>` fallback, then persistence into the workspace;
  do not treat a failed disk read as proof the repository lacks the file.
- A fixed-target `fetchExtraContext` can read an existing file from its supplied
  workspace before fetching the pinned blob. A standalone task must supply a
  fresh private source directory. Validate with a moved branch and a modified
  working copy before comparing the returned source to the admitted revision.
- Gitlinks are not blobs. On show failure inspect the path and its ancestors with
  `ls-tree`; use the submodule's pinned commit and `.gitmodules` URL. Resolve
  relative URLs against the parent remote, pass tokens only to same-host HTTP(S),
  and redact failure notes. Exact gitlink requests return a root tree listing;
  descendants return the requested file. Do not recursively fetch all submodules.
- Submodule retries must recover partial clone directories and fetch the pinned
  commit even when not reachable from advertised refs. An unavailable URL/commit
  yields an explanatory redacted response, not an unbounded warning/retry loop.
- When the adapter already embeds an HTTP token in the remote URL or auth
  header, disable the system credential helper for that process through
  `GIT_CONFIG_*`; do not let an interactive selector block fetch or persist the
  token elsewhere. Keep helper-backed unauthenticated repositories unchanged.
  Git for Windows' `credential-helper-selector` can otherwise stall after a
  successful HTTP advertisement and prevent agent startup. Verify the real fetch
  and old/new-run isolation in `git.test.ts` and `ui-run-isolation.spec.ts`.
- Fixed-target Git enumeration uses `--no-renames` so both old and new paths reach
  the later diff pathspec. The final diff still performs rename detection; a pure
  or edited rename must not degrade to an add with the old side missing
  (`git-review-target.test.ts`).
- The machine API handles commit targets. Fetching all pull refs on its first
  clone can stall admission on repositories with many PRs. Keep the API adapter
  on heads and tags and verify an advertised pull ref stays out of its cache
  (`review-api.test.ts`).
- For integration tests that inspect the direct model's diff, include
  `{{TASK_CONTEXT}}` in the fixture system prompt. The direct call sends the
  compiled system prompt on its first turn. The machine API dry-run fixture in
  `review-api.test.ts` checks that a branch move after acceptance cannot change
  the diff passed to the model.
- Fixed P4 resolution preserves the `describe -Mj` file type. Binary add/delete
  entries stay hunkless without `print`: the default UTF-8 runner cannot use a
  NUL probe to detect non-UTF8 binary bytes reliably. Match canonical, legacy,
  temporary-object and Apple resource types in the shared diff2 predicate. Accept
  configured depot roots ending in `/...`, normalize them before exact scope checks,
  and test both descendant and sibling scopes (`p4-review-target.test.ts`).
- Fixed SVN API reads use the captured peg to validate repository identity and
  the operative revision to read the historical tree. Keep explicit deleted
  paths from the admission summary. Other source read errors fail the run.
  Verify path removal and sibling exclusions in `svn-live-repo.test.ts`.
- Validate command parsers against real Git/SVN/P4 output. Git blame porcelain
  uses both four-field group-start and three-field coalesced headers; accept the
  optional fourth field. Synthetic three-field-only fixtures missed that defect.
- SVN diff paths must equal the scope-relative paths used by fetch/context and
  finding publication. Remove SVN revision labels only from patch headers;
  `(nonexistent)` denotes an absent side. Derive the scope prefix from pinned
  `info --xml`, never a basename match. Compare explicit `--old`/`--new` trees
  and omit directory targets covered by child paths: copied-file ancestry and
  directory headers otherwise misattribute or duplicate patches. Verify exact
  paths/statuses with `svn-live-repo.test.ts` and real review/output with
  `svn-multiproject-live.test.ts`; accepting a matching prefix conceals defects.
  CLI semantics: [SVN diff reference](https://svnbook.red-bean.com/en/1.7/svn.ref.svn.c.diff.html).

## P4 diagnostics and recovery

- Successful source reads and periodic knowledge audits do not verify review
  admission. Compare the submitted CL times with trigger receipts, including
  rejected shared requests. The supplied script uses a machine API key and
  may omit its depot. Test the exact header, scoped grants, ambiguous bindings
  and delayed delivery after checkpoint recovery in `p4-hook-admission.test.ts`
  and `p4-review-poll.test.ts`. Never reset a production watermark to test it.

- A valid CL may touch only excluded or pinned files. Checking the CL number
  alone used to queue empty reviews. For new hook and poll admissions use the
  tagged P4 inventory for the submitter and visible paths. Leave the cursor
  unchanged when that inventory cannot be verified. Replay a prior receipt
  before consulting P4. See `p4-hook-admission.test.ts`.

- A numeric revision on `p4 files --streamviews` still uses the current view.
  Capture the historical `p4 client -o -S <stream> -c <change>` view. Resolve
  an automatic ChangeView label while accepting the request, since historical
  views can keep a movable label name. Intersect the physical path with the
  authorized depot before reading a file. See `review-api-vcs-live.test.ts`.
- Routing descriptors require a pinned submitted changelist. Only its recorded
  stream is historical evidence; do not infer one from depot segments or the
  submitter's current client. User/client disagreement between metadata reads
  must retry durably. SVN identity comes from revision-pinned `info --xml` at the
  configured URL; strip credentials and require explicit project/branch roots.
  See VCS `source-descriptors.test.ts` and server `workspace-routing-live.test.ts`.

- A successful `p4 info -s` is a connectivity check. Verify `login -s`,
  the latest submitted change and a file in the authorized fixed view.
  Service renewals require a matching port and user. Never automatically
  accept a new or rotated fingerprint. The deployment and source paths must
  use the same pinned trust file. See [ticket recovery](../../design/plugin-platform/source-recovery.md)
  and `plugins/vcs/p4/test/service-ticket.test.ts`.
- Recreate only the configured missing client, once per command, using the
  spawn-based stdin runner. Match escaped client identity in message/stderr;
  changelist descriptions or partial stdout can quote errors and must not trigger
  destructive client-spec replacement. Root is adapter repositoryDir and View
  maps the configured depot; do not create unrelated source directories.
- P4 network failures often arrive as stderr phrases instead of Node codes.
  Preserve bounded P4/shared transient retry and propagate persistent outages
  through list/diff/fetch/context; they must not become an empty LGTM review.
  Treat only genuine diagnostic `no such file(s)` as absent files, never quoted
  stdout. Keep transport patterns distinct from not-found checks.
- Tests that reach a real CLI via app-level fixtures must not point the
  trigger config at a fake hostname: on hosts where the binary is installed,
  `p4 describe` enrichment (`enrichP4ReviewEvent` via the default runner)
  stalls on the TCP connect timeout (~20 s) and the test dies at the 5 s
  default instead of failing fast. Use a loopback discard port
  (`127.0.0.1:1`) — instant ECONNREFUSED with the binary present, ENOENT
  without it. See `auto-commit-webhook.test.ts` P4 cases.
- Windows live fixtures must set `P4CHARSET=none` for a non-Unicode server even
  after deleting that process env key. A machine value from `p4 set` otherwise
  remains active through the registry and rejects client creation with
  `Unicode clients require a unicode enabled server`; never change the machine
  registration to run the fixture.
- p4d versions differ on unauthenticated writes: 2025.1 accepts passwordless
  `client -i`/`admin stop` on a fresh server, 2026.2 demands auth (reads like
  `p4 info` still pass, so probes mislead). Live tests assume the 2025.1
  behavior; pin the binary with `AICR_P4D_TEST_EXECUTABLE` to the 25.1 build
  (`ftp.perforce.com/perforce/r25.1/bin.ntx64/p4d.exe`, 3042095 — same build
  the reviewer used) under `build/tmp/`, and record the version in gate
  evidence instead of claiming "p4d works".

- A killed ticket renewer can leave a marker indefinitely. On Linux the kernel
  lease and a matching hard link prove ownership. Age alone cannot establish
  this. Keep the digit in `vcs_p4_` when classifying failures. Verify network
  and lock failures separately in `service-ticket.test.ts`,
  `p04-first-e2e-pipeline.test.ts` and `issue-diagnosis.test.ts`.

- Passing an inherited Git ref to a P4 skill refresh yields a missing changelist.
  Use the same publication target as knowledge audits unless the skill policy
  specifies a revision. See `v122-knowledge-audit.test.ts` for all three sources.

## P4 batch endpoints

- List and diff use the same base/head endpoint enumeration:
  `diff2 -Od -q <scope>@base <scope>@head`. Head-only `describe` loses earlier
  members; unfiltered wildcard output can overflow runner buffers.
- Filter paths before per-file diff/print so excluded binary SDK payloads are
  never read. `diff2 -u` omits adds/deletes; synthesize hunks from the surviving
  endpoint. Binary/NUL and empty contents remain hunkless file entries.
- Keep numeric `@N` endpoints and three-equals delete headers. Propagate diff
  errors before model/publication calls. Test listChanges→diff, excluded payloads,
  actual tool output, and the real server when changing P4 batch semantics.
