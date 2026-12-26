---
title: 管理面板与评审详情
description: 登录管理端，查看评审与预算，预览配置迁移，发布或回滚修订，处理问题卡并查阅审计日志。
---

访问运行中服务的 `/` 或 `/admin`。未登录时页面仅渲染双语登录界面（`#login-view`），支持中英文切换，且不暴露任何插件清单、动态路由、模板名、工作区名、配置世代或运行数据。

启动服务前，在部署环境中配置管理员凭据：

- `AICR_ADMIN_USERNAME` 与 `AICR_ADMIN_PASSWORD_HASH`（推荐，`scrypt:<salt>:<hex>` 或 `sha256:<hex>`）或 `AICR_ADMIN_PASSWORD`：用于浏览器登录页认证。
- `AICR_PLATFORM_ADMIN_TOKEN`：可选管理员 API Bearer 令牌，供脚本或自动化工具调用 `/api/admin/*`。机器 API 令牌（`AICR_PLATFORM_API_TOKEN`）仅用于机器评审接口。

登录成功后，服务端在事务库 `admin_sessions` 持久化 Session ID 的 SHA-256 摘要（默认有效期 `28800` 秒，可通过 `plugin_platform.admin.session_ttl_seconds` 或 `AICR_ADMIN_SESSION_TTL_SECONDS` 调整），并下发 `HttpOnly; SameSite=Lax; Path=/` Cookie（HTTPS 或 `X-Forwarded-Proto: https` 时自动附加 `Secure`）。通过 Cookie 鉴权的 `POST`/`PUT`/`DELETE`/`PATCH` 写接口均强制执行同源与 CSRF 防护。

## 切换工作区和管理视图

登录后顶部全局栏提供应用标题、已授权工作区下拉选择器（切换工作区时同步刷新各面板数据）、当前生效配置世代徽章（未发布数据库配置修订时显示「文件配置基线 (v1.0.0)」）、中英文就地切换、当前用户与角色标识以及退出登录按钮。

管理端提供 13 个标签页。

1. **概览（Overview）**：工作区评审总数、成功率与发现数、活跃 Worker 与模型并发槽位、今日费用与后台预算、服务健康与挂载路由数、运维告警与最近评审速览。
2. **工作区与项目（Projects）**：当前用户获授权的全部工作区详情、Git/SVN/P4 仓库绑定、语言、模型链、知识库、启用渠道数与最近一次评审，支持搜索筛选并点击一键切换当前工作区。
3. **实时评审与回放（Live & Replay）**：三栏任务 DAG、两版计划切换、实时事件流与正文检查器，支持人工纠偏、追问与操作员确认的手动技能加载。
4. **事件与队列（Events & Queue）**：按状态筛选脱敏后的 Webhook/Trigger 受理、去重、忽略与拒绝记录（7 天保留自动清理），以及任务队列状态汇总与受权死信重试/取消。
5. **模型与模型链（Models）**：脱敏展示部署级 `model_bindings`（提供方、端点、模型、限流池、参考费率、凭据环境变量名及已注入状态，严禁返回密钥原文）以及当前工作区主审、备用、专项、技能路由/审计/摘要/优化等复杂与简单模型分工映射。
6. **插件与动态路由（Plugins & Routes）**：内置与工作区托管插件清单、受权卸载预览与回执，以及全部动态挂载的共享（`shared`）与工作区（`workspace`）路由。
7. **技能评估（Skills）**：路由分流、26% 加权漏选、完整配对、消融与改进建议视图；仅允许导出建议或草稿，自动应用接口固定返回 HTTP 405。
8. **知识库（Knowledge）**：多库对比与动态基线切换、缺陷下钻、实例状态、分区轮检进度、长期学习收益、策略自动优化与条目历史版本查询/恢复。
9. **配置管理（Config）** 显示生效值与来源，支持分层编辑、迁移预览、发布、回滚和导出。
10. **模板资源（Templates）**：汇总所有内置插件提示词与渲染模板的双语一致状态（`zh-CN` / `en`）并提供模板内容安全预览。
11. **预算与清理（Budget & Retention）**：30% 后台费用上限、25% 并发上限、模型名额占用与 7 天详情/插件卸载清理进度。
12. **自循环改进与全局评估（Improvements & global evaluation）** 汇总授权项目的评估结果、反馈与问题卡。
13. **审计日志（Audit log）** 按类型查阅管理操作。

## 发布配置与迁移历史记录

平台管理员可管理宿主模型绑定和共享默认值，工作区管理员可修改本工作区获准覆盖的字段。先选择工作区和配置层，再查看生效值及来源。多个工作区使用同一条链时，在 `plugin_platform.defaults.model_chains` 定义一次即可。覆盖某条命名链会替换整条定义，需列全要保留的候选、各自的思考强度和重试上限。

工作区修改评估权重时会整组替换 `eval_candidates`，表单会保留继承的内联链及候选参数。通过 API 编辑时，以工作区 `GET /api/admin/effective-config` 返回的脱敏 `editorValues` 为基础。运行视图里的 `inline:` 编号仅供内部使用，不能当作模型名提交。

1. 在表单或高级 JSON 中编辑差异。省略字段会保留原值，`false`、`0` 和空列表都有明确含义。普通字段填 `null` 可撤销本层数据库覆盖，恢复该层文件值。若文件也为工作区指定了值，使用「继承」或 `{"$inherit":true}` 才会改用共享值。
2. 升级自 v1.1 时，先按文件基线启动。平台管理员在历史中选择旧世代，预览迁移分类，核对作用域并勾选兼容字段，再预览一次。旧记录、未确认字段和空变更均不会生成生效修订。
3. 核对差异、来源、受影响工作区、在途任务和候选模型费率，再确认发布。其他管理员在此期间发布了新世代，或文件基线有变化时，服务返回 `409`。刷新并核对基线后重新预览。
4. 要撤回修改，选择历史修订回滚当前层，或还原该层文件基线。两种操作都要先预览再确认，会生成递增的新世代。已受理的任务继续使用原快照。模型授权撤销或绑定目录发生变化后，受影响的任务会停止新的模型发送。

写入 Webhook 密钥或令牌前，先在各副本的部署环境设置相同的 `AICR_CONFIG_SECRETS_KEY`。使用 32 字节随机密钥的标准 Base64 或 64 位十六进制编码。省略密钥可保留原凭据，显式清除可选密钥会移除凭据。更换目标地址时重新输入适用凭据。导出的 YAML 已脱敏，掩码无法恢复密钥。备份时将密钥与数据库分开保管。

## 处理问题卡与核对审计日志

「自循环改进与全局评估」按工作区、类别、原因码和发生环节归并问题。核对出现次数、模型、关联评审及版本后，填写修复说明、验证方法和已验证版本。重复事件只计一次，旧版本的迟到事件保留统计。后续版本首次复发会重新打开问题卡，历史处置仍可追溯。遇到 `409` 时重新打开详情，核对最新状态后再操作。

有评审读取和配置写入权限的成员可在所选工作区复核路由。打开报告，选择复杂度并勾选确认的高危项，再提交一次性判定。复核前隐藏影子预测，尚未复核的任务不计入可比较样本。错分档按任务计，高危漏报按风险项计。多模型共同贡献的同一结果在质量表中归入 `mixed_fallback`。实际调用、用量和费用仍分别计入执行模型。

选定单个工作区，可复核来自[聊天回复](/zh-cn/integrations/im-bots/)和[仓库评论](/zh-cn/integrations/vcs-providers/)的低置信度反馈。核对报告及问题后，确认分类、纠正分类或忽略该消息。解读费用前，请同时查看分类调用总次数和费用未知的调用次数。

「审计日志」可按登录、敏感正文访问、配置、问题卡和反馈筛选。选择全部工作区时，列表与总数仅包含已授权的项目。「插件与动态路由」分别显示已注册的内置插件和当前已挂载的实例。共享入口仅对有对应授权绑定的工作区可见。

## 查看评审过程

在「实时评审与回放」中从评审列表选择一条记录，再选择计划版本、节点和事件。点击事件打开正文，可查看该步骤记录的模型输入与输出、工具调用与回包以及可用的检查点。宿主遮蔽密钥，并记录每次正文访问的审计信息。

具备工作区评审查看权限的成员可阅读该工作区的详情。默认从分析结束起保留 7 天，可通过全局或工作区的 `retention.execution_details_days` 调整。到期后详情请求返回 HTTP 410，但保留最小对账摘要。字段说明见[配置参考](/zh-cn/reference/config-fields/)。

事件流从最后接收的序号继续传输。短暂断线或切换到另一服务实例时，浏览器用原序号重新连接。权限变更后，服务在下一次复核授权时结束连接。浏览器收到拒绝后清空该评审的详情。

具备 `review:steer` 或 `review:followUp` 权限时，可给进行中的主审或专项节点发送纠偏或追问。纠偏在当前工具批次完成后进入会话，追问等本轮收尾后启动。面板分别显示已受理、已进入会话和已作废。待处理输入超过 30 分钟或在消费前失去授权会作废。若节点已推进，重新核对目标后提交。

## 核对后台预算与清理

「预算与清理」显示当前 UTC 日的正式评审花费、后台额度、已结算费用、预占和费用待确认笔数。并发一栏列出各用途当前占用的模型名额，以及正在等待名额的正式请求。这里也可以查看待清理和已核验清理的数据集数量，以及插件卸载后的保留天数。查看这些数据需要工作区配置读取权限。

在「模板资源」中核对中英文模板是否齐全。

具备 `plugin-data:uninstall` 权限的成员可以在「插件与动态路由」预览并卸载当前工作区的已审核独立触发实例。预览列出各私有文件数据集的封存天数。确认后返回卸载回执，各数据集按回执中的时间自动清理。通过 `retention.plugin_uninstall_days` 设置全局默认值或工作区期限。

「知识库」按对照库显示当前 UTC 日的影子检索统计，包括可比与不可比试验、统一空白后正文完全相同的条目、两侧独有条目和累计耗时。重合数字反映检索结果的差异。判定检索质量需要独立核实应有事实。

开启 `compare_member_removal` 且采用多库融合时，面板会按被移除的库显示共同、丢失与新增条目，以及对照检索耗时。完整评审另按 `review_shadow_percent` 抽样，在面板中分开显示正式与对照各自的发现、共同发现和不可比原因。缺陷检出率需要独立核实的清单。

知识更新后的检索效果按日显示适用更新数、正式检索查回数、可单独移除数和对照结果。选中的 Git 单项新增另做一次完整评审对照，分别列出保留与移除该更新时的发现。相同代码版本反复提交只记一次适用机会和配对。正确采用和缺陷检出的变化需用独立复核的结果判断。

同一页按仓库固定版本展示轮检进度，列出已核验的文件、字节、分区和事实。免费核对来源的数量单列。启用事实核验需要配置获准的提取与维护模型。

「技能评估」按节点统计当天的影子选择，显示两侧共同选择、各自独有的选择和不可比较的节点数。汇总中不含技能说明或摘要。

「技能共同遗漏抽检」展示规则组和路由组对独立检查项的覆盖情况。启用 `skills.audit_chain` 后，系统分开统计被过滤的适用说明、没有对应说明的检查和待复核项。该视图衡量选技能的情况，检查实际执行和最终发现另行统计。

「完整评审配对」列出对照组的可比与不可比次数、共同发现、仅正式发现、仅对照发现和执行耗时。含人工输入或存在工具策略限制的样本单列原因。费用计入后台评估。

「影子专项」按角色汇总后台对照。启用性能专项后，匹配的基准测试变更会在正式报告提交后独立评估。面板展示两侧重合与各自独有的问题数量。该结果用于对照，正式报告和投递沿用之前提交的结论。

## 手动加载技能

在进行中的评审里选择目标节点和「手动加载技能」。核对版本，同时选择需要手动确认的依赖。
使用 `plugin_platform.host.local_review_operators` 配置的本地账号确认。
操作需要工作区控制权限和操作员确认，请求须经 TLS（或可信反代 `X-Forwarded-Proto: https`）或回环连接到达服务。
已撤销的调用会从待处理队列中移除，已进入会话的技能会阻断该会话继续使用。

## API 与监控

所有 `/api/admin/*` 接口同时支持登录会话 Cookie（写请求须满足同源与 CSRF 校验）与 `Authorization: Bearer …` 管理员令牌，并使用 `X-AICR-Workspace`（或查询参数 `workspace`）指定工作区。

| 接口 | 返回内容 |
| --- | --- |
| `POST /api/admin/login` | 校验管理员用户名与密码，持久化 SHA-256 会话并下发 HttpOnly Cookie |
| `POST /api/admin/logout` | 吊销当前持久化会话并清除会话 Cookie |
| `GET /api/admin/session` | 当前登录主体、角色、已授权工作区列表与会话过期时间（未登录返回 401） |
| `GET /api/admin/overview` | 工作区评审汇总、活跃 Worker/模型槽位、预算消耗、健康状态与挂载路由数 |
| `GET /api/admin/workspaces` | 当前用户获授权的全部工作区详情、仓库、语言、模型链与渠道摘要 |
| `GET /api/admin/models` | 部署级 `model_bindings` 脱敏信息（不含密钥值）及当前工作区槽位模型链 |
| `GET /api/admin/events` | Webhook/Trigger 受理、去重与拒绝的脱敏摘要记录（7 天保留清理） |
| `GET /api/admin/queue` | 任务队列状态汇总与任务列表 |
| `POST /api/admin/queue/<jobId>/retry` | 受权死信任务重试（需要工作区管理权限） |
| `POST /api/admin/queue/<jobId>/cancel` | 受权队列任务取消（需要工作区管理权限） |
| `GET /api/admin/routes` | 使用 `workspace=all` 查看已授权路由，或指定工作区查看其专属和共享路由 |
| `GET /api/admin/plugins` | 内置插件注册信息和授权范围内的挂载状态，支持 `workspace=all` |
| `GET /api/admin/templates` | 所有内置插件模板的双语一致状态（`locales`、`parityOk`）与安全预览文本 |
| `GET /api/admin/config/schema` | 当前作用域的字段类型、校验范围、继承与写入权限 |
| `GET /api/admin/effective-config` | 脱敏后的生效值、来源、当前世代和持久配置头 |
| `POST /api/admin/config/preview` | 预览编辑、迁移、回滚或还原，返回候选标识与摘要 |
| `POST /api/admin/config/publish` | 提交预览返回的 `scope`、`candidateId`、`digest`、`operationId` 与 `expectedGeneration` |
| `POST /api/admin/config/rollback` | 确认已预览的历史修订回滚 |
| `POST /api/admin/config/reset-baseline` | 确认还原当前层文件基线 |
| `GET /api/admin/config/history` | 按游标分页，区分旧记录和生效修订 |
| `GET /api/admin/config/export.yaml` | 导出当前层的脱敏 YAML |
| `GET /api/admin/improvements` | 筛选问题卡，支持 `workspace=all` |
| `GET /api/admin/improvements/<cardId>` | 按卡片查看详情与处置历史 |
| `POST /api/admin/improvements/<cardId>/<action>` | 携带 `version` 执行 `resolve`、`withdraw` 或 `close` |
| `GET /api/admin/audit` | 按 `type`、`cursor`、`limit` 筛选和分页 |
| `GET /api/admin/runs` | 工作区评审列表与分页游标 |
| `GET /api/admin/runs/<id>/timeline` | 可选 `afterSeq` 所指序号之后的事件头 |
| `GET /api/admin/runs/<id>/stream` | 服务端事件流，用 `Last-Event-ID` 或 `afterSeq` 续传 |
| `GET /api/admin/runs/<id>/content/<ref>` | 经鉴权和审计的事件正文，响应禁用缓存 |
| `GET /api/admin/runs/<id>/inputs` | 可用的输入类型、目标节点、会话节点和回执 |
| `GET /api/admin/runs/<id>/skills` | 通过 `nodeId`、`planVersion` 和 `expectedLeaf` 查询当前可手动加载的技能版本 |
| `POST /api/admin/runs/<id>/skill-invocations` | 提交选定技能版本和操作员确认 |
| `DELETE /api/admin/runs/<id>/skill-invocations/<operationId>` | 由操作员确认撤销指定调用 |
| `POST /api/admin/runs/<id>/inputs` | 传入 `nodeId`、`planVersion`、`expectedLeaf`、`operationId`、`kind` 和 `text`。受理返回 HTTP 202，目标变化返回 HTTP 409 |
| `GET /api/admin/operations` | 工作区预算、模型并发、清理汇总、当前 UTC 日的对照统计和仓库轮检进度 |
| `GET /metrics` | Prometheus 文本格式的进程计数与耗时直方图 |

`/metrics` 用于服务监控，指标维度只包含结果状态等低基数数据。用 `plugin_platform.telemetry.otlp_traces_endpoint` 配置获准的 OTLP/HTTP 接收端。链路按有限容量批量发送，接收端异常时会记录丢失的链路数量。
