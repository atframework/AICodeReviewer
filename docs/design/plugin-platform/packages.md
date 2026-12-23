# 目录、包和依赖边界

当前 [workspace](../../../pnpm-workspace.yaml)发现 packages 下的直接子包和文档站。
[内置运行器清单](../../../packages/agents/package.json)同时依赖模型接口和多个 Pi 扩展，
管理端在 server 里面。迁移以能独立安装、测试、升级和撤销为拆包依据。
下面是目标结构，实际迁移按[批次和依赖](plan.md#批次和依赖)进行。

## 目录

保留 packages 下的直接子包。每个可单独安装的插件拥有一个包，
按领域放在 `plugins/<domain>/<name>`，内置发行清单记录选择，不扫描任意目录执行代码。

```text
packages/
  plugin-sdk/               # @aicr/plugin-sdk，发布物只依赖公开类型和运行时校验器
    src/{manifest,contracts,events,schemas,resources,errors,testing}/
    src/{agent,agent-resources,skills,mcp,context}/  # 基础 SDK 子路径，共享契约和绑定器
  plugin-host/              # 加载、Cordis 桥、依赖图、代次、隔离 RPC
    src/{catalog,composition,lifecycle,transport,policy}/
  review/                   # 领域规则与状态机，只依赖 SDK 契约
    src/{admission,routing,execution,evidence,publication,feedback}/
  runtime/                  # 跨进程任务、请求账本、历史与恢复
    src/{leases,queue,checkpoints,receipts,timeline,retention,agent-resources}/
  knowledge/                # 查询计划、证据融合、增量作业、评测
    src/{ingestion,retrieval,maintenance,audit,evaluation}/
  server/                   # 装配入口，HTTP、事件流、后台作业
    src/{bootstrap,http,workers,health}/
  dashboard/                # 管理端视图，仅消费管理 API 和公开 schema
    src/{shell,plugins,templates,live,skills,knowledge,context,metrics,i18n}/
  cli/                      # 启动、诊断、制品和离线导入工具
  eval/                     # 离线语料和对照执行器
plugins/
  engine/pi/                # Pi Worker、会话、协议和受控扩展
  model/{pi-ai,bedrock,vertex,copilot,...}/
  auth/{local,api-token,webhook,...}/
  trigger/{review-api,schedule,manual,...}/
  integration/{github,gitea,gitlab,wecom,feishu,slack,discord,telegram}/
  output/{script,http,im-render}/
  vcs/{git,svn,p4}/
  sandbox/{native,container,...}/
  policy/{routing,planning,specialists,quality,prefix-cache,progress,model-retry}/
  agent-resources/{instructions,skills,specialists,prompts,mcp-descriptors}/
  skills/{bundled,repository,package,summary,index,selector}/
  context/{pi,billion-context,tool-presenter,packing}/
  tools/{review,review-data,files,search,web-search,delegation,mcp}/
  search/tgrep/
  knowledge/{llm-wiki,codegraph,reflection,diagnostics}/
  storage/{memory,sqlite,postgres,redis,filesystem}/
  telemetry/{local,prometheus,otlp}/
  prompt/{bundled,remote}/
  live/{timeline,advice,actions}/
  operations/{retention,backup,quality-audit}/
  <domain>/<name>/{src,resources,locales,test,package.json,aicr.plugin.json}
prompts/system/             # 非插件的公共提示词
templates/builtin/          # 非插件的公共输出模板
```

一个平台同时贡献触发、输出、反馈和成员目录时合用一个包，内部按能力分目录。
例如 `plugins/integration/github/src/{ingress,publisher,feedback,identity}` 只通过 SDK 注入的接口协作。
按独立升级、权限、可替换性拆包，领域内的纯函数留在所属模块。禁止插件互相深层导入或依赖 server。
CLI 和 HTTP 都调用同一宿主用例。Dashboard 通过 SDK 的浏览器子路径读取类型和国际化资源，
不得把 Worker、数据库驱动或密钥解析模块打入前端。

新增 workspace glob 必须覆盖 `plugins/*/*`。同步 TypeScript references、Vitest include、覆盖率、
ESLint、根构建与清理过滤、打包清单、镜像资源复制、文档字段生成和 CI。测试从实际打包产物装载。
`@aicr/plugin-sdk` 可单独打包并在空白 pnpm 项目中使用。不得依赖未发布的 workspace 包、
源码别名、宿主的 hoist 或 app 初始化副作用。

## 允许的包依赖

下表是静态生产依赖白名单。左列包名省略 `@aicr/`。各包仅通过 exports 入口导入。
运行时回调和依赖注入不构成反向 import。SDK 契约定义数据，不负责创建具体服务。

| 包 | 可导入的内部包 | 向外提供的入口 |
| --- | --- | --- |
| plugin-sdk | 无 | 根入口、manifest、agent、agent-resources、skills、mcp、context、contracts 各子路径、transport、resources、browser、testing |
| plugin-host | plugin-sdk | createHost、validateLock、stage、publish、resolve、drain、dispose。私有目录适配 Cordis |
| review | plugin-sdk | admit、buildPlan、acceptEvidence、verify、settle 等纯领域规则。输入为值与声明的端口 |
| knowledge | plugin-sdk | pin、retrieve、recordDelta、maintain、audit、compare。只调用注入的存储、模型和来源 |
| runtime | review、knowledge、plugin-sdk | 宿主用例、事务与恢复、并发调度、交付、事件与清理。通过参数取得端口解析器 |
| server | runtime、plugin-host、plugin-sdk | bootstrap、API、事件流、后台执行器。用构建清单定位 Dashboard 静态资源 |
| dashboard | plugin-sdk/browser | 单独构建的 UI 与语言资源。API 客户端从公开数据定义生成 |
| cli | server、runtime、plugin-host、plugin-sdk | start、inspect、归档导入、配置检查。装配复用 server 的无副作用入口 |
| eval | runtime、plugin-host、plugin-sdk | 只读样本回放和指标导出。独立构建，不进入生产引擎 |
| plugin-领域-名称 | plugin-sdk | 唯一激活入口、清单和资源。私有实现按需直接依赖第三方包 |

**运行时依赖例子**　server 在装配点创建 host，并把按 scope 解析端口的函数交给 runtime。
runtime 经 RevisionSource 与[资源提供者](agent-resources.md)固定清单，再调用 review 制订计划，由 knowledge 取得证据。
agent-resources 下的包负责发现与解析，复用 skills、prompt、policy 和工具插件声明的资源。
runtime/agent-resources 管理快照、授权复验和失效事件。静态模板归原插件所有，不复制进发现器。
engine/pi 按声明取得模型、工具、上下文和委派能力。model/pi-ai 只实现模型调用，不能反向依赖引擎。
上下文请求知识通过宿主提供的只读快照，知识维护另走命名模型链，禁止依赖主审运行器形成环。
启动所需的存储、密钥与恢复身份从只读部署清单建立，启动插件不得反查业务配置。

## 单个插件包

```text
plugins/integration/github/
  package.json                # @aicr/plugin-integration-github
  aicr.plugin.json            # id = aicr.integration.github
  tsconfig.json
  src/
    index.ts                  # 组合下面各项，不在模块加载时联网
    config/                   # 引用解析和本地约束
    ingress/
    publisher/
    feedback/
    identity/
    protocol/                 # 此平台共用的请求与响应映射
  resources/
    config.schema.json
    prompts/
    templates/
    variables/
  locales/{zh-CN,en}.json
  test/{contract,integration,fixtures}/
```

- 包和目录用小写短横线，协议 ID 用点分作用域，实例 ID 独立。清单只声明实际提供的端口。
  只有一个能力时无须创建空目录。跨能力复用仅限相同平台的 protocol，纯工具放入最接近的所有者。
- 能力包内部按 config、domain、adapters、resources 和 test 的职责拆分。配置只解析，领域只处理值，
  外部 IO 只在适配层。禁止新增通用 utils、跨域 barrel 或 server 顶层的平台分派文件。
- 协议常量、错误码、权限、事件和单位在 SDK 定义一次，运行时、UI、文档和测试从同源生成。
  插件私有默认值与语言键归该包。CI 检查未登记标识、裸用户文案、翻译占位符、重复模板与缺失资源。
  日志保留 code 与参数，界面渲染语言，外发按任务锁定的语言与模板渲染。
- Pi 扩展安装在明确的所有者包。engine/pi 固定 Pi SDK、pi-mcp-adapter、pi-subagents 与现有 pi-lens 桥，
  tools/web-search 固定 pi-web-access，context/billion-context 固定会话扩展。
  context/pi 用引擎的受限压缩能力，不能反向导入 engine/pi。Skill 原件归各自插件。
  skills 下的前三个包负责来源与格式适配。summary 包维护生成模板及语言资源，index 维护分区检索，
  selector 排序候选。[工作区私有摘要](skill-routing.md#工作区的私有存储)属于运行数据，不进入源码包或镜像。
  [基础 SDK](agent-sdk.md)区分引擎服务、Skill 来源、MCP 协议和会话记忆。
  [调用许可](skill-invocation.md)由 plugin-host/policy 校验，review/execution 绑定用户命令与节点。
  [循环保护](loop-guard.md)的进展判定和回边检查归 review/execution，预算、冷却和恢复归 runtime。
  policy/progress 与 policy/model-retry 只提供附加限制，未安装时宿主仍执行硬上限。
  清单通过受审的扩展资源引用把它们交给引擎。按包 exports 解析，禁止拼接跨包 node_modules 路径。
- Admin 只合并资源目录索引。停用插件后旧版本仍可查所有者与历史摘要，
  新覆盖要求当前版本、变量 schema、语言和写权限。公共资源继续按[资源规则](extensions.md#模板常量和语言)解析。

## 迁移账本

| 现有位置 | 迁往 | 删除旧位置的最低证据 |
| --- | --- | --- |
| core 内协议、schema、分派与评审规则 | plugin-sdk、插件资源、review | 各入口可由公开清单生成，历史标识仅留导入映射 |
| core/prompt-manager、review-preparation 的本地发现及 VCS 规则特例 | agent-resources、vcs 插件和 runtime 快照 | T42 至 T48 核对未改动资源、基线身份、增量字节、同版恢复和按代次回收 |
| agents、llm | engine/pi、model 与 policy 插件、runtime 账本 | 直连与流式回放等价，真实扩展由发行制品解析 |
| mcp-output | tools、engine/pi、runtime 验收 | 八项工具逐个验证，额外文件与网络工具受控 |
| vcs、sandbox、store | 相应领域插件与 runtime 租约 | 三种 VCS、允许的隔离与持久组合有重启和权限证据 |
| outputs、server/im、平台 Webhook | integration、output、trigger | 受理、投递、工单、反馈和对账端到端通过 |
| server 中选路、专项、长任务、知识和质量评测 | review、runtime、knowledge 和 policy 插件 | 旧验收样本外部效果可重现，旁路不污染主审 |
| server/dashboard、观测、配置与 HTTP | dashboard、telemetry、plugin-host、server | 浏览器可跨副本重连，新插件通过配置发现，无浏览器 Node 依赖 |
| cli、eval、docs/site | 保留独立边界并替换组合入口 | CLI 和 API 使用同一用例，站点双语字段与运行时一致 |

每个插件用 pnpm pack 产物做消费者测试。按 workspace 清单核对项目引用、测试发现、覆盖率、
运行镜像、原生依赖和资源摘要。静态图检查禁止环、越层和源码深导入。发行清单核对动态依赖、
扩展资源和目标平台，不以静态 import 检查代替。删除旧包前在干净安装验证无隐式 hoist。
