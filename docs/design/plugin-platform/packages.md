# 目录、包和依赖边界

[pnpm workspace](../../../pnpm-workspace.yaml) 已覆盖 `packages/*`、`plugins/*/*` 和文档站。按独立安装、测试、升级与卸载的实际需要拆包。下表列出职责和目标目录，同一个插件可提供多个相关能力。[分步实施](plan.md#批次和依赖)中已有的包优先就地扩展。

## 目录

保留 `packages/` 下的核心平台子包；每个可独立安装的能力插件单独成包，按领域存放在 `plugins/<domain>/<name>` 下。平台启动时只按内置发行清单与部署锁文件加载插件，不扫描任意目录执行代码。

```text
packages/
  plugin-sdk/               # @aicr/plugin-sdk，发布物只依赖公开类型和运行时校验器
    src/{manifest,contracts,events,schemas,resources,errors,testing}/
    src/{agent,agent-resources,skills,mcp,context}/  # 基础 SDK 子路径，共享协议和绑定器
  plugin-host/              # 插件加载、Cordis 适配、依赖图、版本切换与隔离 RPC
    src/{catalog,composition,lifecycle,transport,policy}/
  review/                   # 评审领域规则与状态机，仅依赖 SDK 端口定义
    src/{admission,routing,execution,evidence,publication,feedback}/
  runtime/                  # 跨进程任务调度、请求账本、运行历史与故障恢复
    src/{jobs,graph,checkpoints,receipts,timeline,retention,agent-resources,evaluation}/
  knowledge/                # 多库查询计划、结果融合、增量维护与事实核验
    src/{ingestion,retrieval,maintenance,audit,evaluation}/
  server/                   # 宿主启动装配、HTTP 接口、实时事件流与后台执行器
    src/{bootstrap,http,workers,health}/
  dashboard/                # 管理端前端，仅消费管理 API 和公开 schema
    src/{shell,plugins,templates,live,skills,knowledge,context,metrics,i18n}/
  cli/                      # 服务启动、诊断、打包校验与离线数据导入工具
  eval/                     # 离线回放与导出入口，复用 runtime 的评估执行器
plugins/
  engine/pi/                # Pi Worker、会话管理、协议与受控扩展
  model/{providers,openai-compatible}/
  auth/{local,api-token,webhook,...}/
  trigger/{review-api,schedule,manual,...}/
  integration/{github,gitea,gitlab,wecom,feishu,slack,discord,telegram}/
  output/{script,http,im-render}/
  vcs/{git,svn,p4}/
  sandbox/{native,container,...}/
  policy/specialists/       # 角色、规划与汇合策略
  policy/skills/            # 技能摘要插件和默认提示词
  agent-resources/{instructions,skills,specialists,prompts,mcp-descriptors}/
  skills/{bundled,repository,package,summary,index,selector}/
  context/{pi,billion-context,tool-presenter,packing}/
  tools/{files,search-and-mcp}/
  search/tgrep/
  knowledge/{llm-wiki,codegraph,reflection,diagnostics}/
  storage/{memory,sqlite,postgres,redis,filesystem}/
  telemetry/observability/
  prompt/{bundled,remote}/
  live/{timeline,advice,actions}/
  operations/{retention,backup,quality-audit}/
  <domain>/<name>/{src,resources,locales,test,package.json,aicr.plugin.json}
prompts/system/             # 非插件归属的公共系统提示词
templates/builtin/          # 非插件归属的公共输出模板
```

如果同一个外部平台同时提供事件触发、结果输出、开发者反馈和成员目录，则合并在同一个集成包内，内部按能力划分子目录。例如 `plugins/integration/github/src/{ingress,publisher,feedback,identity}` 之间只通过 SDK 注入的端口协作，不私下互相调用内部实现。拆包遵循“独立升级、独立权限、独立替换”的标准，领域内的纯函数留在所属模块即可。严禁插件之间互相深层导入，也禁止任何插件反向依赖 `server`。

CLI 和 HTTP 服务统一调用同一套宿主业务用例。`dashboard` 只通过 `@aicr/plugin-sdk/browser` 消费类型定义和国际化资源，严禁把 Worker、数据库驱动或密钥解析逻辑打入前端构建产物。

增减插件包时同步核对 TypeScript project references、Vitest 测试匹配、覆盖率范围、ESLint、根构建与清理脚本、发行清单、容器镜像资产复制、文档字段生成以及 CI 流水线。消费测试必须基于打包后的真实发布产物运行。`@aicr/plugin-sdk` 必须能独立打包并在空白 pnpm 项目中直接安装编译，不得依赖未发布的 workspace 包、源码路径别名、宿主的依赖提升（hoist）或应用启动副作用。

一个 SDK 包通过子路径分别导出领域接口和测试工具。只给确有替换或组合需求的能力定义端口，内部辅助函数留在所属模块。Cordis 只在 `plugin-host` 内装配和释放实例。Pi 运行单个会话，AICR 管理任务依赖、授权与恢复。技能和知识共用 `runtime/src/evaluation` 的抽样、回放、统计和预算。专项评分只实现 [Scorer](ports.md#knowledgeevaluation)，无需单独的 SDK 包或调度器。

[轻量 Graph 编排器](sdd.md#轻量-graph-编排器)留在 `runtime/src/graph`，只处理计划校验、就绪判断和调度。`runtime/src/jobs` 调用存储端口领取任务、续租和恢复。`review` 提供业务规则，`server` 装配并启动 Worker。规划插件通过 `plugin-sdk/contracts/routing` 交换计划。内置专项和技能复用 `runtime/src/routing` 的路径匹配规则。Admin 从同一份计划和尝试记录绘图。无需独立的工作流包、图数据库或第二套任务状态。

## 允许的包依赖

图中箭头从使用方指向允许导入的包。`plugin-sdk/browser` 是同一个 SDK 的只读子入口。业务插件与宿主之间没有互相导入的箭头。

```mermaid
flowchart TD
  CLI[cli] --> Server[server]
  CLI --> Run[runtime]
  CLI --> Host[plugin-host]
  CLI --> SDK[plugin-sdk]
  Eval[eval] --> Run
  Eval --> Host
  Eval --> SDK
  Server --> Run
  Server --> Host
  Server --> SDK
  Run --> Review[review]
  Run --> KB[knowledge]
  Run --> SDK
  Review --> SDK
  KB --> SDK
  Host --> SDK
  Plugin[各领域插件] --> SDK
  UI[dashboard] --> Browser[plugin-sdk/browser]
```

下表定义了静态生产依赖白名单（左列包名省略 `@aicr/` 前缀）。所有内部包只能通过 `package.json` 声明的 `exports` 入口导入。运行时回调与依赖注入不构成静态反向导入；SDK 只定义数据结构与接口，不负责实例化具体服务。

| 包名 | 允许导入的内部包 | 对外提供的核心入口 |
| --- | --- | --- |
| `plugin-sdk` | 无 | 根入口、`manifest`、`agent`、`agent-resources`、`skills`、`mcp`、`context`、`contracts/*`、`transport`、`resources`、`browser`、`testing` |
| `plugin-host` | `plugin-sdk` | `createHost`、`validateLock`、`stage`、`publish`、`resolve`、`drain`、`dispose`（内部私有目录适配 Cordis） |
| `review` | `plugin-sdk` | `admit`、`buildPlan`、`acceptEvidence`、`verify`、`settle` 等纯领域规则（仅接收值对象与端口接口） |
| `knowledge` | `plugin-sdk` | `pin`、`retrieve`、`recordDelta`、`maintain`、`audit`、`compare`（只调用注入的存储、模型与来源接口） |
| `runtime` | `review`、`knowledge`、`plugin-sdk` | 宿主业务用例、事务与恢复、并发调度、外部投递、事件流与到期清理（通过参数获取端口解析器） |
| `server` | `runtime`、`plugin-host`、`plugin-sdk` | 服务引导、HTTP 接口、实时流、后台任务执行器（按构建清单定位前端静态资源） |
| `dashboard` | `plugin-sdk/browser` | 独立构建的管理界面与语言包（API 客户端由公开 schema 自动生成） |
| `cli` | `server`、`runtime`、`plugin-host`、`plugin-sdk` | `start`、`inspect`、归档数据导入、配置预检（装配逻辑复用 `server` 的无副作用入口） |
| `eval` | `runtime`、`plugin-host`、`plugin-sdk` | 只读样本回放与指标导出（独立构建，不进入线上运行引擎） |
| `plugin-<domain>-<name>` | `plugin-sdk` | 唯一插件激活入口、清单与自带资源（内部实现按需直接声明自身第三方依赖） |

**运行时协作示例**：`server` 在启动装配点创建宿主实例，并将按作用域（scope）解析端口的函数注入 `runtime`。`runtime` 先通过 `RevisionSource` 和[资源提供者](agent-resources.md)固定评审资源快照，再调用 `review` 制定评审计划、调用 `knowledge` 获取项目知识。`agent-resources` 下的各插件负责资源发现与解析，复用 `skills`、`prompt`、`policy` 及工具插件声明的资源，而 `runtime/agent-resources` 统一管理快照提交、权限复验和失效事件（静态模板仍归原插件所有，不复制到发现器中）。`engine/pi` 按声明获取模型、工具、上下文和委派端口，`model/pi-ai` 仅实现模型协议调用，不能反向依赖引擎。上下文读取知识时只访问宿主提供的只读快照，知识维护则走独立的命名模型链，避免反向依赖主审运行器形成依赖环。启动阶段所需的控制库、密钥源与紧急恢复身份直接由只读部署清单初始化，不得反向查询业务配置库。

### 运行时装配

下图中的箭头表示服务发现与调用。`runtime` 取得的是当前工作区的端口句柄。它既不导入插件源码，也不持有 Cordis 的全局上下文。

```mermaid
flowchart TD
  Boot[server 启动装配] --> Lock[核对包版本、实例与工作区授权]
  Lock --> Registry[plugin-host 创建候选配置]
  Registry --> Trust{实例的信任范围}
  Trust -->|内置或管理员审核| Local[Cordis 装配进程内服务]
  Trust -->|隔离进程或远端| RPC[代理握手并核对能力]
  Local --> Probe[检查依赖、端口与健康状态]
  RPC --> Probe
  Probe -->|失败| Keep[释放候选实例，保留可用版本]
  Probe -->|通过| Active[发布可用配置版本]
  Run[runtime 持有本次配置版本] --> Resolve[按工作区和能力解析端口]
  Active --> Resolve
  Resolve -->|取得受限句柄| Use[执行并记录调用身份]
  Resolve -->|撤权或版本不可用| Reject[停止派发并说明原因]
  Use --> Release[任务与后续作业释放引用]
  Release --> Drain[旧版本引用归零后释放订阅与实例]
```

| 接入位置 | 选择和装配 | 观察结果 |
| --- | --- | --- |
| 规划与会话 | `review` 根据角色和资源生成计划。`runtime/graph` 通过注入的执行函数调用 `AgentEngine` 或 `ModelProvider` | 普通主审无需额外规划请求。多轮专项各有独立会话，单次专项只保留一次逻辑判断 |
| 工具 | `engine/pi` 接收已冻结的工具目录。文件、源码和公网查询分别解析到授权实例 | 同一工具投影到 Pi 和 MCP 时共用规范 ID。新增别名不扩大授权 |
| 存储 | `runtime/jobs` 用同一事务库的 `StateStore` 和 `Queue`，正文另走 `BlobStore` | 从 SQLite 切换到 PostgreSQL 时，评审和调度代码不变。详见[部署结构](sdd.md#部署结构) |
| 观测 | 宿主把脱敏指标交给观测插件，详情正文仍按运行记录的权限读取 | 旧实例排空后没有重复订阅。指标采集失败不改变正式报告或审计结果 |

配置替换时，旧任务留在原版本。撤权立即生效，无需等旧版本排空。卸载数据的保留期另按[插件数据管理](plugin-data.md)执行。验收见 T01、T03、T19、T83、T86、T112。

## 单个插件包

```text
plugins/integration/github/
  package.json                # @aicr/plugin-integration-github
  aicr.plugin.json            # id = aicr.integration.github
  tsconfig.json
  src/
    index.ts                  # 聚合导出与激活入口，模块加载时不发起网络请求
    config/                   # 配置引用解析与本地校验
    ingress/
    publisher/
    feedback/
    identity/
    protocol/                 # 该平台共用的请求与响应协议映射
  resources/
    config.schema.json
    prompts/
    templates/
    variables/
  locales/{zh-CN,en}.json
  test/{contract,integration,fixtures}/
```

- **命名与边界**：包名和目录名使用小写短横线（kebab-case），协议 ID 采用点分命名空间，实例 ID 独立于包名。清单中只声明实际实现的端口，单一能力的插件无需建立空子目录。跨能力代码复用仅限于同一平台的 `protocol` 层，辅助函数放在最贴近的业务所有者目录内。
- **包内分层**：每个能力包内部按 `config`（配置解析）、`domain`（纯值逻辑）、`adapters`（外部 IO）、`resources` 和 `test` 分层。严禁新增大而全的公共 `utils`、跨领域通配导出文件或 `server` 顶层的平台分支文件。
- **单一数据源与国际化**：协议标识、错误码、权限名、事件类型和计量单位在 SDK 中定义一次，运行时代码、前端表单、参考文档与测试均由同一源生成；插件私有的默认值与语言键归各自插件包维护。CI 自动检查未登记标识、硬编码的用户可见文本、中英文翻译占位符不匹配、重复模板及缺失资源。服务端日志只记录错误码与结构化参数，前端按用户语言渲染，外部输出按任务锁定的语言与模板渲染。
- **Pi 扩展与基础 SDK 归属**：每个 Pi 扩展包都固定在明确的所有者插件中——`engine/pi` 锁定 Pi SDK、`pi-mcp-adapter`、`pi-subagents` 与现有 `pi-lens` 桥，`tools/search-and-mcp` 锁定 `pi-web-access`，`context/billion-context` 锁定长会话压缩扩展；`context/pi` 只通过引擎提供的受限压缩端口工作，不反向导入 `engine/pi`。技能原始文件归各自来源插件：`skills` 下的 `bundled`、`repository`、`package` 负责来源与格式适配，`summary` 维护摘要生成模板与语言资源，`index` 维护分区检索，`selector` 负责候选排序；[工作区私有摘要](skill-routing.md#工作区的私有存储)属于运行时动态数据，不打入源码包或镜像。[基础 SDK](agent-sdk.md)明确区分引擎服务、Skill 来源、MCP 协议和会话记忆；[技能调用权限](skill-invocation.md)由 `plugin-host/policy` 校验，用户显式命令与节点绑定由 `review/execution` 处理；[循环保护](loop-guard.md)的进展判定和回退检查归 `review/execution`，配额账本、冷却时间与故障恢复归 `runtime`，`policy/progress` 与 `policy/model-retry` 只提供附加限制（未安装时宿主仍强制执行硬上限）。扩展路径一律通过包 `exports` 解析，禁止手动拼接跨包 `node_modules` 路径。
- **管理端资源视图**：Admin 仅聚合展示各插件的资源目录索引。插件停用后，管理员仍可查看其默认版本、归属关系和历史记录；新建配置覆盖时需校验当前版本、变量 schema、语言一致性和写权限。公共资源继续按[模板与语言规则](extensions.md#模板常量和语言)解析。

## 迁移账本

| 现行源码位置 | 目标归属 | 允许删除旧代码的最低验收条件 |
| --- | --- | --- |
| `core` 中的协议类型、schema、平台分支与评审规则 | `plugin-sdk`、各插件资源、`review` | 配置校验、表单和文档均由公开清单生成，历史标识符只保留在离线导入映射中 |
| `core/prompt-manager`、`review-preparation` 的本地树发现及 VCS 规则特例 | `agent-resources`、VCS 插件与 `runtime` 快照 | 通过 T42–T48，验证未改动资源生效、基线版本身份、增量传输字节、同版本恢复与按版本清理 |
| `agents`、`llm` | `engine/pi`、模型与策略插件、`runtime` 账本 | 单次直连与流式调用回放行为一致，所有 Pi 扩展均从打包产物解析 |
| `mcp-output` | `tools`、`engine/pi`、`runtime` 验收 | 8 个内置工具逐项验收通过，额外文件与公网搜索工具均受权限约束 |
| `vcs`、`sandbox`、`store` | 对应领域插件与 `runtime` 租约 | Git/SVN/P4 三种版本源、受支持的隔离模式与存储后端均通过重启和权限测试 |
| `outputs`、`server/im`、平台 Webhook | `integration`、`output`、`trigger` | 事件受理、外部投递、受管工单、反馈同步和对账端到端全部通过 |
| `server` 中的任务路由、专项、长任务、知识库与质量评测 | `review`、`runtime`、`knowledge` 与 `policy` 插件 | 原有验收样本的外部输出完全复现，影子与诊断旁路不污染主审结果 |
| `server/dashboard`、观测、配置与 HTTP 层 | `dashboard`、`telemetry`、`plugin-host`、`server` | 浏览器跨副本重连正常，新增插件通过配置自动发现，前端构建零 Node 依赖 |
| `cli`、`eval`、`docs/site` | 保持独立边界并切换装配入口 | CLI 与 HTTP API 复用同一宿主用例，文档站双语配置参考与运行时 schema 严格一致 |

每个插件包都必须用 `pnpm pack` 生成的发布包在独立项目中做消费测试，并按 workspace 清单核对 TypeScript 项目引用、Vitest 测试发现、覆盖率统计、容器镜像资产、原生二进制依赖与资源摘要。静态依赖图检查严禁循环依赖、跨层引用和绕过 `exports` 的源码深导入；同时用发行清单核对动态依赖、扩展资源和运行平台要求（不以静态 import 检查替代动态装配核查）。删除旧包前，必须在干净的依赖安装环境中验证不存在隐式依赖提升（hoist）。
