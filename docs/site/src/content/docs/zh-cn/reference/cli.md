---
title: CLI 命令
description: 插件平台 aicr CLI 全部子命令与参数参考：serve、review、eval、import-legacy 与诊断命令。
---

`aicr` CLI（由 `packages/cli` 构建）是启动插件平台服务、本地变更检查、评测校验、
数据库初始化、离线历史归档导入与环境诊断的统一入口。请先运行 `pnpm build`，再通过
Node 调用：

```bash
node packages/cli/dist/index.js <command> [options]
```

随时使用 `--help` / `-h` 查看帮助。

## 命令

| 命令 | 用途 |
| --- | --- |
| [`serve`](#serve) | 启动插件平台 HTTP 宿主与管理端控制面 |
| [`review`](#review) | 运行本地仓库差异检查或 dry-run 评审 |
| [`eval`](#eval) | 校验评测样本或离线对比路由/质量采集结果 |
| [`lint`](#lint) | 校验插件平台 YAML 配置或单遍模板渲染 |
| [`inspect-plugin`](#inspect-plugin) | 读取插件清单并计算完整包摘要 |
| [`doctor`](#doctor) | 打印运行环境、工具与配置诊断信息 |
| [`import-legacy`](#import-legacy) | 离线预览并选择性导入历史归档数据 |
| [`export-blobs`](#export-blobs) | 为离线回滚至 v1.2.9 准备兼容的文件对象 |
| [`migrate`](#migrate) | 检查或初始化 `platform-v1` SQLite 数据库结构 |
| [`replay`](#replay) | 查看本地存储的评审执行时间线 |
| [`memory`](#memory) | 查看指定工作区的 LLM Wiki 知识记录 |
| [`session`](#session) | 检查本机 Pi JSONL 会话文件 |
| `help` | 显示帮助信息 |

## 全局参数

| 参数 | 说明 |
| --- | --- |
| `--config <path>` | 插件平台 YAML 配置文件路径 |
| `--data-dir <path>` | 平台状态库与对象存储目录 |
| `--workspace <id>` | 工作区 ID（默认：`default`） |
| `--json` | 输出结构化 JSON |
| `--help`, `-h` | 显示帮助信息 |

## serve

启动薄宿主插件平台 HTTP 服务。外部 Webhook、IM 回调与 VCS Hook 路由均由已启用插件
经 `PluginHost` 动态挂载。

```bash
node packages/cli/dist/index.js serve \
  --config example/config.yaml \
  --data-dir build/tmp/plugin-platform-data \
  --host 127.0.0.1 \
  --port 8080
```

| 参数 | 说明 |
| --- | --- |
| `--host <address>` | HTTP 监听地址（默认：`127.0.0.1`） |
| `--port <number>` | HTTP 监听端口（默认：`8080`） |
| `--model-base-url <url>` | OpenAI 兼容模型接口地址 |
| `--admin-token <token>` | 管理端 API Bearer 令牌（或通过 `AICR_PLATFORM_ADMIN_TOKEN` 提供） |
| `--api-token <token>` | 机器 API Bearer 令牌（或通过 `AICR_PLATFORM_API_TOKEN` 提供） |

收到 SIGTERM 或 SIGINT 时，`serve` 停止新请求受理，排空在途请求与后台清理任务，
关闭存储并输出 `AICR server drained and closed.`。

向插件平台的 `POST /api/reviews` 提交时，可以使用 `intent.sourceEventId`，也可以在省略该字段时发送 `Idempotency-Key`。网络重试沿用原键和请求内容。服务会返回原评审，即使原 Git 分支已移除。同一键对应不同内容时返回 409。仅有提交权限的令牌在重投时收到受理回执。

## review

对本地 Git 版本范围执行密钥脱敏与中英文感知的 token 估算检查，不触发外部渠道投递。

```bash
node packages/cli/dist/index.js review \
  --source-root . \
  --base-sha HEAD~1 \
  --head-sha HEAD \
  --dry-run
```

| 参数 | 说明 |
| --- | --- |
| `--source-root <path>` | 本地源码仓库根目录 |
| `--base-sha <sha>` | 基线版本 SHA |
| `--head-sha <sha>` | 目标版本 SHA |
| `--dry-run` | 仅本地检查，不向外部渠道投递 |

## eval

校验 JSON 评测样本结构，或在离线状态下对比路由与质量试点采集结果，不调用线上模型。

```bash
node packages/cli/dist/index.js eval --validate-only
```

| 参数 | 说明 |
| --- | --- |
| `--eval-dir <path>` | 评测 JSON 样本目录（默认：`eval`） |
| `--validate-only` | 仅校验评测样本结构，不调用模型 |
| `--quality-pilot <file>` | 离线对比质量试点人工裁决结果 |
| `--quality-manifest` | 列出质量试点样本指纹清单 |
| `--routing-captures <f>` | 将录制的路由采集结果与固定评测样本比对 |

## lint

按 `pluginPlatformConfigSchema` 校验插件平台 YAML 配置，或校验单遍安全模板渲染。

```bash
node packages/cli/dist/index.js lint --config example/config.yaml
```

| 参数 | 说明 |
| --- | --- |
| `--template <path>` | 使用单遍安全渲染器校验指定模板文件 |

## inspect-plugin

读取解包目录中的插件清单并计算完整内容摘要，不导入插件代码。

```bash
aicr inspect-plugin ./unpacked-plugin
```

JSON 输出包含清单和可填入部署锁文件的 `sha256:` 摘要。安装方法见[加载管理员审核的插件包](/zh-cn/development/#加载管理员审核的插件包)。

## doctor

打印 Node 运行时版本、`platform-v1` schema 状态、VCS 与代码检索工具（`git`、`svn`、
`p4`、`tgrep`、`rg`）可用性以及可选的配置预检结果。

```bash
node packages/cli/dist/index.js doctor --config example/config.yaml
```

## import-legacy

独立离线导入子命令，仅在显式调用时动态加载 `@aicr/runtime/migration`，校验归档目录的
SHA-256 完整性并预览或执行只读选择性导入。线上 `serve` 进程不加载该迁移模块。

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

| 参数 | 说明 |
| --- | --- |
| `--archive <path>` | 离线历史归档目录路径 |
| `--data-dir <path>` | SQLite 数据目录，默认值为 `build/tmp/plugin-platform-data`。 |
| `--workspace <id>` | 只导入与该 ID 相同的旧工作区记录，目标工作区沿用此 ID。默认值为 `default`。 |
| `--preview` | 仅预览选择性导入结果，不写入状态库 |
| `--apply` | 执行校验通过的选择性导入 |
| `--list` | 无需打开原归档，直接读取已保存记录，每页最多 100 条。 |
| `--cursor <key>` | 使用上一页的 `next` 值继续执行 `--list`。 |

核对预览后再导入。每个工作区按归档 ID、来源 ID 和版本去重。知识与评审历史在同一事务中写入
`platform.sqlite` 的 `legacy_import_entries` 集合，缺少可核验来源的知识标为 `pending_verification`。
记录仅供离线查询，不写入在线 Wiki，不恢复任务或触发投递。

## export-blobs

使用标准文件存储时，先停止所有写入进程。必填的 `--data-dir` 指向 `blobs` 的上级目录。
默认预览会校验可读对象，报告数量和预计字节数。`--apply` 将兼容对象发布到独立的
`blobs/objects-v1.2.9` 目录，拒绝覆盖已有的导出目录。当前对象目录、密钥和删除账本保持原状。
磁盘要求和切换方法见[升级与回滚](/zh-cn/deployment/operations/#升级与回滚)。

```bash
node packages/cli/dist/index.js export-blobs --data-dir ./data --preview
node packages/cli/dist/index.js export-blobs --data-dir ./data --apply
```

## migrate

检查或初始化 `--data-dir` 下的 `platform-v1` SQLite 数据库结构。

```bash
node packages/cli/dist/index.js migrate --apply --data-dir ./data
```

| 参数 | 说明 |
| --- | --- |
| `--status` | 输出当前平台数据库初始化状态 |
| `--check` | 数据库尚未初始化时返回退出码 1 |
| `--apply` | 初始化 `platform-v1` SQLite 数据库结构 |

## replay

从本地平台状态库读取指定评审任务的执行时间线事件。

```bash
node packages/cli/dist/index.js replay --run-id run-123 --data-dir ./data
```

| 参数 | 说明 |
| --- | --- |
| `--run-id <id>` | 要查看的评审任务 ID |

## memory

查看指定工作区（`--workspace`）已持久化的 LLM Wiki 知识条目。

```bash
node packages/cli/dist/index.js memory --workspace payments --data-dir ./data
```

## session

检查本机 Pi JSONL 会话文件条目与最新记录。

```bash
node packages/cli/dist/index.js session --session-file ./session.jsonl
```

| 参数 | 说明 |
| --- | --- |
| `--session-file <path>` | 本机 Pi JSONL 会话文件路径 |
