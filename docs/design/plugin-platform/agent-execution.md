# Pi 运行器、任务拆分与专项 Agent

[内置 Worker](../../../packages/agents/src/builtin-worker.ts) 已经创建 Pi 会话。
[普通根图](../../../packages/server/src/hosted-review-dag.ts)可以只有一个节点。
[前台委派](../../../packages/agents/src/builtin-subagents.ts)只有一个 work 槽，
[影子评审](../../../packages/server/src/candidate-shadow.ts)又会把固定补丁交给
[专项批次](../../../packages/server/src/specialist-review.ts)并发直接调用模型。
改造要让这些调用共享一份权限、预算、证据和终态账本，同时保留单节点的低开销路径。

## 三个内置扩展

| 已锁依赖 | 当前接线 | 目标所有者与接口 |
| --- | --- | --- |
| [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter) 7.0.1 | [桥接代码](../../../packages/agents/src/builtin-mcp.ts)在会话里挂宿主管理的适配器 | engine/pi 装配适配器，tools 各包提供 ToolDefinition。宿主为每个会话生成只含授权方法的服务，冻结名称和 schema。 |
| [pi-web-access](https://github.com/nicobailon/pi-web-access) 0.49.0 | Worker 按配置加载 web_search。请求交给宿主搜索出口 | tools/web-search 持有查询策略、提示、服务路由与受限出口。Pi 路径复用发布包。另有 MCP 客户端时只投影同一查询能力。 |
| [pi-subagents](https://github.com/nicobailon/pi-subagents) 0.90.0 | 注册四个临时角色、限制工具、发委派请求并收集结果 | engine/pi 持有版本桥。policy/planning 产生计划，policy/specialists 注册角色，runtime 负责领取、限流、回收和汇合。 |

**网络搜索可以统一由 pi-web-access 提供。** [现有八个 MCP 工具](../../../packages/mcp-output/src/server.ts)中的
aicr.search_code 检索固定源码。它必须保留。外网搜索已经是独立的 Pi 路径，不能据此再启一个不受控的 MCP 出口。
实现时将包内 web_search 注册为一次授权调用的后端。非 Pi 客户端使用同一受控 Worker 的工具调用入口，
先以真实发布包验证无交互执行、取消和可计量性。无法满足时沿用宿主查询实现，标明具体差异并禁用重复工具。

- 查询参数为 query、limit、locale、providerHint 和截止时间。清除未授权源码、凭据和内部标识，拒绝自定义 URL。
  仅允许已绑定 Brave、Exa、Tavily、SearXNG。按现有错误分类切换并逐次记账。每项结果带标题、URL、摘录、
  来源和时间，标为不可信外部数据。禁用自动网页抓取、下载、额外模型和任意代理。
- MCP 的 initialize、工具发现和 schema 校验须在首轮请求前完成。SDK 工具 ID 是规范身份，
  Pi 名称与 MCP 名称只是映射。不允许同名覆盖。外部服务清单、权限和启动参数由管理员登记。
  server 工具变更触发新代次，当前会话出现未登记工具立即拒绝。断开时取消工具并释放传输。
- 在镜像内从锁定制品解析这三个扩展，拒绝扫描用户目录和仓库。升级用真实包做注册、执行、取消、
  进程关闭和资源发布测试。上游 README 描述的新增能力必须通过锁定版本验证才能启用。

## 专项注册

**角色**描述谁来回答哪类问题。**节点**表示本次计划里要取得的一份答案。**尝试**是节点的一次执行。
角色可在同一张图上复用，节点可以重试。单次分类与结构化专项可以直接使用 ModelProvider。
需要独立取证、多回合或工具的专项通过 Pi 子会话执行。两者共用以下端口。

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

插件清单声明 specialist 端口，按 roleId 注册并附带资源。以下为某工作区选择的角色配置。
条件语法为单一 all、any、not 或叶节点。叶节点的字段、算子和右值类型来自 SDK 字典。
路径用仓库相对路径、斜线分隔，同时匹配新旧名。限制深度和条目数。缺字段产生 unknown，
not 也保留 unknown。all 遇 no 即 no，any 遇 yes 即 yes，其他不确定情形需补证。

```yaml
roleId: migration
when:
  all:
    - { field: paths, op: anyGlob, value: "migrations/**" }
    - { field: risks, op: contains, value: destructive }
mode: required
executor: pi
priority: 80
chain: data-review
promptRef: aicr.policy.specialists/migration
toolSet: [aicr.get_review_context, aicr.fetch_more_context]
outputSchema: specialist-report-v1
maxCalls: 640
timeoutMs: 21600000
conflicts: []
```

示例的工具型专项允许最多 640 次物理发送和 6 小时墙钟时间，受节点回合、根发送数、剩余时间及费用共同约束。
该上限不预占 640 次请求。结构化单次角色仍只发起一次逻辑决策，传输补试走[统一重试机制](loop-guard.md)。

以[现有风险规则](../../../packages/server/src/review-business-risk.ts)作为迁移基线。
九类专项覆盖访问控制、部署、并发、兼容、配置、性能、迁移、恢复和内存安全。
现有影子角色迁移后保持 shadow，启用正式或必需角色需显式发布策略。
evidence、contract、state、fix 是主审发起的独立核查，可作为受限节点使用，默认空工具集。
任何角色都不能自行发布、改权限或递归派生。角色不从被审仓库发现。

## 计划、并发和汇合

输入来自[根运行的资源快照](agent-resources.md)。规划前固定专项条件、角色版本、模板和工具依赖，
派发后才向获准节点装载所需内容。重规划沿用原快照与最新权限的交集，撤销的角色不得重新领取。

1. **提取与匹配。** 固定 diff、适用版本、CI 绑定和来源授权。规则和获准的分类器给出有出处的 Features。
   在 specialist.match 前可补事实，后事件记录逐项匹配。必需角色 unknown 时补证或显式阻塞。
   匹配去重按角色、问题和证据范围。必需优先，再按 priority 降序和稳定 ID 选取。
   两个必需角色互斥时拒绝计划，可选项被排除记原因。
2. **拆分。** 无跨域依赖、无需独立复核时直接单节点。否则允许规划模型提出互不依赖的问题、输入范围、
   前置节点和验收条件。宿主检查有向无环图、引用闭包、可达终点、工具集、可并发读写、深度、并发和总成本。
   计划不可指定网络地址、可执行代码、模型密钥或放宽身份。重规划用 expectedVersion，已完成节点不可改写。
   [流程保护](loop-guard.md#何时扣减)在重规划、委派和验证退回前检查同一缺口，子任务共享根预算。
   初始计划与后续重规划分开计数。重规划名额耗尽时保留有效节点，无法覆盖新增必需项则标明缺口。
   新节点有独立的[技能目录与手动授权](skill-invocation.md)，不得借计划传递父节点的激活记录。
   新节点继承根运行的[分流结果](skill-routing.md#分流与规则对照)，不重新分配。规则组不向规划模型提供
   技能候选，catalogs 和 skillChoices 都为空数组，宿主按路径与预算装载。路由组的规划器按角色接收
   已经过滤的 VisibleSkill。按[技能路由协议](skill-routing.md#在规划和执行阶段选用)
   为新增节点返回 SkillChoice，每个新节点一项，未选时 ID 列表为空。宿主按提案绑定的目录快照校验
   节点归属和候选 ID，将有效建议解析为版本锁，派发前再按目标节点复验。禁止将规划器的 ID 跨节点重放。
   单次模型调用的节点必须在发送前确定装载项，需动态检索或补选时由具备相应工具的 Pi 节点完成。
   计划失败可回单节点的前提是仍能满足全部必需检查。
3. **预留。** 在常规额度内先留主审、汇总、独立验证和必需子任务份额，再给可选项。预留与领取持久化。
   [冗余预留](loop-guard.md#怎样使用冗余预留)在实际派发前按动作审核，不纳入初始分配。可选专项不能申领。
   各节点有独立回合计数，模型发送、工具意图和重规划沿用同一份根任务账本。
   并发取工作区、模型、执行器、沙箱和计划上限的最小值。每次重试、摘要、修复和额外模型请求均扣额度。
   子节点的截止时间取角色、父节点余量减汇合预留、任务总期限三者最早值。
4. **并发派发（fan-out）。** 同时启动已满足依赖的只读节点。每个子任务使用全新会话，
   只收到自己的问题、固定证据、角色提示、工具子集和父级允许的结果引用。首版不共享可写工作树。
   当前结构化专项超过 65,536 字节时记不可用。目标版本的固定补丁每片上限改为 1 MiB，
   还要满足所选模型的实际输入余额。超过任一项就按文件、符号和 hunk 拆分，保留原始行区间，
   对照覆盖清单汇合验证。无行号、需遮蔽或缺块时记录缺口，禁止以截断结果报告无问题。
5. **回收。** 保存每个尝试的输入、增量、工具、检查点、用量和终态。节点走
   `pending → ready → leased → running → succeeded / failed / cancelled / timed_out`。
   跳过含原因。失败可按分类开新尝试。仅 invalid_json、duplicate_key、schema_mismatch
   等获准类别可在原证据与时限内修复格式。无效引用和空结果不能靠格式修复变为已验证。
6. **汇合（fan-in）。** 必需节点全部有效才进入最终验收。可选超时保留缺口，取消其剩余工作。
   shadow 走独立预算和对照报告，永远不参与正式汇合。none 仍需有效 checkedRefs。
   按固定版本、行锚、根因和机制归组。相同根因保留全部角色出处，不同主张保留反例。
   验证器只看证据和主张，隐藏角色数量与排名。内存安全还要验证适用文件和因果行。
7. **提交。** 主审收到逐组 confirmed、refuted、insufficient 或 unknown、证据、分歧、覆盖和开销。
   compose 只能生成草稿，引用必须可回查。必需检查未满足则阻止成功提交，保留原因和可重试状态。
   宿主固定唯一报告，在同一事务登记增量与交付。每次重跑汇总均引用同一组已接受节点版本。

## pi-subagents 适配

[配置与执行方式](https://github.com/nicobailon/pi-subagents/blob/main/docs/configuration.md)和
[扩展事件](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md)提供并行任务、
串行链和结构化委派能力。**可用它启动子任务和专项**。上层仍须知道每个子任务何时实际请求了模型、
用了哪些证据以及谁有权终止它。报告合并由 Joiner 与主审完成。

- 使用包的 runtime agent 注册和 capability ceiling。工具集合为全局允许、工作区、父任务、角色与沙箱能力的交集。
  继续阻止通用 subagent、bg_wait、动态启用和监督工具绕过计划。回收注册句柄。
- 每个节点每次尝试一个请求。先落 attempt 并订阅，再发 SUBAGENT_DELEGATION_REQUEST_EVENT。
  映射 `runId/nodeId/attemptId/fence ↔ ownerRunId/nodeId/requestId`，ownerRunId 来自 Pi 所属会话。
  Pi 一侧使用当次尝试唯一的节点 ID，避免重试复用仍在执行的 ID。请求只接受已注册的 agent、
  受限 cwd、任务文本、fresh 上下文、超时、工具限额和 result。默认关闭 skill 和 artifacts。
  现有四类核查返回 text，新增专项请求使用 structured 和固定报告 schema。解析后再次核对引用。
- 锁定版本的 STARTED 只说明子任务已开始。UPDATE 中的 usage 是本次尝试累计快照，按到达顺序替换，
  不能对每一帧求和。RESPONSE 校验三个 ID 和活动租约，每次尝试只接受一次终态。
  completed 还要验报告。duplicate_node 先查在途记录，structured_output_failed 计入格式错误，
  tool_budget_exhausted 记覆盖缺口。无法完整关联的 invalid_request 不能终结其他请求。
  物理用量由宿主出口去重，再与终态核对，缺失值保留未知。
- 把单槽替换为有界映射。先验证同一会话两项在途请求能隔离上下文、取消、输出和逐次计费。
  只有能完整拦截子模型请求与工具回包时才走同会话并发。否则宿主按节点启动独立受控 Pi Worker。
  只有摘要或总计的响应无法满足完整回放要求。不得把包的后台任务 ID 当成宿主恢复凭证。
- 取消先落账、停止领取，再向每个活动请求发 SUBAGENT_DELEGATION_CANCEL_EVENT 并中断出口。
  创建前收到取消则不派发。超时关闭进程树。父任务等待关停或明确隔离，迟到响应不改变已接受报告。
  接管时检查原租约、Pi 叶和已确认回复。部分流不可续时标记截断，重新执行仅限允许的只读步骤。
  费用未知单列，不能按未消费释放全部额度。

## 贯通例子

删除列并修改回滚脚本。计划 v1 生成 A 迁移、B 恢复、C 共同核验、D 主审汇总。
A 和 B 并行且 C 依赖二者，D 依赖 C。若两者引用同一行和同一根因，只验证一次。
B 超时且为必需时，Admin 能看到 A 完成、B 超时、C 等待和剩余预算。重试只运行 B 的新尝试。
若 B 是可选项，C 只验 A，D 明示恢复路径未覆盖。两个执行顺序下所有角色都只生成一份正式交付意图。

以[单槽委派测试](../../../packages/agents/test/builtin-subagents.test.ts)、
[专项并发测试](../../../packages/server/test/specialist-review.test.ts)和
[运行器集成测试](../../../packages/server/test/review-orchestrator.test.ts)作为现状对照。
新测试打乱完成顺序、重复回应、在领取前取消、汇合前崩溃、在旧尝试迟到时撤权。
从 Admin 还原每个节点实际收到的内容，并用出口日志独立重算费用。
