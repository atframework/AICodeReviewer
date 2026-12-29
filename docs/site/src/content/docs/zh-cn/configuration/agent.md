---
title: Agent 与沙箱
description: 配置内置 Agent、运行超时、上下文压缩与沙箱。
---

发行部署使用内置 Agent 和 v2 编排。任务与请求记录需要持久化存储。
升级已有服务时请参阅 [Docker 部署](/zh-cn/deployment/docker/)。

```yaml
llm:
  providers:
    - { id: openai, kind: openai_compatible, api_key_env: AICR_LLM_API_KEY }
  default_model_chain: default
  model_chain:
    default:
      - { provider: openai, model: gpt-4o, role: any }
agent:
  default: builtin
  # improvement_loop:
  #   model_chain: default
  #   knowledge_dir: /app/data/agent-improvement
  #   max_knowledge_mib: 256
  timeout_seconds: 1800
  auto_approve: true
  context_compaction:
    auto: true
    prune: true
  web_search:
    enabled: false
  sandbox: {}  # kind 不设置 = 自动探测（docker→podman→native 回退）
review:
  routing:
    orchestration:
      enabled: true
      mode: execute
      stages:
        planner: { model_chain: default }
      execution_tiers:
        - { min_score: 0, model_chain: default }
```

## 重复通知与增量验证

签名校验和仓库授权通过后，自动 Git push 按解析后的提交和比较基线去重。分支和附注标签指向同一变更时，各保留一条接收记录，共用一次评审。工作区、来源、权限、代码视图、配置和投递目标必须匹配。失败或取消后可由新通知重试。显式重评、PR 和跨仓库请求独立处理。

同次评审追加证据检查时，验证节点可沿用上一版计划中已展示的完整源码片段。新增或变化的候选、依赖节点和关联文件会使相连的证据失效。修订、工具或资源绑定变更、覆盖缺口变化、进程接管或证据不足时重新读取。每条候选仍须重新判断和确认。`verification.evidence_reused` 只记录计划版本和复用区间数。

## 评审等待与核验

固定 Git 修订的搜索可在相同权限和时限内共用正在读取的一页，各查询独立匹配。模型请求超时后，如果备用池正忙且下一候选会回到刚超时的池，正式评审会短暂让出执行位，再尝试一次备用池。等待不消耗发送次数。专项允许完整的单个 JSON 代码块，字段与变更文件检查保持不变。补充取证后，核验器仍需独立核对所有候选。

## `agent.default` —— 执行模式

设置 `agent.default: builtin`。内置 Agent 使用随包提供的 Pi SDK 和宿主评审工具，
需要已知的上下文窗口和输出上限。旧版本的配置见 [Agent 适配器参考](/zh-cn/integrations/agent-adapters/)。

内置 Agent 支持 `openai_compatible`、`ollama`、`azure_openai` 的流式 Chat
Completions 端点及 Anthropic Messages、Google AI Studio、Vertex Gemini、Amazon Bedrock ConverseStream
和目录内 GitHub Copilot 模型的对话协议。
宿主发送带鉴权的请求，并经 stdio 将模型响应交给 worker。已验证的本地用法为
`agent.sandbox.kind: native`。本地模型缺少窗口元数据时可在 `llm.model_catalog.overrides` 补齐。

启用数据库配置后，可在 **Config → Agent → Pi package catalog** 搜索官方商店、翻页和查看包详情。
上游不可用时，面板会标明上次成功取得的缓存结果。选择全局、工作区默认或指定工作区，可以
编辑期望版本、自动更新偏好和启用状态。商店新增默认固定为所显示的精确版本，并关闭自动更新。
重置数据库覆盖会恢复同一作用域的 YAML 值，或回到继承值。内置 Agent 的商店包在后台准备，
面板显示已准备版本、最近失败和下次检查或重试时间。精确版本保持固定，可移动版本默认每
24 小时检查。候选失败默认最多重试两次，分别至少间隔 24、72 小时。可在版本所属作用域
显式重试耗尽的作业，或回滚到同平台的上一份已验证制品。回滚后自动更新暂停，直至管理员恢复。
内置包的版本由发行版固定，
其版本和自动更新控件只读；版本与更新策略只适用于额外包。额外包只在兼容的隔离
Docker 或 Podman worker 中装载。请将 `data/pi-packages` 和服务的其他数据一并持久化。
接管机器 API 评审的副本需要在兼容平台读取同一份已验证制品。恢复沿用检查点中的版本，
缺少制品或插件被停用会停止恢复。

内置 worker 通过预装的 `pi-mcp-adapter` 调用同一套 AICR 评审工具，只向模型展示该次评审获准的工具。
开启 `agent.web_search` 时，可通过预装的 `pi-web-access` 查询公开资料。试用模式支持携带鉴权的
Brave、Exa、Tavily 和自托管 SearXNG，按配置顺序尝试，先排除 `exclude` 中的 provider。凭据只留在 AICR 宿主。
试用模式不支持通用页面抓取或托管摘要。为使用的每个 provider 配置宿主环境变量或托管凭据，
SearXNG 可以使用 Bearer token、Basic 用户名和密码，或匿名端点。不同工作区可以按下文的覆盖规则分别配置。

在全局或工作区设置 `agent.plugins.pi-subagents.enabled: true` 后，符合条件的执行可发起一次限定证据范围的复核。
父任务可以等待结果，也可以先启动后台复核，再在本次执行中收集结果。子任务仅接收所提供的证据，
使用同一个固定模型和预算。宿主在同一个账本标记子任务请求，并在父任务退出时取消未完成的复核。

`aicr_delegate_evidence` 工具接受可选的 `role`。默认的 `evidence` 检查反证，`contract` 核对调用方契约，`state` 核对时序与恢复，`fix` 核对修复建议。每次会话共用一次复核机会。收取后台结果时无需再传角色。

在全局或工作区设置 `agent.plugins.pi-lens.enabled: true`，可为固定 Git 提交的评审启用
`aicr_read_structure`。工具可以读取符合条件的变更文件里的指定符号或指定行的包围块。
worker 使用大小受限的源码副本，每次返回有限长度的片段。运行时关闭语言服务安装和后台扫描，
不提供源码编辑。其他文件和 VCS 仍可使用 AICR 上下文工具。

超时、沙箱、上下文压缩和搜索配置按全局、工作区默认、工作区实例、路由的顺序合并。
宿主在启动评审前核对工作区和工具权限。

[配置字段参考](/zh-cn/reference/config-fields/)。

## 插件平台的报告反馈

v1.2 支持[飞书或企业微信回复](/zh-cn/integrations/im-bots/)，以及在 [GitHub、Gitea 或 GitLab 评论中提及应用](/zh-cn/integrations/vcs-providers/)。仅授权成员的反馈可计入质量指标。低置信度分类可在[管理后台](/zh-cn/start/dashboard/)复核。

## 旧版报告回复

飞书群聊或 Telegram 中，单条问题直接回复原报告 `误判`，多条问题用 `#2 误判` 指定第二条。所有参与者都可以反馈，无需命令权限。服务使用已有的验签消息事件和持久化存储。只发消息的 Webhook 无法接收回复。

保持 `review_feedback` 未设置。在托管 PR/MR 摘要中引用带短码的一条问题行，另起一行写 `误判`。托管工单使用与群聊相同的格式。服务需要收到平台已验签的评论事件。无法唯一定位的反馈不计入统计。下文的显式策略会替换默认接收方式。

## 对 PR 摘要提供反馈

在管理后台的 **Triggers** 页面，展开 GitHub、Gitea、Forgejo 或 GitLab 触发器的 **PR review feedback** 分组。把发送者或原作者移出允许名单后，宿主的后续查询将隐藏相应陈述。存量记录会保留，重新授权后可见。

在触发器设置 [`triggers[].review_feedback`](/zh-cn/reference/config-fields/)。使用持久化 SQLite 或 PostgreSQL，配置 Webhook 密钥并绑定一个静态 `source_repo` 工作区。除 GitHub 外须指定 `base_url`。数字 ID 需加引号。省略 `allowed_user_ids` 或使用空列表时允许所有用户。填写名单时，发送者和评论原作者都须在名单中。

`update_existing` PR 渠道和触发器须指向同一仓库并使用同一机器人。Forgejo 仅支持兼容 Gitea 的签名和事件。GitLab 使用 `gitlab_mr_review` 渠道，填写项目数字 ID，订阅 MR 评论的 `Note Hook`。每轮摘要生成一条新评论。行评有独立短码，降级成普通评论时保留该码。只有摘要计入评审轮次。请保留短码，讨论串 ID 无法唯一定位问题。

同一个触发器和机器人为有编号的 PR 或 MR 发布托管工单时，工单正文会显示独立短码。订阅工单评论，在对应工单下发送 `@aicr F-0123456789ABCDEF fixed`，使用实际登录名和短码。服务核对项目、工单 ID、编号和短码，再定位原评审。更新或复开后旧短码仍指向原版本。关闭工单不会自动登记反馈。

也可以在 GitHub 或 Gitea 的评论里引用原摘要的一行，保留行末唯一的短码，再单独一段写 `@aicr fixed`。引文只能提供短码，不能代替本人提及和明确陈述。引用与正文的短码冲突时，需人工核对。

启用反馈后，若评审发现具体问题但无法判断是否符合设计，可通过 `needs_confirmation` 在托管 PR/MR 摘要中提示作者。仅在认为是误判时，复制命令另发评论，例如 `@aicr F-0123456789ABCDEF 误判`。也可通过已授权的 IM 发送 `aicr feedback F-0123456789ABCDEF 误判`。使用实际短码和机器人账号。未回复无需处理。模型标记本身不计为误判。

复制未解决问题旁的引用，另发一条评论，例如 `@aicr F-0123456789ABCDEF false_positive`，将账号替换为实际机器人登录名。摘要更新后，旧引用仍指向原版本。缺少唯一回执时反馈保持未绑定。反馈表只保存规范化陈述，不保存评论正文。默认不调用模型，也不自动回复。省略整个配置块时关闭收集。嵌入式服务仍可向 `createServerApp` 传入自定义 `feedback` 绑定。

### 比较两版 PR 摘要

完成数据库迁移 `045_review_issue_closures` 后，可信宿主先核验工作区读取权限，再调用 `options.compareReviewFindings?.(target, previousRef, currentRef)`。从同一仓库、PR、渠道和 Git 基线的两版托管摘要中各选一个已确认短码。系统比较两版报告的全部问题，在代码和诊断一致时识别移行或 Git 标记的重命名。重复代码与证据不足的情况单独列出。

比较沿用签名反馈配置，不调用模型，也不更改评论、反馈绑定或问题状态。旧报告等缺少定位快照时返回 `undefined`。

管理员可在「评审质量」选择同一 PR 两份摘要中的短码，核对移行、改名和可能改写。确认、否决或撤销问题对不会改变评论、原始反馈或问题状态。

### 可选的反馈分类

完成 `038_feedback_analysis` 迁移，在所有副本配置相同的 `AICR_CONFIG_SECRETS_KEY`。在触发器的 `review_feedback` 下设置 `analysis.mode: shadow`，用 `analysis.model_chain` 指定获准处理反馈的非空模型组，并通过 `analysis.daily_budget_usd` 设置工作区每日正数预算。模型需具备价格和 token 上限。改回 `rules_only` 后停止新调用。

可选的 `analysis.global_daily_budget_usd` 限制同一存储命名空间中所有工作区的反馈分析费用。所有已启用影子触发器中最小的显式上限生效。设为零暂停所有分析，省略则只使用工作区预算。

例如发送单行评论 `@aicr F-0123456789ABCDEF 调用方已经有保护。`。系统核对唯一引用和授权后，可将这句话和临时目标编号交给指定模型。队列临时加密保存输入，在结算或过期处理时清除。每个消息版本最多一次请求。显式标签和 IM 反馈继续只走规则。模型结果不会覆盖原始陈述或触发回复。

## 自循环改进

在示例的全局配置中启用 `agent.improvement_loop`，系统会在 v2 任务结束后发起分析。
`model_chain` 指向 `llm.model_chain` 中已有的模型组，组内模型须具备模型限额和价格信息。
`knowledge_dir` 使用持久化目录。通过 `deploy.sh` 部署时，示例中的容器路径对应宿主的
`data/db/agent-improvement`。
如果配置路径中的某一级是普通文件，任务会报告 `library_path_invalid`。
该目录应仅向服务运行账户开放。打开编号最大的目录中的 `INDEX.md`，可以查看重复出现的问题及其证据。
每个项目保留一份完整导出，每个问题对应一份 Markdown 文件。
同一项目在不同阶段触发宿主响应大小上限时，相关证据归入同一张问题卡。
原因未知的流中断按原阶段和模型记录。
普通评审的请求账本分别用 `diff_summary` 和 `session_compaction` 记录评审前摘要与会话内压缩。
正式评审和续审超过 64 次成功请求时，若还有需核对的重复取证，才会触发高请求量诊断。成功任务中没有原因、终止标记、HTTP 错误或重试关联的历史中断，单独出现时归为证据不足。
评审可以继续执行。

对于完整 Git 提交和已绑定固定版本的 SVN、P4 评审，同一路径和行段的非空结果可在本次评审内复用。命中时仍检查权限并计入 `review.fetch_extra` 预算。任务的 `diagnostic_evidence` 中，`cacheHits` 是命中次数，`repeatedCacheHits` 是重复请求中的命中次数。全部重复请求都命中缓存时，系统不会单独报告重复读取。旧记录缺少这些字段时，命中情况未知。

每次诊断按本次问题指纹查询对应项目的索引，最多向模型提供五张匹配卡的简要内容。
同一部署命名空间最多登记 128 个项目库。`max_knowledge_mib` 设置数据库中各库的 UTF-8 JSON 总容量，
须为正整数，默认 256 MiB。新建项目库和写入数据库时检查当前生效的容量配置。
达到字节上限后，等量更新和撤下问题卡仍可提交。需要更多空间的诊断会显示
`knowledge_capacity_reached`，需要更多空间的维护请求返回 HTTP 409 与相同原因码。
只读预览不占用配额。字节数以数据库 JSON 为准。
自循环改进启用时，服务在启动时检查配置目录中已登记的库，之后每个进程至多每小时检查一次。
最新版校验通过后清理旧版，校验失败时保留旧文件供排查。闲置超过 24 小时的导出临时目录也会被清理。
目录无效或导出文件损坏时，本次诊断以 `library_path_invalid` 或 `library_validation_failed` 结束。
暂时的存储故障可在问题卡入库后重试导出。

同一阶段、同一模型的中断按已知原因分别归并。原因不明的旧记录保留原归类。诊断模型只需引用证据并给出可能原因，宿主附上验证步骤。
诊断失败时，`model_unavailable` 表示调用异常，`model_budget_exceeded` 表示网关返回预算耗尽，`invalid_model_output` 表示回复未通过校验，`timeout` 表示超时。历史 `model_or_output_unavailable` 无法区分这些情况。诊断失败不会重发评审。

## `agent.timeout_seconds` —— 单次运行的硬上限

```yaml
agent:
  timeout_seconds: 1800  # 默认值；小 PR 为主的环境可以调低
```

超时限制适用于一次 Agent 执行。评审可能为补取上下文启动后续执行。
请根据工作区中预期的最大变更设置时限。

## `agent.review_progress_hints`

内置评审默认开启。连续三轮读取未取得新的有效范围时，宿主提示复用证据或换一种查法。接近时限时，宿主按本次已用时间和请求次数估算收尾时间，提示优先核对高风险项并说明未覆盖部分。每类提示每次执行最多一次。提示不改变超时、工具权限或发布条件。设为 `false` 可关闭。

内置请求中断时记录已用和剩余时间、响应头和首末数据块的相对时间、字节数，不记录响应内容。遇到 429 可记录建议等待秒数。自循环只关联同一执行、阶段和模型内有明确重试标记的请求。按回执可用范围区分缓存命中、写入、未缓存输入和输出。目录价格用于估算。

## `agent.auto_approve`

```yaml
agent:
  auto_approve: true
```

宿主按生效工作区配置和任务范围授权评审工具。

## `agent.context_compaction` —— 运行时侧的历史压缩

内置 Agent 可在达到模型窗口前压缩会话。压缩使用窗口比例和绝对 token 阈值中较小的值。
目录缺少模型窗口时，可在 `llm.model_catalog.overrides` 补充。

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| `auto` | `true` | 开启会话压缩。 |
| `threshold_percent` | `75` | 上下文窗口比例。 |
| `trigger_tokens` | `262144` | 触发压缩的 token 上限。 |
| `prune` | `true` | 内置 Agent 每次请求保留当前上下文中首份完整只读结果，对工具、参数和文本完全一致且至少 256 字符的重复结果改传提示。关闭后传完整历史。 |

## 插件平台的 Pi 上下文

在 `plugin_platform.defaults.context` 设置全局默认值。按工作区在
`plugin_platform.workspaces.<id>.context` 覆盖其中任意字段。受理评审时固定这组配置，进程接手后沿用。

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| `model_window_tokens` | 省略 | 按实际模型能力计算，可显式收窄。 |
| `max_input_tokens` | 未设置 | 提供方额外规定的输入上限。 |
| `reserve.output_tokens` | `4096` | 为模型本轮输出预留的 token 数。 |
| `reserve.tool_tokens` | `2048` | 计算压缩目标时为下一批工具回包预留的 token 数。 |
| `reserve.safety_tokens` | `1024` | 为估算误差预留的 token 数。 |
| `compaction.auto` | `true` | 允许 Pi 自动压缩。硬上限检查始终生效。 |
| `compaction.trigger_tokens` | `1048576` | 主动压缩阈值，同时受窗口比例和输入硬上限约束。 |
| `compaction.threshold_percent` | `75` | 按模型窗口比例确定压缩阈值。 |
| `compaction.target_ratio` | `0.75` | 按生效阈值的比例规划摘要输出空间。 |
| `compaction.max_summary_calls` | `16` | 一次压缩可发起的摘要请求数量上限。 |

摘要调用计入评审模型用量。宿主保存完整工具回包后才生成摘要，新检查点提交后才继续发送。
摘要超过 20,000 个字符时，宿主仍将完整摘要交给 BillionContext 校验。重建后的上下文必须能放入输入窗口，且占用的 Token 数有所减少，才能提交检查点。
Admin 评审详情列出压缩开始、提交和拒绝事件。启用 BillionContext 后，宿主先检查切点能否保留最近消息和完整工具组。预检拒绝不会发送摘要请求。并行工具按调用逐项校验，召回时仍按原会话条目读取。若摘要为空或未通过校验，原记录保持不变。下一次主动尝试会等待上下文增长，同次执行不会为相同切点重复生成摘要。

默认使用 Pi 压缩。将全局或工作区的 `engine.session_context_plugin` 设为 `@aicr/plugin-context-billion-context`，可让独立的 ACP 进程核验压缩候选。启用前确认部署的 Node 运行时支持禁止网络、文件写入与子进程的权限模式。宿主将通过校验的压缩块和会话节点一起保存。模型可用 `search_context` 查找旧块，用 `decompress` 分页读取原文，用 `acp_status` 查看最近的块。每次读取都核对当前分支和仓库访问权限。

## 插件平台的模型回退

在[共享模型链](/zh-cn/configuration/llm/)中声明候选顺序。关闭分层路由时，显式 `modelRef` 必须属于主链。开启后由绑定的分类器选择档位。相同模型可在不同链中使用不同强度。更换候选后重新计算窗口和费用，已确认的工具结果继续使用。只有显式提供 `--model-base-url` 才启用单网关兼容入口。

首次、重试与回退合计默认最多 3 次，取链上限与 `loop_guard.max_logical_decision_attempts` 较小值。频率限制时优先切换独立池，额度耗尽会暂停整个订阅。单模型故障仍可使用同池其他模型。

主审或专项请求超时后优先切换到下一个可用候选，超时请求仍占用一次发送机会。时间线会区分明确拒绝和费用待核。超时或断线时，服务商可能已经处理了请求。工作进程重启后会复用已保存的回复和原调用编号，避免为同一回复重新发起付费请求。

### 专项选择

`review_routing` 结合固定修订的变更路径、差异内容和模型判断。材料不完整时至少进入中档。简单任务先执行 `required` 专项。各档位的主审都可根据新依据追加启用的正式角色。临时委派另受 `engine.allow_delegation` 和 `delegation_complexity_tiers` 控制。

在 `specialists.role_overrides` 中按角色设置 `extra_paths`、`mode` 和 `chain`。启用后的 `reliability` 默认并行检查资源泄漏、错误处理、超时和非幂等重试。单次评审默认最多安排 6 个普通专项，必需和高危角色可超出此数。含主审的并发上限默认为 8。影子结果只进入评估。

评审评估和知识维护的队列租期分别为 90 秒和 300 秒。持续续租成功时，每轮最多执行 630 秒。新请求需要预留 300 秒调用模型及 10 秒记录结果。时间不足就延期，下一轮可复用已核实的回复。费用不明的请求须先对账，不能自动补发。

评估与维护任务遇到 `errors.model_cost_unconfirmed` 时停止自动重试，标为「失败待处理」。升级前因同一原因重新排队的任务也会在领取时停止。管理员应先核实原调用回执和费用，再决定是否重试。仅因预算或槽位不足而延期的任务仍自动调度。维护分片发送途中失租时，接管者必须匹配原请求。知识条目变化可能触发绑定冲突，需要核实此前的费用。

周期知识审计按周期和来源单元分别跟踪判定请求。发送期间即使知识条目发生变化，接管者也不能在原费用待核时为同一单元发起新的付费判定。重试前请核对原始回执。恢复部分写入时，系统保留后续编辑和删除，不会用旧判定覆盖它们。

当唯一候选没有根因、核验器补充一个根因时，两处引用都读过才能确认。报告保留原候选。只有主审出报告时，反馈仍归到主审。托管工单跨修订按根因跟踪，同一位置新增另一根因时保留原问题的历史。

报告有覆盖缺口或主审明确跳过本轮时，未在本轮出现的历史问题保持原状态。后续完整评审确认问题消失后，才自动解决相关工单。

管理员在任务等待期间停用或切换知识维护链时，系统会在发送前复核当前配置。影子路由回复格式无效或被截断时，系统将其记为不可用，不计入预测结果，也不会反复处理同一份回执。

必需专项覆盖不全会阻止报告发布。打开 Admin 的「实时评审与回放」，在报告页查看失败节点和原因。可选专项失败时，报告会标明覆盖缺口。验证器只发布已确认的候选，分别列出缺少引用行或根因行读取记录的数量和已读但未获确认的数量。未获确认的候选仍有待核实。位置和标题相同的候选按根因分别确认。回复为空且未提交有效结果或获准跳过时，主审失败，并行专项会标出缺口。失败专项已经产生的用量仍计入评审，影子专项单独使用后台预算。

## 仓库文本搜索

`aicr.search_code` 查询本次评审的固定版本。将审核过的 tgrep 1.2.7 路径填入
`plugin_platform.host.tgrep_executable` 可加速 Git 搜索。工作区可覆盖
`defaults.tgrep_enabled`。索引命中会回读已提交文件确认，使用 `nextCursor`
可继续查找 Git 归档排除的文件。索引不可用时，Git、SVN 和 P4 都可分批读取固定版本。

## 网页搜索

为工作区配置获准的 SearXNG 服务，即可在评审中使用 `web_search`。请在服务端启用
JSON 输出。外部服务使用 HTTPS，本机服务可使用显式回环地址。

```yaml
plugin_platform:
  workspaces:
    payments:
      web_search:
        # 当前工作区获准的 SearXNG 地址。
        searxng_base_url: https://search.example.com
```

宿主通过锁定版本的 `pi-web-access` MCP 服务执行有限长度的查询，开启仅检索模式。
返回文本带有外部证据标记，并随工具调用记录。
[pi-web-access v0.49.0 MCP 文档](https://github.com/nicobailon/pi-web-access/blob/v0.49.0/README.md#use-from-other-agents-mcp)

## 工作区 MCP 工具

已审批的工作区只读工具通过 `mcp_servers` 接入。会话失效时，宿主重新握手并核对原协议和授权目录。带旧会话 ID 的请求收到 404 且核对一致时，宿主重发一次只读调用。目录变化时，下一次评审重新发现工具。

## 临时核查

在平台默认值或工作区配置中将 `engine.allow_delegation` 设为 `true`，主审可委派已读代码行的
核查。每次评审最多受理 `engine.max_delegations` 项不同请求。子会话只读指定行周围的
范围，在父会话等待期间执行。评审只有一个执行槽时也适用。可在 Admin 的评审详情中展开
临时核查，查看对应的模型和工具事件。

## `agent.sandbox` —— 隔离后端

沙箱把 agent 与宿主机隔离。它只挂载**受限的评审目录**，把源码树保持为**只读**，
并强制执行 agent 可触碰的命令/路径**白名单**。如果 agent 需要更多上下文，应当用
只读命令读取已挂载的文件，或针对具体路径调用 `aicr.fetch_more_context`。

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `kind` | enum | *（未设置）* | 沙箱类型（见下）。未设置时自动探测并允许回退 native。 |
| `engine` | enum | *（未设置）* | 容器引擎：`auto`、`docker` 或 `podman`。 |
| `image` | string | – | 可选的显式沙箱镜像。 |

### `kind` 取值

| Kind | 状态 | 何时使用 |
| --- | --- | --- |
| `native` | 可用 | 直接在宿主机上运行 agent（无容器）。隔离度最低。 |
| `docker` | 可用 | 在 Docker 容器内运行。显式声明容器类型属于信任声明：preflight 探测不到引擎时任务直接失败，不会静默降级 native。 |
| `podman` | 可用 | 在 Podman 容器内运行。配合 `deploy.sh` + `AICR_ENABLE_CONTAINER_SANDBOX` 与挂载的 Podman socket 时首选。 |
| `docker_socket` | 可用 | Docker 兼容模式，适用于明确需要经由挂载 socket 使用 Docker CLI 的工作流。 |
| `k8s_pod` | 保留 | 尚未实现。 |
| `firecracker` | 保留 | 尚未实现。 |

### `engine` 取值

`auto`（默认）自动探测可用引擎；`docker` 和 `podman` 强制指定。配合
`deploy.sh` 与挂载的 Podman socket 时，优先用 `kind: podman` 和 `engine: podman`。
当工作流明确需要 Docker CLI 时，仍可使用 Docker 兼容模式。

```yaml
agent:
  sandbox:
    kind: podman
    engine: podman
```

`sandbox` 与 `agent.default` 均可放在 `workspaces.defaults` 和
`workspaces.instances.<id>` 两层：每次运行按 global → defaults → instance 合并
结果选择，workspace 可以使用不同的 agent CLI 或独立的沙箱镜像（覆盖表见
[配置总览](/zh-cn/configuration/overview/)）。
