# Agent 基础 SDK

在现有实现中，[内置 Worker](../../../packages/agents/src/builtin-worker.ts) 需要在单次会话里统一加载项目规则、技能、扩展包和工具，把模型请求转发回宿主，并等待 Pi 正常收尾与进程退出；[包解析器](../../../packages/agents/src/builtin-pi-packages.ts) 负责校验固定扩展包与资源路径；[工具桥](../../../packages/agents/src/builtin-mcp.ts) 负责在首轮请求前交付冻结的工具目录。如果只暴露一个 `AgentEngine.run` 加零散事件，插件作者无法独立控制这几个核心环节。

为此，`@aicr/plugin-sdk` 将这五个基础能力拆分为独立子路径，脱离服务端应用单独发布。每个子路径均提供端口接口、请求与响应 schema、事件常量以及一致性测试向量。下文给出的 TypeScript 签名省略了公共类型导入，所有方法共享同一套 [Call、Receipt 与错误规范](ports.md#共享类型和错误)。所有回调均由宿主调度，插件无法直接触及底层 Pi 会话对象、宿主机文件句柄或密钥。[成对钩子协议](sdk.md#成对钩子)为每个操作统一生成 `before` 与 `after`，只读进度帧不具备修改权。

| SDK 子路径 | 单选实现 | 可组合扩展 | 宿主统一掌管的边界 |
| --- | --- | --- | --- |
| `./agent-resources` | `ResourceSnapshot`、`ResourceMaterializer` | `ResourceDiscovery`、`ResourceResolver`、`ResourceLifecycle` | 来源信任判定、快照提交、节点权限控制与跨插件失效 |
| `./agent` | 每节点一个 `AgentEngine` | `LoopPolicy`、`ProgressPolicy`、输入建议、收尾校验器 | 唯一主循环、取消、租约、配额记账与最终状态提交 |
| `./skills` | 按绑定选择 `SkillSource`、`SkillSummarizer`、`SkillIndex`、`SkillSummaryRetention` | `SkillSelector`、资源过滤器 | 可见范围、版本固定、目录合成、激活加载、撤销与清理核验 |
| `./mcp` | 每个服务实例一个 `McpConnector` | `ToolProvider`、工具名称映射与回包投影 | 协议握手、工具目录冻结、调用 ID 关联、授权与执行记录 |
| `./context` | 每个会话节点绑定一个 `Compactor` 与一个 `SessionMemory` | `ContextContributor`、`ContextPolicy`、`ToolPresenter`、`PrefixPolicy` | 最终序列化编码、窗口上限、检查点提交与失效清理 |

## Agent Resource SDK

[评审前资源快照规范](agent-resources.md)详细定义了五个资源端口以及 Git、SVN、P4 的版本边界。在根任务进入分类或规划前，宿主先按工作区策略固定可信来源，汇总各插件声明并增量拉取资源，校验无误后提交资源快照。`SkillSource` 只从当前节点有权访问的快照中读取内容，禁止重新扫描本地工作区；资源提供者只交付受权引用，后续的技能激活、附属文件读取和工具调用权限均另行逐次校验。

## Agent loop

```ts
type Turn = {
  runId: string, nodeId: string, attemptId: string, leaf: string,
  turn: number, inputRefs: string[], pendingToolIds: string[],
  lastReceiptIds: string[], remaining: Limit, snapshot: string
}
type Next =
  | { kind: "continue", inputRefs: string[], reasonCode: string }
  | { kind: "wait", dependencyIds: string[] }
  | { kind: "settle", draftRef: string }
  | { kind: "stop", reasonCode: string }
interface LoopPolicy {
  prepare(turn: Turn, call: Call): Promise<{ include: string[], restrictTools: string[] }>
  decide(turn: Turn, call: Call): Promise<Next>
  validate(input: { turn: Turn, draftRef: string }, call: Call): Promise<Validation>
}
interface AgentEngine {
  open(input: SessionSpec, call: Call): Promise<Session>
  run(input: { session: Session, turn: Turn }, call: Call): AsyncIterable<AgentEvent>
  steer(input: InputCommand, call: Call): Promise<Receipt>
  followUp(input: InputCommand, call: Call): Promise<Receipt>
  checkpoint(session: Session, call: Call): Promise<Checkpoint>
  resume(input: Checkpoint, call: Call): Promise<Session>
  abort(session: Session, call: Call): Promise<Receipt>
  close(session: Session, call: Call): Promise<Exit>
}
```

`SessionSpec` 在会话创建前固定资源快照 ID 与指纹、角色、配置版本、模型绑定、技能清单、工具目录、上下文策略、沙箱租约和配额上限。`AgentEvent` 携带本地序号、节点 ID、尝试号、会话节点（`leaf`）、回合号、父调用 ID、事件类型和受限内容引用。`InputCommand` 包含 `operationId`、`executionId`、`expectedLeaf`、正文引用和过期时间，宿主只接受发给当前活动尝试的人工输入；接口返回 `accepted` 仅表示命令已持久化入队，真正并入上下文时再记录 `consumedAt` 和对应回合，因节点变更或取消而未执行的命令则记为 `discarded` 并注明原因。

```mermaid
flowchart TD
  A[打开或恢复已固定的会话节点] --> B[检查取消与待处理人工输入]
  B --> C[检查进展与余额并组装上下文]
  C --> D[预占配额并发送模型请求]
  D -->|临时故障| R{是否允许重试}
  R -->|等待或切换模型| C
  R -->|否| L
  D -->|响应有效| E{是否存在完整工具调用}
  E -->|是| F[查重并按权限执行与配对]
  F --> G[落库回合与工具执行记录]
  E -->|否| G
  G --> H{下一步决策}
  H -->|继续或人工纠偏| B
  H -->|等待专项依赖| I[保存检查点并释放并发槽]
  I -->|依赖就绪| A
  H -->|候选草稿就绪| J[核验引用与必需检查]
  J -->|限次补充核查| B
  J -->|通过| K[Pi 收尾、进程退出与宿主验收]
  H -->|中止或额度耗尽| L[停止派发、对账并清理]
  B -->|权限撤销或取消| L
```

1. **单一主循环**：宿主在 `session.open` 或 `session.resume` 阶段装配可信扩展、绑定事件监听器，随后启动一次 `run`。底层回合由 Pi 推进，`LoopPolicy` 只能在允许的切入点提出建议，任何插件不得在内部另起一套模型请求循环。同一时刻，每个逻辑节点最多只有一个活动运行持有当前 `fence`。
2. **输入优先级**：每轮开始先检查强制取消与超时，再按顺序处理人工纠偏（`steer`）、工具返回、依赖结果和追问（`followUp`）。人工纠偏在可安全中断的边界注入，已派发的工具调用先完成结果落库；追问则在本轮工作收尾后开启下一回合，只要存在未消费的人工输入，就禁止任务静默结束。
3. **与 Pi 1.9.0 事件映射**：对照 [Pi 扩展类型定义](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/extensions/types.ts)，`before_agent_start` 只接收宿主合成后的最终补丁；`context` 与 `context_with_system` 共享同一变换版本；`tool_call` 允许拦截调用，允许修改的参数在宿主桥内校验后生效；`tool_result` 只负责投影 Agent 可见的回包视图；`message_update` 仅用于流式回放，`message_end` 不对已经结算过的物理请求重复计费。
4. **继续、等待与收尾**：每轮 `turn.run` 结束后，宿主检查是否产生新信息、还有哪些未决检查项以及剩余次数。选择 `wait` 时必须声明可达的依赖 ID 与截止时间，等待期间释放模型并发槽；选择 `continue` 时必须有新资料、新人工输入或明确的修复目标。宿主按[循环与重试规则](loop-guard.md)拦截工具死循环、流程无效回退和连续停滞——达到软阈值时最多允许一次禁用工具的收尾总结，达到硬上限立刻停止新派发。只有必需校验器全部通过且没有未结工具时才允许 `settle`；`agent_before_settle` 可提出补充核查建议，最终只有 `agent_settled` 与 Worker 正常退出同时满足，宿主才进入报告验收。若进程异常退出，候选草稿仅保留供排障，严禁发布。
5. **中断与恢复**：取消操作先落库取消状态，再用独立的清理时限通知引擎、MCP 服务和子任务；故障恢复只能基于已提交的会话节点和已核实的执行记录。旧尝试迟到的事件一律归入诊断日志，已发出但结果不明的外部写操作绝不自动重放。

## Skill

[Agent Skills 规范](https://agentskills.io/specification)与 [Pi 技能文档](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/skills.md)采用渐进式披露：初始阶段只向模型展示技能名称与简短说明，选中激活后再加载正文，附属引用资料按需分页读取。现行打包流程只复制了 `SKILL.md` 正文，不能假定同目录下的 `references/` 或脚本也一并就绪；新平台按来源类型分别处理。

```ts
type AuthorDescription = {
  description: string, origin: "frontmatter" | "first-line", whenToUse?: string,
  sourceFormat: "agent-skills" | "pi" | "claude" | "codex" | "aicr"
}
type Skill = {
  id: string, owner: string, name: string, author: AuthorDescription, version: string,
  digest: string, bodyRef: string, resourceIds: string[], requires: string[],
  invocation: InvocationPolicy, paths?: readonly string[],
  allowedTools?: string[], scope: "deployment" | "workspace" | "repository"
}
interface SkillSource {
  list(input: { snapshot: string, cursor?: string }, call: Call): Promise<Page<Skill>>
  resolve(input: { id: string, digest: string }, call: Call): Promise<Skill>
  read(input: { id: string, digest: string, resourceId: string, range?: RangeRef }, call: Call): Promise<BodyRef>
}
type PathDecision = {
  state: "matched" | "unrestricted" | "missed" | "unknown",
  ruleIndexes: number[], changedPathRefs: string[], changeSetDigest: string
}
type VisibleSkill = {
  id: string, name: string, preview: string, needsDescription: boolean
}
type AutomaticSkill = VisibleSkill & {
  matchReason: "path" | "repository", pathDecision: PathDecision
}
type Selection = { id: string, rank: number, reasonCode: string }
interface SkillSelector {
  match(input: { taskRef: Ref, catalog: readonly AutomaticSkill[] }, call: Call): Promise<Selection[]>
}
```

[技能路由配置](skill-routing.md#配置和插件接入)在同一子路径下补充了 `SkillSummarizer`、`SkillIndex` 和 `SkillChoice` 接口。其中 `AutomaticSkill` 仅交给受限的选择器插件使用；`id` 是宿主颁发的会话内临时别名，映射到已冻结的技能版本与摘要，无法反推真实存储路径；发给模型的始终是 `VisibleSkill`，不暴露内部规则序号或路径引用。`taskRef` 只携带当前节点可见的任务线索，选择器只能对候选排序和筛选，无权直接激活正文。

- **安装与清单校验**：安装时声明技能根目录、固定版本、适用角色、路径规则、语言与依赖。宿主解析文档头（frontmatter），校验目录名、`name`、`description`、编码和字节上限，并按[路径格式规则](skill-invocation.md#目标格式与匹配顺序)编译 `paths`。`PathDecision` 由宿主计算（规则序号从 0 开始，路径引用按权限过滤），插件不得伪造匹配结果。版本以 `owner + name + digest` 唯一标识；重名技能必须配置显式别名，目录碰撞、循环依赖、符号链接越界和越权引用在预检阶段全部拦截。
- **来源隔离与读取**：每次任务汇总部署级、工作区级和仓库级技能，其中仓库级技能仅视作该代码版本下的不可信文本说明。仓库内文件统一通过 `RevisionSource.readRange` 读取，插件包内文件从已锁定的发布包读取，均记录权限与摘要；旧包若仅含正文，绝不猜测相对路径或回退到宿主机当前目录。必需资源缺失时阻塞任务，可选资源缺失则记明未激活原因。
- **发现、分流与激活**：`InvocationPolicy` 定义见[调用策略规范](skill-invocation.md)。`skill.discover` 严格区分管理清单、手动菜单和自动目录，`disable-model-invocation: true` 的条目从所有自动流程（包括 `force_skills`）中剔除。`skill.select` 只面向自动候选，并严格执行根运行固定的[分流结果](skill-routing.md#全局默认值与工作区开关)：规则组由宿主按路径规则和配额加载，不调用 `SkillSelector` 也不暴露技能选择工具；路由组则校验规划建议与执行期补选。两组都同样合并已授权的强制项、必需项和用户显式 `skill.invoke` 命令，先去重再按依赖顺序加载，`skill.activate` 复验并登记实际加载版本（允许结果为空）。必需技能装不下时进入上下文容量处理，可选技能延迟加载；子 Agent 独立筛选自身目录，不继承父会话正文。
- **附属文件与停用**：`skill.read` 仅允许按登记的 `resourceId` 分页读取；`allowed-tools` 只可缩减当前工具集，不能扩权；技能包内的脚本不会因为出现在清单里就获得执行权限，必须映射到管理员批准的工具与沙箱；仓库说明严禁覆盖平台保护规则。角色结束、权限撤销或上下文替换时，通过 `skill.deactivate` 清除活动引用并保留版本与消耗记录。任务恢复前须先核对[来源版本与撤销记录](skill-summary-lifecycle.md)，已删除或换版的生成摘要严禁恢复，受影响的上下文从干净边界重建。Admin 清晰展示候选列表、选中原因、本轮实际加载版本、引用读取、token 消耗与停用原因；技能自带的提示词与示例由对应插件包维护。

## MCP

[项目依赖清单](../../../packages/mcp-output/package.json)锁定本地 MCP SDK 为 `1.32.3`，对应声明的最高协议版本为 `2025-11-25`。本版协议桥固定遵循该版本的[生命周期初始化](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[工具定义](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)与[取消机制](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)。由于[后续新版 MCP 协议](https://modelcontextprotocol.io/specification/latest/basic/lifecycle)已区分逐请求元数据与早期握手流程，不能将本版握手逻辑强套给所有外部服务。

```ts
interface McpConnector {
  initialize(input: ServerBinding, call: Call): Promise<ServerCaps>
  listTools(input: { server: string, cursor?: string }, call: Call): Promise<Page<ToolSpec>>
  invoke(input: ToolRequest, call: Call): AsyncIterable<ToolEvent>
  cancel(input: { server: string, requestId: string }, call: Call): Promise<Receipt>
  shutdown(server: string, call: Call): Promise<Receipt>
}
type ToolRequest = {
  server: string, catalogDigest: string, method: string, toolCallId: string,
  requestId: string, args: unknown, effect: "read" | "write", maxBytes: number
}
```

1. **客户端握手与能力收紧**：管理员预先登记外部 MCP 的 stdio 可执行程序或 Streamable HTTP 端点、允许的协议版本、凭据用途、工具白名单与资源上限。首版连接依次发送 `initialize`、核对协议版本与服务端能力、回发 `initialized` 通知，不兼容组合直接拒绝；支持更新协议时须接入独立且经验证的连接器。未经显式授权的 `sampling`、`roots`、`elicitation`、资源与提示词反向请求一律默认拒绝。
2. **工具目录冻结**：分页拉取 `tools/list`，校验游标不循环、条目数和总字节有界且输入输出 schema 合法。本地 `ToolProvider` 与远程 MCP 工具统一映射到 `instance + canonicalId + version`，在首轮模型请求前冻结 Pi 工具名、MCP 工具名与目录摘要。收到工具列表变更通知时只准备下一版本，权限撤销则立即阻断调用；必需工具未就绪时拒绝启动会话。
3. **服务端投影与双重映射**：AICR 作为 MCP 服务端对外投影工具时，每次 `tools/call` 都重新鉴权，绝不信任客户端传入的身份、目标 URL 或路径策略。JSON-RPC `requestId` 与模型 `toolCallId` 严格映射但保持命名空间独立；调用前校验参数与读写属性，写操作须先持久化意图，工具自称只读不能替代管理员部署策略。
4. **回包校验与错误区分**：进度事件单独转发，最终回包校验 `content`、`structuredContent`、`isError` 及输出 schema，协议传输错误与工具业务失败分开记录。[超长结果](context-execution.md#工具输出如何进入模型)先落受控存储再生成可见视图。连接断开后，只读调用可按冻结参数安全重试，结果不明的写操作必须先查执行记录，绝不因 MCP 返回传输错误就推定未执行。
5. **取消与清理**：运行中的普通请求按协议发送 `notifications/cancelled`；初始化失败直接关闭传输；首版不启用 task-augmented 请求。超时时吊销句柄并终止子进程，迟到的远端回复不能覆盖已落库的结束状态；关闭会话时完整释放订阅、句柄、临时目录与租约。

## 上下文

```ts
type Segment = {
  id: string, owner: string, digest: string, role: string, bodyRef: string, tokens: number,
  required: boolean, trust: string, pairId?: string, sourceRefs: string[], expiresAt?: number
}
type SegmentPlan = { leaf: string, digest: string, segments: Segment[], hardLimit: number, target: number }
type SegmentPatch = {
  op: "add" | "replace" | "drop" | "move", expectedDigest: string,
  segmentId: string, value?: Segment, beforeId?: string
}
interface ContextContributor {
  collect(turn: Turn, call: Call): Promise<Segment[]>
}
interface ContextPolicy {
  transform(input: { stage: Stage, plan: SegmentPlan }, call: Call): Promise<SegmentPatch[]>
}
interface ToolPresenter {
  present(input: { receiptRef: string, limit: number, toolCallId: string }, call: Call): Promise<VisibleResult>
  read(input: { artifactRef: string, digest: string, cursor?: string, limit: number }, call: Call): Promise<VisibleResult>
}
interface Compactor {
  propose(plan: SegmentPlan, call: Call): Promise<Cut | null>
  compact(input: { cut: Cut, expectedLeaf: string, limit: Limit }, call: Call): Promise<CandidateLeaf>
  restore(checkpoint: Checkpoint, call: Call): Promise<SegmentPlan>
}
interface SessionMemory {
  append(input: { leaf: string, entryRefs: string[] }, call: Call): Promise<LeafRef>
  recall(input: { leaf: string, query: string, cursor?: string }, call: Call): Promise<Page<Segment>>
  fork(input: { leaf: string, scopeRef: string }, call: Call): Promise<LeafRef>
  expire(input: { branch: string, cutoff: number }, call: Call): Promise<Receipt>
}
```

其中 `Stage` 限定为 `filter`、`rank`、`pack` 三个阶段。流程上先由 `collect` 收集候选段、经 `retrieve` 补充受权资料，再按阶段应用 `SegmentPatch`。每批补丁的 `expectedDigest` 必须匹配当前阶段输入摘要，由宿主整体校验通过后原子应用，再把新摘要交给后续插件。`Segment` 的 `required`、信任级别、权限与来源均由宿主复核，插件不得降低保护级别。`Cut` 绑定连续范围、首个保留条目、保护 ID、工具配对和目标上限；`CandidateLeaf` 只是待审候选，由宿主核验无误后才正式切换。`VisibleResult` 携带完整性标记、可见范围、正文、引用句柄、续页游标与状态，即便出错也必须产出合法的可见结果。具体裁剪压缩逻辑见[上下文执行规程](context-execution.md)，前缀复用规则见[上下文缓存](context-cache.md)。

### 插件调用次序

下表中的每个阶段均隐含成对的 [`before` 和 `after` 钩子](sdk.md#成对钩子)（表中仅列操作名）。宿主按父子因果关系串联各阶段，绝不把插件上报的观察事件再次解释为模型或工具调用。

| 触发点 | 执行先后顺序 | 拒绝或失败时的处理 |
| --- | --- | --- |
| 根运行准备 | `source.resolve → resource.discover → 各来源枚举与增量拉取 → resource.resolve → resource.snapshot → 分类与规划` | 必需资源缺失时阻塞；快照提交前禁止向评审模型发起任何请求；任务接管须复核原快照 |
| 会话准备 | `session.open → skill.discover → mcp.connect → mcp.discover → 冻结节点目录 → loop.run` | 按逆序关闭已打开的连接；必需资源或工具不完整时拒绝启动该节点模型调用 |
| 进入回合 | `turn.run → input.consume → skill.select → 按已批准计划 skill.activate → prompt.resolve → prompt.patch` | 未消费命令继续留在队列；已消费输入随检查点持久化，恢复时绝不重复应用 |
| 执行期补选技能 | 在工具调用内按需执行 `skill.search`、`skill.describe` → 模型提交技能 ID → `skill.select` 复核 → 下一安全边界执行 `skill.activate` | 模型返回空列表则正常继续；越界、过期或依赖未满足时返回受限原因，不加载正文 |
| 构造模型输入 | `context.collect → retrieve → filter → rank → pack → measure → 按需执行 cut/compact/validate/checkpoint → model.prepare → 最终复测 → loop.guard → model.request` | 无法装入窗口时触发硬上限恢复；未通过最终复测的消息严禁发出 |
| 模型请求失败 | `model.settle → 评估重放安全性 → model.retry → 退避等待或切换候选 → 复验后再次发送` | 仅宿主有权重试；先核对已发工具状态，禁用底层隐式重传；每次物理发送独立结算 |
| 执行工具 | `tool.invoke` 内先复核参数并执行 `loop.guard` → 按需执行 `mcp.call` → 落库原始记录 → `tool.present` → 整组配对 | 被拒调用同样生成带原调用 ID 的安全错误回包；原始记录与可见视图分开保存 |
| 结束回合 | 最终用量到达即执行 `model.settle`，待整组工具完成后结束 `turn.run`，随后执行 `loop.decide → loop.guard` | 未决写操作须先对账；剩余配额不足时停止继续派生动作 |
| 正常收尾 | `loop.settle → session.checkpoint → session.close → 宿主验收` | 清理阶段逆序停用 Skill 与 MCP；异常退出保留诊断信息，不把检查点当作成功报告 |

上表仅表示入口发起次序，外层操作的 `after` 事件在其子操作全部结束后产生。`model.settle` 在最终用量到达即可结算，不必等待工具执行完毕；并发操作按各自调用 ID 独立记录时间轴与因果关系。

## 最小装配与一致性测试

一个经过审核的领域插件包可以同时提供技能来源、循环策略与只读上下文资料：在清单中声明 `provides`、依赖和权限，并在 `activate` 中完成注册（以下常量由 SDK 与插件清单自动生成，具体实现随工作区配置初始化）：

```ts
ctx.provide(Port.SkillSource, Id.ReviewSkills, skills)
ctx.provide(Port.LoopPolicy, Id.ReviewLoop, loop)
ctx.provide(Port.ProgressPolicy, Id.ReviewProgress, progress)
ctx.provide(Port.RetryPolicy, Id.ProviderRetry, retryRestrictions)
ctx.provide(Port.ContextContributor, Id.Evidence, evidence)
ctx.provide(Port.McpConnector, Id.LocalTools, connector)
ctx.on(Hook.SkillActivateBefore, restrictSkill)
ctx.on(Hook.ToolPresentAfter, observeVisibleSize)
```

一致性测试时，测试宿主加载打包后的发布产物，执行一轮包含用户显式技能、两次只读工具调用和一次分页补充读取的回合，并从实际模型出口报文核对：自动技能目录先于正文出现、仅手动技能在用户授权前完全不可见、同一版本技能只加载一次；同时验证工具调用 ID 与回包严格配对、分页引用可还原、撤销权限后旧句柄无法读出正文。测试还会注入进度重复、缺失结束事件、主动取消、会话节点切换和卸载抛错等故障，断言整个过程未出现第二个主循环、未执行越权脚本、未产生重复副作用，且卸载后不存在残留订阅。
