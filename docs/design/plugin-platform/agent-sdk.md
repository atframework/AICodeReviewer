# Agent 基础 SDK

[Worker](../../../packages/agents/src/builtin-worker.ts)要在同一次会话中装载规则、Skill、扩展和工具，
把模型调用送回宿主，还要等待 Pi 收束和进程退出。[包解析器](../../../packages/agents/src/builtin-pi-packages.ts)
校验固定制品和资源路径。[工具桥](../../../packages/agents/src/builtin-mcp.ts)在会话开始前交付工具目录。
只有 AgentEngine.run 和零散事件无法让插件作者独立控制这几步。

五个子路径随 `@aicr/plugin-sdk` 独立于应用发布。每个入口提供服务端口、请求与结果 schema、
事件常量和契约测试向量。下面是 TypeScript 接口设计，省略公共类型导入。所有调用使用同一
[Call、Receipt 和错误协议](ports.md#共享类型和错误)。回调经宿主调度，不能直接拿到 Pi 会话、文件句柄或密钥。
[钩子协议](sdk.md#成对钩子)统一生成 before 与 after。只读进度帧没有修改权。

| 导出 | 单选实现 | 可组合实现 | 宿主负责 |
| --- | --- | --- | --- |
| ./agent-resources | ResourceSnapshot、ResourceMaterializer | ResourceDiscovery、ResourceResolver、ResourceLifecycle | 来源信任、快照提交、节点授权和跨插件失效 |
| ./agent | 每节点一个 AgentEngine | LoopPolicy、ProgressPolicy、输入建议、收束验证器 | 唯一执行循环、取消、租约、预算、终态 |
| ./skills | 按绑定选择 SkillSource、SkillSummarizer、SkillIndex、SkillSummaryRetention | SkillSelector、资源过滤器 | 可见范围、版本、目录合成、激活、撤销与清理核验 |
| ./mcp | 每个服务实例一个 McpConnector | ToolProvider、工具映射和结果投影 | 握手、工具目录、调用身份、授权、收据 |
| ./context | 每叶一个 Compactor 和一个 SessionMemory 绑定 | ContextContributor、ContextPolicy、ToolPresenter、PrefixPolicy | 实际编码、预算、检查点提交、失效 |

## Agent Resource SDK

[资源准备契约](agent-resources.md)规定五个端口和 Git、SVN、P4 的实现边界。
在根运行进入分类或规划前，按工作区策略固定可信来源，按声明枚举目录，验证增量并提交资源快照。
SkillSource 从节点可见的快照读取，不能重新扫描工作区。资源提供者只交付引用，激活、读取和工具授权分别检查。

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

SessionSpec 固定资源快照 ID 和指纹、角色、版本、模型绑定、Skill 清单、工具表、上下文策略、沙箱租约和资源上限。
AgentEvent 带本地序号、节点、尝试、叶、回合、父调用、类型和受限内容引用。InputCommand 包含
operationId、executionId、expectedLeaf、正文引用和过期时间。服务端只给同一活动尝试排队。
客户端拿到 accepted 表示已持久化，真正进入输入时另记 consumedAt 和回合。失效或取消记 discarded 和原因。

```mermaid
flowchart TD
  A[打开或恢复固定叶] --> B[检查取消和待处理输入]
  B --> C[检查进展和预算并准备输入]
  C --> D[预留并发送模型请求]
  D -->|临时故障| R{允许补试吗}
  R -->|等待或切链| C
  R -->|否| L
  D -->|响应有效| E{存在完整工具调用吗}
  E -->|是| F[查重并按权限执行和配对]
  F --> G[记录回合和工具收据]
  E -->|否| G
  G --> H{下一步建议}
  H -->|继续或纠偏| B
  H -->|等待专项| I[记录检查点并释放并发槽]
  I -->|依赖满足| A
  H -->|候选就绪| J[验证引用与必要检查]
  J -->|限次补证| B
  J -->|合法| K[Pi 收束、退出和宿主验收]
  H -->|中止或预算耗尽| L[停止派发、对账和清理]
  B -->|撤权或取消| L
```

1. 宿主在 session.open 或 resume 装配受信扩展，绑定事件，再启动一次 run。图中的回合由 Pi 推进，
   LoopPolicy 只能在允许的边界提交建议。插件不能另套请求循环。每个节点只能有一个活动 run 持有 fence。
2. 先处理强制取消和过期，再处理纠偏、工具结果、依赖结果及追问。纠偏在可中断的安全点送达，
   已派发工具先落终态。followUp 在当前工作收束后开启下一回合，未消费输入阻止静默成功。
3. 对照 [Pi 扩展类型](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/extensions/types.ts)，
   before_agent_start 只接受宿主合成的最终补丁。context 与 context_with_system 共享同一变换版本。
   tool_call 可阻断，受限参数改动在桥内应用并重验。tool_result 只投影可见结果。
   message_update 用于流式回放，message_end 不能同时再算一次已结算请求。
4. 每次 turn.run 终态后检查新证据、未决事项与剩余次数。wait 要求声明可达依赖和期限，
   不占模型并发槽。continue 必须有新材料、用户输入或明确修复目标。宿主按[循环和重试规则](loop-guard.md)
   检查工具周期、图回边与连续停滞。达到软限制时最多一次禁用工具收束，达到硬限制立即停止新派发。
   必需验证器全部通过且没有未结工具才允许 settle。agent_before_settle 可建议补取，agent_settled
   与 Worker 正常退出共同构成可验收条件。退出失败时保留候选供调查，不发布。
5. 中断先落取消状态，再用独立清理期限通知引擎、MCP 和子任务。只从已提交叶与已核收据恢复。
   原尝试的 late event 仅进入诊断。已发送而无确定回执的写操作不能重做。

## Skill

[Agent Skills 规范](https://agentskills.io/specification)和 [Pi 的 Skill 说明](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/skills.md)使用渐进式披露。
先展示名称和说明，激活后加载正文，引用资料按需读取。现有评审包能复制 SKILL.md 正文，
不能假设同目录的 references 或脚本已经复制。目标平台按来源分别处理。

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

[技能路由规范](skill-routing.md#配置和插件接入)补全同一子路径的 SkillSummarizer、SkillIndex、
SkillChoice 和生成、检索、发布协议。AutomaticSkill 只供受限的选择器使用。id 是宿主颁发的会话内别名，
映射到已冻结的技能、版本和摘要，不能反查原始存储。只向模型提供 VisibleSkill，不传规则序号和路径引用。
taskRef 只含当前节点可用的任务线索。选择器可排序和缩小候选，不能激活正文。

- 安装时声明 skills 资源根、固定版本、适用角色、路径条件、语言与依赖。解析 frontmatter，
  核对目录名、name、description、编码与字节上限。按[文档头规则](skill-invocation.md#目标格式与匹配顺序)
  编译 paths。PathDecision 由宿主生成，规则序号从零起算，路径引用按权限过滤。插件不能伪造命中。
  以 owner、name、digest 区分版本。
  两个相同显示名须显式别名，物化路径碰撞、依赖环、越界链接和不准访问的引用在预检拒绝。
- 每个任务汇总部署、工作区和仓库来源。仓库内容只作为该 revision 下的不可信说明。
  仓库资源经 RevisionSource.readRange 读取，随包资源经锁定制品读取。记录授权和摘要。
  旧包只有正文时不猜测相对路径，更不能从宿主当前目录回退。缺必需资源阻塞，缺可选资源标出未激活原因。
- [调用策略和手动入口](skill-invocation.md)定义 InvocationPolicy。skill.discover 分开管理、手动和自动目录。
  `disable-model-invocation: true` 排除所有自动选择，含 force_skills。skill.select 只处理自动候选，
  宿主固定[全局与工作区分流结果](skill-routing.md#全局默认值与工作区开关)。规则组由宿主按路径与预算选用，
  不运行 SkillSelector 或开放自动选技工具。路由组核验规划建议和执行阶段的补选。两组都合并强制项、
  必需项与已核实的 skill.invoke 命令。
  先去重再按依赖顺序装载。skill.activate 校验并登记实际装载。允许没有可选项。
  必需项装不下时走容量处理，可选项延迟激活。子 Agent 重新筛选，不继承父会话正文。
- skill.read 只允许按已登记的 resourceId 分页。allowed-tools 只能缩小现有工具集。
  scripts 不因出现在清单里而获执行权，必须映射部署批准的工具和沙箱。禁止将仓库说明覆盖平台保护层。
- skill.deactivate 在角色结束、策略撤销或上下文替换时清除活动引用，保留版本和消费记录。
  恢复先检查[来源代次和撤销记录](skill-summary-lifecycle.md)。已删除或换版的生成摘要禁止恢复，
  受影响的上下文从干净边界重建。Admin 显示候选、选中原因、
  本轮实际装载、资源读取、消耗和停用原因。Skill 专属提示和样例由所属包维护。

## MCP

[项目清单](../../../packages/mcp-output/package.json)对应本地 SDK 1.32.3，安装版声明的最高协议为 2025-11-25。
本版桥固定使用该版[初始化](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[工具](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)与[取消语义](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)。
[较新协议的版本协商](https://modelcontextprotocol.io/specification/latest/basic/lifecycle)已区分逐请求元数据与旧握手，不能把本版握手强行套用到所有服务。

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

1. MCP 客户端方向由管理员登记 stdio 程序或 Streamable HTTP 端点、协议范围、凭据用途、允许工具和上限。
   首版发送 initialize，核对版本、能力及响应后通知 initialized。拒绝不支持的组合。
   新协议只允许独立且测试通过的连接器。未授权的 sampling、roots、elicitation、资源和提示请求默认拒绝。
2. 分页 tools/list，检查游标不循环、数量和总字节有界、输入输出 schema 可校验。
   本地 ToolProvider 和远程工具统一映射到 `instance + canonicalId + version`，冻结 Pi 名、MCP 名和摘要。
   列表变化通知只准备下一代，撤权立即阻断。首轮前必须等 ready，缺必需工具拒绝创建会话。
3. 服务端方向将同一目录投影给获权的 MCP 客户端。每次 tools/call 重新授权，下游不接受客户端提供的身份、
   目标 URL 或路径策略。映射 JSON-RPC requestId 与模型 toolCallId，保持两个命名空间独立。
   校验参数与效果类别，写操作先持久化意图。工具自称只读不能替代部署策略。
4. 进度单独转发，最终返回检查 content、structuredContent、isError 与 schema。协议错误与工具业务失败分别记录。
   [超长回包](context-execution.md#工具输出如何进入模型)先保存受限内容再投影。
   断流后只读调用可以按冻结参数重试。写入未知先查收据，不能因 MCP 报错就推定未执行。
5. 普通在途请求按协议发 notifications/cancelled。初始化失败关闭传输。首版不启用 task-augmented 请求。
   超时撤回句柄并回收子进程，迟到回复不得覆盖已接受终态。关停释放订阅、句柄、临时目录和租约。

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

Stage 只允许 filter、rank、pack。collect 返回候选段，retrieve 补授权证据，随后分阶段改写。
补丁的 expectedDigest 匹配阶段输入，宿主对同一批次整体校验后原子应用，后续插件看到新摘要。
Segment 的 required、trust、权限和来源由宿主校验，禁止自行降低保护级别。Cut 绑定连续范围、
首个保留条目、保护 ID、配对和预算。CandidateLeaf 只是候选，由宿主检查后发布。
VisibleResult 带完整性、可见范围、正文、引用、下一游标和状态。例外和失败仍要生成可见终态。
[算法](context-execution.md)和[前缀策略](context-cache.md)分别管内容正确性和可复用性。

### 插件调用次序

下表每个阶段都对应 [before 和 after](sdk.md#成对钩子)，表中只写操作名。
宿主按父子关系记录阶段，不把包的观察事件再次解释成模型或工具请求。

| 发起点 | 先后关系 | 拒绝时处理 |
| --- | --- | --- |
| 根运行准备 | source.resolve → resource.discover → 各来源枚举和增量获取 → resource.resolve → resource.snapshot → 分类与规划 | 必需资源缺失时阻塞。快照提交前禁止向评审模型发送。接管核验原快照 |
| 会话准备 | session.open → skill.discover → mcp.connect → mcp.discover → 冻结节点目录 → loop.run | 反向关闭已打开的连接，必需资源不完整时不启动该节点的模型调用 |
| 进入回合 | turn.run → input.consume → skill.select → 按已批准计划 skill.activate → prompt.resolve → prompt.patch | 未消费命令仍在队列。已消费的消息随检查点恢复，禁止重复应用 |
| 任务中补选 | 在工具调用内按需 skill.search、skill.describe → 模型提交 ID → skill.select 复核 → 下一安全边界 skill.activate | 空选择继续。超范围、过期或依赖不满足时返回受限原因，不发布正文 |
| 构造输入 | context.collect → retrieve → filter → rank → pack → measure → 按需 cut、compact、validate、checkpoint → model.prepare → 最终复测 → loop.guard → model.request | 不能装入时按硬上限恢复。没有通过最终复测的消息不得进入出口 |
| 请求失败 | model.settle → 评估重放安全 → model.retry → 等待或切链 → 复验后再次发送 | 仅宿主能重试。先查已发出的工具，禁用隐式重传。每次发送独立结算 |
| 执行工具 | tool.invoke 内先重验参数并调用 loop.guard → 可选 mcp.call → 落实际收据 → tool.present → 整组配对 | 拒绝也生成与原调用 ID 匹配的安全错误结果。原收据和实际可见视图分开保存 |
| 结束回合 | model.settle 按物理请求结算，待工具结果完整后结束 turn.run，再 loop.decide → loop.guard | 未决写入先对账。剩余预算不足时停止派生 |
| 正常收束 | loop.settle → session.checkpoint → session.close → 宿主验收 | 清理中逆序停用 Skill 和 MCP，异常退出保留诊断，不能把会话检查点当成功报告 |

表中只列入口顺序。外层 after 在其拥有的操作结束后产生。model.settle 可在最终用量到达时立即完成，
不需要等待工具组。并发请求按调用 ID 分别记录时间和因果关系。

## 最小装配与一致性测试

一个受审的领域包可同时提供 Skill、回合策略和只读证据。清单声明对应 provides、依赖和权限，
在 activate 中显式注册。下列常量从 SDK 和插件清单生成，具体实现按工作区配置初始化。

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

测试宿主加载打包制品，执行一次带显式技能、两次只读工具和一次补读的回合。
从实际提供方报文核对自动技能的目录先于正文、仅手动技能在授权前不可见、同一 Skill 只装载一次。
核对调用 ID 与回包配对、分页引用可还原、
撤权后旧句柄不能取回正文。注入进度重复、缺终态、取消、叶切换和卸载故障。
断言未出现第二个 loop、越权脚本、重复副作用或释放后仍活动的订阅。
