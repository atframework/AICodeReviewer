# 插件平台 SDD · 组件接口表

本文档列出了 `@aicr/plugin-sdk` 涵盖的能力域与默认内置实现（文中端口与事件名为新平台目标命名）。所有扩展点统一遵守[宿主事件与失败语义](sdd.md#事件与失败语义)；具体方法签名见[领域端口规范](ports.md)，插件注册、前后钩子和发布流程见[插件开发指南](sdk.md)。

后续接入新的外部平台或后端时，只需新增插件包并在部署清单中登记。只有引入跨领域的通用语义时才修改 SDK，并同步补齐运行时校验、一致性测试及中英文语言资源。单个协议插件无需引入整个服务端应用即可独立开发和测试。

## 模型、链与引擎

| 端口 | 核心方法与职责 | 内置实现或首版样例 |
| --- | --- | --- |
| `ModelCatalog` | `list`、`resolve`、`refresh`；提供模型身份、协议、上下文窗口、输出上限、输入模态、推理能力、工具支持、缓存能力和价目来源 | 内置 `models.dev` 离线快照、在线刷新、显式覆盖与离线回退 |
| `ModelProvider` | `capabilities`、`validate`、`stream`、`complete`、`classifyError`、`normalizeUsage` | 优先基于 Pi AI 实现，覆盖 `openai_compatible`、`ollama`、`azure_openai`、`anthropic`、`google_ai_studio`、`vertex_ai`、`bedrock`、`copilot` |
| `CredentialSource` | 按实例、用途、目标端点和有效期颁发受限调用句柄，支持轮换、并发刷新合并与立即撤销 | 环境变量、受管密钥库、云原生身份、GitHub App 与 Copilot 授权 |
| `ChainPolicy` | `expand`、`filter`、`rank`、`next`、`settle`；负责模型候选编排、故障切换理由与费用估算 | 命名有序模型链、按阶段与能力筛选、额度耗尽切换与影子策略 |
| `AgentEngine` | `open`、`run`、`steer`、`followUp`、`abort`、`checkpoint`、`resume`、`close` | Pi SDK Worker；任务分类、格式修复等单次短调用直接走 `ModelProvider`，不启动完整会话循环 |

模型请求统一采用 `modelRef, purpose, messages, tools, limits, outputSchema?, transportOptions?`，各厂商的专有选项必须在各自插件的 schema 下显式声明。响应事件流统一归一化为 `started → delta/tool → usage → completed | interrupted | failed`，保留必要的厂商元数据与工具调用 ID。切换模型时，只有结构兼容且可恢复的状态才能跨模型延续，同一工具调用只能交付一次；若无法无损迁移，则基于已确认的源码依据和任务摘要重建会话并标记分支。

正式入口目前可注册 OpenAI 兼容、Ollama 和 Anthropic 模型绑定。宿主调用现有 `ModelProvider` 适配器，并由发送边界限制工作区、凭据和端点。工具名称超出厂商限制时转换成稳定别名，调用 ID 保持原值。Anthropic 的已完成工具调用随助手消息发送，结果按调用 ID 紧接其后。尚未通过厂商真实流式接口的用例继续单独核验。[Anthropic 工具回包格式](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)

模型链支持嵌套引用子链，配置发布前会完整展开并校验是否存在循环引用、超深嵌套、重复候选、凭据不可用或能力缺失。例如 `review.fast → review.full` 表示按风险升级档位，而 `review.full = [regional, backup]` 表示同档容错切换。因跨文件依赖触发升级时，保留已获取的源码和已产生的费用，同时清除低档位的暂定结论。遭遇普通限流时，遵循 `Retry-After` 与剩余时间决定等待或切换；确认账户额度耗尽时切换到下一个独立配额的已授权候选；若因凭据与目标端点不匹配被拒，则直接阻断，不能借切换模型链绕过安全限制。

模型调用失败按超时、首 token 前失败、部分响应中断、工具已执行后中断和输出格式错误分别归类；部分流中断后先核对工具执行记录与检查点再决定下一步。模型配额涵盖规划、主审、压缩、工具内模型、专项、修复、知识维护和离线评测，每类都有独立用途标识和上限。所有重试调度统一归宿主，底层 SDK 的透明自动重试一律关闭（或显式接入逐次许可）。用量缺失、价格缺失和免费模型分开统计，互不混淆。

## 触发、身份与授权

触发插件需声明路由表、HTTP 方法、内容类型、请求体上限、认证方式、原始字节验签需求、响应时限、事件归一化函数以及防重放键。宿主在启动阶段校验路由归属，防止插件路由遮蔽 Admin 接口、健康检查或其他插件实例。请求到达时，宿主先执行限流和体积限制，保留原始字节完成验签后再解析业务载荷。

签名路由使用当前触发实例注册的 `RequestVerifier`；令牌路由可以使用平台验证器，令牌受众仍须绑定触发实例。发布后，正在归一化或受理的请求保持原路由版本，结束后释放版本引用。路由表尚未同步时，新请求收到可重试的 503。撤权优先于旧版本引用，归一化、受理和应答之间都会复核权限。

GitLab 使用 `whsec_` 签名令牌时，由 Standard Webhooks 库校验原始正文及时间戳，已验签的 `webhook-id` 用于受理去重。使用旧式 Secret token 的部署按该路由的已绑定令牌校验。两种配置均需校验工作区和仓库。 [GitLab Webhook 签名令牌](https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens)

签名插件在清单中声明 `requestBodyReader` 端口依赖和 `ingress:body:read` 权限，经授权后通过 `ctx.use(Port.RequestBodyReader, HttpRequestBody.Binding)` 获取原文。`read(bodyRef, call)` 返回 Base64 编码的原始字节。宿主将读取限定为同一个 HTTP 请求、工作区、插件实例与发布版本，并在应答、超时或撤权后移除引用。

正式 HTTP 入口分别触发 `ingress.verify`、`ingress.normalize`、`ingress.accept` 的前置和后置钩子。前置钩子收到路由及正文摘要，可拒绝当前操作。后置钩子收到成功、拒绝或失败状态及可用的受理回执引用。原始正文、认证凭据和解析后的身份留在原调用内。已提交受理后，观察钩子失败仍返回原回执。

所有触发入口最终产出统一的 `Principal + ReviewIntent`，包含来源实例、请求 ID、工作区、仓库、目标对象、基线版本、待审版本、操作者和投递范围。任何来自外部请求体的权限声明都必须由宿主重新映射核验；只有受理记录与固定版本引用落库后，才向外部回复受理成功。

- **平台与多入口复用**：GitHub、Gitea、Forgejo 和 GitLab 插件统一贡献 push、PR/MR、评论命令与反馈处理，其中 PR 的源仓库与目标仓库分开建模；P4 与 SVN 提交钩子保留 changelist 或 revision 以及匹配范围；定时调度、自动合批、延期、CLI、Admin 手动重评、IM 命令和机器 API 全部收敛到同一 `ReviewIntent` 模型，保留各来源原有的验签、时间窗、去重、执行窗口和恢复约束。
- **HTTP 机器 API**：暴露 `POST /api/reviews`、`GET /api/reviews/{id}` 以及授权取消接口。提交时要求携带幂等键：同键同载荷返回原任务，同键异载荷返回 `409`，成功受理返回 `202` 与查询地址。调用方只能引用已登记的仓库、版本、入口和输出策略，严禁通过参数传入任意命令、密钥或外部回调 URL。
- **长连接与身份区分**：长连接订阅插件（如 Slack Socket Mode）自行管理建连、心跳、重连、流控和关闭，但与 HTTP 触发器共用同一套受理记录。系统严格区分登录主体、代码提交作者与代操作人，绝不把 Git/VCS 提交作者直接推导为操作授权主体。

| 端口 | 核心能力 | 安全与行为约束 |
| --- | --- | --- |
| `Authenticator` | `discover`、`begin`、`respond`、`callback`、`refresh`、`logout`；返回认证挑战、跳转地址、主体或拒绝 | 同时支持交互式与无交互认证；会话由宿主签发和撤销；回调严格绑定实例、登录事务和回跳白名单 |
| `RequestVerifier` | `verifyRaw`、`verifyToken`、`replayKey` | 覆盖 Webhook、机器令牌与 IM 回调验签；未通过验签绝不分派，防重放缓存跨副本共享 |
| `Directory` | `lookup`、`groups`、`delta`、`disable` | 支持分页同步成员与用户组；外部稳定 ID 与来源域联合绑定；禁用成员立即触发会话与权限失效 |
| `Authorizer` | `decide(subject, action, resource, environment)` 返回允许范围、限制条件、原因和有效期 | 角色映射由宿主统一管理；默认拒绝，运行期取“当前权限 ∩ 任务快照权限”，关键操作前复验 |
| `SessionStore` | `issue`、`rotate`、`revoke`、`sweep`、`invalidatePrincipal` | 登录事务一次性消费，支持跨副本同步、过期清理、主动登出、紧急撤销权限及失败审计 |

现有的本地管理员、机器 API 令牌、Webhook 验签和成员目录将全部迁入上述端口。以下三种企业身份协议在首版提供可运行的验证样例，正式生产接入时需依托成熟的协议安全库：

- **LDAP**：要求加密连接、专用服务账号查询、用户绑定认证、目录属性与组映射、分页查询、超时控制和禁用检测；严禁把空口令或匿名绑定当作登录成功，绝不持久化用户明文口令。[LDAP 认证规范](https://www.rfc-editor.org/rfc/rfc4513.html)
- **OIDC**：覆盖服务端点发现、授权码流程加 PKCE、`state`、`nonce`、签发方与受众校验、JWKS 密钥轮换、令牌刷新和登出；按 `issuer + subject` 唯一标识用户，禁止按邮箱自动合并账号。[OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html) · [OAuth 安全实践](https://www.rfc-editor.org/rfc/rfc9700.html)
- **SAML**：提供 SP 元数据、IdP 信任配置与证书轮换、SP 发起登录、ACS 回调、断言签名验证、`InResponseTo`、`Audience`、`Recipient`、有效期与断言重放检查，仅消费验证库输出的已校验断言，并按策略支持单点登出。[SAML Profiles](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf) · [SAML 安全核查清单](https://cheatsheetseries.owasp.org/cheatsheets/SAML_Security_Cheat_Sheet.html)

## VCS、搜索与沙箱

| 端口 | 核心操作 | 规范与回归边界 |
| --- | --- | --- |
| `RevisionSource` | `resolve`、`listChanges`、`listTree`、`statMany`、`readMany`、`diff`、`readRange`、`history`、`blame`、`materialize`、`release` | Git 固定完整提交 SHA、父提交、fork 信息与子模块；SVN 固定 revision 与路径历史；P4 固定 CL、depot 与 stream view；多仓库场景各自携带独立范围 |
| [Agent Resource SDK](agent-resources.md) | `declare`、`resolve`、`stage`、`open`、`load`、`release`、`reconcile`、`invalidate` | 取代现行本地树扫描、`policyRoot` 补缺和 Git 规则特例；每次评审先对照可信清单增量拉取，快照提交后再规划 |
| `SourceLease` | `acquire`、`renew`、`verify`、`release` | 缓存键包含工作区、实例、仓库、路径策略、版本和视图；拉取或命中缓存前均复验权限，严禁把浮动 `HEAD` 当作固定版本 |
| `Indexer` | `build`、`incremental`、`verify`、`stats`、`expire` | `tgrep` 做增量前必须验证前驱树和工具版本，不匹配则回退全量重建并计入成本；无索引时按声明退回有界路径读取 |
| `Search` | `plan`、`query`、`expand`、`rerank`、`cite` | 返回固定引用、行号范围、续页游标、截断原因、命中项与开销；支持 AST、符号、代码图和跨仓检索；所有引用必须回读固定源码确认 |
| `Sandbox` | `probe`、`negotiate`、`prepare`、`spawn`、`abort`、`collect`、`dispose` | 支持 `native`、Docker、Podman 与既有受管 socket 模式；协商只读挂载、临时写区、网络、IPC、资源限额、进程树回收和隔离级别 |

宿主在配置发布与任务启动前都会核对“任务要求（required）”与“环境能力（offered）”。当任务明确要求容器或受限进程而当前环境不满足时，直接拒绝运行。`native` 模式仅适用于部署方完全信任的代码，绝不能充当未审核插件的安全沙箱。容器内禁止继承控制 socket 与宿主机凭据，所有挂载路径与临时文件须解析真实路径防止越界，双向 stdio 禁用 TTY，超时时必须清理整棵进程树。操作系统受限进程样例可基于 Linux [Landlock](https://docs.kernel.org/userspace-api/landlock.html) 配合进程/资源限制，或 Windows [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation) 配合 Job Object 实现，并逐项实测拒绝读取、拒绝写入、拒绝联网、配额和派生进程回收，不能因为操作系统存在某项 API 就宣称具备等同容器的隔离强度。Kubernetes Pod 与 Firecracker 仍保留为后续候选方案。

## 选路与专项 Agent

路由策略按阶段注册，每次路由决策都会持久化输入摘要、候选列表、原因码、最终选择、配额估算和策略版本，确保管理端能够准确回溯胜出规则。相同任务、输入和配置下直接复用已提交的决策；用户显式发起重评时创建新决策并关联上一轮引用。

| 路由阶段 | 允许插件扩展的行为 | 宿主强制不变的底线 |
| --- | --- | --- |
| `route.admit`、`route.scope` | 过滤无效事件、映射仓库与工作区、建议合批和调整优先级 | 身份认证、权限范围、去重键、配额上限与终止条件不可放宽 |
| `route.evidence`、`route.classify` | 补充业务风险特征，执行规则分类或有界模型分类 | 版本不完整、高风险或信息不足时保守选链，并记录缺失字段 |
| `route.plan`、`route.score` | 决定走单节点普通评审、长任务 DAG 还是并发专项图，并对方案打分排序 | 校验无环图、节点上限、工具权限、执行窗口与费用上限 |
| `route.select`、`route.reserve` | 展开模型链、按能力过滤、预估费用并选择执行器 | 持久化配额预留、并发租约和可恢复的任务派发身份 |
| `route.escalate`、`route.retry` | 根据跨文件风险、限流、窗口压力或进展停滞调整档位或重试 | 切换次数有界，重试前先确认外部副作用，不得降低权限要求 |
| `route.verify`、`route.deliver` | 核验依据、复核候选结论、应用无问题策略并建议目标渠道 | 宿主掌握唯一结果提交权，严格限制目标清单和投递次数 |
| `route.assess`、`route.shadow` | 事后质量抽检、盲审对照、费用校准和影子对比 | 旁路输出绝不干扰当前正式报告，使用独立预算，缺失项单列 |

完整的匹配、任务拆分、并发调度、取消、故障恢复、根因去重和汇合流程见[专项执行设计](agent-execution.md)。每个专项角色通过清单声明 `roleId, when, priority, mode, executor, chain, promptRef, toolSet, outputSchema, maxCalls, timeoutMs, conflicts`。触发条件使用声明式的 `all`/`any`/`not` 表达式，可基于触发入口、语言、路径、变更类型、风险标签、规模与已核实信息求值；复杂条件由经授权的纯判定插件返回依据。调度时先匹配，再按必需优先、优先级降序、互斥规则和资源上限排序，支持影子观察、并行复核与必需校验三种模式（可选专项失败标记未覆盖，必需校验失败阻断发布）。专项输出包含代码依据、置信说明与检查覆盖范围，只回传给主审或独立核验器，无权自行发布、递归委派或扩大文件读权限。

例如，当代码变更触及 `migrations/**` 且包含破坏性删列操作时，`migration` 专项用授权的模型链核查回滚方案与数据丢失风险，工具集限于查询提交和补充读取源码。配额不足时记录“已匹配但跳过”和具体原因。[专项插件](../../../plugins/policy/specialists/src/index.ts)定义 `access`、`deployment`、`concurrency`、`compatibility`、`configuration`、`performance`、`migration`、`recovery`、`memory_safety` 九类专项。主审发起的 `evidence`、`contract`、`state`、`fix` 四类定向核查与专项分开统计，验收沿用[路由生命周期](../../ai/builtin-agent-routing.md#一次路由的生命周期)。

## Pi 循环、上下文和工具

| SDK 阶段 | 对应的 Pi 1.9.0 钩子或宿主动作 | 允许扩展调整的范围 |
| --- | --- | --- |
| `session.open`、`session.resume` | 资源加载、扩展绑定与会话恢复 | 选择已批准扩展、固定会话节点和工具子集；恢复后复验作用域 |
| `skill.discover`、`select`、`invoke`、`activate`、`revoke` | 宿主筛选目录、受理用户命令并注入固定技能内容 | 见[调用策略](skill-invocation.md)，同时约束初始提示、纠偏、追问与额外挂载；仅手动技能不进入 Pi 按名展开目录 |
| `skill.summarize`、`publish`、`index`、`search`、`describe` | 工作区私有摘要生成与检索，规划选用及执行补选 | 见[技能路由](skill-routing.md)，保留作者说明作为回退基线；摘要仅辅助筛选，正文与引用另行受控加载 |
| `loop.guard`、`model.retry` | 宿主工具桥、任务调度器与模型出口 | 见[循环保护与重试](loop-guard.md)，覆盖 Pi 自动续轮、委派和嵌套工具；宿主在每次发送前检查权限与额度 |
| `prompt.resolve`、`prompt.patch` | 宿主解析模板资源，`before_agent_start` | 仅修改具名内容块，完整记录差异与最终摘要 |
| `context.collect`、`context.retrieve` | 宿主收集源码、历史、知识和工具结果 | 追加带版本与权限标识的片段，拒绝跨工作区引用 |
| `context.filter`、`rank`、`pack` | `context`、`context_with_system` | 支持去重、降权、裁剪、重排与补充，但严禁破坏系统保护规则或拆散工具调用配对 |
| `context.compact`、`context.restore` | `session_before_compact`、压缩事件与宿主恢复 | 允许替换摘要算法，但必须保留待办事项、引用依据、关键 ID、失败记录和必要反证，并重新核算窗口 |
| `model.prepare`、`request`、`settle` | `before_provider_request`、`after_provider_response` 与宿主出口 | 准备阶段可调整已授权参数，发送前强制复核模型、目标端点、限额与脱敏；宿主按实际回执结算 |
| `loop.run`、`turn.run`、`message.delta` | `agent_start`、`turn_start`、`message_update`、`message_end`、`turn_end` | 记录流式事件、注入纠偏、排入追问或建议有界续轮；增量消息绝不能用于提交最终结论 |
| `tool.invoke`、`tool.progress`、`tool.present` | `tool_call`、`tool_execution_*`、`tool_result` 与宿主代理 | 执行前收窄参数，执行后单独转换对 Agent 可见的视图，原始结果与可见视图分开保存 |
| `loop.settle` | `agent_before_settle`、`agent_settled` 与进程退出 | 可建议补充读取或核验；宿主核对无取消、进程正常退出且结构合法后才提交结果 |
| `context.extract`、`context.expire` | 结果固定、知识维护作业与详情过期清理 | 提取附带固定来源的知识增量，按用途保留；禁止把未经核实的临时结论直接写回知识库 |

各阶段的注册与先后次序见[基础 SDK](agent-sdk.md)，前后钩子语义见[成对钩子](sdk.md#成对钩子)，裁剪与压缩算法见[上下文执行规程](context-execution.md)，稳定前缀与分支缓存见[上下文缓存](context-cache.md)。只有 Pi 原生明确支持修改的事件才直接在扩展回调中返回变换，其余操作由宿主在边界前后执行，同一变换绝不在 Pi 和宿主侧重复运行两次。上下文统一采用基础 SDK 定义的 `Segment`，工具调用与结果通过 `pairId` 强绑定；所有上下文补丁仅支持 `add`、`replace`、`drop`、`move`，并校验输入摘要与白名单路径。每步变换后都会复查来源权限、工具配对、窗口上限、输出预留和受保护规则；当必要依据装不下时，先缩减可选片段，再触发压缩或切换更大窗口，仍放不下时明确报告覆盖缺口。

`ToolProvider` 负责目录枚举与会话级释放，每个 `ToolDefinition` 实现 `describe`、`invoke`、`cancel`，并声明稳定 ID、版本、输入输出 schema、权限要求、读写副作用、预估开销、超时、结果字节上限、语言键和幂等策略。平台由同一份工具定义同时生成 Pi 工具、[MCP 工具](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)与结构化调用入口，在冻结目录前检查原名、别名和 Pi 名称转换冲突。外部 MCP 服务支持受控 stdio 与 Streamable HTTP 两种传输，发现与调用分别授权，工具列表更新只影响新会话快照；未登记工具、越权资源、畸形结果或尚未就绪的服务均不能进入模型首轮请求。

| 归属插件 | 迁入或新增的工具 | 权限与行为约束 |
| --- | --- | --- |
| `review` | `aicr.report_problem`、`aicr.publish_summary`、`aicr.skip` | 仅暂存并做结构校验，最终发布权归宿主 |
| `review-data` | `aicr.get_review_commits`、`aicr.get_review_context`、`aicr.fetch_more_context`、`aicr.try_blame` | 绑定固定代码版本、范围、分页和补充读取；补读新内容后清除旧暂定结论再重新核验 |
| `search` | `aicr.search_code` 与代码结构导航工具 | Git 可用 `tgrep` 选候选路径，宿主以固定版本回读确认。无候选或索引失败时扫描 VCS，随结果返回读取缺口及续页游标 |

固定版本的文本搜索按页返回 `hits`、`filesExamined`、`fileReadGaps`、`truncated` 和可用的 `nextCursor`。匹配到回包上限时，缩小路径或查询范围。出现读取缺口或尚有后续页时，空命中只代表已检查的部分。SVN 仓库不可达、权限失败或取消时返回错误，只有固定版本中确实缺少目标子路径才返回空树。
| `web-search` | `web_search` | 仅放行已授权的 Brave、Exa、Tavily、SearXNG；公开搜索权限不等于任意网页抓取权限 |
| `files` | 目录枚举、按行读取、临时区写入与补丁生成 | 普通评审仅限只读固定源；写入操作须显式授权到隔离临时目录并防路径穿越/符号链接逃逸，严禁直接改动源仓库 |
| `delegation` | 受控前台核查、子任务委派与 Pi 包工具 | 按子任务重新裁剪工具集、配额、目标端点和提示词；第三方扩展包无权直接注册宿主服务 |

## 模板、常量和语言

管理端的资源总目录在配置发布时由“公共路径 + 各插件清单”合并生成。插件自带的默认提示词和输出模板存放在各自包内的 `resources/prompts/`、`resources/templates/`，字段文案、错误提示和界面翻译存放在 `locales/`。管理端支持按所有者、资源类型、实例、语言、状态、来源和版本检索所有资源，即使插件已停用仍可查看其默认版本和引用状态；支持差异预览、影响范围检查、创建覆盖层、发布与回滚（包内默认文件始终只读，所有编辑均生成版本化覆盖层）。

- **公共与共享模板归属**。公共系统提示词和公共输出模板仍在原位。Gitea、飞书和企业微信的专用模板随各自包维护。Slack、Discord、Telegram 和企业微信的公共摘要由各渠道显式引用独立的 [`im-render` 包](../../../plugins/output/im-render)，停用某个渠道时其他渠道仍可渲染。
- **专用提示词归属**：专项、子代理、Pi Worker、搜索、任务分类、复核、反馈、会话压缩及知识维护等专用提示词随各自所属插件迁移，多角色共用的基础片段归对应领域插件。迁移前逐个建立旧文件路径、调用方、目标所有者、资源 ID、变量清单与基线渲染输出。
- **解析优先级与远端版本固定**：资源采用 `owner/kind/name@version+locale` 标识，解析顺序依次为：所有者默认文件 → 部署级覆盖 → 工作区覆盖 → 已固定的远端版本 → 按序应用的显式补丁。远端提示源只在对应槽位启用时生效，并明确展示最终来源。接入 Langfuse 时，按其[版本与标签机制](https://langfuse.com/docs/prompt-management/features/prompt-version-control)在配置发布阶段把标签解析为具体版本号并缓存摘要，运行中绝不跟随远端标签漂移；远端不可用时只能使用经校验的固定版本或明确声明的本地回退。
- **模板安全与占位符保护**：宿主在最终发送前会复核系统保护段、工具规范、输出 schema 与授权规则。补丁仅允许对许可段执行替换、前插、后插或按摘要打补丁；目标段缺失、占位符类型改变或企图覆盖受保护段都会阻断发布。保留 `{{REPO_INSTRUCTION_SUMMARIES}}`、`{{ACTIVE_SKILL_SUMMARIES}}`、`{{MEMORY_HINTS}}` 和 `{{TASK_CONTEXT}}` 占位符。来自仓库源码和工具输出的文本仅作为纯数据单次插入，严禁再次执行模板求值。
- **常量与双语一致性**：SDK 统一维护协议标识、错误码、计量单位、默认值、权限和事件名，插件维护自身专属常量、资源 ID 与语言键；联合类型、运行时校验器、表单选项和参考文档全部从同一份清单自动生成，避免在 UI、SQL、配置与客户端重复抄写枚举（局部业务计算仍保留清晰字面值）。面向用户的文本一律使用消息键加类型化参数，CI 同步核对中英文键集、占位符、复数形式、时区和单位。管理界面随当前用户语言切换，评审报告随任务锁定语言渲染，缺翻译时按“指定语言 → 工作区默认 → 包默认”回退并记录缺失键。协议字段值、代码片段与位置引用不做翻译，语言包更新也不改写历史运行的实际送审内容。

### 资源管理接口

管理端资源接口统一挂载在 `/api/admin/resources` 下。资源 ID 由宿主编码生成，禁止把模板文件路径直接拼接进 URL；公共资源使用保留所有者 ID 登记。插件停用期间仍可查询清单与版本历史，彻底删除插件包前须确认无活动引用。

| 接口 | 请求与返回语义 |
| --- | --- |
| `GET /`、`GET /{id}/versions` | 支持按 `owner`、`kind`、`locale`、`workspace`、状态和游标过滤，返回默认版本、覆盖层、当前生效版本、引用计数与可写权限 |
| `POST /{id}/preview` | 传入基线版本、补丁、语言与脱敏变量，返回逐层差异、未绑定变量、类型错误、渲染结果、估算 token 及受影响的缓存前缀段 |
| `POST /{id}/overrides` | 按工作区、语言、`expectedVersion` 和 `operationId` 保存草稿，拒绝篡改其他所有者的默认文件 |
| `POST /{id}/publish` | 校验资源摘要、受影响实例、双语占位符与保护段，按条件发布新配置版本，返回生效范围与新版本号 |
| `POST /{id}/restore` | 基于历史版本创建新覆盖层并重新通过当前策略校验；版本冲突返回 `409`，变量非法返回 `422`，越权返回 `403` |

预览接口严格只读，不发起任何模型调用或外部投递。拉取远端提示源使用独立的只读取词权限，具体版本号和内容摘要随发布记录落库。管理端同时呈现“模板源码差异”与“最终渲染差异”，避免仅比对模板文本而遗漏输入变量或工具 schema 变化。

## 输出和远程动作

输出体系按职责拆分为目标解析、发送策略、收件人映射、内容格式化、附件处理、实际投递、事后对账、开发者反馈和受管工单生命周期，每个输出目标独立确认。重构完整保留现有的行级评论与总评摘要、无问题策略、引用定位、成员提及、工单复开与关闭、作者通知、图片回退、回复关联以及编辑撤回能力；路由范围始终由宿主校验，插件不能擅自向未授权目标扩发。

接入已审核的 HTTP 输出插件时，在工作区 `plugin_instances` 登记包和实例，在 `outputs.channels` 用 `binding.instance_id`、`binding.contribution_id` 绑定 `Port.Output`。锁文件把通道 ID 列入 `allowedDestinations`，插件通过 `ctx.use(Port.Egress, channelId)` 取得该目的地。宿主固定包摘要、实例参数和通道配置，在报告提交后按原绑定执行。重启时从已保存的意图恢复对账，实例更换后已外发的旧意图等待原渠道核对。

| 集成插件包 | 迁入的既有渠道 ID |
| --- | --- |
| GitHub | `github_pr_review`、`github_issue`、`github_problem_issue` |
| Gitea / Forgejo | `gitea_pr_review`、`gitea_issue`、`gitea_problem_issue` |
| GitLab | `gitlab_mr_review`、`gitlab_problem_issue` |
| 企业微信 / 飞书 | `wecom_bot`、`wecom_app`、`feishu_bot`、`feishu_app` |
| 其他 IM | `slack_app`、`discord_bot`、`telegram_bot` |

脚本输出与远程 HTTP 输出均为首版正式能力。以下配置示例中，所有可执行程序、沙箱策略和外部端点均只引用管理员预先登记的命名资源：

```yaml
# 登记评审结果的投递方式
outputs:
  # 为归档脚本命名，供工作流引用
  - instance: archive-report
    # 使用脚本输出插件
    plugin: aicr.output.script
    # 设置脚本执行方式
    config:
      # 引用已批准的可执行程序
      executable: approved-report-writer
      # 指定隔离脚本进程的沙箱
      sandbox: restricted-output
      # 指定传给脚本的评审结果格式
      input: review-result-v1
  # 为通知 CI 的输出实例命名
  - instance: notify-ci
    # 使用 HTTP 输出插件
    plugin: aicr.output.http
    # 设置远程请求的目标和内容
    config:
      # 引用已授权的 CI 接收端
      destination: approved-ci-endpoint
      # 指定发送报告使用的 HTTP 方法
      method: POST
      # 引用已获投递权限的凭据
      credential: ci-delivery
      # 指定渲染请求正文的插件模板
      template: aicr.output.http/report
```

- **脚本输出**：仅执行经管理员固定摘要的程序，采用结构化参数数组，评审结果以 JSON 通过 `stdin` 传入，严禁任何形式的 shell 字符串拼接。同时限制环境变量、工作目录、网络、超时、输出字节数和子进程数；约定 `stdout` 返回单个有界 JSON 回执，仅当退出码为 0 且回执匹配当前操作时才记为确认成功。
- **远程 HTTP 输出**：仅向预先登记的端点使用指定 HTTP 方法和路径发起请求，连接前校验解析后的目标 IP 并禁用任意重定向，内网地址仅按部署白名单放行。请求携带稳定幂等键、版本号、时间戳和最小化的脱敏评审结果，按策略附加认证头与追踪 ID。响应需经 schema 校验确认业务成功；收到 `202` 异步受理后，仅通过登记的状态查询接口或经鉴权的回调确认完成。
- **不确定状态处理**：遇到超时、连接中断或脚本产生副作用后异常退出，一律记为 `unknown`。只有明确证明未执行，或目标服务明确承诺按幂等键去重时才自动重试，其余转入死信与人工对账入口。安全防护参照 [OWASP 命令注入防护](https://cheatsheetseries.owasp.org/cheatsheets/OS_Command_Injection_Defense_Cheat_Sheet.html)与 [SSRF 防护指南](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)。

## 存储、观测与其他扩展点

| 端口 | 核心能力与默认实现 | 必测异常场景 |
| --- | --- | --- |
| `StateStore` | 领域仓储、事务、唯一键、CAS、租约、隔离令牌、分页、schema 迁移与发件箱；默认支持 SQLite、PostgreSQL | 双进程争抢、事务中途中断、旧租约持有者迟到写入、重复提交、分页遍历期间并发清理 |
| `ConfigStore`、`Queue`、`SessionStore` | 配置版本管理、任务领取、续租、确认、延迟、去重、死信与会话注销；延续内存、文件、SQLite、PostgreSQL、Redis 各自合法的后端组合 | 严格能力协商，禁止把内存或本地文件冒充跨主机持久队列；覆盖服务重启、过期任务接管和立即撤销权限 |
| `Cache` | `getMany`、`put`、`invalidate`、TTL、容量控制、按需 CAS 与命名空间隔离；支持内存与 Redis | 失效后可安全回源重算，命中缓存仍须复验权限；绝不把缓存当作唯一权威账本 |
| `BlobStore` | 分块读写、范围读、摘要校验、条件创建、多版本删除、临时引用、配额与清理；默认本地文件系统 | 先写入不可变对象再提交元数据，失败清理残留未绑定对象；引用归零后清理全部历史版本；覆盖断电、同名冲突、符号链接与过期 |
| `Telemetry` | `metrics`、`trace`、`log`、`audit`、`flush`、`health`；延续本地统计、Prometheus 与 OTLP | 严格保持指标低基数；丢包、慢接收端、背压与恢复单独计数；安全审计强制走持久通道 |

S3 与 RustFS 共用对象存储端口并以独立实例配置，接入前逐项探测条件写入、版本控制、多段上传、范围读和删除能力；若后端缺少必要的条件写入能力，则由数据库 CAS 选定不可变对象版本，绝不依赖对象列表推断提交状态。参考 [S3 条件写入](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)与 [RustFS 文档](https://docs.rustfs.com/en)。

链路追踪根据脱敏事件构建任务、节点、模型、工具、知识检索和外部投递的父子 span。`runId` 和请求 ID 仅允许出现在受权明细或 trace 中，严禁放入 [Prometheus 指标标签](https://prometheus.io/docs/practices/naming/)以防高基数膨胀。Langfuse 可经 [OTLP](https://langfuse.com/integrations/native/opentelemetry) 或专用 exporter 按白名单订阅用量、延迟、错误和评分；链路追踪与远端提示词拉取使用独立凭据，完整回放正文严禁随默认观测事件外发。SDK 为内部事件定义稳定版本号，上游语义约定演进时只需更新 exporter 映射。

此外，平台还将评审质量抽检、候选复核、人工裁决、可信 CI 检查、成员归属、脱敏规则加强、业务风险规则、模型计价、配额建议、备份恢复、到期清理执行器以及管理端只读卡片开放为扩展点。自改进插件读取已授权的运行结果和投递摘要，按“信号提取 → 同类聚类 → 复核验证 → 改进建议 → 离线对照”的流程运行，严禁直接修改生产代码、系统提示词或授权策略。[知识评估插件](knowledge-plugins.md#知识评估插件)可提供专项指标，检索和融合策略与技能路由共用[评估和自循环改进流程](sdd.md#技能路由与知识库共用的评估流程)。项目知识库的自动增量更新遵循[知识维护规范](knowledge.md)，而运行故障诊断卡沿用[原有边界](../../ai/builtin-agent-improvement-loop.md)独立记录原因、复发、关闭与复开，绝不与项目知识混用同一检索空间。
