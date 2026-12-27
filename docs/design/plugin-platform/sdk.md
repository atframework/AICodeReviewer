# 插件开发与事件协议

插件作者从 `@aicr/plugin-sdk` 实现端口，部署管理员审核包和权限，再在工作区绑定实例。SDK 打包和正式服务的接入分别由独立包消费测试和实际投递用例验证。

## HTTP 输出插件接入示例

当前进程内接入走 [工作区输出绑定](extensions.md#输出和远程动作)。将下例的 `destination` 与 `credential` 都设成通道 ID，`method` 设成 `POST`，`template` 设成 `review-report`。宿主从配置取得真实地址和令牌，并从已提交的报告生成 JSON。单次回调只有一次出口调用权限，`prepare` 只接受本次报告，`send` 与 `reconcile` 只接受原意图的 ID 和摘要。插件布局、自有模板和隔离执行器扩展按以下契约继续实施。

1. **创建独立插件包**：按[包目录规范](packages.md)建立 `plugins/output/http`，生产依赖仅声明已发布的 `@aicr/plugin-sdk` 与自身所需三方库。`package.json` 明确声明 ESM、入口文件、类型定义、运行环境、`files` 与兼容的 SDK 版本范围，并在包根目录放入 `aicr.plugin.json`（完整格式见[清单样例](sdd.md#包和入口)）。宿主在加载代码前会先读取并校验该清单；入口、schema、模板和语言文件路径都必须规范化落在包目录内，拒绝符号链接越界、未知字段和重复贡献。
2. **声明配置 Schema**：为该插件编写配置 schema（实例绑定参考[输出配置示例](extensions.md#输出和远程动作)中的 `notify-ci`）。其中 `destination`、`credential` 和 `template` 都是受控资源引用，管理端表单直接从已授权目录渲染候选项，且凭据用途限定为 `delivery.send`。清单里的 `report.hbs` 映射到插件模板 `report`，渲染前由宿主校验输入版本、模板变量和输出字节上限。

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

   | 配置字段 | 用途 |
   | --- | --- |
   | `type` | 限定配置为对象，目标、凭据和模板引用为字符串 |
   | `additionalProperties` | 设为 `false` 时拒绝未声明的配置项 |
   | `required` | 列出每个 HTTP 输出实例都必须填写的字段 |
   | `properties` | 分别定义各字段的校验规则 |
   | `destination` | 引用获准接收报告的远程目标 |
   | `credential` | 引用宿主在投递时使用的凭据 |
   | `method` | 指定请求方法，`const` 将其限定为 `POST` |
   | `template` | 引用生成请求正文的模板 |
   | `minLength` | 约束字符串的最短长度，此处禁止空引用 |

3. **编写插件入口**：插件包根据自身清单自动生成 `contributions` 常量，新增渠道无需改动 SDK 的公共枚举；同时从 schema 生成原始配置类型，并在配置编译期把资源引用解析为带类型的 `BindingId`。以下为激活入口代码：插件仅调用宿主注入的受限出口，真实目标地址与密钥始终留在宿主侧；投递意图落库时已经固化正文、模板版本和凭据用途，后续重试直接复用存储记录，不再重新渲染。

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
         }
       }
       const status = egress.status?.bind(egress)
       if (status) {
         channel.reconcile = (intent, call) =>
           status({ intentId: intent.id, digest: intent.digest }, call)
       }
       ctx.provide(Port.Output, Output.Http, channel)
     }
   })
   ```

4. **遵循投递与对账边界**：`prepare` 仅执行离线渲染与参数校验。宿主复核内容、权限和目的地，待投递意图落库后，再签发仅对该 `intent` 有效的发送句柄。`dispatch` 校验句柄与存储记录，并按登记的响应协议解析确认结果；`status` 只查询预先登记的状态接口。通用 HTTP 渠道沿用默认映射，专用业务平台插件则可在 `prepare` 中构造协议载荷并在发送后解析平台回执，但目的地、幂等键、确认依据和重试规则仍由宿主统一校验。 `status` 与 `reconcile` 都是可选能力。激活时按目标协商，未获查询权限或无查询接口时不注册 `reconcile`。发送结果不明时保留原投递意图，等待已验签回执或人工对账，不再发一次请求试探。
5. **补齐双语资源与生命周期**：为配置字段、帮助说明、模板名称、状态及错误码提供 `zh-CN` 和 `en` 对应键值；模板同时附带变量 schema、脱敏样例和输出格式声明。若插件需要挂载钩子，须先在清单的 `hooks` 中声明 `phase`、`operation`、`order`、`timeoutMs`、`required` 与权限，激活时调用 `ctx.on` 注册的钩子只能是清单声明的子集。长连接或后台句柄通过 `ctx.effect` 打开并返回异步释放函数，激活失败时自动逆序回滚。
6. **独立打包测试**：在测试宿主中构造两个隔离工作区、两个测试出口、受控时钟和记录型接收器。将插件打包并在不含任何工作区源码依赖的空白项目中安装，从清单加载并发布实例，经真实评审入口触发投递。断言接收器仅收到一次完全一致的正文、目的地和幂等键；验证断连后能通过状态查询恢复，任务取消或权限撤销后调用次数为 0，配置升级后旧任务仍沿用旧模板。进程内、隔离执行器与远程模式均跑同一套测试向量。
7. **审核发布与下线**：管理员锁定插件包校验摘要、信任等级、允许依赖、实例配置和权限，依次执行预检、健康检查、向测试接收器试发，然后正式发布。工作区只能引用已获批的实例 ID。停用实例时先拒绝新任务、等待旧投递排空，再逆序释放资源；紧急撤销权限优先于平滑排空。在所有业务引用彻底释放前，保留旧插件包与可解析的审计元数据。

有私有持久数据的插件还要在清单中声明 `data`，按[数据迁移接口](plugin-data.md#sdk-如何声明迁移能力)提供受限的分批转换与校验。测试宿主应分别验证运行资源释放、旧数据可恢复和到期清理。卸载后先移除插件代码，再推进时钟核对清理回执，不能依赖 `dispose` 在数天后执行。

## 成对钩子

在事件模型中，**调用端口**承担实际执行，**前置钩子（`before`）**在执行前决定放行、拒绝或收窄允许修改的字段，**后置钩子（`after`）**只读接收已记录的最终结果。如果需要在执行完成后对下游可见内容做改写，应当另设为独立的可失败变换步骤。例如，`tool.invoke.after` 观测的是工具原始返回，而 `tool.present.before` 负责裁剪展示给 Agent 的视图，两份记录分开落库。后置钩子即使报错，也不会把已经发生的外部副作用抹成“未发生”。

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

下表中列出的每个操作都会自动生成对应的 `<operation>.before` 和 `<operation>.after`，并按 `attemptId` 严格配对。钩子常量由 schema 自动生成（例如 `Hook.ToolInvokeBefore`、`Hook.ToolInvokeAfter`）。表中列出了各阶段允许改动的字段上限，未列出的字段一律拒绝修改，严禁通过手拼字符串绕过类型检查。

| 操作（同行共用首项命名空间） | `before` 允许做的操作 | `after` 记录的结果 |
| --- | --- | --- |
| `ingress.receive`、`verify`、`normalize`、`accept` | 限流、选择已登记验证器、补充规范标签、收窄目标（验签前不可改动原始字节） | 来源记录、验签状态、规范意图摘要、受理或重复标记 |
| `auth.begin`、`respond`、`callback`、`refresh`、`logout`、`decide` | 校验来源与事务绑定、追加认证挑战、收窄权限（严禁阻断紧急撤销权限） | 挑战类型、主体引用、权限裁定与失效范围（不含敏感凭据） |
| `route.admit`、`scope`、`evidence`、`classify`、`plan`、`score`、`select`、`reserve`、`escalate`、`retry`、`verify`、`deliver`、`assess`、`shadow` | 仅按[路由阶段表](extensions.md#选路与专项-agent)补充核实信息、排序候选或收窄范围 | 各阶段入选与淘汰项、原因码、额度预留或失败记录 |
| `source.resolve`、`lease`、`listTree`、`statMany`、`readMany`、`materialize`、`release` 及 `search.index`、`query`、`expand`、`rerank` | 限定视图、过滤路径、限制展开深度与候选规模（释放操作只读） | 固定代码版本、租约、覆盖范围、索引版本、引用和截断标记 |
| `resource.discover`、`resolve`、`snapshot` | [资源准备](agent-resources.md)阶段收窄允许根目录、校验候选与依赖、拒绝冲突（不得替换固定版本、隐藏必需项或自行提交快照） | 版本引用、覆盖范围、增量传输量与快照记录（快照未提交前禁止派发模型） |
| `resource.load`、`release`、`reconcile`、`invalidate` | 加载前收窄节点、引用范围和字节上限；对账须绑定权威来源；释放与失效只读且不可否决 | 实际加载与释放记录、受影响版本、待清理数及失败原因（不记录原文正文） |
| `sandbox.prepare`、`spawn`、`collect`、`dispose` | 只能缩减权限、挂载范围与资源限额；清理操作不可否决 | 协商隔离级别、执行身份、退出码、资源用量与残留检查 |
| `specialist.match`、`prepare`、`parse` 及 `task.plan`、`dispatch`、`join`、`verify`、`compose` | 补充已验证风险信号、候选节点与反证，调整可选专项范围 | 专项角色、输入摘要、节点状态、去重后的根因、独立核验结果与覆盖率 |
| `session.open`、`resume`、`checkpoint`、`close` | 选择已批准扩展、固定会话节点或缩减工具集；关闭不可否决 | 冻结工具表摘要、会话节点、检查点与退出状态 |
| `skill.discover`、`select`、`activate`、`read`、`deactivate` | 按[调用策略](skill-invocation.md)过滤来源、角色和引用，缩减工具范围；停用不可否决 | 技能版本、加载原因、读取范围、token 消耗与停用记录 |
| `skill.summarize`、`publish`、`index` | 生成前收窄来源、模型出口与费用上限；发布前可拒绝派生内容；索引只接收受权投影，不能拦截撤销权限后的清理 | [摘要作业](skill-routing.md#版本作业与回退)状态、输入版本、生成费用、发布与索引版本、失败原因（不含正文） |
| `skill.search`、`describe` | 限制当前目录范围、每页大小与可见字段（不得夹带外部 ID 或展开正文） | 可见命中、读取范围、用量、截断状态与回退原因（不暴露隐藏项及其数量） |
| `skill.invalidate`、`purge`、`verify` | [撤销与清理](skill-summary-lifecycle.md)前置钩子仅供只读观察，不等待插件响应，不得改写目标版本或否决 | 撤销序号、已清理数量、待处理后端、核验记录与告警状态（观察报错不恢复访问） |
| `skill.invoke`、`revoke` | 校验用户命令并缩短有效期（不得代签授权、追加技能或阻断撤销） | 受理或撤销结果、目标节点、调用记录 ID 与操作者引用 |
| `mcp.connect`、`discover`、`call`、`cancel`、`close` | 仅放行管理员登记的服务与工具；取消和关闭不可否决 | 协议版本、工具目录摘要、调用 ID 关联、取消与释放状态 |
| `prompt.resolve`、`patch` 及 `context.collect`、`retrieve`、`filter`、`rank`、`pack`、`compact`、`restore`、`extract`、`expire` | 仅可修改具名段和受权引用，或指定摘要与缓存策略；过期清理不可延后 | 资源版本、来源、实际分段、前后差异与丢弃原因 |
| `context.measure`、`cut`、`validate`、`checkpoint`、`fork`、`recall` | 限制读取范围、提议完整切分点或加强校验（不得修改计数结果或受保护段） | 估算方法、保护集合、候选节点、当前节点、失败原因与补充读取范围 |
| `input.steer`、`followUp`、`consume` 及 `loop.decide` | 校验目标尝试并提出下一步建议（严禁丢弃已确认的人工输入） | 受理记录、实际消费或丢弃原因、依赖等待与剩余额度 |
| `model.prepare`、`request`、`settle` | 准备阶段可调整已授权参数，发送前仅校验最终编码；结算只读 | 最终请求视图、请求 ID、结束状态、用量与费用 |
| `loop.run`、`turn.run`、`loop.settle` | 排入已批准输入、缩短上限、建议有界续轮或补充核验 | 会话、回合、退出状态与收尾记录（最终结果提交另行授权） |
| `loop.guard`、`model.retry` | 见[循环保护与重试](loop-guard.md)，只允许收紧动作、剔除候选模型或推迟重试 | 拦截原因、进展记录、计数值、尝试序号与下次派发时间 |
| `tool.invoke`、`present` | 分别收紧工具入参和调整 Agent 可见回包（严禁伪造执行成功） | 工具原始执行记录与最终可见回包（带配对 ID） |
| `knowledge.pin`、`search`、`probe`、`extract`、`judge`、`commit`、`verify`、`cycle` | 收窄检索范围、配额、候选集合与依据来源；提交阶段仅校验版本与权限 | 索引进度、命中项、检查项、裁决结论、提交版本与轮检记录 |
| `result.validate`、`commit` 及 `delivery.prepare`、`send`、`reconcile` | 校验依据、目标与上限，正文冻结后禁止再次修改 | 结果引用、投递意图、尝试记录、确认回执或未知状态 |
| `live.action`、`feedback.apply`、`evaluation.run`、`retention.purge` | 限定操作对象、评测样本和评分策略；合规或到期删除不可拦截 | 操作记录、反馈来源、评测指标与删除清单 |

钩子执行遵循以下运行时规则：

- **前置流水线**：操作开始前先分配 `operationId`、`attemptId`、父调用 ID 和原始输入摘要，落库 `started` 状态并完成宿主基础鉴权。前置钩子按依赖关系、`before/after` 相对顺序、优先级降序、实例 ID 与注册 ID 依次串行执行。每个 `patch` 必须匹配上一步的输出摘要且落在白名单字段内；默认禁止重复替换同一内容段，只有明确声明可组合的追加操作才能按序合并。若超出时限、摘要过时或必需插件报错，整个操作立即终止；可选的纯增强钩子失败时则回退到上一个有效版本并标记原因。权限、脱敏与完整性检查永远属于必需项。
- **单次执行与结果提交**：通过所有前置钩子后，宿主再次校验权限、数据规范、租约与余额，随后执行一次操作（写操作须先持久化意图再发起外部调用）。操作结果与 `after` 事件在同一事务中写入，涵盖前置拒绝、超时、取消和结果不明等所有路径。崩溃恢复时先做外部对账，无法确认则记为 `unknown`，后续对账结果以独立事件追加。单次尝试只产生唯一一条结束状态；持久订阅支持至少一次投递，消费方需按 `eventId + 订阅 ID` 做好幂等。
- **后置隔离**：`after` 钩子运行在独立的短时只读上下文中，继承当前授权，无法复用操作取消前的写句柄，其返回值不参与业务决策。计费、审计、知识维护和外部投递等必须可靠送达的下游一律走发件箱（outbox），普通监控观察允许按需采样；同时禁止在观测或存储实现内部递归触发同类事件。
- **与基础 SDK 的衔接**：[基础 SDK](agent-sdk.md)完整复用上述阶段。其中 `mcp.call` 嵌套在 `tool.invoke` 内部，两者共享同一份执行记录。映射到 Pi 原生事件时，同一类变换只能有一个执行者，且单轮回合结束并不等于整个会话达到可发布条件。
- **流式进度帧**：未配对的 `message.delta`、`tool.progress`、`usage.sample`、`heartbeat` 等事件只用于通报进度，附带序号和父操作引用。典型的工具调用时序为：`tool.invoke.before → tool.progress → tool.invoke.after → tool.present.before → tool.present.after`。即使 `tool.invoke` 在前置阶段被拒（零外部调用），仍会经过 `tool.present` 向模型生成安全的错误视图。资源清理阶段，某个释放函数抛错不能阻断其余释放函数执行。

### 正式评审与投递的五组钩子

[评审流水线](../../../packages/review/src/pipeline/review-pipeline.ts)在受理时记录适用的工作区策略版本。[宿主](../../../packages/server/src/bootstrap/result-delivery-hooks.ts)优先使用受理时的插件代次。若只能取得新代次，相关钩子版本必须匹配。运行中撤销授权或切换到不兼容的策略时，不得绕过原检查。未选择这些钩子的工作区仍可走原有投递路径。

| 操作 | 前置检查与修改范围 | 后置观察 |
| --- | --- | --- |
| `result.validate` | 核对报告引用、问题数与覆盖缺口数。可以拒绝，不可修改问题 | 校验结果。无效的可选关系可以单独剔除 |
| `result.commit` | 核对结果版本及提交资格。拒绝时不提交正式报告 | 报告和各目标待投递任务的提交结果 |
| `delivery.prepare` | 按目标检查预算。仅这里允许收紧展示限制 | 实际格式和冻结意图的摘要。每项准备只产生一个意图 |
| `delivery.send` | 按冻结意图检查当前授权，不能更换正文或目标 | 核对 `outcome.state`，操作成功时另看 `outcome.value.receiptState` |
| `delivery.reconcile` | 仅当原写入结果不明且插件支持对账时允许查询 | 对账后的状态。查询不能再次发送 |

例如只想把企业微信的上限从两条降至一条，可以在插件的 `aicr.plugin.json` 中增加下列声明。这里的权限名是示例插件申请的名称，需要同时获得安装审批。

```json
{
  "permissions": ["review.limit"],
  "hooks": [
    {
      "operation": "delivery.prepare",
      "phase": "before",
      "permissions": ["review.limit"],
      "required": true,
      "timeoutMs": 100
    }
  ]
}
```

```typescript
import { Decision, definePlugin, Hook } from "@aicr/plugin-sdk";

export default definePlugin({
  async activate(ctx) {
    ctx.on(Hook.DeliveryPrepareBefore, async (input) => {
      if (input.channel !== "wecom" || input.maxMessages !== 2) {
        return { action: Decision.Pass };
      }
      return { action: Decision.Patch, expectedDigest: input.digest, changes: { maxMessages: 1 } };
    });
  },
});
```

- `expectedDigest` 取当前处理函数收到的 `input.digest`。`maxBodyBytes` 与 `maxMessages` 只能收紧为正整数，`maxImageBytes` 可降至 0。`formats` 是当前候选格式的不重复子集，空数组关闭图示。宿主逐步复核，禁止新增目标、正文、授权或上传地址。不要保留上次尝试的摘要再次提交。
- 一次逻辑操作的 `operationId` 保持稳定。每次尝试使用独立的 `attemptId`。`review_hook_attempt` 先记 `started`，结算时将 `settled`、操作结果和关联业务变更一并提交。接管时会把未完成的尝试标记成 `interrupted`。`after` 观察失败只追加诊断，不撤销已提交结果。外部副作用不明时不得重发试探。
- 调试时按工作区、运行与尝试 ID 查执行链。最多保留 96 条步骤，序列化步骤合计不超过 48 KiB。检查 `droppedSteps` 后再解释缺失记录。[策略试运行](result-delivery-hooks.md#hook-策略试运行)由宿主解释受限的候选前置规则，不会加载候选模块或调用投递、渲染端口。候选规则应覆盖整个待比较的前置策略。

### 图示与外部写入的边界

`@aicr/plugin-sdk/contracts/diagram` 定义 `DiagramRequest`、`DiagramArtifact` 和 `ReportDiagram`。内置包 `@aicr/plugin-output-review-diagram` 的清单 ID 为 `aicr.output.review-diagram`，贡献为 `Port.ReportDiagram`（`report.diagram`）上的 `review-diagram`。它只负责本地排版和渲染，没有上传权限。

宿主先核实每条关系的源码位置，按目标过滤标签。一次 `render` 只请求一种格式。返回值为带完整代码围栏的 `mermaid`、无围栏的 `ascii`、含尺寸和原始编码字节数的 `png`，或带原因的 `none`。渲染器不接收源码、版本值、Webhook 地址或密钥。旧摘要只在新评审中尝试识别独立的短流程图或箭头链，需唯一匹配问题、风险符号和已读源码。原摘要保留在报告中。

`Delivery.prepare(input, call, stage?)` 的宿主暂存回调把冻结记录合入保存意图的事务。托管输出插件通过受限出口请求当前报告，不能传入任意请求体或自行暂存写入。内置飞书上传单独冻结 multipart 请求，只有在同一租户验证机器人和上传结果后，宿主才能将图片键交给卡片。企业微信正文确认后才安排独立附图。上传键与附图回执均不授予反馈权限。详见[媒体投递与恢复](review-diagram.md#投递与恢复)和[端口实测](review-diagram-research.md#编译后插件的本地复测)。

### 钩子接入例子

只读策略插件可缩小 `aicr.search_code` 的 `maxHits`，并用后置钩子观察结果。钩子可读工具名、调用 ID、参数摘要和所处阶段的上限，展示阶段还提供原始结果字节数和错误状态。正文通过原有的评审回放权限查看。用 `input.digest` 填写 `expectedDigest`，宿主按处理顺序校验，限制只能缩小。展示阶段可用同样方式缩小 `maxVisibleBytes`：

```json
{
  "hooks": [
    {"operation":"tool.invoke","phase":"before","order":50,"timeoutMs":100,"required":false,"permissions":["tool.limit"]},
    {"operation":"tool.invoke","phase":"after","order":50,"timeoutMs":100,"required":false,"permissions":["tool.observe"]}
  ]
}
```

| 钩子字段 | 用途 |
| --- | --- |
| `hooks` | 列出插件可以注册的钩子 |
| `operation` | 指定挂接的操作，此处为工具调用 |
| `phase` | `before` 在执行前限制候选数，`after` 在执行后统计结果 |
| `order` | 指定同一操作、同一阶段内的执行顺序 |
| `timeoutMs` | 限制单个钩子的执行时间，单位为毫秒 |
| `required` | 设为 `false` 时，可选钩子失败不阻断原操作 |
| `permissions` | 指定该钩子申请的权限，此处分别用于限制调用和观察结果 |

在 `activate` 中的核心实现如下（SDK 已按工具类型收窄参数类型，`maxHits` 经配置 schema 校验为正整数；`meter` 是随实例登记了释放器的本地计数器，仅统计结束状态，不接触源码正文）：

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

这里的 `limit` 是统一执行上限，工具实际参数据此收窄。验证时：若原始输入为 20、插件配置 `maxHits` 为 8、宿主硬上限为 10，最终最多返回 8 条；若原始输入为 3，则保持为 3。若前置钩子企图修改目标路径、配置版本或提高总上限，宿主必须拒绝；若后置观察钩子抛错，工具的原始执行记录和返回结果不得受影响。同阶段多个钩子排序时，显式依赖边（`before`/`after`）优先于 `order`，同级 `order` 数值越大越先执行。

## 隔离协议与测试规范

[跨进程传输信封](sdd.md#插件信任与传输)在本地通道上采用“4 字节大端长度头 + UTF-8 JSON”分帧，在远程通道上复用完全相同的帧格式并承载于双向认证的 TLS 流之上。握手消息 `hello` / `ready` 交换支持的传输协议版本列表、插件锁摘要、端口版本、schema 摘要、`maxFrameBytes`、`maxInFlight` 和心跳间隔，双方协商取共同最高版本与较小上限，无交集则直接断开连接。超长帧在分配正文缓冲区前即刻拒收。所有消息载荷严禁携带函数、任意文件路径、宿主机环境变量、原始凭据或数据库连接。

本地传输核对握手所属实例、代次、作用域和租约。反向调用只能访问宿主为该实例列出的绑定与方法。调用已取消或已超时时，宿主在写入传输前返回结果。发送失败释放当前请求名额，进程握手失败时回收该进程。

1. **作用域绑定**：`invoke` 携带方法名、输入参数、`scopeRef`、截止时间与幂等键。`scopeRef` 由宿主签发，强绑定会话、操作主体、配置版本、工作区、已授能力与资源范围。隔离插件反向调用 `ctx.use` 时必须附带当前父请求，不得擅自更换目标实例；截止时间始终取双方剩余时间的较小值。
2. **有序分片与背压**：双向传输的 `chunk` 序号均从 1 开始递增，`ack` 确认最高连续序号。重复分片按摘要去重，跳号或同序号内容不一致一律拒绝。未确认分片数达到窗口上限时暂停读取以实施背压。大体积内容通过只读分段句柄按需拉取，并校验总长度和内容摘要；每次调用由唯一的 `end` 或 `error` 帧结束。
3. **取消与错误映射**：收到 `cancel` 后立即停止下游派发并逐级传播取消信号，连接失联时自动回收句柄与沙箱进程。只读操作重试沿用原 `logicalCallId`，写操作须先调用 `reconcile` 对账。底层传输错误统一映射为 SDK 标准错误码和本地化参数，运行日志只输出脱敏后的识别字段。
4. **一致性测试套件**：跨进程兼容性测试必须覆盖成功、权限拒绝、过期、超限、断连、重复消息、取消、重启、资源泄漏以及跨版本消息混入等场景。使用完全相同的测试输入，对照验证进程内与跨进程模式的返回结果、事件顺序、费用归属与外部副作用完全等价，且未经握手协商的能力绝不被调用。
