# Shell and Runtime Tooling Sources

Read the section for the tool being changed. Image versions and binary names
come from the [Dockerfile](../../../deploy/Dockerfile). Probe developer hosts separately.

## Modern CLI tool availability and release artifacts

- Sources:
  - Debian package metadata in the image's configured suite and components (`apt-cache policy` and `apt-cache show`)
  - <https://package.perforce.com/apt/ubuntu/dists/> (directory listing)
  - GitHub Releases API `repos/<owner>/<repo>/releases/latest` for `bootandy/dust`, `XAMPPRocky/tokei`, `ducaale/xh`, `mr-karan/doggo`, `01mf02/jaq`, `Wilfred/difftastic`, `ouch-org/ouch`, `dalance/procs`, `watchexec/watchexec`, `bensadeh/tailspin`, `solidiquis/erdtree`, `dathere/qsv`
- Check distro availability, supported architectures, upstream archive layouts
  and mirror constraints when changing a pin. Host package availability and
  installed image tools have separate sources of truth.
- `update_trigger`: Re-check when bumping the pinned `*_VERSION` args in `deploy/Dockerfile`, when the distro base changes, or when adding/removing a tool in the runtime image baseline.

## tgrep integration

For the image's v1.2.7 binary, search can resolve via a server, an on-disk
index or a filesystem scan. An indexing-complete signal describes readiness.
Read the file for current bytes. AICR uses a server-managed per-workspace cache
and the `aicr.search_code` tool. Check release assets when changing pinned
versions or Kubernetes package repositories.
[tgrep v1.2.7](https://github.com/microsoft/tgrep/tree/v1.2.7)

The v1.2.7 startup refresh can update a complete ordinary disk index with
watching disabled. Managed storage has a separate view and reclamation
protocol. A new managed attachment and an advance of a current view pass
different predecessor inputs to generation building. See the
[AICR design and Windows probes](../tgrep-incremental-index.md#现状与验证).
Recheck the pinned behavior before changing the binary, file layout or
startup readiness checks.

## tgrep disk-index compatibility and Actions versions

- Sources:
  - [tgrep v1.2.7 search implementation](https://github.com/microsoft/tgrep/blob/v1.2.7/tgrep-cli/src/search.rs)
  - [tgrep v1.2.7 metadata](https://github.com/microsoft/tgrep/blob/v1.2.7/tgrep-core/src/meta.rs)
  - [setup-node v7.1.0](https://github.com/actions/setup-node/releases/tag/v7.1.0)
  - [stale v11.0.0](https://github.com/actions/stale/releases/tag/v11.0.0)
  - [attest-build-provenance v4.2.2](https://github.com/actions/attest-build-provenance/releases/tag/v4.2.2)
  - [Difftastic 0.72.0](https://github.com/Wilfred/difftastic/releases/tag/0.72.0)
- Evidence: The disk-index lookup canonicalizes `root_path` and scans when
  the queried root is unrelated. Check `--stats` after a mount translation.
  `--max-count` is per file. Provenance v4 remains compatible with the existing
  wrapper inputs. Check the workflow files for active versions.
  Difftastic 0.72.0 includes the release number in the archive name on both
  Linux architectures.
- `update_trigger`: Changing the tgrep release, sandbox mounts or workflow versions.

## PowerShell 7+ behavior for Windows shell work

- Sources:
  - <https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_pwsh>
  - <https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_quoting_rules>
  - <https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing>
  - <https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_preference_variables>
  - <https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_character_encoding>
- Evidence: PowerShell 7 has different encoding/argument semantics from 5.1. Use literal quoting, explicit native exit handling and UTF-8. Keep detailed shell procedures in the PowerShell reference; probe the current host before relying on a native command.
- `update_trigger`: Re-check when updating Windows shell guidance in `AGENTS.md` or `.agents/skills/modern-cli-toolkit/references/powershell-for-agents.md`, when the minimum supported PowerShell version changes, or when Microsoft revises `$PSNativeCommandArgumentPassing` defaults.

## PowerShell pipeline chains

- Source: <https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_pipeline_chain_operators>
- Evidence: PowerShell 7 supports && and ||; Windows PowerShell 5.1 rejects these pipeline chains. Local quoting still precedes remote-shell parsing.
- `update_trigger`: Windows shell selection or SSH quoting guidance changes.

## Node helpers on Windows

- Sources:
  - <https://nodejs.org/api/esm.html#urls>
  - <https://nodejs.org/api/module.html#modulecreaterequirefilename>
- Evidence: ESM resolves URLs; convert filesystem paths with pathToFileURL. createRequire anchors package lookup to its supplied filename; in this pnpm checkout the owning package's real path resolves its transitive dependencies.
- `update_trigger`: Windows Node helper imports or pnpm dependency-resolution guidance changes.

## Git credential helpers on Windows

- Sources: [Git config environment](https://git-scm.com/docs/git-config#_environment)
  and [Git for Windows](https://github.com/git-for-windows/git).
- Evidence: `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` provide
  process-scoped config. For Git for Windows 2.56.0.2, if an authenticated
  fetch stalls in `credential-helper-selector` after advertisement and already
  has its required credentials, clear `credential.helper` for that process.
  Preserve helpers needed by other fetches.
- `update_trigger`: Git authentication, helper-selector or process-scoped config changes.

## Node runtime HTTP proxy

- Source: [Node 24 HTTP proxy support](https://nodejs.org/docs/latest-v24.x/api/http.html#built-in-proxy-support), including `http.setGlobalProxyFromEnv`.
- Evidence: On supported Node versions, `NODE_USE_ENV_PROXY=1` enables environment proxy support for the default `fetch` and HTTP/HTTPS clients at startup. Lowercase proxy/bypass variables take precedence. Build-tool proxy configuration does not enable it. Verified against Node v24.21.0; validate the deployed version and actual client before changing runtime env.
- `update_trigger`: Node image/version changes or runtime proxy and bypass configuration changes.
