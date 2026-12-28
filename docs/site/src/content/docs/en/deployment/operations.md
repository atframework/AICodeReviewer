---
title: Operations and Security
description: Admin dashboard and metrics, admin auth, the secret scrubber, sandbox security model, socket risk, backup, and upgrade / rollback.
---

This page covers day-2 operations for a running AICR deployment: the
admin dashboard and Prometheus metrics endpoint, admin authentication,
the secret scrubber, the sandbox security model, the Podman/Docker socket
threat model, backups, and upgrade / rollback.

## Admin dashboard

Open `/` or `/admin`. Use the [Admin dashboard and review details](/en/start/dashboard/) to inspect reviews, check budgets and manage configuration.

| Route | Method | Purpose |
| --- | --- | --- |
| `/admin` and `/` | GET | Show the sign-in page or the authorized dashboard |
| `/api/admin/login` | POST | Validate a username and password, return session details and set the session cookie |
| `/api/admin/session` | GET | Check the account, permissions and expiry |
| `/api/admin/overview` | GET | Review workspace activity, health and budget usage |

### Admin auth

Set `AICR_ADMIN_USERNAME` and either `AICR_ADMIN_PASSWORD_HASH` (preferred) or `AICR_ADMIN_PASSWORD` in the service environment. For scripts, configure a separate `AICR_PLATFORM_ADMIN_TOKEN` and send it as an Admin API bearer token. See [Authentication & secrets](/en/configuration/authentication/).

The default cookie session lifetime is `28800` seconds (8 hours). Set `plugin_platform.admin.session_ttl_seconds` to an integer from `60` to `2592000`. If the whole `plugin_platform.admin` section is absent, the server checks `AICR_ADMIN_SESSION_TTL_SECONDS` before using the default.

### Config secret sealing

When deploying configuration with sealed credentials, provide the same `AICR_CONFIG_SECRETS_KEY` to every replica. Back up the key separately and retain the matching key for each restorable revision. A different key cannot decrypt a previous snapshot. Keep credentials out of command arguments, logs and source control.

## CodeGraph storage alerts

If Admin shows `codegraph_storage_low`, open the workspace's retry queue. Check available space and free inodes on the data volume. The worker budgets for source staging, a new index and its journal using the previous index size when available. It leaves 10% of the volume free, up to 8 GiB. This estimate cannot guarantee the size of a first build or account for concurrent writers.

Reviews continue and existing indexes stay available. Waiting jobs recheck capacity every 30 minutes without using up their retry allowance. A build that times out records `errors.codegraph_build_timeout` and counts toward the six-attempt limit.

## Prometheus metrics

The server exposes a Prometheus-compatible `/metrics` endpoint. Scrape it from
your existing Prometheus/Grafana stack alongside `/healthz` for liveness.

`aicr_knowledge_backend_queries_total` counts dispatched knowledge searches.
`aicr_knowledge_backend_query_duration_seconds` measures their elapsed time.
Filter by `backend`, `purpose` and `status` to compare Wiki and CodeGraph
across formal reviews, comparisons and temporary knowledge. The overall
`aicr_knowledge_retrieval_duration_seconds` still measures the full retrieval
step, including the effect of parallel queries.

When CodeGraph is enabled, reviews in the same repository and permission scope can share a build for the same base revision. Each review still has its own job. The worker checks authorization again before reading the source and publishing the index. For `codegraph_binding_changed`, verify workspace access, the repository binding and the active knowledge backends before considering a retry.

`aicr_tgrep_snapshot_lookups_total` separates snapshot reuse (`hit`), rebuilds (`miss`), lookup errors, and bypasses. Calculate the cache hit rate as hits divided by hits plus misses over the same window. The `aicr_tgrep_build_duration_seconds` and `aicr_tgrep_snapshot_wait_duration_seconds` histograms report build and wait times. Tool calls executed in the server process also report `aicr_tgrep_queries_total`, `aicr_tgrep_query_duration_seconds`, and `aicr_tgrep_queries_truncated_total`. These metrics accumulate per process.

After a successful inventory, `aicr_tgrep_cache_bytes` reports logical bytes for checkout, index, and residual data. It counts each hard-linked file once across the roots sampled by the server. `aicr_tgrep_cache_sample_timestamp_seconds` identifies the recorded sample. A cap/timeout can instead produce a partial sample: `aicr_tgrep_cache_inventory_complete` is `0`, bytes use `accounting="logical_unique_partial"`, and snapshots use `accounting="partial"`. Inventory errors are logged separately from cache sweep failures.

If a temporary file lock blocks publication of a shared cache identity, the server attempts the atomic rename up to four times. When a replica has already published the identity for the workspace, the server uses it. If publication keeps failing, the review falls back to plain search and logs the cache error.

## Store (SQLite / PostgreSQL)

The plugin platform uses SQLite by default. The database is `platform.sqlite`
under `--data-dir`. To use PostgreSQL, configure the transaction store in
the plugin platform settings.

```yaml
plugin_platform:
  # Configuration format version
  schema_version: '1.0.0'
  # Transaction store for reviews and job queues
  storage:
    # Backend used for transactions
    backend: postgres
    # Environment variable holding the PostgreSQL connection string
    connection_env: AICR_DATABASE_URL
```

The server reads the connection string from the service environment. At startup, it takes a PostgreSQL transaction lock and creates missing platform tables and indexes. The database role needs permission to perform that initialization. A connection or schema error stops startup. Test upgrades on a restored copy first. Creating missing objects does not upgrade incompatible existing columns.

Changing the backend leaves the contents of `platform.sqlite` behind. Before switching:

1. Pause incoming events, drain queued reviews, deliveries and background jobs, then stop all writers. Reconcile outstanding receipts.
2. Back up the transaction store, configuration, content and keys together. Keep the original SQLite database available for rollback.
3. For continuity, verify the offline transfer of the state, configuration generations, jobs and deduplication records to the target store. If there is no tested transfer plan, keep the existing backend or plan a fresh start with an explicit event boundary.
4. Start one replica. Check its active generation, review history, queue and access to the shared content before resuming ingress and starting the other replicas.

The local `aicr migrate` command only inspects or initializes SQLite. See [Storage](/en/configuration/storage/).

## Secret scrubber

AICR scrubs known secrets at four boundaries before persisting or emitting
content:

| Boundary | What is scrubbed |
| --- | --- |
| Prompt | The instruction payload handed to the agent |
| Log | Anything written to the application log |
| Template | Rendered output-channel templates |
| Output | Final published reports (PR comments, Feishu cards, etc.) |

:::note[Defense-in-depth, not least-exposure]
The scrubber is **defense-in-depth**, not a substitute for least exposure.
Keep practicing least privilege regardless:

- Read-only, scoped outbound tokens per VCS provider.
- A dedicated, scoped P4/SVN service account.
- LLM keys scoped to only the models AICR uses.

The scrubber catches accidental leakage; it cannot undo a secret that was
deliberately placed into a prompt or committed into a reviewed file.
:::

## Sandbox security model

Every agent run can be isolated in a sandbox container. The security model
holds across the `native`, `docker`, `docker_socket`, and `podman` backends:

- **Command allowlist.** The container command is checked against
  `ALLOWED_COMMANDS` before any container engine is invoked. Unknown commands
  fail preflight.
- **Read-only `source/`.** Source is mounted read-only at `/workspace/source`.
  The agent cannot modify the code under review.
- **Isolated cwd.** `agent/` and `tmp/` are the only writable workspace mounts;
  the working directory is scoped per run.
- **Env file outside mounts.** Temporary `--env-file` files are created
  **outside** the mounted workspace directories and deleted after the run, so a
  compromised agent cannot read sibling run secrets from the workspace tree.
- **Timeout cleanup.** `agent.timeout_seconds` triggers a whole-process-tree
  kill — the agent binary and its worker subprocesses — so runs cannot overrun
  by leaving orphaned workers behind. See
  [Docker deployment](/en/deployment/docker/#agent-timeout-and-process-cleanup).

## Podman / Docker socket risk

The nested container sandbox (see [Docker](/en/deployment/docker/) and
[Podman](/en/deployment/podman/)) requires mounting the host Podman or Docker
socket into the AICR container. **That socket is full, root-equivalent access
to the host container engine** — whoever can talk to it can start containers and
run arbitrary code as the host user that owns it.

Only enable a nested container sandbox on a host you fully control, and prefer
the rootless user-level Podman socket (`/run/user/$UID/podman/podman.sock`)
over the system Docker socket when possible.

## Data directory backup

Verify the actual mounts before taking a backup. If you use PostgreSQL, take a consistent database backup in addition to these volumes. Restore the matching content, configuration and keys with that backup.

| Volume | Container path | What it holds |
| --- | --- | --- |
| `aicr-data` | `/app/data` | Content blobs, indexes and, on SQLite, `platform.sqlite` with the review and queue state |
| `aicr-workspaces` | `/app/workspaces` | Cloned repo / checkout caches |
| `aicr-logs` | `/app/logs` | Application log files |

A minimal offline backup:

```bash
docker run --rm -v aicr-data:/data -v "$PWD/backup:/backup" alpine \
  tar czf /backup/aicr-data-$(date +%F).tgz -C /data .
```

`config.yaml` and `.env` live on the host (typically under `example/`) — back
those up separately. They are not part of the named volumes.

:::tip[Restore order]
Stop all writers. Restore the volumes and the database to a consistent point before starting the service.
:::

## Upgrade and rollback

Because `config.yaml` and `.env` are **volume-mounted** (not baked into the
image), there are two upgrade lanes:

| Change type | Procedure |
| --- | --- |
| **Config-only** (LLM model, triggers, outputs, workspace additions, label rules, etc.) | Edit `config.yaml` and/or `.env`, then restart the container. No rebuild needed. |
| **Code change** (new AICR release, Dockerfile / tool-list change) | `docker build -t aicodereviewer -f deploy/Dockerfile .` then restart the container. |

Restart for config-only changes:

```bash
docker restart aicr
```

Keep a compatible image and a consistent backup. Check the database, report
format, configuration and object format separately before rolling back.
The standard image embeds its filesystem reader. Prefer v1.2.10 or later for
volumes that contain compressed objects.

If the target is v1.2.9 and the other formats are compatible, use the current
image's [offline export](/en/reference/cli/#export-blobs) before switching.

1. Drain the queue, stop every writer and take a consistent backup. Mount
   the current data volume at `/app/data`. Run
   `docker run --rm -v aicr-data:/app/data "$CURRENT_IMAGE" export-blobs --data-dir /app/data --preview`
   with your actual volume name and current image tag.
2. If `compressed` is zero, skip the export. Otherwise allow for
   `expandedBytes` plus metadata, directories and free inodes. Unchanged files
   use hard links where possible. Reserve `unchangedBytes` too if the volume
   requires copies. Replace `--preview` with `--apply`. The command omits
   deleted, revoked and expired objects. A corrupt object or missing live key
   stops publication.
3. With writers still stopped, rename `blobs/objects` to an unused backup
   name and `blobs/objects-v1.2.9` to `blobs/objects`. Keep the current
   `keys` and `deletion-ledger`. Verify a replay on an isolated copy before
   starting the old image. If the switch fails before any writes, restore the
   original directory name.
4. Once a writer resumes, every inactive tree is stale. Never switch back to
   it. The current image can read both formats. Retire the obsolete tree
   according to the backup and deletion policy.

## Podman release retention

For deployments using `deploy.sh`, Podman overlay storage, SQLite and a
Quadlet service, run retention as a separate, post-verification step. It
requires Python 3 and `flock` on the host. Verify the public endpoint,
configuration and business behavior first. Keep the version tags and test
the two rollback paths, including object format compatibility.

Run from the deployment root with the same `AICR_*` settings as the rollout.
The first command only previews the plan. Supply the verified release ID and
the reviewed `planId` to apply it.

```bash
bash deploy.sh retain
bash deploy.sh retain --verified-release "$RELEASE_ID" --plan-id "$PLAN_ID" --apply
```

Check `keep`, `rollbackBackups`, `removeDirectories`, `removeImages` and
`skipped`. The script keeps the active release and the two newest verified
historical releases with complete backup sets. It rechecks local health,
readiness, container mounts, image references and file identities. A changed
plan needs a new preview. It leaves unrecognized directories, nonempty
staging data, containers, volumes and shared images alone. It removes only
the listed image IDs with [Podman’s `--no-prune` option](https://docs.podman.io/en/v5.4.2/markdown/podman-rmi.1.html#no-prune).
Record the actual retained versions and `freeDelta`, the change in free
bytes on the deployment filesystem. Other writes can affect that measurement.
