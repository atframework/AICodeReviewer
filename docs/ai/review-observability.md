# 代码搜索与分层选路的可观测性

本专题用于[执行计划](../../Plan.md) O01–O03、A07，记录现有指标、管理接口和导出设计。管理者应能查明搜索耗时、缓存容量，以及简单链疑似漏接的复杂评审。

## 当前可采数据

| 所有者 | 代码已经掌握的信息 | 当前缺口 |
| --- | --- | --- |
| `packages/server/src/tgrep-index.ts` | `prepare` 在缓存根内串行检查 `findSnapshot`，按 source identity、revision、TTL 及磁盘文件选择复用或 `buildSnapshot`。按工作区持久化查找、构建、等待及受管查询。容量按缓存根标识保存当前盘点和小时历史。 | 容量样本取决于能实际盘点且完成绑定登记的缓存根。 |
| `packages/mcp-output/src/search-code.ts` | `executeTgrepSearch` 同时服务宿主和 MCP；能识别有/无结果、超时、启动失败、退出、截断，默认最多 50 条，全局最多 200 条或 64 KiB。 | 返回值是展示文本；常规 argv 无 `--stats`，stderr 被忽略。快照 ready 不能证明这一次查询用了磁盘索引，也无法由旧数据准确回填。 |
| `packages/server/src/metrics.ts`、`observability-api.ts`、`packages/core/src/observability.ts` | 已有 Prometheus `/metrics` 的评审计数/耗时、受 admin 认证的业务统计 API 和 OTLP trace exporter。 | 需要搜索和路由指标 instrument、可按 workspace 查询的持久聚合，以及可从控制台配置的 metrics exporter。 |

取证基线为镜像钉住的 tgrep v1.2.7。上游 CLI 可给出 query plan、raw candidates、筛选后 candidates 和 total；性能统计可能随输出模式而变。只在有已验证诊断的查询上计算索引使用率和候选比例，记录采集覆盖。选取指标的上游依据见[研究记录](sources/builtin-agent.md#指标与评估研究)。

`aicr.search_code` 在查询终结点记录一次结果和耗时。可用 `observability.review_metrics.query_plan_sample_rate` 抽样收集最多 8 KiB 的 `--stats` 诊断，默认 0，范围 0–1。支持 YAML 或控制台，派发从固定 generation 读取。内置 Agent 由宿主直接采集；受管独立 MCP 将有界事件帧写入本次执行的文件，宿主在关闭该执行时读取并按 query ID 去重。事件帧只含枚举、时间、耗时和计数，工具文本沿用原输出。

## 搜索指标

| 指标族（拟定 Prometheus 名称） | 事件和统计口径 |
| --- | --- |
| `aicr_tgrep_snapshot_lookups_total{outcome}` | 每次符合条件且执行查找的 prepare 一次。已有有效快照为 hit；查完需构建为 miss，即便构建随后失败也只计一次 miss；查找本身异常为 error。命中率 H/(H+M)，miss 率 M/(H+M)。关闭、不支持的 VCS、dry run、查前取消另计 bypass。并发等待后复用成品算 hit，另记等待时长。 |
| `aicr_tgrep_queries_total{outcome}` | 每次受管工具查询一个终结事件，outcome 为 matched/empty/timeout/error/cancelled，另记 truncated 标志。实际交付至少一条匹配的截断查询计 matched；只有截断字节且无法判定时计 unknown。结果匹配率 = matched/(matched+empty)，显示错误与截断数；空结果可来自已命中的索引。 |
| `aicr_tgrep_query_plans_total{plan}` | 仅采样受管查询，按 v1.2.7 `stderr` 的 `Query plan:` 行精确映射：`MatchAll (full scan)` 映射 `scan`；含 `MatchAll` 子支的 `OR(...)` 映射 `mixed`；其余 `AND(...)`/`OR(...)` 映射 `indexed`（若 `raw == total` 出现 `(no index narrowing)` 则同时单列零缩窄计数，不谎报为无索引扫描）；无索引路径、提前 `SIGKILL` 截断或字段缺失记 `unknown`。纯索引占比 = indexed/(indexed+scan+mixed)，同时展示已知计划覆盖率、零缩窄比例和采样率。候选文件比例按同批有效诊断的 Σcandidates/Σtotal 计算。shell 任意运行的 rg/tgrep 只在有受管调用证据时计数。 |
| `aicr_tgrep_query_duration_seconds`、`aicr_tgrep_build_duration_seconds` | 直方图给出 p50/p95，按查询结果或构建成功/失败分组。单列 build、降级、实际 fallback 调用、eviction、等待和截断次数。收到“建议用 rg”的提示仅计降级；确实调用回退工具才记 fallback。 |
| `aicr_tgrep_cache_bytes`、`aicr_tgrep_snapshots`、`aicr_tgrep_active_leases` | gauge 显示 checkout、索引数据与元数据、构建中/残留空间；同时显示 ready 快照数、当前租约数、最近采样时刻。完整样本为 `aicr_tgrep_cache_inventory_complete=1`；达到条目上限或超时的部分样本为 `0`，字节使用 `accounting="logical_unique_partial"`，快照使用 `accounting="partial"`，不得冒充完整容量。容量曲线取当前值/窗口峰值；计数才用时间窗口增量。 |
| `aicr_tgrep_incremental_preparations_total{outcome}` | 启用增量且需要构建时按最终结果记一次。覆盖率为 `published / requested`。成功率分母为 `published + fallback_ready + fallback_failed`。首次已验证前驱记 `seeded`，取消单列。 |
| `aicr_tgrep_index_checks_total{stage,outcome}` | 区分准入、巡检、运行时诊断和确认。检出占比使用已完成校验为分母。校验完成数加未完成数得到应执行数。MCP 诊断需经宿主复核后才隔离。 |
| `aicr_tgrep_quarantined_snapshots_total{stage}`、`aicr_tgrep_cache_skips_total{outcome}` | 每个物理快照仅首次隔离记数。TTL、范围变化和正常保留策略回收分别记录。 |

容量盘点用文件系统实际分配块（支持时）与唯一文件身份去重，hard link 的 host/sandbox postings 只占一次；真实复制计两份。按确定顺序把共享文件归属一个类别。无可靠块数或稳定 file ID 的平台报告 logical bytes/估算标记，物理占用显示不可用。盘点只走 AICR 管理的缓存根，不跟随符号链接，限制并发和耗时，按周期及构建/清理后更新。上报扫描中、权限错误、已释放、最后成功时间，缺数据不能显示为零。每个独立存储卷/根一个采集者；多个副本共享同一卷按稳定 volume/root 身份选主，同一数据只汇总一次。不同节点本地副本的磁盘用量分别计入集群。

埋点在查找分支、构建完成、lease/release、sweep 和 query 的唯一 finish 处。宿主或 MCP 执行进程生成唯一的 query ID。MCP 以受管事件帧交回宿主。每次查询捕获有上限的 stderr。确认索引结构异常后，工具改为提示读取固定版本的文件或 VCS 上下文。只有抽样查询传入 `--stats`。tgrep 在 `flush_before_stats` 后写出 `Query plan:`，提前终止的截断查询记 `plan=unknown`。升级 `TGREP_VERSION` 前重跑 stderr 回归。生产采样前比较两种模式的输出、耗时和候选数。监控 collector 的丢弃数和积压。

## 选路质量

顺序长任务的 Admin 查询中，`unknown_requests=0` 表示每条账本记录都有回执；某笔中断的请求仍可能缺少 token 和估价。`request_states` 按结算状态分桶，`delivery_unknown_requests` 统计没有响应凭据的中断及无回执记录。覆盖率以 `billable_candidates` 为分母，分别以 `requests_with_total_tokens` 和 `requests_with_estimated_cost` 为分子。`pricing_sources` 标明估价来源，显式报告 0 也计入覆盖。[五条账本行的对账样例](builtin-agent-whitepaper.md#请求状态与计量覆盖)

DAG 试点需要从每条物理请求关联回节点尝试，分别统计原分、初派、阶段覆盖和组内故障切换。复用前驱收据时只增加复用次数。工作区长期记忆的检索、注入与已验证引用分别计数。比较规划和独立 Review 的开销时，按相同任务配对并同时报告质量、成本覆盖和延迟。[逐节点计量](builtin-agent-whitepaper.md#计量与可观测性) · [三组对照设计](builtin-agent-whitepaper.md#单节点规划与独立复核的对照)

每个评审或长任务步骤的首次派发是一条决策，使用稳定 decision_id 去重。保存分类器原始 tier（含 uncertain/失败）、守卫后的初派档、最终执行档、升级原因、任务类型、实际 workspace binding、模型组、策略/模板版本和时间。模型链内故障切换、恢复及相同输入的重放沿用该决策；真正的新步骤独立计。运营默认评价**初派档**；另提供分类器视图（uncertain/失败显示弃判率）和最终档视图，以便区分分类失误、守卫纠正及后续升级。路由关闭或准入即 skip 的任务另计。

A06 的业务决策表记录首次分档和一次跨文件取证升级。O02.1 在第一条决策内保存抽样版本、分层、初派档、模型原档、入样概率和结果。业务重放继续使用第一次抽签，配置发布只影响后续 generation。升级凭据是同一 run 下的相对路径及可选行号，用于从固定版本恢复评审。管理页可查看初派复杂档的内联回判、样本汇总、抽样区间和后台影子作业。独立的逐任务验证器、留出集校准和联合放行按 O02、O03 和 A07 验收。

### 自动回判与抽样

| 首次实际派发 | 自动取证 | 观测解释 |
| --- | --- | --- |
| 复杂档 | 按 `sample_rate` 抽取，缺省全量。抽中的任务让实际执行的复杂模型在最后一个有效结果中附带回判，同次响应完成。 | 回判 simple 表示疑似过度派发。记录母数、有效回判数及缺失原因。没有双档执行证据时，便宜模型能否交付仍未知。 |
| 简单档 | 在得知简单模型结果前，以相同的主评估比例抽取，可通过 `simple_shadow_rate` 单独覆盖。正式任务正常执行，预算允许时异步启动同一 workspace 的复杂链做隔离评审，使用同一回判规则。 | 回判 complex 表示疑似漏派。抽中的两个结果还能用于核实廉价链是否漏掉缺陷。自然升级、投诉、超时等定向诊断另计。 |

**回判输出。** 对正式复杂评审与影子复杂评审使用同版本 rubric，询问“要可靠地完成这项任务，最低需要哪一档？请给出可核对的依据”。对长程任务以同一入场目标、步骤和成功条件为单位。返回 `routing_assessment: {required_tier, signals, evidence_refs, visibility}`。tier 限 simple/complex/uncertain，signals 沿用分类器枚举；最多三条引用指向固定 revision 的代码/调用关系或本任务已验证的步骤。visibility 区分初派材料已见、执行后才可见和证据不足。复杂度依据是完成核验需要的工作；无发现、耗时或模型自报信心均不能单独确定档位。宿主校验 schema、引用归属与证据可解析性，不能判定时记 unknown。初始材料不足但后续才发现的风险计入初派适配度，在分类器诊断中单列，避免误归因为初判忽略了已知信息。

**交付边界。** 在内置 worker 的终态工具封装给 `publish_summary`、`skip` 增加可选的内部字段，长任务在阶段终态携带。宿主先取出 assessment，再按原契约处理正式结果；模型缺填或给出非法回判只影响观测，不为补标签强加一轮模型调用，也不阻塞发布。供应商上报的整次用量归正式请求。若需拆看回判开销，可按实际 tokenizer 估算回判字段的 token 并注明来源；禁止将估算再次计费。影子 worker 用固定的原始输入、配置/权限、模型链及源版本，隐藏路由理由、档名、简单模型结论和他方评分；用本地 collector 实现同形工具，隔离写操作、外部发布、通知及自动派生生产任务。各链可自行读取同一授权源。对不可安全回放的有副作用长任务只允许只读评估并标记能力差异，其交付质量保持未知。正式复杂模型知道自己的执行过程，可能倾向为自己的工作量辩护；这一来源须可单独筛选。[模型裁判研究](sources/builtin-agent.md#指标与评估研究)

当前证据引用使用固定净 diff 的 `{path, side, line}`，`base` 引用删除行，`head` 引用新增行。宿主核对引用是否曾进入初判的有界输入，并落库实际模型、rubric 版本和原决策 ID。采样任务在评审正文提示中要求终态附回判，包括 `lgtm`。宿主从原生终态工具和结构化文本回退读取回判元数据，同轮优先保留首个通过校验的明确结果。无法核验的行、缺填、非法回判、弃判及非内置运行时各按原原因记录为未知。每个决策只落库一次终态结果。跨文件工具读取回执及长任务步骤仍待接入。

**抽样与计费。** 按 workspace、初派档、任务类型与策略版本分层，用带版本盐的 decision_id 稳定随机，先保存抽签及入样概率，再派发。去重键为 decision_id + 评估版本 + 阶段，跟随轮、切链、重启均不重抽。抽到后自然升级的简单任务，只有源、权限、复杂链、rubric、隔离输入均匹配才可复用回判。未经随机抽取的升级不能补入代表性样本。主任务、内联回判、影子、可选独立复判分别归因；同一网络响应只入请求账本一次。影子持独立低优先队列、日费用上限、并发、deadline 和 fence。重试使用稳定逻辑任务 ID，新发出的请求照实记账；过期、配额耗尽、取源失败和模型降级都保留记录。调度前按评估请求的预计上限原子预留剩余预算，结算按实际用量；workspace 子限额受全局总限额约束。定价未知且无法预留时记预算原因并跳过额外调用。若实际 fallback 使两档使用同一模型或达不到指定评估能力，保留账单与运行记录，标明缺少有效对照；未取得合格复杂回判的样本计未知。生产路由或发布不等待影子。

**复杂档的简单链对照。** 可按 `complex_simple_replay_rate` 在复杂档执行前独立抽样，包括高级模型最终回判 simple、complex 或弃判的任务。用该决策固定的简单链在同输入、同权限的隔离环境执行，与正式复杂链共用可执行验收条件。分别报告二者通过、仅一方通过、二者失败和证据不足。只有成功条件可以由机器完整核验时，才可报告“简单链已满足该任务契约”；两侧仅生成相似文本不能作证。无论是否抽中或通过，此对照均不增加复杂档内联回判的四格计数。与高级链影子及独立复判共享评估预算，单列实际成本。

### 估计误判率与校准

以回判 complex 为参考正类，初派 complex 为预测正类。TP、FN、FP、TN 均指**相对自动参考的四格**。另存可由机器核验的证据：带预期结果的 eval fixture、确定的静态规则、故障注入或可重放的回归测试。证据须能验证所述结论；路径存在、测试通过、强弱模型意见相同，都不能单独证明任务只需简单链。

| 面板量 | 定义与展示条件 |
| --- | --- |
| 复杂档疑似过派 / 简单档疑似漏派 | 分别为 FP/(TP+FP)、FN/(TN+FN)，回答“已经派到这个档的任务中，有多少值得改派”。展示自动参考来源、有效样本与 unknown。 |
| 估计总误判率 / 复杂漏判率 | 从加权四格求 (FP+FN)/(TP+FN+FP+TN)、FN/(TP+FN)。过派在参考简单任务中的比例为 FP/(TN+FP)。原始分类器与最终执行档另出视图，守卫覆盖、弃判和升级可追溯。 |
| 回判覆盖与成本 | 各层列出 eligible、selected、completed、decisive、uncertain、失败/预算跳过、评估延迟、影子请求/费用、实际高能力调用占比。按 decision 时间归入 UTC 窗口，并标当前数据水位。 |
| 有证据的质量差异 | 分开报告自动夹具的关键缺陷召回/误报，以及生产配对样本中“复杂链新增且机器验证成功的缺陷数/可比较任务数”。也记录简单链独有缺陷、双方均漏、双方均达标和无法验证。未穷举缺陷的线上任务只报可验证的差异，不推算绝对召回。 |
| 成本收益 | 在同一留出集对照全简单、全复杂和实际路由的每任务总价、强模型调用占比、p50/p95 与质量差距恢复比例；令 Q 为固定夹具的缺陷召回，报告 (Qroute−Qsimple)/(Qcomplex−Qsimple)，基线差 ≤0 时省略。 |

在窗口内的每个有代表性层 $h$，记录总任务数 $N_h$、哈希伯努利抽中数 $n_h$（入样概率 $p_h$）、明确回判数 $m_h$、目标格命中数 $c_h$ 及未知数 $u_h = n_h - m_h$。在给定已实现样本量 $n_h > 0$ 且 $u_h = 0$ 的条件下，抽中子集在有限总体 $N_h$ 个大小为 $n_h$ 的子集中等概分布，用 $\hat{K}_h = N_h \cdot c_h / n_h$ 估计层内该格总数（$p_h = 1$ 直接取观测值，方差为 0）；概率改变时拆层，跨 workspace 先加估计四格再求比率。单层区间在给定 $(N_h, n_h)$ 下对超几何分布精确反演（大样本合并多层的方差传播带有限总体修正因子 $(1 - n_h / N_h)$，多层联合区间使用 Bonferroni/Šidák 覆盖修正）。区间仅描述抽样不确定性，模型偏差单独用校准数据展示。分母为零显示 null。

每个初派档另算 Kish 有效样本量 $(\sum w)^2 / \sum (w^2)$，其中明确回判样本权重 $w = N_h / n_h$。只在无漏采层、各抽中层 $u_h = 0$ 且有流量的初派档有效样本量分别达到 `min_effective_samples_per_tier` 时公布总体点估计；某档无流量时仅对有流量的档检查。稀疏 workspace 显示分子、分母与区间，仍可参与满足条件的全局汇总。

若 $p_h = 0$、$n_h = 0$、预算使后半天系统性漏评、或 $u_h > 0$，不用已完成样本冒充整层。面板保留已判样本分歧率、缺失率和 Manski 部分识别区间：对 $n_h > 0$ 的层分别对 $c_h$ 取超几何下界、对 $c_h + u_h$ 取超几何上界形成层贡献上下界；对 $n_h = 0$ 的未覆盖层贡献区间为 $[0, N_h]$（对全局总误判率的贡献宽度为 $N_h / N$）。带有选择偏差的告警样本只在诊断页显示。全局与 workspace 均展示这项限制。

Q1 的隔离数值探针用超几何分布的两侧尾概率反演整数边界。标准样例的总体点估计为 6%，95% 区间为 2.6%–15.3%。简单档 4 条抽中回判未知时，省略点估计，区间扩为 2.6%–25.5%。简单档完全未抽查时，保留 2%–82% 的部分识别区间。探针另外枚举总体大小 1–20 的 3,080 个参数组合，每组覆盖率至少为 95%。数据来自固定样例，接入正式采样和回判数据归 O02。日志见 `build/logs/review-refactor-a06/dispatch/routing-interval-probe.log`。[有限总体的精确区间研究](https://corescholar.libraries.wright.edu/math/299/)

**自动校准。** 用跨仓库/时间留出的已知机制样例校验回判器，包括纯注释、单值权限变更、跨模块状态、浅层可见/执行后才能发现的风险、无缺陷但需深入检查。构造机制与可重复断言生成预期，另外按现有 eval 的 expectedProblems 评估交付质量。版本升级重跑相同留出集，分别报告参考回判的过派/漏派偏差。可选地从两档**一致与不一致**样本中随机抽极少量，在独立会话用另一模型链只看固定证据给第二意见；分歧继续单列。该检查需要独立预算，不能把双模型一致换算成绝对准确率。业务规则或模型版本变化后按版本分开观测。

`aicr eval --eval-dir <夹具目录> --routing-captures <采集文件>` 可以断网对照留出夹具。夹具的 `routing` 字段记录预先确定的工作区、所需档位和可重放性。结果需带相同的输入指纹与 rubric 版本。报告分别列出初派及参考回判四格、未知和覆盖，质量仅比较三路都有可验证结果且强弱链实际模型不同的样例。仅跑结构校验时再加 `--validate-only`。线上影子执行与按策略生成采集文件仍按 O02.2–O02.3 和 A07 验收。

给回判模型的 rubric 只列任务复杂度条件，派发档位由宿主保存。线上将模型回判作为估计信号。留出样本用可执行断言校准，并单列意见一致与真实通过的结果。模型裁判研究记录了位置、详略和自我偏好。程序化 grader 可对固定任务条件独立验算。[裁判偏差研究](https://proceedings.neurips.cc/paper_files/paper/2023/file/91f18a1287b398d378ef22505bf41832-Paper-Datasets_and_Benchmarks.pdf) · [Agent 评估方法](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)

全局与 workspace 通过文件或控制台配置 `review.routing.evaluation`。启用分层选路后，质量评估默认开启，两档主评估的 `sample_rate` 默认 `1`（100%）。设置为 `0.25` 即抽取 25%。初派简单档可通过 `simple_shadow_rate` 覆盖，复杂档反向对照的独立抽样比例仍默认 `0`。

```yaml
review:
  routing:
    evaluation:
      enabled: true
      sample_rate: 0.25
      complex_simple_replay_rate: 0.01
      shadow_daily_budget_usd: 0
      shadow_max_concurrency: 1
```

`min_effective_samples_per_tier` 默认 30，用于限制点估计的显示。`shadow_daily_budget_usd` 是每个 workspace 的 UTC 日预算，两个对照方向共用。设为零时仍统计内联结果，选中的后台对照记录预算原因。`shadow_max_concurrency` 在共用业务数据库的副本间限制 workspace 内的并发数，默认 1。

固定版本 Git Webhook 与正式机器 API 评审的后台对照使用初派配置中的链。简单档抽查使用 `complex_model_chain`，复杂档对照使用 `simple_model_chain`。机器 API 队列只额外保存请求 ID，通过持久请求加载 Git、SVN、经典 P4 或 P4 stream 的固定目标。每次取源和模型调用之前复核主体与工作区授权，撤销前已发出的请求照常入账。活跃作业保留其数据库配置快照，纯文件配置按原文件身份重放。API `dry_run` 不排队；原记录或固定源过期时记录未知。执行使用独立 Pi 会话，缺少合规终态时按未知结算。正式报告独立发布。独立审计链、长任务和其他入口的影子执行由后续批次补齐。冷启动和预算调整遵守[配置管理契约](review-managed-config.md)。

简单档影子标签可进入主四格，复杂档反向对照作为独立记录。管理接口的 `referenceJobs` 按方向提供排队总数、终态数、已知费用和待结算或未知费用的作业数。用量关联单独的 Pi 请求账本，评估轮次与费用独立于正式评审汇总。

Prometheus 和 OTLP 的 routing 家族使用同一决策时间窗导出参考作业。指标
`aicr_routing_reference_jobs` 按 `direction` 和 `status` 给出总入队数、终态数以及费用未确认的作业数，
`aicr_routing_reference_cost_microdollars` 给出已知费用，单位为百万分之一美元。匿名抓取只提供全局汇总，
工作区标签由对应出口的允许列表控制。两种出口均排除请求 ID、路径及回判正文。

## 存储与管理面板

1. 在 `packages/store` 为 SQLite/PostgreSQL 增加采集事件或有唯一回执的分钟增量（source_id、event_id）、容量采样（root_id、时间）、决策、标签历史及按 workspace/时间聚合的计数与直方图桶。写入批处理、有限队列、幂等 upsert；查询按 namespace、binding、UTC 时间建索引。只保存归因所需的有限枚举与数值，排除搜索串、路径、diff、prompt 和密钥。复核证据按已有 run 访问边界引用。
2. 自动回判和验证结果以 decision_id、评估版本、评估阶段及有序事件 ID 写入；迟到、重试或校准回放按版本重算原决策时间桶。保留抽样记录、来源（inline/shadow/reverse_shadow/audit/fixture）、模型与 rubric、证据引用、有效性、缺失原因，禁止一次决策因收到第二意见而多占一格。搜索事件迟到使用原事件时间；容量取每根最近有效观测再求和。
3. 在 admin 面板新增“代码搜索”“选路质量”。共用时间范围、workspace（定义/实际绑定）、策略与评估版本筛选，默认近 24 小时全局。搜索页分列快照命中/miss、结果匹配、计划覆盖、耗时/错误及缓存容量。选路页并排显示“模型估计误派”和“可验证的质量差异”，支持按四格下钻到抽样概率、派发/回判档、证据、实际模型、费用及未知原因。显示原始样本、加权估计、区间、评估预算和水位。两页支持无数据、延迟、存储不可用。
4. 拟新增 `GET /api/admin/stats/search`、`GET /api/admin/stats/routing`；选路接口返回 scope/window、raw_counts、estimated_counts、eligible/selected/decisive、unknown_by_reason、区间与机器验证结果。新增只读的分页决策明细，复用 `observability-api.ts` 的 admin 认证和 503 语义。面板通过配置页编辑采样和预算，评审流水线自动产出全部判定。

`GET /api/admin/stats/search` 使用管理员会话。默认返回当前进程启动后的计数和最近一次本地容量采样。带 `mode=window` 或传入 `from`、`to`、`workspace` 时查询业务库，默认近 24 小时，单请求至多 31 天，窗口包含起点并排除终点，时间使用 UTC ISO 8601。窗口响应给出原始分子分母、结果和直方图分位值、最后事件时间、保留边界与 `best_effort` 标记。控制台的工作区筛选支持输入绑定 ID；全局窗口最多建议 200 个已有记录的绑定。

SQLite 和 PostgreSQL 以 namespace 与事件 ID 去重，同一业务库汇总多个写入者。入队上限 2,048 条，一次写入至多 128 条。热路径不等待遥测持久化。`aicr_tgrep_observation_*` 报告本进程待发送、明确丢弃、可能已提交以及写入失败。SQLite 遥测在独立的零锁等待连接上完成并立即释放。PostgreSQL 使用独立的有界连接池。优雅关闭尝试排空已入队观测。无持久库时进程视图仍可用，窗口视图返回 503。`observability.review_metrics.retention_days` 支持文件或控制台，默认 30 天，范围 1–365。查询立即遵守当前保留期，旧记录随启动和每小时缓存维护分批清理。

Admin **Code search** 展示快照命中率、查询匹配率、计划覆盖率与候选占比。进程视图中的缓存容量按去重后的逻辑字节展示，并标明采样时间及完整性。窗口视图附当前已登记缓存根的容量，支持按工作区筛选。缓存根的标识随目录保留，同一根在同一 namespace 通过带期限的持有记录提交一份盘点。较新的部分样本保留此前完整容量，页面分别显示未完成、过期及超过根数上限的状态。耗时分位值使用直方图桶上界。

窗口 API 及共享导出同时提供增量准备、校验阶段、隔离和正常退出的有限枚举。Admin 展示增量覆盖率、成功率、准入检出占比及其分母。样本数为零时显示无数据。独立全扫描抽检仍是试点验收项。[增量索引验收](tgrep-incremental-index.md#指标与验收)
`packages/server/scripts/evaluate-tgrep-strategy.mjs` 另提供同 revision、同查询的受控 A/B 报告。自回归作业合并有界报告并按确定性阈值形成候选开启或回退证据，不把自然流量中的不同 revision 当成可直接比较样本，也不自动修改全局默认开关。
定义待实现的增量构建覆盖率、异常失效检出占比、故障注入拦截率和独立全扫描抽检，
并记录跨版本耗时及回收计数的口径。

Admin 客户端从浏览器语言列表选择界面语言，手动偏好保存在当前浏览器。添加界面文案时同步维护
`packages/server/src/dashboard/client/i18n.js` 的词条，并保留插值参数。配置字段路径、策略名和统计 API 中的枚举是协议数据，界面按需翻译其显示标签。

排查 **Routing quality** 无样本时，先核对所选时间窗口、工作区生效的 `review.routing.evaluation.enabled`，
以及决策记录里的 `evaluation.decisionId`。选路和 v2 规划活动本身只说明执行了策略。
有符合条件的决策后，再按抽样率、参考评估结果及两档有效样本数定位误派率缺失。点估计不可用时，面板分别展示两档有效样本量与门槛、未知原因及已判样本分歧率；未知结果不进入总体点估计，但会展宽部分识别区间。区间标签同时标明抽样与部分识别含义，避免把宽区间误读为已完成的精度估计。

复验回判修复时，以切换时间拆分选路决策窗口。`missing` 表示没有收到回判，`invalid` 表示收到的字段未通过结构校验，两者都保留为历史未知。`uncertain` 是模型明确弃判。核对分类阶段的 `incomplete` 后再评估简单档覆盖，抽样率达 100% 也只会抽取初派到该档的样本。

Admin 按工作区和时间窗口展示分类输入不完整的决策总数和各原因的决策数，即使关闭抽样也可查询。相同原因在一条决策里只计一次，多原因的决策可以计入多个分组。原因包括输入差异不可用（`diff_unavailable`）、缺少文件差异（`missing_file`）、文件超限（`file_limit`）、输入预算不足（`input_budget`）、变更块截断（`incomplete_hunk`）和没有可用证据（`empty_evidence`）。未保存原因的历史决策计为 `unrecorded`。原因枚举及产生条件见[分类器](../../packages/server/src/review-task-classifier.ts)。

窗口视图的 `capacityHistory` 按 UTC 小时显示容量。每小时、每根最多使用一份完整盘点，另计最后一次未完成的样本。

共用物理缓存根的进程需要使用同一业务数据库和 namespace。评审在用的快照持有独立读租约，清理等最后一份租约释放或到期后再回收。进程视图的活动租约计数针对当前进程，窗口视图仍按缓存根去重。
只汇总已经完整采样的根，无完整样本时字节值为空。小时视图与搜索活动使用同一保留期和工作区筛选。
超过查询上限时标记截断。持久小时记录与当前盘点在同一次已持有租约的事务中保存。

当前 `GET /api/admin/stats/routing` 以管理员会话鉴权，查询参数为 `from`、`to` 和可选 `workspace`，时间使用 UTC ISO 8601，包含起点，排除终点。默认近 24 小时，单请求至多查询 31 天。响应包括 `rawCounts`、`estimatedCounts`、`unknownByReason`、`misrouteInterval`、有效样本数及最近决策时间。聚合保留策略与抽样版本分层，不返回源码证据和模型原文。管理页提供全局及 workspace 筛选。逐决策明细及机器验证结果仍待接入。

`strategyUsage` 按工作区、用途和当时保存的名称计数。评审选路统计已落库的选路决定，任务规划统计已接收的 v2 任务。两者使用同一查询窗口，在抽样关闭时仍可查询。旧记录缺少名称时显示为未记录。同名策略在计数中可合并，选路质量估算继续按策略指纹分层。名称在管理页和认证接口可见。

## 本地指标缓存

选路质量与代码搜索默认使用部署的业务库。单机及同宿主多进程部署可复用数据卷中的 SQLite WAL 数据库，跨宿主多副本使用共享 PostgreSQL。034 迁移增加持久汇总，Admin、Prometheus 和 OTLP 共用业务库时间窗。Prometheus 和 OTLP 可独立启用，导出失败仍可在 Admin 查询。选路决策、影子作业、搜索观测和容量记录是原始来源。[SQLite WAL 的宿主限制](https://sqlite.org/wal.html#overview)

| 面板指标 | 本地记录和汇总方式 |
| --- | --- |
| 选路策略使用、初判与宿主覆盖、初派和升级 | 决策记录保存工作区、任务类别、策略及采样版本、分类原因、初派与后续档位。按决策 UTC 时间聚合计数。没有参考结果的运行仍计入策略使用。 |
| 初派和参考四格、有效样本、误派分歧与区间 | 保存抽样前总体、是否抽中和概率、参考来源、rubric、结果和未知原因。滚动查询按工作区、任务类、策略、初派档、采样版本和概率合并原始计数，再计算点估计、区间和有效样本量。保留无覆盖层和分母为零的空值。 |
| 参考作业、已知费用及预算 | 按决策和参考方向保留作业状态、结束时间和已结算费用，以整数微美元汇总。作业统计归入原决策窗，UTC 日预算按预留和结算账本查询。未确认费用单列，费用迟到后回补原时间桶。 |
| 搜索快照及构建、查询结果、错误、取消、超时和截断 | 复用搜索观测事件，按工作区、事件类型、固定结果码和 UTC 分钟计数。快照命中以命中加未命中为分母，查询有结果以有结果加空结果为分母。绕过及失败单列。 |
| 搜索计划、候选占比、耗时和增量策略 | 保留索引、扫描、混合、未知计划计数，以及候选文件和总文件数的总和。等待、构建和查询分别累加版本化直方图桶，用合并后桶重算 p50/p95。增量覆盖、校验、回退、失效和退出状态使用现有固定枚举，单列受控 A/B 的样本版本与边界。 |
| 搜索容量、缓存占用与租约 | 容量按物理缓存根及 UTC 小时取最后一份完整盘点，保留新近的不完整或过期标志。逻辑字节分 checkout、索引及残留，跨工作区按共享根去重。实时租约显示本进程值。 |
| 数据覆盖与采集健康 | 保存最后事件时间、保留起点、合并水位，以及队列丢弃、写入失败、各缓存根盘点完整性。界面区分无流量、数据未到和采集降级。 |

完整的 UTC 小时读取小时桶。近 48 小时的窗口边缘可读取完整的分钟桶，剩余边缘查原始记录。小时桶按 `observability.review_metrics.retention_days` 保留，默认 30 天。查询首次缺桶时按范围成批聚合并回填，服务重启可复用已保存的桶。搜索事件和决策变更在写入事务中使原桶失效。影子回判和费用用原决策时间，即使结算发生在另一小时。回填时核对桶修订，避免并发写回已经过期的统计。

桶保留分子、分母、统计维度和延迟分布。从桶合并计数后重新计算比例、区间和分位数。缓存不可用、格式不匹配或超过查询上限时读取原始记录。选路原始记录仍按 `storage.retention.recent_runs.max_age_months` 清理。容量继续用每根最后一次完整的小时盘点。

查询耗时分位数时使用同一桶版本的计数。桶边界改变后按版本查询或从原始记录重建，保留分位数的桶误差。[Prometheus 直方图的聚合约束](https://prometheus.io/docs/practices/histograms/#quantiles)

## Prometheus 与 OTLP Metrics

全局业务配置如下。两个指标族可独立选择，共享导出默认关闭，面板直接查询本地数据。文件和管理台遵循[文件与 DB 同源契约](review-managed-config.md)。OTLP/HTTP Protobuf 可直接连接 Collector 或兼容平台。管理台提供当前导出状态及连接测试。

```yaml
observability:
  review_metrics:
    retention_days: 30
    cache_scan_interval_seconds: 300
    routing_window_hours: 24
    query_plan_sample_rate: 0.05
    prometheus:
      enabled: true
      families: [tgrep, routing]
      workspace_labels: false
      workspace_allowlist: [payments]
    otlp:
      enabled: true
      protocol: http/protobuf
      endpoint: https://collector.example.org/v1/metrics
      headers:
        Authorization: { env: AICR_METRICS_AUTH }
      families: [tgrep, routing]
      interval_seconds: 60
      timeout_seconds: 10
      workspace_allowlist: [payments]
```

`/metrics` 保留已有评审与搜索进程序列。启用 Prometheus 共享导出后，该路径增加全局业务 gauge。`/api/admin/metrics/review` 需要管理 Bearer，可按 `workspace_labels` 和最多 16 个精确 ID 的允许名单增加工作区数据。共享 gauge 以单个服务级抓取目标采集。每个进程的 OTLP 序列带实例 ID。业务导出复用锁定的 OpenTelemetry 指标数据类型与 Protobuf 序列化器，和现有 Trace 配置独立。

每个 OTLP header 可以使用 `{ env: VARIABLE }`，也可以使用 `{ value: LITERAL, bound_endpoint: URL }`。环境授权绑定规范化的完整接收地址，固定值由现有密钥封存并绑定接收地址及 header 名。数据库 header 映射整体代替文件中的映射，显式空映射会清空继承头。轮换目的地时，在同一变更集中替换旧 header 或清空映射。OTLP 只接受 HTTPS 或回环 HTTP，禁止重定向。管理端 `POST /api/admin/stats/metrics-export/test` 仅向生效地址发送一个诊断 gauge，限制每个实例 10 秒一次。状态响应不包含 header 和接收地址。

两个出口均支持 `families` 和 `workspace_allowlist`。全局与工作区使用不同 scope。选路滚动窗口默认 24 小时，由 `routing_window_hours` 控制。导出初派档和回判档的原始四格、加权估计、各初派档的 eligible/selected/decisive/unknown 及误判区间。样本不足时省略点估计并保留分母。`aicr_routing_classifier_incomplete` 计分类输入不完整的决策总数，`aicr_routing_classifier_incomplete_by_reason` 按固定的 `reason` 标签分组。搜索活动定窗为最近 24 小时，共享 gauge 输出快照、构建和查询的原始计数以及可识别的延迟分位上界。机器验证差异及费用等细分数据待 O02 提供持久来源后接入。OTLP 使用相同语义与单位。

搜索计数用单调 counter，耗时用 histogram，容量和选路滚动窗口用 gauge。接收端可用四格和分母重算比率。OTLP 用数据库时钟为每个 namespace 争用共享聚合发布时隙，各进程可独立发送带实例 ID 的进程采样。推送只保留当前一次发送，超时后按调度周期重新采样，遵守 `Retry-After`，暂时故障退避并加抖动。热更新会取消旧发送，并在下一次发送前重新核对生效配置。失败与部分拒绝显示在状态接口和管理台。本地评审和持久记录独立于导出进程，接收端需要容忍重复或缺漏。

## 验收样例

| 编号 | 夹具及预期结果 |
| --- | --- |
| S1 | 真实 Git 固定版 tgrep：冷构建、热复用、同 revision 过期重建，另加 disabled。得到 H=1、M=2、bypass=1，命中率 1/3。构建失败保留 miss，同时增加 build failure；并发两个 prepare 不双建。 |
| S2 | 在已有索引上查询有结果、无结果、超时和强制扫描；执行 max_results 截断。验证无结果也可命中索引，unknown plan 不冒充扫描；相同 MCP/query_id 重放一次。采样前后给模型返回同样文本。 |
| S3 | 用已知长度文件、host/sandbox 硬链接、复制回退、持有 lease 的旧代、清理失败/完成分别盘点。重启重建 gauge，多副本共享根只算一次。 |
| Q1 | 800 条初派简单，5% 抽中 40 条，2 条回判复杂；200 条初派复杂全取，20 条回判简单。简单档疑似漏派为 2/40=5%，复杂档疑似过派为 20/200=10%。估计全局 (800×2/40+20)/1000=6%，不能用原始 22/240。估计 FN=40、TP=180，相对参考复杂任务的漏判率为 40/220≈18.2%。若两批属不同 workspace，各页显示本域 5% 和 10%，全局仍为 6%。 |
| Q2 | 初判 simple 被守卫提升，或正式简单链自然升级。核对分类器/初派/最终三个视图，未抽中的自然升级只进诊断；模型引用无效、弃判、影子超预算、p=0、重启晚到和配额中途耗尽分别测。无覆盖层禁止总体点估计；评估终态重放不重复计费/聚合，也不重复发布。 |
| Q3 | 对构造机制已知的简单/复杂夹具自动校准，再对固定源运行强弱两链，匹配可执行断言。加入“很复杂但没有缺陷”“意见相反但都找不到证据”和长任务不可重放样本；分别统计模型分歧、夹具错误及不可验证。再抽初派复杂样本运行简单链，断言覆盖回判同意/不同意、简单链满足契约、简单链未通过和无可用断言；四格总数不变。按版本复现放行报告。 |
| E1 | 浏览器切换全局/两个 workspace/空区间，下钻自动回判证据、样本权重、未知原因及机器验证结果；与 SQL 夹具核对原始四格、估计值、分母、窗口、缓存水位。无认证拒绝，无 store 显示不可用。 |
| E2 | 从文件、控制台各启用一次。抓取 Prometheus，向本地 OTLP Collector 的测试接收端推送，核对 metric name、unit、type、维度、四格、直方图与面板原始计数。用同一个已结算的影子样本核对两种出口和 Admin 的方向、作业数量、费用及允许的工作区标签。 |
| E3 | exporter 遇到 401、429、断线、慢接收、证书错误；轮换密钥和接收地址、重启/切主、达到基数上限。评审完成，本地记录仍可查，外发目标和队列有界，失败可见且无原始查询/密钥。 |
