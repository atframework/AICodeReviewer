# 内置 Agent 与机器触发的研究依据

- `last_checked`：2026-11-30
- `next_review`：A01 锁定依赖、B02 实现 resolver 时
- `update_trigger`：Pi SDK 或插件升级、模型协议/计费口径变化、调整分层决策或增加 VCS 目标种类

本次核对官方发布、源码、插件作者发布的包说明和仓库现有调用路径。版本号用于重现调研；安装、peer 兼容、首轮 token、真实账号和误分率由[执行计划](../../../Plan.md)分别验收。

## Pi 宿主

| 一手证据 | 对本项目的影响 |
| --- | --- |
| Pi 2026-11-27 发布 v1.7.0。该 tag 的 SDK 包为 `@earendil-works/pi-coding-agent`，要求 Node ≥22.19.0（AICR 根 manifest 下限为 22.23.4），直接依赖含 `@earendil-works/pi-mcp@1.7.0`、`@silvia-odwyer/photon-node@0.3.4`（含 WASM 资产）、`quickjs-wasi@3.6.2` 与 `jiti@2.7.0`。 [发布](https://github.com/earendil-works/pi/releases/tag/v1.7.0) · [固定版 manifest](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/package.json) | 优先在 AICR 自有 Node worker 嵌入官方包；打包与镜像拷贝须保留 WASM 资产，只读容器须重定向或禁用 `jiti` 编译缓存，并核验插件 peer 与系统要求。 |
| SDK 的 `createAgentSession` 能接收宿主提供的资源、模型及会话组件。`AgentSessionEvent` 区分流中事件、`message_end`、`{ type: "agent_end", willRetry }` 与自动恢复后的 `{ type: "agent_settled", aborted }`；环境文档说明 `PI_OFFLINE=1` 关闭对 `pi.dev` 的启动检查，`exposeSessionEnvironment: false` 可关闭子进程会话变量暴露。 [固定版工厂](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/sdk.ts) · [环境变量](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/environment-variables.md) · [官方 SDK](https://docs.pi.dev/latest/sdk) | 复用原生会话循环和扩展加载；worker 固定 `PI_OFFLINE=1`、`PI_TELEMETRY=0` 并收窄 shell 环境变量，用宿主资源发现防止加载用户 HOME 或待评仓库的可执行扩展。 |
| Pi 使用会话树和 active branch，包可声明 extensions、skills、prompts、themes。扩展在进程内执行，按运行模式提供 UI。 [工作原理](https://docs.pi.dev/latest/how-pi-works) · [包](https://docs.pi.dev/latest/packages) · [扩展](https://docs.pi.dev/latest/extensions) | 把包兼容、TUI/RPC 和服务场景的授权分开验证。宿主须保留目录和事件生命周期，单独仿写同名工具不足以加载现有插件。 |
| v1.7.0 的 `shouldCompact` 由 enabled 和 `contextTokens > contextWindow - reserveTokens` 决定。Pi 区分对话压缩和分支摘要。 [固定版源码](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/compaction/compaction.ts) · [压缩参考](https://docs.pi.dev/latest/compaction) | AICR 分别计算绝对值（默认 256K 且不超过窗口）与百分比（默认 75%），达到较小值即触发；输出预留独立校验。这些默认值由本项目指定。 |
| Pi 提供多 provider、virtual models、codemode；原生工具或扩展可触发额外模型调用。 [Provider 列表](https://docs.pi.dev/latest/providers) · [Virtual models](https://docs.pi.dev/latest/virtual-models) · [Codemode](https://docs.pi.dev/latest/codemode) | 按实际网络请求对账，不能从 tool 次数推导。支持表只证明上游有该能力，AICR 的凭据、代理、流式工具调用及预算另验。 |

## A01 探针实测

2026-11-30 在 AICR 计划修订 `1641978` 上建立[可复跑探针](../../../packages/agents/probes/pi/README.md)。Windows Node 26.13.1、npm 12.0.2 从 npm 官方 registry 的 lock 独立安装，关闭生命周期脚本并启用严格 peer 检查。逐 profile 的模块路径、进程及日志存于 `build/logs/review-refactor-a01/`。

| 条目 | Windows 实测 | 后续验收 |
| --- | --- | --- |
| P1：工具与流 | 本地端点先返回工具调用，再收到固定文件内容或上游 hello 扩展的结果。普通插件、组合、上游示例及空基线均发两次请求，事件包含 tool execution、message_end、agent_settled。 | A03 验并行工具、取消、真实隔离入口、媒体与切链。 |
| P2：会话 | 使用 SDK 内存会话跑普通 profile，子任务 profile 有临时持久会话。foreground 在原 Node 进程内运行，background 启动一个 Node 后代。两种模式的子请求及结果都回到父会话。 | A03 验固定检查点、分支、进程换手和恢复。 |
| P3：原生包 | `pi-mcp-adapter/index.ts`、`pi-web-access/dist/index.js`、`pi-subagents/bundle/index.js`、`pi-lens/dist/index.js` 各通过原生包机制装载。内联扩展收到 session_start、tool_call、tool_result、session_shutdown。 | A05 验实际 AICR MCP 的发现、调用、续审及原生资源/冲突。 |
| P4：执行模式 | 外层 Node 以 print 绑定。录制工具只读固定文件，检查结束时 Git checkout 干净。Windows 的 pi-lens 加载时观察到 Git、cmd、PowerShell 和 where 子进程。 | A03/A05 验其他宿主及硬隔离，pi-lens 明确约束工具与进程权限。 |
| P5：后台 | 后台有自己的 Node 进程。父会话等 bg_wait，再按运行 ID 请求一次 transcript，取得子任务唯一标记。 | A05 验后台执行授权、取消后的进程树、固定制品与统一模型预算。 |

同一 Git revision、系统提示、请求任务和录制模型下，首轮输入估算分别为：空 123，MCP 默认 1,002（+879），Web 单独 1,253，子任务单独 1,527，pi-lens 单独 2,894，MCP 加 pi-lens 3,773（+3,650）。估算按序列化消息和工具字符数除以四，usage 同样来自录制端。控制分类 profile 的零插件增量与真实供应商 token 实报留 A06/A07 验收。

Windows 及 Linux Node 26.13.0 的 Podman 原生卷各通过 10 个 profile。Linux 探针容器以 `--network none` 运行，仅录制端点的 loopback 通信生效。首次将 Linux 依赖放在 Windows 挂载盘上，加载示例时触发 45 秒超时。原生卷复跑保留同一超时和依赖锁。Linux 首轮默认增量仍为 879，按需组合增量仍为 3,650。日志分别见 `probe-windows.jsonl`、`upstream-windows.jsonl` 和 `probe-linux-native.jsonl`。

## 官方插件商店与更新

官方页面使用 `GET /packages?name=...` 搜索并链接 npm 包详情。2026-11-30 复核了普通搜索、无匹配提示、`pi-mcp-adapter` 的官方详情，以及 npm 实际返回的同名 manifest、完整性与受信 tarball 主机。商店和 npm 搜索采用不同分页及排名；npm 的 `keywords:pi-package` 适合标记来源的降级结果。[官方搜索](https://pi.dev/packages?name=pi-mcp-adapter) · [包详情](https://pi.dev/packages/pi-mcp-adapter) · [npm Registry API](https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md)

Pi 对 npm 按包名识别，对 Git 按去掉 ref 的仓库识别，对本地包按解析路径识别。原生个人和项目声明有替换及资源过滤语义；AICR 由宿主先合成每个 workspace 的一个精确清单交给 Pi。长期冷却和候选隔离是 AICR 的调度设计。[Pi 包与作用域](https://docs.pi.dev/latest/packages) · [固定版包规范](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/packages.md) · [AICR 商店设计](../pi-plugin-store.md)

## 插件选择

下表为查阅当日 Pi 包目录展示的版本和近月下载量（约值）。下载量用于筛选维护活跃的候选，无法证明独立用户数、审查准确率或 AICR 兼容性。

| 包和版本 | 近月下载 | 选取理由与约束 |
| --- | ---: | --- |
| pi-mcp-adapter 7.0.1 | 230 万 | 有惰性连接、工具发现、stdio/HTTP 等传输；manifest 以 `./index.ts`（`jiti` 加载）暴露扩展，默认使用系统 keychain 存令牌并支持 `Jev`/`Clef` 语义排工具与动态安装/导入。须关闭与 SDK 内置 `@earendil-works/pi-mcp` 的重复注册、keychain、语义分类器调用及动态安装，显式连接现有 AICR 服务。 [包与作者说明](https://pi.dev/packages/pi-mcp-adapter) · [锁版 README](https://cdn.jsdelivr.net/npm/pi-mcp-adapter@7.0.1/README.md) |
| pi-web-access 0.48.0 | 120 万 | 支持免 key 搜索、多个 provider、URL fetch、仓库克隆、音视频及 `answer` 模式摘要。配置关闭时须禁用插件及出口；开启时还须在 `web-search.json` 关闭 `useCurrentModel`、`allowBrowserCookies`、`autoOpenBrowser`、`githubClone`、`githubPrIssue`、`youtube`、`video` 与非受管远程摘要。 [包与作者说明](https://pi.dev/packages/pi-web-access) |
| pi-subagents 0.90.0 | 约 90 万 | 支持前台、后台及多步委派；作者说明后台路径使用宿主 SDK，最低 Pi 1.2.0（`peerDependencies` 要求 `@earendil-works/pi-ai >=1.2.0`）。AICR 仍须用自己的 worker 验证父子权限、模型链、后台恢复、计量与进程清理。 [包与作者说明](https://pi.dev/packages/pi-subagents) · [作者仓库](https://github.com/nicobailon/pi-subagents) |
| pi-lens 4.5.3 | 约 11.9 万 | 选为第四个包。符号/引用导航可帮助验证跨文件变更；默认激活 7 个工具及 `pi_lens_activate_tools`，惰性工具含可改写源码的 `ast_grep_replace`。仅在已物化的受控环境开启只读能力，显式禁用 `ast_grep_replace`、格式化、自修与后台扫描。 [包与作者说明](https://pi.dev/packages/pi-lens) · [该版工具说明](https://cdn.jsdelivr.net/npm/pi-lens@4.5.3/docs/agent-tools.md) |

还比较了 pi-review-mode。它面向人工在冻结 Git diff 窗口批注，再把内容交回编辑器；自动评审已有结构化 MCP 和发布协议，首版不引入这个交互流程。Pi 自带的压缩/分支摘要已满足本设计的基础，首版也不叠加另一套记忆或压缩扩展。四包的默认启用条件与首请求预算见[运行时设计](../builtin-agent-runtime.md)。[pi-review-mode](https://pi.dev/packages/pi-review-mode)

## 模型路由、提示词与长期工作

- RouteLLM 研究用模型对之间的质量/成本差异学习路由，并按具体评测任务比较。2026 年 LLMRouterBench 提供多模型、成本及延迟的统一比较，部分路由器无法稳定胜过简单基线。本项目据此选择低成本分类为试点，设置全高能力基线与高级分类对照，不把论文的节省比例作为评审承诺。[RouteLLM](https://arxiv.org/abs/2406.18665) · [LLMRouterBench](https://aclanthology.org/2026.findings-acl.1881/)
- Anthropic 的 context engineering 文章讨论按需检索、精简有效上下文和压缩。其长期任务文章使用跨 session 的结构化进度记录；Managed Agents 的工程说明将会话持久状态与执行环境分离。对应 AICR 采用小型分类输入、取证工具按需发现、可恢复的宿主检查点和执行租约。[上下文工程](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) · [长程任务](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) · [Managed Agents](https://www.anthropic.com/research/managed-agents)
- AICR 原有 review rubric 已要求定位到变更行、验证调用者、允许无发现、等待 pending。新模板复用这些已明确的输出边界，再按 classifier、reviewer、子任务与摘要控制上下文。[仓库提示词依据](../../prompt-research.md) · [生产模板](../../../prompts/system/code-reviewer.system.md)

### A04 模型协议补充核对

2026-12-01 对照 Pi 1.7.0 安装产物与 provider 官方资料。当前 AICR 宿主须补齐以下三种传输和计量链路，真实账户回执归 A04.4。

| 协议 | 对 AICR 剩余实施的约束 |
| --- | --- |
| Vertex AI | 使用配置的 project、location 和 publisher model 路径。宿主按部署身份获取并刷新访问令牌，记录实际流式 usage。ADC 会依次查环境指定文件、标准用户凭据文件和平台元数据，因此必须明确生产允许的身份来源并核查凭据隔离。[流式 REST](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1/projects.locations.publishers.models/streamGenerateContent) · [ADC 查找顺序](https://docs.cloud.google.com/docs/authentication/application-default-credentials) |
| Bedrock | `ConverseStream` 需要 `bedrock:InvokeModelWithResponseStream`，流包含 usage 元数据和终态错误。宿主对照同一调用的事件、取消与账单，SDK 内部和 AICR 重试需纳入同一请求口径。[ConverseStream](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html) |
| Copilot | 官方 Copilot SDK 的后端模式仍使用 Copilot CLI runtime。Pi 1.7.0 安装产物含独立 GitHub Copilot OAuth 与请求头实现。A04 需在宿主验证允许的账户、令牌换发、目的端及实际调用与计量。[官方 SDK 后端部署](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/backend-services) · [Pi 锁版 OAuth](https://raw.githubusercontent.com/earendil-works/pi/v1.7.0/packages/ai/src/auth/oauth/github-copilot.ts) |

## HTTP 与版本控制

机器凭据和 workspace 绑定的设计见[触发 API](../review-trigger-api.md)。

- Bearer 是持有即能使用的凭据。新 API 使用 TLS 上的 Authorization header、显式 scope 与撤销，202 在持久化接受后返回资源地址。幂等键命名空间、权限和保留期是本项目协议。[RFC 6750](https://www.rfc-editor.org/rfc/rfc6750) · [RFC 9110 §15.3.3](https://www.rfc-editor.org/rfc/rfc9110#section-15.3.3)
- Git 支持多样的 revision 表达式，ref 名与表达式有不同语法；合并基线可能不唯一。HTTP 将 OID、具名 branch/tag 和 compare 分开，采用授权可达的不可变对象。[Git revisions](https://git-scm.com/docs/gitrevisions) · [ref 名规范](https://git-scm.com/docs/git-check-ref-format) · [merge-base](https://git-scm.com/docs/git-merge-base)
- SVN revision 以仓库为单位；目录可以作为分支，路径历经 copy/rename，peg 与 operative revision 可不同。P4 的 depot 文件 revision、changelist、label 和 view 各有语义；按授权路径筛选已提交变更。对外的 branch 别名、单次变更范围与错误语义由 AICR 明确定义。[Subversion 项目指南](https://subversion.apache.org/quick-start) · [SVN 路径与 peg](https://svnbook.red-bean.com/en/1.8/svn.advanced.pegrevs.html) · [P4 filespec](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/filespecs.html) · [p4 changes](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_changes.html)

## 指标与评估研究

| 核查对象 | 可用于实现的结论 |
| --- | --- |
| tgrep v1.2.7 | `--stats` 在 `flush_before_stats`（全部匹配写出）之后向 stderr 打印 `Query plan: <plan> (candidates: c/t; raw candidates: r/t)`，`plan_summary` 输出 `AND(k trigrams)`、`OR(...)` 或 `MatchAll (full scan)`，`r == t` 时附加 `(no index narrowing)`；无索引路径不打印该行。`search-code.ts` 当前忽略 stderr 并在达到 `maxResults` 时 `SIGKILL` 子进程，截断查询不会产出尾部统计。上游已发布 v1.2.8，升级镜像前须复验解析夹具。[CLI 实现](https://github.com/microsoft/tgrep/blob/v1.2.7/tgrep-cli/src/search.rs) · [固定版 README](https://github.com/microsoft/tgrep/blob/v1.2.7/README.md) |
| Prometheus 与 OpenTelemetry | Prometheus 建议缓存监视请求、命中、延迟及其上游的错误/延迟。OTLP 有独立 metrics 端点、编码、header、超时与重试语义。本项目据此提供原始分子分母、耗时桶、容量 gauge 和独立 metrics 推送。[缓存埋点](https://prometheus.io/docs/practices/instrumentation/#caches) · [OTLP exporter](https://opentelemetry.io/docs/specs/otel/protocol/exporter/) · [OTel Metrics 数据模型](https://opentelemetry.io/docs/specs/otel/metrics/data-model/) |
| RouteLLM | PGR 衡量相对强弱模型质量差距的恢复比例；APGR 汇总不同强模型调用占比下的表现，CPT 指达到给定质量恢复水平所需的强模型调用占比。实施时保留强弱基线、模型调用占比和总成本，并用固定 eval 预期或可执行回归断言衡量缺陷识别质量。[RouteLLM 论文 §3](https://arxiv.org/html/2406.18665v1) |
| LLMRouterBench、Amazon Bedrock Intelligent Prompt Routing | 前者比较性能、成本与延迟，讨论与事后最优选择的差距；后者用相对于 fallback 的预测回答质量差选择模型。这些量支持比较方案，不能单独证明某次评审分错档。计划把参考标签、影子结果和实际派发分开保存。[LLMRouterBench](https://aclanthology.org/2026.findings-acl.1881/) · [Bedrock 路由标准](https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-routing.html) |
| 模型裁判与抽样评估 | MT-Bench 研究记录模型裁判的位置、冗长和自我偏好；Active Testing 分析选择哪些样本评估会带来的抽样偏差。AICR 据此分别展示模型参考与可验证质量，保存入样概率，按原流量还原总体。复杂档自评和简单档影子仍可能共享系统性偏差，扩大样本量只能降低抽样不确定性。[模型裁判研究](https://arxiv.org/abs/2306.05685) · [Active Testing](https://proceedings.mlr.press/v139/kossen21a.html) |
| pi-web-access 0.48.0 | 固定版包支持独立 agent 目录和 search-provider allowlist，白名单仅管搜索；fetch/summary 须另行约束。文档列出 provider-specific key 名、env 与认证差异，不能按同名 provider 推断 key 可通用。[锁版包 README](https://cdn.jsdelivr.net/npm/pi-web-access@0.48.0/README.md) |
