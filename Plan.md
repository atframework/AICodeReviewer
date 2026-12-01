# Code Review 重构全功能执行计划

## 整体进度

截至 **2026-12-01**，本轮 15 个批次中，**1 个已通过本批验收，9 个部分完成，5 个待实施**。内置 Agent 已进入试用阶段，CLI 和签名 Webhook 均已跑通。机器入口准入、Git/SVN/P4 固定目标及持久请求台账已有实现，tgrep 进程级指标已开始接入。分层分类器已通过定向验证，跨宿主 Agent 恢复、完整用量对账、后台委派和正式选路仍待完成。最终切换与发行验证尚未开始。

### 批次状态

| 批次 | 状态 | 已有结果 | 完成本批还需要 |
| --- | --- | --- | --- |
| [A01 SDK 与插件探针](docs/ai/review-refactor-implementation.md#a01) | **本批已验收** | Windows、断网 Linux 均完成锁版探针。 | 生产 worker 的组合验收计入 A03、A05、A07。 |
| [A02 配置与凭据](docs/ai/review-refactor-implementation.md#a02) | **部分完成** | 压缩、搜索和插件配置已覆盖 YAML、Admin 与数据库。 | 随各功能接入其余配置和实际消费者，补齐 D1–D3。 |
| [A03 内置 worker 与恢复](docs/ai/review-refactor-implementation.md#a03) | **部分完成** | CLI、签名 Webhook、断网 Podman 和同一评审内续审已验证。 | 按 A03.2 补执行模式和会话控制验收。按 A03.3 实现跨宿主重启恢复、租约接管与收据对账。 |
| [A04 Provider 与用量](docs/ai/review-refactor-implementation.md#a04) | **部分完成** | 五种 provider 的回环工具往返通过。逐请求用量、预算和取消已有本地验证。 | 补齐其余协议、真实账户或服务验收，以及跨进程持久账本和重试对账。 |
| [A05 插件、搜索与压缩](docs/ai/review-refactor-implementation.md#a05) | **部分完成** | 插件商店、作用域、有限自动更新、MCP、四种搜索后端、前台委派、只读导航和双阈值压缩已定向验证。 | 完成后台委派、压缩后跨宿主恢复验收、插件制品分发和固定版本恢复，补齐手动重试、回滚及真实搜索对账。 |
| [A06 分层选路、提示词与长任务](docs/ai/review-refactor-implementation.md#a06) | **部分完成** | 有界分类输入、无工具模板、严格回包、保守回退和分类用量字段已通过定向测试。 | 接通固定 generation 的模型组、持久化及派发，完成升级、长任务、检查点及 R1–R6。 |
| [B01 HTTP API 与鉴权](docs/ai/review-refactor-implementation.md#b01) | **部分完成** | listener 鉴权、TLS、作用域、三层限流和 SQLite 无头路由通过定向验证。PostgreSQL、Redis 双副本撤权及共享配额已核对。 | 随 B03 验证请求归属、排队撤权和 T1–T2 全链路。 |
| [B02 固定 VCS 目标](docs/ai/review-refactor-implementation.md#b02) | **部分完成** | Git、SVN、经典 P4 depot 已通过真实本地仓库的固定目标及差异测试。SVN/P4 别名配置、覆盖及路由准入通过定向验证。 | 接通 P4 stream、工作树取源与持久调度，覆盖四类 Git 宿主并验收 T3–T5。 |
| [B03 请求持久化与调度](docs/ai/review-refactor-implementation.md#b03) | **部分完成** | SQLite 和 PostgreSQL 已覆盖幂等、固定目标、原子排队及执行状态。持久 HTTP handlers 已在真实本地监听器验证授权、取消和重放。 | 接实际启动路径、固定目标评审执行器、排队撤权、租约续期和发布收据，完成 T6–T8。 |
| [O01 tgrep 指标](docs/ai/review-refactor-implementation.md#o01) | **部分完成** | `/metrics` 已接入快照查找、构建、查询和容量，真实 tgrep 与本地硬链接测试已核对。 | 接独立 MCP 回传、可配置采样、按 workspace 持久聚合及跨副本容量去重，完成 S1–S3。 |
| [O02 自动回判与选路评估](docs/ai/review-refactor-implementation.md#o02) | 待实施 | 复杂档回判、简单档抽样及加权口径已定义。 | 接入 A06 的派发结果，验证疑似误判率、覆盖率和自动校准，完成 Q1–Q3。 |
| [O03 管理面板与观测导出](docs/ai/review-refactor-implementation.md#o03) | 待实施 | 查询范围、存储和导出契约已定义。 | 实现全局及 workspace 面板、Prometheus 和 OTLP 配置及导出，完成 E1–E3。 |
| [A07 候选制品联合验收](docs/ai/review-refactor-implementation.md#a07) | 待实施 | 已有局部回放和仓库基线。 | 汇合 A06、B03、O03，在候选制品上补齐质量、用量、延迟和入口贯通的放行证据。 |
| [A08 切换与退役旧 Agent](docs/ai/review-refactor-implementation.md#a08) | 待实施 | 已定义迁移、兼容及回滚范围。 | 在 A07 放行后统一执行入口，移除外部 Agent 并验证旧配置、队列、历史读取与回滚。 |
| [A09 离线模型目录与发行](docs/ai/review-refactor-implementation.md#a09) | 待实施 | 已有离线目录刷新脚本和验收步骤。 | A08 后刷新随包模型目录，用最终包和镜像完成 M1–M2 与发行验收。 |

状态按批次统计，子项合并计入所属批次，IM 独立待办另计。**本批已验收**表示已通过本批要求的验收，**部分完成**表示已交付部分能力且仍有未实现或未验证的工作，**待实施**表示尚无本批的实施记录。批次状态变化时同步更新页首计数，在[执行进度](#执行进度)记录新证据和遗留项。

### 后续关口

- **内置 Agent**。收尾 A03 的跨宿主恢复、A04 的 provider 和账本、A05 的后台委派及插件恢复，再接通 A06 的分层选路和长任务。A02 剩余的配置覆盖随各功能验收。
- **外部入口与观测**。B01 可独立起步，B03 通过后交 A07 联合验收。O01 依赖 A02 的相关配置，O02 依赖 A06 的选路结果，两路共同交 O03。
- **切换与发行**。A06、B03、O03 汇合到 A07，通过后由 A08 切换，最后执行 A09 的离线目录刷新和[最终贯通验收](docs/ai/review-refactor-acceptance.md#最终贯通场景)。

机器 API、固定版本、请求台账、tgrep 与分层分类器的当前增量已通过串行全量覆盖率，5,447 项通过、80 项按环境条件跳过。真实数据库专项 122 项、Chromium 50 项通过。生产请求派发、工作区观测和模型链选路仍开放。[当前增量验收](#当前增量验收)

## 本轮需求与实施范围

2026-11-30 设计基线为 `c2b4a7d`。每次领取一个批次，将编号、实际修改、测试命令、发现的用例数及遗留项记入交接记录。先读该批次的专题，遇到共享接口再读相邻专题。

本轮覆盖内置评审、外部 API 与 VCS、模型和网络搜索、tgrep、分层评估、管理控制台、观测导出及发行迁移。既有入口、准入/排队、取源、用量统计、报告发布、运行控制和历史兼容随受影响的功能回归。IM 集成和 IM 专项验收归文末独立待办；执行本轮仓库通用基线即可，无需安排 IM 平台联调。

### 全功能手册

[分步实施手册](docs/ai/review-refactor-implementation.md)按功能列出三步操作、源码所在批次与定向测试。[最终验收手册](docs/ai/review-refactor-acceptance.md)使用同一功能名称，列出操作、通过条件、证据和主验收编号。以下 43 项覆盖本轮全部需求及受影响的既有功能。

| 功能域 | 功能数 | 两本手册 |
| --- | --- | --- |
| 配置与凭据 | 3 | [实施](docs/ai/review-refactor-implementation.md#配置与凭据) · [验收](docs/ai/review-refactor-acceptance.md#配置与凭据) |
| 外部 API 与版本目标 | 7 | [实施](docs/ai/review-refactor-implementation.md#外部-api-与版本目标) · [验收](docs/ai/review-refactor-acceptance.md#外部-api-与版本目标) |
| 代码搜索、管理报表与指标导出 | 7 | [实施](docs/ai/review-refactor-implementation.md#代码搜索管理报表与指标导出) · [验收](docs/ai/review-refactor-acceptance.md#代码搜索管理报表与指标导出) |
| 运行时、插件与网络搜索 | 10 | [实施](docs/ai/review-refactor-implementation.md#运行时插件与网络搜索) · [验收](docs/ai/review-refactor-acceptance.md#运行时插件与网络搜索) |
| 模型、评审策略与统计 | 9 | [实施](docs/ai/review-refactor-implementation.md#模型评审策略与统计) · [验收](docs/ai/review-refactor-acceptance.md#模型评审策略与统计) |
| 既有链路与发行 | 7 | [实施](docs/ai/review-refactor-implementation.md#既有链路与发行) · [验收](docs/ai/review-refactor-acceptance.md#既有链路与发行) |

### 执行进度

2026-12-01 B01 首批定向测试 63 项通过。实际 listener 验证机器身份、作用域、请求体上限、重复鉴权头、代理 TLS 及配置换代，拒绝请求无下游派发。生产路由在持久接受接入前返回 503。日志见 `build/logs/review-refactor-b01/http-targeted.log`。

B01 配置与 B02.1 Git 组合定向矩阵共 280 项通过。SQLite 验证全局及工作区录入、持久封存、按 ID 保留密钥及旧快照。Git 对照实际仓库验证空树、同名分支与标签、两种比较模式及分支移动后的原始 diff。证据见 `build/logs/review-refactor-b01/config-targeted.log`。

B01 以实际 bootstrap 和无 Admin 的本地服务验证存储初始化及路由挂载。配置有效的请求在持久派发接通前返回 `503 review_api_unavailable`。证据见 `build/logs/review-refactor-b01/headless-api-smoke.log`。

B01 字段清单、Admin schema、字段视图脱敏及 HTTP 专项共 194 项通过。真实 PostgreSQL 与 Redis 各启动两个副本，旧 key 在两端失效，新 key 保持稳定主体，旧快照和显式空列表均通过核对。证据见 `build/logs/review-refactor-b01/schema-admin-final.log`、`final-clean/postgres-review-api.log` 与 `final-clean/redis-review-api.log`。

本轮首次全量 Vitest 为 5,581 项通过、4 项失败、34 项跳过。字段清单缺口已在上述 194 项专项中修复，历史迁移和 Git 超时项用隔离 PostgreSQL、Redis 和本地仓库重新验证，3 个文件共 13 项通过。Windows 默认沙箱限制了 Git 的本地远端子进程，隔离复跑使用可启动该子进程的权限。构建、lint、类型检查、Markdown 和 eval fixture 校验在首次全量运行通过。Chromium 和双语站点校验发现字段登记缺口，登记已补齐并待复跑。证据见 `build/logs/review-refactor-b01/final-clean/` 与 `process-recheck/targeted.log`。

B02.2 已实现 SVN 目录和 UUID 校验、固定 peg、最近可见提交和两树差异。真实 FSFS 仓库的两个测试通过，覆盖 r0→r1、目录复制、无关修订、重命名、目录删除和旧目标差异读回。别名设置、认证服务矩阵及 HTTP 到评审的 T4 链路仍开放。证据见 `build/logs/review-refactor-b01/svn-fixed-diff.log` 与 `svn-scope-probe.log`。

B02.3 对官方 P4 Server 2026.1 的发行文件核验了 SHA-256 和 Authenticode，使用默认安全配置生成临时密码与隔离登录票据。真实服务验证 submitted、pending、无效 changelist、跨 depot 裁剪、分支后续提交、文件删除和路径中的空格。固定差异按逐文件 `#revision` 读取，核对新增、修改、删除及后续分支移动。P4 stream 的真实 View 探针已确认包含导入和排除规则，实际交集解析与 T5 的 HTTP 链路仍开放。证据见 `build/logs/review-refactor-b02/p4-json-probe.log`、`p4-stream-probe.log` 和 `build/logs/review-refactor-o01/native-fixtures.log`。

B02.3 后续探针在真实 P4 Server 2026.1 修改 stream 排除目录。`p4 client -o -S … -c <CL>` 返回历史 View，保留导入的 `ChangeView`，且没有在服务端创建客户端。只读账户得到相同历史视图，越界文件无内容返回。证据见 `build/logs/review-refactor-b02/p4-stream-read-only-probe.log`。生产路径仍需实现历史映射与授权范围的交集。

B01.3 已接入入口、主体和工作区限流。listener 专项验证跨副本共享、token 轮换、转发头处理、429 和存储不可用时拒绝。最新覆盖率门禁曾通过 5,590 项并跳过 30 项，当时限流增量仍在编辑，后续构建发现可选库端时钟的类型检查缺口。该缺口已修复并独立通过类型检查，全量门禁复跑以最终脚本为准。证据见 `build/logs/review-refactor-b01/rate-targeted.log`、`tsc-current.log` 与 `final-current/`。

B01/B02 组合构建后 Chromium 50 项通过，双语站点校验和 60 页构建通过。真实 PostgreSQL 与 Redis 的双连接原子配额核对通过。无头 SQLite 复验发现数据库时钟可返回带小数的毫秒值，已在限流入口统一取整数。两 worker 覆盖率运行中的 P4 fixture 受本机字符集影响，历史 PostgreSQL 并发时序项也超过断言上限，后续用固定字符集与串行测试复查。证据见 `build/logs/review-refactor-b01/final-post/`。

B03.1 在 SQLite 与 PostgreSQL 的临时数据库核对唯一幂等预占、摘要冲突、旧 fence 拒绝、重开读回、原子 queued 和过期键重用。随后以 `014_review_api_requests` 追加真实迁移和双后端回归测试。HTTP 与队列下游仍待接通。证据见 `build/logs/review-refactor-b02/request-store-sqlite-probe.log` 与 `request-pg-only/targeted.log`。

B03.2 隔离探针在 SQLite 与 PostgreSQL 验证唯一执行领取、续跑保持 run ID、旧 fence 无法完成、开始发送前可取消，以及发送中取消保留待核对状态。该探针尚未接入生产执行器或发布收据。证据见 `build/logs/review-refactor-b02/api-execution-sqlite-probe.log` 与 `api-execution-postgres-probe.log`。

B03 HTTP 隔离探针将真实 listener、SQLite 台账和本地 Git 固定目标串起来。确认记录先于 202 落库，分支移动后同主体轮换 key 重放仍拿到原请求和 OID，修改请求体返回 409，异主体查询返回 404，全程只解析一次目标。生产路由仍等待调度及发布恢复接入。证据见 `build/logs/review-refactor-b02/api-http-sqlite-probe.log`。

A03.3 用锁定的 Pi SDK 1.7.0 构造中断的 JSONL 尾部。SDK 重开后保留先前叶节点，并保留续写的第一条消息。跨宿主需要的快照身份、活跃租约和发布收据仍待 A03.3 接通。证据见 `build/logs/review-refactor-a03/pi-session-tail-probe.log`。

A04 复核内置 worker 的生产入口，当前协议分支覆盖 OpenAI-compatible、Ollama、Azure OpenAI、Anthropic 和 Google AI Studio。Vertex AI、Bedrock 和 Copilot 的内置传输仍待实现。真实账户验收按 A04.4 单独记录，当前会话尚未确认这三类的专用测试身份。

A06.1 隔离探针验证有界 diff、跨文件轮询取样、严格档位/信号检查，以及截断、权限变更和文档内部署命令强制走复杂档。该探针未发起模型调用，模型组配置、持久决策和正式派发仍待实施。证据见 `build/logs/review-refactor-a06/classification-probe.log`。

A06.1 分类器及 `prompts/system/task-classifier.system.md` 已落入源码。分类、网关及三个协议的 5 个文件共 104 项通过，覆盖取样、UTF-8 上限、证据完整性、凭据脱敏、权限修改、超时、取消及预算终态。录制端点实测 429 后切备用模型，外发两次、成功响应报告 66 tokens，且两次均无工具、输出上限保持 256。证据见 `build/logs/review-refactor-a06/classification-transport-probe.log`。生产配置、持久化派发和真实模型验收仍开放。

O02 用合成回判事件核对复杂档全量与简单档抽样的加权四格、迟到重复事件、未知证据及采样率为零的层。没有简单档有效覆盖时，总误判率为空。正式回判与实际质量验证仍待接入。证据见 `build/logs/review-refactor-a06/evaluation-matrix-probe.log`。

B01/B02 补充触发器与 workspace 的取源约束，挡住 Git 非规范仓库、SVN 跨端点及 P4 越界 depot。B03 的执行状态变更与持久 HTTP handlers 已写入源码，实际 listener、SQLite 和本地 Git 验证固定目标、权限校验、取消与重放。TypeScript、相关 ESLint 与专项通过，专项为 46 项通过、1 项有条件跳过。证据见 `build/logs/review-refactor-b02/admission-dispatch-targeted.log`。生产启动仍待接持久调度与发布收据。

B01 修正 SQLite 分数时钟后，通过实际无 Admin bootstrap 与 HTTP 503 就绪检查。B02 增加文件与管理控制台的 SVN/P4 别名替换及清除，测试验证恢复文件值、拒绝非授权和跨 VCS 别名。配置、API、数据库组合专项 230 项通过，PostgreSQL 项在该命令按条件跳过。证据见 `build/logs/review-refactor-b01/final-serial/headless-api.log` 与 `build/logs/review-refactor-b02/alias-and-storage-targeted.log`。

O01.1–O01.2 已接 `/metrics` 的快照查找、构建、等待和宿主查询。真实 tgrep v1.2.7 的冷建、热查、过期重建得到 1 次 hit 和 2 次 miss。采样前后查询正文一致，有界 stderr 和空结果、超时、取消、截断专项共 35 项通过。CLI 独立探针另外核对候选数 1/3、3/3、0/3。独立 MCP 进程的查询事件回传、管理端采样设置及工作区聚合仍开放。证据见 `build/logs/review-refactor-o01/query-metrics-targeted.log` 与 `stats-probe.log`。

O01.3 已接入随现有清理任务执行的容量盘点，按设备及 inode 对硬链接去重，将 checkout、索引与残留按逻辑字节计量，并记录采样时间、ready 数与活动租约。Windows 原生硬链接去重、真实 tgrep、P4 差异和历史 SQLite fixture 联合专项共 68 项通过。共享根的跨副本单一统计与 O03 组合验收仍开放。证据见 `build/logs/review-refactor-o01/native-fixtures.log`。

| 批次 | 当前状态 | 本批证据与剩余工作 |
| --- | --- | --- |
| A01 | 探针通过 | Windows 与断网 Linux 各 10 个 profile。生产 worker 的 P1–P5 组合验收归 A03/A05/A07。[实测](docs/ai/sources/builtin-agent.md#a01-探针实测) |
| A02.1–A02.2 | 首批已接通，综合门禁未全过 | 文件 workspace 的 `agent.context_compaction.{auto,threshold_percent,prune}` 可从 Admin 发布、清除覆盖。v3 按 workspace 存差异。SQLite 验证重开数据库、手改 YAML、旧快照和冲突。三种 ConfigStore 定向测试 293 项通过、1 项跳过。旧进程矩阵通过 v1/v2 兼容、v3 写入及 v4 拒绝。 |
| A02.3–A02.4 | 搜索覆盖已验证 | 文件 workspace 的搜索开关、provider 顺序、排除项、超时和凭据可在 Admin 保存、轮换和清除。SearXNG 自定义地址与鉴权见 A05 W1–W2。模型组、提示词、插件、路由、触发、观测和无头 `needsStore` 分批接入，完整 D1–D3 待验。 |
| A03.1 | CLI、Webhook 和无网络 Podman 已验证 | `builtin` 通过非 TTY stdio 启动随包 SDK worker，拒绝不匹配的协议版本。两次真实本地 Git 提交验证了 CLI dry-run 和签名 Gitea Webhook，各两轮工具调用和三次模型请求。Webhook 仅发布一次。Linux/Podman 容器退出后已清理。最终发行镜像留待 A07–A09。 |
| A03.3 | 同一评审内续审已验证 | 新进程重开本轮 Pi JSONL，会话从上个成功退出的叶节点继续。端点实测续轮包含前一进程的助手消息。跨宿主重启及新 fence 接管仍待实现。 |
| A04.1 | 五种 provider 的回环协议通过 | OpenAI-compatible、Ollama、Azure OpenAI、Anthropic、Google AI Studio 逐项走真实 SDK 工具往返。宿主核对请求数和鉴权路径，模型凭据未进入 worker。其他 provider、真实账户和持久账本待验。 |
| A05 压缩 | 双阈值及同一评审内压缩已验证 | `trigger_tokens` 支持全局、文件 workspace 控制台覆盖和 YAML。默认以 262144、窗口的 75% 和窗口上限取最小值。真实 SDK 在配置的阈值压缩并继续，压缩调用计入用量。插件、跨宿主恢复及真实搜索继续按 A05 验收。 |
| A05 G1 商店目录 | 官方来源、鉴权及浏览器通过 | Admin 可查询 Pi 官方目录及 npm 包详情，支持 scope、翻页和缓存回退。实际挂载的接口验证匿名拒绝，真实来源读到 `pi-mcp-adapter` 7.0.1 和空结果。制品准备、安装状态、作用域策略和自动更新分别归 G1 余项、G2、G3。 |
| A05 G2 插件策略 | 核心、三种配置库与 Chromium 通过 | Admin 在全局、workspace defaults、实例添加或重置期望版本；YAML/DB 同层按叶覆盖，在继承后区分版本所有者、停用和冻结。Chromium 在 file workspace 增加 scoped 包、修改范围及更新偏好、切回全局确认不可见，再恢复继承。PostgreSQL 和 Redis 管理 API 也核对了隔离，Redis 保留显式空资源列表。 |
| A05 G1 额外制品 | npm 和断网 Podman 定向通过 | 回环 broker 只转 npm registry，逐包核验 SHA-512，禁用生命周期脚本，完整锁与平台共同生成制品 ID。纯 YAML 启动的后台调度准备了真实 `pi-review-mode` 0.3.1 和 126 个锁条目，未把它加入预装清单。两次 Podman worker 各 2 次模型请求，私有 fixture 扩展仅在获准一侧出现；另一侧真实 MCP 仍可用。 |
| A05 G3 更新策略 | 持久调度已接入，SQLite、PostgreSQL、Redis 验证 | 同版本跨重启及双副本的实际尝试次数为 1、1、2、3、3；后续新版本可准备，坏摘要不替换既有版本，冻结工作区保持父级当时版本。Admin 展示已准备版本、失败及下次检查，手动重试与回滚、多副本制品分发和长期 run lock 待验。 |
| A05 P3 / W1–W2 | 真包与录制端点通过 | 发行锁钉住四个包。内置 worker 使用 `pi-mcp-adapter` host-managed 接口，在内存中发现并回调宿主 MCP，不开端口或重复收集。 `pi-web-access` 已走真实扩展的 Brave、Exa、Tavily 工具调用。签名 Webhook 分别选择全局 Brave 和 workspace Tavily，录制接收端拿到各自的凭据，每条仅发 3 次模型请求并发布一份报告。真实账户和其他 provider 待验。 |
| A05 W1–W2 / SearXNG | 真包、三种配置库及 Chromium 通过 | 宿主接收受限 JSON 查询，固定端点和鉴权，实际拒绝 302。文件工作区格式 4 可覆盖端点、过滤项和凭据；SQLite、PostgreSQL 和 Redis 验证封存、轮换、重开与旧快照，Chromium 验证保存、遮罩、清除。改用另一端点时隔离父层凭据。三库日志见 `searxng-config-targeted.log` 和 `searxng-stores/`。 |
| A05 P5 前台委派 | 真包定向通过 | 显式启用时只暴露短 schema 的证据核验工具。真实 `pi-subagents` 子任务无工具或发布权，同活跃会话第二次委派不派发子模型。夹具记录 4 个父子请求，共 180 tokens。后台受管路径待实现。 |
| A05 P5 只读导航 | Windows 与断网 Podman 真包定向通过 | 实际只加载 `aicr_read_structure`，从固定 Git 提交副本读取符号和包围块，拒绝越界、原始工具和写入。Windows 夹具 7 次、315 tokens；Podman 夹具 5 次、225 tokens。分档限制归 A06。日志为 `lens-targeted.log` 和 `lens-podman.log`。 |

#### 当前增量验收

- 2026-12-01，用真实 SVN、P4 Server 2025.1 和 tgrep v1.2.7 跑全量 Vitest 覆盖率。261 个测试文件发现 5,510 项，5,430 项通过、80 项按环境条件跳过。P4 Server 2026.1 固定版本另用官方验签程序通过专项。早期并行混合运行的失败已分别定位，历史 PostgreSQL 的 IM 时序专项按本轮范围另记。
- PostgreSQL 与 Redis 改为本轮受影响的 7 文件串行专项，共 119 项通过。无 Admin 的 SQLite bootstrap、两种数据库双副本撤权及三层原子配额另通过实际 listener/存储探针。
- ESLint、TypeScript、Markdown、包构建、6 个 eval fixture 校验、Chromium 50 项、双语站点检查和 60 页构建均通过。证据在 `build/logs/review-refactor-b01/final-verified/`。本次验收覆盖已接入增量，各批次仍以页首的剩余项为准。
- 追加取源约束与持久 HTTP handlers 后，真实数据库专项 122 项通过，Chromium 50 项和双语检查通过。并行覆盖率运行出现两个 Git 测试超时。调整新增 Git 真实远端夹具的时限后，两个 Git 文件串行共 8 项通过。证据在 `build/logs/review-refactor-b01/final-admission/` 与 `build/logs/review-refactor-b02/git-final-isolated.log`。
- 加入分类器前，使用真实 SVN、P4 Server 2025.1 和 tgrep v1.2.7 串行跑全量覆盖率。发现 261 个测试文件、5,513 项，5,433 项通过、80 项按环境条件跳过，行覆盖率 86.08%。证据见 `build/logs/review-refactor-b02/coverage-final-serial.log`。
- 加入分类器和网关约束后，使用同一原生服务组合执行 `node node_modules/vitest/vitest.mjs run --coverage --no-file-parallelism`。发现 262 个测试文件、5,527 项，5,447 项通过、80 项按环境条件跳过，行覆盖率 86.10%。ESLint、TypeScript、Markdown、包构建、6 个 eval 夹具结构检查、Chromium 50 项及中英文文档站检查和 60 页构建通过。证据见 `build/logs/review-refactor-a06/final-bounded/`。

#### 最近一次内置 Agent 组合验收

2026-12-01 组合验收。两次签名 Gitea Webhook 分别使用全局和工作区 SearXNG 端点，均从固定 Git
提交读取符号，排除工作区未提交内容。每次 4 个模型请求、180 tokens、1 次报告发布。Linux Podman 在
`--network none` 下复测导航与搜索，只有两个显式工具，合计 6 个模型请求、270 tokens。日志为
`build/logs/review-refactor-a05/lens-search-webhook.log` 和 `lens-search-podman.log`。

合并门禁以临时 PostgreSQL、Redis 串行复测通过。Vitest 5577 项通过、34 项按环境条件跳过，行覆盖率
89.62%。Chromium 49 项通过，ESLint、TypeScript、181 份 Markdown、包构建、6 个 eval 夹具结构校验和
中英文站点检查及构建通过。证据在 `build/logs/review-refactor-a05/lens-search-final/`。首轮覆盖率混用
变更中的测试和编译产物，另有 PostgreSQL 锁等待断言超时，失败日志保存在 `lens-final/tests.log`。

#### 历史验证记录

2026-11-30 内置 worker。启用临时 SQLite、PostgreSQL 和 Redis 的定向矩阵通过
688 项，独立 Redis OOM 跳过 1 项。五种 provider 的回环协议及原生 worker 中断、
版本检查、同轮取证和新进程续审另有定向日志。逐请求读取上游 SSE 并结算用量的用例通过，
验证两次请求入账后超预算即禁止第三次发送，暂存报告未发布。Linux/Podman 在
`--network none` 下验证宿主模型和工具往返，需要在 worker 发出终帧后关闭宿主写端以收口。
日志见 `build/logs/review-refactor-a03/`。

执行 `aicr review --dry-run` 的回归发现评审结束后进程仍持有启动资源，已在 CLI 收尾释放。
修复后命令退出码为 0，报告用量为 135 tokens。签名 Webhook 回环测试验证固定提交、
135 tokens 及一个输出请求。证据在 `cli-smoke-final.log` 和 `webhook-route.log`。
native 取消用例确认上游流式连接关闭。Pi 商店实测及缓存、鉴权、字段清单用例见
`catalog-live.log`、`catalog-tests.log`。

A03 串行覆盖率基线使用独立临时 PostgreSQL 和 Redis，收集 249 个测试文件，
5,519 项通过、34 项跳过、0 项失败。Chromium 47 项通过，含 Pi 商店搜索、scope 包详情、
翻页、缓存展示及绝对压缩阈值的保存与清除。lint、typecheck、Markdown、构建、6 个 eval
夹具、双语文档站检查和 60 页构建均通过。证据见 `build/logs/review-refactor-a03/catalog-final/`。

2026-11-30 A05 插件、搜索及更新。最终串行基线发现 253 个测试文件，5,535 项通过、
34 项跳过、0 项失败。Chromium 48 项、Markdown 181 个文件、6 个 eval 夹具，
以及 lint、typecheck、构建、双语文档站检查和 60 页构建均通过。并行复跑的一次
PostgreSQL 反思记忆测试在开库时锁超时；未改动该测试，保留并行日志。
制品准备中的 Windows `EPERM` 已限制为本地原子移动的短重试，不会重装或重置候选次数。
最终门禁及 CLI、签名 Webhook、真实 npm 包、断网 Podman、数据库作用域与重试证据
见 `build/logs/review-refactor-a05/`，最终门禁在其 `final-serial/` 子目录。

2026-11-30 A02 搜索覆盖。配置与运行定向测试 6 个文件、298 项通过；独立 Redis
OOM 实例未配置，跳过 1 项。SQLite、PostgreSQL 和 Redis 均验证封存后的 revision
可解封、显式空 provider 数组可读回，清除后恢复文件值。SQLite API 验证凭据作用域、
目的地授权、脱敏、重开与旧 snapshot。oh-my-pi 验证实际配置包的 provider 顺序、
超时及环境变量引用。真实 pi-web-access 搜索与两工作区接收端对账见 A05 W1–W3。
Chromium 46 项通过，lint、typecheck、Markdown、构建、6 个 eval 夹具及双语文档站
检查和构建均通过。并行全量出现 1 次 PostgreSQL 初始化的共享迁移锁超时，单独复跑
PostgreSQL ConfigStore 的 33 项均通过。使用全新的临时 PostgreSQL 和 Redis 实例以
单 worker 运行完整覆盖率门禁，收集到 248 个文件，5,502 项通过、34 项跳过、0 项失败。日志见
`build/logs/review-refactor-a02-search/` 的 `recheck/`、`lock-controls/` 和 `serial-coverage/`。

2026-11-30 A02 验证。lint、typecheck、Markdown、构建、6 个 eval 夹具、文档站
检查及构建通过。串行复跑的浏览器门禁 45 项通过。启用临时 PostgreSQL 和 Redis 的
全量覆盖率复跑为 5,494 项通过、34 项跳过、2 项失败。未修改的 `1641978` 对照复现
PostgreSQL IM admission 的 1 秒断言失败。M06 并发迁移锁超时在该次全量出现，
对照单跑通过，留待稳定环境验证。日志在 `build/logs/review-refactor-a02/` 的
`final/`、`serialized/` 和 `head-control/`。

### 批次依赖

每次领取下表的一个编号，再按[分步实施手册](docs/ai/review-refactor-implementation.md)中的子步执行。先看对应子步的输入、源码、操作、预期和定向测试；交接时使用[任务提示词与验收清单](docs/ai/review-refactor-acceptance.md)。没有接到真实消费者的项转给下游编号，在最终候选制品上关闭。

| 开工顺序 | 对应任务卡 |
| --- | --- |
| 建立 SDK 探针并接入配置、worker、模型账本 | [A01](docs/ai/review-refactor-implementation.md#a01) → [A02](docs/ai/review-refactor-implementation.md#a02) → [A03](docs/ai/review-refactor-implementation.md#a03) → [A04](docs/ai/review-refactor-implementation.md#a04) |
| 验证插件、搜索与压缩，接分层选路及长任务 | [A05](docs/ai/review-refactor-implementation.md#a05) → [A06](docs/ai/review-refactor-implementation.md#a06) |
| 构建 HTTP 入口，B01 可与 A01 同期起步 | [B01](docs/ai/review-refactor-implementation.md#b01) → [B02](docs/ai/review-refactor-implementation.md#b02) → [B03](docs/ai/review-refactor-implementation.md#b03) |
| 接入 tgrep 与自动回判，两路齐备后对接管理面板 | A02 后做 [O01](docs/ai/review-refactor-implementation.md#o01)，A06 后做 [O02](docs/ai/review-refactor-implementation.md#o02)，两者完成后做 [O03](docs/ai/review-refactor-implementation.md#o03) |
| 验证候选运行时，切换唯一入口，最后刷新离线目录 | [A07](docs/ai/review-refactor-implementation.md#a07) → [A08](docs/ai/review-refactor-implementation.md#a08) → [A09](docs/ai/review-refactor-implementation.md#a09) → [最终贯通与证据检查](docs/ai/review-refactor-acceptance.md#最终贯通场景) |

### 专题契约

- [Pi 官方插件商店与更新](docs/ai/pi-plugin-store.md)规定目录接入、文件/Admin 添加全局或 workspace 包、合并算法、版本固定与持久冷却重试。
- [运行时与模型](docs/ai/builtin-agent-runtime.md)规定 Pi 能力、插件、provider、统计和压缩。
- [分层选路与提示词](docs/ai/builtin-agent-routing.md)规定分类输入、升级、长任务恢复、模板和质量实验。
- [外部触发 API](docs/ai/review-trigger-api.md)规定身份、VCS 目标、幂等、持久状态和错误响应。
- [搜索、选路与观测导出](docs/ai/review-observability.md)规定命中率、磁盘占用、误判率、数据流、管理页及导出配置。
- [文件与数据库配置](docs/ai/review-managed-config.md)规定所有新增配置的控制台编辑、覆盖与重置，含 pi-web-access 凭据和最终模型离线缓存刷新。
- [研究依据](docs/ai/sources/builtin-agent.md)记录上游源码版本、插件清单、候选取舍和待实测边界。

| 编号与依赖 | 实施步骤与主要落点 | 完成证据 |
| --- | --- | --- |
| A01 起点 | [SDK 探针](packages/agents/probes/pi/README.md)锁定四个候选插件，以独立 Node 进程加载包、上游示例和内联扩展，在固定 Git fixture 与录制模型端点做工具往返及前后台子任务。 | [A01 实测与交接](docs/ai/sources/builtin-agent.md#a01-探针实测)记录实际模块路径、子进程、首轮请求和 P1–P5 后续验证。 |
| A02 依赖 A01 | 按双来源契约在 core schema、source/ownership、components、secret policy、UI spec、server config API、bootstrap（含无头 `needsStore`）与 runtime generation 接通每项配置。以新 `formatVersion` 为文件定义的 workspace 及受选实体增加限定叶字段覆盖，保持既有快照哈希兼容。 | D1–D3；同一配置分别经 YAML、管理页保存至 ConfigStore（SQLite/PostgreSQL/Redis）、重启、unset、手改文件、旧任务恢复和消费者实测。 |
| A03 依赖 A01、A02 | 在 `packages/agents` 接 SDK；在 `packages/sandbox` 的既有执行边界与双向帧化通道启动随包 worker；server orchestrator 接 session、同轮宿主取证与 pending 续审、取消、输出收集与故障恢复。先用本地 mock provider。 | P1、P2、P5；从 CLI 和普通 webhook 均能完成真实 SDK 工具循环；显式容器故障和 native 模式分别测。 |
| A04 依赖 A03 | `packages/llm` 承载受控模型传输、调用计量与配额；接 store、run.json、live 与统计面板。为所有入口共用单一重试所有者。 | 运行时文档 U1–U4；覆盖八个 kind、平台双协议、流中断与切链；保存脱敏协议记录及实账差异。 |
| A05 依赖 A03、A04 | 装载预装插件，从 Pi 官方商店按作用域增配包，接入持久版本选择、制品验证及有上限的自动更新重试。接通全局/workspace 搜索 provider 与 key 到 pi-web-access。实现会话压缩双阈值，默认取 256K、模型窗口及窗口 75% 三者的最小值。 | P3–P5、G1–G3、C1–C4、W1–W3；实测首轮上下文、两 workspace 不同凭据、断网、pending、子任务清理与压缩后恢复。 |
| A06 依赖 A02–A05 | 在 review preparation 后分类，绑定选定链；长程步骤复用同一分类服务。落地模板与阶段工具集合，接已有 prompt-manager、输出修复、去重和固定 generation。 | 路由文档 R1–R6；统计按阶段对账，廉价误选复杂样本可追溯，降级和重试不会启动两次发布。 |
| B01 可与 A01 开始 | 在 core/server 增加独立的外部触发 schema、身份索引和 workspace 绑定。实现 POST/GET 路由外壳与鉴权测试，默认关闭，尚未接入时不宣告接受。 | API 文档 T1–T2；跨 workspace、动态实例、停用和多 key 轮换均测试。 |
| B02 依赖 B01 | 在 `packages/vcs/src/contracts.ts` 与 git/p4/svn、宿主 adapter 接入固定目标，复用现有 VCS 版本元数据。 | T3–T5；从 HTTP 提交，使用真实 Git/SVN/P4 验证范围和分支移动。 |
| B03 依赖 B01、B02 | 加 SQLite/PostgreSQL 请求表和迁移，接入 `needsStore` 与三类队列后端；在 API worker 接入既有调度、取消（fence）、`dry_run`、非 PR 通道跳过与发布收据，落实租约、重试、执行窗口和恢复。 | T6–T8；同键并发、接受后崩溃、换副本、授权撤销、取消、`dry_run`、未知发布、限流和断库均从 HTTP 入口验证。 |
| O01 依赖 A02 | 在 TgrepIndexManager、executeTgrepSearch 及 worker/MCP 边界记录快照、查询、容量事件；建设幂等采集及聚合。 | S1–S3；真实 tgrep 冷热查、扫描、空结果、截断、失败、硬链接、清理及多副本对账。 |
| O02 依赖 A06 | 复杂档在正式输出附带结构化回判；简单档执行前随机抽取，用复杂链做只读影子评审。可选在复杂档小比例抽取简单链对照。保存入样概率、证据和费用，用固定夹具自动校准。 | Q1–Q3；核对全局及 workspace 的加权疑似误判率、两档方向、未知覆盖和机器验证差异，隔离影子发布。 |
| O03 依赖 O01、O02 | 为两组指标实现管理页、查询 API、Prometheus 抓取与 OTLP Metrics 推送；配置经管理页落库。 | E1–E3；浏览器、实际 scrape 和本地 Collector 核对同一批数据，验证过滤、凭据轮换、重启和导出失败。 |
| A07 依赖 A06、B03、O03 | 自动回放留出夹具、影子评估与小规模显式切换。CLI、VCS trigger、既有排程、新 HTTP 入口共用 worker；对照可验证缺陷、实际请求、账单、延迟和内存。 | 按 R6 放行：分别记录回判器校准、线上估计与覆盖、预算和恢复证据。 |
| A08 依赖 A07 | 将内置 worker 设为唯一执行路径，按运行时文档退役清单删除外部 Agent 集成。更新部署镜像、配置迁移、双语使用文档、示例、eval、AI skills、来源和路线图。 | 干净镜像在无外部 Agent CLI 的环境完成自然评审；旧队列与历史报告可读，转入 A09 的最终发行验收。 |
| A09 最后，依赖 A08 | 运行仓库 refresh-model-catalog 脚本刷新随包的 models.dev 离线快照，核对分层模型窗口与定价，在最终包和镜像上断网验收。 | M1–M2；记录前后摘要、provider/model 数、关键差异和离线解析来源；更新后的最终产物通过适用基线，再归档本计划。 |

### 每批验证

1. 先按专题中的 ID 写预期和最小复现。优先扩展 `packages/server/test/model-chain-overrides.test.ts`、`runtime-generation.test.ts`、`review-orchestrator.test.ts`、`tgrep-index.test.ts`、`observability-api.test.ts`、`packages/llm/test/gateway.test.ts` 和 `packages/store/test/rollups.test.ts`。新增专项用例放在对应包的 `test/`。使用根目录 `node node_modules/vitest/vitest.mjs run <实际测试文件路径>`，确认收集数大于零。
2. 配置样例经真实 loader → bootstrap → worker 或 HTTP 入口。编译通过只能证明类型；插件用真实包，provider 使用受控端点和有限额的真实账户分别取证。支付测试只用专用账户和预算，发布用专用收件目标。
3. 每次行为变更同批更新 `example/`、`docs/site/src/content/docs/{en,zh-cn}/`、受影响的设计和 AI 指引。每批最后执行[仓库基线](docs/ai/AGENTS.repository-baseline.md)的对应完整序列；UI 改动跑浏览器门禁，schema 和站点改动跑站点门禁，迁移覆盖双数据库。报告通过、失败、跳过、未验收四种状态。
4. 文档阶段可直接验收维护 Markdown、AI 导航与相对引用。现行产品说明和运行 prompt 随实现批次切换；把下文既有 IM 任务分别保留至其自身验收完成。

## 独立待办：IM 与 Slack、Discord、Telegram

本计划仅保留未完成项与验收出口；完成记录见 [M38](docs/ai/milestones/M38.md)、[M39](docs/ai/milestones/M39.md)。

## Slack、Discord、Telegram（真实平台验收）

2026-10-12 确认范围：发送审查结果及命令触发审查，不含按钮交互。
三种 Bot API 输出、HTTP 四命令、持久回复恢复、配置管理和双语指南已实现。
本地测试与真实平台验收分开记录，不能把 HTTP 替身视为真实平台通过。

- [接入规范](docs/design/slack-discord-telegram.md)：当前源码证据、方案取舍、配置、协议、授权和恢复边界
- [详细执行步骤](docs/design/slack-discord-telegram-execution.md)：依赖、逐文件任务、验证和最终使用文档交付
- [验收矩阵](docs/design/slack-discord-telegram-acceptance.md)：编号断言、故障注入、真实后端和平台验收
- [官方来源记录](docs/ai/sources/slack-discord-telegram.md)：本次查阅的接口及事实边界
- 可运行输出样例：[Slack](example/slack-app.yaml)、[Discord](example/discord-bot.yaml)、[Telegram](example/telegram-bot.yaml)

| 任务 | 执行范围 | 验收出口 |
| --- | --- | --- |
| SDC-10-live | 在专用 workspace/guild/Bot、公开 HTTPS 回调上逐平台验证安装、注册、实际四命令、报告显示、长任务终态与回滚；跨 readiness 刷新周期验证命令接收，无回复时取得客户端原始错误及回调状态 | L01–L03；Slack 按 HTTP/Socket Mode 核对命令投递、ACK 和应用开关；分别核验实际 slash 调用、命令定义与 inline 初始回复；元数据/readiness 和其他平台通过不能替代本平台命令验收 |
| SDC-13-live | Slack Socket Mode 跨 readiness 周期命令 ACK；核验应用开关回切到 HTTP | SM05-live；验证刷新期间与之后的实际 help/chat-id 回复、HTTP URL 与接收器模式一致；真实 review/report 验收继续保留 |
| SDC-11-live | 指定群/频道使用 conversation_users 批量授权；核验成员变化无需配置变更、错会话拒绝、status 归属和配置撤权 | IM 验收矩阵 A07、本地完整门禁及 L01–L03；平台认证上下文不等于当前成员目录，退群不自动取消已接受任务 |
| SDC-12-live | 按既有 config.yaml 的仓库映射核验精确 repo_ref 报告路由；部署并由用户验证，不扩展组织仓库清单或 GitHub 安装权限 | 配置内目标仓库映射明确；原有渠道保留；其他组织报告不进入新渠道；缺 Bot 权限或 chat_id 时保留未完成项 |

真实账户通过前保留执行步骤和验收矩阵。各断言当前代码、测试和证据限制见验收矩阵。

## 既有 IM 任务（继续保留）

设计与接口依据（长期保留）：

- [实施规范](docs/design/im-implementation-spec.md)：配置/模块/存储原子操作、状态机、默认值和恢复边界
- [验收矩阵](docs/design/im-acceptance.md)：编号断言、测试位置、故障注入和真实平台证据
- [集成、回调与重新评审](docs/design/im-integrations.md)
- [外部成员目录格式与热加载](docs/design/member-directory.md)
- [配置与目录草案示例](example/im-integrations-design.md)，不能作为当前运行配置加载
- [官方接口核查记录](docs/ai/sources/im-integrations.md)

### 本地剩余执行项

| 任务 | 当前证据与下一步 | 验收出口 |
| --- | --- | --- |
| IM-11、IM-17 | 命令持久 readiness、当前授权复查与固定 snapshot 已实现；补齐原 IM 动作/目录策略在真实重启组合中的逐项证据 | IM 验收矩阵 A08、X01、X03；不能用新三平台精确 actor 用例替代旧平台范围目录/按钮验收 |
| IM-14 | 已实现 queued 交接 ID 复用、忙 workspace 排除、执行窗口、实际阶段计数和暂时 IO 退避；保留原队列多进程交接/共享并发许可的组合验收 | R10–R13；本地 worker/store 断言与真实跨进程证据分列 |
| IM-13、IM-19 | 核验家族 provider、P4 depot 范围、SVN 作者及真实重启/多连接竞争 | V03–V05、R05、R16、X01–X10；用实际 adapter、fresh runtime 或独立连接证明边界 |
| IM-20、IM-22 | 逐行建立其余验收断言的代码、测试与执行证据映射，完成适用门禁 | 缺失断言保持未完成；全部验收完成后再退役本计划 |
