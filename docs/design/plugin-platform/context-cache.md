# 上下文管理与模型前缀缓存

[compactBuiltinReads](../../../packages/agents/src/builtin.ts) 会保留首次读取，缩短后续相同的成功读取。
[网关](../../../packages/llm/src/gateway.ts)另有缓存读写的用量和单价。
前者省掉要发送的内容，后者反映提供方实际复用的输入。Admin 必须把两类收益分开。
[逐轮执行规程](context-execution.md)规定工具结果处理、阈值、压缩、恢复及方案对照。
本页仅定义本地复用和提供方前缀缓存。缓存策略没有删除必要证据或提交会话叶的权限。

## 哪些东西可以复用

| 层 | 键中必须包含的变量 | 保留、失效与计量 |
| --- | --- | --- |
| 工具与资源编译 | 作用域、授权版本、语言、插件锁、资源版本、变量摘要、工具 schema、渲染器 | 热更新生成新代。记录编译次数、命中、耗时和字节。含任务内容的渲染结果下沉到运行内。 |
| [技能说明和索引](skill-summary-lifecycle.md) | 工作区、来源与权限分区、技能、来源代次、输入指纹、语言、生成与索引代次、撤销序号 | 冻结目录不能延后删除。换版和删除先拒读，再清除搜索、空结果、前缀引用、检查点和回放副本。核验失效代次后才准恢复。 |
| 来源与知识查询 | 上述权限范围、仓库视图、revision、实例、知识与索引水位、查询与过滤、排序和预算 | 只复用不可变版本。同代并发合并读取，错误不缓存，空结果只短暂缓存。撤权和来源删除优先。 |
| 会话上下文 | run、node、branch、leaf、消息范围、内容摘要、工具收据、策略与分词器版本 | 只在授权分支恢复，按内容复用不可变段。会话检查点单独持久化，缓存可全部丢弃。详情到期一并清理。 |
| 模型提示前缀 | 提供方账户与地域、模型版本、端点、作用域、工具表、固定提示、协议编码和提供方认可的前缀 | 只发送支持的提示与缓存控制参数。实际命中看提供方 usage，缺数为未知。宿主无法替提供方保证保留期或主动删除。 |

所有本地键先分工作区、用途、数据驻留域和权限等价类，不能通过内容相同跨域复用。
通用 KV 只保存可公开的编译结果或受限对象引用。正文用专用内容存储，引用读时重新授权。
缓存不保存可重发的模型回答，不复用工具副作用或授权结论。不可控的远端数据留存不满足工作区策略时禁用相应后端。

## 组织一次请求

**前缀缓存（prompt caching）** 指提供方复用与前次请求开头精确匹配的部分。
[OpenAI 的说明](https://developers.openai.com/api/docs/guides/prompt-caching/)要求精确前缀匹配。
[Anthropic 的说明](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
给出 tools、system、messages 的层次以及 cache_control。最终编码、最小长度、计价、断点数和可用期限由具体模型决定。

1. 生成稳定候选段。工具按协议 ID 排序并固定 schema 的键顺序、描述和语言，保留有语义的数组顺序。
   先排公共规则与输出契约，再排角色、仓库约束、固定资料和对话历史。冻结已展示的技能目录，
   新的选择、正文和引用在允许的消息边界追加。把运行 ID、时间、变化的检索结果、
   最新问题放到允许的后部或请求元数据。权限声明、系统优先级和工具配对不得为了命中被移动或放宽。
2. 每段持有 `segmentId, owner, class, version, digest, tokenEstimate, sourceRefs, visibility, mutable`。
   只有未冻结的新段可以排序。首次打包后保持已发历史原序，后续追加新事实、更新说明和工具结果。
   不在每回合重排早先证据。必要的纠错、撤权和新规则立即打破旧前缀，重建允许的视图。
3. [上下文钩子](sdk.md#成对钩子)按收集、检索、过滤、排序、装包、恢复或压缩、编码执行。
   每个变换记录输入摘要、受影响段和令牌差。最终出口再次验证保护段、权限、工具对应关系和窗口，
   保存实际出站视图。仅比较模板源文件看不出提供方序列化后最早的变化。
4. 按提供方的真实编码顺序生成分段累计摘要。诊断比较同一安全域、同一模型的相邻请求，从首个不同段解释
   schema、语言、动态日期、提示版本、早期知识重排、压缩或模型切换等原因。只在受限详情里比较内容。
   估计最长共同前缀只用于诊断，不能计成提供方命中。
5. 支持路由键时，用服务端不透明作用域 ID 加稳定模板族和模型版本派生，限制长度与基数。
   同一分支优先原端点。跨 run 复用仅限明确批准、同授权域的稳定段。动态尾部、时间戳、请求 ID
   和全量消息摘要不能放进路由键。密钥轮换、权限变化或数据隔离要求优先于粘性。
6. 支持显式断点时优先稳定工具与系统段、可重复仓库材料、长会话最后一个可复用历史边界。
   按命中概率、节省的普通输入单价、写价、预计复用次数和期限选择。短请求不凑长度，不为预热额外调用模型。
   可选等待同组首个正常请求完成缓存写入，等待有上限，不占执行租约，禁止把并发专项全改成串行。

## SDK、窗口和压缩

```ts
type CacheCaps = {
  mode: "none" | "automatic" | "breakpoints", minTokens?: number,
  maxBreaks?: number, ttlSeconds: number[], routingKey: boolean,
  usage: "read" | "read_write" | "unknown", canDisable: boolean
}
type PrefixHint = { routingKeyRef?: string, breakAfter: string[], ttlSeconds?: number }
type CacheUsage = {
  inputTotal?: number, ordinary?: number, read?: number, write?: number,
  output?: number, priceVersion?: string, source: "reported" | "estimated" | "unknown"
}
interface PrefixPolicy {
  plan(input: { segments: SegmentMeta[], caps: CacheCaps, limits: Limit }, call: Call): Promise<PrefixHint>
  explain(input: { previous: string, current: string }, call: Call): Promise<PrefixDiff>
}
```

- 适配器按模型发布 CacheCaps，未知能力默认无提示。策略只返回 SDK 提示，由提供方编码。
  硬性禁用与提供方自动缓存不可兼容时，换到合规候选，否则拒绝。不能将“不发送 cache_control”显示成“已清远端”。
- 预算和触发条件以[逐轮算法](context-execution.md#预算和触发条件)为准。
  用于未来工具结果的预留不重复扣在硬上限中。分段、候选叶与补读使用[基础 SDK](agent-sdk.md#上下文)。
  原生 Pi 与 [billion-context](context-execution.md#billion-context) 每叶只绑定一个压缩者。
- 本地缓存设最大字节、条目数、单项大小、TTL 和并发填充数。到期、撤权先拒绝读，然后按最久未访问淘汰。
  限制共享填充者的等待与失败传播。填充结束再次校验 generation 和 epoch，清空期间返回的旧填充不得回写。
  后端失效直接重算或按预算暂停，恢复检查点不从短期缓存推测。

## 管理与测量

建议初始配置如下，数值是可调上限。提供方实际能力在发布时校验，禁止把示例当成厂商常量。

```yaml
context:
  policy: stable-prefix
  local:
    cache: workspace-kv
    max_bytes: 536870912
    ttl_seconds: 900
    negative_ttl_seconds: 15
    max_concurrent_fills: 16
  provider:
    mode: adaptive
    affinity: branch
    max_warm_wait_ms: 0
  reserve:
    output_tokens: 4096
    tool_tokens: 2048
    safety_tokens: 1024
  compaction:
    active: native-pi
    auto: true
    prune: true
    trigger_tokens: 1048576
    threshold_percent: 75
    target_ratio: 0.75
    max_summary_calls: 16
    max_merge_depth: 4
    instances:
      native-pi:
        plugin: aicr.context.pi
      long-session:
        plugin: aicr.context.billion-context
        delegate: false
        storage: run-private
```

本地缓存默认每工作区最多 512 MiB、16 个并发回填，按需占用。使用 KV 与磁盘分层，
进程内内存受实例总量约束。驱逐可重建条目，缓存满时允许按授权回源，避免因缓存比原件小而拒绝评审。
不得将凭据、正文或超出授权要求的副本写入通用缓存。回填受限时排队，同键合并。

这是目标配置。当前版本的字段见[现行压缩策略](../../ai/builtin-agent-runtime.md#会话压缩)。
将 active 显式切换为 long-session 后才装载会话扩展，默认不读取它的资源。
实例引用随工作区代次和会话叶固定，不能在进行中的分支上静默换策略。

| Admin 接口 | 操作与结果 |
| --- | --- |
| GET /api/admin/context/policies | 工作区、链、模型和角色的有效值、来源、能力差异、授权与保留期 |
| POST /api/admin/context/preview | 在受权样本上离线渲染，比较两策略的段长度、首个差异、断点、压缩和估算费用。默认无外发 |
| POST /api/admin/context/publish | 配置管理权、expectedVersion 和 operationId。发布新代或还原旧配置为新代。进行中任务只接受强制撤权 |
| GET /api/admin/context/metrics | 按工作区、阶段、模型、时间、冷热和策略分组，显示分子、分母、缺样数、成本和首个差异分布 |
| GET /api/admin/context/requests/{id} | 依评审查看权打开实际发送视图、前一次相同前缀和用量。跨运行比较需两侧均获权，过期只看汇总 |
| POST /api/admin/context/invalidate | 管理权、范围、层、原因、expectedVersion 和 operationId。先提高本地 epoch，再清对象，返回收据与待清计数。远端只报告实际支持的动作 |

[Anthropic 适配](../../../packages/llm/src/anthropic.ts)把独立的读写令牌加回输入总量。
[Copilot 适配](../../../packages/llm/src/github-copilot.ts)汇总 Pi 的 input、cacheRead、cacheWrite。
OpenAI 风格的总输入已含明细，不能再次相加。每个协议保留原始用量字段映射版本，终态按物理请求 ID 去重。
未知字段保持缺失。读写之和大于总量、负值或流断开缺结算时标异常，排除有问题的分母并显示数量。

- **缓存读占比**为可核对样本的 Σread / ΣinputTotal。**请求命中率**为 read 大于零的请求数 / 明确返回读数的请求数。
  另列达到厂商最小长度的合格子集、可观测率、写入量、首次响应 p50/p95、完整耗时和每次有效评审费用。
- 在互斥计费类别下，普通输入 = 总输入 − 读 − 写。各类令牌乘对应费率相加，再计输出和其他计费项。
  例如总量 10000、读 6000、写 1000，普通输入 3000。下一请求缺明细时不填零，首条的 60% 不应被稀释。
  同量普通输入的假设费用与实付之差只是缓存估算收益。省略重复工具内容的节省单列。
- 上线前固定版本、模型、工具和相同问题，交错对照冷请求、重复前缀、只改末段、改第一工具和强制压缩。
  记录缓存域、预热轮次、批次与缺样。回环服务验证编码和算术，真实模型验证命中与计费。
  无法控制冷启动时标为观测实验。达到相同证据完整度、无权限泄漏、质量不退化且每次有效评审成本或延迟改善，
  才能启用新策略。仅命中率上升不足以发布。
