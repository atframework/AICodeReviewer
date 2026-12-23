# Agent Resource SDK 与评审前资源快照

[评审编排器](../../../packages/server/src/review-orchestrator.ts)把过滤后的变更路径交给 `fetchScoped`，
[评审准备](../../../packages/core/src/review-preparation.ts)再从本地树发现指令和技能，按路径和名称从 policyRoot 补缺。
[Git 适配器](../../../packages/vcs/src/git.ts)对部分 PR 另从 Base 读取 REVIEW.md。
只修改 `src/auth/login.cpp` 时，根指令、模块规则和鉴权技能可能都没出现在变更清单里。

本页是[产品规格](spec.md)与[设计说明书](sdd.md)的执行契约。每次根评审在分类、规划、专项匹配和第一轮模型调用前
完成资源发现、增量获取和快照提交。所有入口经过同一流程，包括人工重评、延期执行和批量评审。
没有有效变更且按规则直接结束的请求记录跳过原因，不创建 Agent。重试和恢复核对原快照，不重新解析浮动版本。

## 从取源到第一轮请求

```mermaid
flowchart TD
  A[准入并固定代码与资源版本] --> B[枚举变更和改名前后路径]
  B --> C[汇总插件声明与允许的资源范围]
  C --> D[按固定视图发现文件和版本]
  D --> E[比较清单并增量读取]
  E --> F[校验权限、完整性和依赖]
  F --> G{必需项已满足}
  G -->|否| H[限次恢复或报告阻塞]
  G -->|是| J[关联有效技能摘要或作者说明]
  J --> I[原子提交资源快照和缺口]
  I --> K[排队生成、对账和清理]
  I --> L[分类、规划和专项匹配]
  L --> M[规则组或路由组选择技能]
  M --> N[主审和专项按节点装载]
  N --> O[按快照补读并在结束时释放]
```

1. **固定输入**　宿主验证事件、仓库、凭据和工作区，固定配置、插件、角色、模型、语言、分流结果及代码对。
   在受理时把命名资源引用解析到确定版本并记录来源身份、权限域与视图指纹。准入期间解析失败按同一事件幂等重试，
   未确定来源前不能确认已固定。延期期间若明确撤销访问则中止。每个额外资源库单独授权和固定。
2. **确定需求**　按 `listChanges` 的完整授权范围取得路径，记录删除旧路径、移动两侧和缺页。
   先按工作区范围过滤，再按评审范围匹配。用于展示或裁剪 diff 的字节数、最大文件数不截断资源发现。
   角色还未选定时只取所有获准角色的描述、触发条件和依赖声明，避免先选角色才能发现触发条件。
3. **发现并比较**　宿主合并精确路径、祖先路径及允许枚举的目录。指定固定版本，先查询目录和轻量元数据，
   再按[增量算法](#增量获取与完整性)领取必需内容。代码差异获取与资源获取可并行。禁止把资源路径加入
   待评审文件列表，禁止让资源命中改变 diff、评论行锚点或代码搜索范围。
4. **解析并提交**　规范化、验证冲突和依赖。记录适用路径、角色、来源、版本、授权、完整性、费用和缺口。
   按来源代次与撤销序号核对技能摘要，只关联同代有效版本，否则固定作者说明。
   提交时重验租约和撤销序号。快照头、条目引用、清单指纹、根运行绑定及后台事件同事务发布。
   并发重领按根运行及冻结输入幂等提交。暂存失败不可见，孤儿由宿主清理。禁止以部分写入启动模型。
5. **消费**　摘要生成不阻塞规划。先组装适用常驻规则和角色描述，
   再执行[技能分流](skill-routing.md#分流与规则对照)。仅手动技能不进入自动目录、摘要作业或模型。
   主审、专项、核验及重规划共享快照 ID，各节点按权限重新投影。禁止 Pi 默认扫描本地仓库或重新展开命令。
6. **结束与恢复**　重启时验证同一指纹、授权和资源租约，只补取原版本缺块。原版本不可得时记录缺口，禁止切换到最新。
   最后一个使用者释放后清理节点挂载和临时文件。快照引用不能覆盖[删除和撤权](#更新删除与其他派生资源)。

## 来源策略和工作区覆盖

代码证据使用获准的 Base 与 Head 对。指令来源单独配置，默认使用可信的 Base。平台保护规则、工具上限、
输出契约和插件可执行代码只来自已发布制品。工作区策略通过版本化配置发布。仓库只能贡献已准入的数据资源，
不得注册新的可执行实现、提高权限、改变模型出口或修改自身信任策略。

```yaml
agent_resources:
  enabled_providers: [instructions, skills, specialists, prompts, mcp-descriptors]
  source:
    mode: base
  extra_sources: []
  required: []
  limits:
    max_entries: 262144
    max_bytes: 1073741824
    page_size: 2048
    deadline_ms: 1800000
workspaces:
  instances:
    payments:
      agent_resources:
        source:
          mode: trusted_ref
          binding: payments-policy
          ref: stable
        extra_sources:
          - binding: shared-review-resources
            ref: published
            namespace: shared
        required: [instructions/root, shared/security-audit]
        limits:
          max_entries: 524288
    game:
      agent_resources:
        source:
          mode: base
```

- 上述为目标配置。第一段展示全局默认值，额度为可调建议初值。按 schema、部署 `agent_resources`、
  `workspaces.defaults.agent_resources`、`workspaces.instances.<id>.agent_resources` 合并。
  数值逐字段继承，source 整体替换，列表整表替换，显式空表清空可选项。部署强制的保护项及权限上限不可被覆盖。
  非法组合、null、越权绑定、重复别名、超限或无法提供必需项的配置拒绝发布。Admin 展示每项生效来源与试算差异。
- `binding` 与 `ref` 指向已授权 VCS 实例和管理员登记的版本别名。别名可以映射完整 Git 提交或受保护分支、
  SVN 范围与数字版本、P4 受控视图与已提交 CL。禁止在评审输入里直接提供远端地址、凭据、任意目录或命令。
  payments 指定独立主来源和 shared 共享库，显式提高到 524,288 项。game 继承 262,144 项的默认额度。
  两者均继承 1 GiB、每页 2,048 项、准备阶段 30 分钟的额度。示例不在工作区默认层重复设置较低值。
- `base` 取目标仓库受理时确定的可信基线。首次提交、无共同基线、只提供文件补丁或缺乏基线证明时，
  仅使用已明确配置的可信资源与平台规则。必需绑定无法满足时阻塞，其余记录缺口。禁止隐式读取 Head 或机器工作目录。
- `trusted_ref` 固定已批准的版本，无法解析时禁止退回待审来源。可选附加来源的失败单独记录。
  默认不从辅助上下文仓库收集指令。只有列入 extra_sources 的绑定可贡献资源，路径条件仍对主仓变更求值。
- `trusted_head` 与 `shadow_head` 均须部署显式允许。前者还须证明同仓受保护来源、可信发布者与固定版本均符合策略，
  fork 或证明失败不能启用。后者保留正式 Base 快照，用独立只读沙箱对照 Head，禁用正式输出、共享写入、
  知识更新及正式摘要发布。默认把待审提交中的指令、技能和配置修改仅作为代码证据。影子失败不放宽正式路径。

## Git、SVN 和 P4 的版本边界

[现有固定目标类型](../../../packages/vcs/src/contracts.ts)分别携带 Git 的比较端点、SVN 的 UUID 和 peg、
P4 的逐文件版本及可选流视图。SDK 应额外保存每个资源来源的确定树或视图，避免从单个变更文件推测资源版本。

### Git

- 对 PR，指令 Base 是目标仓库在受理时固定的基线提交。分开保存目标基线、实际 diff 起点和 Head。
  采用 merge-base 比较时保留原始目标端点，不能用 fork 的同名分支或合并测试提交替代。
  普通提交使用经验证的父提交，合并提交固定选定父级，区间评审取显式起点。根提交按无基线处理。
- 从目标仓库校验完整提交 ID 和对象可达性。用 [git ls-tree](https://git-scm.com/docs/git-ls-tree) 的 `-z -l` 结果取得路径、
  模式、类型、对象 ID 和大小，用 [git cat-file](https://git-scm.com/docs/git-cat-file) 的批处理按已核准的 blob ID 读取。
  只处理普通文件，不跟随符号链接、gitlink、LFS 自动下载或工作树过滤器。子模块必须作为独立可信来源固定。
  目录树 ID 未变且覆盖范围相同可复用子清单。浅克隆缺对象时只向获准远端补取固定对象或报告不可用。

### SVN

- 固定仓库 UUID、仓库根、项目作用域 URL 和[定位版本与操作版本](https://svnbook.red-bean.com/en/1.8/svn.advanced.pegrevs.html)。
  `URL@peg` 确定路径的历史身份，`-r R` 指定实际读取的资源版本。不能只用路径和当前工作副本。
  单次修订采用该变更前获准的树，区间采用固定下界。复制、移动、删除重建和分支新增需验证历史身份，
  若新路径在 Base 不存在，沿已核实且仍在授权范围内的历史寻找，不推断同名路径。
- [svn list](https://svnbook.red-bean.com/en/1.8/svn.ref.svn.c.list.html) 使用 `--xml -r R URL@peg` 分层列目录，
  [svn cat](https://svnbook.red-bean.com/en/1.8/svn.ref.svn.c.cat.html) 使用同一定位和操作版本取内容。复用依据包含节点历史、最后变更版本和影响解释的属性。
  不能因为仓库全局 revision 增加就下载所有资源。拒绝 `svn:special` 链接，不自动递归 externals。
  认证范围变化、父目录被隐藏或子树未枚举完整时禁止按缺项推断删除。

### P4

- 固定服务器身份、授权 depot 范围、已提交的资源基线 CL、stream 及视图指纹。
  对单个已提交 CL，取该次提交之前可证明的已提交仓库状态。区间取已确认的前置边界。
  禁止把变更文件各自的 `#rev-1`、客户端 have 列表或未经核验的 CL 减一当作整棵资源树。
  shelved 或 pending 内容只作为待审证据，缺可信基线时按缺口处理。
- 对 stream 按 [p4 client 的历史视图](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_client.html)用 `-o -S <stream> -c <change>` 获取当时的映射，
  固定 ChangeView 的可移动标签和导入边界。先与授权 depot 求交集再枚举，处理排除项、覆盖映射和冲突。
  [现有视图注意事项](../../ai/pitfalls/AGENTS.vcs.md#p4-diagnostics-and-recovery)说明只指定文件版本仍可能读到当前映射。
- 按 [Perforce 文件版本语义](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/filespecs.html)区分 `@CL` 的时点状态和 `@=CL` 的单次变更。
  用 [p4 files](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_files.html) 按受限 depot 路径和 `@CL` 枚举当时有效版本，
  [p4 fstat](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_fstat.html) 补充元数据，按已确认的 depot 路径和 `#rev` 使用
  [p4 print](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_print.html) 的 `-q` 读取。不得把当前 headRev 当成历史版本。
  区分 delete、move/delete、purge、archive 和无权访问。缺内容不能冒充空文件，二进制类型不按普通文本解码。

## 发现范围和优先级

每个提供者给出允许的根和资源 ID。以配置中的 `instructions/root` 为例，它绑定主来源根目录的 AGENTS.md。
`shared/security-audit` 绑定共享库的同名技能。required 要求资源存在、版本可读且通过预检。
它不会触发模型调用或绕过仅手动限制。必须实际执行的技能仍由工作流义务或明确的强制项指定。

| 资源提供者 | 规划前确认 | 执行时再取 |
| --- | --- | --- |
| instructions | 根与变更路径祖先的 AGENTS.md、REVIEW.md，路径适用关系与正文。按兼容配置启用 CLAUDE.md、GEMINI.md、.github/copilot-instructions.md 和 .github/instructions 下匹配的指令 | 节点获准补读相关目录时按同一版本追加适用说明，不把补读路径重新算成变更路径 |
| skills | 默认枚举 .agents/skills，按绑定启用 .claude/skills 及额外批准的根。检查 SKILL.md 文档头、agents/openai.yaml、依赖和引用清单。覆盖所有允许的技能，不能只枚举发生变化的技能 | 获准激活时装载正文。引用按资源 ID 和范围读取，脚本只登记。生成器依[摘要策略](skill-routing.md)单独获得受限正文 |
| specialists | 专项角色描述、条件、冲突、预算、必需项及输入输出 schema 的版本 | 角色被选中后才交付对应任务模板和获准工具。失效角色禁止新派发 |
| prompts | 基础系统提示、规划和评审模板、变量约束、语言回退以及项目补丁。插件资源从锁定制品取，远程模板固定发布版本 | 按节点绑定角色、语言和变量。仓库提示不能改写受保护段。Admin 可查看各自来源及实际生效版本 |
| mcp-descriptors | 仅解析已批准 MCP 实例的别名、工具白名单和 schema 期望值。记录协议与依赖版本，不从仓库读取密钥 | 节点启动时才协商、校验实际工具与签发短期句柄。禁止执行仓库给出的命令、自动连接新地址或临时扩权 |
| 独立资源库及插件包 | 独立 RevisionSource 或签名制品、命名空间、用途、授权范围与版本。只接受已登记的发现提供者 | 共享库引用相对所属来源解析。普通上下文库、搜索命中、知识内容和工具回包不能注册指令 |

1. 从受信插件清单和部署允许列表生成规则，仓库数据不能自行增加搜索根。路径统一成仓库相对路径，
   禁止绝对路径、父段、越界链接、设备和路径大小写碰撞。手动技能只有宿主管理清单可见。
   元数据读取可按受限字节分页。若 VCS 无法仅读头部，按实际传输计费，完整原件留在私有存储。
2. 平台保护规则及输出约束最高，其次为管理员发布的工作区策略和明确绑定的覆盖项，再按来源及路径作用域合并项目指令。
   AGENTS.md 从根到最内层按路径追加，更具体说明只作用于匹配范围。同目录兼容别名在主文件缺失时才启用。
   改名按新旧两侧分别匹配，删除取旧侧。规则语言、适用范围和来源次序一并冻结。矛盾且无法消解的必需约束阻塞。
3. 技能和角色以来源命名空间、资源种类和稳定 ID 标识。同名跨库引用须显式限定或由已发布别名唯一解析。
   同优先级冲突、多重映射、依赖环和引用逃逸在预检拒绝。可选资源记录原因，必需资源不允许静默丢弃。
   无法确认完整性的别名不降级到同名的低信任来源。

## 增量获取与完整性

- **比较基准**　查找同工作区、来源身份、仓库范围、权限等价类、视图、发现规则与解析器版本下的完整前驱清单。
  包含路径、文件类型、不可变内容标识、属性、大小、依赖和已验证内容指纹。目录缓存另绑定枚举范围与版本。
  比较的是资源来源的前后快照。PR 的 Base 到 Head 差异无法代表两次可信资源快照的差异。
- **热路径**　相同固定版本、完整覆盖和有效授权时复用清单，仍检查当前撤销序号、摘要状态和必需对象可用性。
  能证明子树不变时复用子清单。版本前移且能证明差异连续完整时只处理增删改及移动两侧，再补本次新涉及的祖先目录。
  跨分支、历史回退、未覆盖目录、权限或映射变化时重列受影响范围，无法证明时全量枚举已授权资源根。
- **传输**　按来源、版本、路径和范围合并请求，先 `statMany`，再对新增、变化、校验失败和缓存缺失项执行
  `readMany`。相同获准原件可在同一范围内复用字节，路径或解释环境变化必须重新解析作用域和依赖。
  目录清单和文件内容分开验签或校验。资源身份无法由旧元数据证明时重新读内容。复用原件不能复活旧生成摘要。
- **缺口**　逐项区分不存在、无权限、暂时不可用、预算耗尽、版本不一致、格式错误和清单缺页。记录已扫描范围、
  续页游标和完整标志。每页带相同的来源版本和过滤指纹。任一缺页、权限变化或状态不明不得提交为完整清单。
  必需项或其依赖不确定时，按[重试与预算规则](loop-guard.md)在同一版本限次重试，仍失败则阻塞并保证评审模型调用为零。
  可选项独立隔离，允许提交标明缺口的快照，但禁止拿它更新全局目录或推断删除。
- **资源预算**　每次根评审跨来源共享以下四项默认值，按实际工作量记账，不预先申请上限对应的内存或模型上下文。
  角色、重试、重规划与恢复不得重置。必需项先预留，超过总量时按上述缺口规则处理。详见[容量验收](whitepaper.md#中大型项目的容量校验)。

| 字段 | 原建议 | 新默认值 | 计量范围 |
| --- | ---: | ---: | --- |
| max_entries | 4,096 | 262,144 | 本次发现的唯一来源、版本与路径组合。重复页不重复计数。排除仅供代码评审的普通文件 |
| max_bytes | 16 MiB | 1 GiB | 根运行实际取回的资源内容字节，含重传、解压和按需补读，按解码后字节计一次。已验证的缓存引用不重复扣取 |
| page_size | 256 | 2,048 | 单个元数据页的条目上限。支持按提供方约束缩页并继续，禁止把页大小当作总量 |
| deadline_ms | 30 秒 | 30 分钟 | 资源准备阶段的总时限，从首次准备开始，含重试与重领。提交快照后补读使用节点与根剩余期限 |

由宿主流式读取、分批落盘和校验。先按索引元数据估算传输，未知大小边读边扣。物化量超过工作集时
释放可重取的空闲页，独立检查磁盘、内存与租约。已传输的字节不能因缓存驱逐而返还。
每个引用固定内容标识和范围，补读重验对象、授权和租约。资源内容、评审补丁和普通源码补读分账，
同一批字节只归一个用途，禁止通过变更用途规避限额。

### 同一工作区的三次评审

| 输入 | 资源读取和作业 | 正式评审可见的结果 |
| --- | --- | --- |
| 首次只改 src/auth/login.cpp，Base 中存在鉴权规则和技能 | 读取根和模块规则、技能元数据及依赖标识。受信发布尚无有效摘要时按授权排队 | 规划模型只看到获准说明，鉴权节点激活后才看到完整技能。未修改的规则不成为报告行锚点 |
| 同一基线热重评，Head 修改自己的 SKILL.md | 校验冻结版本、清单覆盖和授权。完整命中时新增资源内容传输为零 | 待审技能修改保留在 diff 中，不能覆盖正式规则或触发受信摘要换版 |
| 受信发布升级技能，随后有人重评旧 Base | 按受信新代增量读取，旧代立即撤销并清理。历史请求不能推进发布序号 | 新评审使用新说明或有效新摘要。旧评审不能看见被撤销摘要或混入新技能，无法安全恢复时报告缺口 |

## SDK 接口与接入步骤

`@aicr/plugin-sdk/agent-resources` 导出运行期接口、常量、校验器和测试向量。
静态模板和语言包仍由 `./resources` 声明。[通用 Call、Limit、Page 与 Receipt](ports.md#共享类型和错误)
携带身份、租约、预算和幂等上下文。以下为接口摘要，symbol 值由 SDK schema 统一生成。

```ts
type SourcePin = {
  binding: string, repository: string, version: string, viewDigest: string,
  kind: "git" | "svn" | "p4" | "package" | "published", proof: Ref
}
type ResourceRule = {
  id: string, kind: string, binding: string, path: string,
  mode: "exact" | "ancestors" | "tree", required: boolean, maxBytes: number
}
type DiscoveryInput = {
  pins: readonly SourcePin[], changedPaths: Ref, permissions: Ref, limits: Limit
}
type Entry = {
  path: string, type: "file" | "tree" | "link" | "unsupported",
  objectId: string, size?: number, attributesDigest?: string
}
type Item<T> = { path: string } & (
  { state: "ok", value: T } | { state: "missing" | "denied" | "unavailable" |
    "changed" | "invalid" | "over_limit", reasonCode: string }
)
type TreeQuery = { pin: SourcePin, root: string, cursor?: string, limit: Limit }
type Batch = { pin: SourcePin, paths: readonly string[], limit: Limit }
type ReadBatch = { pin: SourcePin, items: readonly {
  path: string, objectId: string, range?: RangeRef
}[], limit: Limit }
interface RevisionSource {
  listTree(input: TreeQuery, call: Call): Promise<Page<Entry>>
  statMany(input: Batch, call: Call): Promise<Item<Entry>[]>
  readMany(input: ReadBatch, call: Call): Promise<Item<BodyRef>[]>
}
type Asset = {
  id: string, kind: string, rule: string, pin: SourcePin, entry: Entry,
  scope: Ref, required: boolean, dependencies: string[], digest?: string, body?: BodyRef
}
type ResourceManifest = {
  id: string, digest: string, configVersion: string, rootRunId: string,
  pins: SourcePin[], entries: Ref, coverage: Ref, revocationSeq: number, gaps: Ref
}
interface ResourceDiscovery {
  declare(input: DiscoveryInput, call: Call): Promise<ResourceRule[]>
}
interface ResourceResolver {
  resolve(input: { rules: ResourceRule[], candidates: Ref, coverage: Ref },
    call: Call): Promise<{ accepted: Ref, conflicts: Ref, gaps: Ref }>
}
interface ResourceSnapshot {
  stage(input: { draft: ResourceManifest, expectedVersion: string }, call: Call): Promise<Receipt>
  open(input: { id: string, digest: string }, call: Call): Promise<ResourceManifest>
}
interface ResourceMaterializer {
  load(input: { manifest: string, nodeId: string, ids: string[], limit: Limit },
    call: Call): Promise<Item<BodyRef>[]>
  release(input: { leaseId: string }, call: Call): Promise<Receipt>
}
interface ResourceLifecycle {
  reconcile(input: { binding: string, previous?: string, current: string,
    authority: Ref, cursor?: string }, call: Call): Promise<{ affected: Ref, cursor?: string }>
  invalidate(input: { event: Ref, cursor?: string }, call: Call): Promise<Receipt>
}
```

- 版本源插件在现有 RevisionSource 上补齐三种操作。只接受宿主签发的 pin 与范围，批量返回按请求顺序逐项对齐，
  缺项、重复、版本不符均作错误。缺原生批处理可在适配器内有界并发。Page 的 snapshot 必须绑定 pin 与查询，
  空末页与截断分开。无权列目录时可用获准且完整的固定清单逐项核验，不能退回本地递归扫描。
- 发现插件声明资源种类、允许根、来源和预算。宿主校验后统一取源，解析器从受权候选引用读取对应 Asset，
  只提议合并和冲突结果。快照指纹按路径和稳定 ID 排序，覆盖来源、策略、内容标识、解析器、依赖、适用范围、
  选定摘要代次和缺口，排除时间、租约和随机句柄。stage 仅暂存，唯一提交权在宿主。
- 运行时按 manifest ID 和节点权限 load，按租约幂等 release。宿主按输入 ID 顺序校验返回项与已授权路径的对应关系。
  生命周期插件根据宿主签发的权威变更提出受影响项，
  不可自行签发删除。宿主在分页时持久化游标和收据。插件退出不会取消回收任务。
- 以新增团队检查表为例，插件包在 manifest 声明资源提供者、读取范围、schema 和语言键，
  在 setup 中注册下列贡献。资源 ID、规则、事件常量与部署绑定分别来自 SDK 和插件清单。

```ts
ctx.provide(Port.ResourceDiscovery, Id.Checklists, discovery)
ctx.provide(Port.ResourceResolver, Id.Checklists, resolver)
ctx.provide(Port.ResourceLifecycle, Id.Checklists, lifecycle)
ctx.on(Hook.ResourceDiscoverBefore, restrictRoots)
ctx.on(Hook.ResourceSnapshotAfter, recordCoverage)
```

通过 `enabled_providers` 在工作区加入已安装的提供者。声明只匹配获准资源根的 tree 规则，
解析器把检查表登记为所属技能的引用。激活后按 ID 读取，移除时由生命周期插件清理专用索引。
默认 ResourceSnapshot 与 ResourceMaterializer 由宿主绑定一个受审实现，工作区不能绕过权限自行选择存储。
[成对钩子](sdk.md#成对钩子)允许收窄范围、降低预算或拒绝装载，不允许替换来源、提升信任等级或否决清理。

## 更新、删除与其他派生资源

**单次评审的资源快照和当前可信发布清单有不同的写入者。** 前者只描述这次评审能使用的固定内容。
只有宿主对受信来源的发布、删除或完整对账可以推进当前清单。每个来源绑定声明受信更新渠道与独立发布序号。
Git 提交 ID 不可按字符串比较新旧，SVN 和 P4 编号也不能跨仓库或权限视图比较。

1. 在准备阶段核对当前受信发布记录。每次评审可以发现待更新线索并请求对账。只有来源身份、授权范围、
   完整覆盖与当前权威版本都确认，且预期发布序号匹配，才允许更新绑定的活动版本。
   乱序事件重读权威记录，旧 Base、分支、路径子集、影子结果、缺页、超时和无权限均不能推断全局删除。
   受信发布与定期对账独立运行，无评审时也处理撤权、删除和换版。
2. 资源变化按依赖反向传播，只更新受影响的对象。使用工作区、来源绑定、权限域、来源及生成代次定位，
   禁止跨绑定批量删除。清理事件携带不可复用序号与精确目标。登记撤销、更新当前指针与待处理事件同事务，
   存储、索引、模型出口和回放逐次验证。缓存失效通知丢失也不能恢复访问。
3. 已被替代的技能代次执行[旧摘要撤销和核验](skill-summary-lifecycle.md)。可信技能删除、改名或换版后，
   旧摘要立即不可用。改名未证明身份连续时按删旧增新处理。历史 Base 只能在当前授权允许时读取其原始说明，
   不能重建已撤销的摘要、激活已禁用技能或让历史清单覆盖当前发布版本。必需权限不足时阻塞。
   当前新代先使用作者说明，仅对允许自动调用且模型出口获准的条目异步生成。与 75% 路由分组相互独立。
4. 普通非敏感资源更新允许仍获授权的旧运行按原快照完成。秘密泄露、撤销授权、删除敏感来源或明确紧急下架时
   立即禁止旧代读取、发送和重放，撤回会话能力，重建不能安全分离的节点或停止。启用新配置不能自动扩充旧运行权限。

| 资源及派生物 | 何时更新或停止使用 | 回收与核验 |
| --- | --- | --- |
| 仓库指令、提示词、翻译、输出模板和 schema | 文件、语言回退、变量、解析器、覆盖层或远程发布版本改变 | 失效匹配结果、编译缓存、渲染片段与模型前缀引用。新版本重新校验变量，旧运行释放后删除失效副本 |
| 技能原件、引用、脚本及摘要 | 声明、正文、引用、来源绑定、手动许可或模型配置改变 | 重新校验路径、依赖、安全性和可见性。更新菜单和候选，清理摘要、全文与向量索引、旧代上传及回放片段。脚本仍需单独批准 |
| 专项角色、规划策略和工具依赖 | 触发条件、角色、模板或工具约束改变 | 重建条件和依赖图、清除未提交的匹配缓存。被撤销的节点禁止领取和重试，标明未覆盖项。已提交的投递收据继续去重 |
| MCP 和工具表 | 实例、协议、描述、授权或 schema 漂移 | 停止受影响的工具调用，清理发现结果、别名、连接池和短期句柄。重连后重验工具表，不把新增工具带入旧任务 |
| VCS 与附加库 | 视图、路径映射、凭据范围、稀疏目录、映射标签或受信提交变化 | 更新覆盖清单和内容缓存，失效旧路径与负缓存。释放镜像租约、临时工作树、沙箱挂载和未完成上传。共享对象按授权范围内的有效引用回收 |
| 代码搜索、CodeGraph、知识投影 | 代码版本、解析器、来源权限或引用路径改变 | 按删除与改名更新受影响分区，过期引用不再参与检索。向知识维护提交复核线索，不因评审目录未命中删除主库事实、审计或其他版本的证据 |
| 运行状态与观测 | 资源撤权、任务结束、租约失效或详情到期 | 清理预览、工具缓存、上下文块、检查点、回放和临时日志中的受控副本。保留无正文计数、必要审计及幂等收据。禁止凭运行清理删除用户仓库、全局插件或管理员原件 |

按租约到期和定时清扫检查失联 Worker、半写入快照、过期临时文件和缺失回执。清理失败保持隔离并重试，
所有后端逐项核验后才可标记完成。缓存目录不是权威来源。对不可用的远端保留策略、备份恢复和密钥失效，
沿用[技能摘要的严格处理](skill-summary-lifecycle.md#清理清单)。

## Admin 与贯通验收

- 配置页按工作区显示来源模式、覆盖来源、各绑定的固定版本、允许范围和变更预览。预览只读，不触发正式生成、
  权限签发或删除。使用受信配置发布接口和预期版本，越权返回 403，版本冲突返回 409，非法来源返回 422。
- 在[评审详情](sdd.md#实时评审详情)增加资源准备阶段。运行前缀下 `GET /resources?kind=…&cursor=…`
  按查看者权限返回快照 ID、代码和资源版本、覆盖、来源类型、复用与新增数量、字节、耗时、冲突、缺口和失效原因。
  区分已发现、已读取、实际提交给模型三个阶段。无权限的资源名称、元数据和数量均不可见。
  详情过期或撤销后不提供原片段。状态及诊断使用 SDK 原因码和中英文语言键。
- 比较冷、热两次相同固定输入，分别记录列目录、元数据、内容批次、字节、去重、额外取源时间和首个模型请求时间。
  热缓存内容齐全时应无新增内容传输，校验来源和权限仍会发生。网络缺页与真正删除须有不同结果。
  真实 Git、SVN、P4 及故障注入的[验收 T42 至 T48](spec.md#测试决策)分别留证，测试替身不能代替现场版本证据。
