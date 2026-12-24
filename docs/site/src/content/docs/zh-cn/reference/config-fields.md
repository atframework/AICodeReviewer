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
| 知识融合策略 | `weighted_rrf`、`primary_only` |
| 无问题投递策略 | `summary_only`、`comment`、`skip` |

## `plugin_platform`

| 字段 | 类型 | 默认值 | 描述 |
| --- | --- | --- | --- |
| `plugin_platform.schema_version` | 字面量 | `"1.0.0"` | 配置 schema 版本号（固定为 `1.0.0`） |
| `plugin_platform.host.lockfile` | string | `"./plugins.lock.json"` | 部署插件版本锁文件路径 |
| `plugin_platform.host.allow_in_process_trust` | enum[] | `["builtin", "admin_reviewed"]` | 允许进程内运行的插件信任级别；其他插件强制走隔离执行器 |
| `plugin_platform.host.default_isolated_executor` | string | `"wire-v1-subprocess"` | 隔离插件默认使用的跨进程执行器协议 |

## `defaults`

全局默认配置；工作区未单独覆盖时按字段继承。

| 字段 | 类型 | 默认值 | 描述 |
| --- | --- | --- | --- |
| `plugin_platform.defaults.language` | enum | `"zh-CN"` | 默认评审输出与界面语言（`zh-CN` 或 `en`） |
| `plugin_platform.defaults.model_chain.primary` | string | `"anthropic-claude"` | 主模型提供方绑定 ID |
| `plugin_platform.defaults.model_chain.fallbacks` | string[] | `[]` | 按序回退的备用模型提供方绑定 ID 列表 |
| `plugin_platform.defaults.model_chain.retry.max_attempts` | int 1..10 | `3` | 由宿主统一重试调度器管理的单次模型调用最大尝试次数 |
| `plugin_platform.defaults.model_chain.retry.pi_native_retry_enabled` | 字面量 | `false` | 固定为 `false`，禁止 Pi 启动第二套重叠重试循环 |
| `plugin_platform.defaults.engine.plugin_id` | string | `"@aicr/plugin-engine-pi"` | 当前启用的评审执行引擎插件 ID |
| `plugin_platform.defaults.engine.session_context_plugin` | string | `"@aicr/plugin-context-billion-context"` | 长会话上下文压缩插件 ID（不参与知识库检索排名） |
| `plugin_platform.defaults.engine.delegate` | 字面量 | `false` | 固定为 `false`，会话压缩插件不独立调度子任务 |
| `plugin_platform.defaults.loop_guard.max_turns` | int ≥ 1 | `24` | 单次会话的基础轮次上限（不含冗余预留） |
| `plugin_platform.defaults.loop_guard.max_tool_calls` | int ≥ 1 | `64` | 单次会话的基础工具调用上限（不含冗余预留） |
| `plugin_platform.defaults.loop_guard.max_replan_rounds` | int ≥ 0 | `3` | 遭遇阻塞或无进展时的最大重规划轮数 |
| `plugin_platform.defaults.loop_guard.redundancy_reserve_ratio` | number 0..1 | `0.2` | 循环保护额外冗余预留比例（向上取整 `ceil(20%)`） |
| `plugin_platform.defaults.skills.routing_enabled` | boolean | `true` | 正式评审是否默认启用技能路由 |
| `plugin_platform.defaults.skills.model_routing_ratio` | number 0..1 | `0.75` | 正式评审中采用模型选技能的比例 |
| `plugin_platform.defaults.skills.shadow_selection_ratio` | number 0..1 | `0.2` | 执行影子选技能对照的抽样比例 |
| `plugin_platform.defaults.skills.full_paired_eval_ratio` | number 0..1 | `0.05` | 执行完整配对评审评估的抽样比例 |
| `plugin_platform.defaults.skills.consistent_spot_check_ratio` | number 0..1 | `0.1` | 选技能一致样本中抽查共同遗漏的比例 |
| `plugin_platform.defaults.skills.progressive_disclosure` | boolean | `true` | 启用渐进式披露：先提供作者说明与获准摘要，按需加载正文 |
| `plugin_platform.defaults.skills.summary_generation.enabled` | boolean | `true` | 是否基于可信技能原文自动生成摘要 |
| `plugin_platform.defaults.skills.summary_generation.workspace_isolated` | 字面量 | `true` | 固定为 `true`，确保自动摘要按工作区独立隔离存储 |
| `plugin_platform.defaults.skills.optimization.mode` | 字面量 | `"suggestion_and_draft_only"` | 技能自循环仅允许产出修改建议与新技能草稿 |
| `plugin_platform.defaults.skills.optimization.allow_auto_apply` | 字面量 | `false` | 固定为 `false`，禁止系统自动应用技能修改 |
| `plugin_platform.defaults.skills.optimization.allow_auto_commit` | 字面量 | `false` | 固定为 `false`，禁止系统自动提交代码或创建合并请求 |
| `plugin_platform.defaults.skills.optimization.allow_auto_rollout` | 字面量 | `false` | 固定为 `false`，禁止系统自动灰度发布技能变更 |
| `plugin_platform.defaults.knowledge.primary_kb` | string | `"@aicr/plugin-knowledge-llm-wiki"` | 默认知识主库插件 ID |
| `plugin_platform.defaults.knowledge.enabled_kbs` | string[] | `["@aicr/plugin-knowledge-llm-wiki"]` | 参与并行检索与融合的知识库插件列表 |
| `plugin_platform.defaults.knowledge.fusion.strategy` | enum | `"weighted_rrf"` | 多知识库结果融合策略（`weighted_rrf` 或 `primary_only`） |
| `plugin_platform.defaults.knowledge.fusion.auto_optimize_authorized` | boolean | `true` | 是否允许在授权评估条件下自动灰度、发布与回退检索融合策略 |
| `plugin_platform.defaults.knowledge.unmerged_isolation.enabled` | boolean | `true` | 未合并代码产生的知识是否与主库独立隔离 |
| `plugin_platform.defaults.knowledge.unmerged_isolation.reverify_on_merge` | boolean | `true` | 代码实际合入后是否按最终代码重新核实未合并知识 |
| `plugin_platform.defaults.knowledge.periodic_audit.enabled` | boolean | `true` | 是否启用定期分区知识轮检 |
| `plugin_platform.defaults.knowledge.periodic_audit.run_free_checks_on_zero_budget` | boolean | `true` | 付费后台预算为 0 时是否继续执行免费结构检查 |
| `plugin_platform.defaults.background_budget.model_cost_ratio` | number 0..1 | `0.3` | 后台任务模型费用上限占正式评审费用的比例 |
| `plugin_platform.defaults.background_budget.concurrency_ratio` | number 0..1 | `0.25` | 后台任务并发上限占总并发能力的比例 |
| `plugin_platform.defaults.background_budget.zero_review_extra_allowance_micros` | int ≥ 0 | `0` | 无正式评审费用时的额外后台维护额度（微美元） |
| `plugin_platform.defaults.retention.execution_details_days` | int 0..365 | `7` | 完整执行详情自分析结束起算的默认保留天数 |
| `plugin_platform.defaults.retention.plugin_uninstall_days` | int 0..365 | `7` | 插件卸载后数据在后台无人值守清理前的保留天数 |

## workspaces

`plugin_platform.workspaces.<id>` 下的工作区配置可按需覆盖 `defaults` 中的对应字段，同时继续受安全不变量约束。

| 字段 | 类型 | 默认值 | 描述 |
| --- | --- | --- | --- |
| `plugin_platform.workspaces.<id>.language` | enum | 继承 | 工作区语言覆盖（`zh-CN` 或 `en`） |
| `plugin_platform.workspaces.<id>.model_chain` | object | 继承 | 覆盖 `primary`、`fallbacks` 及 `retry`（`pi_native_retry_enabled` 固定为 `false`） |
| `plugin_platform.workspaces.<id>.loop_guard` | object | 继承 | 覆盖 `max_turns`、`max_tool_calls`、`max_replan_rounds` 与 `redundancy_reserve_ratio` |
| `plugin_platform.workspaces.<id>.skills` | object | 继承 | 覆盖技能路由与抽样评估比例（`optimization` 自动应用开关固定为 `false`） |
| `plugin_platform.workspaces.<id>.knowledge` | object | 继承 | 覆盖 `primary_kb` 与 `enabled_kbs` |
| `plugin_platform.workspaces.<id>.background_budget` | object | 继承 | 覆盖 `model_cost_ratio`、`concurrency_ratio` 与 `zero_review_extra_allowance_micros` |
| `plugin_platform.workspaces.<id>.retention` | object | 继承 | 覆盖 `execution_details_days` 与 `plugin_uninstall_days` |
| `plugin_platform.workspaces.<id>.outputs.channels[].id` | string | — | 工作区内唯一的输出通道绑定 ID |
| `plugin_platform.workspaces.<id>.outputs.channels[].plugin_id` | string | — | 负责该通道投递的插件 ID |
| `plugin_platform.workspaces.<id>.outputs.channels[].no_problem_policy` | enum | — | 无问题时的投递策略（`summary_only`、`comment` 或 `skip`） |
| `plugin_platform.workspaces.<id>.outputs.channels[].endpoint` | URL | — | 受审批的 HTTP 或外部平台投递目标地址 |
| `plugin_platform.workspaces.<id>.outputs.channels[].token_env` | string | — | 存放通道投递凭据的环境变量名 |
| `plugin_platform.workspaces.<id>.outputs.channels[].reconcile_enabled` | boolean | — | 当插件支持时启用异步状态查询与对账 |
| `plugin_platform.workspaces.<id>.outputs.channels[].script_path` | string | — | 受控脚本输出插件允许执行的脚本路径 |
| `plugin_platform.workspaces.<id>.outputs.channels[].sha256` | string | — | 受审批输出脚本的预期 SHA-256 摘要 |
| `plugin_platform.workspaces.<id>.outputs.channels[].timeout_ms` | int > 0 | — | 受控输出投递的执行超时时间（毫秒） |
