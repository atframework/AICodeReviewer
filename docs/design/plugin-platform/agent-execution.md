# Pi 运行器、任务拆分与专项 Agent

目前[内置 Worker](../../../packages/agents/src/builtin-worker.ts) 已经能够拉起 Pi 会话，[普通评审根图](../../../packages/server/src/hosted-review-dag.ts)支持单节点运行；但另一方面，[前台委派](../../../packages/agents/src/builtin-subagents.ts)只有单个执行槽，[影子评审](../../../packages/server/src/candidate-shadow.ts)又会绕开主会话直接调用[专项批次](../../../packages/server/src/specialist-review.ts)并发请求模型。本次重构的目标，是让主审、前台委派和各类专项共享同一套权限、配额、源码依据和结果账本，同时保留单节点评审的低开销主路径。

## 三个内置扩展

| 已锁定依赖 | 现有接线方式 | 重构后的所有者与接口边界 |
| --- | --- | --- |
| [`pi-mcp-adapter`](https://github.com/nicobailon/pi-mcp-adapter) 7.0.1 | [桥接代码](../../../packages/agents/src/builtin-mcp.ts)在会话内挂载宿主管理的适配器 | `engine/pi` 装配该适配器，各工具插件提供 `ToolDefinition`；宿主按会话生成仅含已授权方法的服务，冻结工具名与 schema |
| [`pi-web-access`](https://github.com/nicobailon/pi-web-access) 0.49.0 | Worker 按配置加载 `web_search`，实际请求交由宿主出口 | `tools/web-search` 统一管理查询策略、提示、提供方路由与受限出口；Pi 路径直接复用发布包，其他 MCP 客户端也投影同一能力 |
| [`pi-subagents`](https://github.com/nicobailon/pi-subagents) 0.90.0 | 注册四类临时角色、收紧工具集、发起委派并回收结果 | `engine/pi` 负责版本桥接，`policy/planning` 生成计划，`policy/specialists` 注册角色，`runtime` 统一管理领取、并发限流、回收与汇合 |

**公网搜索统一收敛到 `pi-web-access`**：[现有 8 个内置 MCP 工具](../../../packages/mcp-output/src/server.ts)中的 `aicr.search_code` 检索的是固定仓库源码，继续保留；公网搜索已经走独立的受控路径，不能据此另开一个不受控的 MCP 出口。落地时把 `pi-web-access` 提供的 `web_search` 封装为单次受权调用后端，非 Pi 客户端复用同一受控 Worker 入口。正式切换前，先用锁定发布包实测无交互运行、主动取消与精确计费；若某项不满足要求，则继续沿用宿主直连查询实现，记录具体差异并禁用重复工具。

- **公网搜索安全约束**：入参限定为 `query`、`limit`、`locale`、`providerHint` 和截止时间。发送前剥离未授权源码、凭据和内部标识，拒绝自定义 URL，只放行已绑定的 Brave、Exa、Tavily、SearXNG，按既有错误分类做故障切换并逐次记账。返回结果仅包含标题、URL、摘录、来源与时间，一律标记为不可信外部数据；严格禁用自动网页正文抓取、文件下载、额外模型调用和任意代理。
- **MCP 协议边界**：`initialize`、工具发现与 schema 校验必须在首轮模型请求前完成。SDK 工具 ID 才是规范身份，Pi 名称与 MCP 名称只是映射别名，严禁同名覆盖。外部 MCP 服务的清单、权限和启动参数必须由管理员登记；服务端工具列表更新时触发新配置版本，当前会话出现未登记工具立即拦截；连接中断时取消在途调用并释放传输通道。
- **锁定扩展包解析**：容器镜像中一律从锁定发布产物加载这三个扩展，严禁扫描用户目录或被审仓库。升级依赖版本时，必须用真实包执行注册、调用、取消、进程退出与资源释放测试；上游 README 宣称的新特性只有经过锁定版本实测后才允许启用。

## 专项注册

在任务模型中，**角色（Role）**定义由谁检查哪类问题，**节点（Node）**代表本次评审计划中要产出的一份独立结论，**尝试（Attempt）**代表该节点的一次实际执行。同一角色可在图中复用，节点失败可独立重试。单次分类或结构化检查直接走 `ModelProvider`，需要多轮查阅代码或调用工具的专项则通过 Pi 子会话运行，两者共用以下端口定义：

```ts
type Role = {
  roleId: string, when: Expr, priority: number, mode: "shadow" | "parallel" | "required",
  chain: string, promptRef: string, toolSet: string[], outputSchema: string,
  maxCalls: number, timeoutMs: number, conflicts: string[], executor: "single" | "pi"
}
type Match = { roleId: string, result: "yes" | "no" | "unknown", evidenceIds: string[], reasonCode: string }
type Node = {
  id: string, roleId: string, dependsOn: string[], inputRefs: string[],
  questionRef: string, contractRef: string, required: boolean, budgetRef: string
}
type RoleCatalog = { roleId: string, snapshot: string, skills: VisibleSkill[], truncated: boolean }
type Plan = {
  version: number, nodes: Node[], maxParallel: number, deadlineMs: number,
  skillChoices: SkillChoice[]
}
type Report = {
  nodeId: string, attemptId: string, revision: string, state: "finding" | "none" | "partial",
  checkedRefs: string[], uncoveredRefs: string[],
  findings: { anchor: string, cause: string, mechanism: string, claim: string,
              evidenceIds: string[], counterEvidenceIds: string[] }[], usageRefs: string[]
}
interface Specialist {
  describe(call: Call): Promise<Role>
  match(input: Features, call: Call): Promise<Match>
  prepare(input: Node, call: Call): Promise<TaskInput>
  parse(input: OutputRef, call: Call): Promise<Report>
}
interface Planner {
  propose(input: {
    features: Features, matches: Match[], budget: Limit, catalogs: RoleCatalog[]
  }, call: Call): Promise<Plan>
  revise(input: {
    plan: Plan, reasonCode: string, completed: string[], catalogs: RoleCatalog[]
  }, call: Call): Promise<Plan>
}
interface Joiner {
  group(reports: Report[], call: Call): Promise<CandidateGroup[]>
  verify(group: CandidateGroup, call: Call): Promise<Verification>
  compose(input: { reports: Report[], checks: Verification[] }, call: Call): Promise<Draft>
}
```

插件通过清单声明 `specialist` 端口，按 `roleId` 注册角色及配套模板资源。下面是工作区启用 `migration` 专项的配置示例。触发条件语法为单个 `all`、`any`、`not` 或叶子条件；叶子节点的字段名、运算符与值类型来自 SDK 字典。路径统一为以 `/` 分隔的仓库相对路径，重命名文件同时匹配新旧两侧，并限制表达式深度和条目数。求值采用三值逻辑：缺失字段返回 `unknown`，`not(unknown)` 仍为 `unknown`，`all` 遇 `no` 短路为 `no`，`any` 遇 `yes` 短路为 `yes`，其余不确定情况需要补充核查。

```yaml
# 指定迁移专项的角色标识
roleId: migration
# 设置启动专项的条件
when:
  # 以下条件须同时满足
  all:
    # 检查本次变更涉及的文件路径
    - field: paths
      # 任一路径符合指定模式即匹配
      op: anyGlob
      # 只匹配 migrations 目录及其子目录
      value: "migrations/**"
    # 检查本次变更的风险标签
    - field: risks
      # 要求标签列表包含指定值
      op: contains
      # 匹配破坏性变更
      value: destructive
# 标记为必需专项，未完成时禁止发布成功报告
mode: required
# 指定运行专项的 Agent 执行器
executor: pi
# 同等必需程度下，数值越大越优先
priority: 80
# 指定专项使用的模型链
chain: data-review
# 引用该专项的提示词模板
promptRef: aicr.policy.specialists/migration
# 列出专项可用的工具，实际权限仍受工作区限制
toolSet: [aicr.get_review_context, aicr.fetch_more_context]
# 指定验收专项报告的数据格式
outputSchema: specialist-report-v1
# 限制专项实际发送的模型请求数，含重试
maxCalls: 640
# 限制专项执行时长，单位为毫秒
timeoutMs: 21600000
# 列出不能同时运行的角色，空列表表示未声明互斥
conflicts: []
```

上面这个工具型专项允许最多 640 次物理模型发送、最长 6 小时，同时仍受单节点回合上限、根评审总发送数、剩余时长及费用限制约束（配置上限不代表预先占用 640 次名额）。单次结构化专项只发起一次逻辑决策，网络传输重试统一走[模型重试机制](loop-guard.md)。

迁移基线沿用[现有业务风险规则](../../../packages/server/src/review-business-risk.ts)，覆盖访问控制、部署、并发、兼容性、配置、性能、数据迁移、恢复和内存安全九类专项。既有影子专项迁移后保持 `shadow` 模式，升格为正式并行或必需专项必须由管理员显式发布工作区策略。主审发起的 `evidence`、`contract`、`state`、`fix` 四类定向核查作为受限子节点运行，默认工具集为空。任何专项角色都无权自行发布报告、修改权限或递归派生子任务，平台也绝不从被审仓库自动注册专项角色。

## 计划、并发和汇合

任务规划直接消费[根运行的资源快照](agent-resources.md)。在进入规划前，宿主先固定专项触发条件、角色版本、提示词模板和工具依赖，直到节点派发时才向对应节点加载所需正文。触发重规划时，沿用原资源快照并与当前最新权限取交集，已被撤销权限的角色不可再被领取。

1. **特征提取与角色匹配**：固定代码 diff、适用版本、CI 绑定和来源权限，由确定性规则和经授权的分类器产出带出处的 `Features`。`specialist.match` 前置钩子可补充核实信息，后置钩子逐项记录匹配结果。若必需专项匹配结果为 `unknown`，必须先补充核查或显式阻塞。匹配结果按角色、待查问题和代码范围去重，排序时必需项优先，其次按 `priority` 降序与稳定 ID 排列；若两个必需角色声明互斥则拒绝该计划，被淘汰的可选项需记录原因。
2. **任务拆分与计划校验**：无跨域依赖且不需要独立复核时直接走单节点评审；否则允许规划器拆分出互不依赖的问题、输入范围、前置依赖节点与验收条件。宿主对生成的计划做全面校验：检查 DAG 无环、引用闭包完整、终点可达、工具集在授权范围内、无并发写冲突，且深度、并发度与总费用均在限额内。计划中不得夹带网络地址、可执行代码、模型密钥或越权身份。重规划采用 `expectedVersion` 条件更新，已完成节点不可篡改。触发重规划、委派或验证退回前，由[循环保护](loop-guard.md#何时扣减)检查是否反复卡在同一缺口；初始计划与重规划分开计数，重规划用完后仍保留已有效节点，但若新增必需项无法覆盖则标明缺口。每个新节点拥有独立的[技能目录与手动授权](skill-invocation.md)，不能沿计划继承父节点的激活状态，但统一沿用根运行的[分流分组](skill-routing.md#分流与规则对照)：规则组不给规划器传入技能候选（`catalogs` 与 `skillChoices` 均为空数组），由宿主按路径与配额直接加载；路由组按角色传入过滤后的 `VisibleSkill`，由规划器按[技能路由协议](skill-routing.md#在规划和执行阶段选用)为每个新节点返回一项 `SkillChoice`（不选时 ID 列表为空），宿主按提案绑定的目录快照逐项校验归属和候选 ID，解析为精确版本锁并在派发前按目标节点复验，严禁跨节点重放技能 ID。单次模型节点必须在发送前确定所加载技能，需要动态检索或补选的场景交由带工具的 Pi 节点执行。只有当单节点仍能覆盖全部必需检查时，规划失败才允许回退到单节点模式。
3. **配额预留**：在常规额度内优先为主审、汇总、独立核验和必需子节点预留份额，有余量再分配给可选专项；所有预留与领取动作落库持久化。[冗余额度](loop-guard.md#怎样使用冗余预留)仅在实际派发前逐动作审批，不计入初始计划分配，可选专项无权申领。逻辑回合按节点分账，模型物理发送、工具意图和重规划则共用根评审账本。最大并发度取工作区、模型、执行器、沙箱和计划声明五者的最小值。重试、摘要、格式修复及额外模型调用一律计入消耗；子节点截止时间取角色时限、父节点剩余时间扣除汇合预留、任务总期限三者的最早值。
4. **并发派发（fan-out）**：前置依赖已全部满足的只读节点同时启动。每个子任务运行在全新会话中，只接收自己的待查问题、固定代码片段、角色提示词、裁剪后的工具子集和父级许可的结果引用；首版不共享可写工作树。现行结构化专项超过 65,536 字节即记为不可用；新平台将固定补丁的单分片上限提升至 1 MiB，同时仍受所选模型剩余输入窗口约束——超过任一上限时按文件、代码符号和 hunk 确定性拆分，保留原始行区间并在汇合时对照覆盖清单核验。遇到缺失行号、触发脱敏遮蔽或补丁缺块时显式记录缺口，严禁拿截断输入得出“无问题”结论。
5. **状态回收与局部重试**：完整保存每次尝试的输入、流式增量、工具记录、检查点、用量与结束状态。节点状态按 `pending → ready → leased → running → succeeded / failed / cancelled / timed_out` 流转，跳过节点另记原因。失败节点按错误类型决定是否新建尝试；只有 `invalid_json`、`duplicate_key`、`schema_mismatch` 等明确许可的格式错误才允许在原依据和剩余时限内做格式修复，无效代码引用或空结果绝不能靠改格式变成“已核验”。
6. **结果汇合（fan-in）**：所有必需节点全部产有效结果后才进入最终验收；可选节点超时后取消其剩余工作并记入未覆盖清单；`shadow` 节点走独立配额并输出对照报告，永不参与正式汇合。专项返回 `none`（未发现问题）时同样必须附带有效的 `checkedRefs`。`Joiner` 按固定版本、代码行定位、根因和触发机制对所有候选问题归组：同一根因合并时保留全部角色出处，结论冲突时保留反证依据。送交独立核验器时只提供代码依据和主张，刻意隐藏支持该主张的角色数量和排序；内存安全专项额外校验适用文件与因果行链。
7. **汇总与唯一提交**：主审接收逐组核验结果（`confirmed`、`refuted`、`insufficient` 或 `unknown`）、支撑依据、分歧点、覆盖范围与开销明细。`compose` 只生成汇总草稿，且每条引用都必须可回查源码。只要仍有必需检查未满足，宿主就阻止提交成功报告，保留原因和可重试状态；验收通过后，由宿主固定唯一最终报告，并在同一事务内写入知识增量作业与外部投递意图。重跑汇总时严格引用同一组已接受的节点版本。

## `pi-subagents` 适配

[`pi-subagents` 的配置与执行机制](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md)及其[扩展事件接口](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md)提供了并行子任务、串行链和结构化委派能力。**AICR 可以借助它拉起子任务和专项**，但宿主仍须清楚每个子任务何时发起了模型调用、读了哪些代码以及谁有权终止它，最终报告合并依然由 `Joiner` 与主审完成。

- **能力上限与工具封锁**：通过扩展包的 runtime agent 注册接口与 capability ceiling 控制子任务权限，工具集合取“全局允许 ∩ 工作区 ∩ 父任务 ∩ 专项角色 ∩ 沙箱能力”的交集。继续禁用通用 `subagent`、`bg_wait`、动态启用和监督类工具，防止模型绕开计划自行派生；会话结束时完整回收注册句柄。
- **一对一尝试映射**：每个节点的每次尝试对应唯一一条委派请求——先落库 `attempt` 并挂好事件订阅，再发出 `SUBAGENT_DELEGATION_REQUEST_EVENT`。建立 `runId/nodeId/attemptId/fence ↔ ownerRunId/nodeId/requestId` 双向映射（`ownerRunId` 为 Pi 所属会话 ID），且 Pi 侧使用本次尝试专属的节点 ID，防止重试误复用仍在执行的旧 ID。请求只接受已注册的 agent、受限工作目录、任务说明、`fresh` 上下文、超时、工具限额和输出格式，默认关闭 skill 和 artifacts。四类定向核查返回纯文本，正式专项要求结构化输出并按固定 schema 解析后复验代码引用。
- **流式用量与结束状态去重**：锁定版本的 `STARTED` 仅表示子任务启动；`UPDATE` 中的 `usage` 是本次尝试的累计快照，必须按到达顺序替换而非逐帧累加。收到 `RESPONSE` 时校验三个关联 ID 与当前租约，每次尝试最多接受一条结束状态。状态为 `completed` 时额外校验报告结构；遇到 `duplicate_node` 先核对在途记录，`structured_output_failed` 计入格式错误，`tool_budget_exhausted` 记入覆盖缺口；无法关联的 `invalid_request` 不得误终止其他在途请求。物理计费以宿主出口去重记录为准，再与子任务结束状态交叉核对，缺失字段保持未知。
- **并发与隔离决策**：将现有单槽位改造为有界并发映射，但启用同会话并发前必须先实测验证：同一 Pi 会话内的两个在途子任务能够彻底隔离上下文、取消信号、输出和逐次模型计费。只有当宿主能够完整拦截子任务的每一次模型请求与工具回包时，才走同会话并发；否则由宿主为每个节点拉起独立的受控 Pi Worker。只返回摘要或总计数字的响应无法满足完整回放要求，且绝不把扩展包的后台任务 ID 当成宿主恢复凭证。
- **取消与故障接管**：取消操作先持久化状态并停止新领取，再向每个活动子任务发送 `SUBAGENT_DELEGATION_CANCEL_EVENT` 并立即中断宿主出口；创建前就已取消的请求直接跳过派发；超时后终止整棵进程树。父任务等待关停完成或显式隔离，迟到的子任务响应不能改写已接受报告。任务接管时核对原租约、Pi 会话节点与已确认回执；不可续传的部分响应标记为截断，只对允许的只读步骤重跑；费用不明的操作单列记账，不能按未消耗把额度全额退回。

## 完整示例

假设某次提交同时删除了一张数据库表的列并修改了对应的回滚脚本。计划 v1 生成四个节点：A（迁移专项）、B（恢复专项）、C（独立核验）、D（主审汇总），其中 A 与 B 并行，C 依赖 A 和 B，D 依赖 C。如果 A 和 B 指向同一代码行与同一根因，C 只做一次独立核验。当 B 为必需专项且发生超时时，Admin 会清晰展示“A 已完成、B 已超时、C 等待中”及当前剩余配额，管理员或调度器触发重试时只重跑 B 的新尝试。如果 B 配置为可选专项，C 仅核验 A 的结论，D 在最终报告中明示“恢复路径未覆盖”。无论 A 与 B 谁先完成，整次评审最终只生成一份正式投递意图。

改造时以[单槽委派测试](../../../packages/agents/test/builtin-subagents.test.ts)、[专项并发测试](../../../packages/server/test/specialist-review.test.ts)和[运行器集成测试](../../../packages/server/test/review-orchestrator.test.ts)作为现行行为基线。新增测试需覆盖乱序完成、重复响应、领取前取消、汇合前崩溃以及旧尝试迟到时撤销权限等故障，确保既能从 Admin 完整还原每个节点的实际输入输出，也能从宿主出口日志独立重算全部费用。
