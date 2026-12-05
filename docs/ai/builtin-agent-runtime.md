# 内置评审 Agent 运行时设计

本文约定 [A01–A08](../../Plan.md) 的实现与验收。设计基线为 Pi 1.7.0 和 AICR `c2b4a7d`。Pi 的版本及候选插件见[来源记录](sources/builtin-agent.md)。

## 当前试用路径

`agent.default: builtin` 启动 `packages/agents/src/builtin-worker.ts` 的编译产物。
`packages/server/src/builtin-agent-process.ts` 通过非 TTY stdio 交换版本化 JSON 帧，
把工作进程的模型请求转给宿主上的固定 `ModelSpec`。Chat Completions 路径覆盖
`openai_compatible`、`ollama`、`azure_openai`。Anthropic 使用 Messages SSE，Google AI Studio
使用 `streamGenerateContent`。Vertex Gemini 复用 Google 流式工具协议，宿主通过 ADC 向配置位置的
`publishers/google/models` 端点发送，同时提供 `generateContent` 直连。Bedrock 由宿主 AWS SDK 执行
`Converse` 和 `ConverseStream`，Pi 在 worker 生成上下文与工具参数，宿主转发 AWS 流并记录用量。GitHub Copilot
使用锁定的 Pi 目录选择 Chat Completions、Responses 或 Anthropic Messages，宿主读取部署提供的 token
或显式配置的 Pi OAuth 文件，凭据更新只写回宿主文件。宿主负责鉴权、
固定地址、超时和流中断，密钥保留在宿主。预装的 `pi-mcp-adapter` 通过其 host-managed SDK 入口装载。从宿主注册表冻结
当次评审的工具表，MCP 调用用内存 transport 转为已有的 stdio 请求，不开端口，
不读仓库 MCP 配置，不启用 OAuth、工具安装、采样或自动重放。报告先暂存，收到 SDK
`agent_settled` 并确认 worker 成功退出后才交给原有收集和发布链。
同一轮评审内需要补取或修复输出时，下一进程打开本轮目录内的 Pi JSONL，
回到上次成功结束的叶节点并继续。进程退出前提交的临时分支无法替换该起点。

宿主按模型输出上限为每个流式响应预留传输空间，每个 token 对应 512 字节，限制在
4 至 64 MiB。传输空间包含 SSE 元数据、推理内容和工具调用。超过上限时记录
`response_limit`，账本将已发送请求记为中断，并保留已收到的用量。

运行中的内置评审可从 Admin Live 提交纯文本纠偏或排队追问。宿主以当前进程的 execution ID 路由
到对应 worker，通过 Pi SDK 的 steer 或 follow-up 队列交付。相同 operation ID 和内容复用已有回执，
其他工作进程或已结束的执行拒绝新输入。控制消息随正式会话和用量归档，影子评审输入仍由其固定快照决定。
[Pi SDK 提示与会话](https://docs.pi.dev/latest/sdk#prompting)

本机操作员用 `aicr session tree` 查看已提交条目的 ID 和父节点关系，用 `aicr session fork` 提取指定分支。
Pi SDK 为副本创建新会话身份。用 `aicr review --dry-run` 导入该副本时须指定工作区、仓库和固定 revision，
并匹配副本标记的作用域。宿主在分类或其他模型请求之前核对绑定，只把已提交的分支送入 worker。

标准机器 API 使用内置 Agent 时，可在补审发送前把检查点封存到业务库。迁移 024 只为每条请求保留
最新的有界检查点。两台执行机以同一个业务库和 `AICR_CONFIG_SECRETS_KEY` 恢复，将旧密钥留在
`AICR_CONFIG_SECRETS_KEY_PREVIOUS` 可继续读取轮换前的记录。检查点绑定 workspace、run、固定 VCS 目标、
配置、模型、提示词和插件清单。新租约领到后再次核对当前授权，恢复已提交叶、待执行补审及已结算用量，
旧租约无法覆盖。额外插件从已验证的原制品加载，制品缺失、平台不兼容或撤销启用时停止恢复。
发布收据由已有发布检查点处理。API 之外的持久恢复和跨副本正式制品验收继续归 A03/A05。

宿主在每次模型发送前调用现有预算和限流检查，并从上游 SSE 读取用量，结算后才发送
下一次请求。SDK 产生的用量事件用于 Live 预览，最终运行记录使用宿主的实际用量。

业务库迁移 023 保存评审模型的逐请求收据。宿主完成模型请求校验后，在交给网络前写入预占；
按工作区、run、worker invocation 和回合追踪。主执行、补审和收到 SDK 开始事件后的压缩分别标注。
运输开始前取消记为 `not_sent`，完成、拒绝及中断均保存终态。崩溃留下的未结算记录保留未知状态。
同一收据只能重复写入相同内容，失败后换模型使用新调用身份。收据记录供应商报告的普通及缓存 token、
估算价格来源和 HTTP 状态。正式评审的直连与修复回退、持久初派分类、直连压缩摘要也使用同一账本。
已完成的摘要请求随本次评审汇总用量。受管证据子任务使用 `subagent` 阶段，计入父运行的总量和预算。
跨进程聚合以及真实账户对账继续归 A04。

自动压缩使用生效的 `trigger_tokens` 和 `threshold_percent`。默认值分别为
262144 和 75%，再受固定模型窗口上限约束。Pi 1.7.0 使用严格大于的 `reserveTokens`
比较，worker 调整该值以便在达到阈值时开始压缩。[Pi SDK 1.7.0](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/sdk.md)

显式开启搜索时，随包的 `pi-web-access` 只注册公开搜索入口。试用路径支持
Brave、Exa、Tavily 和自托管 SearXNG，依据生效 workspace 策略选序。worker 只拿到 provider 和占位标记，
宿主决定固定协议、地址、凭据、限额和超时；拒绝重定向，禁用任意页面抓取、proxy 和托管摘要。
SearXNG 的受控占位地址只用于 worker 内部转发。宿主在固定端点启用 JSON 查询，支持匿名、Bearer
或 Basic 鉴权。按层更改端点时切断旧端点的凭据继承。文件 workspace 的端点、过滤项和凭据可由
Admin 或配置文件编辑，数据库覆盖要求格式 4。其他 provider 及真实供应商对账仍归 W1–W3。[SearXNG Search API](https://docs.searxng.org/dev/search_api.html) · [pi-web-access 上游](https://github.com/nicobailon/pi-web-access)

`pi-subagents/delegation` 为每个启用的初次评审或复杂档复核运行委派一个固定叶节点。
父模型可以等待结果，也可以先启动后台复核并继续核证，之后用同一个工具收集结果。
子任务只收到指定证据，不加载工具、MCP 或其他扩展。运行结束、取消或超时会关闭未完成的复核。
父子请求共用宿主的模型传输和配额。进程恢复从已提交的 Pi 叶节点继续，后台子任务的可恢复调度仍需验收。
[pi-subagents 委派协议](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md#structured-delegation-api)

数据库格式 4 标记 `builtin` 选择、绝对压缩阈值、新增的包策略和文件工作区的 SearXNG 覆盖。旧字段写入继续选所需的较低格式，
已经采用 v4 的配置后续使用 v4。完整阶段进度与验收记录见 [Plan.md](../../Plan.md#执行进度)。

## 现有代码与接入边界

| 当前入口 | 已有行为 | 实施落点 |
| --- | --- | --- |
| `packages/core/src/config.ts`、`packages/agents/src/factory.ts` | 全局默认 kilo，7 种 CLI adapter；另有 `native-llm` 直连选择。现有 pi adapter 走外部进程、生成配置和 MCP bridge。 | 迁移期间引入显式 `agent.default: builtin`；沿用 workspace 选项与 generation，最终只构造一种 worker。 |
| `packages/server/src/bootstrap.ts`、`review-orchestrator.ts` | 从命名组得到 enriched ModelSpec；负责准备评审、补取上下文、故障切换、终态与输出。 | 保留宿主引擎和事件入口，将单次 Agent 执行替换为 SDK session；分类和压缩与主评审用同一调用计量。 |
| `packages/agents/src/runtime-bundle.ts`、`packages/sandbox` | 按 run 物化指令、skill、MCP、目录和模型配置，提供执行环境、超时及进程清理。 | 缩成 run manifest 与资源装配，保留快照租约、独立 HOME、sandbox 路径映射和凭据授权。 |
| `packages/mcp-output/src/server.ts`、`packages/server/src/tgrep-index.ts` | AICR 已有结构化发现、总结、跳过、搜索、补取及归因；部分请求需宿主 follow-up。 | 使用插件连接原服务，宿主保持唯一收集和发布权。真实工具名从注册表投影并验证映射。 |
| `packages/llm/src/index.ts`、`gateway.ts`、store 与 live-runs | 直连五个 kind；其余三个在 direct factory 抛错。现有聚合有 agent step、direct completion 和 live preview 多条入口。 | provider 统一接 Pi 传输和 AICR 策略；显式区分请求尝试、有效 completion、token 及账单。 |

## 进程与持久状态

内置长任务从顺序执行扩展到 DAG 时，宿主负责按节点预留预算、发放租约、校验产物及提交唯一终态。worker 的 start 帧需要承载阶段系统指令和工具能力。双版本调度的进程边界、数据库记录和滚动升级顺序见[宿主与 worker 架构](builtin-agent-whitepaper.md#宿主与-worker-架构)。

1. 宿主接受已绑定 workspace、source、base/head 的任务，固定 config snapshot、插件集版本、system prompt 版本及模型组；根据现有文件过滤、patch 预算产生评审输入。宿主保有 VCS、store、发布凭据和执行租约。将插件视为在 worker 中执行的代码。
2. 在已选 sandbox 中运行随 AICR 打包的 Node 入口（登记入 `packages/sandbox` 的 `ALLOWED_COMMANDS`），由它 import `@earendil-works/pi-coding-agent` 并调用 `createAgentSession`，固定 `PI_OFFLINE=1`、`PI_TELEMETRY=0`、隔离 `JITI_CACHE` 及只读包目录，打包时保留 `@silvia-odwyer/photon-node` 等 WASM 资产；自定义 shell 工具设 `exposeSessionEnvironment: false` 防止泄漏会话标记。参数显式传 `cwd`、受控 resource loader、settings、session manager、model runtime 和工具集合。网络入口、HTTP 服务进程、可写目录和敏感 env 与 worker 隔离。`native` 与 `docker`/`podman`/`docker_socket` 通过非 TTY 的双向帧化 stdio（容器加 `--interactive` 且禁用 `-t`）或 Linux 受管挂载 Unix domain socket 承载控制帧、MCP 取证与宿主模型 broker，避免依赖容器访问宿主机网络端口；`k8s_pod`、`firecracker` 在启动前做显式通道 preflight，未配置受管双向通道时 fail-closed 返回可诊断错误。native 模式仅装载部署信任的软件，显式容器不可用时禁止静默降级。
3. 服务到 worker 的控制协议带版本、runId、sessionId、attemptId、序号及租约代次。最小消息为 start、steer、follow-up、abort、resume、event、checkpoint、settled、error。控制通道与日志分开，限制单帧和积压，未知版本拒绝启动。事件映射订阅在 prompt 之前，session 替换时重绑；`message_end` 提供完成消息，`agent_settled`（`aborted: false`）后还须宿主 collector 校验和提交。tool call、单轮 `agent_end`（含 `willRetry: true`）、stdout 文本均不能提交终态。宿主可通过同一控制通道在同一 SDK 回合内同步响应有界 `fetch_more_context`、`try_blame`、`get_review_commits` 请求，仅在源暂不可达或需跨轮恢复时回退为 `pending` follow-up，避免每次取源重发整段会话上下文。
4. JSONL 会话树保存在 run 私有持久目录。记录 active leaf、父子 session、最后已提交事件、pending 工具、固定源版本、输出收据和版本。提交检查点采用临时文件原子替换或存储事务，再允许 worker 发下一次有副作用的请求。跨节点恢复须能访问持久记录，或显式调度回持有卷的节点。新 worker 取得 fence，重放只读工具；有发布收据的结果复用，未知外发转人工可见的未知终态。超时、取消和丢租均 abort，清理子进程、MCP、句柄和索引租约；历史留存与脱敏沿用 run 策略。

Windows 到断网 Linux 的候选已验证加密的已提交叶、作用域校验、独立目录和下一次实际 Pi 流式模型调用。机器 API 的检查点指针候选由原请求行保护。当前授权者写入递增序号，新 fence 可恢复原指针，旧租约不可覆盖，进入发布后只处理发布收据。生产接线还需在开始下一轮前同时提交宿主取证和用量账本，并核对新沙箱的源路径和工具清单。命令行、Webhook 与排程要复用相同检查点契约。

### Pi 能力矩阵

| 编号 | 需承载的上游能力 | 从宿主验证 |
| --- | --- | --- |
| P1 | 流式 assistant、thinking、文本和支持模型的图片输入、工具调用/结果/错误、并行调用、steer、follow-up、abort、切模型和推理级别 | 模型替身流式发出两工具，返回后继续回答；验证顺序、取消、切链后上下文及清理。按模型声明处理多模态和 thinking。 |
| P2 | 会话创建/继续、树、分支、fork、导入、恢复、压缩和 branch summary | 从固定叶节点切分支，进程重启后继续，原分支可追溯；两个 workspace 同名文件互不可见。 |
| P3 | 原生 Pi extension 工厂、事件、工具、命令、标志、provider、扩展状态；packages 中的 extensions、skills、prompt templates、themes、依赖和引用文件 | 用已发布的未改包加载，再用最小扩展注册命令和工具、阻止一次 tool call、收取 session 事件。测试版本冲突、同名工具、包路径逃逸和资源过滤。保留 skill 相邻资源的相对目录。 |
| P4 | 基础文件/命令工具及工具发现、codemode、MCP、扩展 UI/快捷键、自定义 renderer；SDK、交互、print/JSON、RPC 对同一 session 的控制语义 | 评审 profile 提供受管只读集合；受权任务在临时目录实测 edit/write 与 shell。AICR 自身 CLI（`aicr review`、`eval`）走无人值守 print/JSON 及调试 RPC 控制桥，不把 AICR 扩成通用交互编码 TUI；同时用最小交互/RPC 测试宿主验证上游扩展 UI 钩子，无人值守模式固定 `ctx.hasUI = false` 并对交互请求立即返回不可用或取消，防止挂住队列。 |
| P5 | 包发现/版本更新/禁用、模型/provider 注册、工具权限、子任务和后台工作 | 镜像构建和受管包管理进程可准备制品。验证官方商店包、固定 Git commit、本地受信包和 Pi manifest，生成 lock/完整性清单。worker 离线装载；两代并存，旧 run 恢复原包。对照锁定版 Pi 官方 CLI/SDK 的能力与事件，记录完整清单及差异；差异未处理前保留迁移入口。 |

P4 将交互界面置于人工调用端。自动评审只能用该任务获得授权的能力。codemode、插件注册的 provider、虚拟模型、后台子任务均经过相同的工具授权、网络出口与模型计量。测试从扩展、codemode 和子进程分别尝试越过工具清单；仅隐藏 schema 无法约束扩展自己的 Node 代码。

## 内置插件

安装与激活分离。镜像内锁定下表四个包；每个 run 的清单记录安装版本、启用条件、有效工具及资源。第三方包升级由独立包管理进程运行兼容探针并激活已验证制品，线上评审不运行安装脚本、远程安装或任意仓库的 `.pi/extensions`。平台管理员可从 Pi 商店在全局或指定 workspace 新增包，按 Pi manifest 校验并准备；仓库内文本只能收紧部署授予的能力。开发机 Pi 配置、浏览器 cookies、自动发现的 MCP 和账号均不进入 worker。

| 包 | 初始状态与用途 | 真包验收 |
| --- | --- | --- |
| pi-mcp-adapter | 启用受控 AICR server；只暴露小型发现/调用面或必要的直接工具。关闭 SDK 内置 `@earendil-works/pi-mcp` 的重复注册、系统 keychain、语义工具排序模型（`Jev`/`Clef`）、动态安装、外部 sampling 和配置导入；有状态 collector 在 run 内保持。 | 实际 list → 调用 search/fetch（覆盖同轮宿主直返与 pending follow-up 两条路径）→ report/summary 或 skip；手工断开连接并继续，重复 call ID 无重复 findings。 |
| pi-web-access | 随包安装，按现行 `agent.web_search.enabled` 及凭据/域名授权激活。关闭时同时禁止匿名搜索、自动回退、克隆和外部摘要；启用时关闭 `useCurrentModel`、浏览器 cookies、自动开浏览器、仓库克隆、音视频及非受管远程摘要，限制主机、重定向、字节和时间，不向搜索发送私有 diff。 | 关闭时网络计数为零；开启后模拟指定后端结果、429 和超时，核对回退范围、脱敏和任何内部模型调用的归属。 |
| pi-subagents | 简单评审不加载工具；复杂评审/长程步骤按需委派定界的只读任务。初始建议最大深度 1、同 run 并发 2、累计 4 个子任务，计入共同时间和预算。 | 验证前台及后台实际启动方式、固定包和身份继承、重启/取消及回执。若某条路径需要外部 pi 可执行文件，改用插件支持的 SDK runner/宿主注入或提交兼容补丁后实测。禁止以全局安装 CLI 达成验收。 |
| pi-lens | 发行版预装的可选导航包。现阶段需按全局或 workspace 显式启用，且存在固定 Git 提交的物化源码。每次评审最多复制 48 个变更文件、每个 128 KiB、合计 2 MiB。`aicr_read_structure` 只返回指定符号或包围块的有限长度片段。容器只读挂载，原生进程使用独立副本。 | 核对固定 revision、符号和包围块。原始工具只允许通过受限包装调用，强制拒绝写工具和越界路径。无项目配置、skill、格式化、自修、后台扫描及运行期安装。分层选路完成后限定复杂档。 |

A01 保存同模型、同 revision、同 prompt 的无插件/默认/按需三个首请求，分别计算 system、工具 schema、skill 描述和总输入 token；无法取得原生 tokenizer 时固定估算器并记录方法，再用 provider 输入 usage 对照。拟定默认插件增量上限 1,024 tokens，分类器增量为 0。超限优先缩减直接注册工具、按需装载资源；不能删掉受保护规则凑数。插件内部调用模型必须经过受控模型出口；不能接管的付费路径关闭并记录，直到完成适配。

### 安装清单与激活接口

四个内置包随镜像提供。受信的文件配置或 Admin 可以从官方商店在全局、workspace defaults、具体 workspace 新增包、固定版本、自动更新或停用。目录、示例 YAML、两个配置表的合并顺序、版本冻结和失败重试见[Pi 插件商店设计](pi-plugin-store.md)。

管理进程在评审外准备并探测制品。run 从固定的配置 generation 和 plugin-set lock 构造 Pi resource loader，保留原包相邻资源。资源冲突、必需包缺失、可选包降级、shutdown 和后台清理均使用实际 SDK 验证。worker 只读装载，不运行 Pi 启动自动安装。镜像内置版是初始可用版本，更新成功后新旧 run 分别持有自己的 lock。

## Provider 与用量

以 enriched ModelSpec 为模型身份与参数真源。宿主复用现有链顺序、重试分类、定价、预算和请求参数合并；为 Pi ModelRuntime 提供受控 provider stream。优先使用锁定 SDK 的流式协议实现，AICR 补差异映射。模型请求由独立宿主 transport/broker 代表 worker 发出并记账，worker 只持短期 run 授权。工具流与 reasoning 块保持类型、序号和调用 ID，禁止先拼纯文本再解析工具。直接复用旧非流式 completion client 前须证明完整的多轮 tool/stream 语义。

| 现有 kind | 协议或身份的必测差异 |
| --- | --- |
| `openai_compatible`、`ollama` | 自定义 base URL、Chat Completions、流式 tool call 增量、模型参数增删、本地无 key；Responses 协议另设明确映射，不能凭厂商名切换。 |
| `azure_openai` | deployment 与模型名分别传递，校验 API 版本、查询串、鉴权 header 和流终态。 |
| `anthropic` | Messages 路径、工具 ID、thinking、普通输入及 cache read/write 分别映射；自定义 base URL 只拼一次版本路径。 |
| `google_ai_studio` | Gemini 凭据、模型路径、parts、function call/result 和 usageMetadata；用多轮工具回放检查签名等 provider 元数据。 |
| `vertex_ai`、`bedrock`、`copilot` | 分别测项目/地区及云身份、区域及 AWS 凭据链、Copilot 授权与刷新。三个 provider 的直连、流式工具与计量已用回环端点验证。真实账户需要部署提供独立的授权、模型访问及刷新条件。 |
| 国内平台预设 | 枚举 `packages/llm/src/provider-presets.ts` 的实际表，逐行检查 endpoint、catalog id、协议和 credential destination；有两种协议的分别回放，订阅与按量端点分别测。沿用 live 套件覆盖的实际账户，缺少凭据标记待验收。 |

**U1 请求账本。** 定义每次实际模型发送唯一的 `callId`，带 run、parent/child session、phase、链名、实际 provider/model、attempt、时间、状态及 provider request ID。发送前预算预留，发送、响应、终结分别持久化。401/429/超时等已发送尝试计入 `attemptCount`；`requestCount` 保持有效模型完成/已确认计费请求口径（同一实际调用取并集），附按状态计数。取消前未发送为零；结果未知单列。禁用 SDK、transport 或插件内不可观察的自动重试；每次真实重发用新 ID。

**U2 token 与费用。** provider 实报 input/output、cached read/write、reasoning 和 total，记录字段是否包含缓存或推理，归一化成既有 `ChatCompletionUsage` 及必要的细分；缺值保留 unknown。与现有仓库聚合约定一致：归一化 `inputTokens` 包含 cache read/write（对 Pi 等仅报非缓存 input 的协议取 `nonCachedInput + cacheRead + cacheWrite`，对已含缓存的 `prompt_tokens` 不重复相加），`outputTokens` 包含 reasoning，保留小数 USD；用协议 fixture 校验各分量只计一次。费用按当次模型的价格快照计算，已知/估算/未知可区分。预算不足在网络调用前终止；并发父子预留共享上限、超时的未知费用待对账。

**U3 归集。** 分类、评审、续审、压缩、修复、复核、子任务均记录独立 phase。预览覆盖写，最终记录按 callId 幂等提交；宿主合并去重后派生 `run.json`、live-runs、store、daily rollup 和 dashboard。在线评估的复杂影子、简单链反向对照、独立复判用 `routing_shadow`、`routing_reverse_shadow`、`routing_audit` 区分，并在存储中标记为评估流量：模型费用/token 报表可按生产与评估拆分或合计，Overview 的正式评审次数、跳过/失败与问题总数不计入影子运行。正式复杂响应内附的回判沿用正式 callId；可单列回判字段长度估算，整次请求与供应商用量仅计一次。父任务的 inclusive 合计禁止与子行再次相加。调用明细账本按实际发生时刻及实际 provider 分桶；`daily_rollups` 保持按 run 启动 UTC 日分区并在同一事务内经 `recomputeDailyRollup`（PostgreSQL 使用 `FOR NO KEY UPDATE`）重算，历史 run 使用原有聚合字段读取。MCP、Web 搜索请求、排队和纯工具调用另计操作数。

**U4 对账用例。** 本地录制端点见到分类 1 次、主评审先 429 后完成 1 次、完成摘要 1 次和子任务完成 2 次。预期发送 6、完成 5、未计费的 429 一次；流式 delta 重放、双重终态和重启后合计相同。再测单次成功但缺 usage、含缓存的 Anthropic/OpenAI 数值、预算竞争、接受后断流、跨日切 provider。真实账户逐 kind 保存脱敏调用及工具往返，明确可对账的 token 和账单来源。

## 会话压缩

沿用全局 `agent.context_compaction`、`workspaces.defaults.agent.context_compaction`、`workspaces.instances.<id>.agent.context_compaction` 逐字段覆盖，以固定 generation 的有效策略为准。保留 `auto`、`prune`。绝对值 `trigger_tokens` 为正整数，默认 262144（256 × 1024），生效时以模型窗口封顶；`threshold_percent` 为 1–100 的整数，默认 75。两项各自可配，只填一项时另一项继承或取默认。控制台预览分别显示两项来源、窗口、计算结果及先生效的一项。送评前的 diff 压缩仍用 `compression`。

- **C1 计算。** W 是下一次调用的模型上下文长度，A 为配置的绝对值，P 为配置的百分比。T = min(min(A, W), floor(W × P / 100))。计算完整输入 I，包括系统、工具、skill、历史、新消息与工具回执；I ≥ T 即开始压缩。独立检查本轮输出预留 R，若 I + R > W 则提前做容量保护。默认 128K 模型在 98304、256K 在 196608、1M 在 262144 触发；均以 1024 为 K。切模型、子任务及恢复在下次发送前重算。W 从显式模型设置或目录取得，缺失再查锁版 provider metadata，仍未知则选择同链已知窗口的模型或要求配置 W。
- **C2 执行。** 在每轮实际发送前运行预测。调用 session 的压缩机制并等待完成，保持单 session 单次压缩在途；Pi 原生条件是严格大于 W 减 reserve，不能只改 enabled 或用它代替 AICR 的等号边界。输出和摘要请求也要装得下。保存 scope/base/head、路由、证据路径/行、待取上下文、工具 ID/回执、未验证项和最后的输出状态；工具调用与结果成对保留。将大结果移至有边界的按需读取资源。
- **C3 不可缩。** `auto: false` 关闭主动摘要，发不下的请求返回容量错误或走允许的同链候选。默认策略下先限制单个巨型工具返回、分块摘要，遇到 provider 溢出仅允许一次有进展的恢复；无进展或不可分的受保护前缀过大即结束并报告。切换小窗口须重新预算，摘要失败不可清空历史后继续发布。
- **C4 验收。** 固定 tokenizer 测 T−1/T/T+1、百分比向下取整、两个阈值相等、I+R 的提前保护、CJK 和未知窗口。以 W=131072 测单填 A=65536 得 65536，单填 P=50 得 65536，同填 A=100000、P=50 得 65536。用两个 workspace、文件与数据库分别验证继承、unset、旧百分比、切链与旧任务固定配置。覆盖摘要 429、超大工具返回，比较压缩前后固定缺陷、pending fetch、报告和 usage。

## 退役与回滚

A07 验证业务入口能在内置 v2 DAG 上完成评审和交付，A08 才切换全部新任务。旧外部 Agent 流程及旧顺序执行器在迁移窗口结束后退出调度。HTTP v1 等客户端协议继续通过宿主提交 v2 任务。自循环改进只分析 v2 根任务及其交付记录。[执行与放行条件](review-refactor-implementation.md#a08)

先记录旧配置到新策略的逐字段转换，覆盖全部七个 CLI kind、`native-llm`、binary/CLI 专属参数、token 限制、sandbox、搜索、命名 prompt、权限与历史 manifests。支持幂等 dry-run 和差异预览；未能等价映射的字段给出具体路径和人工选择。手工文件编辑继续由配置解析器接收，同步保留已接受任务的快照。旧版任务先排空，或使用已验证的映射固定恢复；上线前用历史 schema 和队列 fixture 实走恢复。回滚窗口保留上一版镜像及可读取的数据版本，新增持久格式采用向后兼容的 expand/contract 迁移。

| 当前入口 | 迁移时核对的内容 |
| --- | --- |
| `agent.default`、`workspaces.defaults.agent.default`、`workspaces.instances.<id>.agent.default` | 全局省略 Agent 时目前使用 Kilo。清点文件和已发布的数据库配置，区分显式选择与继承。给迁移后的运行绑定实际工作区的模型组并复测继承，每个工作区保留一份迁移报告。[配置 schema](../../packages/core/src/config.ts) |
| `kilo`、`opencode`、`zoo`、`copilot-cli`、`claude-code`、`pi`、`oh-my-pi` | 逐个用相同的固定变更比较旧 runtime 与内置 SDK。检查沙箱、工具、提示词、用量和发布。对各 CLI 独有的启动选项与包列出要复核的字段。[旧 Agent 工厂](../../packages/agents/src/factory.ts) |
| `native-llm` 评审 | 核对内置执行能满足原评审、跳过和交付条件。宿主的结构化模型调用仍由各自的任务代码控制，验收时按调用用途核对。[评审运行时](../../packages/server/src/review-orchestrator.ts) |
| 容器和部署探针 | 镜像现装有 Kilo CLI 和 Bun。删除前沿健康探针、容器启动脚本和部署样例核对依赖。用干净镜像检查实际进程及外部 Agent 启动数。[镜像定义](../../deploy/Dockerfile) |

A08 清点 factory/CLI 参数与 stdout parser、旧 Pi bridge、bundle 方言、bootstrap 选择与 agent→direct 后备调用、镜像全局安装、部署探针、UI 枚举、环境变量、示例、教程、skill、eval。退役 `agent.default` 中的七类外部 CLI 与 `native-llm` 评审入口，保留历史记录解码器、沙箱模块，以及仍由宿主直接调用的 `packages/llm` 单轮结构化/补全入口（issue triage、受管工单/PR 已解决判定、作者与成员目录解析、送评前 diff 压缩摘要、输出修复、任务复杂度分类），并统一纳入 U1–U3 调用账本与配额控制。用干净镜像从 CLI、webhook、外部评审 API 完成子任务、续审和故障恢复，检查进程树。A09 随后[刷新并验证离线模型目录](review-managed-config.md)。运行[完整基线](AGENTS.repository-baseline.md)，缺真实 provider 或运行环境证据的项在交接中保持待验收。
