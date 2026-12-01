# 代码搜索与分层选路的可观测性

本设计用于[执行计划](../../Plan.md) O01–O03、A07。以下指标、管理接口及导出配置均待实施。管理者应能分辨一次搜索为何变慢、缓存占用了多少空间，以及简单链是否漏接了需要复杂评审的任务。

## 当前可采数据

| 所有者 | 代码已经掌握的信息 | 当前缺口 |
| --- | --- | --- |
| `packages/server/src/tgrep-index.ts` | `prepare` 在缓存根内串行检查 `findSnapshot`，按 source identity、revision、TTL 及磁盘文件选择复用或 `buildSnapshot`。查找结果、构建和等待耗时，以及清理任务的合并容量采样，均已作为进程级指标暴露。 | 容量时序、跨副本持有者和按工作区的持久统计仍待接入。 |
| `packages/mcp-output/src/search-code.ts` | `executeTgrepSearch` 同时服务宿主和 MCP；能识别有/无结果、超时、启动失败、退出、截断，默认最多 50 条，全局最多 200 条或 64 KiB。 | 返回值是展示文本；常规 argv 无 `--stats`，stderr 被忽略。快照 ready 不能证明这一次查询用了磁盘索引，也无法由旧数据准确回填。 |
| `packages/server/src/metrics.ts`、`observability-api.ts`、`packages/core/src/observability.ts` | 已有 Prometheus `/metrics` 的评审计数/耗时、受 admin 认证的业务统计 API 和 OTLP trace exporter。 | 需要搜索和路由指标 instrument、可按 workspace 查询的持久聚合，以及可从控制台配置的 metrics exporter。 |

取证基线为镜像钉住的 tgrep v1.2.7。上游 CLI 可给出 query plan、raw candidates、筛选后 candidates 和 total；性能统计可能随输出模式而变。只在有已验证诊断的查询上计算索引使用率和候选比例，记录采集覆盖。选取指标的上游依据见[研究记录](sources/builtin-agent.md#指标与评估研究)。

进程内 `aicr.search_code` 已在进程终结点记录一次结果和耗时，并支持测试选择收集最多 8 KiB 的 `--stats` 诊断。工具文本沿用原输出。管理端的采样配置、独立 MCP 进程的事件回传和持久统计仍归 O01–O03。

## 搜索指标

| 指标族（拟定 Prometheus 名称） | 事件和统计口径 |
| --- | --- |
| `aicr_tgrep_snapshot_lookups_total{outcome}` | 每次符合条件且执行查找的 prepare 一次。已有有效快照为 hit；查完需构建为 miss，即便构建随后失败也只计一次 miss；查找本身异常为 error。命中率 H/(H+M)，miss 率 M/(H+M)。关闭、不支持的 VCS、dry run、查前取消另计 bypass。并发等待后复用成品算 hit，另记等待时长。 |
| `aicr_tgrep_queries_total{outcome}` | 每次受管工具查询一个终结事件，outcome 为 matched/empty/timeout/error/cancelled，另记 truncated 标志。实际交付至少一条匹配的截断查询计 matched；只有截断字节且无法判定时计 unknown。结果匹配率 = matched/(matched+empty)，显示错误与截断数；空结果可来自已命中的索引。 |
| `aicr_tgrep_query_plans_total{plan}` | 仅采样受管查询，按 v1.2.7 `stderr` 的 `Query plan:` 行精确映射：`MatchAll (full scan)` 映射 `scan`；含 `MatchAll` 子支的 `OR(...)` 映射 `mixed`；其余 `AND(...)`/`OR(...)` 映射 `indexed`（若 `raw == total` 出现 `(no index narrowing)` 则同时单列零缩窄计数，不谎报为无索引扫描）；无索引路径、提前 `SIGKILL` 截断或字段缺失记 `unknown`。纯索引占比 = indexed/(indexed+scan+mixed)，同时展示已知计划覆盖率、零缩窄比例和采样率。候选文件比例按同批有效诊断的 Σcandidates/Σtotal 计算。shell 任意运行的 rg/tgrep 只在有受管调用证据时计数。 |
| `aicr_tgrep_query_duration_seconds`、`aicr_tgrep_build_duration_seconds` | 直方图给出 p50/p95，按查询结果或构建成功/失败分组。单列 build、降级、实际 fallback 调用、eviction、等待和截断次数。收到“建议用 rg”的提示仅计降级；确实调用回退工具才记 fallback。 |
| `aicr_tgrep_cache_bytes`、`aicr_tgrep_snapshots`、`aicr_tgrep_active_leases` | gauge 显示 checkout、索引数据与元数据、构建中/残留空间；同时显示 ready 快照数、当前租约数、最近采样时刻。完整样本为 `aicr_tgrep_cache_inventory_complete=1`；达到条目上限或超时的部分样本为 `0`，字节使用 `accounting="logical_unique_partial"`，快照使用 `accounting="partial"`，不得冒充完整容量。容量曲线取当前值/窗口峰值；计数才用时间窗口增量。 |

容量盘点用文件系统实际分配块（支持时）与唯一文件身份去重，hard link 的 host/sandbox postings 只占一次；真实复制计两份。按确定顺序把共享文件归属一个类别。无可靠块数或稳定 file ID 的平台报告 logical bytes/估算标记，物理占用显示不可用。盘点只走 AICR 管理的缓存根，不跟随符号链接，限制并发和耗时，按周期及构建/清理后更新。上报扫描中、权限错误、已释放、最后成功时间，缺数据不能显示为零。每个独立存储卷/根一个采集者；多个副本共享同一卷按稳定 volume/root 身份选主，同一数据只汇总一次。不同节点本地副本的磁盘用量分别计入集群。

埋点在查找分支、构建完成、lease/release、sweep 和 query 的唯一 finish 处。为查询增加内部结构化观测回调，保持给模型的工具文本原样；只在实际执行宿主或 MCP 子进程之一产生 query_id。MCP 用受管事件帧交回宿主，不写进工具响应。采样开启时才把 `search-code.ts` 的 `stderr` 设为有字节上限（如 8 KiB）的管道并传 `--stats`；由于 `tgrep` 仅在 `flush_before_stats` 后写出 `Query plan:`，达到 `maxResults` 或 `MAX_OUTPUT_BYTES` 触发 `SIGKILL` 的截断查询必然缺少尾部统计行，统一记 `plan=unknown`，禁止为补采计划二次执行用户查询。镜像升级 `TGREP_VERSION`（如 v1.2.8+）前必须复跑 stderr 解析回归夹具。生产采样前比较开关两种模式的输出、计时开销和候选数。记录 collector 自身的丢弃数和队列积压。

## 选路质量

每个评审或长任务步骤的首次派发是一条决策，使用稳定 decision_id 去重。保存分类器原始 tier（含 uncertain/失败）、守卫后的初派档、最终执行档、升级原因、任务类型、实际 workspace binding、模型组、策略/模板版本和时间。模型链内故障切换、恢复及相同输入的重放沿用该决策；真正的新步骤独立计。运营默认评价**初派档**；另提供分类器视图（uncertain/失败显示弃判率）和最终档视图，以便区分分类失误、守卫纠正及后续升级。路由关闭或准入即 skip 的任务另计。

### 自动回判与抽样

| 首次实际派发 | 自动取证 | 观测解释 |
| --- | --- | --- |
| 复杂档 | 评估启用时覆盖全部初派复杂的任务（p=1）。让实际执行的复杂模型在最后一个有效结果中附带回判，同次响应完成。 | 回判 simple 表示疑似过度派发。记录母数、有效回判数及缺失原因。没有双档执行证据时，便宜模型能否交付仍未知。 |
| 简单档 | 在得知简单模型结果前，以固定概率抽取（建议试点 5%）。正式任务正常执行，异步启动同一 workspace 的复杂链做隔离评审，使用同一回判规则。 | 回判 complex 表示疑似漏派。抽中的两个结果还能用于核实廉价链是否漏掉缺陷。自然升级、投诉、超时等定向诊断另计。 |

**回判输出。** 对正式复杂评审与影子复杂评审使用同版本 rubric，询问“要可靠地完成这项任务，最低需要哪一档？请给出可核对的依据”。对长程任务以同一入场目标、步骤和成功条件为单位。返回 `routing_assessment: {required_tier, signals, evidence_refs, visibility}`。tier 限 simple/complex/uncertain，signals 沿用分类器枚举；最多三条引用指向固定 revision 的代码/调用关系或本任务已验证的步骤。visibility 区分初派材料已见、执行后才可见和证据不足。复杂度依据是完成核验需要的工作；无发现、耗时或模型自报信心均不能单独确定档位。宿主校验 schema、引用归属与证据可解析性，不能判定时记 unknown。初始材料不足但后续才发现的风险计入初派适配度，在分类器诊断中单列，避免误归因为初判忽略了已知信息。

**交付边界。** 在内置 worker 的终态工具封装给 `publish_summary`、`skip` 增加可选的内部字段，长任务在阶段终态携带。宿主先取出 assessment，再按原契约处理正式结果；模型缺填或给出非法回判只影响观测，不为补标签强加一轮模型调用，也不阻塞发布。供应商上报的整次用量归正式请求。若需拆看回判开销，可按实际 tokenizer 估算回判字段的 token 并注明来源；禁止将估算再次计费。影子 worker 用固定的原始输入、配置/权限、模型链及源版本，隐藏路由理由、档名、简单模型结论和他方评分；用本地 collector 实现同形工具，隔离写操作、外部发布、通知及自动派生生产任务。各链可自行读取同一授权源。对不可安全回放的有副作用长任务只允许只读评估并标记能力差异，其交付质量保持未知。正式复杂模型知道自己的执行过程，可能倾向为自己的工作量辩护；这一来源须可单独筛选。[模型裁判研究](sources/builtin-agent.md#指标与评估研究)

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

**自动校准。** 用跨仓库/时间留出的已知机制样例校验回判器，包括纯注释、单值权限变更、跨模块状态、浅层可见/执行后才能发现的风险、无缺陷但需深入检查。构造机制与可重复断言生成预期，另外按现有 eval 的 expectedProblems 评估交付质量。版本升级重跑相同留出集，分别报告参考回判的过派/漏派偏差。可选地从两档**一致与不一致**样本中随机抽极少量，在独立会话用另一模型链只看固定证据给第二意见；分歧继续单列。该检查需要独立预算，不能把双模型一致换算成绝对准确率。业务规则或模型版本变化后按版本分开观测。

全局与 workspace 通过文件或控制台配置 `review.routing.evaluation`。以下为开启影子抽查的试点示例；部署缺省 `enabled: false`、额外评估预算为零。启用后复杂档同响应回判全量覆盖，简单档比例可设 0–1。预算为零时仍可统计已有的内联回判，面板显示简单档覆盖缺口。

```yaml
review:
  routing:
    evaluation:
      enabled: true
      simple_shadow_rate: 0.05
      complex_simple_replay_rate: 0.01
      shadow_daily_budget_usd: 5
      shadow_max_concurrency: 1
      min_effective_samples_per_tier: 30
```

简单档抽查默认使用初派时固定的 `complex_model_chain`，复杂档对照使用 `simple_model_chain`，均遵循 `long_task` 覆盖。`complex_simple_replay_rate` 缺省为 0，示例的 1% 供试点选择。若另配 `audit_model_chain` 和 `audit_sample_rate`，校验组名并在评估日预算内预留；缺省 audit_sample_rate=0。来源分布和两次回判结果分别保存。冷启动与预算调整均遵守[配置管理契约](review-managed-config.md)。

## 存储与管理面板

1. 在 `packages/store` 为 SQLite/PostgreSQL 增加采集事件或有唯一回执的分钟增量（source_id、event_id）、容量采样（root_id、时间）、决策、标签历史及按 workspace/时间聚合的计数与直方图桶。写入批处理、有限队列、幂等 upsert；查询按 namespace、binding、UTC 时间建索引。只保存归因所需的有限枚举与数值，排除搜索串、路径、diff、prompt 和密钥。复核证据按已有 run 访问边界引用。
2. 自动回判和验证结果以 decision_id、评估版本、评估阶段及有序事件 ID 写入；迟到、重试或校准回放按版本重算原决策时间桶。保留抽样记录、来源（inline/shadow/reverse_shadow/audit/fixture）、模型与 rubric、证据引用、有效性、缺失原因，禁止一次决策因收到第二意见而多占一格。搜索事件迟到使用原事件时间；容量取每根最近有效观测再求和。
3. 在 admin 面板新增“代码搜索”“选路质量”。共用时间范围、workspace（定义/实际绑定）、策略与评估版本筛选，默认近 24 小时全局。搜索页分列快照命中/miss、结果匹配、计划覆盖、耗时/错误及缓存容量。选路页并排显示“模型估计误派”和“可验证的质量差异”，支持按四格下钻到抽样概率、派发/回判档、证据、实际模型、费用及未知原因。显示原始样本、加权估计、区间、评估预算和水位。两页支持无数据、延迟、存储不可用。
4. 拟新增 `GET /api/admin/stats/search`、`GET /api/admin/stats/routing`；选路接口返回 scope/window、raw_counts、estimated_counts、eligible/selected/decisive、unknown_by_reason、区间与机器验证结果。新增只读的分页决策明细，复用 `observability-api.ts` 的 admin 认证和 503 语义。面板通过配置页编辑采样和预算，评审流水线自动产出全部判定。

## Prometheus 与 OTLP Metrics

全局业务配置草案如下，两个指标族可独立选择；导出默认关闭，面板直接查询本地数据。沿用[文件与 DB 同源契约](review-managed-config.md)，表单提供启用、协议、目标、认证、指标族、维度、采样周期、连接测试及最近成功/失败。OTLP/HTTP 直接接 Collector 或兼容平台；其他后端可由 Collector 转发。

```yaml
observability:
  review_metrics:
    retention_days: 30
    cache_scan_interval_seconds: 300
    query_plan_sample_rate: 0.05
    prometheus:
      enabled: true
      families: [tgrep, routing]
      workspace_labels: false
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

复用 `packages/server/src/metrics.ts` 的无外部依赖文本导出器与 `/metrics` 路由，开关仅控制新增指标族；已有评审序列继续按原契约。默认外部输出仅含 namespace、指标族和有限枚举；workspace 标签显式开启时只导出允许清单内的定义级维度，设最大基数，其他归组或省略，并显示被省略数。绑定级明细留在有权限的管理页。scrape 若启用敏感细分，实施抓取认证或限制在受信监听/反代，管理 Bearer 不作外部接收端凭据。当前 `packages/core` 仅安装 trace 导出包；新增 `@opentelemetry/sdk-metrics` 与 `@opentelemetry/exporter-metrics-otlp-http` 时须同步核对根 manifest 的 `protobufjs` override 与 `pnpm-workspace.yaml` 的 `allowBuilds` 列表（防止 `ERR_PNPM_IGNORED_BUILDS`），推送使用独立 `PeriodicExportingMetricReader`/exporter 与 metrics endpoint，trace 的 env/管线保持独立。配置 header 支持部署授权 env 引用或 console 写入的封存值，端点和授权目的地成对验证。`bootstrap.ts` 的 `needsStore` 在启用搜索/选路指标持久化时同样初始化 `StoreDb`。

两个出口均支持 `families` 和 `workspace_allowlist`；Prometheus 还需显式开启 `workspace_labels`。全局与 workspace 用不同 scope。固定回看窗口（默认 24 小时，由 `routing_window_hours` 控制）分别导出原始 `aicr_routing_assessed_decisions{reference,assigned,source}`、加权 `aicr_routing_estimated_decisions{reference,assigned}`、各层 eligible/selected/decisive/unknown、机器验证的差异和费用。估计不足时省略全局点估计，单列 coverage 与可识别上下界；区分抽样区间和模型校准结果。source 为有界枚举，模型原文/决策 ID 留在受权明细。OTLP 使用相同语义与单位。

搜索计数用 monotonic counter，耗时用 histogram，容量用 gauge。可更正的 TP/FN/FP/TN 按固定回看窗口输出 gauge（配置和面板标明窗口），或在 Collector 用只增的历史事件自行重算；默认使用 gauge，不将负修订报成 counter。导出四格与覆盖分母，由接收端重算比率。多副本对 DB 聚合采用**单个逻辑发布者**与租约，pull 由一个服务级统计端点提供，同一快照多目标抓取不得跨副本求和；进程级本地指标另带实例标识。OTLP 使用有时间戳的累计数据点，超时有界重试/退避，记录失败、丢弃、最后成功与水位；失败只影响导出，不阻塞评审或本地持久统计。热更新验证后切换 exporter、flush/关闭旧实例；凭据撤销停止向旧地址发送。断线/重试不承诺远端 exactly-once。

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
| E2 | 从文件、控制台各启用一次。抓取 Prometheus，向本地 OTLP Collector 的测试接收端推送，核对 metric name、unit、type、维度、四格、直方图与面板原始计数。 |
| E3 | exporter 遇到 401、429、断线、慢接收、证书错误；轮换密钥和接收地址、重启/切主、达到基数上限。评审完成，本地记录仍可查，外发目标和队列有界，失败可见且无原始查询/密钥。 |
