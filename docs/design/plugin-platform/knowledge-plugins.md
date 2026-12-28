# 知识 SDK 与 Wiki、CodeGraph 的实现设计

专项从[固定补丁和经授权的知识](../../../packages/review/src/pipeline/single-model-specialist.ts)查找依据。项目为何作出某项约定可问 LLM Wiki，改动涉及哪些调用方可查 CodeGraph，长会话中已经读过的资料由[会话上下文插件](context-execution.md#billion-context)找回。按每种来源擅长回答的问题设置检查项，再比较实际评审结果。

## 绑定和调用

实例选择见[知识作用域配置](knowledge.md#作用域与实例)，缺口与轮检规则见[遗漏核查规范](knowledge-audit.md)。本文档与[领域端口规范](ports.md)中的类型均为新平台目标协议：所有方法末尾均传入宿主生成的 `Call`，时间戳统一用 UTC 毫秒，文本行区间为从 1 开始的闭区间，字节区间为从 0 开始的左闭右开区间，所有 ID 均为作用域内的不透明字符串。

```ts
type Kind = "fact" | "exception" | "symbol" | "edge" | "session"
type Ref = {
  repo: string, revision: string, path: string, lines: [number, number],
  digest: string, accessVersion: string
}
type Snapshot = {
  instance: string, scopeRef: string, sourceRevision: string,
  head: string, indexHead?: string, extractor: string, expiresAt?: number
}
type Capabilities = {
  kinds: Kind[], relations: string[], exact: Kind[], canWrite: boolean,
  canExpand: boolean, canPin: boolean, canFilterBeforeRead: boolean
}
type Probe = {
  obligationId: string, snapshot: Snapshot, kind: Kind, subject: string,
  predicate: string, applicability: string, aliases: string[], refs: Ref[]
}
type Observation =
  | { state: "present", entries: string[], refs: Ref[] }
  | { state: "absent", checkedKeys: string[], coverageReceipt: string }
  | { state: "unknown" | "lag" | "irrelevant", reasonCode: string }
type Metered<T> = { value: T, usageRef: string, warnings: string[] }
interface Inspection {
  capabilities(call: Call): Promise<Capabilities>
  pin(input: { revision: string, head?: string, indexHead?: string, scopeRef: string }, call: Call): Promise<Snapshot>
  probe(input: Probe, call: Call): Promise<Metered<Observation>>
  enumerate?(input: { snapshot: Snapshot, cursor?: string, limit: number },
            call: Call): Promise<Metered<{ ids: string[], next?: string }>>
}
```

- **显式能力协商**：知识插件在清单中声明 `knowledge.inspection` 和对应的读写端口。宿主不会假设所有插件都支持全量枚举、精确确认缺失、写入或图多跳展开——不支持枚举的后端应在 `capabilities` 中如实声明，主知识库则必须支持枚举、来源反查与版本提交。精确存在性检查仅适用于已明确定义的键空间；当别名无法消歧或后端只能给出相似度分数时，必须返回 `unknown`。
- **快照固定与绑定**。受理前按代码版本和可见范围取得 `Snapshot` 引用，随评审一起保存。主库可调用 `pin` 核对已发布的版本。影子实例只记录宿主已有的版本引用，缺失时标为不可比，不能让正式评审等待额外的检索或建库。查询、故障恢复和评估只使用已保存的 `head`、`indexHead` 和来源版本。需要重新打开快照时向 `pin` 传入原 `head` 和已有的 `indexHead`，校验返回版本、范围、权限和有效期。不能还原时记录缺口，不换用最新快照。`search`、`probe`、`hydrate` 及分页游标均须匹配原快照。无法固定版本的实例只能单独提供探索性线索，不参与正式检索或可复现评测。独立轮检按本轮清单固定自己的快照。
- **可核验的缺失依据**：`coverageReceipt` 指向已核查的键空间、索引同步进度、来源清单、解析失败范围以及查询摘要。只有当该库明确声明支持精确查验、扫描范围完整且业务上应覆盖该关系时，`absent` 才能记为 `content_gap`（检索排名与投递遗漏则另由检索日志诊断）。
- **细粒度资源计费**：每次调用独立记录排队时间、执行耗时、CPU、峰值内存、IO、网络、存储、模型请求与命中情况。共享建索引费用按实例和版本记一笔总账，再向每次消费提供分摊视图；缺乏进程隔离的共享内存开销标注为 `estimated`，严禁重复累加。

## LLM Wiki

该插件借鉴 [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 的“原始来源 + 持续维护页面 + 显式规则”模式，在 `plugins/knowledge/llm-wiki` 下实现 `KnowledgeStore`、`KnowledgeIndexer`、`Retriever` 和 `Inspection` 四个端口。维护所用的模型链由宿主统一调度，知识抽取、冲突裁决和页面渲染模板则由插件自带。

| 逻辑表 | 主键与核心字段 | 读写与一致性规则 |
| --- | --- | --- |
| `page_head` | `scope, pageId → version, status` | 事务内校验预期版本，原子移动当前可见指针 |
| `page_version` | `scope, pageId, version → previous, bodyDigest, schemaVersion, decisionId` | 仅追加不可变记录；历史回滚同样生成新的递增版本号 |
| `fact` | `pageVersion, factId → subject, predicate, 条件, 结论, 例外, refs` | 以“主体 + 关系 + 适用条件”作为事实身份，结论更新时保留稳定身份 |
| `source_link` | `scope, repo, path, anchor, revision, digest → factId, pageVersion` | 支持按代码变更反查所有受影响事实，即使原文件被删除也能准确关联 |
| `wiki_change` | `scope, sequence → changeId, 操作, 前后版本, 投影进度` | 驱动全文索引、反向链接、目录页面和下游订阅按序消费，支持断点续传 |

1. **冷启动初始化**：启用后按管理员选定的代码版本与路径生成来源清单，先构建主题目录与核心术语，尚未覆盖的文件自动排入首轮分区轮检并明示未覆盖范围。知识抽取只读固定原文，模型输出结构化 `fact` 与源码引用；Markdown 页面只是权威数据的只读投影，严禁直接拿自由 Markdown 文本覆写主库状态。
2. **多路检索与精确查验**：`search` 优先走路径、锚点、代码符号、术语别名与反向链接精确匹配，再辅以全文检索和相邻页面扩展，严格按分支与权限过滤；`hydrate` 返回固定版本段落与行号。`probe` 依次核查事实键与别名、`source_link` 反向表以及尚未投影进索引的事务变更日志，避免索引延迟造成误判。
3. **条件提交与投影补偿**：`commit` 以 `scope + operationId` 保证幂等——先按内容摘要条件写入不可变对象，再在同一事务内复核权限与预期 `head`，同步写入新版本、事实条目、来源索引、`head` 指针和 `wiki_change` 日志（跨页合并在同一事务完成）。遇到并发冲突返回最新 `head` 并仅对受影响事实重做裁决；失败残留的无引用对象由后台清理。索引滞后时自动从事务日志补读；历史版本正文同样受来源权限撤销约束。
4. **验收路径**：先构造“旧页单位写错 + 新单元测试证明正确单位”触发 `replace`，再注入索引中断、并发修改和来源撤销权限，验证前后版本均清晰可查、并发下仅生效一次、被撤来源不再泄漏，且索引恢复后用原问题回归可稳定查出新结论。

## CodeGraph

列目录前、下载前和建图前分别检查索引卷。按可见文件已知字节数估算还需写入的源码副本，按同一权限分区上一份索引的实际字节数估算新库和写日志（两倍）。可用空间扣除这些写入后须超过卷容量 10% 与 8 GiB 中的较小值，同时检查可用 inode。空间不足时仅延后建图，30 分钟后重查。队列在同一租约事务中退还本次尝试，保留递增的 fence。概览按授权工作区聚合等待原因，成功后自动撤销告警。保留原有索引、评审、知识数据和回滚材料。

构建超时和租约丢失分别处理。30 分钟到期后停止下载和建图，丢弃迟到结果，持有有效租约的工作进程以 `errors.codegraph_build_timeout` 记录重试，累计第六次失败进入死信。租约失效时不提交或结算。P4 按固定版本和已验证路径逐文件读取，每棵树最多四路并行。共享字节限额、搁置变更和重名路径使用串行读取。失败时先停止其余读取并等写入结束，再清理临时目录。

[CodeGraph](https://github.com/colbymchenry/codegraph) 提供跨文件代码符号与调用关系分析，落地在 `plugins/knowledge/codegraph`，实现 `KnowledgeIndexer`、`Retriever`、`Inspection` 与 `Search`。以下 Node 适配基于本机可核对的 `1.6.0` 接口声明；正式交付时必须显式锁定 npm 包版本、Tree-sitter 语法资源和各平台原生二进制，绝不依赖运维机器上的全局 CLI 或仓库中已有的 `.codegraph` 目录。

1. **受控只读建图**：管理员启用索引后，插件向 `RevisionSource` 申请固定版本、且已剔除无权限路径的只读源码视图，在宿主隔离目录内独立建图，严禁读取仓库自带索引、配置文件脚本或外部符号链接。索引隔离键涵盖工作区、仓库、视图、权限分区、固定 revision、工具与语法版本以及排除规则；未获建库许可时报告未就绪，不隐式触发建图。
2. **全量与增量同步**：新建副本先调用 `CodeGraph.init(root, { index: false })`，再执行 `indexAll({ signal })`。只有当离线副本能明确证明前驱状态一致时，才调用 `sync({ paths })` 做增量同步（入参完整包含新增、修改、重命名新旧两侧与删除路径），并复查遗漏文件、语法解析报错、悬空边和外部依赖；若无法确认删除、跨文件重解析或视图变动，直接全量重建。关闭写句柄并核验清单后原子切换新版本，旧版本等所有读租约释放后再回收，严禁在对外服务的快照上开启文件监听（`watch`）。
3. **只读有界查询**：查询统一使用 `CodeGraph.open(root, { readOnly: true, sync: false })`，并在 `finally` 中确保关闭句柄。按文件定位用 `getNodesInFile`，按名称查找用 `searchNodes`，校验路径、限定名与签名后才取 `result.node.id`（遇到重名符号保留多候选）。调用关系与影响面展开使用 `getCallers`、`getCallees` 和 `getImpactRadius`，严格按边数、深度、字节和超时四重上限截停；内部节点 ID 仅在当前索引版本内有效。
4. **源码回读与动态调用标注**：图路径映射为 `fromRef, relation, toRef, confidence, indexHead`，每条边在进入正式结论前都须通过 VCS 回读两端固定源码核对摘要。对于已完整解析的文件集合，可精确检查符号存在性；但遇到动态派发、反射、宏展开或未解析目标导致缺边时，必须如实记为 `unknown`，交由 `tgrep` 与固定版本测试交叉核查。确认为解析器漏项时修复索引插件，严禁把模型凭空猜测的调用边写回代码图。
5. **工具暴露与管理观测**：同一实例可将图查询投影为受控的代码导航工具。交互式 `codegraph_explore` 的纯文本输出仅供探索参考，结构化评估一律走标准适配器端口。Admin 面板展示已解析文件数、解析失败语言分布、陈旧边数量、图索引体积、更新耗时、核验通过边比例及引用收益。

验收使用“两个同名函数 + 一次路径移动 + 一次函数删除 + 一处动态调用”的组合场景，与干净全量重建的结果逐节点、逐边端点核对一致；随后撤销其中一条路径的访问权限并重建视图，验证旧游标、调用路径与缓存均不再出现该路径，且未授权时绝不触碰任何工作副本。

## 如何增加其他知识实现

接入新的知识后端时，只需在清单中准确声明支持的知识关系、作用域、版本固定能力、精确查验范围和统计能力，注册对应端口并跑通统一一致性测试（覆盖权限前过滤、空结果、重复来源、索引滞后、来源撤销、主动取消、资源耗尽和否定查询）。例如，SAG2 的逐跳选择器可接入 `Retriever.expand`，GraphRAG 的社区摘要则需返回派生关系并支持来源撤回级联失效；只读型服务无需伪造写入或精确存在性检查接口。所有新后端均须先在隔离固定语料上对照评测，再开启线上影子对照，只有全面达到[换库准入标准](knowledge.md#如何判断是否换库)后，才允许变更正式绑定。

## 知识评估插件

新库接入现有 `Retriever` 和 `Inspection` 后，即可参加[单库、融合与移除对照](knowledge-evaluation.md#方案对比和多库边际贡献)。通用指标由宿主按检查项、引用与费用回执计算。需要评估新关系时，允许同包或独立插件只提供专项评分。评估插件无须实现一套抽样、回放、报表和发布流程。

发行包可在 `plugin_platform.defaults.knowledge.evaluation.scorers` 登记默认评分实例，并在工作区 `knowledge.evaluation.scorers` 整组覆盖。每项以 `instance_id` 绑定获批实例，以 `contribution_id` 选择该实例注册的 `Port.Scorer`。清单的 `evaluation[]` 为贡献声明 `contribution`、`metricVersion` 与 `points`。每个指标声明 `key`、`version` 和 `unit`，其中 `key` 位于插件自己的命名空间。

目前，已有的共同遗漏评估把去掉源码、路径和事实正文的核验状态交给评分插件。宿主沿用 `evaluation.run` 的前后钩子和原作业提交，校验报告的试验、贡献、版本、指标及分母。插件报告在 Admin 工作区统计中按插件、贡献和版本分开累计。伪造的指标不会进入统计，费用仍按独立评估链实际调用入账。多跳与社区摘要的隔离语料、扩展指标文案和发布联动继续按本分册验收。

1. **声明范围**。在清单的 `evaluation` 贡献中登记检查项类型、关系、所需快照能力、指标定义和可选的测试语料引用。测试语料由输入、变换和预期关系组成，只在隔离副本里运行。宿主以声明与实际能力的交集确定可比项。不能在查询前过滤权限时禁止调用，不能固定版本时只做当次观测，不能据此发布。近似检索无命中仍按 `unknown` 处理。
2. **注册评分方法**。`@aicr/plugin-sdk/contracts/evaluation` 导出 `Evaluator` 和 `Scorer`。前者由宿主统一调度，后者只需要实现 `score`。插件清单声明贡献 ID、指标 ID、单位、聚合方式和中英文文案键。以下以多跳证据路径为例。
3. **执行和汇总**。宿主在 `evaluation.run` 执行前核对版本、权限、适用范围、配额和独立依据。固定样本后把匿名的单组观察、获准读取的检查项和对照依据交给评分方法，结束后核验返回值、超时与用量。插件只能提交自己命名空间内的指标，不能覆盖宿主指标、修改分组或裁定自身方案通过。需要模型核验时使用独立评估链，依据不足时保留未决状态。
4. **展示和升级**。Admin 按清单渲染适用范围、单位、好坏方向、分母、区间与缺失原因。新增关系无需修改宿主或前端枚举。指标定义、语料或适用条件变化时递增版本，不跨版本累加。停用插件后停止新作业，保留已获准存储的指标定义和历史计量。

```ts
type MetricDefinition = {
  id: string, version: string, labelKey: string, unit: string,
  direction: "higher" | "lower", aggregate: "ratio" | "sum" | "distribution",
  kinds: Kind[], relations: string[]
}
type ObservationValue =
  | { state: "measured", numerator: number, denominator: number }
  | { state: "measured", value: number }
  | { state: "irrelevant" | "unknown" | "failed", reasonCode: string }
type MetricObservation = {
  metricId: string, version: string, obligationId: string, result: ObservationValue
}
// SDK 复用评分方法的签名，插件只导入 Scorer。
type Scorer = Pick<Evaluator, "score">

// 在插件的 activate 中注册，scorePaths 由插件实现。
const scorer: Scorer = { score: scorePaths }
ctx.provide(Port.Scorer, Evaluation.PathCoverage, scorer)
```

`score({ trial, labels }, call)` 返回的 `Metrics` 包含 `observations: MetricObservation[]` 与 `usageRef`。进程内和远程模式都只向该插件开放评分方法。宿主校验检查项归属、唯一性、数值范围和单位。比率先按检查项去重再合并分子分母，分布保留样本或可合并的直方图。零分母不参与排序。未返回的应评项计入缺失数。未授权的原文、任意标签和脚本均不得写入统计结果。

| 插件或验证样例 | 独立输入 | 专项指标 |
| --- | --- | --- |
| LLM Wiki | 同一规则的多个适用版本、覆盖条件与反例 | 当前事实正确率、例外保留率、过期事实误用率 |
| CodeGraph | 已知调用点、动态派发和文件移动前后的固定代码 | 有依据的边数 / 已核验边数，另列可解析范围和增量与全量重建的差异 |
| 多跳检索样例 | 每个问题允许多条等价路径，必需的各跳分别有独立依据 | 完整路径覆盖率。10 个可判定问题中有 7 个找齐任一条有效路径的全部依据，记为 7/10。部分命中另列 |
| 社区摘要样例 | 固定来源集合及撤销其中一个来源后的对照副本 | 可追溯的摘要事实占比、撤销后仍可读的失效事实数 |

首版用后两项验证 SAG2 和 GraphRAG 这类接入方式。外部测试包只依赖 SDK，通过[一致性验证](sdk.md)后与 Wiki、CodeGraph 在同一固定样本上运行。替换或卸载专项评分插件不影响通用指标和既有正式检索。
