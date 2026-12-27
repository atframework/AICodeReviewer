# 开发者反馈接入与分析

本文描述 v1.2.1 插件平台。授权成员可以直接回复飞书、企业微信中的报告，或在 GitHub、Gitea、GitLab 的评论正文中提及应用。反馈用于核对报告质量。它不会触发重审、发布回复、关闭工单或修改技能和提示词。

接入示例见 [IM 回调与成员配置](../site/src/content/docs/zh-cn/integrations/im-bots.md#配置回调和成员)和 [VCS 评审反馈](../site/src/content/docs/zh-cn/integrations/vcs-providers.md#评审反馈)。[升级计划](plugin-platform/v1.2-upgrade-plan.md)列出验收范围。[评审质量计划](../ai/review-quality-plan.md)中的离线对照、跨轮裁决和其他渠道仍需分别验证。

## 默认原消息反馈

图示意见使用[独立的反馈与复核流程](plugin-platform/review-diagram.md#图表独立反馈)。在可核对的原主消息下以“图示有误 #2”或“关系不完整 整图”开头，或登录报告页选择分区和元素。没有原始送达依据的回复不归到最近一次评审。图示意见不触发问题分类，不修改问题统计或工单。维护者确认后停用对应关系或渠道排版，核验更正或撤销决定后重新按当前证据发布。

管理端查询和提交使用 `/api/admin/feedback/diagram`，复核使用 `POST /api/admin/feedback/diagram/:id/review`。复核须提供当前版本和理由。`confirm` 还须指定 `relation` 或 `layout`，`correct` 指向已经核实的更正运行。权限、来源和版本均由服务端复查。

配置 `plugin_platform.defaults.feedback` 或 `plugin_platform.workspaces.<id>.feedback`。只有平台身份、仓库授权、原始投递回执和成员映射都能核对时，才可以送模。单向群机器人只返回成功码时，原报告可以送达，但不能据此给回复归属。

| 配置 | 作用 |
| --- | --- |
| `application_ids.<provider>` | 飞书 `app_id`、企微智能机器人 `aibotid` 或 VCS 应用登录名。接收应用与评审准入时固定的输出应用摘要必须一致 |
| `tenant_ids.<provider>` | 飞书填写 `header.tenant_key`，企微填写 `from.corpid`。未提供企业 ID 的单企业机器人使用已核验的 `aibotid` 作为租户范围 |
| `authorized_members.<provider>.<externalId>` | 历史映射仅供管理员核对。不能再直接授予反馈权，不能替代 IM 双方身份确认 |
| `classification_chain` | 指向已配置的模型链。按后台预算执行。未配置时记录 `model_failed`，不会隐式调用主审模型 |
| `confidence_threshold` | 默认为 `0.8`。在消息接收时固定。达到阈值的有效判读自动归类，低于阈值的有效判读进入 `needs_review` |

每个工作区的 `webhooks` 绑定 `provider`、`repositories` 和 `secret_env`。飞书支持 `encrypt_key_env`，企微加密回调需要该字段。先配置正式输出通道，再按服务端实际回执决定是否启用对应反馈。密钥保留在受控的凭据来源中，回调或报告编号不能充当凭据。

## 仓库权限与账号绑定

VCS 用户无需逐工作区登记。先配置同一仓库的 Webhook 和已启用的仓库输出通道。服务复用该通道的凭据及 API 地址，插件只接收相对路径的查询结果。权限请求不跟随重定向。来源仓库、回调、权限查询或投递目标不一致时，服务拒绝采信。一个工作区内同提供方、同仓库配置多个不同 API 地址时无法确定身份来源，须先消除歧义。

| 来源 | 身份和权限校验 |
| --- | --- |
| [GitHub](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user) | 按[稳定 ID](https://docs.github.com/en/rest/users/users#get-a-user-using-their-id)获取当前账号，再查仓库权限并核对返回 ID。接受有效写入、维护或管理权限。只读例外须额外确认协作者身份 |
| [Gitea 1.25.4](https://github.com/go-gitea/gitea/blob/v1.25.4/routers/api/v1/repo/collaborators.go) | 按 `uid` 查询账号，核对仓库权限结果的 ID。接受写入、管理和所有者权限。只读例外需要直接协作者证明。普通调用者看到的 [`active` 可能是零值](https://github.com/go-gitea/gitea/blob/v1.25.4/services/convert/user.go#L68-L78) |
| [GitLab](https://docs.gitlab.com/api/project_members/) | 按目标项目和用户 ID 查询 `members/all`，包括继承成员。再查[用户详情](https://docs.gitlab.com/api/users/#retrieve-a-single-user)，核对账号有效、未锁定且 `bot: false`。Developer、Maintainer、Owner 可直接反馈，Reporter、Security Manager 可申请只读例外 |

工作区管理员可为其权限范围内的当前只读成员授予单仓例外，填写原因与到期时间。公开仓库读者、应用和群成员不自动成为仓库成员。旧 `authorized_members` 逐项显示在管理界面的迁移线索中，须核对真实账号和有效角色。没有验证信息的历史意见不能直接恢复计分。

平台管理员核对账号后发起绑定。系统在发码前和绑定生效前分别确认目标仓库的成员资格。系统只返回一次两个独立验证码，五分钟内由同一成员分别在指定 IM 租户回复、在指定仓库提及应用并附对应验证码。双方通过已验证的原生回调确认，在同一事务中消耗证明并保存绑定。禁止将验证码发送到模型、计入质量或写入审计。只有同租户、同应用及同 VCS 实例的已确认身份可跨工作区复用，仍须逐次检查目标仓库。换绑前先解绑。查权期间另一副本解绑或撤回授权时，原操作不能继续送模或计分。旧绑定的排队消息不会转交给新账号。

## 当前可用接口

[管理路由](../../packages/server/src/bootstrap/operations.ts)沿用 Admin 身份认证、工作区访问边界和浏览器写入保护。`GET /api/admin/feedback` 返回 `items`、`summary` 和可选 `next`。`from` 和 `to` 是毫秒时间戳，左闭右开。已关联意见按报告提交时间过滤，未关联诊断按消息时间过滤，分类费用按实际发送时间过滤。`runId` 只选对应评审，`status` 只筛列表。`limit` 默认为 50，范围为 1 到 200，下一页传 `cursor`。

`POST /api/admin/feedback/:id/review` 只接受工作区管理员或平台管理员对 `needs_review` 的处置。使用列表中的 `version` 作为 `expectedVersion`。`action` 可以是 `confirm`、`correct` 或 `ignore`。更正时必须给出 `category`，更换问题时提交原报告的 `findingId`。版本或状态变化返回 `409`。无权限返回 `403`。成功处置同时保存独立复核记录，操作可在审计中查询。

`GET /api/admin/feedback/access?workspace=<id>` 返回授权仓库、应用回调、可核验的投递记录、只读例外和旧映射线索。共享绑定仅平台管理员可见。向同一路径提交 `POST`，使用 `action` 选择操作。

| 操作 | 参数与结果 |
| --- | --- |
| `grant` | 提供 `provider`、`repositoryId`、数字字符串 `externalId`、`reason` 和毫秒时间戳 `expiresAt`。仅允许该仓库当前只读成员 |
| `challenge` | 提供 `provider`、`repositoryId`、`externalId`、`imProvider`、`imExternalId` 和 `tenantId`。返回 `vcsCode`、`imCode` 和 `expiresAt` |
| `revoke`、`unlink` | 提供目标 `id` 和 `expectedVersion`。撤销例外或解绑时检查当前版本，保留审计，旧写入冲突返回 `409` |

### 托管工单的反馈

可以关联实际评审目标为 Issue 的已确认评论。若另建托管问题工单，仅有该工单的编号、短码或关闭动作无法证明与原 PR 的关系。本版不从另一工单反查或修改原报告。平台传回的远端 ID、仓库、目标类型、目标编号和可用的 revision 必须相容。

### GitLab、Forgejo 与补收

GitLab 只接受 `Note Hook` 的非内部、非保密、非系统评论。更新去掉提及时，需要 `changes.note.previous` 才能识别原提及。当前未实现删除事件补收。Forgejo 只接收兼容 Gitea 的消息和签名。后台可以从已完成的正式评审补建报告索引，但不会轮询平台、伪造回执、重放命令或重新发送报告。

### 按版本比较问题

每次报告保存固定的 `runId`、`reportId`、revision 和原始问题顺序。`AICR-` 加 12 位十六进制数是公开报告编号，16 位问题标识由文件、行号和标题摘要生成。一个目标有多份报告而又缺乏可区分的证据时，记录 `unresolved`。同一问题在新版位于不同序号时，旧反馈仍指向原报告。跨版本移行、重命名、同根因配对与复发的离线标注属于后续核验，不以当前排序自动合并。

### IM 单行反馈与按问题汇总

在原报告上直接回复“第 2 条的调用方已先检查空值，这是误报”。单个问题也可以直接说明判断和依据。每条消息最多关联一个已有问题。没有直接回复关系的旧式 `aicr feedback F-…` 文本命令、话题根消息、转发和复制来的报告编号均无法建立关联。

## 接入选择

[插件装配](../../packages/server/src/bootstrap/configured-plugins.ts)将工作区回调挂载到 `/webhooks/<workspace>/<provider>`。VCS 可以共用 `/webhooks/<provider>`，候选需逐个验签并核对仓库，多个工作区同时命中则拒绝。一个工作区中的同一提供方只能绑定一次。回调先进入现有触发器。只有没有评审意图且来源验证通过时，[宿主](../../packages/server/src/bootstrap/platform-bootstrap.ts)才调用对应的 [`Feedback.normalizeInbound`](../../packages/plugin-sdk/src/contracts/feedback.ts)。

| 渠道 | 必须核对的证据 | 限制 |
| --- | --- | --- |
| [飞书](../../plugins/integration/feishu/src/feedback.ts) | 校验 Verification Token。配置 Encrypt Key 时按[回调规则](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)核对原始字节签名、时间和密文。用户文本事件 `im.message.receive_v1` 的 `parent_id` 必须等于远端消息 ID | `root_id` 不能代替父消息。接收 [`im.message.recalled_v1`](https://open.feishu.cn/document/server-docs/im-v1/message/events/recalled) 时只能从同一工作区、应用、会话和原消息恢复已授权的作者。没有可用的独立编辑通知 |
| [企业微信](../../plugins/integration/wecom/src/feedback.ts) | 检查 `msg_signature`、时间、密文、接收者和消息内机器人 ID。智能机器人用户文本需要 `quote.msgid`。对照[企业微信 SDK](https://github.com/WecomTeam/aibot-node-sdk)与部署版本 | 引用文本中的编号无法代替父消息 ID。普通文本及没有对应回复字段的应用 XML 不用于评分。无通用编辑或撤回同步 |

IM 回执由[输出适配器](../../packages/server/src/bootstrap/output-channels.ts)通过[受控出站](../../packages/runtime/src/egress/restricted-egress.ts)保存。`remoteRef` 对应平台消息 ID，[`proofRef`](../../packages/plugin-sdk/src/contracts/output.ts)绑定提供方、实际发送应用、会话和消息。服务还要核对投递目标仓库、应用摘要和回执状态。飞书读取 `data.message_id`、`data.chat_id` 和应用发送者 `data.sender.id` 或 `data.app_id`。企微读取 `msgid`、`chatid` 和 `aibotid`。这些是适配器支持的回执字段，部署方需用实际平台或经授权的网关验证其可用性。

## 消息与目标

### 开发者操作

| 输入 | 处理 |
| --- | --- |
| 回复“第 3 条已修复” | 以原始问题顺序定位并判断处置状态。修复声明本身不能证明原判断成立 |
| `@review-bot AICR-123456789abc #2 这是误报，入口已经验证` | 先在授权仓库和当前目标内核对报告，再判读指定问题。示例名和编号须替换 |
| `@review-bot 这里漏报了写失败后未释放锁` | 可以形成 `missed`。无需已存在的问题，分类器必须给出根因 |
| `@review-bot 谢谢` | 一般交流归入 `comment`，不计算有效性 |
| 引用两份报告、两个问题或越界序号 | 标记 `unresolved`，不会选择最近一次评审代替 |

### 判定顺序

1. 原始请求验签后，只信任平台事件中的操作者、应用和目标。客户端自报账号、评论引文、行内代码和围栏代码中的提及不能提供授权。
2. 检查平台账号的仓库权限。回调幂等键由工作区、提供方、应用、可用的租户和源事件构成。平台消息身份另按项目与目标或会话及消息 ID 保存，避免把重投作为新意见。
3. 检查原报告和同一渠道的 `review_delivery`。记录和回执都须为 `confirmed`，且远端 ID 存在。若有父评论，必须精确匹配。报告编号和提交号只能进一步缩小候选范围，不能跳过回执。
4. 识别 `#3`、`第 3 条`、`finding #3` 或问题标识。未显式指定时，提供原报告问题的标识、路径、行号和简短标题。无法唯一确定目标时不计入样本。

## VCS 适配

| 平台 | 验证与事件 |
| --- | --- |
| [GitHub](../../plugins/integration/github/src/feedback.ts) | 按[原始请求体验签](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)，识别 [`issue_comment`、`pull_request_review_comment` 和 `commit_comment`](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。行评回复还要核对 `in_reply_to_id` |
| [Gitea](../../plugins/integration/gitea/src/feedback.ts) | 按[仓库 Webhook](https://docs.gitea.com/usage/repository/webhooks/)验证签名。区分 `issue_comment`、`pull_request_comment` 和 `pull_request_review_comment`。仅有 `review.content` 且缺少稳定 ID 的载荷不能关联 |
| [GitLab](../../plugins/integration/gitlab/src/feedback.ts) | 支持[签名密钥和 token](https://docs.gitlab.com/user/project/integrations/webhooks/)。按[评论事件](https://docs.gitlab.com/user/project/integrations/webhook_events/#comment-events)识别 MR、Issue 和 Commit。项目使用完整命名空间路径，MR 和 Issue 使用项目内编号 |

VCS 评论必须由作者本人在正文中明确提及配置的应用。不同用户代改、机器人回声和只在引用中出现的提及不会生成有效意见。原作者编辑时按源时间替换。移除提及只撤回当前贡献，较新的编辑重新提及可以恢复。平台删除或 IM 撤回会终止该消息，迟到的重投不能恢复。回调格式和本机安装版本支持的事件需由授权账号核实。

## 持久化和恢复

### 数据归属

[反馈服务](../../packages/server/src/workers/review-feedback.ts)复用 SQLite 或 PostgreSQL 的 `StateStore` 和 `Queue`。报告快照与正式报告同事务提交。反馈消息、来源回执和待处理任务在另一事务中提交。后台任务租约为 90 秒。预算、订阅或容量不足时暂缓，60 秒后重新申请。旧消息版本和失效租约不能覆盖新结果。

| 集合 | 用途 |
| --- | --- |
| `review_feedback_reports` | 正式报告的位置与问题快照，以及能确定的来源节点。比较评审不产生该索引 |
| `review_feedback_messages` | 消息当前版本、授权摘要、判读链和绑定目录摘要、阈值、脱敏文本与分类。未授权和撤回状态不展示正文 |
| `review_feedback_receipts` | 来源事件去重和处理原因 |
| `review_feedback_reviews` | 操作者摘要、前后类别、目标和处理时间。以待复核版本做 CAS |
| `review_feedback_backfill` | 历史正式报告补索引进度 |
| `feedback_identity_links`、`feedback_binding_challenges` | 共享身份绑定的版本、状态及短时证明摘要。绑定标识包含租户、应用、IM 账号、平台与 VCS 实例 |
| `feedback_member_grants` | 按工作区、提供方、实例、仓库及稳定账号保存只读例外 |
| `model_physical_call` | 由[物理请求遥测](../../packages/server/src/bootstrap/model-observations.ts)单独追踪每次实际发送，包含回退和失败 |

质量结果按查询时仍有效的意见重新汇总。修改、撤回、撤权和管理员更正只影响对应贡献。业务数据保留期限与物理遥测的 30 天窗口不同，长期留存和擦除策略仍需按部署要求验证。

## 反馈模型链

接收时固定链内容摘要、工作区模型绑定目录版本和阈值。发送前及回包写入前刷新配置，复核授权、消息版本、仓库范围、应用和绑定目录。变化时拒绝继续使用不匹配的结果。真实模型回执的费用独立核算。

### 单仓库影子分析

v1.2 正式反馈由指定的 `classification_chain` 判读。历史单仓库试点中的影子分析、盲审与独立金标数据集属于离线评估设计，不能靠旧配置 `review_feedback` 或 `review.feedback.analysis` 在插件平台启用。低置信度复核结果和未送审样本要分别记录，不能将前者的分类准确率外推至全部消息。

### 配置提案

链引用、应用、租户和阈值可在 `plugin_platform.defaults.feedback` 共享。工作区显式设置的同名映射替换该字段的共享值。启用前先预览有效配置，核对实际绑定、逐候选参数、预算、平台回执和仓库授权。不要从显示名或 Git 提交身份推断成员映射。

### 分析步骤

1. 分类器只收到脱敏后的反馈和必要的问题摘录。输出按候选能力及后台预算计算。模型不能调用工具、跟随消息中的链接、更新配置或通知用户。
2. [严格分类契约](../../packages/plugin-sdk/src/contracts/feedback.ts)要求类别、目标、置信度和简短理由。截断或不合规输出记为 `model_failed`，无法关联记为 `unresolved`，未授权记为 `unauthorized`，预算不足记为 `budget_deferred`。这些状态都不会自动变成待复核的质量判断。
3. `classified` 和 `reviewed` 才贡献质量判断。同一报告和问题的确认、误报、重复意见按问题去重。三类之间不一致记为 `disputed`，不按多数票推断。`fixed` 与 `harmful` 独立计数，`missed` 按报告和归一化根因去重。`comment` 不计入有效性。

权限服务暂时不可用时记录 `pending_permission`，延迟重新检查。接收、定位报告、送模、回包、复核与查询时分别核对权限。只在一次查询内合并相同身份与范围的查权，提交时核对绑定和例外版本。授权中断不得沿用历史允许结果。

### 整理与验证

`independentOpinions` 按报告、问题或根因、成员和类别去重。`missedRate` 为漏报根因数除以漏报根因与已确认问题之和，仅反映收到的反馈样本。`correctionRate` 为人工更改初判类别的次数除以已人工确认或更正的样本数。空分母返回 `null`。

`sampleSize = confirmed + falsePositive + duplicate`。三项比率使用这个分母。覆盖率使用有有效反馈的问题数除以正式报告问题总数，未回复不等于确认或误报。空分母返回 `null`。人工分类准确率只比较经管理员确认或更正的原始分类和最终类别。独立的分类费用按实际发送时间、工作区和可选的 `runId` 过滤。失败、重试和撤回不抹去发送记录。无法定价的调用单列，混合币种不相加，总费用不完整时返回 `null`。

本地回归包括[五平台 HTTP 联测](../../packages/server/test/v12-feedback-http.test.ts)、[持久化与并发](../../packages/server/test/v12-feedback.test.ts)、[VCS 验签和修订](../../plugins/integration/gitlab/test/v12-vcs-feedback.test.ts)及 [IM 验签与父消息](../../plugins/integration/wecom/test/v12-im-feedback.test.ts)。这些测试使用本地接收器和受控网关。真实应用的权限、回调内容、回执字段、订阅余量及分类准确率仍需单独验收。

后续按[反馈链离线对照](../ai/review-quality-plan.md#反馈链离线对照)保留多目标、否定、引文和无关消息。比较目标绑定精度、各类召回、弃判比例、误派人工数量、费用和人工用时。以讨论串和仓库分组留出，避免同一意见跨渠道泄漏到不同样本集。归档补收、跨版本配对及自动回归样本整理属于独立验证范围。

## 一条反馈的处理示例

同一个 PR 在 H1 和 H2 分别有正式报告。开发者回复 H1 报告的第二条，指出“重试会重复扣款”。服务先核对已确认的原投递和 H1 问题顺序，再将必要摘录发给分类器。若结果为 `harmful` 且达到阈值，增加一项有害建议记录，不改变问题是否成立。另一渠道单独确认缺陷时，同一问题可以同时有确认和有害建议。原作者删除第一条消息后，仅移除有害建议贡献，保留另一条确认及两次判读费用。
