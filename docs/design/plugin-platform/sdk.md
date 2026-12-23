# 插件开发与事件协议

[当前的配置目录](../../../packages/core/src/config-capabilities.ts)列举了渠道，
[启动装配](../../../packages/server/src/bootstrap.ts)负责把实现接上。
目标验收用一个新渠道证明插件作者只需发布自己的包，管理员只需授权并发布绑定。
以下示例约定计划中的 SDK v1，当前 checkout 尚不能安装它。

## 从零接入 HTTP 输出

- 建立 [output/http 包](packages.md)，只依赖发布的 `@aicr/plugin-sdk` 和自身依赖。
   包元数据声明 ESM、入口、类型、运行环境、files 和 SDK 兼容范围。
   放入 [aicr.plugin.json 完整样例](sdd.md#包和入口)，宿主在执行入口前读取清单。
   入口、schema、模板和语言路径须规范化到包内，拒绝链接逃逸、未知键与重复贡献。
- 给出以下配置 schema，配置实例使用[渠道示例](extensions.md#输出和远程动作)中的 notify-ci。
   destination、credential 和 template 为资源绑定，表单从授权目录列候选。凭据用途只允许 delivery.send。
   模板清单中的 report.hbs 映射到插件的 report，渲染前检查输入版本、变量和输出字节数。

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["destination", "credential", "method", "template"],
  "properties": {
    "destination": { "type": "string", "minLength": 1 },
    "credential": { "type": "string", "minLength": 1 },
    "method": { "const": "POST" },
    "template": { "type": "string", "minLength": 1 }
  }
}
```

- 从插件自己的清单生成 contributions 常量，新增渠道不向 SDK 添加枚举。
   从 schema 生成原始类型，在配置编译时把引用解析成有类型的 BindingId。
   运行入口示例如下。这里只调用 SDK 的受限出口，端点地址与真实密钥不出宿主。
   落库的意图已经绑定正文、模板版本和凭据用途，重试从存储读回，不重新渲染。

```ts
import { definePlugin, Port, type BindingId } from "@aicr/plugin-sdk"
import type { Delivery, Method } from "@aicr/plugin-sdk/contracts/output"
import { Output } from "./generated/contributions.js"

type Config = {
  destination: BindingId, credential: BindingId, method: Method, template: BindingId
}

export default definePlugin<Config>({
  async activate(ctx) {
    const { destination, credential, method, template } = ctx.config
    const egress = ctx.use(Port.Egress, destination)
    const channel: Delivery = {
      async prepare(input, call) {
        return egress.prepare({ resultRef: input.resultRef, destination,
          credential, method, template }, call)
      },
      async send(intent, call) {
        return egress.dispatch({ intentId: intent.id, digest: intent.digest }, call)
      },
      async reconcile(intent, call) {
        return egress.status({ intentId: intent.id, digest: intent.digest }, call)
      }
    }
    ctx.provide(Port.Output, Output.Http, channel)
  }
})
```

- prepare 只允许离线渲染和校验。宿主核对内容、授权和目标，事务提交后签发只能用于该 intent 的发送句柄。
   dispatch 校验句柄与存储记录，按登记的响应协议解析回执，status 只查已绑定的状态目标。
   通用 HTTP 渠道使用该默认映射，业务协议插件可在 prepare 定义结构、在发送后按声明解析限定响应。
   宿主仍检查目标、幂等键、回执证据和确认条件。
- 为配置字段、帮助、模板名、状态和错误提供 zh-CN、en 对应键。模板带变量 schema、样本和输出类型。
   如需钩子，在清单 hooks 中声明 phase、operation、order、timeoutMs、required 与权限。
   启用期间 ctx.on 注册必须是声明的子集。使用 ctx.effect 打开长连接并返回异步释放器，失败回滚。
- 在测试宿主创建两个工作区、两个出口、固定时钟和记录接收器。打包后在无工作区依赖的空项目安装，
   从清单装载，发布实例，经真实评审入口发送。断言接收器只收到一次相同正文、目标和幂等键。
   断连后用状态查询恢复，取消或撤权后调度零次，换代后原任务仍用旧模板。进程内、隔离与远程跑相同测试向量。
- 管理员锁制品摘要、信任等级、允许依赖、实例和权限，预检、探活、试发到测试接收器、发布。
   工作区只能引用已授权 ID。停用时拒绝新任务、排空旧收据、逆序关闭。紧急撤权优先于排空。
   无业务引用前保留原制品和可解析的审计元数据。

## 成对钩子

**调用端口**有明确的执行者。**前置钩子**在执行前决定放行、收窄或编辑指定字段。
**后置钩子**接收已记录结果。需要修改返回给下游的内容时另设可失败的变换步骤。
例如 tool.invoke.after 看到工具实际返回，tool.present.before 可以裁剪给 Agent 的视图。
两份记录分别保存。事后失败不能把已完成的外部动作改成没发生。

```ts
type Before<I, P> = (input: Readonly<I>, call: Call) => Promise<
  { action: "pass" } | { action: "deny", reasonCode: string } |
  { action: "patch", expectedDigest: string, changes: P }>
type Outcome<O> =
  | { state: "ok", value: O }
  | { state: "denied" | "failed" | "cancelled" | "timed_out" | "unknown", error: Failure }
type After<O> = (event: Readonly<{
  operationId: string, attemptId: string, inputDigest: string, outcome: Outcome<O>,
  startedAt: number, endedAt: number, receiptRef?: string
}>, call: Call) => Promise<void>
```

每行列出的每个操作都独立生成 `<operation>.before` 和 `<operation>.after`。
同一操作按 attempt 配对。常量由 schema 生成，例如 Hook.ToolInvokeBefore、Hook.ToolInvokeAfter。
下表说明可变字段的上限。默认拒绝写其他字段。不得自定义字符串拼接后绕过类型系统。

| 操作（同一行沿用首项命名空间） | before 可以做什么 | after 记录什么 |
| --- | --- | --- |
| ingress.receive、verify、normalize、accept | 限流、选已登记验证器、补规范意图标签、缩小目标。验签前不可改字节 | 来源收据、验签状态、规范意图摘要、受理或重复 |
| auth.begin、respond、callback、refresh、logout、decide | 校验来源和绑定、增加挑战、缩小权限。禁止拦阻紧急撤权 | 挑战类型、主体引用、决定、失效范围。无认证材料 |
| route.admit、scope、evidence、classify、plan、score、select、reserve、escalate、retry、verify、deliver、assess、shadow | 仅按[阶段表](extensions.md#选路与专项-agent)增补事实、排序或收窄 | 各阶段入选与淘汰项、理由、预留或失败收据 |
| source.resolve、lease、listTree、statMany、readMany、materialize、release 和 search.index、query、expand、rerank | 限视图、过滤路径、限制展开和候选范围。释放只读 | 固定版本、租约、覆盖、索引代次、引用、截断 |
| resource.discover、resolve、snapshot | [资源准备](agent-resources.md)时缩小允许根、校验候选和依赖，可拒绝冲突。不得替换固定版本、隐藏必需项或自行提交 | 版本引用、覆盖范围、增量传输和快照收据。未提交时不得派发模型 |
| resource.load、release、reconcile、invalidate | 装载前收窄节点、引用和预算。对账必须有权威来源，释放和撤销只读且不可否决 | 实际装载、释放、受影响代次、待清理数及失败原因。禁止记录资源正文 |
| sandbox.prepare、spawn、collect、dispose | 只减权限、挂载和资源。清理不可否决 | 协商等级、执行身份、退出状态、资源与残留 |
| specialist.match、prepare、parse 和 task.plan、dispatch、join、verify、compose | 加入已验证信号、候选节点、补充反例、调整可选范围 | 角色、输入、节点状态、去重根因、独立核验与覆盖 |
| session.open、resume、checkpoint、close | 选已批准扩展、固定叶或缩小工具集。关闭不可否决 | 工具摘要、叶、检查点和退出 |
| skill.discover、select、activate、read、deactivate | 按[调用策略](skill-invocation.md)过滤来源、角色和引用，缩小工具范围。停用不能否决 | 版本、加载原因、读取范围、令牌和失效记录 |
| skill.summarize、publish、index | 生成前收窄来源、模型出口和预算。发布前可拒绝派生内容。索引只接受受权投影，不能拦截撤权清理 | [摘要作业](skill-routing.md#版本作业与回退)状态、输入版本、生成费用、发布与索引代次、失败原因，不传正文 |
| skill.search、describe | 限制当前目录、页大小和可见字段。不得增补外部 ID 或展开正文 | 可见命中、读取范围、用量、截断与回退原因。无隐藏项及其数量 |
| skill.invalidate、purge、verify | [撤销和清理](skill-summary-lifecycle.md)前置事件仅供观察，不等待插件许可，不允许修改目标代次或否决 | 失效序号、已清数量、未决后端、核验收据和告警状态。观察失败不恢复访问 |
| skill.invoke、revoke | 校验用户命令并缩短期限。不可代签、添加技能或阻止撤销 | 受理或撤销结果、目标节点、调用记录 ID 和操作者引用 |
| mcp.connect、discover、call、cancel、close | 只允许登记的服务和工具。取消与关闭不可否决 | 协议、工具表摘要、调用关联、取消和释放状态 |
| prompt.resolve、patch 和 context.collect、retrieve、filter、rank、pack、compact、restore、extract、expire | 仅具名段和授权引用，可选摘要与缓存策略。过期不能延长 | 资源版本、来源、实际段、前后差异、丢弃原因 |
| context.measure、cut、validate、checkpoint、fork、recall | 限制读取范围、提出完整切点或加强验证。不可改计数与必保段 | 估算来源、保护集合、候选叶、当前叶、失败原因、补读范围 |
| input.steer、followUp、consume 和 loop.decide | 校验目标尝试、建议下一步。禁止丢弃已确认人工输入 | 受理、实际消费或丢弃原因、依赖等待与剩余额度 |
| model.prepare、request、settle | 准备阶段选已授权参数，发送前仅校验最终编码。结算只读 | 最终视图、请求 ID、终态、用量和成本 |
| loop.run、turn.run、loop.settle | 排入获准输入、缩短预算、建议有界续轮或核验 | 会话、回合、退出和最终收束。结果提交另行授权 |
| loop.guard、model.retry | [检查进展与重放安全](loop-guard.md)，只能进一步限制动作、剔除候选或延长等待 | 阻断原因、进展收据、计数、尝试序号、下次派发时间 |
| tool.invoke、present | 分别限制调用参数和编辑可见结果。禁止伪造成功 | 原始工具收据与最终交付内容，含配对 ID |
| knowledge.pin、search、probe、extract、judge、commit、verify、cycle | 限范围、配额、候选和证据。提交阶段只查版本与权限 | 水位、命中、检查项、裁决、提交版本与轮检收据 |
| result.validate、commit 和 delivery.prepare、send、reconcile | 验证证据、目标与上限，冻结后禁止改正文 | 结果引用、意图、尝试、确认或不确定状态 |
| live.action、feedback.apply、evaluation.run、retention.purge | 限定操作对象、语料和评分策略。法定或到期删除不可拦截 | 操作收据、反馈来源、指标和删除清单 |

- 先分配 operationId、attemptId、父 ID 和原输入摘要，持久化 started。宿主做初始权限检查。
  前置按依赖、显式顺序、优先级降序、实例和注册 ID 串行。每个补丁指定上一步摘要和字段白名单。
  默认不允许两次替换同一段，明确声明可组合的追加按该顺序合并。超限、过时摘要或必需插件错误终止操作。
  可选的纯增强失败退回上一个有效版本并标记。授权、脱敏、完整性检查永远必需。
- 重新验证权限、契约、租约和预算后执行一次。写操作发送前另存意图。落结果与 after 事件在同一事务。
  包括 before 拒绝、超时、取消和未知副作用。崩溃恢复先对账，无法判定记 unknown，后续对账有独立事件。
  一次 attempt 只有一条逻辑终态。持久订阅可重复投递，消费者按 eventId 和订阅 ID 幂等。
- after 使用独立短时只读调用上下文，继承当前授权，不能重用取消前的写句柄。返回值不参与业务决策。
  必须可靠送达的计费、审计、知识和外发写入 outbox，普通观察可采样。禁止在观测或存储实现内部递归触发同一事件。
- [基础 SDK](agent-sdk.md)使用这些阶段。MCP 的 mcp.call 嵌套在 tool.invoke 内，二者共用同一个物理执行收据。
  映射到 Pi 原生事件时只能有一个变换执行者。回合结束不等于会话可发布。
- 未配对的 message.delta、tool.progress、usage.sample、heartbeat 等仅通报进度，带序号和父操作。
  示例顺序为 tool.invoke.before、tool.progress、tool.invoke.after、tool.present.before、tool.present.after。
  invoke 被拒绝时无外部调用，仍可由 present 生成安全错误视图。失败的释放器不能阻止其他释放器运行。

### 钩子接入例子

另一个只读插件希望限制单次检索工具返回的候选数并统计调用结果。在自身清单声明下面的 hooks 片段。
两个钩子不在事务内执行网络 IO。该示例的缩小操作属于可选优化，硬上限永远由宿主检查。

```json
{
  "hooks": [
    {"operation":"tool.invoke","phase":"before","order":50,"timeoutMs":100,"required":false,"permissions":["tool.limit"]},
    {"operation":"tool.invoke","phase":"after","order":50,"timeoutMs":100,"required":false,"permissions":["tool.observe"]}
  ]
}
```

对应 activate 的核心逻辑如下。SDK 按工具类型收窄参数。maxHits 在插件配置中校验为正整数。
meter 是该实例已注册释放器的本地计数器，只按终态计数，不接收源码。

```ts
ctx.on(Hook.ToolInvokeBefore, async input => {
  if (input.tool !== Tool.SearchCode || input.limit <= ctx.config.maxHits) {
    return { action: Decision.Pass }
  }
  return {
    action: Decision.Patch,
    expectedDigest: input.digest,
    changes: { limit: ctx.config.maxHits }
  }
})
ctx.on(Hook.ToolInvokeAfter, async event => {
  meter.count(event.outcome.state)
})
```

此处 limit 是统一的执行上限，实际工具参数据此收窄。验证输入 20、配置 8、宿主上限 10 时实际至多取 8，
输入 3 时仍只取 3。前置尝试改目标路径、代次或预算上限应被拒。模拟后置观察失败时，工具收据和结果不变。
相对顺序由 before / after 依赖边优先，order 为同级优先级，值高者先执行。

## 隔离协议与测试规范

[传输信封](sdd.md#插件信任与传输)在本地使用四字节大端长度加 UTF-8 JSON。
远程使用双向认证的 TLS 流，复用同一帧。hello / ready 交换 wire 列表、插件锁、端口版本、schema 摘要、
maxFrameBytes、maxInFlight 和心跳间隔。取共同最高版本及更小的上限，无交集直接关闭。
超大帧在分配正文前拒绝。payload 无函数、任意路径、环境变量、原始凭据或数据库连接。

1. invoke 带 method、input、scopeRef、deadline 和幂等键。宿主签发 scopeRef 并绑定会话、主体、代次、
   工作区、能力与资源。隔离插件反向调用 use 时也必须提交当前父请求，禁止更换目的地。截止时间取双方较早值。
2. 每个方向的 chunk 从 1 递增，ack 为最高连续序号。重复片段按摘要去重，跳号或同号异内容拒绝。
   未确认数达到窗口即暂停读取。大内容经只读分段句柄取回，校验总长和摘要。end 或 error 唯一终止。
3. cancel 立即停止派发并传播到下游，失联回收句柄与沙箱。只读重试沿用 logicalCallId，写入先 reconcile。
   远程协议错误映射 SDK 稳定错误码及本地化参数。日志仅含受限识别字段。
4. 兼容套件必须有成功、拒绝、过期、超限、断连、重复、取消、重启、资源泄漏和异代混入向量。
   以相同输入对比进程内和跨进程的结果、事件顺序、开销归属与外部副作用。未经握手的功能不得被调用。
