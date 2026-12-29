# Webhooks, Scheduling and Recovery

Read only the relevant section when changing server reception, retries,
automatic commit batches, PR windows, or deferrals.

## Interruptions after a dispatch checkpoint

A sending checkpoint can precede the final authorization check. On comparison
takeover, require the exact released reservation. Knowledge budget switches
can move the next admission to a different account. Probe both accounts and
reject duplicate, held and settled receipts. A zero-cost settlement is
insufficient. For delivery, restore the same pending intent only before
invoking the provider and only while the fenced write succeeds. Keep an
uncertain write for reconciliation. See `v12-retry-takeover.test.ts`,
`v12-background-replies.test.ts` and `delivery-resilience.test.ts`.

Use the same binding key for the initial P4 poll timer and the watermark.
Resetting the service timestamp on every configuration publish can hide a
missing first poll indefinitely. See `p4-review-poll.test.ts`.

## Repeated provider rate limits

When a decision exhausts its attempts seconds apart, check the provider delay,
pool state and retry journal together. Without a positive recovery delay, a
fixed pause can consume the whole budget in one burst. Share the escalating
pause across workers and persist its deadline before jitter. Keep independent
pools eligible. See `packages/runtime/test/v12-resumable-dispatch.test.ts`.

## CodeGraph timeouts

If an index job returns to the queue after its lease expires with no failure
reason, check whether the build deadline also cancelled the heartbeat. Keep
the settlement call alive while the lease is valid and discard late results.
The [admission tests](../../../packages/server/test/v123-codegraph-admission.test.ts)
cover the retry limit and cleanup after a late return.

## Temporary knowledge and retention

If P13 T58 denies expired access but still lacks `purgedAt`, check whether
serial VCS status lookups occupied an entire sweep interval. Keep temporary
knowledge reconciliation independent of local retention. The
[worker tests](../../../packages/server/test/background-worker.test.ts) block
each task in turn and verify that shutdown waits for both.

## Diagnosis batch recovery

A classifier may mirror the input array even when asked to wrap it in `items`.
A successful request can then appear unavailable. Validate both envelopes and
every index before accepting any row. Recover only an exact ordered batch from
its existing private receipt. Save the entire batch and its audits atomically
so a restart cannot lose the association. See
[the diagnosis regression tests](../../../packages/server/test/issue-diagnosis.test.ts).

## Immediate queue claims in tests

A worker that claims a job immediately after enqueue can occasionally see an empty
queue. SQLite's millisecond timestamp may trail the host's due time by a tick.
Give the SQLite test store and producer the same clock and assert the claim
before checking the side effect. See the edit-during-classification case in
`packages/server/test/v12-feedback.test.ts`. Leave production lease timing intact.

## Push branch exclusions

A documentation publish can send a second push for generated files. Apply
`host.excluded_push_branches` only after signature verification, shared
route resolution and repository authorization. Compare the normalized push
branch exactly. Tags retain their namespace and pull requests have their
own target kind. An ignored receipt must not appear as a review run.
See `push-branch-exclusions.test.ts`.

## Simultaneous Git pushes

Branch and annotated tag deliveries can reach the same clone concurrently.
Git can install objects before losing a tracking-ref lock. Read the requested
commits again even when that fetch fails. A branch fetch with `--no-tags`
can still leave the tag object missing. Use the exact signed tag ref after
workspace and repository authorization. Verify its object or peeled commit
against the delivered SHA. Keep the fetch hint out of the admission digest
and reject caller-supplied hints. Attribute failures to a repository only
after the host confirms the binding. Check the lock, signed deliveries and
unchanged replay keys in `v121-source.test.ts`.

## Review retries and receipts

- Under prolonged local pool contention, repeatedly resuming Pi recreated
  full transcripts before sending anything. Release the graph slot, check
  capacity before restoring the session, and still acquire an actual ticket
  before dispatch. See the sustained contention and separate process cases
  in `packages/review/test/v12-retry-takeover.test.ts`.
- A transient ledger write failure after dispatch must never authorize a
  fresh send. Retry the same receipt within its deadline, then preserve the
  uncertain charge and journal for reconciliation. See
  `packages/server/test/v12-background-replies.test.ts`.

Repeated timeouts on one binding can use most of a chain's attempts.
Advance to the next eligible candidate after a request timeout. Preserve
the previous send in the attempt count and keep its unknown cost pending.
Use `isModelRequestRejected` for explicit refusals in both accounting and
observations. A missing response alone cannot establish a refusal.

Commit the formal reply pointer and its cost together. Separate writes
can lose a receipt if the worker exits and cancellation prevents replay.
After a successful commit, reuse the reply and physical receipt ID even if
the journal still says sending. Check conflicts, crashes, cancellation
and late replies in `v12-retry-takeover.test.ts`.

## Background model calls

Check `knowledge.budget_mode` before diagnosing a stalled audit from the
shared budget. The dedicated account grants both maintenance and evaluation
admission. A change of account during admission must defer an unsent
request. Treating it as a revoked binding dead-letters audit work and
discards comparisons. Keep the original ledger for in-flight charges.
Mark a comparison as sending only after the provider has secured its
reservation. A sending journal without a reply can already be billable.
Stop on uncertain cost and reuse saved bodies. See
`v12-retry-takeover.test.ts` and `v122-knowledge-audit.test.ts`.

A completed audit tick can contain only source checks. Compare the current
schedule's cycle ID, verified receipts and per-purpose budget with carried
reservations before claiming coverage. Preserve whitespace and the pinned
line interval when accepting line arrays. Reject a copied fact without its
matching obligation. See `v121-knowledge-conflicts.test.ts` and
`v122-knowledge-audit.test.ts`.

With zero evaluation budget, a fixed one-minute retry led to hundreds of
claims per job without a provider call. For `review.evaluate` and extraction
shadows only, use `backgroundRetryAt` on the same job. Its first delay is
one minute. Repeated deferrals use the persisted claim count, capped at
30 minutes. Keep the original shadow expiry and recheck access on recovery.
See `background-charge-queue.test.ts` and `v122-knowledge-audit.test.ts`.

Repeat processing of an invalid routing reply replays the same bytes. Parse
only the returned body inside the syntax error handler and record the
unavailable reason on the evaluation receipt. Keep provider failures, lease
loss and storage errors on their own recovery paths. Check the four response
cases in `background-charge-queue.test.ts`.

Renewing a queue lease does not reset a job's cancellation signal. Tying that
signal to the initial lease cancelled slow shadow reviews after 90 seconds
and interrupted knowledge corrections after 270 seconds. Pass the queue
clock to `withLeaseHeartbeat` and keep the execution deadline independent.
Before a physical send, check the remaining time again after admission.
Replay confirmed receipts only. Uncertain charges still require reconciliation.
See `lease-heartbeat.test.ts` and `v12-background-replies.test.ts`.

An updated wiki entry can change the prompt and therefore the logical call
ID between queue claims. On `errors.model_cost_unconfirmed`, dead-letter
maintenance and evaluation jobs. Check the previous reason on claim before
rebuilding the prompt for pre-upgrade retries. Budget or capacity deferrals
remain eligible for retry. See `background-charge-queue.test.ts` and the
queue contracts for SQLite, PostgreSQL and Redis.

In T07/T93, an audit receipt can be visible before the worker commits the
next schedule and acknowledges its lease. Wait for the audit job to leave
the running state before advancing the fixture clock into the next cycle.

A frozen test clock can strand an evaluation behind a summary refresh.
In T52 and T53 advance to the earliest pending model deferral on each
poll. A busy first retry can defer the job again for two minutes. Filtering
on the first attempt strands the second retry even after capacity returns.
Keep the evaluation counts and real test timeout unchanged. In T74 the
persisted trial UUID seeds assignment. Use fixed trial IDs to check exact
cohort counts without changing the production percentage or test bounds.

A shadow queued before the Wiki probe may have no labels. A paid response
then cannot produce a comparison. Enqueue after verification and keep the
original labels on takeover. Once the chain has exhausted correction,
reclaiming the job replays the same invalid receipt. Keep that failure visible.
Exercise empty samples and takeover in `v122-knowledge-audit.test.ts`, and
mixed labelled and unlabelled failures in `issue-diagnosis.test.ts`.

Periodic audits read the wiki after extracting facts from a pinned source.
When an entry changes during a disconnected correction, the new prompt
can bypass the old receipt. Bind the judge to the cycle, source binding and
unit before sending. Exercise a lease loss with a changed entry in
`v122-knowledge-audit.test.ts` and check the physical send count and ledger.
For a saved add, require an absent target. Treating a tombstone as a new
entry can restore content deleted after the verdict. For an update, check
the active version captured before the original decision.

Lease loss during a send can leave no queue reason. Bind each maintenance
manifest part to its admitted logical call before dispatch. Include the delta
key because one caller can maintain multiple reviews. Reject a changed
request on takeover and retain the old ledger. The takeover case in
`v12-background-replies.test.ts` covers drift and distinct parts. Check
`v121-knowledge-conflicts.test.ts` with both stores. PostgreSQL recovery
fixtures must call `ensureSchema()` even when a sibling suite usually
creates the tables first.
Create a fresh test call inside each recovery case. Reusing the module's
60-second deadline can expire the last case before its first model decision
when earlier Git operations are slow on Windows.

## Plugin cleanup receipts

An uninstall and a cleanup sweep can both shorten a key's lifetime before
the caller saves its receipt. On a version conflict, read the winning record.
Accept only a newer confirmation for the same job, workspace, owner,
installation, revocation sequence and deadline. Preserve later cleanup progress.
See `retention-key-cutoff.test.ts` for SQLite and PostgreSQL.

## Reception and credentials

Windows can assign an HTTP server a port that Node Fetch rejects before
opening a connection. The P04 or P13 client then reports `bad port`, or the
mock provider sees no calls. Use `listenHttp` for the API, mock model and
delivery receiver. Test restricted assignments with the P13 address sequence
and keep explicit ports unchanged.

Sources: `packages/server/src/webhook-common.ts`, `bootstrap.ts`, `index.ts`,
`review-deduplicator.ts`, `github-app-token.ts`, and matching tests.

- Keep the latest pending target's configSnapshotId when replaying dedup work;
  never reuse the completed run's scheduling extras. Persist it in the versioned
  deferral envelope and restore it after restart. Routing receipts must carry the
  pin through conversion; metadata adapters load the covering receipt's snapshot
  (runtime-http, routing-admission, auto-commit-scheduler, deferral-recovery tests).
  Exit the request AsyncLocalStorage scope before kicking shared scheduler timers;
  otherwise later ticks keep that old generation for policies and concurrency.
  The bootstrap timer boundary is covered in runtime-generation.test.ts.
- Dedup identity isolates trigger/workspace and stable target; repeated PR
  commands across commits must share the intended target without collapsing
  unrelated events to `unknown`. Preserve provider-specific PR detail fetchers
  and authentication when refactoring shared comment-command translation.
- All-zero before/after push SHAs are branch create/delete events, not valid
  review ranges. Preserve the unsupported-event response for those cases.
- Await async VCS/publisher resolution. GitHub credential precedence is output
  channel token → trigger token → trigger App. Resolve issue-comment installation
  tokens before shared translation; VCS/output modules receive a token string.
  Derive GitHub API bases only for REST output, preserving host URLs for links and
  other providers. App access requires installation on the reviewed repository.
- Issue triage uses a Gitea-compatible client. Gate on event provider family
  (`gitea`/`forgejo`), not trigger kind; do not route unsupported providers through
  that client. A Forgejo trigger may arrive through the Gitea route.

## Retry boundaries

Sources: `packages/core/src/io-retry.ts`, queue config, and server trigger tests.

- Admin requeue can pin a new configuration for the same auto-commit run and
  fixed source. Keep route claims scoped to that generation, and retain exact
  matches to older stored decisions. Classifier budget exhaustion ends the
  attempt but permits a new claim under the current budget. A lost classifier
  lease still falls back to complex to avoid repeating a potentially billed call.
- Trigger retry uses `queue.retry.attempts/backoff`, separate from LLM retry.
  Preserve the upstream cause in `TriggerProcessingError`; retry only transient
  IO, never deterministic context overflow. `onCompleted` runs after final success
  or exhaustion. Reuse shared retry classification instead of adding generic loops.
- Non-idempotent output/triage POSTs cannot be retried blindly after a lost
  response. Once triage side effects start, mark failures non-retryable. Shared
  IO retry excludes HTTP 429, whose Retry-After belongs to the LLM gateway.
- A failed review leaves a coverage gap; later unrelated successful reviews do
  not resolve its files. Diagnose stored runs and actual webhook delivery ranges.
  For authorized repair use the deployment skill; stale delivery replay can create
  obsolete findings and is not a general recovery strategy.

## Knowledge job retries

- A resumed knowledge audit can enqueue an extraction trial again before the
  unit checkpoint is durable. Recomputing expiry or labels changes the payload
  under the same cycle and unit key and raises `errors.queue_key_conflict`.
  Preserve the first trial and its expiry. Keep conflict handling local to its
  single outbox entry and propagate other write failures. Exercise takeover
  after enqueue in the knowledge audit worker tests.

- Different review heads may share the same authorized CodeGraph base. A
  deduplication key based on the base and a payload containing the head
  conflict on the second review and roll back its admission. Pin only the
  authorized base in the build job. Verify both reviews commit and only one
  index is built, including an upgrade with a legacy queue row.

## Automatic commit batches

Sources: `packages/server/src/auto-commit-runtime.ts`, `auto-commit-scheduler.ts`,
bootstrap, core auto-commit stores, scheduler and real-backend conformance tests.

- Route push/P4 change-commit/SVN post-commit by event + targetKind to persistent
  receive before async/manual paths; headSha presence is not the classifier.
  Include GitLab `Push Hook`/`git_push` aliases; preserve the raw event name for
  audit/delivery identity. Share the all-zero before/after SHA guard across Git
  translators. Regression coverage: `packages/server/test/branch-filtering.test.ts`.
  Persistence failure returns retryable 503. Acceptance stores receipts/stream
  heads/wake signals; members materialize during expansion.
- Namespace provider delivery IDs by provider/event/trigger/workspace/repo/scope;
  coverage is only the fallback discriminator. P4/SVN single hooks cover only
  their named revision. Keep all callers aligned if handler signatures change.
- **Git push grouping**: carry `coverReceiptId` into assembly as
  `pushReceiptId`; multiple authors and merge commits within one delivery stay
  one unit. Coalesce only complete, continuous, uniform-author pushes across
  deliveries, cutting at delivery boundaries for the 50-member merge bound.
  The atomic store bound is 4096; larger pushes fail as a whole. Read preparation
  and execution members in bounded pages, and omit an incomplete trailing unit.
  Internal exclusion gaps fail closed; allowed continuous prefixes/tails may run.
  Branch streams have independent coverage, and queue age uses admission time,
  not commit date. Diagnose a newly accepted branch merge through receipt ranges
  before calling it expired recovery. Regression: assembly, scheduler pagination
  restart, and three-backend large-push conformance tests.
- `include_branches` lives in `packages/core/src/auto-commit-policy.ts`. Resolve
  the nearest explicit array (`[]` clears inherited filtering), and gate branched
  automatic events before `autoCommit.accept`; ignored branches create no receipt.
  Branchless P4/SVN events and PR/issue/comment flows bypass this filter. Keep the
  receive-side allowlist out of `policyVersion`; sealed receipts are not re-filtered.
- `include_target_branches` lives in `packages/core/src/pull-request-policy.ts`
  with the same layered nearest-wins semantics. It gates `pull_request` events on
  `ReviewEvent.targetBranch`, which translators must map from Gitea/GitHub
  `pull_request.base.ref`, GitLab `target_branch`, and comment-command PR-detail
  `base.ref`. Unknown target branch (enrichment failure) fails open; push, issue,
  and manual flows are never filtered. Ignored events record
  `target_branch_not_watched` and produce no run.
  Validate supplied `base.ref` as a non-empty string before the gate; malformed
  refs must not masquerade as missing data. Both allowlists match exact,
  case-sensitive names. Test provider routing, mapped workspaces, comment token
  enrichment, and absence of receipt/dedup/deferral side effects for ignored events.
- Persist and consume assembly cut, metadata retry budget and calendar floor.
  Recheck time before analysis, keep every sealed member via bounded ID lookups,
  and fence completion/checkpoint writes with a live lease. Merge complementary
  observations without erasing conflicts or earlier range evidence.
- Recovery contract (2026-09 operator decision, store schema v8): executor
  errors after the `started` checkpoint propagate as ordinary retryable
  failures. A valid `publication_pending` payload resumes per channel without
  analysis (D50/D51); legacy checkpoints without payload replay analysis.
  Remote journals must survive retries, including manual requeue. Unknown webhook
  writes and failed/missing/ambiguous remote queries cannot authorize a new POST.
  A would-be-terminal failure consumes the batch's single automatic recovery
  (`recoveryAttempt`); a second terminal failure skips the batch terminally
  and the stream keeps flowing.
  Boot reclaims leases held by the previous consumer id and requeues pre-upgrade
  dead batches; `stop()` aborts in-flight executions (`interrupted_by_shutdown`)
  so deploys never wait out a long analysis. Replays reuse the run id, and the
  run-dir `EEXIST` guard must re-enter a leftover directory whose recorded
  owner is gone (different host after a container restart, or dead pid) — a
  live same-host owner still fails closed (`review-orchestrator.ts`
  isRunDirOwnerAlive; the stale-run reaper never clears cross-host leftovers).
  Manual requeue is
  `POST /api/admin/auto-commit/batches/:id/retry` (dashboard Queue tab).
  Events `queued` is an immutable admission decision; the `queued_timeout_hours`
  sweep (default 72h) flips stale entries to the terminal `timeout` decision and
  terminally skips queued batches (`dispatch_pending`/`queued`/`retry_wait`,
  or expired/interrupted executions) past the bound, releasing their streams.
  Age counts from the member's first admission, inherited by batch `createdAt`,
  and every automatic recovery path
  guards it (`terminateStaleQueuedBatches` + the `dispatchOne` claim guard):
  boot reclaim/dead requeue, per-tick expired-lease reclaim, and the dispatch
  claim terminate over-aged batches instead of resurrecting them. Preserve
  live controllers and valid leases; expired-lease cancellation must CAS the
  observed lease token and expiration. Manual admin retry resets queue age.
  Completed receipts must retain their original decision; expired unexpanded
  receipts must never rematerialize members. Run rows flip to `timeout` through
  `onBatchTimedOut`.
  Shutdown clears both the startup timeout and the recurring timer, then waits
  for an active sweep before closing the queues or store. Clearing only the
  interval let a recently started instance touch SQLite after it had closed.
  `bootstrap.test.ts` covers shutdown before and during the startup sweep.
  Operator cancellation goes through `review-cancellation.ts`: a running batch
  persists its terminal state before aborting with `BATCH_CANCEL_REASON`
  (`skipped`/`cancelled_by_user` — never `failBatch`, which would consume the
  automatic recovery or retry); an IM request cancels via
  `cancelImReviewRequest`, whose fence bump invalidates the in-flight worker's
  later fenced writes.
  When investigating apparent cross-workspace blocking, join the receipt's
  members to current batches and compare run start/end times before changing
  scheduling. A completed batch keeps its Events admission decision. The UI
  labels it `queued at receipt` with a neutral badge; only Queue carries current
  batch state. Refresh Live (manual by default) before treating its snapshot as
  the current concurrency count (`dashboard-routes.test.ts`, browser tests).
  Dispatch and stream exceptions must log. Persist a failing stream's retry
  bound: a global timer delay alone still lets it monopolize a bounded
  same-workspace scan (`auto-commit-scheduler.test.ts` memory and SQLite
  restart cases). Pinned snapshot repair is covered by
  [config pitfalls](AGENTS.config-and-state.md).
- **Terminal persistence against an in-flight marker**: a marker shares the
  result's run id, so ordinary insert-once silently drops the terminal result.
  Use `insertReviewRunOnce(store, result, true)` to replace only active/restart
  placeholders inside the accounting transaction; never delete then insert
  separately, and preserve operator cancellation against late executor success.
  IM execution must also persist terminal outcomes. Await the restart sweep
  before starting workers. Regression: `packages/store/test/database.test.ts`,
  `packages/server/test/im-review-runtime.test.ts` and A15e query tests.
- **Bulk cancellation and expiration**: read every page before mutating the
  status-filtered set; newest-N scans miss old backlog, and offset pagination
  during deletes skips records. Match exact workspace/trigger/repo identities,
  scope explicit aliases even on wildcard bindings, and match numeric revisions
  exactly. Regression: `review-cancellation.test.ts` and auto-commit store
  conformance (more than 512 batches).
  Include execution-window deferrals; delete only the observed pending envelope
  and invalidate its timer generation. Recovery and handoff must check age under
  the saved configuration (`deferral-manager.test.ts`).
- Completed checkpoints replay local accounting only. `started` checkpoints replay
  fully; old writers may already have touched the remote. A valid
  `publication_pending` payload preserves analysis output and usage/cost while
  skipping LLM calls and confirmed channels. Fence before each channel and save
  its receipt before the next channel; abort publication on persistence failure
  or lease loss, including through the orchestrator's dispatch-error catches.
  Confirm a channel only after all its messages settle; never overwrite an
  earlier failure with a later success. Buffered/collected output is not delivery.
  Journaled checkpoint overflow must abort and retain the last durable state;
  oversized analysis cannot start remote writes. Malformed state fails closed.
  Check actual calls, multiple summaries, mixed outcomes and usage accounting in
  runtime/bootstrap/orchestrator tests. `publication-journal.ts` scopes HTTP
  operations with AsyncLocalStorage: preflight pending Git writes before list
  discovery changes create/update branches, keep message ordinals and query
  counts, preserve issue links for skipped channels, and do not serialize auth,
  recipients or directory data. Regressions: `publication-journal.test.ts`, SQLite
  restart cases in `auto-commit-runtime.test.ts`, and three-store conformance.
- Keep execution checkpoint JSON opaque to Redis Lua/cjson, which otherwise
  converts nested empty arrays to objects on every batch save. The shared
  `auto-commit-store-conformance.ts` tests check round trips through lease recovery
  against memory, SQLite and real Redis, including nested empty objects/arrays.
- Manual BullMQ polling with `getNextJob` needs a stalled-job scan on consumers
  and lock renewal until each active job settles. Without the scan, an expired
  claim stays active after a crash. Without renewal, a long job can be picked up
  again while it is still running. Settle with the original token so a stale
  result cannot overwrite a newer claim. The Redis case of
  `im-queue-process.test.ts` covers forced process exit after the claim and a
  job running longer than its initial lock. [BullMQ manual processing](https://docs.bullmq.io/patterns/manually-fetching-jobs)
- When routing receipts cross Redis Lua/cjson, an empty array round-trips as an
  empty object. Normalize only declared array fields at the read boundary;
  preserve null (unresolved) versus [] (resolved without scopes). Exercise
  duplicate intake, retry, completion and immutable replay against real Redis
  with `auto-commit-store-conformance.ts`, not only an in-memory Redis mock.
- Scheduler Git adapters need per-workspace clone roots matching the run layout,
  `alwaysFetch: true`, and a fresh `tokenProvider`. Cache keys include workspaceId;
  never clone into runtime cwd `/app`. Bootstrap tests with a real local bare
  remote must cover later heads and distinct clones for two workspaces.
- A scan that awaits analysis serializes unrelated workspaces even with higher
  configured limits. Share `ExecutionConcurrency` across batches, queue workers
  and direct trigger attempts; claim past busy workspaces before bounding the
  candidate page. Read live limits outside pinned generations. Track detached
  preparation/execution promises and drain them before closing stores; backoff
  holds no permit. Recheck windows after admission. Cover a blocked P4 run plus
  GitHub manual Retry, shared worker limits and runtime limit changes
  (`auto-commit-scheduler.test.ts`, `queue-worker.test.ts`,
  `execution-concurrency.test.ts`, `execution-window.test.ts`).

## PR windows and deferrals

Sources: bootstrap, `packages/server/src/deferral-manager.ts`, server tests, and
architecture §3.1.1.

- Every entry point checks planned time and actual attempt start, including
  retries and clock/process pauses. PR/MR schedule takes precedence over resolved
  auto-commit schedule. Keep decision logs and Events records.
- Database-mode acceptance waits for the durable pin and deferred write before
  returning 202. Dedup replay reads its execution window in the pending task's
  generation, not the completing run's async scope (runtime-http and
  deferral-recovery tests). A store failure retains the task pin for retry.
- Persist outside-window arrivals without acquiring/releasing an active run's
  dedup key. Test production deduplicator and deferral manager together.
- Claim before handoff; delete only the claimed row after successful scheduling.
  Preserve a re-deferred pending replacement, retain rows on transient reads or
  failed handoff, arm stored deadlines, and consult latest memory fallback after
  failed upserts. Reset claims on startup.
- Track async resume handlers through acknowledgment or release, and drain them
  before closing the store. A rejection must release the claim and retain a
  memory-only target for retry. Do not await a handler inside the serialized
  store queue: it may await `defer()` on that queue. Re-deferred replacements
  must survive acknowledgment (`deferral-manager.ts` and
  `deferral-recovery.test.ts`).
- History cleanup follows `storage.retention.recent_runs|events|queue` and must
  preserve accounting and deduplication facts, live work and retry state.
  Never delete old run IDs solely to cap Recent Runs: checkpoint replay would
  count them again. Use `history_pruned` plus indexed history queries; verify
  Overview/Projects/Providers and daily rollups before and after cleanup on real
  SQLite/PostgreSQL (`store/test/history-retention.test.ts`). Test terminal-only
  Queue cleanup and duplicate receipts in the three-backend conformance suite.
- Receipt-time Events are separate from run rollups. Deferrals provide
  single-process restart recovery, not distributed
  leases or a post-start durable retry queue; without the configured store,
  restart persistence is unavailable.
