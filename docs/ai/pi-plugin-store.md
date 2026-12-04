# Pi 插件商店、作用域合并与自动更新

本设计供 [A02、A05](../../Plan.md) 实施。Admin 可以浏览 Pi 官方商店，把额外包加入全局、workspace 默认配置或某个 workspace 实例，并选择版本和更新策略。内置发行包的版本与自动更新控件保持只读。YAML 与 Admin 使用同一个配置编译器。每次评审只加载宿主已解析、验证并固定的插件集。

## 商店与安装来源

当前 Admin 的 **Config → Agent → Pi package catalog** 已接入目录和包详情。
`GET /api/admin/pi/catalog` 读取官方列表，`GET /api/admin/pi/catalog/package` 按完整包名读取 npm 元数据。
两者复用管理会话鉴权，使用限长、限并发的内存缓存。上游超时或目录布局变化时，有缓存则返回
上次成功的结果和取得时间。包配置、安装与自动更新的进展见 [Plan.md](../../Plan.md#执行进度)。

当前的 `GET /api/admin/config/pi-package-policies` 和配置变更接口支持读取、添加、更新和重置
三层期望策略。首批只接受 npm 规范包名、精确版本、`~` 或 `^` 选择器。后台作业仅准备内置
Agent 消费的额外包，通过回环 npm broker 筛除非 registry 依赖并逐份核对 SHA-512。npm 子进程
不继承评审凭据，禁用生命周期脚本。制品收据位置为 `data/pi-packages/artifacts/<id>/verified.json`。
目前用 ConfigStore CAS 记录候选租约、失败水位和最多两个已准备制品。匹配平台的隔离 worker
依据制品收据装载当前版本。版本所有者可在 Admin 为耗尽的准备作业开一轮新尝试，或回滚到上一份匹配收据的制品。
回滚暂停自动更新，显式恢复后继续原版本范围内的检查。操作以运行状态版本作先决条件，并保存操作 ID 和时间。
内置包由发行版固定，`plugins` 控制启停、阶段和资源。机器 API 检查点保存额外包的精确制品及资源，
恢复时从持久目录读取原收据，并复查当前工作区是否仍允许该包。兼容的 Linux 副本需要挂载同一持久制品目录，
或同步对应的不可变制品。制品目录缺失时停止恢复。Git 和本地来源、多副本制品分发及正式制品联验仍开放。

Pi 官方目录展示 npm 发布的扩展、skills、提示模板和主题。包作者通过 `pi-package` 关键词参与发现。官方目录有按名称筛选的页面、包详情及 npm 来源；Pi 原生包还支持 Git 和本地受信目录。实测 `pi-mcp-adapter` 的官方详情和 npm manifest 可以按包全名关联，npm 提供版本、tarball 和完整性字段。[官方商店](https://pi.dev/packages) · [Pi 包文档](https://docs.pi.dev/latest/packages) · [npm manifest](https://github.com/npm/registry/blob/main/docs/responses/package-metadata.md)

1. 在 server 实现只读 catalog provider。初版以官方列表的结果区和分页链接读取目录，以 `/packages?name=...` 搜索；排除页首推荐卡。只解析同源包详情链接和展示文本，校验 scoped 名称、去重、限定页数/字节/超时。原网站脚本及 README 不进入 Admin 页面或模型上下文。保留“在 Pi 商店查看”链接。
2. 对详情用规范 npm 包名取 registry packument，显示版本、声明资源、SDK/Node peer、来源、可用的完整性和本机安装状态。安装前重新核实所选版本的 manifest/tarball。商店搜索结果不会触发下载包体或执行扩展。
3. 列表和详情有界缓存；显示来源、最近成功时间及过期标记。带明确空结果标记的页面可返回空集；布局变化、429 或超时保留最后成功页。可回退 npm 官方搜索 `keywords:pi-package` 并复核关键词，标记“npm 候选”，不冒充 Pi 精选、排名或下架状态。优先采用后续经官方文档确认的稳定目录 API。自动更新可直接查已登记包的 registry 元数据，不依赖商店 HTML。[官方过滤示例](https://pi.dev/packages?name=pi-mcp-adapter) · [npm 查询约定](https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md)

## 配置模型与来源

新增可选配置 `agent.packages`（表达包来源、期望版本和更新策略）、`agent.plugins`（表达启用状态、阶段与资源选择）及全局 `agent.package_store`；顶层缺省时保持既有 canonical 文档与快照哈希不变。键优先采用规范包全名，`packages` 与 `plugins` 可在 `agent`、`workspaces.defaults.agent`、`workspaces.instances.<id>.agent` 配置。Admin 切换作用域时编辑相同叶路径，通过 config changeset 预览、保存至 ConfigStore（SQLite、PostgreSQL、Redis 三后端等价，注意 Redis Lua/cjson 空数组与空对象归一化）、发布和重置。示例包名用于合成 registry 验收。

```yaml
agent:
  package_store:
    check_interval_hours: 24
    retry_delays_hours: [24, 72]
  packages:
    "@example/pi-review":
      source: "npm:@example/pi-review"
      version: "^2.1.0"
      auto_update: true
  plugins:
    "@example/pi-review": { enabled: true, phases: [complex_review, long_task] }
workspaces:
  defaults:
    agent:
      plugins:
        "@example/pi-review": { phases: [complex_review] }
  instances:
    payments:
      agent:
        packages:
          "@example/pi-review": { version: "2.1.3", auto_update: false }
          "@example/pi-ledger": { source: "npm:@example/pi-ledger", version: "~1.4.0", auto_update: true }
        plugins:
          "@example/pi-ledger": { enabled: true, phases: [complex_review] }
    docs:
      agent:
        plugins:
          "@example/pi-review": { enabled: false }
```

初次从商店添加时默认选定展示的精确版本、关闭自动更新；若开启，表单提供 patch 或 minor 更新范围并展示实际 semver 表达式。版本选择和开关分开存。精确版本即使继承 `auto_update: true` 也保持固定，预览标明原因。普通范围在首次成功后冻结，只有策略启用或管理员显式更新才向前解析。稳定版本范围默认排除 prerelease；显式降级走有审计的版本修改或回滚。若手工配置使用 Pi 原生简写 `source: npm:<name>@<version>`，解析为相同声明，内外两个版本约束相异时提示具体字段。商店自动跟踪 npm 版本；Git commit/tag 和部署本地包支持固定登记，首版对这些来源选择自动更新返回有路径的配置错误。

`package_store` 调度参数为全局业务配置，适用 YAML/DB 两种来源。每个包的 `auto_update` 可按作用域独立开关。未定义的额外包首次声明须有合法 source；缺 version 的 npm 短写在首次准备时固定稳定版本并显示解析结果。额外包初始只在 complex_review 激活，可显式选阶段。分类/摘要的空插件 profile、网络搜索授权和子任务预算仍由宿主实施。发布时列出默认启用的首轮 token 增量。

## 合并算法

1. **先合并同一作用域的来源。** 内置清单 → 全局 → workspace defaults → instance。同一作用域内 DB 显式叶覆盖 YAML，未设置的叶读文件。数组整项覆盖，false 和空列表保留。控制台“恢复继承”清除该 DB 叶，有文件值时先恢复文件底值。配置发布按 revision 做并发检查。仓库提交中的 `.pi/settings.json`、`workspace.yaml` 或评审输入无权安装包、改来源或提升部署授权。
2. **按身份并集。** npm 使用受信 registry 身份及完整包名（含 scope），版本不参与身份；Git 用规范仓库地址，部署本地路径用受信根内 realpath。每个来源先独立标准化别名，并将两个表映射到同一身份，再按步骤 1 的优先级合并各叶。旧本地 ID 只做引用别名。同一来源同一层出现两条同身份声明时，相同值折叠、相抵触报错；数据库显式修改文件的同一叶仍按 D1 覆盖。一个别名跨层改指不同来源或同名不同 registry 引起身份歧义时拒绝并显示两处配置。保留同名但 scope 不同的 npm 包。额外 workspace 包直接加入该 workspace 的并集。
3. **按字段覆盖。** `version`、`auto_update`、`enabled` 分别取最具体的显式值，缺项继承。`phases`、每类资源过滤列表整体替换，然后与部署授权、包 manifest 及 profile 上限求交；空列表禁用该类资源。资源过滤器使用 Pi 原生规则，仅从包清单内收窄。已声明 schema 的包选项按字段合并，原子值/数组整体替换，密钥沿用受管引用。普通全局停用可由受权的实例重新启用；部署拒绝、撤销和必需 MCP 约束优先，预览无效组合时给出具体原因。两个不同包导出同名工具/资源时按真正的 Pi 命名空间检查冲突；需要消歧时给出冲突双方并要求显式过滤。按规范 ID 稳定装载，不用遍历顺序决定覆盖。
4. **区分停用、移除、继承。** 停用继承包写 `enabled: false`，保留上层声明；移除仅属于本实例的包，同时清除本层不再有目标的激活项；移除 DB 覆盖可重新露出文件同名项，预览先显示结果。去掉实例的版本覆盖恢复上层选择；停用某 workspace 不阻止其他 workspace 使用/更新。持有旧版本的 run 继续引用原制品，明确撤销的权限按当前授权执行。
5. **选择实际版本的所有者。** 只有来源、版本或自动更新策略在某层被显式声明时，才由该作用域维护该包的版本选择；只有启停/阶段/资源覆盖的实例随父层版本更新。实例仅设置 `auto_update: false` 时，若父层已有满足本实例范围的活动版本，原子复制它为本层固定版本；之后父层更新不带动该实例。如果没有可复制版本，首次按有效范围解析并锁定。显式固定/独立更新的不同 workspace 可以同时使用不同版本；同一 run 中每个规范身份至多一份。移除本层所有版本策略字段后，重新使用当前父层实际版本。相同制品内容全局去重，作用域的跟踪状态和授权独立。

示例初始全局已激活 2.1.3。表中每行从示例配置独立操作，使用同一合成 registry。

| 操作 | payments | docs | 无覆盖的其他 workspace |
| --- | --- | --- | --- |
| 发布示例 | review 固定 2.1.3，另有 ledger | review 停用 | review 2.1.3，仅 complex_review |
| 全局自动更新到 2.2.0 | 仍为 2.1.3 | 仍停用 | review 2.2.0 |
| 在全局已为 2.2.0 后，移除 payments 的版本和更新覆盖 | review 跟随至 2.2.0，ledger 保留 | 仍停用 | 2.2.0 |
| 另一实例只冻结更新，再发布全局 2.3.0 | 既有固定项不动 | 仍停用 | 冻结实例保持操作时版本，继承者到 2.3.0 |

## 制品准备、激活与恢复

发行镜像提供四个内置包的初始 lock。额外商店包、管理员显式更新和允许更新的内置包由**独立包管理进程**准备，新增 workspace 包可在管理面板发布后生效。安装进程使用隔离的临时目录、受信 registry 与依赖来源，缺省禁用依赖生命周期脚本；需要构建的受信包可走部署的隔离构建流程。不得继承评审凭据。验证 npm SRI、完整传递依赖 lock、平台/架构/Node ABI、Pi peer、原生资源及工具冲突，运行真包加载探针。商店条目本身不授予运行权限。

持久化三类状态，SQLite/PostgreSQL 共用契约。业务配置保存 desired revision 及来源；包管理状态保存每个所有者的选版、失败水位与调度；不可变制品记录保存内容摘要及依赖闭包，按平台保存位置。每个有效作用域用不可变 plugin-set lock 标识精确制品、资源和阶段。配置 generation、作用域和 lock ID 共同固定到 run。active 指针采用事务及期望 generation/fence 条件更新；任一候选与有效集合冲突时不切换半套插件。

部署多副本时从共享持久制品库分发，或调度到已有制品的节点。仅当目标节点能够按摘要读取完整制品才可运行。旧 run/重启/fork 持原 lock，引用中的制品禁止回收。安装或更新失败继续服务上一个**仍获授权**的活动集，展示“期望/生效/失败原因”。首次安装尚无可用版本时，可选包显示未就绪，缺必需包的 profile 在发模型请求前失败。显式停用或撤权先约束新任务和调用授权，不因另一个包准备失败而继续启用已撤销项。

## 自动更新与长间隔重试

| 情况 | 调度行为 |
| --- | --- |
| 正常检查 | 仅为已启用自动更新且存在可用订阅的版本所有者排程。默认 24 小时检查一次，附稳定的正向抖动。按 registry/包身份复用元数据和限流，按各自约束独立选最高允许的新版本。没有新候选只推进下次正常检查。 |
| 候选下载、临时网络或服务失败 | 默认一次初试，失败后至少等 24 小时再试；再次失败后至少等 72 小时再试。共 3 次，之后将该候选置为 exhausted。首次登记的临时安装失败使用相同独立预算，即使未开后续自动升级也能补完首次安装。 |
| 元数据查询失败，尚无候选 | 以来源、包、有效解析策略和上次已知版本作为 discovery 键，同样最多 3 次；耗尽后暂停该键。以后若共享目录刷新得到已验证的新版本事件，或管理员手动重试/实质更改策略，再开始新轮次。服务启动、Admin 刷新、同内容重新发布均不能复位计数。 |
| 不兼容、完整性或权限错误 | 记录原因并隔离该候选，停止定时重装。对同名同版本的摘要突变要求受信修复。后续合规的新版本或更正了相关约束后才自动尝试。已失败版本的常规元数据检查不生成新的安装作业。 |
| 人工操作与取消 | Admin 显式“重试此版本”建立一轮有预算的新尝试，带幂等键和审计，多次点击合并；“停止自动更新”取消尚未开始的自动升级，已在途作业完成前重验 generation。手动回滚时同时固定旧版本或屏蔽失败候选，预览并提示何时恢复跟踪。 |

`retry_delays_hours` 只允许 1–3 个不递减的正整数，每个为 6–168 小时；`check_interval_hours` 为 6–168 小时。
失败的下次时间取服务端当前 UTC 加配置延迟与上游合法 Retry-After 指定时间的较晚者，再加正向抖动。
耗尽后的已验证制品回收检查也按正常检查周期持久限频，仍允许移动选择器发现真正更新的候选。

自动升级仅在跟踪开启且选择器可移动时生效；普通“立即检查”只刷新可见元数据，不能绕过安装冷却。版本拥有者的最后一个消费者停用后暂停其自动工作，其他仍继承的 workspace 继续使用同一份订阅。采用数据库 UTC 或一致的时间源，故障恢复不会因为副本机器时间较快而提前解锁。

逻辑作业以所有者、包身份、影响解析的策略指纹、阶段、目标版本及运行平台去重。保留失败候选水位，不以普通配置 revision 或墙钟日期重开预算。读取到已耗尽的同版本时只记录发现结果。每次发外部请求前事务领取租约、消耗一个 attempt，续租并使用 fence。崩溃后若无成功制品回执，按已消耗尝试进入冷却或耗尽；若已原子写入并通过验证则复用。定时器、恢复扫描、评审启动和多个 Admin 请求不能旁路 `next_attempt_at`。关闭更新后再开启的显式操作可重新排程；不会复活先前隔离的候选，除非符合上表重试条件。连续发布不同候选仍受全局并发和每包正常检查周期约束。

## Admin、实施与验收

Admin 增加“Pi 插件”页，作用域选择为全局、workspace defaults 或指定定义实例。提供商店搜索和分页、查看官方详情、添加、固定版本、选择更新范围、停用、移除本层、恢复继承、立即检查、重试和回滚。已安装列表展示声明来源、所属作用域、期望范围、实际版本、继承/冻结、权限及阶段、上次成功、剩余尝试、下次检查或重试时间。preview 先展示本层修改及受影响的继承者，publish 返回配置 revision 和异步准备状态；Admin 轮询只读状态。写操作复用现有管理鉴权、版本条件及审计。搜索缓存和安装执行状态属于运行数据，不写回用户 YAML，也不在每次检查时发布新的 ConfigStore revision。

拟定管理接口复用现有 admin 认证及 config-api。只读 `GET /api/admin/pi/catalog` 接名称与分页，包名作为独立 query 字段传递以保留 npm scope；`GET /api/admin/pi/plugins` 接 scope 和定义 ID，返回活动版本与作业状态。增删/覆盖通过现有配置草案 → preview → publish 一次提交；更新动作 `POST /api/admin/pi/plugin-actions` 接作用域、规范包名、操作、期望配置 revision 及幂等键。同键重放返回原操作 ID，版本冲突返回 409，缺写权限不排作业。回滚同时保存版本选择和防止即刻升级的策略，归入同一配置发布事务或事务 outbox。管理页轮询用只读接口。

| 编号 | 实施落点与固定操作 | 通过条件 |
| --- | --- | --- |
| G1 商店与准备 | server 新增 catalog provider/管理 API，dashboard 增加目录与包选择；agents 生成 lock 和真包资源，store 保存制品及 active 指针。用普通包、scoped 包、官方无结果、页面改版、断源和错误摘要测试。 | 搜索时模型请求和安装数均为 0；确认添加后无需重建服务镜像，真包在选中作用域可用。断源展示缓存及时间；错误制品未替换已生效包。 |
| G2 合并与双来源 | core config/source/compiler/UI spec 接三层 map，Admin 与文件共用 resolver。依次跑上表继承、冻结、恢复，加同名 scope、别名冲突、空资源集、禁用必需项及手改文件。 | YAML、Admin→SQLite、Admin→PostgreSQL 三种路径生成相同有效清单；某 workspace 私有包在其他 run 中工具数为 0。查看两个并发 worker 的 lock 和工具表，升级前创建的 run 重启仍取旧版。 |
| G3 更新、失败与恢复 | server 接持久作业和管理操作，使用假时钟及两个调度实例。关闭抖动的 fixture 从 t0 起持续返回 503；在 t0+1h 重启、重复发布和刷新面板；在 +24h、+96h 及 +192h 再扫描。 | 同一候选实际尝试次数依次为 1、1、2、3、3。另测第二次成功、新版本重新排程、429 的更长 Retry-After、空候选元数据失败、失租/崩溃、在途停用及手工重复点击。成功前旧包可用，成功后仅新 run 切换，无自动无限重试。 |

从现有 `packages/core/test/config-source.test.ts`、`packages/server/test/config-api.test.ts`、`packages/server/test/runtime-generation.test.ts`、`packages/store/test/store-migration-fixture.test.ts` 和 `tests/browser/config-ui.spec.ts` 扩展。新增工作队列/解析器用例覆盖两库，固定候选、次数和时刻。A01/A05 在隔离测试环境跑一次官方目录和真实 npm 发布物，其他 CI 场景使用保存的最小目录样例、本地 registry 和可控时钟。
