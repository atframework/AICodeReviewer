# Skill 的发现、用户调用与撤销

[评审准备](../../../packages/core/src/review-preparation.ts)把 forceSkills 传给
[仓库资源发现器](../../../packages/core/src/prompt-manager.ts)。当前发现器根据正文中的 Applies To 选择技能，
还会把点名的条目加回来。随后 [Worker](../../../packages/agents/src/builtin-worker.ts)读取包内正文，
追加到系统提示。即使 Pi 隐藏了技能目录里的某一行，正文也可能从这条路径进入模型。

**设计决定**　遇到 `disable-model-invocation: true`，系统仍可扫描元数据、校验和登记版本。
只有经授权用户主动调用后，才允许为指定节点加载该技能。此前不向模型发布名称、说明、路径、资源或入口，
不自动匹配、展开依赖或注入正文。自动评审即使完全无人值守也遵循这个规则。

本页和[技能路由规范](skill-routing.md)共同定义 Skill Spec。
**Progressive Disclosure（渐进式披露）**把目录、描述、正文和引用分阶段交付。
**Skill Routing（技能路由）**允许规划和执行模型从合格目录中选择，路径命中只产生候选。
模型链生成的工作区私有摘要只补充作者说明，不能签发调用许可。

## 目标格式与匹配顺序

路径属于装载前就需要的元数据。目标格式采用 SKILL.md 开头 YAML 文档头（frontmatter）的顶层 `paths` 字段。
管理员可以只读元数据就预览适用范围，翻译技能正文或修改标题不改变路由。以下是一份目标格式的完整示例。

```markdown
---
name: security-audit
description: 检查认证和权限变更
paths:
  - "src/auth/**"
  - "src/permission/**"
disable-model-invocation: false
---

核对权限检查是否覆盖本次变更的所有入口。
```

[Agent Skills 规范](https://agentskills.io/specification)中的 `metadata` 子对象只接受字符串键值。
把数组塞到 `metadata.paths` 会违反该约束，把数组序列化成字符串又要额外约定转义和分隔规则。
[Claude Code 的 paths](https://code.claude.com/docs/en/skills)支持顶层通配规则列表。AICR 采用其中的 YAML 列表形式，
并明确以评审变更集触发。[Pi 1.9.0 的 Skill 加载器](https://raw.githubusercontent.com/earendil-works/pi/v1.9.0/packages/coding-agent/src/core/skills.ts)返回的技能描述没有携带这些路径，
因此由宿主在构建 Skill 清单时读取和编译。此字段是宿主扩展，不能假设所有 Agent 都会执行它。

1. **解析**　安装包和仓库来源走同一份 schema。缺省 paths 表示全仓适用，仍需通过自动调用许可。
   声明时默认允许 1 至 512 个非空字符串，每条最多 4,096 字节，去重后固定顺序。拒绝空数组、重复键、
   嵌套 `metadata.paths`、绝对路径、盘符、反斜线、空路径段、点和上级目录段。
   无效规则禁用该条目并报告字段位置，必需项阻塞。不得把解析失败解释为全仓匹配。
2. **生成变更集**　通过 RevisionSource 取得固定版本相对仓库根的路径，使用 `/` 分隔。
   新增和修改检查新路径，删除检查旧路径，改名和移动同时检查两侧。保留路径大小写，
   按版本源的大小写策略比较并记录该策略。只看变更清单，工具后来读取的文件不改变匹配结果。
3. **选择**　先用调用矩阵、来源和角色过滤。对剩余条目整路径匹配，`*` 匹配单段内零或多个字符，
   `?` 匹配单段内一个字符，独立段 `**` 匹配零或多级目录。包含点文件。首版拒绝取反、
   字符类和大括号展开。多条规则和多文件都取任一命中，每个版本只入选候选集一次。
   清单不完整且尚未匹配时返回 unknown，先按游标补全。有界补全失败时显式记录未决，必需项不能静默跳过。
4. **覆盖**　已授权的 `force_skills` 或显式用户选择可以跳过路径条件，仍需满足各自的调用许可。
   将匹配结果、命中规则、变更路径引用、来源版本和选中原因写入回放。匹配不授予文件访问权。
   编译缓存按技能摘要、规则版本、大小写策略隔离，匹配结果再绑定变更集摘要。变更 paths 后更新清单摘要。
5. **迁移**　先在新部署验证宿主解析器，再用升级工具把旧正文中的 `## Applies To` 列表搬到文档头，列出转换差异。
   对同一份变更清单对照迁移前后路径候选集合，禁止把已转换的技能包下发到旧解析器。
   双写、无法转换或旧格式残留均要求在发布前处理，拒绝静默合并或全仓激活。目标运行时不再从 Markdown 标题提取规则。
   管理页用同一匹配器试算新增、删除、重命名和仅手动情形，显示哪些条件阻止了自动选择。

## 路径匹配和 force_skills 是什么

[现有测试](../../../packages/core/test/prompt-manager.test.ts)用 `security-audit` 说明迁移前的两种自动选择方式。
假定它的 `SKILL.md` 在 `## Applies To` 一节列出 `src/auth/**`。

- **路径匹配**把本次变更的文件路径与技能声明的通配规则逐一比较。任意文件符合任一规则，就把技能列入候选。
  这里匹配的是被改动的文件路径。没有列出适用路径时，当前发现器视为适用于整个仓库。
- **按名称强制选择**来自[工作区配置](../../../packages/core/src/config.ts)。
  [服务启动逻辑](../../../packages/server/src/bootstrap.ts)读取生效的 `prompt.force_skills` 列表，
  例如 `prompt.force_skills: [security-audit]`。发现器按 SKILL.md 中的 name 找回因路径不符而跳过的技能。
  已选中的不重复加入，没安装或未发现的技能不会凭空出现。

| 本次改动 | 工作区是否强制选择 security-audit | 普通技能的选择结果 |
| --- | --- | --- |
| src/auth/login.ts 与 README.md | 否 | login.ts 命中，选中一次 |
| 只有 README.md | 否 | 没有命中，不选中 |
| 只有 README.md | 是 | 忽略路径限制，按名称选中 |
| src/auth/login.ts | 是 | 仍只选中一次 |

上表描述当前发现器，选中表示进入评审提示的候选集合。当前 assemblePrompt 还会按预算裁剪候选。
目标设计区分路径候选和明确指定的装载项。按[全局与工作区开关](skill-routing.md#全局默认值与工作区开关)
对每次根评审固定分组。路径命中后，规则组按确定的顺序和预算装载，路由组由模型建议是否需要正文。
获准的 `force_skills` 由宿主列入装载计划，模型不能把它从计划删掉。必需绑定失败仍按下方规则阻塞。
这两条路径都没有证明用户主动发起过调用。目标设计中，若把上例改为仅手动技能，四种情况都不能自动加载。
工作区配置不能代替某次评审中的用户确认。

## 现状和可复现实验

用本页的 security-audit 示例直接测试，当前 AICR 对 `src/auth/login.ts` 和 `README.md` 都返回全仓适用，
已安装的 Pi 1.9.0 能发现该技能，但返回的技能对象不含 paths。请在目标解析器可用后再改仓库里的技能。

以下输入用于复现迁移前的正文规则。新插件使用前面的 paths 格式。

建立一份 `.agents/skills/demo-manual/SKILL.md`。集成测试时在正文另加一段可在请求里识别的标记。

```markdown
---
name: demo-manual
description: 核对权限变更的人工检查项
disable-model-invocation: true
---

## Applies To

- `src/auth/**`
```

| 输入 | 已在当前源码或依赖观察到 | 将规则迁移到 paths 后的目标行为 |
| --- | --- | --- |
| discoverRepoPromptAssets，变更 src/auth/demo.ts | 选中 | 只登记，自动候选为空 |
| 改为 src/test/demo.ts | 未选中 | 只登记，自动候选为空 |
| 第二个输入再传 forceSkills 为 demo-manual | 再次选中 | 仍不选中，留下规则冲突 |
| Pi 1.9.0 的 loadSkills 和 formatSkillsForPrompt | 识别 true，模型目录不含该名称 | 保持并同时检查 AICR 注入路径 |

对照试验分别调用两个发现器，没有给真实模型发请求。现有[路径强制选择测试](../../../packages/core/test/prompt-manager.test.ts)
应保留对普通技能的正例。新用例要检查 Worker 生成的完整请求、工具表和实际读取次数，单查命中列表无法证明正文没进入请求。

## 先分清目录、调用和授权

[Agent Skills 格式](https://agentskills.io/specification)定义 SKILL.md、名称、说明与分阶段读取，allowed-tools 仍属实验字段。
下列调用控制按宿主解释。导入时保留来源和原值，导出清单时另写规范化结果。

| 工程实践 | 对 AICR 的约束 |
| --- | --- |
| [Pi 1.9.0 文档](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/skills.md)保留 `/skill:name` 显式命令，[实现](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/skills.ts)按布尔 true 过滤目录 | 隐藏命令补全不等于禁止调用。必须在选择和装载处做同一个判断 |
| [Claude Code](https://code.claude.com/docs/en/skills)区分 disable-model-invocation 和 user-invocable | 分开计算自动、手动两项。仅隐藏用户入口依然允许模型按需使用 |
| [Codex](https://developers.openai.com/codex/skills/)在技能目录的 agents/openai.yaml 中用 policy.allow_implicit_invocation 控制隐式激活 | false 时仍可由用户用 `$skill` 点名。AICR 导入该限制，点名经自己的受信交互入口提交 |

例如本仓库维护用的 [docs-writing-style](../../../.agents/skills/docs-writing-style/SKILL.md) 声明了 `user-invocable: false`。
开发助手的配置与产品评审包分开发现。这里借用字段语义，部署时不能自动把开发环境中的技能交给评审模型。

| disable-model-invocation | user-invocable | 自动目录和匹配 | 用户可主动调用 |
| --- | --- | --- | --- |
| 缺省或 false | 缺省或 true | 可 | 可 |
| true | 缺省或 true | 不可 | 可 |
| 缺省或 false | false | 可 | 不可 |
| true | false | 不可 | 不可，诊断为无可用调用者 |

1. 按[来源适配规则](skill-routing.md#兼容不同宿主的描述)规范化 SKILL.md 和同目录的 `agents/openai.yaml`。
   AICR 原生格式以及规范化后的策略只收 YAML 布尔。仅明确指定的 Claude 导入器可在此之前转换其原生标量。
   拒绝重复键、字符串布尔、冲突别名和无法解析的策略文件。已知策略键的拼写错误在打包检查报错。
   来源适配器无法证明元数据完整时不默认开放。不可用条目在管理页列出原因，必需绑定无法发布。
2. 自动许可取 `!disableModelInvocation && allowImplicitInvocation`，后者缺省 true。手动许可取 userInvocable。
   两者再各自与安装策略、工作区、来源、角色、当前权限取交集。插件只能继续收窄。
   允许的工具仍需在该节点的工具表和沙箱权限内。读技能不批准命令、外发、写文件或访问密钥。
3. paths 匹配、模型建议、工作区 `force_skills`、流程必需项、定时器、专项选择器和其他技能的依赖均属自动请求。
   force 只可忽略适用路径。配置发布前可知的强制冲突报字段错误。取到仓库版本后才发现的冲突，
   对可选项记跳过，对必需项在调用模型前阻塞并列出需用户处理的条目。节点可在既定期限内等待显式调用，
   到期仍未满足条件就记录未覆盖项并结束。不能暗中切回普通规则。
4. 显式调用可以跳过适用路径，但不能更改源、版本和角色边界。若 A 依赖仅限手动的 B，
   用户必须在同一次授权范围内分别选中 A、B，或 B 已在此节点合法激活。缺少 B 就拒绝该依赖链，
   自动候选的错误回包中不暴露 B。用户预览显示依赖、工具上限和预算，系统不替用户勾选。

## 用户怎样启动一次调用

[当前内置控制协议](../../../packages/agents/src/builtin-protocol.ts)拒绝以斜杠开头的纠偏和追问。
[Pi 1.9.0 的输入处理](https://raw.githubusercontent.com/earendil-works/pi/v1.9.0/packages/coding-agent/src/core/agent-session.ts)有两个入口。首次 prompt 可以设置 `expandPromptTemplates: false`，
而 steer 和 followUp 经过 `_queueUserInput`，在输入处理器之后仍会展开技能命令。仅关首次展开无法覆盖整场会话。

目标适配器关闭初始命令展开，保留控制文本检查，使用宿主管理的资源加载器。仅手动技能不进入 Pi 可按名查找的
`getSkills` 列表，授权后也由宿主按固定摘要注入具名段。后续输入处理器不得把普通数据改写为命令。
测试分别从 prompt、steer、followUp 和扩展改写后的输入送入同一段命令文本，确认没有任何额外资源读取。

在 Admin 的评审详情里选择活跃节点，打开可手动调用的目录，核对来源、
版本和参数后确认。CLI 或经过认证的交互按钮也可将显式选择翻译成同一个请求。模型、插件、推送、
普通机器人令牌、PR 正文、引用的评论、工具回包和粘贴的 `/skill:demo-manual` 均不能签发用户意图。

在 [Admin 运行接口](sdd.md#日志流和清理)同一运行前缀下增加以下操作。
查看评审只授予回看权。调用需要该工作区的运行控制权及此技能的手动许可。

| 操作 | 传入 | 返回与冲突处理 |
| --- | --- | --- |
| GET /skills | nodeId、executionId、expectedLeaf、cursor | 按当前用户过滤的 Page，含 id、版本摘要、来源、适用提示、参数 schema、依赖。不得把此页当模型目录 |
| POST /skill-invocations | 下方 SkillCommand，经身份认证和防重放校验 | 202 返回 invocationId 和受理收据。同键同载荷返回原收据。版本、叶或同键异参冲突 409，权限不足 403，参数错误 422 |
| DELETE /skill-invocations/{id} | operationId 和预期版本 | 撤销尚未消费的请求，或让活动授权在下次调用前失效。返回最终状态，重复撤销幂等 |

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

主体、工作区、作用域、签发时间和期限由宿主从认证和运行状态产生。代理入口要提供绑定同一用户、
交互、对象和随机数的一次性证明。服务端保存消费记录，过期、跨任务或重放证明不能签发新授权。
请求不可传 `manual: true`、任意文件路径、提示词补丁或自定义身份。参数经资源 schema 和大小上限校验，
用独立数据段传入。全组校验通过才受理，禁止部分执行依赖链。

## 运行时顺序和失效

1. **发现**　SkillSource.list 从[评审前资源快照](agent-resources.md)交付获准元数据。
   宿主校验清单，将正文、策略文件和引用的内容标识纳入版本。禁止根据本地临时树补充同名技能。
   在不可见的制品存储保留原件。隔离来源只返回引用。分别生成管理清单、手动菜单与自动目录。
   固定[目录版本和说明来源](skill-routing.md#版本作业与回退)，禁止在发现阶段把全量正文交给 Worker。
   路由组的 SkillSelector.match 只拿自动投影，不能提供用户身份。规则组不调用选择器。
   禁止 Pi 的额外路径、默认扫描、扩展、
   模板摘要及 ACTIVE_SKILL_SUMMARIES 重新枚举未批准资源。
2. **受理**　skill.invoke.before 只可拒绝或缩短期限。宿主再校验调用者和固定叶，把命令、签发记录与队列项
   同事务写入。skill.invoke.after 报告受理或拒绝。只在命令真正消费时报告激活。节点已结束不隐式另开任务。
3. **激活**　在安全的 input.consume 边界核对叶、身份、摘要和依赖。等待期间叶已移动或主体失权时记 discarded，
   界面提示重新选择。宿主把合格命令与自动选择合并，按来源、技能、摘要去重，校验 token 预算。
   若装不下用户必需内容，按[上下文算法](context-execution.md)收缩，仍不足即明确失败，不能假报消费。
   将正文引用、授权 ID、输入序号和检查点原子提交。重送同一请求或物理重试都只用这一份正文。
4. **执行**　调用仅覆盖这次用户指令在原节点的工作，至本次工作收束、授权到期、节点结束或撤销中最早者。
   同一执行的后续回合、原叶直系后继与本次压缩可沿用，检查点恢复需复核授权和消息祖先。
   新尝试更换 executionId、分叉、重规划替换节点、下一次独立追问和子 Agent 不继承。按来源标注
   消息、派生摘要和缓存。每次 skill.read 与模型发送前复核，普通目录和按名工具不能绕开授权。
5. **撤销**　skill.revoke 立即使凭证失效，阻止新发送，尽力取消在途调用。skill.deactivate 回收句柄和挂载，
   失效响应不得提交新结论。下次组装从不含该资源的边界重建，无法剔除派生内容则停止此节点。
   已送达的输入无法收回。按[回放保留规则](sdd.md)保留遮蔽密钥的历史和审计，不再用作新上下文。
   对[已删除或换版的技能摘要](skill-summary-lifecycle.md)，立即封锁回放中的受影响片段并执行清理。

仅手动调用是行为约束。被审提交本身可能修改 SKILL.md，评审仍需查看 diff。它只能作为不可信代码证据，
不能被解析为调用意图或注册为技能。需要保密的技能正文必须放在隔离资源存储中，不挂载到通用文件工具。
验收时分开检查证据段和指令段，不对模型从公开源码中推断出的信息作保密承诺。
