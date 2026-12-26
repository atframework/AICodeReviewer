# Repository Baseline and Validation

Read when selecting final checks or changing build/CI/workspace tooling.
Current versions and scripts live in `package.json`, `pnpm-workspace.yaml`,
package manifests, and `.github/workflows/`; do not maintain a second version list.

## Applicable gates

| Changed surface | Final checks after the last edit |
| --- | --- |
| Maintenance Markdown, skills, bridge files, internal navigation | Repository Markdown gate; metadata/reference checks for AI assets; `git diff --check` |
| Runtime review prompt | Full runtime sequence below; prompt assembly and output-contract checks |
| Code, config, scripts, CI, Docker, shared tooling | Full runtime sequence below; additional checks for the changed contract |
| `docs/site` content/config/validators or dependencies affecting that site | Applicable checks above, plus `pnpm docs:build` (and `docs:check` when its types/components change) |
| Config schema documented by the site | Full runtime sequence plus `pnpm docs:check` to verify source-derived field/enum references |

## Runtime sequence

Linux/CI: `pnpm run ci` (the repository script; `pnpm ci` names a reserved pnpm
command). Windows: use PowerShell 7+ and execute these in order;
Node entrypoints avoid blocked `.ps1` shims. The build uses the package manager's
Windows shim through `cmd` as an explicit exception.

| Order | Windows command | Linux command |
| --- | --- | --- |
| 1 | `node node_modules/eslint/bin/eslint.js . --max-warnings=0` | `pnpm lint` |
| 2 | `node node_modules/typescript/bin/tsc -b tsconfig.json --pretty false` | `pnpm typecheck` |
| 3 | `node node_modules/vitest/vitest.mjs run --coverage` | `pnpm test` |
| 4 | `node node_modules/markdownlint-cli2/markdownlint-cli2-bin.mjs` | `pnpm markdownlint` |
| 5 | `cmd /c "pnpm build"` | `pnpm build` |
| 6 | `node packages/cli/dist/index.js eval --validate-only` | `pnpm eval:validate` |

For site commands on Windows use `cmd /c "pnpm docs:build"` / `docs:check`.
Run eval validation after build. Offline fixture validation does not exercise a
real LLM; do not describe it as a model-quality benchmark.

## Browser gate (dashboard config UI, P6)

`tests/browser/` holds the Playwright suite for the dashboard management pages.
It drives the real CLI server against a throwaway SQLite store; no external
service or LLM is contacted. One-time setup: `pnpm exec playwright install
chromium` (browser download is intentionally not part of `pnpm install`);
repeat it after upgrading `@playwright/test`, which pins a new browser revision.
Run after `pnpm build`:

| Order | Windows command | Linux command |
| --- | --- | --- |
| 7 | `cmd /c "pnpm test:browser"` | `pnpm test:browser` |

The suite is applicable when the diff touches `packages/server/src/dashboard/`,
the config admin API, the core `config-ui-*` paradigm modules, or
`tests/browser/` itself. CI runs it as the dedicated `browser` job.

## Real-service test endpoints

PostgreSQL contract tests skip unless a test endpoint is set. For backend
and migration work, run the sequence with that endpoint and check discovery.
Run the Redis TLS, ACL, persistence and OOM service checks with the deployment
fixture when these behaviors are in scope. `vitest.config.mts` sets `testTimeout: 15000`:
live-service suites exceed the 5s vitest default under full-suite worker
load on many-core hosts. A standalone pass alone does not establish a load flake:
retain the failure log, investigate service/resource state, then rerun the unchanged
applicable gate. Do not dismiss assertion failures or weaken checks. The endpoint
variables:

- `AICR_REDIS_TEST_URL` 和 `AICR_REDIS_OOM_TEST_URL` 由部署验收脚本为临时服务提供。
  OOM 注入必须使用独立实例，因为 `CONFIG SET maxmemory` 作用于整个服务。
  重复运行使用新实例或清理本轮拥有的前缀，见
  [config/state pitfalls](pitfalls/AGENTS.config-and-state.md)。
- `AICR_PG_TEST_URL`(如 `postgres://aicr@127.0.0.1:5432/aicr_test`):
  用于 P13–P15、存储契约和插件数据生命周期回归。
- 当前 SVN 用例从 PATH 调用 `svn` 和 `svnadmin`，使用测试创建的本机仓库。
  P4 的原生轮检使用独立的 `p4d` 和 `p4`。记录本机实际具备的工具和已跑场景。
- `AICR_GITEA_TEST_URL` / `AICR_GITEA_TEST_TOKEN` 由独立回环 Gitea 的
  [临时服务脚本](../testing-services.md)提供。核对正式投递时用平台读回评论或工单。
- `AICR_GITLAB_TEST_URL` / `AICR_GITLAB_TEST_TOKEN`：仅用于独立回环 GitLab CE
  （仅 `http://127.0.0.1`，镜像固定 `gitlab/gitlab-ce:19.4.0-ce.0`）；
  `tests/services/with-gitlab.sh` 负责建容器、注入 PAT、开启
  `allow_local_requests_from_web_hooks_and_services` 并清理，失败时保留
  webhook 投递日志。签名和正式回复的本机用例见 P13 的 `T17/T89/T112`。
  GitLab CE 的回调、工单指派和状态写入保留真实服务验收要求。
- `AICR_SVN_TEST_URL` 由 `with-svn.sh` 提供独立只读网络仓库。按固定版本
  核验网络 diff、辅助仓库物化及失败清理。P13 的 T44 单独核查本机路径。
- 真实账户验收与普通门禁分开。环境变量及调用上限见
  [服务指南](../testing-services.md)。普通门禁不读取本地 secret YAML。

Plugin-platform servers claim PostgreSQL jobs across workspaces. Give each
isolated server test a distinct `postgresNamespace` on the test database, or
allocate separate databases. Replicas and restarts in the same test share its
namespace. A run that fails with
`errors.review_total_deadline_exceeded` before recording its first timeline
event is one symptom of a test clock mismatch.

WSL 部署认证、TLS、权限与持久化使用 `tests/services/with-deployment-services.sh`；
可将完整测试命令作为子命令，自动注入专用 PG/Redis/OOM 端点与临时 CA，结束清理。

本机快速搭建（Windows 示例，一次性实例，不入库）：
`scoop install postgresql redis`；PG 用
`initdb -D <build/tmp 目录> -U aicr --pwfile=<file> -A scram-sha-256 -E UTF8`
起一次性 cluster 后 `postgres -D <目录> -p <port>` 前台运行，建库
`createdb aicr_test`；Redis 直接 `redis-server --port <port> --bind 127.0.0.1`。
Windows 的 Hyper-V/WSL 会动态保留 TCP 端口段，落在段内的端口 bind 报
EACCES（`netsh interface ipv4 show excludedportrange protocol=tcp` 查看）；
选段外端口（如 PG 55432、Redis 6380/6381）。msys2 版 redis-server 对通配
地址 bind 也可能报 Permission denied，显式 `--bind 127.0.0.1` 规避。

## Discovery and boundaries

- For repository skills, resolve each project entry and its resources from the
  target client. The [full audit procedure](../../.agents/skills/ai-agent-maintenance/references/initialization.md)
  distinguishes metadata checks, loaded rules, observed calls and output comparisons.
- On CI changes, check each job's minimum token permissions, separate untrusted
  PR execution from jobs holding deployment credentials, and pin third-party
  actions to verified full commit SHAs. Use scoped, short-lived credentials
  where supported. Keep examples free of real values and inject secrets via
  the approved store or process environment. Check ignore rules and redact
  argv, command traces and logs. [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- Tests: `packages/*/test/**/*.test.ts`; coverage: runtime package sources, with
  exclusions defined by `vitest.config.mts`.
- Markdown: `.markdownlint-cli2.yaml` includes hidden prompt/skill references and
  ignores generated output. Invoke the `-bin.mjs` entrypoint, not the library
  module, and confirm discovered file counts.
- Root build/clean select `./packages/*`; `docs/site` is a separate workspace
  application with its own public-content validators and CI job.
- Inspect native dependency engine/build constraints in the manifests and
  workspace YAML. Hydrate LFS assets before packaging. Detailed traps belong in
  [build/docs pitfalls](pitfalls/AGENTS.build-and-docs.md).
- A targeted pass does not replace this applicable final sequence. Preserve
  failure logs, inspect missing test workers, and distinguish environment
  restrictions from failed assertions.
