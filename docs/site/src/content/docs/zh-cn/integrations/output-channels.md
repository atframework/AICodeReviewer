---
title: 输出通道
description: AICR 的 MCP 报告工具如何把 agent 发现转化为 PR 评论、issue 和 IM 卡片。
---

AICR 把 agent 的职责（代码推理）与自身的职责（报告格式、校验、路由和渲染）分离。
所有正式评审结果都通过 AICR 工具产出，绝不通过 agent 的自由文本 stdout。同一个
problem 可以干净地渲染为 VCS 行内评论、issue 条目或 IM 摘要卡片。

## 飞书应用与群自定义机器人

每个飞书通道在 `plugin_platform.workspaces.<workspace>.outputs.channels` 中选择一种发送方式。群自定义机器人使用 `webhook_url_env` 和可选的 `webhook_signing_secret_env`。应用机器人使用 `feishu_app`，填写 `app_id`、`app_secret_env`、`tenant_id`（内部群返回的租户标识）和 `chat_id`（以 `oc_` 开头）。密钥放入指定环境变量。应用需要发消息、读取群信息和确认入群状态的权限。

每次上传或[发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)前，AICR 校验群属于指定租户且为内部群、机器人在群内且已启用。应用模式无需读取企业详情。确认投递需要业务成功、群 ID 一致且返回消息 ID。要发送图文卡片，在 `diagram.feishu_upload` 中填写相同的应用、租户、密钥环境变量及已授权的上传范围。群 Webhook 配合独立上传应用时，仍会读取企业详情核对租户。

## 自动批次恢复

自动提交批次保存分析产物和逐渠道回执。恢复跳过分析与已确认发送，每次远端报告写入都在
发送前持久化稳定操作 ID。GitHub/Gitea 的 issue、review 发布器及 GitLab MR 发布器查询
正文中的隐藏标记，确认响应丢失的写入；managed issue 状态更新和删除查询原资源。
同一次派发恢复后如果再次进入该工单的更新路径，会复用已确认的回执。GitLab 托管工单的标记写在 `description`。

飞书应用在首次尝试后最多 59 分钟内复用稳定 UUID。飞书/企业微信 webhook 无法查询不确定
发送，不会自动重发。标记缺失或歧义、查询被拒、UUID 过期均保留未知状态。查询最多 20 页、
每页 100 项，截止时间 30 秒。远端发布与本地持久化不在同一事务，不保证 exactly-once。

沿用既有重试预算和一次终态失败恢复。管理端批次 API 的 `publications`、
`publicationOperations` 提供写入和对账次数。人工 Retry 保留远端日志，修改配置不能清空
不确定发送。日志导致检查点超过 1 MiB 时停止发布并保留最后持久状态。重启恢复需使用
SQLite 或 Redis。旧检查点无法还原从未保存的操作 ID；升级前应停止旧写入进程。

### 核查飞书 Webhook 投递

[飞书自定义机器人指南](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot) 说明了 HTTP 200 响应中的业务码。AICR 收到数值 `code: 0` 后确认发送成功。旧版响应没有 `code` 时，需同时包含 `StatusCode: 0` 和 `StatusMessage: "success"`。发送成功的回执也可能缺少关联反馈所需的消息身份。

如果投递被拒绝，请查看回执中 `feishu_code_` 后面的数字。

| 业务码 | 排查项 |
| --- | --- |
| [`19007`](https://www.alibabacloud.com/help/zh/sls/error-codes) | 群机器人是否已启用，Webhook 是否对应这个机器人 |
| `19021` | 签名密钥和服务器时间 |
| `19022` | 出口 IP 是否在机器人白名单中 |
| `19024` | 消息是否包含群机器人要求的关键词 |
| `9499` | 消息格式 |
| `11232` | 机器人发送频率 |

收到 HTTP 200 但未能确认发送成功时，`feishu_webhook_receipt` 日志只记录 HTTP 状态、签名后请求的字节数和原因码。AICR 按 20,000 字节检查完整的文本或卡片请求。回执缺失、格式异常或业务码冲突时，结果保持 `unknown`，系统不会自动重发。请先到目标群核实消息是否已送达。

运行诊断按投递阶段区分原因。例如，`dispatch.feishu_code_19021` 表示机器人拒绝了请求，`dispatch.feishu_conflicting_codes` 表示业务码冲突，投递结果仍为 `unknown`。

## 报告工具

进程内工具注册表向评审执行器暴露以下 AICR 工具：

| 工具 | 用途 | 必填字段 |
| --- | --- | --- |
| `aicr.report_problem` | 报告一个锚定到变更行的可操作 problem | `file`、`line`、`severity`、`category`、`message` |
| `aicr.publish_summary` | 发布结构化 Markdown 评审摘要 | `markdown` |
| `aicr.skip` | 标记评审被有意跳过 | `reason` |
| `aicr.fetch_more_context` | 请求变更文件或窄范围相关文件的源码上下文 | `path`、`reason` |
| `aicr.try_blame` | 请求 VCS 校验的、尽力而为的行归属（不含文件内容） | `path`、`reason` |

`aicr.fetch_more_context` 和 `aicr.try_blame` 是只读上下文工具。编排器会通过配置的
VCS 适配器回放它们，并用获取到的内容/归属跑一次最终 follow-up。

发现可操作问题时，`aicr.publish_summary` 可附一张紧凑的 Mermaid 关系图。GitHub、GitLab 和 Gitea/Forgejo 保留原生图源。只发 IM 时也会检查所选渠道的能力。全文报告和没有可用详情链接的报告可以带本地生成的 PNG。带链接的 `brief`、`titles` 消息省略图。

有原生图表或图片渠道时，在摘要中提供一个 Mermaid 流程图代码块。只有纯文本渠道才要求 ASCII。旧格式的独立箭头链（如 `入口 -> 服务 -> 存储`）和文本代码块中的简单箭头链也可转成图片。请将箭头链与正文、代码示例分开。

飞书需要给应用身份开通[上传图片](https://open.feishu.cn/document/server-docs/im-v1/image/create)权限。只授权给用户无法覆盖机器人使用的租户令牌。启用托管诊断后，可在最近运行中展开「渠道交付」，核对图片位置、图源缺失、渲染限制或上传拒绝。即使文字已送达，图片仍可能发送失败。早期记录可能没有图片回执。

- 飞书应用上传后在卡片原位置插入可点开放大的图片。飞书 Webhook 可用 `image_connection` 指向 `im.connections` 中同租户、已启用且有上传权限的飞书应用。
- 企业微信机器人保留 Markdown 和 @ 提醒，紧接着发送原图，再按配置发送手机提醒。企业微信应用使用临时素材。两种方式都无需公开图片地址。
- 仅能发送文字的渠道使用紧凑文本图，包括当前 Slack、Telegram、Discord 报告适配器。上传明确被拒可降级为文字。发送结果未知时先在平台核实，避免重复提醒。

建议用简短的 `flowchart TD`，保留 2 至 10 个节点，每层最多两个，使用简单的 `-->` 箭头。服务在本地用 Noto Sans SC 按 3 倍密度渲染，宽 1500 像素。图源不经过公共服务。本地解析支持最多 14 条边、3072 字节的图源。节点标签最多 96 个字符，边标签最多 12 个字符。代码标签用双引号包裹，例如 `A["Client::Run"] --> B["worker->Flush()"]`。长名称在节点内自动换行。请避免指令、外部资源和 HTML。

风险分支可以写成 `A -->|"缺行"| B["跳过记录"]`。本地渲染支持虚线箭头、`D[("数据表")]` 这样的数据库节点和带引号的边标签，忽略简单配色声明。旧版 IM 报告中，独立成段、彼此相连的多行箭头也可转成一张图。每行写一条关系，共用节点使用相同的名称。

遇到不支持的标签字符时，文本回退会保留节点 ID 或省略边标签。超长标签会缩写。如果整张图无法解析，仅保留可安全提取的关系。「渠道交付」会分别显示图源规模超限、标签过长、标签字符不支持和语法错误。

:::important[自由文本 stdout 不是报告]
Agent 适配器运行**绝不能**把自然语言 stdout 当作 IM 摘要发布。如果 agent 无法产出
结构化输出，AICR 触发结构化修复 pass；若仍失败，回退到直接 LLM 调用。说明"没有可操作
问题"或"没有可评审代码"的散文会被归一化为 `aicr.skip`，而不是作为兜底消息发布。
上下文请求必须在结果返回后复核，直连回退也遵守此规则。有界重试仍无法得到经过
复核的最终输出时，评审在报告发布和托管问题对账前失败。
:::

## Problem schema

IM 报告保留完整问题正文、建议和代码引用，仅在发送消息超过平台字节上限时裁剪并注明，
原生提醒和报告链接保留。详见
[IM 消息限制](/zh-cn/integrations/im-bots/#5-markdown-渲染与长度限制)。

`aicr.report_problem` 接受最小化、通道无关的形状：

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `file` | 是 | 受影响文件的仓库相对路径 |
| `line` | 是 | 主锚点的新文件行号（必须是变更行或可评论的 diff 行） |
| `end_line` | 否 | 范围 problem 的结束行（渲染为 `file:start-end`） |
| `severity` | 是 | `info`、`low`、`medium`、`high` 或 `critical` |
| `category` | 是 | 简短 problem 家族，如 `correctness`、`security`、`api-contract` |
| `message` | 是 | 问题分析：哪里错、触发场景、影响 |
| `suggestion` | 否 | 最小可行的修复方向；可包含 fenced `diff` 补丁 |
| `fingerprint` | 否 | 稳定的去重 key（在支持的通道中以隐藏评论保留） |

`aicr.report_problem` 不接受 agent 提供的归属信息。需要作者或修订上下文时，agent
调用 `aicr.try_blame`；AICR 校验请求并把归属回填到 follow-up pass。

## Channel 类型

Channel 的 `kind` 是由输出实现注册表约束的自由字符串（Zod 校验形状；dispatcher
解析 kind）。

| Kind | Problem 输出 | Summary 输出 | 说明 |
| --- | --- | --- | --- |
| `slack_app` | 缓冲为一条报告 | 有界 Slack mrkdwn | 准确 connection/channel；[指南](/zh-cn/integrations/slack/) |
| `discord_bot` | 缓冲为一条报告 | 有界 Markdown，禁用 mention | 准确 application/guild/channel；[指南](/zh-cn/integrations/discord/) |
| `telegram_bot` | 缓冲为一条报告 | 纯文本加显式 entities | 准确 Bot/chat；[指南](/zh-cn/integrations/telegram/) |
| `gitea_pr_review` | 一条合并的 PR review/评论正文 | PR review / 配置的 summary 发布器 | problem 先缓冲，再作为一条 Markdown 正文 flush；403/422 时退化为一条 issue 评论 |
| `github_pr_review` | 一条合并的 PR review/评论正文 | PR review / 配置的 summary 发布器 | 与 `gitea_pr_review` 相同的缓冲+flush；403/422 时退化为 issue 评论 |
| `gitlab_mr_review` | 当 `baseSha`/`headSha` 可用时发 MR discussion | MR note / 配置的 summary 发布器 | 行锚点不可用时退化为通用 MR note |
| `gitea_problem_issue` / `github_problem_issue` / `gitlab_problem_issue` | 收集后对账 | 创建 / 更新 / 解决托管 problem issue | 这里 fingerprint 稳定性最重要；`github_problem_issue` 用字符串标签名，`resolved_action` 支持 `none`、`close` 和 `mark_resolved`（GitHub 无 issue 删除 API）；GitLab 上 assignee 必须是项目成员，CE 实际只支持单个 assignee |
| `gitea_issue` / `github_issue` | 收集后渲染为 issue 评论 | 聚合 issue 评论 | 适用于 push 事件或基于 issue 的分诊 |
| `feishu_bot` | 收集后聚合 | 交互卡片（JSON 2.0 schema） | 与 issue/PR 渠道同路由时默认输出简要信息与链接（`issue_link_card: brief`）；见 [IM 机器人](/zh-cn/integrations/im-bots/) |
| `feishu_app` | 收集后聚合 | 通过应用消息 API 发送共享飞书卡片 | 与 issue/PR 渠道同路由时默认输出简要信息与链接；可选来源群目录匹配作者并 @；见 [IM 机器人](/zh-cn/integrations/im-bots/#飞书自建应用) |
| `wecom_bot` | 收集后聚合 | Markdown 消息 | 与 issue/PR 渠道同路由时默认输出简要信息与链接（`issue_link_card: brief`）；见 [IM 机器人](/zh-cn/integrations/im-bots/) |
| `wecom_app` | 收集后聚合 | 企业微信应用 Markdown 分片（`message/send` / `appchat/send`） | 共享 `wecom-summary.hbs`，与 issue/PR 渠道同路由时默认输出简要信息与链接（`issue_link_card: brief`）；见 [IM 机器人](/zh-cn/integrations/im-bots/#企业微信自建应用) |

:::note[飞书卡片使用 schema 2.0]
飞书卡片 payload 设置 `card.schema = "2.0"`，markdown 放在
`card.body.elements` 下。旧版 1.0 schema 不渲染行内代码和基于语言的高亮。AICR 在
分发前应用 `toFeishuMarkdown()`。
:::

:::note[PR review 的 problem 会先缓冲]
`gitea_pr_review` 和 `github_pr_review` 把 `publishProblem` 调用缓冲起来，在
`publishSummary` 被调用时作为**一条**合并 Markdown 回复 flush。不要期望每个 problem 一次
HTTP POST 或每个 problem 一条行内评论。如果把 PR review channel 只配置在 `line_comments`
下，复合发布器仍必须调用 summary flush，否则缓冲的 problem 会被丢弃。
:::

GitHub 实例：[PR 报告](/zh-cn/integrations/vcs-providers/#github-pr-报告)与
[托管 issue](/zh-cn/integrations/vcs-providers/#github-托管-issue)。

## 托管 problem issue 生命周期

对有编号的 PR 或 MR，路径过滤或上下文压缩后未出现的旧问题保持开放。相同范围有多份开放报告时停止更新，不修改其他 PR 的报告。

要复用自动关闭的工单，先将持久库迁移至 `045_review_issue_closures`，为单一静态仓库启用[评审反馈](/zh-cn/configuration/agent/)，再在同一仓库的工单渠道配置 `reopen_on_recurrence: true`。此开关默认关闭。使用 `issue_mode: consolidated` 和 `resolved_action: close` 或 `mark_resolved`。

关闭时记录已核验的机器人回执，复开前重新读取工单。只有新提交能追溯到关闭时的提交，且再次出现完全相同的已解决问题指纹，才更新并复开原工单。人工关闭、手工改写或仅描述相似都不会触发复开。同一提交重试或先后关系不明时保留原状。

`gitea_problem_issue`、`github_problem_issue` 和 `gitlab_problem_issue` 跨评审对账过期的托管 issue。关键行为：

- **Fingerprint 稳定性。** 每个 problem 带一个 `fingerprint`。AICR 在每个托管 issue 内的
  隐藏 `aicr:problems` 标记里跟踪打开的 fingerprint。当之前打开的 fingerprint 消失，该 issue
  被移到 Resolved 段（可选关闭）。
- **文件范围解决守卫。** 只有当生命周期模型对照当前源码确认修复后，problem 才会被标记为"已解决"。
  这通常要求当前评审确实重新分析了包含该 problem 的文件；但一次真正的空评审（例如
  `lgtm` 运行）在生命周期分析启用时，会改为验证该 issue 所有仍打开的 fingerprint。未经模型确认时，
  由触及无关文件的提交触发的评审——或什么都没发现的评审——**不会**
  把之前报告的每个 problem 都标记为已解决。每个托管 issue 正文嵌入
  `aicr:file=<path>`，以便恢复文件归属。
  候选文件未在本轮目录中时，按评审锁定的 VCS 提交补取，包括差异之外的文件。
  文件已删除或无法读取时保留开放状态。源码片段在预算内保留完整的问题行；
  问题行本身超出预算时也保留开放状态。
- **最近 issue 上限。** 对账只列出仍处于 open 状态的 issue（`state=open`），上限由
  `review.problem_issue.max_recent_issues` 控制（默认 30，范围 1–200，可按 workspace 覆盖）。
  最近窗口之外的 fingerprint 不会在该 run 去重或关闭。
- **正文预算。** consolidated 正文最多 65,536 个 UTF-16 单元，关闭时包含 `mark_resolved`
  前缀。超限时先省略 resolved
  Base64 元数据，再省略可见的 resolved 详情；开放问题和完整 fingerprint 标记始终保留。
  必要内容仍超限时，发布在更新、关闭或生命周期评论前失败。
- **GitHub `resolved_action`。** 支持 `none`、`close` 和 `mark_resolved`（GitHub 无 issue 删除
  API）。Gitea 和 GitLab 额外支持 `delete`（GitLab 上 token 用户必须是项目 owner 或 admin）。
- **GitLab assignee。** 非项目成员的 assignee 会被静默丢弃，且 CE 忽略复数 `assignee_ids`
  字段，因此 AICR 通过 `assignee_id` 发送单个 assignee。新增成员要等 GitLab 异步成员授权
  传播完成后才可被指派。

`issue_mode`、`resolved_action`、`assign_committer`、`owners_file` 和严重性标签字段见
[输出通道配置](/zh-cn/configuration/outputs/)。

## 路由

未指定 `trigger` 的 channel 使用接收事件的兼容 profile；channel 显式指定的
trigger 优先。GitHub App installation token 按输出 channel 的 trigger 和目标仓库获取。

GitLab MR channel 保留包含子群组的完整项目路径，并使用项目内的 MR `iid`。
Note Hook 从顶层 `merge_request` 读取该标识，不能用 note ID 或全局 MR ID 替代。
参见 [GitLab discussion API](https://docs.gitlab.com/api/discussions/)。

某次评审的 `line_comments` 和 `summary` 发往哪些 channel 按事件解析，适用哪套路由世代
取决于配置：

- **v2 `routing.rules[]`**（配置携带路由规则时）：规则按 `triggers`、`target_kinds` 和
  `source.repo_ref` 匹配，带显式 `priority`。channel 选择按事件依次解析为：命中规则的
  `outputs`、`workspaces.instances.<id>.outputs`、`workspaces.defaults.outputs`、
  `outputs.routes.default`。显式 `[]` 关闭该输出类型；只有未设置的字段才继承。同一
  trigger 不得由两套路由世代同时控制。
- **遗留 `outputs.routes`**（未配置路由规则时）：一个 `default` 块加上按 `trigger` 和
  `target_kind` 匹配的可选 `rules`。数组顺序中第一个匹配且列表非空的规则生效；空列表回落到
  workspace 实例，再到 default；仅 `line_comments` 最后回落到第一个 `*_pr_review` channel。

```yaml
outputs:
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
    rules:
      - match: { trigger: p4-main, target_kind: commit }
        summary: [feishu-code-review]
```

## 零问题策略

`no_problems.action` 决定一次成功但无可操作问题的评审是否通知各 channel
（`publish`、`suppress` 或 `publish_if_summary`）。channel 可以按 channel 或按
workspace 覆盖全局策略。如果所有选中的 summary channel 都抑制零问题结果，run 会被
记为跳过，`skipReason="no_problems_suppressed"`。该策略只控制可见的通知：
托管 problem issue channel 仍会在每次真正的零问题评审后对账已有指纹，
让经模型确认已修复的 issue 得以关闭（`resolved_action: none` 可关闭该行为）。

## 下一步

- 完整的按 channel 选项和 IM Markdown 转换：见[输出通道配置](/zh-cn/configuration/outputs/)。
- 完整 MCP 工具输入 schema 和 `.aicr-output-state.json` 流转：见
  [MCP 工具](/zh-cn/integrations/mcp-tools/)。
- summary/problem 渲染的模板变量：见[模板变量](/zh-cn/reference/template-variables/)。
- 配置飞书或企业微信群机器人：见 [IM 机器人](/zh-cn/integrations/im-bots/)。
