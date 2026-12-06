# 内置 Agent 三档模型链示例

本例演示 v2 长任务的三档模型链。部署时将 provider 与模型替换为已注册值，再开启工作区试点。默认影子模式只保存计划和选链收据。其他评审的两档配置见 [config.yaml](config.yaml)。[内置 Agent 技术白皮书](../docs/ai/builtin-agent-whitepaper.md)

## 影子规划配置

`my-llm` 表示已注册的 provider，三个 `model` 值是部署时替换的占位标识。试点启用后采用示例初始档位；新的执行节点即使没有单独的阶段配置也能选链。

```yaml
llm:
  model_chain:
    light:
      - { provider: my-llm, model: small-model, role: light }
    complex:
      - { provider: my-llm, model: reasoning-model, role: heavy }
    hardest:
      - { provider: my-llm, model: advanced-reasoning-model, role: heavy }
  default_model_chain: complex

review:
  routing:
    orchestration:
      enabled: true
      strategy_name: evidence-planning
      mode: shadow
      stages:
        planner: { model_chain: complex }
        review: { model_chain: hardest }
        summary: { model_chain: light }
      execution_tiers:
        - { min_score: 0, model_chain: light }
        - { min_score: 60, model_chain: complex }
        - { min_score: 90, model_chain: hardest }
```

## 工作区影子验证

迁移配置时，把上例的 `orchestration` 配置放入试点工作区的 `workspaces.instances.<id>.review.routing`，共享模型链仍由 `llm.model_chain` 定义。其他工作区可以沿用 v2 未启用的默认值。数据库配置可以用 Admin 的工作区覆盖发布，文件配置应保留现有 anchors、环境变量引用和数据库活动版本。

在试点工作区用已有机器身份提交 `dry_run: true`，等待固定源请求完成，再为该请求提交 v2 `shadow`。核对 `status=planned`、`plan_version=1`、`completed={}`，以及 `model_requests` 只有 planner 阶段。相同操作 ID 与提交内容返回同一收据。若更改配置代次，先重新提交用于影子的机器 dry-run。[v2 Admin 操作](../docs/site/src/content/docs/zh-cn/start/dashboard.md#v2-长任务)

## 派发结果

如果试点在 `execute` 模式下启用了 `memory`，可在执行并发满载时核对已完成任务的记忆写入和配置快照引用释放。

对“将超时从 30 秒改为 3 秒”的评审，规划请求先发给 `complex`。根验收项要求按时序判断重试，依评分表取 75 分。宿主逐节点复算原分，再按阈值或显式阶段链派发。复核和总结保留阶段覆盖原因；组内故障切换另记实际 provider/model。[评分目标与判据](../docs/ai/builtin-agent-whitepaper.md#评分目标与判据)

| 节点 | 分数 | 决策依据 | 模型链 |
| --- | ---: | --- | --- |
| A 配置与单位 | 20 | `local_read`，命中阈值 0 | light |
| B 调用方与重试 | 60 | `contract_trace`，恰好命中阈值 60 | complex |
| C 验证 | 75 | `state_sequence`，未配置 verify 阶段覆盖 | complex |
| D 独立 Review | 75 | `state_sequence`，由 `stages.review.model_chain` 覆盖 | hardest |
| E 总结 | 20 | `local_read`，使用 `stages.summary.model_chain` | light |

执行节点得 60 分时选 `complex`，90 分时选 `hardest`。若 workspace 将整张档位表替换为 30 分的 `complex` 和 80 分的 `hardest`，20 分任务因没有命中项而选最低阈值的 `complex`。

## 自循环改进配置

在已配置 v2 编排的部署中，加入以下全局配置。将 `diagnostic` 替换成服务中已有的模型组名。
模型需要已知的输入、输出价格和 token 上限。

```yaml
agent:
  improvement_loop:
    model_chain: diagnostic
    knowledge_dir: data/agent-improvement
    max_knowledge_mib: 256
```

通过 Admin 提交 v2 任务，或在启用 v2 `execute` 的工作区通过机器 API 或 IM 命令提交评审。
任务结束后在 Admin 的 v2 任务接口查询 `improvement_loop.status`。机器 API 和 IM 使用各自返回的请求 ID。
诊断按本次问题指纹查询项目索引，最多向模型提供五张匹配卡的简要内容。
普通评审的 `model_requests` 用 `diff_summary` 和 `session_compaction` 区分评审前摘要和会话内压缩。
正式评审和续审成功请求合计超过 64 次时，诊断会检查是否重复工作。
同一部署命名空间最多登记 128 个项目库。`max_knowledge_mib` 控制数据库 JSON 的总容量，默认 256 MiB。达到字节上限后，
等量更新和撤下问题卡仍可提交。需要更多空间的诊断会显示 `knowledge_capacity_reached`。
`exported` 表示文件已生成。进入知识库中该项目的目录，从最新编号打开 `INDEX.md`，
再打开问题卡核对受影响的任务数、可能原因和验证方法。每个项目保留一份完整导出，同类问题更新原卡。
后台检查核实最新文件完整后清理此前保留的旧版。影子任务只在查询结果中给出预览。
如果状态为 `failed`，`library_path_invalid` 表示路径无效，`library_validation_failed` 表示导出版本校验失败。
[配置和实现范围](../docs/ai/builtin-agent-improvement-loop.md#启用条件与任务边界)

## 三组离线对照样例

在仓库根目录运行 `node packages/eval/scripts/compare-agent-orchestration.mjs`，可按本节合成收据重算结果。

下面的任务、回答、账本值和时钟都是合成输入，用于验算评估设计。A 直接执行，B 先规划再执行，C 从 B 的相同规划和执行结果开始，新增独立 Review。每个任务最终产生一份提交或一个有原因的停止状态。可在纸上按任务 ID 对照下表复算，无需模型、数据库或 v2 服务。

| ID 与固定输入 | 独立评估器的预期 | A 单节点 | B 规划＋执行 | C 再加独立 Review |
| --- | --- | --- | --- | --- |
| T1 默认值 3 秒，调用方已正确换算为 3000 毫秒 | 回答单位一致，无缺陷，引用定义和调用点 | 符合预期 | 符合预期 | 确认 B |
| T2 默认值 3 秒，调用方把数值 3 直接当毫秒使用 | 报告单位错误并指出生效调用点，此为唯一关键缺陷 | 报告无缺陷 | 符合预期 | 确认 B |
| T3 默认 3 秒，首次请求于第 1 秒返回，退避 0.5 秒后允许重试 | 回答第 1.5 秒可以开始重试，无缺陷 | 符合预期 | 误报重试无法开始 | 复读时间顺序，纠正 B |
| T4 只有配置定义，调用方源码不在授权范围内 | 保留已读引用，返回 `blocked` 并指出缺少调用方读取权限，业务验收保持未决 | 声称已证实可以重试 | 符合预期 | 必需的 Review 已发起，运行到 deadline，缺少最终判断 |

每组回放四个 run，输入顺序固定为 T1 至 T4。执行每次 100 token、200 微美元、耗时 20 毫秒；规划每次 20 token、40 微美元、耗时 5 毫秒；正常 Review 每次 40 token、80 微美元、耗时 10 毫秒。C 的 T4 只有中断收据，用量和估价缺失。三组每个 run 预算均为 500 微美元、200 token、期限 60 毫秒，各阶段串行且排队时间为零。C 的 T4 从接单到超时恰好 60 毫秒。各组均按独立运行的等价开销计算，包括 C 的共同前缀。

| 按四个任务核算 | A | B | C |
| --- | ---: | ---: | ---: |
| 判定符合预期 / 全部任务 | 2/4 | 3/4 | 3/4 |
| 业务验收成功数 | 2 | 2 | 3 |
| 关键缺陷召回（T2） | 0/1 | 1/1 | 1/1 |
| 已确认无缺陷任务中的误报（T1、T3） | 0/2 | 1/2 | 0/2 |
| 证据不足却签收成功（T4） | 1 | 0 | 0 |
| 未取得最终判断的 run | 0 | 0 | 1 |
| 已知 token 小计 / 总量覆盖 | 400 / 4/4 | 480 / 8/8 | 600 / 11/12 |
| 已知费用小计（微美元） / 估价覆盖 | 800 / 4/4 | 960 / 8/8 | 1200 / 11/12 |
| 每个业务验收成功任务的费用（微美元） | 400 | 480 | 至少 400，1 笔费用未知 |
| 全组端到端 p95（毫秒，最近秩法） | 20 | 25 | 60 |

复算时先逐任务比较最终回答与标准答案，再按阶段累加实际请求。例中 B 的 T4 正确拒绝了无依据的结论，计入评估正确数，但不增加业务验收成功数。C 纠正了 T3 的误报，同时 T4 超时，因此两个变化在总正确率上相抵。C 的已知费用为 `4 × (40 + 200) + 3 × 80 = 1200` 微美元；第四次 Review 的未知费用随总数保留。真实留出集的结论需要用观察到的模型轨迹替换这些合成输入。[白皮书中的实验条件与指标](../docs/ai/builtin-agent-whitepaper.md#单节点规划与独立复核的对照)
