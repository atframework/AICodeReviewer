# Skill 的发现、用户调用与撤销

在现行代码中，[评审准备模块](../../../packages/core/src/review-preparation.ts)会把 `forceSkills` 传给[仓库资源发现器](../../../packages/core/src/prompt-manager.ts)。当前发现器不仅通过正文里的 `## Applies To` 挑选技能，还会把 `forceSkills` 点名的条目强制拉回；随后 [Worker](../../../packages/agents/src/builtin-worker.ts) 直接把技能正文追加到系统提示词中。这就导致一个隐患：即便 Pi 在模型目录里隐藏了某条技能，它的完整正文仍然可能绕道进入模型上下文。

**核心设计决定**：当技能声明了 `disable-model-invocation: true` 时，系统依然会扫描其元数据、校验格式并登记版本，但**只有经授权用户主动发起调用后**，才允许向指定节点加载该技能。在用户显式调用之前，绝不向模型暴露其名称、说明、路径、引用资料或触发入口，也不允许自动路径匹配、`force_skills` 或其他技能依赖将其带入。无人值守的自动评审同样严格遵守这条规则。

本文档与[技能路由规范](skill-routing.md)共同构成新平台的 Skill 规范。**渐进式披露（Progressive Disclosure）**负责按阶段交付目录、说明、正文和附属引用；**技能路由（Skill Routing）**允许规划和执行模型在合格候选内按需选择，路径命中仅产生候选资格；工作区私有的自动摘要只作作者说明的补充线索，绝不能签发调用许可。

## 目标格式与匹配顺序

适用路径是加载正文之前就需要读取的元数据。新平台将路径规则正式放在 `SKILL.md` 开头的 YAML 文档头（frontmatter）顶层 `paths` 字段中。这样做有两个直接好处：管理员只需解析元数据就能预览匹配范围，且翻译技能正文或调整正文标题都不会意外改变路径匹配。以下是目标格式的完整示例：

```markdown
---
# 指定调用技能时使用的名称
name: security-audit
# 向选择器说明技能适合处理的任务
description: 检查认证和权限变更
# 变更路径匹配任一规则时，技能才进入自动选择范围
paths:
  - "src/auth/**"
  - "src/permission/**"
# 允许模型按需调用，路径命中不会强制加载
disable-model-invocation: false
---

核对权限检查是否覆盖本次变更的所有入口。
```

之所以采用顶层 `paths` 数组，是因为 [Agent Skills 规范](https://agentskills.io/specification)规定 `metadata` 子对象只接受字符串键值——将数组强行放入 `metadata.paths` 会违反规范，序列化成字符串又会额外引入转义与分隔规则。[Claude Code 的 `paths` 字段](https://code.claude.com/docs/en/skills)支持顶层通配列表，AICR 采纳其中的 YAML 列表写法，并明确限定按评审变更集触发。由于 [Pi 1.9.0 的 Skill 加载器](https://raw.githubusercontent.com/earendil-works/pi/v1.9.0/packages/coding-agent/src/core/skills.ts)返回的描述对象不携带路径规则，因此由 AICR 宿主在构建技能清单时读取并编译（属于宿主侧扩展，不能假设所有外部客户端都会执行它）。

1. **解析与校验**：插件安装包与仓库来源走同一套 schema。省略 `paths` 表示全仓适用（仍须满足自动调用许可）。显式声明时默认允许 `1`–`512` 条非空字符串规则，单条最长 `4,096` 字节，去重后保留声明顺序。拒绝空数组、重复键、嵌套 `metadata.paths`、绝对路径、盘符、反斜杠、空路径段以及 `.`/`..` 目录段。非法规则直接禁用该技能并报错定位字段（若为必需项则阻塞评审），严禁将解析失败当作“全仓匹配”。
2. **构建变更集**：通过 `RevisionSource` 获取固定版本相对仓库根的变更路径（统一以 `/` 分隔）：新增和修改检查新路径，删除检查旧路径，重命名和移动同时检查新旧两侧。保留原始大小写，按版本源的大小写策略比较并记录策略本身。路径匹配仅依据本次评审变更集，后续模型通过工具读取的其他文件不会回过头改变技能匹配结果。
3. **通配匹配**：先经过调用许可、来源和角色过滤，再对剩余技能做整路径匹配——`*` 匹配单段内零或多个字符，`?` 匹配单段内单个字符，独立段 `**` 匹配零或多级目录，默认包含以 `.` 开头的点文件；首版不支持取反（`!`）、字符类（`[a-z]`）与大括号展开（`{a,b}`）。多条规则与多个变更文件取“任一命中”，每个技能版本最多入选候选集一次。如果变更列表分页不全且尚未命中，状态记为 `unknown` 并按游标补全；有界补全仍失败时明确记为未决，必需项不得静默跳过。
4. **强制项与缓存**：已授权的 `force_skills` 和用户显式调用可以跳过路径条件，但依然必须通过各自的调用权限校验。每次匹配结果、命中的规则序号、变更路径引用、来源版本和入选理由都会写入执行回放；路径命中本身不授予任何文件访问权限。编译缓存按“技能摘要 + 规则版本 + 大小写策略”隔离，匹配结果缓存再绑定变更集摘要，修改 `paths` 会直接更新清单摘要。
5. **平滑迁移**：新部署先上线宿主 `paths` 解析器，再通过迁移工具把旧技能正文中的 `## Applies To` 列表搬迁至文档头并输出差异报告。用同一份变更集核对迁移前后的路径候选完全一致，并禁止把已转换的技能包下发给旧解析器。同时写了两套规则、无法无损转换或残留旧格式时，发布前直接报错，绝不静默合并或扩大为全仓激活；目标运行时彻底停止从 Markdown 正文标题提取路径规则。管理端复用同一匹配器，支持模拟新增、删除、重命名和仅手动场景，并直观显示拦截原因。

工作区采用[优化后的路径规则](skill-optimization.md#候选修改与生效顺序)时，宿主只在对应来源版本下使用已发布的覆盖配置，保留作者原始 `paths` 供核对。每次评审仍按上述规则校验，先复核调用许可，再检查变更路径。预览时并排显示原始规则、当前生效规则与候选规则的命中范围。

## 路径匹配和 `force_skills` 是什么

[现有单元测试](../../../packages/core/test/prompt-manager.test.ts)以 `security-audit` 为例，演示了迁移前的两种自动选择机制（假定其 `SKILL.md` 在 `## Applies To` 下声明了 `src/auth/**`）：

- **路径匹配**：将本次改动的文件路径与技能声明的通配规则逐一比对，只要任意改动文件命中任意规则，该技能就进入候选（未声明路径时视作全仓适用）。
- **按名称强制选择**：由[工作区配置](../../../packages/core/src/config.ts)控制，[服务启动逻辑](../../../packages/server/src/bootstrap.ts)读取 `prompt.force_skills`（例如 `prompt.force_skills: [security-audit]`）。发现器按 `SKILL.md` 中的 `name` 把因路径未命中而跳过的技能重新选入；已选中的不重复加入，未安装或未发现的技能不会凭空生效。

| 本次改动的文件 | 是否配置 `force_skills: [security-audit]` | 普通技能的选择结果 |
| --- | --- | --- |
| `src/auth/login.ts` 与 `README.md` | 否 | `login.ts` 命中规则，选中一次 |
| 仅 `README.md` | 否 | 未命中规则，不选中 |
| 仅 `README.md` | 是 | 跳过路径限制，按名称强制选中 |
| `src/auth/login.ts` | 是 | 仍只选中一次，不重复加入 |

上表反映的是现行发现器的行为（“选中”代表进入候选，随后 `assemblePrompt` 还会按配额裁剪）。在新平台中，路径命中只产生候选资格：按[全局与工作区开关](skill-routing.md#全局默认值与工作区开关)分流后，规则组按固定顺序和上限加载，路由组交由模型决定是否加载正文；而经批准的 `force_skills` 由宿主直接列入加载计划，模型无权将其移除（若必需绑定缺失则按规则阻塞）。

需要特别注意：**无论是路径匹配还是 `force_skills`，都没有证明用户针对本次评审主动发起了调用**。因此在新平台中，一旦上述技能被设为仅限手动调用，表中的四种情况全都不会自动加载——工作区静态配置不能替代某次评审中的用户显式确认。

## 现状和可复现实验

将前文的顶层 `paths` 格式示例直接输入现行代码测试时，当前 AICR 对 `src/auth/login.ts` 和 `README.md` 均判定为全仓适用；而本机安装的 Pi 1.9.0 能发现该技能，但返回的技能对象不含 `paths`。因此必须等目标宿主解析器落地后，再迁移仓库内的技能文件。

下面用迁移前的正文规则构造可复现对照：新建 `.agents/skills/demo-manual/SKILL.md`（做集成测试时可在正文附加一段唯一标记，用于检查最终发往模型的报文）：

```markdown
---
# 指定用户手动调用时使用的技能名
name: demo-manual
# 说明手动检查的用途，供用户选择
description: 核对权限变更的人工检查项
# 声明仅限手动调用，目标宿主须阻止自动加载
disable-model-invocation: true
---

## Applies To

- `src/auth/**`
```

| 测试输入 | 当前代码 / 依赖的实测行为 | 迁至 `paths` 后的目标行为 |
| --- | --- | --- |
| `discoverRepoPromptAssets`，变更 `src/auth/demo.ts` | 被选中 | 仅登记到管理清单，自动候选为空 |
| 变更改为 `src/test/demo.ts` | 未选中 | 仅登记到管理清单，自动候选为空 |
| 上一输入叠加 `forceSkills: ["demo-manual"]` | 再次被选中 | 依然不选中，并记录配置规则冲突 |
| Pi 1.9.0 `loadSkills` 与 `formatSkillsForPrompt` | 识别 `true`，模型目录不含该项 | 保持该行为，并同步封堵 AICR 正文拼接路径 |

上述实验分别直接调用了两个发现器，未发起真实模型请求。后续回归须继续保留[现有普通技能强制选择测试](../../../packages/core/test/prompt-manager.test.ts)，并新增端到端用例核查 Worker 发出的最终模型请求、工具目录和实际文件读取次数——仅检查发现器的命中列表不足以证明正文未被隐式注入。

## 目录可见性、调用方式与授权规则

[Agent Skills 规范](https://agentskills.io/specification)定义了 `SKILL.md`、名称、说明和分阶段加载（`allowed-tools` 目前仍属实验字段），具体的调用控制则由各宿主解释。AICR 导入时完整保存来源与原值，导出清单时另行输出规范化结果：

| 主流客户端约定 | 对 AICR 设计的具体约束 |
| --- | --- |
| [Pi 1.9.0 文档](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/skills.md)保留 `/skill:name` 显式命令，[源码实现](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/skills.ts)按布尔 `true` 过滤目录 | 隐藏命令补全不等于阻断调用；必须在发现、选择和激活三处执行同一判断 |
| [Claude Code](https://code.claude.com/docs/en/skills) 分别提供 `disable-model-invocation` 与 `user-invocable` | 自动调用与手动调用完全解耦；仅对用户隐藏入口时，模型依然可以按需选用 |
| [Codex](https://developers.openai.com/codex/skills/) 在伴随文件 `agents/openai.yaml` 中通过 `policy.allow_implicit_invocation` 限制隐式触发 | 设为 `false` 时仅允许用户点名调用；AICR 导入该限制，但点名操作走 AICR 自身的受控交互接口 |

例如本仓库内部维护技能 [`docs-writing-style`](../../../.agents/skills/docs-writing-style/SKILL.md) 就声明了 `user-invocable: false`。开发助手的本地技能与线上评审产品包相互隔离，线上部署绝不会把仓库维护技能自动注入给产品评审模型。下表列出两个布尔开关的完整权限矩阵：

| `disable-model-invocation` | `user-invocable` | 自动目录与匹配 | 用户手动调用 |
| --- | --- | --- | --- |
| 省略或 `false` | 省略或 `true` | 允许 | 允许 |
| `true` | 省略或 `true` | 禁止 | 允许 |
| 省略或 `false` | `false` | 允许 | 禁止 |
| `true` | `false` | 禁止 | 禁止（诊断提示无可用调用方） |

1. **严格布尔校验**：按[来源适配规则](skill-routing.md#兼容不同宿主的描述)规范化 `SKILL.md` 与 `agents/openai.yaml`。AICR 原生格式和规范化结果只接受标准 YAML 布尔值（仅显式指定的 Claude 导入器允许在此前转换其原生标量）；拒绝重复键、字符串布尔（如 `"true"`）、冲突别名和损坏的伴随文件，已知策略键拼写错误在打包检查即报错。适配器无法确认元数据完整时默认保守拒绝；不可用条目在管理页列明原因，若被设为必需绑定则阻止配置发布。
2. **权限交集计算**：自动调用许可 = `!disableModelInvocation && allowImplicitInvocation`（后者默认 `true`），手动调用许可 = `userInvocable`；两者再分别与部署策略、工作区策略、来源限制、专项角色和当前主体权限取交集，任何插件只能进一步收窄。技能声明的 `allowed-tools` 必须落在节点已有工具表和沙箱权限之内；阅读技能正文绝不会授予脚本执行、外部发送、文件写入或读取密钥的权限。
3. **自动调用归类与冲突处理**：路径匹配、模型选择技能、工作区 `force_skills`、流程必需项、定时任务、专项选择器以及其他技能的依赖声明，全部归为自动调用请求。`force_skills` 只能豁免路径条件：若配置发布前即可发现强行指定了仅手动技能，直接报字段错误；若拉取仓库版本后才发现冲突，可选项记为跳过，必需项则在模型调用前阻塞并列出待用户处理的清单（节点可在期限内等待用户显式确认，超时则记录未覆盖项并结束，不得隐式切回普通规则）。
4. **显式调用依赖链**：用户手动调用可跳过路径限制，但不可突破来源、版本与角色边界。如果技能 A 依赖仅限手动调用的技能 B，用户必须在同一次授权确认中同时勾选 A 和 B（或 B 已在该节点合法激活）；缺少 B 则拒绝整条依赖链，且在自动候选报错中不泄露 B 的存在。界面预览会完整展示依赖列表、工具上限和配额开销，绝不替用户默认勾选。

## 用户怎样启动一次调用

[现行内置控制协议](../../../packages/agents/src/builtin-protocol.ts)禁止以 `/` 开头的纠偏与追问文本。经查 [Pi 1.9.0 会话源码](https://raw.githubusercontent.com/earendil-works/pi/v1.9.0/packages/coding-agent/src/core/agent-session.ts)，输入展开存在两个入口：首次 `prompt` 可通过 `expandPromptTemplates: false` 关闭展开，但 `steer` 和 `followUp` 经过 `_queueUserInput` 后依然会按技能命令展开。因此，仅仅关闭首次展开无法堵住整场会话的漏洞。

新平台适配器彻底关闭初始命令展开、保留控制文本拦截，并接管 Pi 资源加载器：仅限手动调用的技能根本不进入 Pi 可按名检索的 `getSkills` 列表，用户授权后由宿主按固定内容摘要直接注入具名段，后续输入处理器严禁将普通文本改写为技能命令。验收测试会分别从 `prompt`、`steer`、`followUp` 及扩展改写后的输入投递同一条 `/skill:...` 文本，验证不会触发任何额外资源读取。

合法的用户手动调用路径是：在 Admin 的评审详情页选中活跃节点，打开该节点允许手动调用的技能菜单，核对来源、版本、依赖与参数后点击确认；CLI 或经认证的 IM 交互按钮也可将明确的用户确认翻译为同一个标准请求。模型输出、插件、Webhook 推送、普通机器人令牌、PR 正文、引用评论、工具回包或聊天中粘贴的 `/skill:demo-manual` 文本，均无权发起用户调用意图。

在 [Admin 运行接口前缀](sdd.md#日志流和清理)下新增以下三个接口（注意：普通评审查看权不含调用权，发起调用须同时具备该工作区的运行控制权和该技能的手动调用许可）：

| 接口 | 输入参数 | 返回与冲突处理 |
| --- | --- | --- |
| `GET /skills` | `nodeId`、`executionId`、`expectedLeaf`、`cursor` | 返回按当前用户权限过滤的手动技能菜单（含 ID、版本摘要、来源、适用提示、参数 schema 与依赖），绝不将其充当模型自动目录 |
| `POST /skill-invocations` | 下述 `SkillCommand`，须经身份认证与防重放校验 | 返回 `202`、`invocationId` 与受理记录；同幂等键同载荷返回原记录；版本/节点漂移或同键异参返回 `409`，无权限返回 `403`，参数非法返回 `422` |
| `DELETE /skill-invocations/{id}` | `operationId` 与预期版本 | 撤销尚未消费的队列命令，或令活动授权在下一次调用前失效；返回最终状态，重复撤销幂等 |

```ts
type SkillCommand = {
  operationId: string, executionId: string, nodeId: string, expectedLeaf: string,
  selections: { id: string, digest: string, args: Record<string, unknown> }[]
}
type InvocationPolicy = {
  automatic: boolean, manual: boolean, sourceDigest: string, reasonCodes: string[]
}
type SkillActivation = {
  invocationId: string, nodeId: string, executionId: string, originLeaf: string,
  skillId: string, digest: string, policyDigest: string, issuerRef: string,
  expiresAt: number, state: "accepted" | "active" | "discarded" | "revoked" | "closed"
}
```

操作主体、工作区、作用域、签发时间和有效期均由宿主根据认证会话与运行状态自动填充。若经由 CLI 或 IM 按钮等代理入口提交，必须携带绑定“同一用户 + 交互事件 + 目标对象 + 一次性随机数”的短期证明，服务端记录已消费状态，拒绝过期、跨任务或重放请求。请求体严禁传入 `manual: true`、任意文件路径、提示词补丁或伪造身份；用户参数经技能 schema 和大小上限校验后放入独立数据段；多选依赖链实行整组原子校验，严禁部分激活。

## 运行时顺序和失效

1. **发现与三目录分离**：`SkillSource.list` 仅从[评审前资源快照](agent-resources.md)交付已授权元数据，宿主校验清单并将正文、伴随策略文件及引用列表的内容标识纳入版本，严禁从本地临时工作树按名称补缺。技能原文存放在不可直接访问的私有存储中，隔离来源只返回引用。宿主据此生成三份互不混用的视图：管理清单、手动菜单和自动目录，并锁定[目录版本与说明来源](skill-routing.md#版本作业与回退)，禁止在发现阶段把全量正文传给 Worker。路由组的 `SkillSelector.match` 只接收自动目录且不暴露用户身份，规则组不调用选择器；同时禁用 Pi 的额外技能路径、默认扫描、扩展自动注入和旧版 `ACTIVE_SKILL_SUMMARIES` 重新枚举。
2. **受理与持久化**：`skill.invoke.before` 钩子只允许拒绝调用或缩短有效期。宿主复核操作者权限与 `expectedLeaf` 后，将命令、授权记录和待消费队列项在同一事务中落库，由 `skill.invoke.after` 记录受理或拒绝（仅当命令真正并入上下文时才触发激活事件）。目标节点已结束时拒绝受理，绝不隐式新开任务。
3. **安全边界激活**：在下一个安全的 `input.consume` 边界，宿主复核会话节点、用户权限、版本摘要与依赖链。若等待期间节点已经推进或操作者权限被撤销，命令记为 `discarded` 并提示界面重新确认。通过校验后，宿主把用户显式命令与自动选择结果合并，按来源、技能与摘要去重并检查上下文空间——如果装不下用户显式要求的内容，先走[上下文压缩流程](context-execution.md)腾出空间，仍装不下则明确失败而不假报已消费。正文引用、授权 ID、输入序号与检查点同事务提交，后续同一请求的重放或物理重试均复用该版本正文。
4. **作用域与禁止继承**：一次用户显式授权的有效期止于“本次人工指令收尾、授权到期、目标节点结束或用户主动撤销”四者中最早发生者。同一执行的后续回合、起始节点的直系后继及当次压缩可以沿用该激活状态（检查点恢复前须复核授权与节点祖先关系）；但新尝试更换 `executionId`、会话分叉、重规划替换节点、下一次独立追问以及派生的子 Agent 一律不继承。所有相关消息、派生摘要与缓存均标注来源，每次 `skill.read` 和模型发送前再次核验，防止普通目录或工具绕开权限。
5. **立即撤销与清理**：调用 `skill.revoke` 后凭证立即失效，宿主阻断后续模型发送并尽力取消在途调用，随后由 `skill.deactivate` 回收读取句柄与挂载，且失效后的迟到响应不能提交新结论。下一轮上下文从不含该技能的安全节点重建，若无法彻底剥离派生内容则直接中止该节点。已经发往远端模型的历史报文无法追回，按[回放保留规则](sdd.md)经密钥遮蔽后保留至到期供审计，绝不再作新上下文；如果触发了[技能删除或版本更新](skill-summary-lifecycle.md)，则立刻封锁回放中的受影响摘要片段并启动清理。

最后需要明确边界：仅限手动调用属于行为控制而非代码保密机制。如果待审代码提交本身修改了仓库中的 `SKILL.md`，评审依然需要查看该文件的 diff，但它仅作为不可信待审代码呈现，绝不会被解析为调用意图或注册为生效技能。真正需要保密的内部技能正文，必须存放在宿主隔离资源存储中，绝不挂载给通用文件工具；验收时需分开检查代码依据段与指令段，且不对模型从公开源码自行推断出的信息作保密承诺。
