---
title: CLI commands
description: Reference for every plugin-platform aicr CLI subcommand and option flag.
---

The `aicr` CLI (built from `packages/cli`) is the single entry point for running
the plugin-platform server, local diff reviews, evaluation validation, schema
initialization, offline legacy archive import, and diagnostics. Build first with
`pnpm build`, then run via Node:

```bash
node packages/cli/dist/index.js <command> [options]
```

Show usage at any time with `--help` / `-h`.

## Commands

| Command | Purpose |
| --- | --- |
| [`serve`](#serve) | Start the plugin-platform HTTP host and admin control plane |
| [`review`](#review) | Run a local repository diff inspection or dry-run review |
| [`eval`](#eval) | Validate eval fixtures or compare offline captures |
| [`lint`](#lint) | Validate plugin-platform YAML config or template syntax |
| [`inspect-plugin`](#inspect-plugin) | Read a plugin manifest and compute its package digest |
| [`doctor`](#doctor) | Print runtime, tool, and configuration diagnostics |
| [`import-legacy`](#import-legacy) | Preview or selectively import from an offline legacy archive |
| [`export-blobs`](#export-blobs) | Prepare filesystem objects for an offline rollback to v1.2.9 |
| [`migrate`](#migrate) | Inspect or initialize the `platform-v1` SQLite schema |
| [`replay`](#replay) | Inspect a stored review execution timeline |
| [`memory`](#memory) | Inspect LLM Wiki knowledge entries for a workspace |
| [`session`](#session) | Inspect a local Pi JSONL session file |
| `help` | Show the help message |

## Global options

| Flag | Description |
| --- | --- |
| `--config <path>` | Path to plugin-platform YAML config file |
| `--data-dir <path>` | Platform state and blob storage directory |
| `--workspace <id>` | Workspace ID (default: `default`) |
| `--json` | Output structured JSON |
| `--help`, `-h` | Show the help message |

## serve

Start the thin plugin-platform HTTP host. External webhook, IM callback, and VCS
hook routes are mounted dynamically from enabled plugins through `PluginHost`.

```bash
node packages/cli/dist/index.js serve \
  --config example/config.yaml \
  --data-dir build/tmp/plugin-platform-data \
  --host 127.0.0.1 \
  --port 8080
```

| Flag | Description |
| --- | --- |
| `--host <address>` | HTTP bind host (default: `127.0.0.1`) |
| `--port <number>` | HTTP listen port (default: `8080`) |
| `--model-base-url <url>` | OpenAI-compatible model endpoint URL |
| `--admin-token <token>` | Admin API bearer token (or `AICR_PLATFORM_ADMIN_TOKEN`) |
| `--api-token <token>` | Machine API bearer token (or `AICR_PLATFORM_API_TOKEN`) |

On SIGTERM or SIGINT, `serve` stops new intake, drains in-flight requests and
background sweeps, and closes storage before printing
`AICR server drained and closed.`.

For `POST /api/reviews` on the plugin platform, supply `intent.sourceEventId`
or use the `Idempotency-Key` header when that field is absent. Keep the same key
and payload when retrying a submission. AICR returns the previous review even
if the Git branch was deleted. Reusing a key with a different request returns
409. Tokens with submission permission only receive a receipt on replay.

## review

Inspect a local Git revision range with secret scrubbing and CJK-aware token
estimation without sending external deliveries.

```bash
node packages/cli/dist/index.js review \
  --source-root . \
  --base-sha HEAD~1 \
  --head-sha HEAD \
  --dry-run
```

| Flag | Description |
| --- | --- |
| `--source-root <path>` | Local repository root directory |
| `--base-sha <sha>` | Base revision SHA |
| `--head-sha <sha>` | Head revision SHA |
| `--dry-run` | Run inspection without external delivery |

## eval

Validate JSON evaluation fixtures or compare offline routing and quality pilot
captures without invoking live models.

```bash
node packages/cli/dist/index.js eval --validate-only
```

| Flag | Description |
| --- | --- |
| `--eval-dir <path>` | Directory containing eval JSON fixtures (default: `eval`) |
| `--validate-only` | Validate eval JSON fixtures without calling models |
| `--quality-pilot <file>` | Compare adjudicated quality pilot captures offline |
| `--quality-manifest` | List fixture fingerprints for a quality pilot |
| `--routing-captures <f>` | Compare recorded routing captures against eval fixtures |

## lint

Validate a plugin-platform YAML config against `pluginPlatformConfigSchema` or
check single-pass template rendering.

```bash
node packages/cli/dist/index.js lint --config example/config.yaml
```

| Flag | Description |
| --- | --- |
| `--template <path>` | Template file to validate with safe single-pass rendering |

## inspect-plugin

Read the manifest and compute the full content digest of a plugin package directory without importing its code.

```bash
aicr inspect-plugin ./unpacked-plugin
```

The JSON output contains the manifest and a `sha256:` digest for the deployment lockfile. See [approved plugin packages](/en/development/#loading-an-administrator-approved-plugin-package) for installation.

## doctor

Print Node runtime metadata, `platform-v1` schema status, VCS and search binary
availability (`git`, `svn`, `p4`, `tgrep`, `rg`), and optional config validation.

```bash
node packages/cli/dist/index.js doctor --config example/config.yaml
```

## import-legacy

Offline-only subcommand that dynamically loads `@aicr/runtime/migration` to
verify SHA-256 archive integrity and preview or apply selective read-only import
into a workspace. Online `serve` processes never load the migration module.

```bash
node packages/cli/dist/index.js import-legacy \
  --archive ./legacy-archive \
  --data-dir ./data \
  --workspace payments \
  --preview

node packages/cli/dist/index.js import-legacy \
  --archive ./legacy-archive --data-dir ./data --workspace payments --apply

node packages/cli/dist/index.js import-legacy \
  --data-dir ./data --workspace payments --list
```

| Flag | Description |
| --- | --- |
| `--archive <path>` | Path to the offline legacy archive directory |
| `--data-dir <path>` | SQLite data directory. Defaults to `build/tmp/plugin-platform-data`. |
| `--workspace <id>` | Import only the matching legacy workspace into the same ID. Defaults to `default`. |
| `--preview` | Preview selective import without writing state |
| `--apply` | Execute verified selective import |
| `--list` | Read up to 100 saved records without opening the archive. |
| `--cursor <key>` | Continue `--list` using the previous page’s `next` value. |

Check the preview before applying. Each workspace deduplicates by archive ID,
source ID and version. A single transaction writes knowledge and review history
to `legacy_import_entries` in `platform.sqlite`. Knowledge without a source
citation stays `pending_verification`. The records are for offline queries only.
Import leaves the live Wiki, jobs and delivery queue unchanged.

## export-blobs

Stop all writers before using this command on the standard filesystem store.
The required `--data-dir` is the parent of `blobs`. The default preview validates
readable objects and reports counts and byte estimates. With `--apply`, it
publishes a separate `blobs/objects-v1.2.9` directory and refuses to overwrite
an existing export. It leaves the active directory, keys and deletion ledger
in place. See [upgrade and rollback](/en/deployment/operations/#upgrade-and-rollback)
for the disk requirements and directory switch.

```bash
node packages/cli/dist/index.js export-blobs --data-dir ./data --preview
node packages/cli/dist/index.js export-blobs --data-dir ./data --apply
```

## migrate

Inspect or initialize the `platform-v1` SQLite database schema under `--data-dir`.

```bash
node packages/cli/dist/index.js migrate --apply --data-dir ./data
```

| Flag | Description |
| --- | --- |
| `--status` | Report current platform schema status |
| `--check` | Fail with exit code 1 if the database is uninitialized |
| `--apply` | Initialize the `platform-v1` SQLite schema |

## replay

Read the stored execution timeline for a completed or active review run from the
local platform database.

```bash
node packages/cli/dist/index.js replay --run-id run-123 --data-dir ./data
```

| Flag | Description |
| --- | --- |
| `--run-id <id>` | Review run ID to inspect |

## memory

List persisted LLM Wiki knowledge entries scoped to `--workspace`.

```bash
node packages/cli/dist/index.js memory --workspace payments --data-dir ./data
```

## session

Inspect entries in a local Pi JSONL session file.

```bash
node packages/cli/dist/index.js session --session-file ./session.jsonl
```

| Flag | Description |
| --- | --- |
| `--session-file <path>` | Local Pi JSONL session file path |
