---
title: CLI commands
description: Reference for every aicr CLI subcommand and flag.
---

The `aicr` CLI (built from `packages/cli`) is the entry point for serving,
one-shot reviews, eval, replay, memory inspection, and template linting. Build
it first with `pnpm build`, then invoke via Node:

```bash
node packages/cli/dist/index.js <command> [options]
```

On Linux/CI where `pnpm` runs directly, the same binary is invoked the same
way. Show help at any time with `--help` / `-h`.

## Commands

| Command | Purpose |
| --- | --- |
| [`serve`](#serve) | Start the webhook server |
| [`review`](#review) | Run a code review (prompt prep or full dry-run) |
| [`session`](#session) | Inspect and fork a local Pi session |
| [`eval`](#eval) | Run evaluation benchmarks against the configured LLM |
| [`replay`](#replay) | Replay a stored review run scaffold |
| [`memory`](#memory) | Inspect or clear workspace memory |
| [`migrate`](#migrate) | Inspect or apply the schema migration ledger |
| [`lint`](#lint) | Validate templates or config scaffold |
| [`doctor`](#doctor) | Print environment diagnostics |
| `help` | Show the help message |

## Global options

| Flag | Description |
| --- | --- |
| `--config <path>` | Path to config YAML file |
| `--workspace <id>` | Workspace ID |
| `--help`, `-h` | Show the help message |
| `--version`, `-v` | Show version |

## serve

Use `--trusted-ci <file>` to read a host-owned snapshot at specialist execution time. Relative paths start at the launch directory. Mount the file read-only outside the reviewed repository and restrict updates to the trusted CI publisher. See the [quality dashboard](/en/start/dashboard/).

Start the HTTP server that receives webhooks and trigger events.

```bash
node packages/cli/dist/index.js serve \
  --config example/config.yaml \
  --port 8080
```

| Flag | Description |
| --- | --- |
| `--port <number>` | HTTP listen port (default: `server.port` from config, else 8080) |
| `--base-prompt <path>` | Base system prompt file (default `prompts/system/code-reviewer.system.md`) |

The server exposes `/healthz`, `/readyz`, `/metrics`, `/dashboard`,
`/api/admin/*`, `/webhooks/*`, and `/triggers/*`. See [Authentication &
secrets](/en/configuration/authentication/) for how each route is protected.

On a catchable SIGTERM or SIGINT, `serve` stops ingress and claims, waits for
accepted requests, reviews, publication and final persistence, then closes its
stores and queue connections. Wait for `AICR server drained and closed.` and
process exit before migrating. A failed drain exits the command with code 1 and
does not authorize migration while the process is still alive. Forced termination
(including Windows process termination) does not provide graceful-drain evidence.

## review

Run a single review without the long-running server. With `--dry-run` it
prepares and runs the review but skips all output channels.
After a dry run, the command closes its local server resources before exiting.

```bash
node packages/cli/dist/index.js review \
  --config example/config.yaml \
  --repo "my-org/my-repo" \
  --provider gitea \
  --source-root . \
  --dry-run
```

| Flag | Description |
| --- | --- |
| `--repo <ref>` | Repository reference (owner/repo) |
| `--provider <name>` | Trigger provider kind from the config schema |
| `--trigger <name>` | Trigger name |
| `--reason <text>` | Review reason |
| `--source-root <path>` | Source root directory |
| `--base-prompt <path>` | Path to base system prompt template |
| `--changed-file <path>` | Changed file (repeatable) |
| `--base-sha <sha>` | Base revision SHA |
| `--head-sha <sha>` | Head revision SHA |
| `--url <url>` | PR / MR / commit URL |
| `--author-username <u>` | Author username |
| `--author-email <e>` | Author email |
| `--author-display-name <n>` | Author display name |
| `--operator-override <kv>` | Operator override (repeatable) |
| `--memory-hint <text>` | Memory hint passed to the review (repeatable) |
| `--task-context <text>` | Extra task context |
| `--dry-run` | Run without publishing to output channels |
| `--max-prompt-tokens <n>` | Maximum prompt token budget |

## session

Inspect the IDs and parent links of a local Pi session through its committed leaf.

```sh
aicr session tree --session-file /path/to/session.jsonl --session-leaf abcd1234
```

Create a separate session from a committed branch. `--from-leaf` chooses the
branch to copy. When omitted, the command copies the committed leaf. Set the
destination directory with `--session-output`.

```sh
aicr session fork --session-file /path/to/session.jsonl --session-leaf abcd1234 \
  --from-leaf aa112233 --workspace payments --repo acme/app --head-sha "$HEAD_SHA" \
  --session-output ./session-forks
```

The command returns `sessionFile` and `sessionLeaf`. Supply them to `aicr review
--dry-run` using `--session-file` and `--session-leaf`. Use the built-in Agent and
the same workspace, repository and exact revision. The continuation starts from
the selected branch and bills its own model requests.

## eval

Run evaluation fixtures with the built-in v2 agent. Each run uses the supplied
diff and executes as a dry run. CI uses `--validate-only` to check fixture
shape and expected findings without calling a model.

```bash
# Validate fixtures only (no LLM, no config secrets needed)
node packages/cli/dist/index.js eval --validate-only

# Full benchmark run (loads config + LLM; needs AICR_LLM_API_KEY etc.)
node packages/cli/dist/index.js eval --eval-dir eval/
```

| Flag | Description |
| --- | --- |
| `--eval-dir <path>` | Directory containing eval JSON fixtures |
| `--verify-candidates <n>` | Check findings after scoring, with a total limit of 1 to 100 extra model requests |
| `--quality-sources <file>` | Verify local Git objects and complete patches for a manifest or pilot |
| `--feedback-holdout <file>` | Print message fingerprints and skip flags offline |
| `--feedback-pilot <file>` | Use with the previous option to compare rule, light and strong captures |
| `--quality-manifest` | Print fixture IDs and fingerprints for a quality pilot |
| `--quality-pilot <file>` | Compare three adjudicated runs on identical fixtures offline |
| `--base-prompt <path>` | Path to base system prompt template |
| `--routing-captures <file>` | Compare previously recorded routing runs with the fixed fixture expectations |
| `--validate-only` | Validate fixtures without loading config or LLM |

`--routing-captures` runs offline. Give each fixture a `routing` object with its
`workspace`, `requiredTier`, and `replayable` flag. The captures file contains
`rubricVersion` and `results`. Each result supplies `exampleId`, a SHA-256
`sourceFingerprint` of `JSON.stringify([id, changedFiles, diff])`, and any
recorded `assigned`, `assessed`, and `reviews` values. Review roles are
`simple`, `complex`, and `routed`. A review records `modelIdentity`, `status`,
`problems`, and any available `requests`, `costUsd`, or `durationMs`. The
report shows separate routing and reference scores, comparable quality outcomes,
and evidence coverage for each workspace and the full set.

Run `aicr eval --verify-candidates 8` to see which matches a filter would lose. This optional pass uses the model chain for workspace `eval`. Retries and fallback models share the eight requests. Use models authorized to receive the patches and findings. Omit this flag with `--validate-only` or `--routing-captures`.

From the source tree, run `aicr eval --eval-dir eval/quality/cases --quality-manifest` to check fingerprints, then `aicr eval --eval-dir eval/quality/cases --quality-pilot eval/quality/pilot.json`. Neither command calls a model. Synthetic captures compare the primary review, added verification and added specialist discovery. Check high-risk losses, costs, p95 and `blockers`. A successful run never enables filtering.

The manifest also lists a patch digest independent of sample names. The scorer rejects repeated patches. To register a holdout, add `holdout.calibration` entries with `project`, `family` and `patch`. Each `holdout.samples` entry also needs `exampleId`, full Git `base` and `head` IDs and a list of pseudonymous `reviewers`. Keep projects, families and patches separate across sets. Missing registration or fewer than two reviewers on a high-risk change adds the `holdout` blocker. Compare `losses.completed` with `losses.interrupted` to separate lost hits in completed reviews from missing results. These counts alone cannot establish why a finding disappeared.

In `verification.results`, zero-based `sample` and `candidate` indices follow fixture and finding order. The verifier sees only patch evidence and one claim. It evaluates the defect and the proposed fix separately. The simulation removes refuted and pre-existing findings and exact duplicates with a confirmed target. It keeps uncertain findings, invalid anchors, sensitive or oversized inputs, timeouts and over-budget cases. Inspect `verification.lostMatches` and compare `verification.simulatedQuality` with the original `quality`. The original score and exit code stay unchanged.

Fixtures live under `eval/*.json`. The root CI pipeline runs
`pnpm eval:validate` (= `eval --validate-only`) on every change.

Before loading a model, the CLI checks that each file in a unified patch appears in `changedFiles`, that old and new hunk lengths match the patch, and that each expected range fits in one hunk. Use the old revision for deleted files and the new revision otherwise. Legacy plain text fixtures still work. Validation errors identify the file and JSON path.

Ordinary evaluation pairs findings with expectations one to one. Duplicate reports count as unexpected. A single report cannot satisfy two expectations. Set `expectedSkip` to `true` to require a nonempty skip reason, or `false` to forbid skipping. Omit it to leave skipping unchecked. A mismatch appears in `skipMismatch`.

The `quality` object reports matches, expected counts, strict recall and `highOrCriticalRecall`. A zero denominator yields `null`. Review unmatched findings separately before treating them as false positives.

### Fixed sources and feedback comparison

Use the same `--quality-sources` file for manifest generation and pilot replay. Each JSON array entry contains `exampleId`, `project`, `repository`, `base` and `head`. Supply a local checkout relative to that file and full commit IDs. Fingerprints now include both Git trees. Collect fresh results and inspect `verifiedSources`, `filtering.audit` and both lists of blockers. Attributing a lost finding to filtering requires the original candidate snapshot.

Run `aicr eval --feedback-holdout eval/feedback/holdout.json` separately. Pair the rows by fingerprint and add `--feedback-pilot captures.json` to compare classification, evidence, target errors, changes in human decisions, cost and time saved per hundred eligible messages. Both feedback commands work offline. Use `null` for unknown costs or time. Keep these commands separate from code fixtures and candidate verification.

## replay

Replay a stored review run scaffold — useful for reproducing a past run from
its captured inputs without re-fetching from VCS.

```bash
node packages/cli/dist/index.js replay \
  --config example/config.yaml \
  --run-id <id>
```

| Flag | Description |
| --- | --- |
| `--run-id <id>` | Run ID to replay |
| `--workspace <id>` | Workspace the run belongs to (default `default`) |
| `--source-root <path>` | Source root directory |

## memory

Inspect or clear workspace reflection/memory scaffolds. Memory is scoped per
workspace; clearing does not cross workspace boundaries.

```bash
# Show memory for a workspace
node packages/cli/dist/index.js memory --workspace <id>

# Include full file contents
node packages/cli/dist/index.js memory --workspace <id> --all

# Clear a specific scope (e.g. false-positives)
node packages/cli/dist/index.js memory clear --workspace <id> --scope false-positives
```

| Flag | Description |
| --- | --- |
| `--workspace <id>` | Workspace ID |
| `--scope <scope>` | Memory clear scope (`false-positives`, `recurring-issues`, etc.) |
| `--all` | Include full file contents in `memory show` |

`memory` subcommands: `show` (default), `clear`.

## migrate

Inspect or apply the schema migration ledger of the deployment database
(`storage.database`) without starting the server. The command runs the same
migration runner the server uses at startup; `storage.database.migrate`
controls the startup behavior (`auto` / `verify`).

```bash
node packages/cli/dist/index.js migrate --check   --config example/config.yaml
```

| Flag | Description |
| --- | --- |
| `--status` | Read-only ledger report (JSON). Exit 0. |
| `--check` | Read-only gate. Exit 0 when clean, 1 when migrations are pending, 2 on checksum drift or a newer unknown schema. |
| `--apply` | Apply pending migrations. Exit 0 on success; 2 when the ledger is unsafe (drift / newer schema). |

Exactly one of `--status`, `--check`, `--apply` is required. `--status` and
`--check` never create or modify the database file. Checksum drift and
unknown newer schemas are never auto-repaired (exit 2). Both `sqlite` and
`postgres` report and upgrade the `config` and `store` namespaces. A clean
config ledger alone is insufficient. SQLite relative paths resolve from the
command working directory; `--apply` creates missing parent directories.
PostgreSQL uses `postgres.url_env`, with `postgres.url` as a fallback.
Connection failures also exit 2. Status/check do not create schemas or tables.

## lint

Validate templates or the config scaffold. Render a single template against a
sample context to catch template errors before deploying.

```bash
node packages/cli/dist/index.js lint \
  --template path/to/template.hbs \
  --template-kind summary
```

| Flag | Description |
| --- | --- |
| `--template <path>` | Template file to render and validate |
| `--template-kind <kind>` | Template kind: `summary` or `problem` |
| `--channel-kind <kind>` | Output channel kind for lint sample context |

## doctor

Print environment diagnostics as JSON: the current working directory, the Node
version, and the resolved config path. Useful first step when troubleshooting a
deployment.

```bash
node packages/cli/dist/index.js doctor --config example/config.yaml
```

`doctor` takes only the global `--config` flag.
