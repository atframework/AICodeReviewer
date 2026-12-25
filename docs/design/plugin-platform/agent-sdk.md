# Agent 基础 SDK

[Pi 引擎](../../../plugins/engine/pi/src/index.ts)已经使用会话和设置管理器。下一步由 Pi SDK 推进模型与工具回合，由宿主管理准入、预算、恢复和结果验收。技能、资源、MCP 和上下文插件通过下列端口参与各阶段。

为此，`@aicr/plugin-sdk` 将这五个基础能力拆分为独立子路径，脱离服务端应用单独发布。每个子路径均提供端口接口、请求与响应 schema、事件常量以及一致性测试向量。下文给出的 TypeScript 签名省略了公共类型导入，所有方法共享同一套 [Call、Receipt 与错误规范](ports.md#共享类型和错误)。所有回调均由宿主调度，插件无法直接触及底层 Pi 会话对象、宿主机文件句柄或密钥。[成对钩子协议](sdk.md#成对钩子)为每个操作统一生成 `before` 与 `after`，只读进度帧不具备修改权。

| SDK 子路径 | 单选实现 | 可组合扩展 | 宿主统一掌管的边界 |
| --- | --- | --- | --- |
| `./agent-resources` | `ResourceSnapshot`、`ResourceMaterializer` | `ResourceDiscovery`、`ResourceResolver`、`ResourceLifecycle` | 来源信任判定、快照提交、节点权限控制与跨插件失效 |
| `./agent` | 每个多轮节点绑定一个 `AgentEngine` | `LoopPolicy`、`ProgressPolicy`、输入建议、收尾校验器 | 唯一主循环、取消、租约、配额记账与最终状态提交 |
| `./skills` | 按绑定选择 `SkillSource`、`SkillSummarizer`、`SkillIndex`、`SkillSummaryRetention` | `SkillSelector`、资源过滤器 | 可见范围、版本固定、目录合成、激活加载、撤销与清理核验 |
| `./mcp` | 每个服务实例一个 `McpConnector` | `ToolProvider`、工具名称映射与回包投影 | 协议握手、工具目录冻结、调用 ID 关联、授权与执行记录 |
| `./context` | 每个会话节点绑定一个 `Compactor` 与一个 `SessionMemory` | `ContextContributor`、`ContextPolicy`、`ToolPresenter`、`PrefixPolicy` | 最终序列化编码、窗口上限、检查点提交与失效清理 |

## Agent Resource SDK

[评审前资源快照规范](agent-resources.md)详细定义了五个资源端口以及 Git、SVN、P4 的版本边界。在评审任务进入分类或规划前，宿主先按工作区策略固定可信来源，汇总各插件声明并增量拉取资源，校验无误后提交资源快照。`SkillSource` 只从当前节点有权访问的快照中读取内容，禁止重新扫描本地工作区；资源提供者只交付受权引用，后续的技能激活、附属文件读取和工具调用权限均另行逐次校验。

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

### 正式入口的人工输入

Admin 在 `/api/admin/runs/<id>/inputs` 获取当前计划里可接收输入的主审与专项节点。提交时指定 `nodeId`、`planVersion`、`expectedLeaf`、`operationId`、`kind` 和 `text`。调用者须有工作区评审查看权限及对应的 `review:steer` 或 `review:followUp` 权限。服务遮蔽正文中的密钥并将正文加密存入评审详情。同一操作 ID 和相同内容返回已有回执。节点位置或正文发生冲突时返回 `409`。待处理命令保留 30 分钟，消费前复核操作者权限。

Pi 在工具批次完成后读取纠偏，追问等当前会话循环结束。宿主把已进入 Pi 分支的输入 ID 和会话检查点一起提交。进程恢复时沿用同一输入记录。节点关闭和接收输入检查同一行的版本，防止报告提交时遗落已受理命令。取消或失败后的待处理条目在管理端显示为作废。命令正文、检查点和临时节点数据随评审详情到期删除。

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
  J -->|通过| K[Pi 收尾、会话关闭与宿主验收]
  H -->|中止或额度耗尽| L[停止派发、对账并清理]
  B -->|权限撤销或取消| L
```

1. **单一主循环**。宿主通过 `open` 或 `resume` 装配可信扩展和监听器，一次启动或恢复只调用一次 `AgentEngine.run`。引擎通过 [Pi SDK](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/sdk.md) 的 `createAgentSession` 创建会话，显式提供受控资源加载器、工具、设置和会话管理器，禁用工作目录隐式发现。首轮提交任务，后续回合由 Pi 推进。`LoopPolicy` 只在允许的切入点提出建议。
2. **输入优先级**：每轮开始先检查强制取消与超时，再按顺序处理人工纠偏（`steer`）、工具返回、依赖结果和追问（`followUp`）。人工纠偏在可安全中断的边界注入，已派发的工具调用先完成结果落库；追问则在本轮工作收尾后开启下一回合，只要存在未消费的人工输入，就禁止任务静默结束。
3. **与 Pi 1.9.0 事件映射**：对照 [Pi 扩展类型定义](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/extensions/types.ts)，`before_agent_start` 只接收宿主合成后的最终补丁；`context` 与 `context_with_system` 共享同一变换版本；`tool_call` 允许拦截调用，允许修改的参数在宿主桥内校验后生效；`tool_result` 只负责投影 Agent 可见的回包视图；`message_update` 仅用于流式回放，`message_end` 不对已经结算过的请求重复计费。
4. **继续、等待与收尾**：每轮 `turn.run` 结束后，宿主检查是否产生新信息、还有哪些未决检查项以及剩余次数。选择 `wait` 时必须声明可达的依赖 ID 与截止时间，等待期间释放模型并发槽；选择 `continue` 时必须有新资料、新人工输入或明确的修复目标。宿主按[循环与重试规则](loop-guard.md)拦截工具死循环、流程无效回退和连续停滞——达到软阈值时最多允许一次禁用工具的收尾总结，达到硬上限立刻停止新派发。只有必需校验器全部通过且没有未结工具时才允许 `settle`；`agent_before_settle` 可提出补充核查建议，收到 `agent_settled` 并确认会话正常关闭后，宿主才验收草稿。使用隔离进程时还须验证该进程正常退出。负责领取任务的服务 Worker 继续运行。异常退出时不能直接发布草稿。
5. **中断与恢复**。取消先落库并关闭请求出口，再按清理时限通知引擎、MCP 服务和子任务。失去租约的进程不得提交检查点，迟到回执只交给当前持有者对账。

### 会话与工具的调用关系

图中展示多轮主审和专项共用的调用路径。实线表示调用，虚线表示输入或返回的记录。单次结构化专项从宿主直接调用同一个模型端口，跳过会话初始化。

```mermaid
flowchart TD
  N[Graph 派发已授权节点] --> Mode{执行方式}
  Mode -->|多轮| E[AgentEngine 打开或恢复会话]
  Mode -->|单次| Provider[受控 ModelProvider]
  E --> Pi[createAgentSession]
  Snapshot[可信指令、技能目录和固定快照] -.-> Pi
  Pi --> Context[按回合处理上下文与压缩]
  Context --> Provider
  Provider --> Model[pi-ai 或厂商适配器]
  Model -.->|响应和用量| Host[宿主记录与检查点]
  Pi --> Tools[冻结的工具目录]
  Tools --> Auth[工具前置检查与参数验证]
  Auth --> File[本地文件与固定版本检索]
  Auth --> MCP[pi-mcp-adapter 与宿主 MCP 客户端]
  Auth --> Web[受控公网查询]
  MCP --> Remote[已登记的外部 MCP 服务]
  File -.-> Host
  Remote -.-> Host
  Web -.-> Host
  Host -.->|经授权的可见结果| Pi
```

| 边界 | 谁决定能否继续 | 哪些信息回到会话 |
| --- | --- | --- |
| 资源与技能 | 宿主按固定快照、角色和最新权限过滤。仅手动触发的技能需要本节点的显式授权 | 初始提供可见目录。选择并复验后才交付正文，附属材料按需读取 |
| 模型与缓存 | 宿主核对限额和请求出口。上下文插件按[逐次请求规则](context-execution.md#每次请求的状态机)组装稳定前缀与本轮增量 | 记录最终请求、模型返回和提供方报告的缓存用量。不能把本地复用的内容当成模型缓存命中 |
| 工具与 MCP | Pi 工具名和 MCP 方法名映射到同一个工具。执行前再校验路径、效果、授权和租约 | 只交付通过展示策略处理的回包。公网查询不取得仓库文件权限，文件读取不自动获得公网访问权 |
| 循环与汇总 | Pi 推进单个会话，宿主在派发点和回合边界检查取消、进展与总期限 | 返回核查结果或明确的未覆盖范围。任何会话都不能直接提交正式报告 |

### 从 Pi 事件到宿主记录

| 执行位置 | 接入方法 | 可验证的结果 |
| --- | --- | --- |
| 模型 | `ModelRuntime.registerProvider` 将会话模型绑定到宿主授权的模型端口。优先使用 `pi-ai` 的请求转换和流式解析，直连结构化请求也经过同一出口 | 调用前核对取消、租约、权限、预算和逻辑请求号。禁用会话、厂商 SDK 与传输层的叠加重试，退避只使用 `SharedRetryBudget` |
| 工具 | 将唯一工具定义映射到 Pi。`tool_call` 和 `tool_result` 分别承接执行前检查与执行后投影。使用底层 [Agent Core](https://github.com/earendil-works/pi/blob/v1.9.0/packages/agent/README.md) 时对应 `beforeToolCall` 和 `afterToolCall`，同一调用只经过一组钩子 | 拒绝调用时返回受控错误。并行工具按实际完成时间记录，给下一轮的结果按原调用顺序和 `toolCallId` 配对。保存授权范围内的原始结果和模型可见版本 |
| 回合结束 | 在回合边界检查停止条件，底层适配使用 `finishTurn`。出口在每次交给传输层前再次检查 `AbortSignal` 和有效租约 | 即使 SDK 在取消后又进入流式回调也不向外发送。压缩只交给一个已选策略，禁止 SDK 与宿主重复压缩、重复记账 |
| 会话结束 | 解绑事件，释放工具和凭据句柄，核对用量并关闭会话 | 实时事件、检查点和结算记录使用同一组调用 ID。引擎只返回草稿和结束原因 |

### 工具调用与中断恢复

以[回放设计稿](spec.md#计划修订和回放)中的 `tool-27` 为例。上游工具读取了 180 行，模型本轮只需其中第 32–56 行。是否把这段内容带到下一轮，要等上下文组装完成后才能确认。

```mermaid
sequenceDiagram
    participant P as Pi 会话
    participant H as 宿主工具入口
    participant T as 文件或 MCP 工具
    participant L as 回执与内容存储
    P->>H: tool_call，附调用 ID 与参数
    H->>H: 执行 tool.invoke.before，复核授权与作用范围
    alt 拒绝调用
        H->>L: 记录拒绝原因，保留原调用 ID
        H-->>P: 返回受控错误，不执行工具
    else 放行
        H->>L: 登记派发意图及读写属性
        H->>T: 发送请求并关联传输 ID
        T-->>H: 返回原始结果
        H->>L: 保存脱敏原始结果和执行回执
        H->>H: tool.invoke.after 只读观察
        H->>H: 运行 tool.present 并校验可见范围
        H->>L: 保存展示片段、来源与后续读取引用
        H-->>P: tool_result，按原 ID 配对
        P->>H: 汇总本轮所有工具回包
        H->>L: 保存完整回合与当前分支
        H->>H: 复核取消、额度、压缩和窗口
        H->>L: 允许发送时才登记下一次请求清单
    end
```

| 中断时留下的记录 | 下一步 | 禁止的动作 |
| --- | --- | --- |
| 只有工具参数，尚未完整解析 | 保留中断标记，按模型重试规则恢复 | 执行半截参数 |
| 已有派发意图，未收到回执 | 先核实是否发出和是否生效。不能确认的写入转对账 | 把连接中断当作执行失败并自动重写 |
| 已有原始结果，尚无可见回包 | 复验当前权限，再从原结果运行展示步骤 | 重新调用已完成的外部工具 |
| 快工具已完成，慢工具仍在等待 | 逐个核对本轮调用，补齐结果后按原调用顺序交付 | 按完成顺序错配调用 ID，或重复执行快工具 |
| 回包齐全，下一轮尚未发送 | 从保存的会话分支继续。被撤权的内容按资源规则停止使用 | 重发初始提示词，或把下一轮预览记为已经发送 |

超长、二进制、分页和截断规则见[工具输出处理](context-execution.md#工具输出如何进入模型)。原始回包、展示回包与最终输入分别验证 T04、T13、T26、T105–T107、T110。

### 跨进程继续会话

1. 保存会话头、增量条目和当前 `leaf`，同时记录计划版本、节点尝试、上一条已提交事件序号、压缩边界、人工输入消费位置以及工具和费用账本引用。内容按工作区存放，先写不可变正文，再在有效租约内提交引用和进度。进程内缓存丢失不影响恢复。
2. 接管后校验固定版本、插件锁、授权和剩余额度，按当前分支重建 `SessionManager`。核对最后一条完整消息以及该回合的全部工具 ID。已经完成压缩的分支从已保存的摘要和保留区间继续，未提交的压缩结果丢弃。
3. 工具回包齐全后，从该检查点调用 `session.agent.continue()`，不重发初始提示。只有助手的调用消息时，先查每个工具的派发记录。已确认的调用补入原回包，未发出的调用重新校验后执行。已发出且结果未知的写操作先对账，无法判定就阻塞。固定版本的只读调用满足重试条件时才可重试。
4. 已收尾的会话只恢复验收和提交。断流残片保留供诊断，不作为完整消息继续。检查点、正文和索引按[详情保留规则](sdd.md#日志流和清理)清理，撤权立即停止访问。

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
- **发现、分流与激活**：`InvocationPolicy` 定义见[调用策略规范](skill-invocation.md)。`skill.discover` 严格区分管理清单、手动菜单和自动目录，`disable-model-invocation: true` 的条目从所有自动流程（包括 `force_skills`）中剔除。`skill.select` 只面向自动候选，并严格执行评审任务固定的[分流结果](skill-routing.md#全局默认值与工作区开关)：规则组由宿主按路径规则和配额加载，不调用 `SkillSelector` 也不暴露技能选择工具；路由组则校验规划建议与执行期补选。两组都同样合并已授权的强制项、必需项和用户显式 `skill.invoke` 命令，先去重再按依赖顺序加载，`skill.activate` 复验并登记实际加载版本（允许结果为空）。必需技能装不下时进入上下文容量处理，可选技能延迟加载；子 Agent 独立筛选自身目录，不继承父会话正文。
- **附属文件与停用**：`skill.read` 仅允许按登记的 `resourceId` 分页读取；`allowed-tools` 只可缩减当前工具集，不能扩权；技能包内的脚本不会因为出现在清单里就获得执行权限，必须映射到管理员批准的工具与沙箱；仓库说明严禁覆盖平台保护规则。角色结束、权限撤销或上下文替换时，通过 `skill.deactivate` 清除活动引用并保留版本与消耗记录。任务恢复前须先核对[来源版本与撤销记录](skill-summary-lifecycle.md)，已删除或换版的生成摘要严禁恢复，受影响的上下文从干净边界重建。Admin 清晰展示候选列表、选中原因、本轮实际加载版本、引用读取、token 消耗与停用原因；技能自带的提示词与示例由对应插件包维护。

## MCP

[依赖锁](../../../pnpm-lock.yaml)中的 MCP SDK 为 `1.32.3`，对应声明的最高协议版本为 `2025-11-25`。本版协议桥固定遵循该版本的[生命周期初始化](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[工具定义](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)与[取消机制](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation)。由于[后续新版 MCP 协议](https://modelcontextprotocol.io/specification/latest/basic/lifecycle)已区分逐请求元数据与早期握手流程，不能将本版握手逻辑强套给所有外部服务。

[搜索与 MCP 插件](../../../plugins/tools/search-and-mcp/package.json)直接声明并锁定所用的 [MCP TypeScript SDK](https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/v1.x/docs/client.md)，由它处理 stdio、Streamable HTTP、初始化、分页和取消。宿主只维护一次授权工具目录，`pi-mcp-adapter` 和非 Pi 客户端共享工具 ID、参数校验和调用记录。协议协商失败时禁用该实例，不能回落到无鉴权的直连。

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
4. **回包校验与错误区分**：进度事件单独转发，最终回包校验 `content`、`structuredContent`、`isError` 及输出 schema，协议传输错误与工具业务失败分开记录。[超长结果](context-execution.md#工具输出如何进入模型)先落受控存储再生成可见视图。带旧会话 ID 的 Streamable HTTP 请求收到 `404` 时，使用无会话 ID 的请求重新初始化，再核对协议和完整授权目录。核对一致后，本次只读调用最多再发一次，仍使用原模型工具调用 ID。超时和回复丢失保留未知结果，写操作先查执行记录。[MCP 会话管理](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management)
5. **取消与清理**：运行中的普通请求按协议发送 `notifications/cancelled`；初始化失败直接关闭传输；首版不启用 task-augmented 请求。超时时吊销句柄并终止子进程，迟到的远端回复不能覆盖已落库的结束状态；关闭会话时完整释放订阅、句柄、临时目录与租约。

正式 Streamable HTTP 入口只开放工作区审批的只读工具。同一工具表重新分页时按稳定工具 ID 比较。收到目录变更通知后重新核对，已见目录有差异时结束该连接上的后续调用，并丢弃受影响的迟到结果。新目录在下一次评审重新发现。[MCP 工具列表变更通知](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#list-changed-notification)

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
| 评审准备 | `source.resolve → resource.discover → 各来源枚举与增量拉取 → resource.resolve → resource.snapshot → 分类与规划` | 必需资源缺失时阻塞；快照提交前禁止向评审模型发起任何请求；任务接管须复核原快照 |
| 会话准备 | `session.open → skill.discover → mcp.connect → mcp.discover → 冻结节点目录 → loop.run` | 按逆序关闭已打开的连接；必需资源或工具不完整时拒绝启动该节点模型调用 |
| 进入回合 | `turn.run → input.consume → skill.select → 按已批准计划 skill.activate → prompt.resolve → prompt.patch` | 未消费命令继续留在队列；已消费输入随检查点持久化，恢复时绝不重复应用 |
| 执行期补选技能 | 在工具调用内按需执行 `skill.search`、`skill.describe` → 模型提交技能 ID → `skill.select` 复核 → 下一安全边界执行 `skill.activate` | 模型返回空列表则正常继续；越界、过期或依赖未满足时返回受限原因，不加载正文 |
| 构造模型输入 | `context.collect → retrieve → filter → rank → pack → measure → 按需执行 cut/compact/validate/checkpoint → model.prepare → 最终复测 → loop.guard → model.request` | 无法装入窗口时触发硬上限恢复；未通过最终复测的消息严禁发出 |
| 模型请求失败 | `model.settle → 评估重放安全性 → model.retry → 退避等待或切换候选 → 复验后再次发送` | 仅宿主有权重试；先核对已发工具状态，禁用底层隐式重传；每次发送独立结算 |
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
