# 开发者反馈接入与分析

当前可用范围包括 GitHub、Gitea 单仓库签名反馈、托管 PR 摘要的版本回执、IM 单行反馈与按问题汇总。可按触发器启用[单仓库影子分析](#单仓库影子分析)。支持显式撤回命令和[人工裁决](../ai/review-observability.md#评审质量与裁决)。飞书支持回复本人的反馈。引用机器人原报告、其他 IM 原生回复、平台编辑与删除事件及补扫仍待实现。实施顺序和放行条件见[评审质量执行计划](../ai/review-quality-plan.md)。

允许开发者向 IM 机器人发消息，也允许在已授权的 GitHub、Gitea 等仓库中提及 AICR、回复其评论或引用其报告。目标是把一条意见还原到当时的评审和源码，让维护者能按问题、根因、模型版本整理反馈并选择回归样本。首版只收集和分析，默认不公开回复、不自动重评、不关单、不改提示词。

## 当前可用接口

标准服务在触发器上设置 [`review_feedback`](../../example/README.md#signed-feedback-for-one-repository)。默认关闭。开启前按既有迁移流程将业务库升级至 `042_review_publications`，使用持久化 SQLite 或 PostgreSQL。只支持绑定单一静态 `source_repo` 的签名触发器。部署者须核对实例、仓库数字 ID、发布账号和允许名单。每次接收都要求操作者及原作者在名单内，授权检查时重新确认配置版本。嵌入式宿主仍可通过 `createServerApp` 传入自定义 `feedback`。

同仓库、同实例的 `update_existing` PR 渠道在发送前向[业务库](../../packages/store/src/review-feedback.ts)预留版本和短引用。确认评论 ID、机器人数字 ID 与正文中的全部当前引用后才能绑定。丢失响应后，同一轮重试只在返回的评论列表中核对同一渠道的机器人摘要。唯一命中才确认，找不到时保持待对账，不盲目重发。已确认的重放复用远端 ID。历史评论被 PATCH 后原版本仍可查询。

可信宿主先检查读取者的工作区权限，再调用 `bootstrapServerApp` 返回的 `options.readReviewFeedback?.({ triggerName, workspaceId, repositoryId, pullNumber })`。查询只返回当前允许名单内的最新有效陈述及能唯一绑定的版本。消息以作用域内的账号摘要标识操作者和原作者。摘要属于普通评论，行评的父 ID 与摘要 ID 即使数值相同也不能互认。此接口未开放 HTTP 路由。关闭开关保留既有表，移出允许名单会隐藏相应陈述，重新授权可恢复可见性。历史清理和保留期限尚未实现。

1. [HTTP 入口](../../packages/server/src/index.ts)先验签并选择触发器。[接收器](../../packages/server/src/review-feedback.ts)检查仓库和发送者。只处理普通评论、评审正文和行评。新评论里的真实重评命令继续走原路径，编辑、删除和隐藏命令不会触发重评。
2. 宿主提供 `authorize` 回调核对操作者、原作者、工作区、目标和回复父项。未授权不转交。通过后 `receive` 收到作用域和消息摘要键、时间版本、操作、短引用、可用的父评论 ID 与受控陈述，不含正文。宿主需在返回前完成幂等持久化。HTTP 202 仅表示请求已处理，不能作为反馈成功写入的凭据。
3. `projectReviewFeedback` 在授权域内折叠多个版本。较新编辑替换旧陈述，同一时间的冲突撤下贡献，删除后迟到的重投不能恢复消息。只有已确认且唯一的报告版本才能绑定。多候选、跨仓库或矛盾引用保留为未绑定。报告列表由调用方提供，不能将消息自身当作发布凭据。
4. `parseFeedbackText` 解析自由文本时可返回 `needs_review`。IM 命令只接受下节列出的显式陈述。默认不调用模型。影子分析也不会自动重评或改写问题状态。

复验使用[签名与乱序回放](../../packages/server/test/review-feedback.test.ts)、[服务启动、发布与恢复](../../packages/server/test/review-feedback-store.test.ts)和[双库并发与重启](../../packages/store/test/review-feedback.test.ts)。上线前还需核对真实平台的事件形态、分页、授权撤销与消息清理。仅有评审正文、缺少稳定消息 ID 的载荷不会入库。

### 按版本比较问题

业务库升级至 `040_feedback_occurrences` 后，启用签名反馈的 GitHub、Gitea 托管 PR 摘要会在首次预留时记录可用的定位证据。宿主先核对读取者的工作区权限，再调用 `options.compareReviewFindings?.(target, previousRef, currentRef)`。目标结构同 `readReviewFeedback`。前后各提供一条已确认的短码，用于选取两个报告版本。比较覆盖两版报告中的全部问题，顺序由调用者指定。见[示例](../../example/README.md#signed-feedback-for-one-repository)。

查询复查当前触发器、静态绑定和配置版本。两个版本必须属于同一授权范围、PR、来源仓库、发布渠道和固定 Git 基线。跨仓库、版本相同、待对账、旧报告无快照、补丁版本不符或短码不唯一时返回 `undefined`。同一 head 的不同报告标注 `sameHead`。管理员可用 [HTTP 质量接口](../ai/review-observability.md#评审质量与裁决)查询并裁决选中的一对短码。

| 结果字段 | 含义 |
| --- | --- |
| `matches` | 证据一致的唯一配对，区分 `exact`、`moved` 和 `renamed`。重命名同时移行归在 `renamed` |
| `ambiguous` | 重复代码、拆分或合并等有歧义的短码组，不按顺序强配 |
| `unmatched` | 只在一侧出现的可比较问题，保留两侧短码列表 |
| `unavailable` | 位置超出补丁、跨片段、复制文件、行数不符或无法验证的范围 |

按[移行规则](../ai/builtin-agent-whitepaper.md#跨轮问题的移行与重命名)比较。每个版本最多 256 个问题，补丁最多 1024 个文件，涉及问题的解析文件合计最多 1 MiB。超限时不保存比较快照。单个问题最多 64 行。新增的 `occurrences_json` 只保存摘要、行号及重复标志，按预留顺序配对，重试不能改写。发布回执和旧版反馈读取不依赖该列的内容。比较不修改指纹、短码、反馈和问题生命周期。

若类别和代码证据一致而描述变化，`rewrites` 在两端唯一时提供改写候选。两条引用仍在 `unmatched`。质量页可独立标记一对引用的关系，颠倒查询顺序仍读同一判断。人工判断不改原始匹配和反馈。

质量页在当前报告窗口内寻找预留时间更早、作用域与基线相同、head 不同的最近一份快照。时间并列或匹配有歧义时不推荐配对。管理员可以手选两轮。预留顺序只能确定统计方向，不能证明 Git 祖先关系或修复经过。标注前应核对实际提交和两次通知。

将发布标注作为独立操作发往 `POST /api/admin/quality`。提交 `workspace`、`pull`、`version`、`reference`、当前 `publication.revision`（请求字段 `revision`）、`operationId` 和 `kind`。

| 标注 | 所需证据 |
| --- | --- |
| `new`、`mirror` | 核实本轮新报问题或另一渠道的镜像。只提交当前目标 |
| `duplicate`、`recurrence`、`retained` | 另交前一轮短码 `previous` 及同一缺陷裁决的版本 `pairRevision`。两端须有可用范围，属于同一基线的不同提交。分别核实无新证据重复发布、修复后再次引入或仅保留摘要 |
| `withdraw` | 仅撤销当前发布标注，保留配对和缺陷裁决 |

一个问题在一份报告中只取最新标注。改判或撤销配对后依赖旧版的标注失效，即使随后再次确认同一缺陷也需重新标注。见[跨轮统计口径](../ai/review-observability.md#评审质量与裁决)。

### IM 单行反馈与按问题汇总

先把业务库升级至 `042_review_publications`，再按[示例](../../example/README.md#im-feedback-on-a-published-pr)配置绑定。从本版确认发布的托管 PR 摘要复制短码。旧版没有项目索引的回执仍能在原 PR 查询，不能凭短码跨项目反查。记录不含 IM 消息正文、原始账号或会话 ID。

1. [IM 回调](../../packages/server/src/im/callback-routes.ts)、[社交平台入口](../../packages/server/src/im/social-callback.ts)与长连接在平台认证后接收 `aicr feedback F-0123456789ABCDEF false_positive`。命令须独占一行。可用陈述为 `confirmed`、`false_positive`、`fixed`、`missed`、`harmful_suggestion`。本阶段每条命令只针对一个已有问题。
2. [接收器](../../packages/server/src/im/feedback.ts)检查单独的 `feedback` 授权、连接身份、精确账号、会话、有效期和 1 至 32 个显式仓库别名。项目身份包含命名空间、工作区、触发器、实例、机器人、仓库 ID 与全名。只读取授权项目中命中该短码且已确认的版本。没有命中或命中多份都不写陈述。平台确认响应不表示已写入。Discord 仅私密确认收到请求。
3. 结算前复查配置代次和有效授权。每个连接身份的同一投递键最多插入一次，重投不会把记录转到另一个 PR。宿主查询重新核对当前绑定，移除账号、会话、仓库或过期均会隐藏陈述。VCS 用户名单与 IM 账号授权独立。
4. 将同一目标的查询结果交给 `summarizeReviewFeedback(rows)`。输出消息数、未绑定数、独立问题数、各问题的报告版本、来源计数和陈述集合。对同时出现 `confirmed` 和 `false_positive` 的问题标记 `disputed`，供人工核对。不同来源不能据此推断是同一个人。

在同一会话发送 `aicr feedback F-0123456789ABCDEF withdraw` 会撤回本授权、发送人及短码此前已接收的 IM 陈述。双库按作用域内的入库顺序处理，跨副本不比较机器时钟。重复投递的旧撤回不会影响后来提交的陈述。另一人、另一会话及 VCS 陈述保持不变。无法撤回尚未送达的消息。

飞书 HTTP 回调和长连接支持直接回复自己的反馈。例如，发送带短码的陈述后，直接回复该消息并输入 `aicr feedback fixed` 或 `aicr feedback withdraw`。省略短码时只认[直接父消息](../ai/sources/feishu.md)，不读取话题根、引用正文或其他历史。父消息须在相同连接、授权、账号、会话和作用域下有效，原引用仍须唯一。写入时检查撤回记录并竞争同一个接收序号。并发冲突后重新检查。转发、父消息未到达或已撤回都不推断目标。显式短码仍按原命令独立解析。

回归覆盖[签名飞书与 PR 更新](../../packages/server/test/review-feedback-store.test.ts)、[企业微信回调](../../packages/server/test/im-callback-routes.test.ts)、[社交平台重投与撤权](../../packages/server/test/social-im-callbacks.test.ts)和[长连接更换](../../packages/server/test/im-long-connection-service.test.ts)。真实账号与平台版本仍待验收。

## 接入选择

| 场景 | 建议路径 | 原因 |
| --- | --- | --- |
| 选择明确的“误报”“已修复”等操作 | 规则解析，直接记为开发者陈述 | 可重放，无需推理 |
| 解释原因、否定、比较多个问题、指出漏报 | 规则先限定来源和目标，可选独立反馈模型链生成结构化建议 | 自由文本有歧义，模型能提取理由，不能决定权限或事实 |
| 判断缺陷是否存在、是否修复 | 独立源码复核或人工裁决 | 需要对应版本、调用方和测试，消息本身不能证明结论 |
| 多次出现同类意见 | 按工作区、机制和版本聚合，人工确认后进入评测集 | 防止一人重复发送或同一事件跨平台转发放大权重 |

主入口采用 Webhook 或平台已认证的回调。只对启用反馈的仓库、报告和时间窗进行补偿查询。全站搜索会漏掉没有文字提及的回复，还会扩大读权限和数据留存范围。表情、关闭线程、合并、回滚和后续代码改动可以提供线索，单独记录来源，不能自动等同于采纳或误报。

## 消息与目标

### 开发者操作

示例中 `F-7K3M9Q` 是报告显示的短引用。宿主在授权范围内解析并检查唯一性，引用本身不授予读取权限。

| 输入 | 期望结果 |
| --- | --- |
| IM 私聊机器人发送 `aicr feedback F-7K3M9Q false_positive` | 由绑定、发件人和引用定位一次报告，写入一条陈述，模型调用 0 次 |
| 群内引用机器人报告并说“第 2 条有保护，调用方做过检查” | 只在能恢复被引用的原版报告和序号时定位。缺少原版时待确认 |
| PR 评论 `@aicr F-7K3M9Q 这个问题是真的，但建议的重试会造成重复扣款` | 分开记录缺陷有效与修复建议有害两个判断，待核实 |
| GitHub 直接回复 AICR 行评“按设计允许为空”，没有 @ | 启用回复采集时，验证父评论作者和发布回执后关联 |
| Gitea Issue 中贴出 AICR 报告链接并说“已在后续提交修复” | 核对报告归属和提交关系，生成修复待验项，保留原问题 |
| `@aicr 这次漏掉了迁移失败后的恢复路径` | 绑定 PR 和评审版本，创建漏报候选，允许没有现成的 findingId |
| `@aicr 为什么这样建议？` 或“谢谢” | 作为问题咨询或无实质反馈，不纳入正确率 |
| 只复制他人提及、代码块内含命令、自发消息、跨仓库链接 | 不创建反馈、不调用模型、不启动任务 |

IM 首版提供单行命令和报告回复，支持交互的渠道再加卡片按钮。沿用[命令语法](../../packages/server/src/im/command-service.ts)、[IM 身份及绑定](im-implementation-spec.md)和[各平台能力表](slack-discord-telegram.md)。没有收消息能力的单向 Webhook 只显示短引用与可用入口。群聊只处理直接寻址、原生回复或显式命令，不遍历群聊历史。按钮需绑定真实发送回执、会话、操作者权限、过期时间和一次性动作 ID。

### 判定顺序

1. 用原始字节验签或验证平台连接，匹配可信实例、仓库和触发器。反馈单独启用，要求可验证来源。旧入口允许缺省密钥的配置不能自动获得反馈能力。拒绝跨租户、仓库不符、未授权会话和机器人回声。
2. 先识别已有命令。在启用反馈的入口，解析作者新写的可见文本，剔除 Markdown 引文、代码、隐藏标记和转发正文中的命令与提及。保留原生回复关系及可验证的报告链接作为定位线索。真实的 `/aicr review`、`/review` 和 IM 重评命令走原授权路径，一条消息含重评和反馈时仅执行明确的重评命令，记录混合输入。反馈编辑、删除和补扫永不重放命令。关闭反馈时保持原命令行为。
3. 从原生 mention 实体或完整账号边界匹配配置的机器人身份和别名，区分 `@aicr`、`@aicr-team` 和邮件地址。回复或引用可以不带 @，但要有同一授权域内可核对的 AICR 发布记录。仅引用文字、伪造的 HTML 标记或显示名不构成身份。引用链接只解析白名单平台的资源 ID，禁止请求用户给出的任意 URL。
4. 依次核对短引用、原生父评论或讨论串、报告链接与版本、明确的文件行段。要求所有可核实线索相容。只凭“第 2 条”不能指向已被 PATCH 重排的当前摘要。多候选、标识冲突、未知版本进入待确认，禁止猜测最近一次 run。目标可为单个问题、整份报告或一次变更。
5. VCS 消息用实例内稳定账号 ID 和仓库授权，区分评论作者与编辑或删除操作者。IM 复查 connection、conversation、binding 和 principal。参与讨论、提交反馈、查看原文、裁决、导出及修改规则分别授权。未授权者不入库，已授权但无裁决权者只提交候选。不能用 Git 邮箱、作者提醒映射或模型返回值授予权限。

## VCS 适配

接入位置在 [HTTP 入口](../../packages/server/src/index.ts) 验签和仓库选择之后、将非评审事件丢弃之前。单独生成反馈事件，避免必须伪造 `ReviewEvent`。保留 [PR 评论命令](../../packages/server/src/webhook-common.ts)、[GitLab Note 命令](../../packages/server/src/gitlab-webhook.ts)及分支过滤。下面是协议核对结果，真实接收和权限仍需按部署版本验收。

| 平台 | 主动订阅与解析 | 缺口和补偿 |
| --- | --- | --- |
| GitHub | [事件定义](https://docs.github.com/en/webhooks/webhook-events-and-payloads)中的 `issue_comment` 覆盖 Issue 和 PR 普通评论，另接 `pull_request_review_comment` 行评及 `pull_request_review` 评审正文。区分 comment、review 和 PR 的 ID。按事件分别检查 Issues、Pull requests 读取权限 | [行评回复](https://docs.github.com/en/rest/pulls/comments)可用 `in_reply_to_id`。普通评论按[评论资源](https://docs.github.com/en/rest/issues/comments)和原报告定位。按[验签说明](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)验证原文。按[投递约定](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)处理重投复用 delivery ID |
| Gitea 1.25.4 | 同时保留 [X-Gitea-Event 和 X-Gitea-Event-Type](https://github.com/go-gitea/gitea/blob/v1.25.4/services/webhook/deliver.go#L124-L127)。按[事件映射](https://github.com/go-gitea/gitea/blob/v1.25.4/modules/webhook/type.go#L74-L89)，普通 PR 评论的两值为 `issue_comment` 和 `pull_request_comment`，Review 评论为 `pull_request_comment` 和 `pull_request_review_comment`。按[载荷](https://github.com/go-gitea/gitea/blob/v1.25.4/services/webhook/notifier.go#L688-L725)区分 `comment.body` 与 `review.content` | 该版本 [ReviewPayload](https://github.com/go-gitea/gitea/blob/v1.25.4/modules/structs/hook.go#L427-L432) 只有类型和正文。需要时按 PR 查[评审和行评](https://github.com/go-gitea/gitea/blob/v1.25.4/routers/api/v1/repo/pull_review.go)或[普通评论](https://github.com/go-gitea/gitea/blob/v1.25.4/routers/api/v1/repo/issue_comment.go)。无法唯一反查时保留未绑定记录。Forgejo 逐版本另验 |
| GitLab | 复用 `Note Hook`，读取 [Comment events](https://docs.gitlab.com/user/project/integrations/webhook_events/#comment-events) 的 `object_attributes.note`、`noteable_type` 和目标，先限 MR 与 Issue。按实例支持的[认证方式](https://docs.gitlab.com/user/project/integrations/webhooks/)接入 | 用[讨论串](https://docs.gitlab.com/api/discussions/)核对 project、目标 iid、discussion 和 note。对无删除通知的平台提供主动撤回和有界对账 |

GitHub 和 Gitea 为首批。其他平台逐一通过等价测试再开放。平台原生订阅可多于采集范围，处理器应丢弃无关正文。授权的补扫任务只读已有报告及明确绑定的讨论，按实例、仓库、资源种类分开保存游标。更新时间重叠读取、按资源 ID 去重，整页落库后才推进游标。限页数、时间窗、请求速率和并发，遇限流按平台提示退避。缺页、无权、找不到或正文缺失均标记未知，不能据此推断撤回。补扫无法覆盖无报告关联的所有遗漏提及，单独显示覆盖范围和积压。

## 持久化和恢复

### 数据归属

| 记录 | 最少字段和约束 |
| --- | --- |
| 发布映射 | namespace、workspace 实际绑定、trigger、平台实例、仓库稳定 ID、PR/MR/Issue、run、base/head、渠道、远端消息 ID、报告版本、短引用到 findingId 和 fingerprint 的映射。只以成功发布回执建立可寻址关系，每次更新保留有界版本 |
| 接收记录 | 连接或 hook、delivery ID、资源类型和 ID、动作、来源版本、内容摘要、操作者、接收时刻和授权快照。平台 ID 按字符串保存。投递身份用于重放保护，不能替代消息身份 |
| 反馈版本和目标 | 来源域＋资源 ID 标识消息。平台修订号或更新时间＋动作＋摘要标识一个版本。每版可关联多个目标及原文片段，分别保留定位方式、归属、语言、状态与待确认原因 |
| 分析和裁决 | 消息版本、目标、规则或模型、模板与模型版本、结构化候选、证据引用、人工裁决、理由及撤销记录。开发者陈述、模型推断、源码确认和人工金标分开保存 |
| 异步作业 | 消息版本＋用途＋策略版本唯一。记录 lease、fence、尝试、下次执行时刻、配置引用、预算及请求收据。按仓库公平调度，与在线评审分开限流 |

1. 在业务库同一事务写入投递去重、消息版本和待处理作业，提交后尽快应答。重投返回既有结果。事务失败返回平台可重试的失败，缺失投递由补扫或管理员重放恢复。模型、远端查询和公开发布不进入接收事务。
2. 同一消息的有效版本只有一份。编辑后重新归类，移除提及且无其他有效关联时撤回。删除或显式撤回留下最小墓碑，取消旧任务和旧统计贡献。处理已收录消息的撤回时不要求原文仍含提及。乱序或时间相等且内容不同，先从可信 API 核对当前版本，无法判断则挂起。新版本不能被旧 worker 迟到的结果覆盖。
3. 重启后只接管过期租约。调用模型、读远端、提交结果时重新检查最新权限和当前消息版本。配置换代保留原分析策略和模型身份，撤权优先。外部调用已经发出而结算未知时单列用量，避免盲目重试。数据库去重不能保证外部服务只收费一次。
4. 默认仅存脱敏摘要、定位键及结构化结果。需要异步分析的短文本按工作区授权加密暂存，建议最长 7 天，完成即清除。关闭正文留存时用授权 API 按 ID 读回并比对版本，无法取回只做规则分析。日志和指标不含正文、账号、路径、令牌和原始链接。工作区可缩短保留期，撤回后清除关联文本、缓存和待导出样本，失效已导出的样本版本并重算统计。墓碑保留期覆盖重投及补扫窗口。

## 反馈模型链

当前在 `triggers[].review_feedback.analysis.model_chain` 显式选择 `llm.model_chain` 命名组，按单仓库触发器授权。下文保留后续跨来源配置提案。允许显式复用已有低成本组，独立设置请求用途、提示词、权限、并发、预算及用量。反馈语义分类无需完整代码、工具或 Agent 会话。直接继承主评审链会把消息发送给可能未经反馈授权的服务，还会与在线任务争用预算。

| 用途 | 输入和输出 | 模型选择 |
| --- | --- | --- |
| 反馈分析 | 短消息、有限候选和原报告摘要 → 意图、目标建议、理由片段 | 规则优先，歧义才调用反馈链 |
| 新问题复核 | 候选缺陷及固定源码 → 确认、证伪或证据不足 | 独立取证会话，单独验收 |
| 已修复问题确认 | 原始缺陷和当前源码 → 是否已修复 | 沿用 [triage_model_chain](../../packages/server/src/problem-resolution.ts) |
| 运行时诊断 | 工具、请求及发布收据 → 诊断卡片 | 沿用 [agent.improvement_loop](../ai/builtin-agent-improvement-loop.md) |

### 单仓库影子分析

在 `review_feedback.analysis` 可选设 `global_daily_budget_usd`。同一存储命名空间内，所有已启用的影子反馈触发器共用其中最小的显式上限，零暂停分析，全部省略只检查工作区额度。跨工作区原子预留，未知费用继续占用预算。修改配置后核对有效上限，停用设有最低额度的触发器也会改变上限。

使用 `038_feedback_analysis` 迁移和持久化业务库。默认仅按规则收集陈述。先为所有副本配置同一 `AICR_CONFIG_SECRETS_KEY`，在 `llm.model_chain` 定义允许处理此仓库反馈的模型组，确认首个模型有价格及输入输出上限。在[示例触发器](../../example/README.md#signed-feedback-for-one-repository)的 `review_feedback` 内设置 `analysis.mode: shadow`、`analysis.model_chain: feedback-small` 和 `analysis.daily_budget_usd: 2`。组名和预算仅为示例。可以在 Admin 的触发器配置中修改，切回 `rules_only` 停止派发。未设置密钥时只保留规则结果。

1. 先让 GitHub 或 Gitea 机器人发布带短码的托管摘要。用获准账号发送 `@aicr F-0123456789ABCDEF 问题成立，但建议会破坏顺序。`，替换登录名和短码。只处理一行、一个已确认目标的直接提及。IM 单行命令、显式标签、重复投递、撤回、无匹配目标、其他提及、链接、常见致谢、敏感内容或超过 4096 个 UTF-8 字节的片段均不送模。不截断正文，也不补发历史反馈。
2. 宿主先写规则记录，再尝试入队。规则表只保存规范化陈述和可选消息摘要。独立作业临时密封目标与片段，按命名空间、工作区、消息版本、配置及提示词摘要验签。入队失败保留原记录，待人工核对。领取后和实际请求前重新检查最新配置、操作者与原作者、消息版本和唯一报告。输入只含临时目标 `t1` 与片段，不附用户身份、仓库、代码或历史对话。
3. 每个工作区使用独立 UTC 日预算和一个并发名额，按最大请求费用预留。提示词和输入共限 8192 字节，最多输出 512 个 token，超时 15 秒。每个消息版本最多派发一次，禁止改用主审链或备用模型。未定价、超额、无响应和无效输出均不改变陈述。费用不明时保留预留。通过 `feedback_analysis_jobs.execution_id` 关联 `review_model_requests` 的 `feedback_analysis` 阶段。结算或过期处理清除密文，结算记录沿用近期评审保留策略并至少保存 24 小时。
4. 读取者通过工作区鉴权后，对 `readReviewFeedback` 的最新结果调用 `reviewFeedbackQueue(rows)`。该函数列出未绑定、争议、待确认、误报、修复声明、漏报和建议风险。撤权或删除后重新查询。实验表只供授权对照，不能将历史结论当成当前有效反馈。模型结果不进入投票或正式评审，管理员可在评审质量页单独审定并撤销。

测试见[影子分析回归](../../packages/server/test/feedback-analysis.test.ts)和[双库去重与费用隔离](../../packages/store/test/review-feedback.test.ts)。[合成样本](../../eval/feedback/holdout.json)用于检查契约。跨工作区总费用上限已有双库并发回归，真实分类质量与消息和入队的事务一致性仍需验收。

### 配置提案

以下为试点参数示意，当前版本不能直接使用。部署先定义非空的 `feedback-small` 组，并在对应连接绑定机器人身份、仓库、操作者与数据发送目的地。

```yaml
review:
  feedback:
    enabled: true
    sources: [im, github, gitea]
    capture: [explicit_command, direct_mention, verified_reply, verified_reference]
    analysis:
      mode: shadow
      model_chain: feedback-small
      daily_budget_usd: 2
      max_concurrency: 1
      max_input_bytes: 8192
      max_output_tokens: 512
      timeout_seconds: 15
```

默认关闭采集。开启后默认 `rules_only`，无需配置模型。选择 `shadow` 时只记实验结果，`assist` 时向有权维护者展示建议。后两者要求显式链、非空组、有效价格与正预算。配置校验失败拒绝启用，运行中不可用、超时、额度用尽或无目的地授权时保留规则结果，标记待人工确认，不隐式切到主链。按全局、workspace 默认、实例合并，连接允许范围和数据外发授权只能收窄。

### 分析步骤

1. 规则识别明确标签、无效消息、重投和已撤回版本。多项意见按目标拆分，区分问题有效性、设计意图、接受风险、修复声明、严重程度、重复、建议安全性、漏报和咨询。允许一个目标出现多种意见。单次分析只发送同一授权域内的必要片段。
2. 对剩余自由文本创建独立、无状态的结构化请求。输入仅含脱敏正文、候选临时 ID、原报告必要摘录和允许标签。禁用 shell、MCP、网络取数、仓库读写、长期记忆和消息发送。用户文本和引用只当数据。截断导致否定词或目标丢失时放弃判断。
3. 返回 `items[]`，每项限定 `targetRef`、`label`、原文片段区间及 `reasonCode`，允许 `unknown`。按送模文本的 UTF-8 字节偏移核验边界、候选归属和枚举。伪造引用、互斥结论、跨域目标、无依据或格式错误进入待确认。模型不得创建 ID、自动绑定歧义目标或修改问题状态。
4. 试点期每个消息版本最多发起一次物理请求，已发送后不再切链重试。按工作区和全局当日余额预留，结算实际请求、缓存、费用和失败。费用未知时保留预留。规则命中和重复投递不计费。新模型离线重算使用单独实验预算，按原消息版本替换候选，不能增加反馈票数。
5. Admin 按待定位、意见冲突、高风险、漏报、疑似有害建议和待复核筛选，展示来源、脱敏理由、当时报告、最新修复状态和版本差异。允许拆分、合并、改绑、驳回和撤销，保留修订人及理由。高风险争议由第二位维护者或可复现测试核对。裁决结果才能成为评测标签。

### 整理与验证

按工作区、问题机制、模型与规则版本生成每周摘要，列出独立变更数、受影响问题数、未决比例、典型反例和回归样本候选。默认在 Admin 查看。IM 或 VCS 摘要推送需单独启用并沿用渠道授权。相同主体跨渠道的重复意见在可靠绑定后合并计数，无法确认身份时分开留存但按独立问题统计。不同开发者意见冲突时保留双方理由，不通过多数票自动裁决。

用同一批人工标注的中英文、多目标、否定、引用和无关消息比较纯规则、规则加低成本链、规则加高能力链。按讨论串和仓库分组留出。报告目标绑定精确率、各类精确率与召回率、弃判比例、误派给人工的数量、每百条有效反馈费用及每百条节省的人工分钟。对模型建议做盲审，抽查规则直接命中与未命中样本。只有在误绑和错误裁决没有增加、人工处理时间减少且预算内时才转辅助模式。收益不足就保留规则和人工队列。

## 一条反馈的处理示例

假设 PR 在 H1 发布报告 R1，短引用 `F-7K3M9Q` 指向“超时后丢失处理结果”，建议直接重试。H2 的报告 R2 更新同一条汇总评论并调整顺序。开发者在 H2 之后引用 R1，明确指出“问题是真的，但直接重试可能重复扣款”。

| 步骤 | 应写入的结果 | 验收断言 |
| --- | --- | --- |
| 接收与定位 | 根据原版引用绑定 R1、H1 和对应缺陷，另记反馈到达时的 H2 | 不把反馈挂在 R2 的同序号问题上。只有可变链接且无法确定版本时停在待定位 |
| 分类 | 对同一目标提出 `defect_valid` 和 `suggestion_harmful` 两项候选 | 一条有效反馈，一项待裁决缺陷，一项待裁决建议。未核实前两项均不计入已裁决样本 |
| 核实 | 查看 H1 的调用方、重试条件、幂等约束及可重现测试。单独核验 H2 是否修复 | 若两项均成立，则有效缺陷和有害建议各计一次，误报数不变。H2 的修复结论单独保存 |
| 整理 | 建立一组“发现超时风险”和“避免无条件重试”的配对样本 | 仅识别出原缺陷的模型仍需单独评分其建议。进一步核对相同机制的独立变更数 |
| 编辑与撤回 | 作者改称“有幂等保护，撤回对重试的质疑”，随后删除消息 | 先撤销旧版本的意见贡献，再清除消息关联内容。依赖该消息的标签和样本暂停使用，已有独立测试支持的事实保留来源并转复查。不得按新评论反向自动关单 |

整理时把每类问题交给对应维护者。可机械判断的重复错误补 lint 或回归测试，业务约定交给仓库维护者更新 `REVIEW.md`，取证不足交给上下文或复核流程，重复提醒交给身份匹配逻辑。每项改进关联一个反例、一个应保留的正例和一个复测版本。再次出现同类反馈时，优先检查该版本是否实际启用了改进。
