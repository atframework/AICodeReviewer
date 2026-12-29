---
title: 配置字段参考
description: 插件平台 config.yaml 全量字段参考，按命名空间组织并以运行时 Zod schema 自动审计。
---

本页是插件平台 `config.yaml` 的字段参考。代码真源是
`packages/runtime/src/config/platform-config.ts` 中的 `pluginPlatformConfigSchema`。
每次执行 `pnpm docs:check` 都会自动核对所有叶子字段与枚举；若文档与 schema 不一致，
**以 schema 为准**。

全局默认值位于 `plugin_platform.defaults`，工作区独立覆盖位于
`plugin_platform.workspaces.<id>`。无默认值的可选字段在“默认值”列标记为 *—*。

## 枚举参考

| 概念 | 枚举值 |
| --- | --- |
| 进程内运行信任级别 | `builtin`、`admin_reviewed` |
| 默认语言 | `zh-CN`、`en` |
| 知识融合策略 | `weighted_rrf`、`primary_only`、`fallback` |
| 无问题投递策略 | `summary_only`、`comment`、`skip` |
| 图示模式 | `auto`、`off`、`ascii`、`mermaid` |
| 图示标签 | `symbols`、`masked` |
| 飞书图片上传权限 | `im:resource:upload`、`im:resource` |

## `plugin_platform`

| 字段 | 类型 | 默认值 | 描述 |
| --- | --- | --- | --- |
| `plugin_platform.schema_version` | 字面量 | `"1.0.0"` | 配置 schema 版本号（固定为 `1.0.0`） |
| `plugin_platform.model_slots` | int ≥ 1 | `256` | 共用部署数据库的所有实例和工作区合计可并发的模型请求数。 |
| `plugin_platform.review_workers` | integer 1..256 | `4` | 每个服务进程同时领取的正式评审任务数。模型请求仍需取得部署和工作区的并发名额。 |
| `plugin_platform.storage.backend` | 字符串 | `sqlite` | 全服务共用的事务库。选择 `postgres` 时各实例连接同一个 PostgreSQL 数据库。 |
| `plugin_platform.storage.connection_env` | 字符串 | — | 存放连接串的环境变量名。选择 `postgres` 时必须填写。 |
| `plugin_platform.telemetry.otlp_traces_endpoint` | URL | 未设置 | 部署管理员批准的 OTLP/HTTP JSON 链路接收地址。使用 HTTPS 或回环 HTTP，未填路径时使用 `/v1/traces`。 |
| `plugin_platform.telemetry.token_env` | 字符串 | 未设置 | 可选的链路接收端 Bearer 令牌环境变量 |
| `plugin_platform.admin.session_ttl_seconds` | int 60..2592000 | `28800` | 管理会话有效期，单位为秒。只有省略整个 `plugin_platform.admin` 段时才读取后备环境变量 `AICR_ADMIN_SESSION_TTL_SECONDS`。 |
| `plugin_platform.host.lockfile` | string | `"./plugins.lock.json"` | 部署插件版本锁文件路径 |
| `plugin_platform.host.artifact_dir` | string | `"./plugin-artifacts"` | 已解包的只读插件目录，子目录名为批准摘要的十六进制部分。 |
| `plugin_platform.host.excluded_push_branches` | 字符串数组 | 空 | 所有工作区跳过这些分支的自动推送评审，按完整分支名匹配，重启生效。 |
| `plugin_platform.host.issue_diagnosis.enabled` | 布尔值 | 关闭 | 重启后按工作区分析历史和新问题卡，使用反馈分类链。开启可能产生费用。 |
| `plugin_platform.host.issue_diagnosis.daily_cost_micros` | int ≥ 0 | 未限制 | 诊断专用额度，每个工作区每个 UTC 日按百万分之一美元计。设为 0 仅推迟付费分析。 |
| `plugin_platform.host.issue_diagnosis.auto_repair` | 字符串数组 | 空 | 开启诊断后可选择 `model_receipts`、`delivery_receipts` 或 `queue_receipts`。只在本地核对已存回执，不重跑作业或发送消息。重启生效。 |
| `plugin_platform.host.tgrep_executable` | 路径 | 未设置 | 本部署审核过的 tgrep 1.2.7 可执行文件。相对路径从平台配置文件所在目录解析。 |
| `plugin_platform.host.local_review_operators` | 账号到设置的映射 | 空 | 可在授权工作区确认手动技能调用的本地账号。 |
| `plugin_platform.host.local_review_operators.<id>.password_hash_env` | string | 必填 | 保存操作员 scrypt 密码摘要的环境变量名。 |
| `plugin_platform.host.local_review_operators.<id>.workspaces` | string[] | 必填 | 操作员可确认或撤销技能调用的工作区。 |
| `plugin_platform.host.model_bindings` | 绑定名到设置的映射 | 省略 | 启用后，模型请求只使用这里登记且对工作区授权的绑定。 |
| `plugin_platform.host.model_bindings.<id>.provider` | enum | 必填 | 使用 `openai_compatible`、`ollama`、`azure_openai`、`anthropic`、`google_ai_studio`、`vertex_ai`、`bedrock` 或 `copilot`。 |
| `plugin_platform.host.model_bindings.<id>.endpoint` | URL | 必填 | 请求发往此 API 基础地址。支持 HTTPS 和本机回环 HTTP。 |
| `plugin_platform.host.model_bindings.<id>.model` | string | 必填 | 实际发送给网关的模型 ID。 |
| `plugin_platform.host.model_bindings.<id>.api_key_env` | string | 省略 | 密钥环境变量名。Anthropic 绑定必填。 |
| `plugin_platform.host.model_bindings.<id>.api_version` | string | 省略 | 可选的提供方接口版本参数（例如 Azure OpenAI 的 `2024-06-01`）。 |
| `plugin_platform.host.model_bindings.<id>.vertex_project` | string | 省略 | 可选的 Google Cloud 项目 ID，用于 `vertex_ai` 绑定。 |
| `plugin_platform.host.model_bindings.<id>.vertex_location` | string | 省略 | 可选的 Google Cloud 区域，用于 `vertex_ai` 绑定（默认 `us-central1`）。 |
| `plugin_platform.host.model_bindings.<id>.aws_region` | string | 省略 | 可选的 AWS 区域，用于 `bedrock` 绑定（默认 `us-east-1`）。 |
| `plugin_platform.host.model_bindings.<id>.workspaces` | string[] | 必填 | 可以使用绑定的工作区。 |
| `plugin_platform.host.model_bindings.<id>.input_per_mtok_micros` | int ≥ 0 | 必填 | 每百万普通输入 token 的美元微元费率。 |
| `plugin_platform.host.model_bindings.<id>.output_per_mtok_micros` | int ≥ 0 | 必填 | 每百万输出 token 的美元微元费率。 |
| `plugin_platform.host.model_bindings.<id>.cache_read_per_mtok_micros` | int ≥ 0 | 普通输入费率 | 每百万缓存读取 token 的美元微元费率。 |
| `plugin_platform.host.model_bindings.<id>.cache_write_per_mtok_micros` | int ≥ 0 | 普通输入费率 | 仅 Anthropic 与 Bedrock。每百万缓存写入 token 的美元微元费率。 |
| `plugin_platform.host.allow_in_process_trust` | enum[] | `["builtin", "admin_reviewed"]` | 宿主允许进程内运行的信任级别。配置中的外部插件须经管理员批准并在锁文件中标记为 `in_process`。 |
| `plugin_platform.host.default_isolated_executor` | string | `"wire-v1-subprocess"` | 隔离插件默认使用的跨进程执行器协议 |
| `plugin_platform.workspaces.<id>.plugin_instances.<instance>.plugin_id` | 字符串 | — | 部署锁文件中的插件 ID，实例须获得工作区授权。 |
| `plugin_platform.workspaces.<id>.plugin_instances.<instance>.version` | 字符串 | — | 部署锁文件中的确切版本。 |
| `plugin_platform.workspaces.<id>.plugin_instances.<instance>.config.<field>` | 由插件指定 | 配置对象默认为 `{}` | 由插件声明的 JSON Schema 校验的实例参数。 |

## `defaults`

全局默认配置；工作区未单独覆盖时按字段继承。

| 字段 | 类型 | 默认值 | 描述 |
| --- | --- | --- | --- |
| `plugin_platform.defaults.language` | enum | `"zh-CN"` | 默认评审输出与界面语言（`zh-CN` 或 `en`） |
| `plugin_platform.defaults.tgrep_enabled` | boolean | `true` | 部署配置了 tgrep 时，允许 Git 评审优先查询固定版本索引。 |
| `plugin_platform.defaults.model_chain.primary` | 绑定或链 | 省略 | 关闭分层路由时的主链。 |
| `plugin_platform.defaults.model_chain.fallbacks[]` | 候选 | `[]` | 按序回退的备用模型提供方绑定 ID 列表 |
| `plugin_platform.defaults.model_chain.rate_limit_pools`、`plugin_platform.defaults.model_chain.rate_limit_pools.<id>` | 字符串映射 | `{}` | 模型绑定对应的限流池。同一网关默认共享冷却。工作区不能重命名已配置的共享池。 |
| `plugin_platform.defaults.model_chain.retry.max_attempts` | int 1..10 | `3` | 由宿主统一重试调度器管理的单次模型调用最大尝试次数 |
| `plugin_platform.defaults.model_chain.retry.pi_native_retry_enabled` | 字面量 | `false` | 固定为 `false`，禁止 Pi 启动第二套重叠重试循环 |
| `plugin_platform.defaults.engine.plugin_id` | string | `"@aicr/plugin-engine-pi"` | 当前启用的评审执行引擎插件 ID |
| `plugin_platform.defaults.engine.session_context_plugin`、`plugin_platform.workspaces.<id>.engine.session_context_plugin` | string | `"@aicr/plugin-engine-pi"` | 默认用 Pi 压缩。设为 `@aicr/plugin-context-billion-context` 后由隔离的 ACP 进程核验压缩候选。 |
| `plugin_platform.defaults.engine.delegate` | 字面量 | `false` | 上下文插件压缩会话时由宿主管理委派 |
| `plugin_platform.defaults.engine.allow_delegation`、`plugin_platform.workspaces.<id>.engine.allow_delegation` | boolean | `false` | 允许主审把已读代码行的核查交给受控子会话 |
| `plugin_platform.defaults.engine.max_delegations`、`plugin_platform.workspaces.<id>.engine.max_delegations` | integer 0..128 | `24` | 每次评审可受理的不同临时核查数量 |
| `plugin_platform.defaults.context.model_window_tokens`, `plugin_platform.workspaces.<id>.context.model_window_tokens` | int ≥ 1 | 省略 | 按候选能力计算，显式值可收窄窗口。 |
| `plugin_platform.defaults.context.max_input_tokens`, `plugin_platform.workspaces.<id>.context.max_input_tokens` | int ≥ 1 | 未设置 | 提供方额外规定的输入上限。 |
| `plugin_platform.defaults.context.reserve.output_tokens`, `plugin_platform.workspaces.<id>.context.reserve.output_tokens` | int ≥ 1 | `4096` | 用于规划压缩时机，实际生成上限另行计算。 |
| `plugin_platform.defaults.context.reserve.tool_tokens`, `plugin_platform.workspaces.<id>.context.reserve.tool_tokens` | int ≥ 0 | `2048` | 计算压缩目标时为下一批工具回包预留的 token 数。 |
| `plugin_platform.defaults.context.reserve.safety_tokens`, `plugin_platform.workspaces.<id>.context.reserve.safety_tokens` | int ≥ 0 | `1024` | 为 token 估算误差预留的空间。 |
| `plugin_platform.defaults.context.compaction.auto`, `plugin_platform.workspaces.<id>.context.compaction.auto` | boolean | `true` | 允许 Pi 自动执行会话压缩。 |
| `plugin_platform.defaults.context.compaction.trigger_tokens`, `plugin_platform.workspaces.<id>.context.compaction.trigger_tokens` | int ≥ 1 | `1048576` | 主动压缩阈值，同时受模型窗口比例和硬上限约束。 |
| `plugin_platform.defaults.context.compaction.threshold_percent`, `plugin_platform.workspaces.<id>.context.compaction.threshold_percent` | number (0–100] | `75` | 计算阈值所使用的模型窗口比例。 |
| `plugin_platform.defaults.context.compaction.target_ratio`, `plugin_platform.workspaces.<id>.context.compaction.target_ratio` | number (0–1] | `0.75` | 按生效阈值的比例规划摘要输出空间。 |
| `plugin_platform.defaults.context.compaction.max_summary_calls`, `plugin_platform.workspaces.<id>.context.compaction.max_summary_calls` | int ≥ 1 | `16` | 一次压缩可以发起的摘要请求数量上限。 |
| `plugin_platform.defaults.loop_guard.max_node_turns` | int ≥ 1 | `512` | 每个评审节点的常规模型轮次上限 |
| `plugin_platform.defaults.specialists.enabled_roles` | 字符串数组 | `[]` | 管理员批准的单次模型或多轮专项。空列表只运行主审。 |
| `plugin_platform.defaults.specialists.max_parallel` | int ≥ 1 | `8` | 单次评审可并发运行的任务数，包含主审。 |
| `plugin_platform.defaults.specialists.chain_models`、`plugin_platform.defaults.specialists.chain_models.<id>` | 字符串映射 | `{}` | 将专项声明的模型链名绑定到模型。缺少绑定时沿用主审模型。工作区可覆盖指定键。 |
| `plugin_platform.defaults.loop_guard.max_model_requests` | int ≥ 1 | `2048` | 整次评审的常规模型发送上限 |
| `plugin_platform.defaults.loop_guard.max_tool_intents` | int ≥ 1 | `8192` | 整次评审的常规工具意图上限 |
| `plugin_platform.defaults.loop_guard.max_replans` | int ≥ 0 | `24` | 整次评审的常规重规划上限。恢复时先逐项安排已知补查，再统一核验。 |
| `plugin_platform.defaults.loop_guard.total_timeout_ms` | int ≥ 1 | `28800000` | 从受理开始计时的总期限，包含排队时间 |
| `plugin_platform.defaults.loop_guard.stall_warn_turns` | int ≥ 1 | `3` | 连续无进展多少轮后由循环保护策略提醒 |
| `plugin_platform.defaults.loop_guard.stall_stop_turns` | int ≥ 1 | `5` | 连续无进展多少轮后由循环保护策略停止探索 |
| `plugin_platform.defaults.loop_guard.max_logical_decision_attempts` | int ≥ 1 | `3` | 策略允许为同一个模型决策尝试的次数上限 |
| `plugin_platform.defaults.loop_guard.redundancy_reserve_ratio` | number 0..1 | `0.2` | 循环保护额外冗余预留比例（向上取整 `ceil(20%)`） |
| `plugin_platform.defaults.skills.routing_enabled` | boolean | `true` | 正式评审是否默认启用技能路由 |
| `plugin_platform.defaults.skills.force_skills`, `plugin_platform.workspaces.<id>.skills.force_skills` | string[] | `[]` | 每次评审必需的技能 ID 或唯一名称。技能须允许自动加载并通过工具和依赖校验。工作区可替换整份清单。 |
| `plugin_platform.defaults.skills.model_routing_ratio` | number 0..1 | `0.75` | 正式评审中采用模型选技能的比例 |
| `plugin_platform.defaults.skills.routing_chain`、`plugin_platform.workspaces.<id>.skills.routing_chain` | string | 未设置 | 用于读取合规说明和当前工作区摘要的获准模型绑定。没有绑定或可用摘要时，由评审模型按作者说明选技能。 |
| `plugin_platform.defaults.skills.audit_chain`、`plugin_platform.workspaces.<id>.skills.audit_chain` | string | 未设置 | 独立核对技能选择遗漏使用的获准模型绑定。先以固定源码列出检查项，再核对可自动使用的技能说明。 |
| `plugin_platform.defaults.skills.shadow_selection_ratio` | number 0..1 | `0.2` | 执行影子选技能对照的抽样比例 |
| `plugin_platform.defaults.skills.full_paired_eval_ratio` | number 0..1 | `0.05` | 执行完整配对评审评估的抽样比例 |
| `plugin_platform.defaults.skills.consistent_spot_check_ratio` | number 0..1 | `0.1` | 选技能一致样本中抽查共同遗漏的比例 |
| `plugin_platform.defaults.skills.progressive_disclosure` | boolean | `true` | 启用渐进式披露：先提供作者说明与获准摘要，按需加载正文 |
| `plugin_platform.defaults.skills.summary_generation.enabled`, `plugin_platform.workspaces.<id>.skills.summary_generation.enabled` | boolean | `true` | 允许获准的摘要模型处理工作区的可信技能发布 |
| `plugin_platform.defaults.skills.summary_generation.workspace_isolated`, `plugin_platform.workspaces.<id>.skills.summary_generation.workspace_isolated` | 字面量 | `true` | 用工作区独立的保护范围保存生成摘要 |
| `plugin_platform.defaults.skills.summary_generation.model_chain`, `plugin_platform.workspaces.<id>.skills.summary_generation.model_chain` | string | 未设置 | 后台生成技能摘要的获准模型绑定 |
| `plugin_platform.defaults.skills.summary_generation.trusted_ref`, `plugin_platform.workspaces.<id>.skills.summary_generation.trusted_ref` | string | Git 集成分支、P4 最新已提交变更或 SVN HEAD | 显式指定的可信修订优先。更新技能摘要前核对当前发布版本，跳过过期快照。 |
| `plugin_platform.defaults.skills.optimization.mode` | 字面量 | `"suggestion_and_draft_only"` | 技能自循环仅允许产出修改建议与新技能草稿 |
| `plugin_platform.defaults.skills.optimization.analyze` | boolean | `true` | 归并已有核查确认的技能改进线索，工作区可以覆盖 |
| `plugin_platform.defaults.skills.optimization.propose` | boolean | `false` | 允许查看和导出已有技能的修改建议，工作区可以覆盖 |
| `plugin_platform.defaults.skills.optimization.draft_missing` | boolean | `false` | 两处独立改动证实同一项检查缺少技能时，允许生成私有草稿，工作区可以覆盖 |
| `plugin_platform.defaults.skills.optimization.model_chain` | string | 未设置 | 建议和草稿使用的授权模型链，启用任一项时须指定 |
| `plugin_platform.defaults.skills.optimization.allow_auto_apply` | 字面量 | `false` | 固定为 `false`，禁止系统自动应用技能修改 |
| `plugin_platform.defaults.skills.optimization.allow_auto_commit` | 字面量 | `false` | 固定为 `false`，禁止系统自动提交代码或创建合并请求 |
| `plugin_platform.defaults.skills.optimization.allow_auto_rollout` | 字面量 | `false` | 固定为 `false`，禁止系统自动灰度发布技能变更 |
| `plugin_platform.defaults.knowledge.budget_mode`、`plugin_platform.workspaces.<id>.knowledge.budget_mode` | `unlimited` 或 `shared` | `unlimited` | 知识审计、维护与知识对照默认单独记账，不限金额。选 `shared` 时使用后台共享费用额度。两者均受并发和供应商限流约束。发送前切换账本时，待发请求延期。已发请求在原账本结算。 |
| `plugin_platform.defaults.knowledge.primary_kb` | string | `"@aicr/plugin-knowledge-llm-wiki"` | 默认知识主库插件 ID |
| `plugin_platform.defaults.knowledge.enabled_kbs` | string[] | `["@aicr/plugin-knowledge-llm-wiki"]` | 参与并行检索与融合的知识库插件列表 |
| `plugin_platform.defaults.knowledge.evaluation.shadow_kbs`、`plugin_platform.workspaces.<id>.knowledge.evaluation.shadow_kbs` | string[] | `[]` | 允许做单库影子检索的已启用绑定。列表为空时不运行对照 |
| `plugin_platform.defaults.knowledge.evaluation.retrieval_shadow_percent`、`plugin_platform.workspaces.<id>.knowledge.evaluation.retrieval_shadow_percent` | number 0..100 | `20` | 从有对照配置的评审中抽取查询的百分比，最多保留两位小数 |
| `plugin_platform.defaults.knowledge.evaluation.review_shadow_percent`、`plugin_platform.workspaces.<id>.knowledge.evaluation.review_shadow_percent` | number 0..100 | `5` | 独立抽取完整评审对照的百分比，最多保留两位小数。有获准的影子库或启用了融合成员移除时生效。设为 0 停止派发对照评审。 |
| `plugin_platform.defaults.knowledge.evaluation.agreement_audit_percent`、`plugin_platform.workspaces.<id>.knowledge.evaluation.agreement_audit_percent` | number 0..100 | `10` | 从可比且文本结果一致的样本中抽查的比例。包括双侧均为空或返回相同证据的样本，核查以固定 Base 为准。 |
| `plugin_platform.defaults.knowledge.evaluation.update_gain_percent`、`plugin_platform.workspaces.<id>.knowledge.evaluation.update_gain_percent` | number 0..100 | `10` | 从有独立对照机会的后续评审中抽样。当前支持 Git 上 Wiki 单项新增的检索对照和完整评审。设为 0 停止该工作区的跟踪与抽样。 |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain`、`plugin_platform.workspaces.<id>.knowledge.evaluation.audit_chain` | string | 省略 | 用固定源码核对遗漏所用的独立模型绑定。 |
| `plugin_platform.defaults.knowledge.evaluation.compare_member_removal`、`plugin_platform.workspaces.<id>.knowledge.evaluation.compare_member_removal` | boolean | `false` | 对抽中的固定查询，逐一移除融合方案中的一个成员后再次检索。 |
| `plugin_platform.defaults.knowledge.fusion.strategy`, `plugin_platform.workspaces.<id>.knowledge.fusion.strategy` | enum | `"weighted_rrf"` | `primary_only` 只查 LLM Wiki。 `fallback` 在 Wiki 无结果或失败时继续查其他启用库。 `weighted_rrf` 合并已有固定版本的结果。 |
| `plugin_platform.defaults.knowledge.fusion.auto_optimize_authorized`, `plugin_platform.workspaces.<id>.knowledge.fusion.auto_optimize_authorized` | boolean | `true` | 是否允许在授权评估条件下自动灰度、发布与回退检索融合策略 |
| `plugin_platform.defaults.knowledge.fusion.max_tokens`, `plugin_platform.workspaces.<id>.knowledge.fusion.max_tokens` | integer | — | 显式指定知识证据打包上限。缺省时不额外限制，已有模型窗口和输入预算仍生效。 |
| `plugin_platform.defaults.knowledge.optimization.enabled`, `plugin_platform.workspaces.<id>.knowledge.optimization.enabled` | boolean | `true` | 是否允许适用评审选用经过验证的检索策略 |
| `plugin_platform.defaults.knowledge.optimization.canary_percent`, `plugin_platform.workspaces.<id>.knowledge.optimization.canary_percent` | number | `10` | 使用候选策略的评审比例上限。设为 `0` 后停止向候选策略分配新评审 |
| `plugin_platform.defaults.knowledge.optimization.targets`, `plugin_platform.workspaces.<id>.knowledge.optimization.targets` | list | `[ranking, fusion]` | 准备候选策略时允许调整的范围 |
| `plugin_platform.defaults.knowledge.evaluation.scorers[].instance_id`, `plugin_platform.workspaces.<id>.knowledge.evaluation.scorers[].instance_id` | string | — | 已获准参与知识评分的插件实例。默认列表为空，工作区列表整组覆盖默认值。 |
| `plugin_platform.defaults.knowledge.evaluation.scorers[].contribution_id`, `plugin_platform.workspaces.<id>.knowledge.evaluation.scorers[].contribution_id` | string | — | 所选插件实例声明的评分能力编号。 |
| `plugin_platform.defaults.knowledge.unmerged_isolation.enabled`、`plugin_platform.workspaces.<id>.knowledge.unmerged_isolation.enabled` | boolean | `true` | 独立保存未合并知识。关闭后停止登记新的临时知识 |
| `plugin_platform.defaults.knowledge.unmerged_isolation.reverify_on_merge` | boolean | `true` | 代码实际合入后是否按最终代码重新核实未合并知识 |
| `plugin_platform.defaults.knowledge.unmerged_isolation.same_repo_pr_reuse`、`plugin_platform.workspaces.<id>.knowledge.unmerged_isolation.same_repo_pr_reuse` | boolean | `true` | 同仓 Git PR 重评可读取相同固定版本、同一鉴权身份且尚未到期的临时知识 |
| `plugin_platform.defaults.knowledge.unmerged_isolation.ttl_days`、`plugin_platform.workspaces.<id>.knowledge.unmerged_isolation.ttl_days` | integer 0..30 | `7` | 临时知识从该版本首次登记起保留的天数。到期即停止读取。后台按原记录清理，即使工作区配置已移除 |
| `plugin_platform.defaults.knowledge.periodic_audit.enabled` | boolean | `true` | 是否启用定期分区知识轮检 |
| `plugin_platform.defaults.knowledge.periodic_audit.run_free_checks_on_zero_budget` | boolean | `true` | 付费后台预算为 0 时是否继续执行免费结构检查 |
| `plugin_platform.defaults.knowledge.periodic_audit.interval_minutes`、`plugin_platform.workspaces.<id>.knowledge.periodic_audit.interval_minutes` | integer | `15` | 同一仓库两次轮转之间的最短间隔，单位为分钟 |
| `plugin_platform.defaults.knowledge.periodic_audit.cycle_days`、`plugin_platform.workspaces.<id>.knowledge.periodic_audit.cycle_days` | integer | `30` | 相邻两个轮检周期开启时间的最短间隔，单位为天 |
| `plugin_platform.defaults.knowledge.periodic_audit.units_per_tick`、`plugin_platform.workspaces.<id>.knowledge.periodic_audit.units_per_tick` | integer | `64` | 单次轮转最多核查的文件或片段数 |
| `plugin_platform.defaults.knowledge.periodic_audit.max_file_read_bytes`、`plugin_platform.workspaces.<id>.knowledge.periodic_audit.max_file_read_bytes` | integer | 省略 | 可选单文件字节上限。超出时标明覆盖缺口。 |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain`、`plugin_platform.workspaces.<id>.knowledge.periodic_audit.extractor_chain` | string | 未设置 | 从可信源码独立提取检查项的获准模型绑定。新增和更新还需设置 `knowledge.maintenance_chain` 以便裁决 |
| `plugin_platform.defaults.background_budget.model_cost_ratio` | number 0..1 | `0.3` | 后台任务模型费用上限占正式评审费用的比例 |
| `plugin_platform.defaults.background_budget.concurrency_ratio` | number 0..1 | `0.25` | 后台调用可使用的有效工作区模型名额比例。设为 0 时暂停后台模型调用。 |
| `plugin_platform.defaults.background_budget.model_slots`、`plugin_platform.workspaces.<id>.background_budget.model_slots` | int ≥ 1 | `64` | 工作区正式评审与后台调用可并发的模型请求数，同时受部署上限约束。 |
| `plugin_platform.defaults.background_budget.zero_review_extra_allowance_micros` | int ≥ 0 | `0` | 无正式评审费用时的额外后台维护额度（微美元） |
| `plugin_platform.defaults.background_budget.daily_cost_micros`, `plugin_platform.workspaces.<id>.background_budget.daily_cost_micros` | int ≥ 0 | 未设置 | 共享账本可选的 UTC 日总费用上限，单位为百万分之一美元。设为 0 时暂停该账本的付费模型调用。 |
| `plugin_platform.defaults.retention.compact_finished` | boolean | `false` | 开启后精简已有和后续已结束的评审，移除完整回放和恢复检查点，无法撤销 |
| `plugin_platform.defaults.retention.execution_details_days` | int 0..365 | `7` | 完整执行详情自分析结束起算的默认保留天数 |
| `plugin_platform.defaults.retention.plugin_uninstall_days` | int 0..30 | `7` | 插件卸载后数据在后台无人值守清理前的保留天数。设为 0 时立即封锁访问并开始清理。工作区可覆盖 |

## 模型链、路由与反馈

使用 `defaults.model_chains` 定义共享链。工作区整体替换同名链，其余设置继续继承。槽位可引用链名、单个绑定，或内联有序数组及 `primary` 与 `fallbacks` 对象。候选可简写为绑定别名。所有内联位置沿用相同字段。

<details>
<summary>按配置位置查看完整字段路径、类型及默认值</summary>

| 字段 | 类型 | 默认 | 用途 |
| --- | --- | --- | --- |
| `plugin_platform.admin.public_base_url` | URL | 省略 | 部署的管理页面根地址，用于需登录的长报告链接。 |
| `plugin_platform.host.model_bindings.<id>.supported_reasoning_efforts` | string[] | 省略 | 仅列出此模型和协议均支持的值。为空时不显示选择器。 |
| `plugin_platform.host.model_bindings.<id>.max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.host.model_bindings.<id>.context_window_tokens` | int ≥ 1 | 省略 | 绑定实际支持的输入与输出总窗口。 |
| `plugin_platform.host.model_bindings.<id>.max_input_tokens` | int ≥ 1 | 省略 | 可选的独立输入上限。 |
| `plugin_platform.host.model_bindings.<id>.catalog_provider` | string | 省略 | 限定离线目录中的提供方标识。仍须匹配端点与模型。 |
| `plugin_platform.host.model_bindings.<id>.supports_json_object` | boolean | 省略 | 仅在网关支持 JSON 对象模式时开启，知识任务仍校验证据。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.provider` | string | 省略 | 已核验缓存对应的协议。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.model` | string | 省略 | 实际请求中的模型标识。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.endpoint` | URL | 省略 | 缓存所对应的完整网关地址。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.api_key_env` | string | 省略 | 对应账号的凭据引用，须与绑定一致。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.api_version` | string | 省略 | 绑定使用的 API 版本。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.vertex_project` | string | 省略 | 导入记录的 Vertex 项目 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.vertex_location` | string | 省略 | 导入记录的 Vertex 区域 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.aws_region` | string | 省略 | 导入记录的 AWS 区域 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.version` | string | 省略 | 管理员导入的能力快照版本。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.fetched_at` | integer | 省略 | 获取时间，Unix 毫秒。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.expires_at` | integer | 省略 | 失效时间，Unix 毫秒，必须晚于获取时间。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.context_window_tokens` | int ≥ 1 | 省略 | 共享输入与输出窗口。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.max_input_tokens` | int ≥ 1 | 省略 | 已核验的最大输入量。 |
| `plugin_platform.host.model_bindings.<id>.capability_cache.max_output_tokens` | int ≥ 1 | 省略 | 已核验的最大输出量。 |
| `plugin_platform.host.model_bindings.<id>.supports_tools` | boolean | 省略 | 模型是否接受工具定义及回包。 |
| `plugin_platform.defaults.model_chains.<id>[].binding`、`plugin_platform.defaults.model_chains.<id>.primary.binding`、`plugin_platform.defaults.model_chains.<id>.fallbacks[].binding`、`plugin_platform.workspaces.<id>.model_chains.<id>[].binding`、`plugin_platform.workspaces.<id>.model_chains.<id>.primary.binding`、`plugin_platform.workspaces.<id>.model_chains.<id>.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.model_chains.<id>[].reasoning_effort`、`plugin_platform.defaults.model_chains.<id>.primary.reasoning_effort`、`plugin_platform.defaults.model_chains.<id>.fallbacks[].reasoning_effort`、`plugin_platform.workspaces.<id>.model_chains.<id>[].reasoning_effort`、`plugin_platform.workspaces.<id>.model_chains.<id>.primary.reasoning_effort`、`plugin_platform.workspaces.<id>.model_chains.<id>.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.model_chains.<id>[].max_output_tokens`、`plugin_platform.defaults.model_chains.<id>.primary.max_output_tokens`、`plugin_platform.defaults.model_chains.<id>.fallbacks[].max_output_tokens`、`plugin_platform.workspaces.<id>.model_chains.<id>[].max_output_tokens`、`plugin_platform.workspaces.<id>.model_chains.<id>.primary.max_output_tokens`、`plugin_platform.workspaces.<id>.model_chains.<id>.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.model_chains.<id>.retry.max_attempts`、`plugin_platform.workspaces.<id>.model_chains.<id>.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.max_parallel` | int ≥ 1 | 省略 | 同一订阅池跨工作区和副本的并发上限。 |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.priority.purpose` | string | 省略 | 优先请求的用途。三个条件均匹配时生效。 |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.priority.role` | string | 省略 | 优先请求的角色。 |
| `plugin_platform.defaults.rate_limit_pool_policies.<id>.priority.complexity` | string | 省略 | 优先请求的复杂度。 |
| `plugin_platform.defaults.review_routing.enabled`、`plugin_platform.workspaces.<id>.review_routing.enabled` | boolean | `false` | 启用分类和按档路由。需要分类链及全部三档映射。 |
| `plugin_platform.defaults.review_routing.chain[].binding`、`plugin_platform.defaults.review_routing.chain.primary.binding`、`plugin_platform.defaults.review_routing.chain.fallbacks[].binding`、`plugin_platform.workspaces.<id>.review_routing.chain[].binding`、`plugin_platform.workspaces.<id>.review_routing.chain.primary.binding`、`plugin_platform.workspaces.<id>.review_routing.chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.review_routing.chain[].reasoning_effort`、`plugin_platform.defaults.review_routing.chain.primary.reasoning_effort`、`plugin_platform.defaults.review_routing.chain.fallbacks[].reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.chain[].reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.chain.primary.reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.review_routing.chain[].max_output_tokens`、`plugin_platform.defaults.review_routing.chain.primary.max_output_tokens`、`plugin_platform.defaults.review_routing.chain.fallbacks[].max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.chain[].max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.chain.primary.max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.review_routing.chain.retry.max_attempts`、`plugin_platform.workspaces.<id>.review_routing.chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.review_routing.tier_chains.<id>[].binding`、`plugin_platform.defaults.review_routing.tier_chains.<id>.primary.binding`、`plugin_platform.defaults.review_routing.tier_chains.<id>.fallbacks[].binding`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>[].binding`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.primary.binding`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.review_routing.tier_chains.<id>[].reasoning_effort`、`plugin_platform.defaults.review_routing.tier_chains.<id>.primary.reasoning_effort`、`plugin_platform.defaults.review_routing.tier_chains.<id>.fallbacks[].reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>[].reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.primary.reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.review_routing.tier_chains.<id>[].max_output_tokens`、`plugin_platform.defaults.review_routing.tier_chains.<id>.primary.max_output_tokens`、`plugin_platform.defaults.review_routing.tier_chains.<id>.fallbacks[].max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>[].max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.primary.max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.review_routing.tier_chains.<id>.retry.max_attempts`、`plugin_platform.workspaces.<id>.review_routing.tier_chains.<id>.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.review_routing.fallback_tier`、`plugin_platform.workspaces.<id>.review_routing.fallback_tier` | string | `medium` | 分类失败时的最低档位，可选 `medium` 或 `high`。 |
| `plugin_platform.defaults.review_routing.timeout_ms`、`plugin_platform.workspaces.<id>.review_routing.timeout_ms` | 1–120000 | `15000` | 分类调用超时，单位毫秒。 |
| `plugin_platform.defaults.review_routing.eval_candidates[].id`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].id` | string | 必填 | 本评估维度内唯一的候选组 ID。 |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain[].binding`、`plugin_platform.defaults.review_routing.eval_candidates[].chain.primary.binding`、`plugin_platform.defaults.review_routing.eval_candidates[].chain.fallbacks[].binding`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain[].binding`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.primary.binding`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain[].reasoning_effort`、`plugin_platform.defaults.review_routing.eval_candidates[].chain.primary.reasoning_effort`、`plugin_platform.defaults.review_routing.eval_candidates[].chain.fallbacks[].reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain[].reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.primary.reasoning_effort`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain[].max_output_tokens`、`plugin_platform.defaults.review_routing.eval_candidates[].chain.primary.max_output_tokens`、`plugin_platform.defaults.review_routing.eval_candidates[].chain.fallbacks[].max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain[].max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.primary.max_output_tokens`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.review_routing.eval_candidates[].chain.retry.max_attempts`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.review_routing.eval_candidates[].weight`、`plugin_platform.workspaces.<id>.review_routing.eval_candidates[].weight` | number ≥ 0 | 必填 | 零权重不参与新抽样。同一维度权重之和必须为正。 |
| `plugin_platform.defaults.feedback.classification_chain[].binding`、`plugin_platform.defaults.feedback.classification_chain.primary.binding`、`plugin_platform.defaults.feedback.classification_chain.fallbacks[].binding`、`plugin_platform.workspaces.<id>.feedback.classification_chain[].binding`、`plugin_platform.workspaces.<id>.feedback.classification_chain.primary.binding`、`plugin_platform.workspaces.<id>.feedback.classification_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.feedback.classification_chain[].reasoning_effort`、`plugin_platform.defaults.feedback.classification_chain.primary.reasoning_effort`、`plugin_platform.defaults.feedback.classification_chain.fallbacks[].reasoning_effort`、`plugin_platform.workspaces.<id>.feedback.classification_chain[].reasoning_effort`、`plugin_platform.workspaces.<id>.feedback.classification_chain.primary.reasoning_effort`、`plugin_platform.workspaces.<id>.feedback.classification_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.feedback.classification_chain[].max_output_tokens`、`plugin_platform.defaults.feedback.classification_chain.primary.max_output_tokens`、`plugin_platform.defaults.feedback.classification_chain.fallbacks[].max_output_tokens`、`plugin_platform.workspaces.<id>.feedback.classification_chain[].max_output_tokens`、`plugin_platform.workspaces.<id>.feedback.classification_chain.primary.max_output_tokens`、`plugin_platform.workspaces.<id>.feedback.classification_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.feedback.classification_chain.retry.max_attempts`、`plugin_platform.workspaces.<id>.feedback.classification_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.feedback.confidence_threshold`、`plugin_platform.workspaces.<id>.feedback.confidence_threshold` | 0–1 | `0.8` | 低于阈值的自然语言判读送人工复核。 |
| `plugin_platform.defaults.feedback.authorized_members.<id>.<id>`、`plugin_platform.workspaces.<id>.feedback.authorized_members.<id>.<id>` | map | 省略 | 旧成员映射仅供迁移核对。反馈权限由目标仓库和有效例外决定。 |
| `plugin_platform.defaults.feedback.tenant_ids.<id>`、`plugin_platform.workspaces.<id>.feedback.tenant_ids.<id>` | map | 省略 | 飞书或企业微信的受信租户标识，用于核对账号绑定和回调。 |
| `plugin_platform.defaults.feedback.application_ids.<id>`、`plugin_platform.workspaces.<id>.feedback.application_ids.<id>` | map | 省略 | 各平台应用身份，用于识别提及。 |
| `plugin_platform.defaults.model_chain.primary.binding`、`plugin_platform.defaults.model_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.model_chain.primary.reasoning_effort`、`plugin_platform.defaults.model_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.model_chain.primary.max_output_tokens`、`plugin_platform.defaults.model_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.engine.delegation_complexity_tiers`、`plugin_platform.workspaces.<id>.engine.delegation_complexity_tiers` | string[] | 省略 | 限制临时委派的档位，独立于追加专项。 |
| `plugin_platform.defaults.specialists.max_per_review` | int ≥ 1 | `6` | 按正式角色去重的软上限。高危及必需项保留。 |
| `plugin_platform.defaults.specialists.eval_candidates[].id` | string | 必填 | 本评估维度内唯一的候选组 ID。 |
| `plugin_platform.defaults.specialists.eval_candidates[].chain[].binding`、`plugin_platform.defaults.specialists.eval_candidates[].chain.primary.binding`、`plugin_platform.defaults.specialists.eval_candidates[].chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.specialists.eval_candidates[].chain[].reasoning_effort`、`plugin_platform.defaults.specialists.eval_candidates[].chain.primary.reasoning_effort`、`plugin_platform.defaults.specialists.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.specialists.eval_candidates[].chain[].max_output_tokens`、`plugin_platform.defaults.specialists.eval_candidates[].chain.primary.max_output_tokens`、`plugin_platform.defaults.specialists.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.specialists.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.specialists.eval_candidates[].weight` | number ≥ 0 | 必填 | 零权重不参与新抽样。同一维度权重之和必须为正。 |
| `plugin_platform.defaults.specialists.role_overrides.<id>.extra_paths` | string[] | 省略 | 同时匹配重命名前后的仓库路径。 |
| `plugin_platform.defaults.specialists.role_overrides.<id>.mode` | string | 省略 | 角色执行模式，可选 `required`、`parallel` 或 `shadow`。 |
| `plugin_platform.defaults.specialists.role_overrides.<id>.chain` | string | 省略 | 引用 `chain_models` 中的组。 |
| `plugin_platform.defaults.specialists.chain_models.<id>[].binding`、`plugin_platform.defaults.specialists.chain_models.<id>.primary.binding`、`plugin_platform.defaults.specialists.chain_models.<id>.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.specialists.chain_models.<id>[].reasoning_effort`、`plugin_platform.defaults.specialists.chain_models.<id>.primary.reasoning_effort`、`plugin_platform.defaults.specialists.chain_models.<id>.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.specialists.chain_models.<id>[].max_output_tokens`、`plugin_platform.defaults.specialists.chain_models.<id>.primary.max_output_tokens`、`plugin_platform.defaults.specialists.chain_models.<id>.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.specialists.chain_models.<id>.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.skills.routing_eval_candidates[].id` | string | 必填 | 本评估维度内唯一的候选组 ID。 |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain[].binding`、`plugin_platform.defaults.skills.routing_eval_candidates[].chain.primary.binding`、`plugin_platform.defaults.skills.routing_eval_candidates[].chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain[].reasoning_effort`、`plugin_platform.defaults.skills.routing_eval_candidates[].chain.primary.reasoning_effort`、`plugin_platform.defaults.skills.routing_eval_candidates[].chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain[].max_output_tokens`、`plugin_platform.defaults.skills.routing_eval_candidates[].chain.primary.max_output_tokens`、`plugin_platform.defaults.skills.routing_eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.skills.routing_eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.skills.routing_eval_candidates[].weight` | number ≥ 0 | 必填 | 零权重不参与新抽样。同一维度权重之和必须为正。 |
| `plugin_platform.defaults.skills.routing_chain[].binding`、`plugin_platform.defaults.skills.routing_chain.primary.binding`、`plugin_platform.defaults.skills.routing_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.skills.routing_chain[].reasoning_effort`、`plugin_platform.defaults.skills.routing_chain.primary.reasoning_effort`、`plugin_platform.defaults.skills.routing_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.skills.routing_chain[].max_output_tokens`、`plugin_platform.defaults.skills.routing_chain.primary.max_output_tokens`、`plugin_platform.defaults.skills.routing_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.skills.routing_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.skills.audit_chain[].binding`、`plugin_platform.defaults.skills.audit_chain.primary.binding`、`plugin_platform.defaults.skills.audit_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.skills.audit_chain[].reasoning_effort`、`plugin_platform.defaults.skills.audit_chain.primary.reasoning_effort`、`plugin_platform.defaults.skills.audit_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.skills.audit_chain[].max_output_tokens`、`plugin_platform.defaults.skills.audit_chain.primary.max_output_tokens`、`plugin_platform.defaults.skills.audit_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.skills.audit_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.skills.summary_generation.model_chain[].binding`、`plugin_platform.defaults.skills.summary_generation.model_chain.primary.binding`、`plugin_platform.defaults.skills.summary_generation.model_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.skills.summary_generation.model_chain[].reasoning_effort`、`plugin_platform.defaults.skills.summary_generation.model_chain.primary.reasoning_effort`、`plugin_platform.defaults.skills.summary_generation.model_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.skills.summary_generation.model_chain[].max_output_tokens`、`plugin_platform.defaults.skills.summary_generation.model_chain.primary.max_output_tokens`、`plugin_platform.defaults.skills.summary_generation.model_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.skills.summary_generation.model_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.skills.optimization.model_chain[].binding`、`plugin_platform.defaults.skills.optimization.model_chain.primary.binding`、`plugin_platform.defaults.skills.optimization.model_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.skills.optimization.model_chain[].reasoning_effort`、`plugin_platform.defaults.skills.optimization.model_chain.primary.reasoning_effort`、`plugin_platform.defaults.skills.optimization.model_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.skills.optimization.model_chain[].max_output_tokens`、`plugin_platform.defaults.skills.optimization.model_chain.primary.max_output_tokens`、`plugin_platform.defaults.skills.optimization.model_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.skills.optimization.model_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.knowledge.maintenance_chain[].binding`、`plugin_platform.defaults.knowledge.maintenance_chain.primary.binding`、`plugin_platform.defaults.knowledge.maintenance_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.knowledge.maintenance_chain[].reasoning_effort`、`plugin_platform.defaults.knowledge.maintenance_chain.primary.reasoning_effort`、`plugin_platform.defaults.knowledge.maintenance_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.knowledge.maintenance_chain[].max_output_tokens`、`plugin_platform.defaults.knowledge.maintenance_chain.primary.max_output_tokens`、`plugin_platform.defaults.knowledge.maintenance_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.knowledge.maintenance_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].id` | string | 必填 | 本评估维度内唯一的候选组 ID。 |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain[].binding`、`plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.primary.binding`、`plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain[].reasoning_effort`、`plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.primary.reasoning_effort`、`plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain[].max_output_tokens`、`plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.primary.max_output_tokens`、`plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.knowledge.evaluation.eval_candidates[].weight` | number ≥ 0 | 必填 | 零权重不参与新抽样。同一维度权重之和必须为正。 |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain[].binding`、`plugin_platform.defaults.knowledge.evaluation.audit_chain.primary.binding`、`plugin_platform.defaults.knowledge.evaluation.audit_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain[].reasoning_effort`、`plugin_platform.defaults.knowledge.evaluation.audit_chain.primary.reasoning_effort`、`plugin_platform.defaults.knowledge.evaluation.audit_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain[].max_output_tokens`、`plugin_platform.defaults.knowledge.evaluation.audit_chain.primary.max_output_tokens`、`plugin_platform.defaults.knowledge.evaluation.audit_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.knowledge.evaluation.audit_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].id` | string | 必填 | 本评估维度内唯一的候选组 ID。 |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain[].binding`、`plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.primary.binding`、`plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain[].reasoning_effort`、`plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.primary.reasoning_effort`、`plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain[].max_output_tokens`、`plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.primary.max_output_tokens`、`plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.defaults.knowledge.periodic_audit.eval_candidates[].weight` | number ≥ 0 | 必填 | 零权重不参与新抽样。同一维度权重之和必须为正。 |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain[].binding`、`plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.primary.binding`、`plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.fallbacks[].binding` | string | 必填 | 已授权的模型绑定别名。 |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain[].reasoning_effort`、`plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.primary.reasoning_effort`、`plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.fallbacks[].reasoning_effort` | string | 省略 | 此候选独立的思考强度。省略时不发送。 |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain[].max_output_tokens`、`plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.primary.max_output_tokens`、`plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.fallbacks[].max_output_tokens` | int ≥ 1 | 省略 | 绑定声明模型上限，候选可进一步收紧。省略时按实际剩余容量计算。 |
| `plugin_platform.defaults.knowledge.periodic_audit.extractor_chain.retry.max_attempts` | 1–10 | `3` | 包括首次发送，受循环守卫进一步限制。 |
| `plugin_platform.workspaces.<id>.webhooks[].encrypt_key_env` | string | 省略 | 应用回调加密密钥的环境变量名。 |

</details>

## workspaces

`plugin_platform.workspaces.<id>` 下的工作区配置可按需覆盖 `defaults` 中的对应字段，同时继续受安全不变量约束。

| 字段 | 类型 | 默认值 | 描述 |
| --- | --- | --- | --- |
| `plugin_platform.workspaces.<id>.language` | enum | 继承 | 工作区语言覆盖（`zh-CN` 或 `en`） |
| `plugin_platform.workspaces.<id>.model_chain` | object | 继承 | 覆盖 `primary`、`fallbacks` 及 `retry`（`pi_native_retry_enabled` 固定为 `false`） |
| `plugin_platform.workspaces.<id>.loop_guard` | object | 继承 | 按字段覆盖 `plugin_platform.defaults.loop_guard`。 |
| `plugin_platform.workspaces.<id>.git_repositories` | 仓库 ID 到路径的映射 | 空 | 本工作区可使用的本地 Git 仓库。可填写绝对路径或相对于配置文件的路径。 |
| `plugin_platform.workspaces.<id>.tgrep_enabled` | boolean | 继承 | 设为 `false` 时，此工作区的 Git 搜索从固定版本的 VCS 扫描开始。 |
| `plugin_platform.workspaces.<id>.svn_repositories` | 仓库 ID 到 URL 的映射 | 空 | 本工作区可用的 SVN 仓库，评审请求可指定数字基线版本和仓库相对子路径 |
| `plugin_platform.workspaces.<id>.p4_repositories` | 仓库 ID 到配置的映射 | 空 | 本工作区可用的 P4 仓库，填写服务地址 `port`、已鉴权用户 `user`、`depot_prefix` 和 `stream_name` |
| `plugin_platform.workspaces.<id>.p4_repositories.<repo>.polling` | object | 关闭 | 开启后按 `interval_seconds` 检查已提交的 CL，默认 300 秒，范围 60 至 86400 秒。首次跟踪可以用 `start_after` 指定不包含在补评范围内的起点。超过 20 条的积压需要用 `catch_up_through` 批准处理上限。 |
| `plugin_platform.workspaces.<id>.p4_repositories.<repo>.fixed_view` | object | depot 前缀 | 可选固定视图。包含 `aicr-fixed-*` 形式的 `client`、`mappings`、大小写设置 `insensitive` 和可选的路径及 changelist 限制 `limits` |
| `plugin_platform.workspaces.<id>.webhooks[].provider` | enum | — | 使用 `github`、`gitea`、`gitlab`、`wecom`、`feishu`、`slack`、`discord` 或 `telegram`。请求路径为 `/webhooks/<workspace>/<provider>`。 |
| `plugin_platform.workspaces.<id>.webhooks[].secret_env` | string | — | 启动前配置凭据环境变量。GitLab 签名令牌保留 `whsec_` 前缀。 |
| `plugin_platform.workspaces.<id>.webhooks[].repositories` | string[] | — | 该回调验签或验证令牌后可以提交的仓库 ID。 |
| `plugin_platform.workspaces.<id>.mcp_servers` | 服务 ID 到配置的映射 | 空 | 工作区只读 MCP 服务。填写 Streamable HTTP `endpoint` 和审批通过的 `tools`，可指定凭据环境变量 `token_env`，单响应默认上限为 1 MiB，可通过 `max_response_bytes` 调整 |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.endpoint` | URL | — | 经授权的 Streamable HTTP 服务地址 |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.token_env` | string | 未设置 | 存放访问令牌的环境变量，仅通过 HTTPS 或回环地址发送 |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.tools` | string[] | — | 审批通过的只读工具名称 |
| `plugin_platform.workspaces.<id>.mcp_servers.<id>.max_response_bytes` | integer | 1048576 | 单个 HTTP 响应的最大字节数 |
| `plugin_platform.workspaces.<id>.web_search.searxng_base_url` | URL | 未设置 | 工作区获准的 SearXNG 查询地址，使用 HTTPS 或显式回环地址 |
| `plugin_platform.defaults.agent_resources.enabled_providers`、`plugin_platform.workspaces.<id>.agent_resources.enabled_providers` | string[] | 内置列表 | 资源准备阶段启用的提供方 |
| `plugin_platform.defaults.agent_resources.source.mode`、`plugin_platform.workspaces.<id>.agent_resources.source.mode` | enum | `base` | 选择 Base、固定可信引用或已核验的 Head。配置 `shadow_head` 时正式评审仍使用 Base。 |
| `plugin_platform.defaults.agent_resources.source.binding`、`plugin_platform.workspaces.<id>.agent_resources.source.binding` | string | — | `trusted_ref` 使用的工作区仓库绑定，`primary-vcs` 指待审仓库 |
| `plugin_platform.defaults.agent_resources.source.ref`、`plugin_platform.workspaces.<id>.agent_resources.source.ref` | string | — | 受理时解析并保存版本的可信引用 |
| `plugin_platform.defaults.agent_resources.extra_sources[].binding`、`plugin_platform.workspaces.<id>.agent_resources.extra_sources[].binding` | string | — | 已授权的附加资源仓库 |
| `plugin_platform.defaults.agent_resources.extra_sources[].ref`、`plugin_platform.workspaces.<id>.agent_resources.extra_sources[].ref` | string | — | 附加资源仓库使用的固定引用 |
| `plugin_platform.defaults.agent_resources.extra_sources[].namespace`、`plugin_platform.workspaces.<id>.agent_resources.extra_sources[].namespace` | string | — | 区分附加资源 ID 的命名空间 |
| `plugin_platform.defaults.agent_resources.required`、`plugin_platform.workspaces.<id>.agent_resources.required` | string[] | 空 | 缺失时阻止评审继续的资源 ID |
| `plugin_platform.defaults.agent_resources.limits.max_entries`、`plugin_platform.workspaces.<id>.agent_resources.limits.max_entries` | integer | 省略 | 资源发现阶段所有来源合计扫描的最大树条目数 |
| `plugin_platform.defaults.agent_resources.limits.max_bytes`、`plugin_platform.workspaces.<id>.agent_resources.limits.max_bytes` | integer | 省略 | 所有来源合计允许新增传输的字节数 |
| `plugin_platform.defaults.agent_resources.limits.page_size`、`plugin_platform.workspaces.<id>.agent_resources.limits.page_size` | integer | 2048 | 每个发现请求最多读取的条目数 |
| `plugin_platform.defaults.agent_resources.limits.deadline_ms`、`plugin_platform.workspaces.<id>.agent_resources.limits.deadline_ms` | integer | 1800000 | 资源准备时间上限，单位毫秒，同时受评审总期限约束 |
| `plugin_platform.workspaces.<id>.specialists` | object | 继承 | 覆盖启用的专项角色与单次评审的并发上限。 |
| `plugin_platform.workspaces.<id>.skills` | object | 继承 | 覆盖技能路由与抽样评估比例（`optimization` 自动应用开关固定为 `false`） |
| `plugin_platform.workspaces.<id>.knowledge` | object | 继承 | 覆盖 `primary_kb` 与 `enabled_kbs` |
| `plugin_platform.defaults.knowledge.maintenance_chain` | string | 未设置 | 评审后检查相关知识及遗漏的模型绑定，支持工作区覆盖 |
| `plugin_platform.defaults.knowledge.trusted_integration_ref` | string | `refs/heads/main` | 写入正式 Wiki 前用于确认 Git 评审版本已合入的可信分支，支持工作区覆盖 |
| `plugin_platform.workspaces.<id>.background_budget` | object | 继承 | 覆盖 `model_cost_ratio`、`concurrency_ratio` 与 `zero_review_extra_allowance_micros` |
| `plugin_platform.workspaces.<id>.retention` | object | 继承 | 覆盖 `compact_finished`、`execution_details_days` 与 `plugin_uninstall_days` |
| `plugin_platform.workspaces.<id>.outputs.channels[].id` | string | — | 工作区内唯一的输出通道绑定 ID |
| `plugin_platform.workspaces.<id>.outputs.channels[].enabled` | boolean | `true` | 启用后将已提交的报告自动投递到该工作区通道 |
| `plugin_platform.workspaces.<id>.outputs.channels[].plugin_id` | string | — | 负责该通道投递的插件 ID |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.mode` | enum | `auto` | 按通道选择[评审图示](/zh-cn/configuration/outputs/#评审图示)格式。关闭时在 YAML 中写 `"off"`。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.labels` | enum | `symbols` | 群消息、仓库评论和工单图示保留代码标识符。选 `masked` 可用别名代替表和字段，缩短函数名。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.max_messages` | integer | 按通道 | 包含正文。企业微信群机器人可用 `1` 或 `2`，默认 `2`。其他通道只允许 `1`。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.app_id` | string | — | 以 `cli_` 开头的飞书应用 ID。应用通道不配置 Webhook 凭据。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.tenant_id` | string | — | 内部群核实过的 `tenant_key`，发送前会再次校验。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.app_secret_env` | string | — | 存放应用密钥的部署环境变量名，图片上传使用相同绑定。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].feishu_app.chat_id` | string | — | 以 `oc_` 开头的内部群 ID。机器人必须已启用且在群内。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.app_id` | string | — | 以 `cli_` 开头的飞书自建应用 ID。应用必须在目标租户启用机器人。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.tenant_id` | string | — | 预期的飞书 `tenant_key`。Webhook 上传需要 `tenant:tenant:readonly`，应用通道直接核对内部群。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.app_secret_env` | string | — | 存放应用密钥的环境变量名。应用密钥与 Webhook 签名密钥分开保存。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.scope` | enum | — | 应用已获准的图片上传权限。需一并提供 `feishu_upload` 的四个字段。应用方式的身份信息必须与 `feishu_app` 一致。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].binding.instance_id` | string | — | 工作区已审核的输出插件实例，使用 `plugin_instances` 中的键 |
| `plugin_platform.workspaces.<id>.outputs.channels[].binding.contribution_id` | string | — | 该实例在插件清单中登记的 `output` 贡献 ID |
| `plugin_platform.workspaces.<id>.outputs.channels[].no_problem_policy` | enum | — | 无问题时的投递策略（`summary_only`、`comment` 或 `skip`） |
| `plugin_platform.workspaces.<id>.outputs.channels[].mode` | enum | `comment` | 代码托管平台输出模式（`comment` 或 `problem_issue`）。`problem_issue` 会跨提交对账并维护受管问题工单。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].endpoint` | URL | — | 审批通过的 HTTP 接收地址，或 GitHub、Gitea 评论通道的 API 基地址 |
| `plugin_platform.workspaces.<id>.outputs.channels[].repository_id` | string | — | GitHub 或 Gitea 评论通道允许的单个仓库，格式为 `owner/repo` |
| `plugin_platform.workspaces.<id>.outputs.channels[].status_endpoint` | URL | — | 与投递地址同源的异步回执查询接口，支持 `{{intentId}}` 或 `{{idempotencyKey}}` |
| `plugin_platform.workspaces.<id>.outputs.channels[].token_env` | string | — | 存放通道投递凭据的环境变量名 |
| `plugin_platform.workspaces.<id>.outputs.channels[].app_id` | string | — | 可选的 GitHub App ID，用于 `@aicr/plugin-integration-github` 通过 RS256 JWT 动态签发安装令牌 |
| `plugin_platform.workspaces.<id>.outputs.channels[].private_key_env` | string | — | 与 `app_id` 配套的 PEM 或 base64 PEM 私钥环境变量名 |
| `plugin_platform.workspaces.<id>.outputs.channels[].webhook_url_env` | string | — | 存放完整 Slack、Discord、飞书或企业微信 Webhook URL，或 Telegram 机器人的 `sendMessage` URL 的环境变量名。使用时省略 `endpoint` 和 `token_env`。 |
| `plugin_platform.workspaces.<id>.outputs.channels[].webhook_signing_secret_env` | string | — | 飞书启用签名校验时，存放签名密钥的环境变量名 |
| `plugin_platform.workspaces.<id>.outputs.channels[].telegram_chat_id` | string | — | Telegram 机器人输出的数字聊天 ID，使用引号 |
| `plugin_platform.workspaces.<id>.outputs.channels[].allow_private_network` | boolean | `false` | 允许该经过审批的 HTTP 通道访问私有地址 |
| `plugin_platform.workspaces.<id>.outputs.channels[].reconcile_enabled` | boolean | — | 当插件支持时启用异步状态查询与对账 |
| `plugin_platform.workspaces.<id>.outputs.channels[].script_path` | string | — | 管理员审核的 Node.js 脚本路径，相对路径以配置文件所在目录为准 |
| `plugin_platform.workspaces.<id>.outputs.channels[].sha256` | string | — | 受审批输出脚本的预期 SHA-256 摘要 |
| `plugin_platform.workspaces.<id>.outputs.channels[].timeout_ms` | int > 0 | — | 受控输出投递的执行超时时间（毫秒） |
