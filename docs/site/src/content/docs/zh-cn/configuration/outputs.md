---
title: 输出通道与路由
description: 配置输出通道、路由规则、零问题策略、label 管理，以及托管 problem issue 的生命周期。
---

评审完成后，AICodeReviewer 会按**路由规则**把结果分发到一个或多个**输出通道**——
PR 行内评论、IM 机器人、托管 issue。`outputs` 命名空间定义通道、路由、模板引擎，
以及决定"无问题评审是否通知"的零问题策略。

调用通道前发生中断，且工作进程仍持有有效租约时，原投递意图可以恢复为待发送。
明确撤权时拒绝投递。若已开始调用通道但结果不明，系统保留原记录等待对账。

```yaml
outputs:
  template_engine: handlebars
  no_problems: { action: suppress }
  channels:
    - name: gitea-pr-review
      kind: gitea_pr_review
      trigger: gitea
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
```

## 插件平台的长报告投递

将 `plugin_platform.admin.public_base_url` 设为管理后台的 HTTPS 基础地址，去掉凭据、查询参数和片段。IM 消息或仓库评论超出渠道限制时，通知会保留节选、报告短编号和已保存报告的链接。未设置基础地址时，通知使用 `/admin` 相对路径。收件人需要登录并拥有对应工作区的访问权限。

通道设置 `no_problem_policy: skip` 后，评审完整且未发现问题时会跳过通知。存在覆盖缺口时，即使没有发现问题也会发送警告。

## 插件平台的 GitHub、Gitea 和 GitLab 评论

在工作区的 `outputs.channels` 登记评论目标。每个通道对应一个已获准仓库。任务受理后，宿主固定仓库、目标类型、编号和通道绑定，报告提交后再回复。普通推送交给其他已经绑定的输出通道。 [GitHub 评论接口](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) [Gitea 评论接口](https://docs.gitea.com/api/1.26/operations/issue-create-comment/)

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          # 工作区内的通道名称。
          - id: github-comment
            # 指定平台插件。Gitea 使用 @aicr/plugin-integration-gitea。
            plugin_id: '@aicr/plugin-integration-github'
            # API 基地址。Gitea 的地址包含 /api/v1。
            endpoint: https://api.github.com
            # 该通道允许回复的仓库。
            repository_id: org/payments
            # 从部署环境读取具备评论权限的凭据。
            token_env: AICR_PAYMENTS_GITHUB_COMMENT_TOKEN
            # 无发现时可以发摘要。设为 skip 时跳过。
            no_problem_policy: summary_only
```

GitLab 使用 `@aicr/plugin-integration-gitlab`，API 基地址包含 `/api/v4`。仓库使用包含子组的完整路径。宿主用 `PRIVATE-TOKEN` 提供已配置的项目令牌，并按受理时固定的类型选择合并请求或 issue 的评论接口。 [GitLab Notes API](https://docs.gitlab.com/api/notes/) [GitLab 令牌认证](https://docs.gitlab.com/api/rest/authentication/#personal-project-and-group-access-tokens)

已验签且仓库获准的普通工单在创建或重开时会进入分析。平台读取工作区的可信版本，使用项目内工单编号投递回复。保密标记为真或缺省时，平台确认收到事件并跳过分析。 [GitLab 工单事件](https://docs.gitlab.com/user/project/integrations/webhook_events/#work-item-events)

服务记录平台返回的评论 ID。若请求断开且没有已配置的对账接口，投递保留结果未知的状态，等待可信回执或核对。

## 通过 IM Webhook 发送摘要

在工作区配置 Slack、Discord、飞书或企业微信通道。把完整 Webhook URL 放在部署环境变量中，包括路径或查询参数中的凭据。AICR 核对 Slack 的 `200 ok` 回应。Discord 请求带 `wait=true`，成功后记录消息 ID。飞书和企业微信通过回应正文报告状态。无法核实的回应保留为待确认，系统不会自动重发。
[Slack Webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/)
[Discord Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook)
[飞书自定义机器人](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot?lang=zh-CN)
[企业微信群 Webhook 设置](https://cloud.tencent.com/document/product/1759/128391)

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          # 工作区内的通道名称。
          - id: slack-review
            # Discord 改用 @aicr/plugin-integration-discord。
            plugin_id: '@aicr/plugin-integration-slack'
            # 完整 Webhook URL 的部署环境变量。
            webhook_url_env: AICR_PAYMENTS_SLACK_WEBHOOK_URL
            # 评审没有发现时也发送简要摘要。
            no_problem_policy: summary_only
```

正式通道使用 HTTPS。HTTP 只用于显式放行的本机测试。更换 URL 并重启后，新评审使用新通道，已有投递保留受理时的绑定。摘要不会触发成员提及。

飞书使用 `@aicr/plugin-integration-feishu`。机器人启用签名校验时，用 `webhook_signing_secret_env` 指定存放签名密钥的环境变量。AICR 在发送前生成签名。企业微信群使用 `@aicr/plugin-integration-wecom`，URL 包含 `key` 查询参数。

Telegram 使用 `@aicr/plugin-integration-telegram`。`webhook_url_env` 指向存放完整 `sendMessage` URL 的环境变量，URL 包含机器人令牌。将数字聊天 ID 加引号填入 `telegram_chat_id`。回执同时返回配置的聊天 ID 和大于零的消息 ID 时，AICR 才确认投递。[Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage)

## 评审图示

新受理的评审在支持图示的 `plugin_platform.workspaces.<id>.outputs.channels[]` 通道默认使用 `diagram.mode: auto`。**升级后，企业微信群机器人可能发送两条消息。** 只收一条时设置 `diagram.max_messages: 1`。要关闭某个通道的图示，设置 `diagram.mode: "off"`。启用前已受理的评审不会补发图片。

AICR 按风险从高到低选择最多三个有可核实关系的问题。一张图可以分区展示流程、可能的事件时序或状态迁移。图中编号对应报告中的问题。覆盖不完整的警告仍适用于整份评审。没有合格证据时省略图示。

| 目标 | 自动模式 | 其他选择 |
| --- | --- | --- |
| GitHub 和 GitLab 评论及托管工单 | 在正文中嵌入 Mermaid | 选 `ascii` 强制使用文字图。 |
| Gitea | 文字图 | 确认仓库支持渲染后可选 `mermaid`。 |
| 飞书应用或 Webhook | 上传应用可用时发一条图文卡片 | 未配置应用时在摘要内附文字图。 |
| 企业微信群机器人 | 正文确认后再发 PNG 原图 | 设置 `max_messages: 1` 后在摘要内附文字图。 |
| Slack、Discord 和 Telegram | 一条摘要内附文字图 | 选 `"off"` 关闭。 |

下面的配置让企业微信只发一条消息，并为飞书启用图片上传。请把两个示例 ID 换成同一租户中的实际值，密钥保存在部署环境中。

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          - id: changes
            plugin_id: '@aicr/plugin-integration-wecom'
            webhook_url_env: AICR_PAYMENTS_WECOM_URL
            diagram: { max_messages: 1 }
          - id: review
            plugin_id: '@aicr/plugin-integration-feishu'
            webhook_url_env: AICR_PAYMENTS_FEISHU_URL
            diagram:
              mode: auto
              labels: symbols
              feishu_upload:
                app_id: cli_example
                tenant_id: example_tenant
                app_secret_env: AICR_PAYMENTS_FEISHU_APP_SECRET
                scope: im:resource:upload
```

### 授权飞书上传

使用应用机器人时，将示例的 `webhook_url_env` 和可能配置的签名密钥替换为 `feishu_app`。其中 `app_id`、`app_secret_env` 和 `tenant_id` 与上传应用一致，`chat_id` 填写已核实的内部群 ID。应用需要发消息、读取群信息、确认入群状态及上传图片的权限。此方式直接核对内部群。

使用群自定义机器人 Webhook 配合独立上传应用时，按以下步骤授权。

1. 在 Webhook 所属租户为自建应用启用[机器人](https://open.feishu.cn/document/client-docs/bot-v3/obtain-bot-info.md)。给应用授予[图片上传](https://open.feishu.cn/document/server-docs/im-v1/image/create.md)权限 `im:resource:upload` 或 `im:resource`，在通道中填写已获准的权限。
2. 授予 `tenant:tenant:readonly` 权限以[查询租户](https://open.feishu.cn/document/server-docs/tenant-v2/query.md)，在 `tenant_id` 填写实际的 `tenant_key`。AICR 在发送时获取[租户令牌](https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal.md)，核对租户和机器人状态后才会上传图片。
3. 应用密钥和 `webhook_signing_secret_env` 分开保存。上传确认后，用返回的 `image_key` 设置[卡片图片组件](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/image.md)，由 Webhook 发送消息。上传权限不授予发消息或处理反馈的资格。

飞书[图片上传](https://open.feishu.cn/document/server-docs/im-v1/image/create.md)限制为每秒 50 次、每分钟 1,000 次。消息用 PNG 不能为空，最多 10 MB，分辨率不超过 12,000 × 12,000 像素。每个租户的单个[自定义机器人](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot.md)每秒最多发送 5 次，每分钟最多 100 次。上传和发送消息各有独立回执。

### 排查图示缺失

- 检查通道配置和 [Hook 执行链](/zh-cn/start/dashboard/#排查-hook)。群消息与仓库目标都默认使用 `symbols`，保留通过检查的函数限定名、类型名、表名和字段名，例如 `Billing::Account.pay` 和 `charges.order_id`。需要隐藏数据名称时，单独为该通道设置 `labels: masked`，图中会显示 `pay` 和表、字段别名。此设置只影响图示及图注，正文可能仍有这些名称。
- 宿主优先保留报告编号和正文。渲染受限或空间不足时，会尝试减少分区、改用 ASCII 或省略图示。正文在本地按 UTF-8 计量，飞书上限为 3,000 字节，企业微信为 2,048 字节。[飞书 Webhook 限制](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot.md)适用于整个请求，AICR 按含签名在内的 20,000 字节上限检查。
- PNG 在本地生成，上限为 1,800,000 字节。企业微信接收原图的 Base64 和 MD5 校验值。启用两条消息前请核对[企业微信群机器人说明](https://developer.work.weixin.qq.com/document/path/91770)，并在目标群验证。平台当前的图片上限和显示效果尚未核实。
- 同一合并请求再次评审时，同一群通知目标已确认收过相同附图，本轮可能省图。当前报告仍保留证据。请分别检查上传、正文和附图回执。响应丢失时避免重发图片或正文。若仅上传状态不明且尚未发过群消息，仍可能收到文字摘要。
- 本地 PNG 渲染器繁忙时，AICR 在原有时限内最多重试三次。若持续繁忙，投递记录会显示 `renderer_busy`，本次只发正文。
- 飞书图片上传返回 HTTP 401 或 403 时，投递停止，请检查应用权限。若上传返回 429，AICR 保留拒绝回执，按 `Retry-After` 等待后再发送首条文字卡片。该值支持秒数或 HTTP 日期，缺失或无效时等待 60 秒。期间手动触发同样需要等待。系统不会重复上传图片，也不会重发已被拒绝或结果不明的正文。
- `details_expired` 表示明细到期时仍未发送，投递已停止。`receipt_metadata_failed` 表示平台已确认送达，但 AICR 未能准备图示去重记录。请勿据此重发。

## 绑定已审核的 SDK 输出插件

从 `plugin_instances` 选择经部署锁文件批准的实例。插件清单声明 `output` 贡献和 `egress` 依赖，锁文件的 `allowedDestinations` 列出通道 ID。插件使用通道 ID 获取 `Port.Egress`，宿主用自己保存的评审报告生成 JSON 请求，按已登记的地址发送。插件依次实现 `prepare`、`send`，以及可选的 `reconcile`。开启对账时同时配置同源的 `status_endpoint`。

```yaml
plugin_platform:
  workspaces:
    payments:
      outputs:
        channels:
          # 锁文件允许此插件使用的通道 ID。
          - id: quality-gate
            # 锁文件和插件清单中的 ID。
            plugin_id: example.quality-gate
            binding:
              # 引用该工作区已配置的插件实例。
              instance_id: gate
              # 该实例在清单中公开的输出贡献。
              contribution_id: report
            # 经过批准的报告接收地址。
            endpoint: https://quality.example/aicr/reports
```

重启后继续按保存的意图查询原回执。变更插件包、实例参数或目的地后，旧投递保留原状态与绑定。

## `outputs.template_engine`

| 取值 | 说明 |
| --- | --- |
| `handlebars`（默认） | Handlebars 模板（`*.hbs`）。内置模板位于 `templates/builtin/*.hbs`。 |
| `eta` | 预留——schema 接受，但当前只有 Handlebars 实现，设置后不会生效。 |

按 workspace 覆盖模板：把文件放在 `workspaces/<workspace_id>/templates/` 下。
候选文件名按顺序匹配：`<channel_name>.<kind>.md.hbs` → `<channel_name>.<kind>.hbs`
→ `<channel_kind>.<kind>.md.hbs` → `<channel_kind>.<kind>.hbs` → `<kind>.md.hbs`
→ `<kind>.hbs`。

## `outputs.no_problems` —— 零问题策略

决定一次成功且**无可操作问题**的评审是否通知每个通道。

| `action` | 行为 |
| --- | --- |
| `suppress` | 无问题时不通知。 |
| `publish` | 始终通知，即使零问题。 |
| `publish_if_summary` | 仅在产生了非空摘要时通知。 |

未显式配置时，默认值按 channel kind 区分：托管 problem issue 通道
（`*_problem_issue`）默认 `publish`——必须走发布流程才能把已修复的 issue 关掉；
IM 机器人默认 `publish_if_summary`；其余通道默认 `suppress`。

策略分三层设置，越往下越具体：

1. `outputs.no_problems`（所有通道的全局默认）
2. `outputs.channels[]` 内按通道的 `no_problems`
3. 经由 `workspaces.instances.<id>.outputs.channel_overrides.<channel>.no_problems`
   按 workspace + 按通道覆盖

```yaml
outputs:
  no_problems: { action: suppress }
  channels:
    - name: feishu-code-review
      kind: feishu_bot
      no_problems: { action: suppress }

workspaces:
  instances:
    critical-service:
      outputs:
        channel_overrides:
          feishu-code-review:
            no_problems: { action: publish }   # 该仓库需要审计留痕
```

如果所有选中的 summary 通道都对零问题结果抑制，运行会被记为 skipped，
`skipReason="no_problems_suppressed"`。该策略只控制可见的通知：托管
problem issue 通道仍会在每次真正的零问题评审后对账已有指纹，让经模型确认
已修复的 issue 得以关闭（`resolved_action: none` 可关闭该行为）。

托管汇总 issue 会按逐项确认的修复结果更新。Resolved 节累计保留已修复项、
原位置和诊断摘要，后续更新不会丢失已有进度；关闭时也会同步正文，清空未解决
指纹。尚未关闭的汇总 issue 中，已修复项再次被报告时会移回未解决列表；跨提交时
须确认祖先关系，即使本轮没有新修复项也会更新。其他已修复记录保持原状，已经
关闭的 issue 不参与这次对账。生命周期分析判断原问题的触发机制是否消失，
不要求照单实施每项改进建议。
未确认或缺失的结论会再复核一次，仍不确定则保留。日志用运行、提交和指纹关联
各项结果及原因代码，不记录源码或模型原文。

## `outputs.channels[]` —— 输出目标

每个通道有一个 `name`（被路由和 workspace 输出列表引用）和一个 `kind`。下面的
通用字段对大多数 kind 适用；各 kind 专属字段见对应说明。

### 通用字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | string | 唯一的通道 id。 |
| `kind` | string | 通道类型（见下表）。`gitea_finding_issue` 已移除，请用 `gitea_problem_issue`。 |
| `trigger` | string | 该通道绑定的 trigger 名（用于依赖 VCS 的类型）。 |
| `mention_author` | bool | 在消息中 @ 审查作者。VCS PR/issue 默认 `true`。Slack/Discord/Telegram 配有目录或映射时默认 `true`，未配置时 `false`；其他 IM 见平台接入说明。 |
| `mention_fallback` | enum | `all`（@ 所有人）或 `skip`（找不到作者时不 @）。Slack/Discord/Telegram 仅接受 `skip`。 |
| `author_mappings` | map | Slack/Discord/Telegram 将审查身份映射到原生用户 ID；文件目录使用本地成员 key，API 目录中的值须属于快照成员。 |
| `member_directory` | object | Slack/Discord API 目录或指定身份范围的文件目录；Telegram 使用文件。配置和权限见各平台指南。 |
| `guess_author` | bool | Slack/Discord/Telegram 默认 `false`；启用后，在精确目录匹配失败时使用 workspace 关联和专用身份模型。 |
| `no_problems` | object | 按通道的零问题策略（见上）。 |
| `commit_url_template` | string | 覆盖 push/commit 目标的提交链接。 |
| `revision_url_template` | string | 覆盖 revision 链接（P4/SVN）。 |
| `change_url_template` | string | 覆盖 change 链接。 |
| `marker_prefix` | string | 托管 issue 的标题前缀（例如 `[AICR]`）。 |
| `marker_label` | string | 标识托管 issue 的隐藏 label（例如 `aicr-managed`）。 |
| `labels` | string[] | 要附加的 label。 |
| `label_ids` | int[] | 数字 label id（部分 VCS API）。 |
| `issue_mode` | enum | `per_problem`、`consolidated`（默认）或 `per_commit`。 |
| `issue_link_card` | enum | `brief`（默认）、`titles` 或 `full`。控制 `feishu_bot`、`feishu_app`、`wecom_bot`、`wecom_app` 在与 issue 或 PR/MR 渠道同路由时的链接消息内容。 |
| `resolved_action` | enum | `none`、`close`、`mark_resolved` 或 `delete`。问题被修复时执行的动作。 |
| `assign_committer` | bool | 创建托管 issue 时添加解析后的评审作者（默认 `true`）；规则见下文。 |
| `owners_file` | string | OWNERS 文件路径（默认 `OWNERS`）。 |
| `add_owners_as_assignees` | bool | 把匹配到的 OWNERS 加为 assignee。 |
| `severity_label_prefix` | string | 自动创建 label 的前缀（例如 `aicr:problem:`）。 |
| `severity_label_colors` | map | 自定义 label 颜色（不带 `#` 的十六进制）。 |
| `review_mode` | enum | `auto`（默认）、`review` 或 `comment`。 |
| `review_event` | enum | `COMMENT`（默认）或 `REQUEST_CHANGES`。 |
| `review_update_strategy` | enum | `always_new` 或 `update_existing`（默认）。 |
| `notify_feishu` | object | 可选的 issue 创建时飞书通知（`webhook_url_env`、`secret_env`）。 |

### Issue 指派

GitHub/Gitea 托管 issue 按事件 login、`outputs.author_resolution.email_mappings`、head 提交关联账号、push 保留的 pusher 依次解析。有 head-commit 元数据的 push 使用该提交作者；PR 事件优先使用 PR 作者，之后才回退到事件发送者。Git 显示名不作为平台 login。GitHub 查询 `/repos/{owner}/{repo}/commits/{sha}`，Gitea/Forgejo 查询 `/repos/{owner}/{repo}/git/commits/{sha}`，使用输出仓库及凭据，每次评审缓存查询结果。

`email_blacklist` 和 `assign_committer: false` 都会阻止作者查询与兜底；OWNERS 指派独立处理。身份无法解析或查询失败时不添加作者。仅明确的 HTTP 422 assignee 校验错误触发一次无 assignees 的创建重试；其他错误向上传递。已有 issue 的 assignees 保持原值。

发布账号需要指派权限，目标用户也必须满足仓库的指派条件。GitHub/Gitea 可能在发布账号权限不足时静默忽略指派，应核对创建结果中的 assignees。私有 GitHub 仓库查询提交还需要 Contents read 权限。GitLab 当前仅支持 MR 讨论/评论，未实现 issue 创建和指派。

### 通道类型

| Kind | 说明 |
| --- | --- |
| `slack_app` | Bot API 推送到已加入的 Slack 频道；见[接入与命令](/zh-cn/integrations/slack/)。 |
| `discord_bot` | Bot API 推送到 guild 普通文字频道；见[接入与命令](/zh-cn/integrations/discord/)。 |
| `telegram_bot` | Bot API 推送到 private/group/supergroup；见[接入与命令](/zh-cn/integrations/telegram/)。 |
| `gitea_pr_review` | Gitea/Forgejo PR 上的行内评论。 |
| `github_pr_review` | GitHub PR 上的行内评论。 |
| `gitlab_mr_review` | GitLab MR 上的行内评论。 |
| `gitea_problem_issue` | 按 problem 指纹创建/关闭的 Gitea 托管 issue。 |
| `github_problem_issue` | 按 problem 指纹的 GitHub 托管 issue（不支持删除——GitHub 不允许）。 |
| `gitlab_problem_issue` | 按 problem 指纹的 GitLab 托管 issue（assignee 必须是项目成员；CE 实际只支持单个 assignee；delete 需要 owner/admin）。 |
| `gitea_issue` | 把汇总评审作为评论发到既有 Gitea issue。 |
| `github_issue` | 把汇总评审作为评论发到既有 GitHub issue。 |
| `feishu_bot` | 通过自定义机器人把汇总问题推送到飞书群。 |
| `feishu_app` | 通过自建应用机器人发送共享飞书报告卡片；见[配置和成员匹配](/zh-cn/integrations/im-bots/#飞书自建应用)。 |
| `wecom_bot` | 通过 webhook 把汇总问题推送到企业微信群。 |
| `wecom_app` | 通过企业微信自建应用把汇总报告发送给指定成员或一个应用群聊；见[IM 机器人](/zh-cn/integrations/im-bots/#企业微信自建应用)。 |

### `review_mode` —— PR review API 策略

适用于 `*_pr_review` / `*_mr_review` 类型：

| 取值 | 行为 |
| --- | --- |
| `auto`（默认） | 先尝试 PR review API；403/422 时回退到 issue 评论。 |
| `review` | 始终使用 PR review API，不回退。 |
| `comment` | 始终发普通 issue 评论，不用 review API。 |

与之配套的 `review_event` 字段控制 review API 使用的事件类型：`COMMENT`（默认）
或 `REQUEST_CHANGES`。

### PR review 摘要更新策略

`review_update_strategy` 控制跨 push 时 PR 摘要的行为：

| 取值 | 行为 |
| --- | --- |
| `always_new` | 每次 push 都创建新的 review/评论（旧行为）。 |
| `update_existing`（默认） | 找到并更新 PR 上前一次的 AICR 摘要评论。未解决的问题保留；已解决的问题标 ✅；新问题打上引入它的 commit 标记。 |

AICR 通过由 `marker_prefix`/`marker_label` 派生的稳定**托管评论标记**识别自己的
评论，因此只会更新 AICR 自己的摘要评论，其他评论原样不动。

## `outputs.routes` —— 把结果送到正确的通道

路由把评审输出（`line_comments` 和 `summary`）映射到通道列表。`default`
对每个事件生效；`rules[]` 针对特定 trigger 或 target kind 覆盖。

```yaml
outputs:
  routes:
    default:
      line_comments: [gitea-pr-review]
      summary: [gitea-pr-review]
    rules:
      - match:
          trigger: p4-main
          target_kind: commit
        summary: [feishu-code-review]
      - match:
          trigger: github
          target_kind: push
        summary: [feishu-code-review, github-problem-issues]
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `default.line_comments` | string[] | 行内评论的通道。 |
| `default.summary` | string[] | 汇总摘要的通道。 |
| `rules[].match.trigger` | string | 匹配来自该 trigger 名的事件。 |
| `rules[].match.target_kind` | string | 匹配某种 target kind（例如 `commit`、`push`、`pull_request`）。`pr` 会被归一化为 `pull_request`。 |
| `rules[].line_comments` | string[] | 覆盖匹配事件的行内评论通道。 |
| `rules[].summary` | string[] | 覆盖匹配事件的汇总通道。 |

按 workspace 的输出列表（`workspaces.instances.<id>.outputs.line_comments`
与 `.summary`）对该 workspace 优先于全局路由。

## label 管理（`review.labels`）

AICodeReviewer 可以基于 label 跳过评审，并在处理时自动给 PR/MR/issue 打标签。
这一段位于 `review`（不是 `outputs`），但与输出分发紧密相关。

```yaml
review:
  labels:
    ignore: ["aicr:ignore", "aicr-ignore"]   # 命中任一 label 即跳过评审
    auto_tag: "aicr"                         # AICR 启动时打的固定 tag
    reviewed_tag: "aicr:reviewed"            # 评审完成时打的 tag
```

| 字段 | 行为 |
| --- | --- |
| `ignore` | 在 webhook 层检查。如果 PR/MR/issue 带有任一所列 label，AICR 立即返回，不调度评审。 |
| `auto_tag` | 由输出分发器（`gitea_pr_review`、`github_pr_review`、`gitlab_mr_review`、`gitea_issue`、`gitea_problem_issue`、`github_problem_issue`、`gitlab_problem_issue`）在发布时打上的固定 tag。不存在则自动创建。 |
| `reviewed_tag` | 评审完成时打上的 tag。 |

所有字段都支持全局 → workspace 级的覆盖层次。

## 托管 problem issue 的生命周期上限

按 PR 或 MR 编号汇总的 `consolidated` 报告在同一提交收到相同内容时跳过重写。重评可更新诊断，未再次列出的问题继续保留。空结果只有在确认新提交位于旧提交之后、且复核者确认问题已修复时才能关闭旧问题。旧提交迟到或无法确认先后关系时保留原报告。开放报告中已解决的指纹再次出现时恢复为开放状态。

`gitea_problem_issue`、`github_problem_issue` 与 `gitlab_problem_issue` 通过仅列出最近的开放 issue 来
回收陈旧的托管 issue。上限位于 `review.problem_issue`，可按 workspace 收紧。

```yaml
review:
  problem_issue:
    max_recent_issues: 30   # 默认；有效范围 1..200

workspaces:
  instances:
    latency-sensitive-service:
      review:
        problem_issue:
          max_recent_issues: 10
```

如果仓库的开放托管 issue 多于上限，超出最近窗口的指纹在该轮不会被去重或关闭。
后续运行——或临时调高上限——可用于大批量清理。

如果某个配置的输出通道无法发布，AICR 会记录该通道失败并继续尝试其余已路由通道。
当所有分发尝试都失败时，运行被记为 skipped，
`skipReason: output_dispatch_failed`（而非 `review_orchestration_failed`），
这样评审结果与失败原因仍然可见，又不会污染 trigger 队列。

## 非 PR 目标链接

内置模板渲染 `target.markdownLink` / `target.displayText`，而不是默认每次评审都是
PR。Gitea、Forgejo、GitHub、GitLab 的提交链接由 trigger 的 `base_url`、仓库和
revision 推导。P4/SVN/内部系统可通过 trigger 的 `change_url_template` 或
`revision_url_template` 提供显式 URL 模板（变量在替换前会做 URL 编码）：

```yaml
triggers:
  - name: p4-main
    kind: p4
    change_url_template: "https://swarm.example.com/changes/{{revision}}"
  - name: svn-main
    kind: svn
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
```

## 接下来看哪里

- 完整的按通道字段约定，包括 agent 用来获取更多上下文的 MCP 工具约定，见
  [输出通道](/zh-cn/integrations/output-channels/)。
- trigger 侧的 URL 模板与文件过滤器，见
  [VCS 提供商](/zh-cn/integrations/vcs-providers/)。
