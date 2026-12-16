---
title: CLI 命令
description: aicr CLI 全部子命令与参数参考：serve、review、eval、replay 与全局选项。
---

`aicr` CLI（由 `packages/cli` 构建）是服务、一次性评审、eval、replay、memory 查看和模板
校验的入口。先用 `pnpm build` 构建，再通过 Node 调用：

```bash
node packages/cli/dist/index.js <command> [options]
```

在 Linux/CI 等 `pnpm` 可直接运行的环境中，调用方式相同。随时用 `--help` / `-h` 查看帮助。

## 命令

| 命令 | 用途 |
| --- | --- |
| [`serve`](#serve) | 启动 webhook 服务 |
| [`review`](#review) | 运行代码评审（prompt 准备或完整 dry-run） |
| [`session`](#session) | 检查和复制本机 Pi 会话分支 |
| [`eval`](#eval) | 对配置的 LLM 运行评测基准 |
| [`replay`](#replay) | 回放已存储的评审 run 脚手架 |
| [`memory`](#memory) | 查看或清除 workspace memory |
| [`migrate`](#migrate) | 查看或应用 schema 迁移账本 |
| [`lint`](#lint) | 校验模板或配置脚手架 |
| [`doctor`](#doctor) | 打印环境诊断信息 |
| `help` | 显示帮助信息 |

## 全局参数

| 参数 | 说明 |
| --- | --- |
| `--config <path>` | 配置 YAML 文件路径 |
| `--workspace <id>` | Workspace ID |
| `--help`, `-h` | 显示帮助 |
| `--version`, `-v` | 显示版本 |

## serve

可选参数 `--trusted-ci <file>` 在已启用的专项作业执行时读取宿主提供的只读文件。路径相对于启动目录。只允许受信 CI 写入端更新文件，放在被评仓库之外。见[质量面板](/zh-cn/start/dashboard/)。

启动接收 webhook 和 trigger 事件的 HTTP 服务。

```bash
node packages/cli/dist/index.js serve \
  --config example/config.yaml \
  --port 8080
```

| 参数 | 说明 |
| --- | --- |
| `--port <number>` | HTTP 监听端口（默认取 `server.port`，否则 8080） |
| `--base-prompt <path>` | 基础 system prompt 模板路径（默认 `prompts/system/code-reviewer.system.md`） |

服务暴露 `/healthz`、`/readyz`、`/metrics`、`/dashboard`、`/api/admin/*`、`/webhooks/*`、
`/triggers/*`。各路由的鉴权方式见[认证与密钥](/zh-cn/configuration/authentication/)。

收到可捕获的 SIGTERM 或 SIGINT 时，`serve` 停止入口和 claim，等待已接收请求、
审查、输出发布及结果落库，再关闭存储和队列连接。迁移前必须等到
`AICR server drained and closed.` 及进程退出。排空失败时命令返回 1；只要旧进程
仍在运行，就不能据此开始迁移。强制终止（包括 Windows 进程终止）不证明已排空。

## review

不启动常驻服务，运行单次评审。加 `--dry-run` 会准备并运行评审，但跳过所有输出通道。
dry-run 结束后，命令会在退出前关闭本次启动的本地服务资源。

```bash
node packages/cli/dist/index.js review \
  --config example/config.yaml \
  --repo "my-org/my-repo" \
  --provider gitea \
  --source-root . \
  --dry-run
```

| 参数 | 说明 |
| --- | --- |
| `--repo <ref>` | 仓库引用（owner/repo） |
| `--provider <name>` | 配置 schema 中的 trigger provider 类型 |
| `--trigger <name>` | Trigger 名称 |
| `--reason <text>` | 评审原因 |
| `--source-root <path>` | 源码根目录 |
| `--base-prompt <path>` | 基础 system prompt 模板路径 |
| `--changed-file <path>` | 变更文件（可重复） |
| `--base-sha <sha>` | Base revision SHA |
| `--head-sha <sha>` | Head revision SHA |
| `--url <url>` | PR / MR / commit URL |
| `--author-username <u>` | 作者用户名 |
| `--author-email <e>` | 作者邮箱 |
| `--author-display-name <n>` | 作者显示名 |
| `--operator-override <kv>` | 操作员覆盖项（可重复） |
| `--memory-hint <text>` | 传给评审的 memory 提示（可重复） |
| `--task-context <text>` | 额外任务上下文 |
| `--dry-run` | 运行但不发布到输出通道 |
| `--max-prompt-tokens <n>` | Prompt token 预算上限 |

## session

查看本机 Pi 会话中已提交叶节点之前的条目 ID 和父节点关系。

```sh
aicr session tree --session-file /path/to/session.jsonl --session-leaf abcd1234
```

从已提交分支建立独立会话。`--from-leaf` 选择要复制的分支，省略时复制已提交叶节点。
用 `--session-output` 指定保存新会话的目录。

```sh
aicr session fork --session-file /path/to/session.jsonl --session-leaf abcd1234 \
  --from-leaf aa112233 --workspace payments --repo acme/app --head-sha "$HEAD_SHA" \
  --session-output ./session-forks
```

命令返回 `sessionFile` 和 `sessionLeaf`。通过 `--session-file` 和 `--session-leaf` 传给
`aicr review --dry-run`。使用内置 Agent、同一工作区和仓库，以及完全相同的 revision。
续审从所选分支开始，独立记录实际发出的模型请求。

## eval

通过内置 v2 Agent 评测样本。每次评测使用样本提供的 diff，以试运行方式执行。
CI 使用 `--validate-only` 检查样本结构和预期问题格式，无需调用模型。

```bash
# 仅校验 fixture（无需 LLM、无需 config 密钥）
node packages/cli/dist/index.js eval --validate-only

# 完整基准运行（加载 config + LLM；需要 AICR_LLM_API_KEY 等）
node packages/cli/dist/index.js eval --eval-dir eval/
```

| 参数 | 说明 |
| --- | --- |
| `--eval-dir <path>` | 包含 eval JSON fixture 的目录 |
| `--verify-candidates <n>` | 主审评分后复核候选，整批最多追加 1 到 100 次模型请求 |
| `--quality-sources <file>` | 与清单或试点命令同用，核验本机 Git 对象和完整补丁 |
| `--feedback-holdout <file>` | 离线生成消息指纹和跳过标记 |
| `--feedback-pilot <file>` | 配合上一项，比较规则、低成本链和高能力链的已采集结果 |
| `--quality-manifest` | 输出质量试点所用的样本 ID 和指纹 |
| `--quality-pilot <file>` | 离线比较同一批样本的三组人工标注结果 |
| `--base-prompt <path>` | 基础 system prompt 模板路径 |
| `--routing-captures <file>` | 将已记录的选路结果与固定夹具的预期比较 |
| `--validate-only` | 仅校验 fixture，不加载 config 或 LLM |

`--routing-captures` 可断网运行。每个夹具提供 `routing` 对象，包含 `workspace`、
`requiredTier` 和 `replayable`。采集文件包含 `rubricVersion` 与 `results`。每条结果提供
`exampleId`、按 `JSON.stringify([id, changedFiles, diff])` 计算的 SHA-256 `sourceFingerprint`，
以及已采集的 `assigned`、`assessed` 和 `reviews`。`reviews` 可记录 `simple`、`complex`
与 `routed` 三路的 `modelIdentity`、`status`、`problems`，以及可用的 `requests`、
`costUsd`、`durationMs`。输出按全局和工作区分别统计初派、参考回判、可比较的质量样例及证据覆盖。

使用 `aicr eval --verify-candidates 8` 可检查模拟过滤会漏掉哪些问题。默认关闭。该选项会调用 `eval` 工作区的模型链，重试和备用模型共用八次额度。不能与 `--validate-only` 或 `--routing-captures` 同用。只向已获准处理样本内容的模型发送补丁与候选。

在源码根目录运行 `aicr eval --eval-dir eval/quality/cases --quality-manifest` 核对指纹，再运行 `aicr eval --eval-dir eval/quality/cases --quality-pilot eval/quality/pilot.json`。两条命令不调用模型。示例比较主审、追加独立核验和再追加专项发现，使用合成数据。先看高危损失、费用、p95 和 `blockers`。成功执行不会开启正式过滤。

清单同时输出与样本名无关的补丁摘要。重复补丁会被拒绝。登记留出集时，在 `holdout.calibration` 的每项填写 `project`、`family` 和 `patch`。`holdout.samples` 每项还需填写 `exampleId`、完整 Git `base` 和 `head`、匿名复核人列表 `reviewers`。两组的项目、问题家族和补丁不能重叠。缺少登记或高风险变更复核人少于两名时，`blockers` 包含 `holdout`。分别查看 `losses.completed` 和 `losses.interrupted`，区分正常完成后的命中损失和未交付的损失。仅凭计数无法确定漏检原因。

`verification.results` 用从零开始的 `sample` 和 `candidate` 对应主报告的样本和主审问题顺序。复核者只看补丁，对缺陷与建议分别判断。只有证伪、历史既有及有明确保留目标的重复项从模拟列表移除。无法定位到新增行、输入敏感或过长、证据不足、超时和超额的候选仍保留。检查 `verification.lostMatches` 中的命中损失，并比较 `verification.simulatedQuality` 和原 `quality`。原评分和退出码不受影响。

Fixture 位于 `eval/*.json`。根 CI 流水线在每次变更时运行 `pnpm eval:validate`
（即 `eval --validate-only`）。

CLI 在加载模型前检查统一补丁中的文件是否列入 `changedFiles`、每个 hunk 的新旧行数，以及预期问题的行段是否落在同一个 hunk 内。删除整个文件时按旧版本定位，其余按新版本定位。旧版纯文本样本仍可使用。校验失败时按输出的文件名和 JSON 路径修正样本。

普通评测将报告问题与预期一对一配对。重复报告计入多报，一个报告无法满足两个预期。设置 `expectedSkip: true` 时必须返回非空跳过原因，设置为 `false` 时不得跳过。省略该字段则不检查是否跳过。差异记录在 `skipMismatch`。

`quality` 给出匹配数、预期数、严格召回率和 `highOrCriticalRecall`。分母为零时返回 `null`。多报需要独立复核后才能认定为误报。

### 固定源码和反馈对照

生成质量清单与复算试点时使用同一份 `--quality-sources`。JSON 数组的每项包含 `exampleId`、`project`、`repository`、`base` 和 `head`。仓库路径相对于该文件，版本为完整提交 ID。新指纹绑定两棵 Git 树，不能直接沿用未绑定的结果。检查 `verifiedSources`、`filtering.audit` 和两组放行阻碍。只有登记候选快照时才区分误删与其他漏检。

另行运行 `aicr eval --feedback-holdout eval/feedback/holdout.json`。按指纹配对后追加 `--feedback-pilot captures.json`，核对分类、证据、目标误绑、人工裁决得失和每百条费用与节省时间。两条反馈命令均不调用模型。未测量的费用或时间填 `null`。不要与普通代码样本或复核参数混用。

## replay

回放已存储的评审 run 脚手架——用于从已捕获的输入复现历史 run，无需重新从 VCS 拉取。

```bash
node packages/cli/dist/index.js replay \
  --config example/config.yaml \
  --run-id <id>
```

| 参数 | 说明 |
| --- | --- |
| `--run-id <id>` | 要回放的 run ID |
| `--workspace <id>` | run 所在的 workspace（默认 `default`） |
| `--source-root <path>` | 源码根目录 |

## memory

查看或清除 workspace 反思/memory 脚手架。memory 按 workspace 隔离；清除不会跨 workspace。

```bash
# 查看 workspace 的 memory
node packages/cli/dist/index.js memory --workspace <id>

# 包含完整文件内容
node packages/cli/dist/index.js memory --workspace <id> --all

# 清除特定 scope（如 false-positives）
node packages/cli/dist/index.js memory clear --workspace <id> --scope false-positives
```

| 参数 | 说明 |
| --- | --- |
| `--workspace <id>` | Workspace ID |
| `--scope <scope>` | 清除的 memory scope（`false-positives`、`recurring-issues` 等） |
| `--all` | `memory show` 时包含完整文件内容 |

`memory` 子命令：`show`（默认）、`clear`。

## migrate

在不启动服务的情况下查看或应用部署数据库(`storage.database`)的 schema
迁移账本。该命令与服务启动使用同一个 migration runner;
`storage.database.migrate` 控制启动行为(`auto` / `verify`)。

```bash
node packages/cli/dist/index.js migrate --check \
  --config example/config.yaml
```

| 标志 | 说明 |
| --- | --- |
| `--status` | 只读账本报告(JSON)。退出码 0。 |
| `--check` | 只读门禁。干净退出 0,有待执行迁移退出 1,checksum 漂移或未知更高 schema 退出 2。 |
| `--apply` | 应用待执行迁移。成功退出 0;账本不安全(漂移/更高 schema)退出 2。 |

`--status`、`--check`、`--apply` 必须且只能指定一个。`--status` 与
`--check` 不会创建或修改数据库文件。checksum 漂移与未知更高 schema 永不
自动修复(退出码 2)。`sqlite` 与 `postgres` 均报告并升级 `config` 和 `store`
命名空间，仅配置账本最新不足以通过检查。SQLite 相对路径以命令工作目录解析，
`--apply` 创建缺失的父目录。PostgreSQL 使用 `postgres.url_env`，以
`postgres.url` 为回退。连接失败同样退出 2；status/check 不创建 schema 或表。

## lint

校验模板或配置脚手架。针对示例上下文渲染单个模板，在部署前捕获模板错误。

```bash
node packages/cli/dist/index.js lint \
  --template path/to/template.hbs \
  --template-kind summary
```

| 参数 | 说明 |
| --- | --- |
| `--template <path>` | 要渲染和校验的模板文件 |
| `--template-kind <kind>` | 模板类型：`summary` 或 `problem` |
| `--channel-kind <kind>` | 校验示例上下文使用的输出 channel 类型 |

## doctor

以 JSON 打印环境诊断：当前工作目录、Node 版本和解析到的配置文件路径。排障时建议
作为第一步。

```bash
node packages/cli/dist/index.js doctor --config example/config.yaml
```

`doctor` 只接受全局 `--config` 参数。
