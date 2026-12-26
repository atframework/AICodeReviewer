---
title: 管理面板与评审详情
description: 登录管理端，管理全部 11 个运维视图，查看评审计划与执行过程，并核对预算、模板与监控指标。
---

访问运行中服务的 `/` 或 `/admin`。未登录时页面仅渲染双语登录界面（`#login-view`），支持中英文切换，且不暴露任何插件清单、动态路由、模板名、工作区名、配置世代或运行数据。

启动服务前，在部署环境中配置管理员凭据：

- `AICR_ADMIN_USERNAME` 与 `AICR_ADMIN_PASSWORD_HASH`（推荐，`scrypt:<salt>:<hex>` 或 `sha256:<hex>`）或 `AICR_ADMIN_PASSWORD`：用于浏览器登录页认证。
- `AICR_PLATFORM_ADMIN_TOKEN`：可选管理员 API Bearer 令牌，供脚本或自动化工具调用 `/api/admin/*`。机器 API 令牌（`AICR_PLATFORM_API_TOKEN`）仅用于机器评审接口。

登录成功后，服务端在事务库 `admin_sessions` 持久化 Session ID 的 SHA-256 摘要（默认有效期 `28800` 秒，可通过 `plugin_platform.admin.session_ttl_seconds` 或 `AICR_ADMIN_SESSION_TTL_SECONDS` 调整），并下发 `HttpOnly; SameSite=Lax; Path=/` Cookie（HTTPS 或 `X-Forwarded-Proto: https` 时自动附加 `Secure`）。通过 Cookie 鉴权的 `POST`/`PUT`/`DELETE`/`PATCH` 写接口均强制执行同源与 CSRF 防护。

## 全局顶栏与 11 个管理标签页

登录后顶部全局栏提供应用标题、已授权工作区下拉选择器（切换工作区时同步刷新各面板数据）、当前生效配置世代徽章（未发布数据库配置修订时显示「文件配置基线 (v1.0.0)」）、中英文就地切换、当前用户与角色标识以及退出登录按钮。

管理端包含 11 个响应式标签页（桌面与窄屏均无横向溢出）：

1. **概览（Overview）**：工作区评审总数、成功率与发现数、活跃 Worker 与模型并发槽位、今日费用与后台预算、服务健康与挂载路由数、运维告警与最近评审速览。
2. **工作区与项目（Projects）**：当前用户获授权的全部工作区详情、Git/SVN/P4 仓库绑定、语言、模型链、知识库、启用渠道数与最近一次评审，支持搜索筛选并点击一键切换当前工作区。
3. **实时评审与回放（Live & Replay）**：三栏任务 DAG、两版计划切换、实时事件流与正文检查器，支持人工纠偏、追问与操作员确认的手动技能加载。
4. **事件与队列（Events & Queue）**：按状态筛选脱敏后的 Webhook/Trigger 受理、去重、忽略与拒绝记录（7 天保留自动清理），以及任务队列状态汇总与受权死信重试/取消。
5. **模型与模型链（Models）**：脱敏展示部署级 `model_bindings`（提供方、端点、模型、限流池、参考费率、凭据环境变量名及已注入状态，严禁返回密钥原文）以及当前工作区主审、备用、专项、技能路由/审计/摘要/优化等复杂与简单模型分工映射。
6. **插件与动态路由（Plugins & Routes）**：内置与工作区托管插件清单、受权卸载预览与回执，以及全部动态挂载的共享（`shared`）与工作区（`workspace`）路由。
7. **技能评估（Skills）**：路由分流、26% 加权漏选、完整配对、消融与改进建议视图；仅允许导出建议或草稿，自动应用接口固定返回 HTTP 405。
8. **知识库（Knowledge）**：多库对比与动态基线切换、缺陷下钻、实例状态、分区轮检进度、长期学习收益、策略自动优化与条目历史版本查询/恢复。
9. **配置管理（Config）**：工作区生效配置与继承来源（`default`/`workspace`）、在线 JSON 草稿预览、CAS 冲突校验（`409`）发布、发布历史与一键回滚。
10. **模板资源（Templates）**：汇总所有内置插件提示词与渲染模板的双语一致状态（`zh-CN` / `en`）并提供模板内容安全预览。
11. **预算与清理（Budget & Retention）**：30% 后台费用上限、25% 并发上限、模型名额占用与 7 天详情/插件卸载清理进度。

## 查看评审过程

在「实时评审与回放」中从评审列表选择一条记录，再选择计划版本、节点和事件。点击事件打开正文，可查看该步骤记录的模型输入与输出、工具调用与回包以及可用的检查点。宿主遮蔽密钥，并记录每次正文访问的审计信息。

具备工作区评审查看权限的成员可阅读该工作区的详情。默认从分析结束起保留 7 天，可通过全局或工作区的 `retention.execution_details_days` 调整。到期后详情请求返回 HTTP 410，但保留最小对账摘要。字段说明见[配置参考](/zh-cn/reference/config-fields/)。

事件流从最后接收的序号继续传输。短暂断线或切换到另一服务实例时，浏览器用原序号重新连接。权限变更后，服务在下一次复核授权时结束连接。浏览器收到拒绝后清空该评审的详情。

具备 `review:steer` 或 `review:followUp` 权限时，可给进行中的主审或专项节点发送纠偏或追问。纠偏在当前工具批次完成后进入会话，追问等本轮收尾后启动。面板分别显示已受理、已进入会话和已作废。待处理输入超过 30 分钟或在消费前失去授权会作废。若节点已推进，重新核对目标后提交。

## 核对后台预算与清理

「预算与清理」显示当前 UTC 日的正式评审花费、后台额度、已结算费用、预占和费用待确认笔数。并发一栏列出各用途当前占用的模型名额，以及正在等待名额的正式请求。这里也可以查看待清理和已核验清理的数据集数量，以及插件卸载后的保留天数。查看这些数据需要工作区配置读取权限。

在「配置管理」可核对工作区生效设置、预览草稿、执行 CAS 校验发布及按历史世代回滚；在「插件与动态路由」与「模板资源」可核对所有动态挂载路由及双语模板一致性。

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
| `GET /api/admin/routes` | 动态挂载的共享（`shared`）与工作区（`workspace`）路由清单，支持 `scope=all\|workspace` |
| `GET /api/admin/plugins` | 内置与当前工作区已激活插件贡献清单 |
| `GET /api/admin/templates` | 所有内置插件模板的双语一致状态（`locales`、`parityOk`）与安全预览文本 |
| `GET /api/admin/effective-config` | 工作区当前生效的设置与继承来源 |
| `POST /api/admin/config/preview` | 预览配置草稿并生成候选项与预期世代 |
| `POST /api/admin/config/publish` | 基于 CAS（`expectedGeneration`）发布配置世代，冲突返回 HTTP 409 |
| `POST /api/admin/config/rollback` | 回滚配置至指定历史世代 |
| `GET /api/admin/config/history` | 配置发布历史世代记录与基线版本 |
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
