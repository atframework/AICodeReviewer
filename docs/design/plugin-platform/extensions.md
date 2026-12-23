# 插件平台 SDD · 组件接口表

本表约定 `@aicr/plugin-sdk` 的能力和默认实现。列出的端口和事件是目标名称。
每项遵循[宿主调用规则](sdd.md#事件与失败语义)。输入和返回见[端口签名](ports.md)，注册、前后钩子和发布见[接入指南](sdk.md)。
扩展新的实现只新增插件包和部署清单。
新增跨领域语义才修改 SDK，并补运行时校验、测试、中文和英文资源。单独的协议插件无需拉入整个应用。

## 模型、链与引擎

| 端口 | 调用与产物 | 内置实现或验收样例 |
| --- | --- | --- |
| ModelCatalog | list、resolve、refresh 返回模型身份、协议、窗口、输出上限、输入类型、推理、工具、缓存和价格来源 | 随包 models.dev 快照、在线刷新、显式覆盖和离线回退 |
| ModelProvider | capabilities、validate、stream、complete、classifyError、normalizeUsage | Pi AI 优先。覆盖 openai_compatible、ollama、azure_openai、anthropic、google_ai_studio、vertex_ai、bedrock、copilot |
| CredentialSource | 按实例、用途、目的地和时限返回受限调用句柄，支持轮换、刷新合并和撤权 | 环境、受管密钥、云身份、GitHub App 与 Copilot 授权 |
| ChainPolicy | expand、filter、rank、next、settle，输出模型候选、切换原因和预算估计 | 命名有序链、按阶段和能力选链、额度切换、影子策略 |
| AgentEngine | open、run、steer、followUp、abort、checkpoint、resume、close | Pi SDK Worker。单次分类或修复走 ModelProvider，无需另起主循环 |

模型请求使用 `modelRef, purpose, messages, tools, limits, outputSchema?, transportOptions?`。
provider 专属字段必须在自身 schema 下声明。响应按 `started → delta/tool → usage → completed | interrupted | failed`
归一化，保留必要的厂商元数据与调用 ID。只有可恢复且结构相容的状态可以跨模型转移。
同一工具调用只交付一次。不支持无损转移时从已确认的证据和任务摘要重建会话并标记分支。

链可以引用子链。配置发布时展开并检查循环、最大深度、重复候选、可用身份和必需能力。
例如 `review.fast → review.full` 是选路升级，`review.full = [regional, backup]` 是同档容错。
获取跨文件证据导致升级时保留源码和用量，清掉简单档暂定结论。普通限流尊重 Retry-After 和剩余额度，
明确额度耗尽换下一个获准候选。凭据目的地不匹配直接阻断，不能借切链绕开。
超时、首个 token 前失败、部分流、工具已执行、输出格式错误分别分类。部分流先核对工具回执和检查点。
模型预算包括规划、调用、压缩、工具内模型、专项、修复、知识维护和评测，各自有用途与上限。
只由宿主决定重试，SDK 自动重试关闭或逐次暴露。缺用量、缺价格和免费单独计量。

## 触发、身份与授权

触发插件注册路由描述、HTTP 方法、内容类型、请求上限、认证方式、原文验签要求、响应期限、
归一化函数和重放键。路由归属在启动时检查，不允许遮蔽 Admin、健康检查或其他实例路径。
宿主先限制流量和大小，保留原始字节供验证，认证成功才解析业务字段。
入口生成 `Principal + ReviewIntent`，含来源实例、请求 ID、工作区、仓库、目标、基线、头版本、操作者和投递范围。
任何来自请求体的授权声明都要重新映射。只有收据和版本引用持久化后才回复已接收。

- GitHub、Gitea、Forgejo、GitLab 贡献 push、PR/MR、评论指令及反馈。PR 来源和目标仓库分别建模。
  P4、SVN 提交钩子保留 changelist 或 revision 以及匹配范围。调度、自动合批、延期、CLI、Admin 重评、
  IM 命令和 API 都提交相同的意图。按来源保留当前签名、时间窗、去重、执行窗口和恢复限制。
- 机器调用提供 `POST /api/reviews`、`GET /api/reviews/{id}` 和授权取消。
  提交使用幂等键。相同键相同有效载荷返回原任务，不同载荷返回 409。受理返回 202 与查询位置。
  调用者只引用已登记仓库、版本、入口和输出策略。不得通过 URL 参数指定任意命令、密钥或回调目的地。
- 长连接插件负责连接、心跳、重连、流控和关闭，例如 Slack Socket Mode。HTTP 与长连接共享接收收据。
  身份、作者与代操作者分别记录。不能用提交作者推导操作权限。

| 端口 | 必要能力 | 特殊约束 |
| --- | --- | --- |
| Authenticator | discover、begin、respond、callback、refresh、logout。返回挑战、跳转、主体或拒绝 | 支持交互与无交互。会话由宿主签发和撤销。回调绑定实例、请求和返回目标。 |
| RequestVerifier | verifyRaw、verifyToken、replayKey | Webhook、机器令牌和 IM 验签。未经验证不分派，重放缓存须跨副本。 |
| Directory | lookup、groups、delta、disable | 可分页同步成员与群组。稳定外部 ID 绑定来源域。禁用触发会话与权限失效。 |
| Authorizer | decide(subject, action, resource, environment) 返回范围、限制、理由和过期时刻 | 角色映射由宿主管理。默认拒绝，当前授权与快照权限取交集，重要操作前重验。 |
| SessionStore | issue、rotate、revoke、sweep、invalidatePrincipal | 登录事务一次性消费，支持跨副本、过期、退出、管理员紧急撤权和失败审计。 |

本地管理员、机器 token、现有签名与目录全部迁入。下列新增协议首版交付验证样例，生产接入需使用成熟协议库。

- LDAP 需要受保护连接、服务账号查找、用户绑定、目录属性与组映射、分页、超时和禁用检测。
  空密码和匿名绑定不可当作登录成功，避免持久化用户口令。[LDAP 认证规范](https://www.rfc-editor.org/rfc/rfc4513.html)
- OIDC 需要发现、授权码和 PKCE、state、nonce、签发者与受众校验、密钥轮换、刷新和注销。
  以 issuer 和 subject 标识用户，不能按邮箱自动合并账号。[OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html) · [OAuth 安全实践](https://www.rfc-editor.org/rfc/rfc9700.html)
- SAML 需要 SP 元数据、IdP 信任和证书轮换、登录发起、ACS 回调、签名断言、
  InResponseTo、Audience、Recipient、时间窗和断言重放检查。只消费已验证节点，按策略支持单点退出。
  [SAML Profiles](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf) · [SAML 校验清单](https://cheatsheetseries.owasp.org/cheatsheets/SAML_Security_Cheat_Sheet.html)

## VCS、搜索与沙箱

| 端口 | 操作 | 契约和回归边界 |
| --- | --- | --- |
| RevisionSource | resolve、listChanges、listTree、statMany、readMany、diff、readRange、history、blame、materialize、release | Git 固定完整 SHA、父提交、fork 与子模块。SVN 固定 revision 与路径。P4 固定 CL、depot 和 stream view。多仓引用携带各自范围。 |
| [Agent Resource SDK](agent-resources.md) | declare、resolve、stage、open、load、release、reconcile、invalidate | 从当前提示发现、policyRoot 和独立规则读取迁移至版本化来源。每次根评审先对照受信清单，按需读原件，固定快照后才规划 |
| SourceLease | acquire、renew、verify、release | 缓存键含工作区、实例、仓库、路径策略、版本及视图，取源/命中缓存均重验授权。禁止将浮动 HEAD 当成固定版本。 |
| Indexer | build、incremental、verify、stats、expire | tgrep 复用前驱前验证树和工具版本，失败回全量并计成本。没有索引时按声明回到有限路径读取。 |
| Search | plan、query、expand、rerank、cite | 返回固定引用、行范围、游标、截断原因、命中与开销。允许 AST、符号、图、跨仓检索。读源码验证后才能引用。 |
| Sandbox | probe、negotiate、prepare、spawn、abort、collect、dispose | native、Docker、Podman 和现有 socket 模式。协商只读源、暂存写入、网络、IPC、资源、进程树清理和隔离等级。 |

宿主在发布和执行前核对 required 与 offered。明确要求容器或受限进程且能力不足时拒绝执行。
native 仅用于部署信任的代码，不得充当未审核插件的隔离。容器内禁止继承控制 socket 和宿主凭据，
挂载点和临时文件核对真实路径，双向 stdio 禁用 TTY，超时回收整棵进程树。
操作系统受限进程验证样例可组合 Linux [Landlock](https://docs.kernel.org/userspace-api/landlock.html)、
进程与资源限制，或 Windows [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation)
与作业对象。逐项实测拒读、拒写、拒连、配额和派生进程清理。不能以某项 API 存在宣称等同容器。
Kubernetes、Firecracker 仍属候选。

## 选路与专项 Agent

策略以阶段注册。每个决定记录输入摘要、候选、理由码、选择、预算和策略版本，管理端能定位实际胜出的规则。
相同任务、输入和配置复用已提交决策。显式重评建立新决定，保留上一轮引用。

| 阶段 | 可扩展行为 | 宿主固定规则 |
| --- | --- | --- |
| route.admit、route.scope | 过滤事件、映射仓库和工作区、建议合批与优先级 | 身份、范围、去重、配额和终止条件不可放宽 |
| route.evidence、route.classify | 补充风险特征，执行规则或有限模型分类 | 版本不完整、高风险或证据不足保守选链，记录缺失字段 |
| route.plan、route.score | 选择普通单节点、长任务 DAG 或专项计划，打分和排序 | 校验无环、节点数、工具权限、执行窗口与费用上限 |
| route.select、route.reserve | 展开模型链、筛选能力、预测成本、选择执行器 | 持久化预算预留、并发租约和可恢复的派发身份 |
| route.escalate、route.retry | 依据跨文件证据、限流、窗口和进展调整 | 切换次数有界，重试先确认副作用，不能降低权限要求 |
| route.verify、route.deliver | 证据验证、候选复核、零发现策略和目的地建议 | 宿主提交唯一结果，限制目标和交付次数 |
| route.assess、route.shadow | 终态回判、盲审、成本校准和影子对照 | 旁路结果不得改当前报告。单独预算，未知原因单列。 |

完整[执行流程](agent-execution.md)定义匹配、拆分、并发、取消、恢复、去重和汇合。
专项清单声明 `roleId, when, priority, mode, executor, chain, promptRef, toolSet, outputSchema, maxCalls, timeoutMs, conflicts`。
条件使用声明式 all/any/not，可比较入口、语言、路径、变更类型、风险标签、规模和已验证事实。
复杂判断由已授权的纯判定插件返回匹配依据。先匹配、再按优先级、角色互斥和资源上限排队。
支持观察、并行复核和必需校验。可选专项失败标明未覆盖，必需校验失败阻止提交。
专项输出包含证据、置信说明和覆盖范围，只交回主审或验证器。不得自行发布、递归委派或扩大读权限。

例如变更触及 `migrations/**` 且包含删除列操作时，migration 角色按数据库链检查回滚和数据损失，
工具仅含查询提交和补取源码。未获名额记录 matched、skipped 和原因，不能记为已检查。
迁移现有 access、deployment、concurrency、compatibility、configuration、performance、migration、
recovery、memory_safety 九个角色。证据、契约、状态、修复建议四类委派与主审专项分开统计。
保留[现有路由回归](../../ai/builtin-agent-routing.md#一次路由的生命周期)和[专项来源](../../../packages/server/src/specialist-review.ts)。

## Pi 循环、上下文和工具

| SDK 阶段 | Pi 1.9.0 对接位置或宿主动作 | 允许的变更 |
| --- | --- | --- |
| session.open、session.resume | 资源装载、扩展绑定、会话恢复 | 选择已授权包、工具和固定叶节点，恢复后校验作用域 |
| skill.discover、skill.select、skill.invoke、skill.activate、skill.revoke | 宿主筛选目录、受理用户命令和注入固定资源 | [调用策略](skill-invocation.md)同时约束初始提示、纠偏、追问和额外挂载。仅手动资源不进入 Pi 可按名展开的目录 |
| skill.summarize、skill.publish、skill.index、skill.search、skill.describe | 工作区独立生成和检索，规划模型选用，执行模型按需补选 | [技能路由](skill-routing.md)保留作者说明。生成失败退回当前原文，摘要只辅助选择，正文和引用须另行装载 |
| loop.guard、model.retry | 宿主工具桥、任务调度器与模型出口 | [进展检查与补试](loop-guard.md)覆盖 Pi 自动续轮、委派和工具嵌套。宿主按物理尝试发放许可 |
| prompt.resolve、prompt.patch | 宿主解析资源，before_agent_start | 变更具名内容块，记录差异和最终摘要 |
| context.collect、context.retrieve | 宿主收集源码、历史、知识和工具结果 | 增加带版本与权限的证据片段，拒绝跨工作区引用 |
| context.filter、context.rank、context.pack | context、context_with_system | 可去重、降权、删节、排序或补充内容。保留系统约束和工具配对。 |
| context.compact、context.restore | session_before_compact、压缩事件、宿主恢复 | 可替换摘要策略。保留待办、证据、ID、失败和必要反例，重新估算窗口。 |
| model.prepare、model.request、model.settle | before_provider_request、after_provider_response 与宿主出口 | 准备阶段可改获准参数，发送前强制核对模型、目的地、限制和敏感字段。由宿主按实际回执结算。 |
| loop.run、turn.run、message.delta | agent_start、turn_start、message_update、message_end、turn_end | 记录流、建议纠偏、排队追问和有界续轮。增量消息不能提交结果。 |
| tool.invoke、tool.progress、tool.present | tool_call、tool_execution_*、tool_result 和宿主代理 | 调用前限制参数，工具实际返回后再变换可见结果。保留两个阶段的前后记录。 |
| loop.settle | agent_before_settle、agent_settled、进程退出 | 可建议补取或验证。宿主核对取消、成功退出与结果结构后提交。 |
| context.extract、context.expire | 结果固定、知识作业和详情清理 | 提取带来源的增量，按用途保留，禁止重新注入未经证实的结论 |

[基础 SDK](agent-sdk.md)定义循环、Skill、MCP 与上下文的注册和调用顺序。
[成对钩子](sdk.md#成对钩子)定义操作前后的独立契约，[执行规程](context-execution.md)决定裁剪和压缩，
[缓存策略](context-cache.md)管理稳定前缀和分支上下文。
只有 Pi 实际支持修改的事件才直接返回变换，其余由宿主在边界前后实施。
同一变换不得在 Pi 和宿主执行两次。统一使用基础 SDK 的 Segment，工具配对用 pairId。
补丁限定 add、replace、drop、move，带输入摘要和允许路径。每步重新校验来源、授权、工具调用与返回的配对、
窗口、输出预留和受保护规则。必要证据装不下时先缩短可选片段，再压缩或升级。仍不足则显式返回证据缺口。

ToolProvider 负责 list 和资源回收，每个 ToolDefinition 实现 describe、invoke、cancel，声明稳定 ID、版本、输入与输出 schema、
权限、只读或写入属性、成本、超时、结果上限、语言键和幂等方式。
由同一目录生成 Pi 工具、[MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
和结构化调用入口。冻结前检查原名、别名和 Pi 名称转换碰撞。
外部 MCP 支持受控 stdio 与 Streamable HTTP。发现和调用分别授权。工具目录变更只影响新快照。
未知工具、无权资源、畸形结果或未完成发现均不能进入模型首轮。

| 插件 | 迁入或新增的工具 | 约束 |
| --- | --- | --- |
| review | aicr.report_problem、aicr.publish_summary、aicr.skip | 暂存并校验，宿主拥有最终发布权 |
| review-data | aicr.get_review_commits、aicr.get_review_context、aicr.fetch_more_context、aicr.try_blame | 固定来源、范围、分页和补取。补取后清除暂定结论再验证。 |
| search | aicr.search_code、现有结构导航 | 使用 tgrep 或已启用的图索引，回读固定源码。 |
| web-search | web_search | 已授权 Brave、Exa、Tavily、SearXNG。公开搜索不授予任意网页读取。 |
| files | 列目录、读文件和范围、写暂存、产生补丁 | 普通评审只读固定源。写入须显式授权至隔离工作目录，防路径穿越与链接逃逸。不得直接修改源仓库。 |
| delegation | 已授权的前台取证、子任务和 Pi 包工具 | 按子任务重新裁剪工具集、预算、目的地和提示词。旧包不能直接注册宿主服务。 |

## 模板、常量和语言

资源目录由公共路径与插件清单在发布时合成。插件包中 `resources/prompts/`、`resources/templates/`
存放自身默认文件，`locales/` 存放字段、错误和界面文案。管理端按所有者、用途、实例、语言、状态、
来源和版本检索全部资源，禁用插件也可查看默认版本和引用情况。
可预览、对比、生效范围检查、编辑覆盖、发布、回退并查看受影响的工作区。默认文件只读，编辑产生受版本控制的覆盖层。

- 公用 `prompts/system/code-reviewer.system.md` 与公共 `templates/builtin/{problem,summary}.hbs`
  保留原位。Gitea 和飞书专用模板随插件迁移。[当前映射](../../../packages/outputs/src/template-engine.ts)
  让 Slack、Discord、Telegram 复用企微摘要。将此模板交给共享 IM 渲染插件，四方均显式引用，
  禁用企微后其他渠道仍能渲染。后续新增的企微专用模板留在企微插件。
- 专项、子代理、Pi Worker、搜索、分类、复核、反馈、压缩和知识维护的专用提示词随所有者迁移。
  共享基类归多个角色共用的领域插件。迁移前列出每个文件的加载器、打包路径、引用、变量和基线输出。
- 资源键为 `owner/kind/name@version+locale`。解析顺序为所有者默认资源、部署覆盖、工作区覆盖、
  已固定的远程版本、按序的显式 patch。远程资源仅在对应槽启用时替代该槽，必须展示最终来源。
  Langfuse 按[版本与标签](https://langfuse.com/docs/prompt-management/features/prompt-version-control)
  在发布时解析具体版本并缓存摘要，运行中不跟随标签漂移。不可用时只允许使用经验证的固定版本或声明的本地回退。
- 系统保护层、工具契约、输出 schema 和授权规则由宿主在最终发送前重验。可替换指定段落、
  前插、后插或按摘要打补丁。缺少目标、占位符类型改变或越权覆盖均阻止发布。
  保留 `{{REPO_INSTRUCTION_SUMMARIES}}`、`{{ACTIVE_SKILL_SUMMARIES}}`、`{{MEMORY_HINTS}}`、
  `{{TASK_CONTEXT}}`。仓库文本和工具结果只作为数据插入一次，不能再次执行模板。
- SDK 拥有协议标识、错误码、单位、默认值、权限和事件名。插件拥有专用常量、资源 ID 与语言键。
  从同一清单生成联合类型、校验器、表单选项与文档。禁止在 UI、SQL、配置与客户端复制同一枚举。
  普通局部计算保留可读字面值。用户文本使用消息键和类型化参数，中文与英文检查键、变量、复数、时区和单位。
  管理界面取用户语言，评审输出取任务语言，缺失时按语言、工作区默认、包默认回退并报告。
  协议值、代码、引用不翻译。语言包不改变历史运行的实际送审内容。

### 资源管理接口

管理端使用 `/api/admin/resources`。资源 ID 由宿主编码，不将模板路径拼接进 URL。
公共资源以保留所有者登记。插件停用时仍能查看清单和历史，删除制品前须确认无活动引用。

| 操作 | 请求与结果 |
| --- | --- |
| GET 集合、GET /{id}/versions | 用 owner、kind、locale、workspace、状态与游标过滤，返回默认、覆盖、有效版本、引用数与可写权限 |
| POST /{id}/preview | 传基线版本、补丁、语言和脱敏变量，返回按层差异、未绑定变量、类型错误、渲染结果、估计令牌与受影响的前缀段 |
| POST /{id}/overrides | 按工作区、语言、expectedVersion 和 operationId 保存草稿，拒绝编辑其他所有者的默认文件 |
| POST /{id}/publish | 验证资源摘要、受影响实例、语言占位符和保护段，条件发布配置代次，返回生效范围和代次 |
| POST /{id}/restore | 以历史版本创建新覆盖，重新执行当前策略检查。版本冲突 409，变量错误 422，越权 403 |

预览不能发模型请求或触发真实交付。远程提示源下载使用单独的只读取词权限，
固定版本及摘要进入发布记录。管理端同时显示模板差异和按实际渲染计算的差异，
避免只比较文本而遗漏输入变量或工具 schema 变化。

## 输出和远程动作

输出扩展分成目标解析、策略、收件人、格式化、附件、投递、对账、反馈和工单生命周期。
每目的地独立确认。保留行评与摘要、无问题策略、引用、提及、工单复开与解决、作者通知、图片回退、
回复关联和编辑撤回。由宿主验证路由范围，插件不能自行扩发。

| 集成包 | 现有渠道 ID |
| --- | --- |
| GitHub | github_pr_review、github_issue、github_problem_issue |
| Gitea、Forgejo | gitea_pr_review、gitea_issue、gitea_problem_issue |
| GitLab | gitlab_mr_review、gitlab_problem_issue |
| 企微、飞书 | wecom_bot、wecom_app、feishu_bot、feishu_app |
| 其他 IM | slack_app、discord_bot、telegram_bot |

脚本和远程输出均为首版正式实现。示意配置只引用部署登记的目标。

```yaml
outputs:
  - instance: archive-report
    plugin: aicr.output.script
    config:
      executable: approved-report-writer
      sandbox: restricted-output
      input: review-result-v1
  - instance: notify-ci
    plugin: aicr.output.http
    config:
      destination: approved-ci-endpoint
      method: POST
      credential: ci-delivery
      template: aicr.output.http/report
```

脚本执行固定摘要的程序和结构化参数，JSON 通过 stdin，禁止 shell 字符串拼接。
限制环境、目录、网络、时长、输出字节与子进程。约定 stdout 为单个有界回执，退出 0 且回执匹配才确认。
远程请求使用登记的方法、路径和目的地，检查解析地址，禁用任意重定向。内部服务只按部署白名单放行。
发送稳定幂等键、版本、时间和最小必要的脱敏结果，按策略附受控认证与追踪 ID。
响应按 schema 验证业务确认。仅收到 202 时使用登记的查询或认证回调确认。超时、断连、
脚本退出前的外部副作用均可能为 unknown。仅明确未执行或目标承诺按键幂等时自动重试，保留死信和人工对账。
参照 [OWASP 命令参数边界](https://cheatsheetseries.owasp.org/cheatsheets/OS_Command_Injection_Defense_Cheat_Sheet.html)
及 [SSRF 防护](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)。

## 存储、观测与其他扩展点

| 端口 | 必需语义和默认实现 | 异常验证 |
| --- | --- | --- |
| StateStore | 领域仓储、事务、唯一键、CAS、租约、fence、分页、迁移和 outbox。SQLite、PostgreSQL。 | 两个进程争用、事务中断、旧持有者迟到、重复写入、分页间清理 |
| ConfigStore、Queue、SessionStore | 配置修订、任务领取、续锁、确认、延迟、去重、死信与会话注销。保留现有内存、文件、SQLite、PG、Redis 各自支持的组合。 | 按能力协商，不能把内存或文件声明成跨主机持久队列。覆盖重启、过期领取和撤权。 |
| Cache | getMany、put、invalidate、TTL、容量、按需 CAS 和命名空间。内存、Redis。 | 缓存失效可重算，命中仍重验权限。不得把缓存当唯一账本。 |
| BlobStore | 分块读写、范围读、内容校验、条件创建、版本删除、临时引用、配额和清扫。默认文件系统。 | 先写不可变对象再提交元数据，失败扫孤儿。引用释放后清理所有版本。验证断点、同键冲突、链接与过期。 |
| Telemetry | metrics、trace、log、audit、flush、health。保留现有 Admin 本地统计、Prometheus、OTLP。 | 进程指标低基数。丢包、慢接收端、背压和恢复有独立计数。强制审计用持久通道。 |

S3 和 RustFS 使用独立配置实例，复用对象端口。逐项探测条件写入、版本控制、多段上传、范围读和删除能力。
缺少必要条件写时由数据库 CAS 选择不可变版本。不能靠对象列表推断已提交状态。
参照 [S3 条件写](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)和 [RustFS](https://docs.rustfs.com/en)。

遥测从脱敏事件构造任务、节点、模型、工具、知识、交付的父子 span。请求和 run ID 仅用于受权明细或 trace，
禁止作为 [Prometheus 标签](https://prometheus.io/docs/practices/naming/)。Langfuse 可通过
[OTLP](https://langfuse.com/integrations/native/opentelemetry)或独立 exporter 按白名单订阅用量、延迟、错误和评分。
追踪与远程提示词读取使用独立授权。完整回放正文不能随默认观测事件外发。
SDK 为统一事件定义固定版本，升级外部语义约定只需替换映射。

额外开放评审质量抽检、候选复核、人工裁决、可信 CI 检查、成员归属、脱敏加强、风险规则、
计价、配额建议、备份、保留期清理执行器和管理端只读卡片。自改进插件接收已授权的运行结果与交付摘要，
依次提取信号、聚合同类、复核、生成改进建议和离线对照。不能自行修改生产代码、系统提示词或授权策略。
知识自动更新遵循[独立规则](knowledge.md)，运行故障诊断按[原有边界](../../ai/builtin-agent-improvement-loop.md)
保留原因、复发、关闭、复开与导出，不与项目知识共用检索空间。
