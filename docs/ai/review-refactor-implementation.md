# Code Review 重构全功能分步实施手册

本手册覆盖本轮全部需求及受影响的既有功能。按功能领任务时，搜索对应的功能名或英文标识，依次完成三步；点击批次编号可取得源码入口、前置依赖、详细操作和仓库根目录的定向测试命令。每个功能在[全功能最终验收手册](review-refactor-acceptance.md)有同名签收项。按批次施工时，从[执行计划](../../Plan.md)进入 A、B、O 任务卡，将本批涉及的功能一并交接。

## 按功能实施

[配置与凭据](#配置与凭据) · [外部 API 与版本目标](#外部-api-与版本目标) · [代码搜索、管理报表与指标导出](#代码搜索管理报表与指标导出) · [运行时、插件与网络搜索](#运行时插件与网络搜索) · [模型、评审策略与统计](#模型评审策略与统计) · [既有链路与发行](#既有链路与发行)

### 配置与凭据

#### 文件、数据库与 workspace 覆盖

实施批次 [A02](#a02)。对应签收 [config-layers](review-refactor-acceptance.md#文件数据库与-workspace-覆盖)。

1. 在 core schema 为每个新增业务字段登记类型、默认、可覆盖层和消费点。
2. 把配置所有权、逐叶合并、DB 差异和 unset 接入同一 preview/publish 路径。
3. 运行 file-only、DB-only、并存及冷启动，对比两个 workspace 的有效配置和实际消费者。

#### 管理控制台发布、冲突与回滚

实施批次 [A02](#a02)。对应签收 [config-console](review-refactor-acceptance.md#管理控制台发布冲突与回滚)。

1. 在 config-ui-spec 注册编辑能力和校验，复用 changeset 的预览与条件发布。
2. 从浏览器编辑模型组、prompt、搜索、压缩、触发及指标设置。保存 revision，用两客户端并发编辑并切换 generation。
3. 用 runtime-generation 和浏览器套件核对旧任务、新任务及回滚后的新实例。

#### 搜索、触发和导出凭据管理

实施批次 [A02](#a02)。对应签收 [credentials](review-refactor-acceptance.md#搜索触发和导出凭据管理)。

1. 将 secret 路径接现有封存/掩码模块。为 env 引用检查授权与目的地。
2. 分别实现保留原值、轮换、清除和撤销。限制管理权限及变更接收地址。
3. 使用不同合成值检查草稿、预览、快照、日志和接收端。

### 外部 API 与版本目标

#### 外部创建、状态查询与错误契约

实施批次 [B01](#b01)、[B03](#b03)。对应签收 [http-reviews](review-refactor-acceptance.md#外部创建状态查询与错误契约)。

1. 在 server 注册 workspace POST/GET，落地 JSON、大小、必填幂等键和稳定错误码。
2. 将持久接受的 request_id 连接 Location、轮询和最终结果摘要。
3. 从真实 HTTP 分别提交、轮询、重放、查询未知请求并模拟存储不可用。

#### 机器鉴权、多 token 与授权范围

实施批次 [B01](#b01)。对应签收 [api-auth](review-refactor-acceptance.md#机器鉴权多-token-与授权范围)。

1. 为全局及 workspace 的多 key 建 ID→定长摘要索引，绑定 principal、scope、有效期与目标。
2. 接认证、精确 workspace/repo 绑定、共享限流和当前授权复查。
3. 测试双副本轮换、重复 header、管理 token、repo 越权和大量无效 key。

#### 动态 workspace 与具体项目绑定

实施批次 [B01](#b01)、[B02](#b02)。对应签收 [api-binding](review-refactor-acceptance.md#动态-workspace-与具体项目绑定)。

1. 复用 routing-resolver 将定义、trigger、repo_ref 匹配到唯一 binding。
2. 将实际 project key 写入授权检查、持久身份及后续源解析。
3. 同一动态定义接两库，验证 repo_refs、歧义和请求重放。

#### Git commit、分支、tag 与比较

实施批次 [B02](#b02)、[B03](#b03)。对应签收 [git-target](review-refactor-acceptance.md#git-commit分支tag-与比较)。

1. 先按 40/64 位仓库格式校验 commit 和授权 ref 可达性。
2. 精确解析 branch/tag，保存单提交、direct 或 merge_base 对应的两端和有效 diff base。
3. 用真实 Git 验 root、merge、同名 ref 和分支移动，并覆盖四种 Git 宿主映射。

#### SVN revision 与分支别名

实施批次 [B02](#b02)、[B03](#b03)。对应签收 [svn-target](review-refactor-acceptance.md#svn-revision-与分支别名)。

1. 在授权 UUID/路径解析规范 revision。
2. 将受管别名固定为路径、peg 与最近可见改动 revision，按 scope 生成相邻版本差异。
3. 用本地 svnserve 造 r1、异路径提交、copy/rename 和删除。

#### P4 changelist、depot 与 stream

实施批次 [B02](#b02)、[B03](#b03)。对应签收 [p4-target](review-refactor-acceptance.md#p4-changelistdepot-与-stream)。

1. 将 changelist 或 branch 别名解析为已提交 CL 和授权 view 的交集。
2. 保存实际 depot 文件版本，处理删除、跨 depot、非连续 CL。
3. 用专用 p4d 运行 submitted/pending/shelved 以及 stream 前移用例。

#### 幂等、执行窗口与发布恢复

实施批次 [B03](#b03)。对应签收 [api-recovery](review-refactor-acceptance.md#幂等执行窗口与发布恢复)。

1. 双库迁移建立唯一键，事务提交固定目标及可恢复执行标记后才应答。
2. 以租约和 fence 领取，恢复时复查授权/收据，连接执行窗口和保留策略。
3. 在预占、事务提交、发布前后停进程，用旧新 worker、同键异体和异键同目标重试。

### 代码搜索、管理报表与指标导出

#### tgrep 索引命中与 miss

实施批次 [O01](#o01)。对应签收 [tgrep-snapshot](review-refactor-acceptance.md#tgrep-索引命中与-miss)。

1. 在 prepare 的实际查找处分 hit/miss/error，查前绕过另计。
2. 构建、等待和清理用独立事件，统一落库去重。
3. 用冷、热、过期、停用和并发 prepare 核分子分母。

#### 搜索匹配、计划、耗时与退化

实施批次 [O01](#o01)。对应签收 [tgrep-query](review-refactor-acceptance.md#搜索匹配计划耗时与退化)。

1. 在 executeTgrepSearch 终结处赋 query_id。采真实计划、候选数、结果/截断和耗时。
2. 分别累计 indexed/scan/mixed/unknown，记录样本覆盖、错误、p50/p95、实际 fallback。
3. 对同一索引开关采样，比较返回文本、执行次数和直方图。

#### 索引容量、租约与清理

实施批次 [O01](#o01)。对应签收 [tgrep-capacity](review-refactor-acceptance.md#索引容量租约与清理)。

1. 按受管卷和缓存根盘点 checkout、索引、元数据和残留。
2. 按文件身份处理硬链接、真实复制与多副本共享根，保留最后成功时间。
3. 对已知文件布局持租约、清理、重启再盘点，核存储单位。

#### 管理面板的代码搜索视图

实施批次 [O03](#o03)。对应签收 [search-panel](review-refactor-acceptance.md#管理面板的代码搜索视图)。

1. 为 stats/search 接入 UTC 窗口与 scope 查询。
2. 分别展示命中/miss、匹配、计划覆盖、错误/延迟和磁盘字节，支持 workspace 切换。
3. 向两个 workspace 注入已知不同事件，和 SQL 以及浏览器读数核对。

#### 管理面板的选路质量视图

实施批次 [O02](#o02)、[O03](#o03)。对应签收 [routing-panel](review-refactor-acceptance.md#管理面板的选路质量视图)。

1. 接入 stats/routing 和授权决策明细。
2. 并列展示自动参考误判、机器验证差异、区间、未知、费用与版本。
3. 从全局钻取两 workspace，查看初判/初派/最终链及回判证据。

#### Prometheus 指标与抓取配置

实施批次 [O03](#o03)。对应签收 [prometheus](review-refactor-acceptance.md#prometheus-指标与抓取配置)。

1. 在既有 /metrics 注册可选指标族，区分 counter、histogram 及可订正 gauge。
2. 从文件与控制台编辑开关、workspace 标签和 allowlist，单逻辑发布者输出。
3. 真实 scrape 并检查序列、标签基数、单位和切主后的数量。

#### OTLP Metrics 与控制台导出设置

实施批次 [O03](#o03)。对应签收 [otlp](review-refactor-acceptance.md#otlp-metrics-与控制台导出设置)。

1. 将同一指标快照接入 metrics exporter。配置 endpoint、认证、指标族、周期和维度。
2. 接文件/DB 热更新，轮换端点及凭据，有界退避，显示最近成功/失败。
3. 用本地 Collector 验正常接收、401/429、断线、重启和恢复。

### 运行时、插件与网络搜索

#### Pi 核心会话与隔离执行

实施批次 [A01](#a01)、[A03](#a03)。对应签收 [pi-session](review-refactor-acceptance.md#pi-核心会话与隔离执行)。

1. 把锁版 SDK 装入受管 worker，固定 source、权限、工具集及模型组。
2. 连接工具流、图片/推理能力、steer、follow-up、切模型、取消与 settled。
3. 在 native 和显式隔离后端核对事件序列、工具结果和进程清理。

#### 会话分支、恢复与交互模式

实施批次 [A03](#a03)。对应签收 [pi-resume](review-refactor-acceptance.md#会话分支恢复与交互模式)。

1. 持久化会话树、active leaf、pending、工具回执和已提交序号。
2. 用 `aicr session tree --session-file <path> --session-leaf <id>` 读取已提交节点。用 `aicr session fork --from-leaf <id>` 复制指定分支，同时填写会话文件、已提交叶节点、目标目录、workspace、仓库及固定 revision。将返回的文件与叶 ID 交给 `aicr review --dry-run`，同一 workspace、仓库和固定 revision 才能续审。分支摘要及交互/print/JSON/RPC 会话控制按对应入口补验。
3. 跨进程恢复两个分支，并用 P4 验无人值守模式下的 UI 请求。

#### Pi 插件兼容、安装与首轮上下文

实施批次 [A01](#a01)、[A05](#a05)。对应签收 [pi-packages](review-refactor-acceptance.md#pi-插件兼容安装与首轮上下文)。

1. 锁定 npm/Git/受信本地包并核验 peer 与资源。用原生 loader 装载 extensions/skills/templates/themes。
2. 按授权阶段激活，旧 run 固定旧 lock。对照同输入无插件/默认/按需的首请求。
3. 用未改上游包测试工具/命令、标志、扩展事件、provider、重名与禁用。

#### Pi 官方商店与制品安装

实施批次 [A02](#a02)、[A05](#a05)。对应签收 [pi-gallery](review-refactor-acceptance.md#pi-官方商店与制品安装)。

1. 在 server 实现官方目录搜索、分页、详情缓存及标明来源的 npm 回退。
2. Admin 选择全局或 workspace 添加包，经配置发布触发独立包管理进程校验并产出精确 lock。
3. 用真包确认无需重建镜像，关闭 registry 后已准备的 worker 仍可加载；页面改版保留上次成功结果。

#### 全局与 workspace 插件合并

实施批次 [A02](#a02)、[A05](#a05)。对应签收 [plugin-overrides](review-refactor-acceptance.md#全局与-workspace-插件合并)。

1. 在 core 编译器先合并同层 YAML/DB，再按规范身份合并内置、全局、defaults 和实例声明。
2. 将版本所有者、激活状态、资源和硬权限分别计算，在 Admin 预览变化范围与有效版本。
3. 重放专题的工作区示例，检查 workspace 专属包、冻结、停用、继承恢复、并发配置和运行中旧 lock。

#### 自动更新与失败冷却

实施批次 [A02](#a02)、[A05](#a05)。对应签收 [plugin-updates](review-refactor-acceptance.md#自动更新与失败冷却)。

1. 建立持久查询/候选作业、预算、租约及 fence，按所有者和包身份去重。
2. 后台按范围查新，冷却到期仅领取一次；验证成功后 CAS 切换，记录 last good、失败与下次时间。
3. 用双副本和假时钟验证成功、503、429、更换配置、丢租、候选耗尽、新候选及手动幂等重试。

#### pi-mcp-adapter 与评审 MCP

实施批次 [A05](#a05)。对应签收 [pi-mcp](review-refactor-acceptance.md#pi-mcp-adapter-与评审-mcp)。

1. 让插件连接 run 专属 AICR server，从注册表发现有效工具。
2. 复用 collector 和宿主取源 follow-up，并接结构化 report/summary/skip。
3. 真包模拟 pending、断连、恢复与重复 call ID。

#### pi-web-access 的 provider、密钥与回退

实施批次 [A02](#a02)、[A05](#a05)。对应签收 [web-search](review-refactor-acceptance.md#pi-web-access-的-provider密钥与回退)。

1. 按锁版维护插件后端与 AICR provider/凭据映射。全局及 workspace 选择顺序和排除项。
2. 每个 run 绑定宿主端点和凭据，worker 仅接收顺序和内部占位。SearXNG 更换端点时中止旧凭据继承，文件 workspace 通过格式 4 编辑端点及凭据。
3. 用两个录制接收器验证 429 回退、空 allowlist、轮换和跨 scope 路由。执行 `builtin-search.test.ts`、`config-compiler.test.ts` 和浏览器的 SearXNG 用例。

#### pi-subagents 的委派、预算与清理

实施批次 [A05](#a05)。对应签收 [pi-subagents](review-refactor-acceptance.md#pi-subagents-的委派预算与清理)。

1. 按复杂/长任务阶段激活，固定父 scope、包、权限及预算。
2. 通过受管 runner 启动前台和后台子任务，结果只回父任务。
3. 真实触发一次委派，分别验证限额、取消、重启及共享配额。

#### 按需代码导航插件 pi-lens

实施批次 [A01](#a01)、[A05](#a05)。对应签收 [pi-lens](review-refactor-acceptance.md#按需代码导航插件-pi-lens)。

1. 使用 `@aicr/agents` 锁定的 `pi-lens`，在全局或 workspace 显式启用。分层接通后再将作用域限定为复杂档。
2. 由 `builtin-lens-snapshot.ts` 从固定 Git 提交的已物化变更文件生成只读副本。只投影 `aicr_read_structure`，工具通过 SDK 调用上游符号及包围块读取。
3. 运行 `review-orchestrator.test.ts` 中的 `pinned model, VCS and report tools (lens)`。断网 Podman 用固定源码复测，核对工具清单、固定 revision、两个读取模式、写调用和越界拒绝。

### 模型、评审策略与统计

#### 各模型 provider 与国内平台预设

实施批次 [A04](#a04)。对应签收 [providers](review-refactor-acceptance.md#各模型-provider-与国内平台预设)。

1. 从 enriched ModelSpec 逐 kind 映射到受控传输，保留认证、协议和参数。
2. 在 preset 实表逐行核对，双协议分别试。插件内模型请求也经过同一出口。
3. 逐项比对真实或受控端点收到的地址、授权类型、工具续轮及用量。

#### 请求、token、费用与预算对账

实施批次 [A04](#a04)。对应签收 [usage](review-refactor-acceptance.md#请求token费用与预算对账)。

1. 为真实发送登记 callId、attempt、phase 和价格快照。
2. 归一化普通/缓存/推理 token 和未知用量，原子预留共享预算。
3. 从录制端对账流式预览、最终结果、父子任务、数据库、日报和管理页。

#### 全局与 workspace 双阈值压缩

实施批次 [A02](#a02)、[A05](#a05)。对应签收 [compaction](review-refactor-acceptance.md#全局与-workspace-双阈值压缩)。

1. 分别解析绝对 token、模型窗口 W 及百分比 P，逐层继承。
2. 每次发送按 min(A,W,floor(W×P/100)) 比较完整输入，另外检查输出余量。
3. 在等号两侧及切模型、pending、429、超大工具响应时复测会话和报告。

#### 快速分类、简繁评审与 model_chain

实施批次 [A06](#a06)。对应签收 [review-routing](review-refactor-acceptance.md#快速分类简繁评审与-model_chain)。

1. 基于准备后的净变更选有界分类输入。宿主发现高风险、证据缺失或必须用复杂档时直接选路。需要模型判断时用低成本链，对照可用高能力分类链。
2. 按 classifier/simple/complex 命名组、风险守卫和失败原因派发，记录初判与初派。
3. 比较纯文案、单行权限/结算、跨模块、截断及禁用。固定输入做四组评估。

#### 长程任务分类、检查点与恢复

实施批次 [A06](#a06)。对应签收 [long-tasks](review-refactor-acceptance.md#长程任务分类检查点与恢复)。

1. 登录 Admin。在 `review.routing.long_task` 启用路由并选择三个非空 `llm.model_chain` 组。文件 workspace 可通过 **Config → Workspaces → View → Workspace review routing** 发布或清除覆盖。也可用全局配置页或 YAML 设置同一字段。
2. 先通过 HTTP v1 在目标 workspace 接受一个普通固定评审，保存请求 ID。先完成配置部署，让该评审和待提交长任务使用同一 generation。
3. 用 Admin 会话向 `POST /api/admin/review-long-tasks` 提交 `operation_id`、`workspace_id`、`source_request_id`、`objective`、`budget_micros`、`timeout_seconds` 和 `steps`。每步有唯一 `id`、`instruction`、`success_criteria`。重复请求使用原操作 ID 和原内容。响应提供独立的 `task_id` 与 `run_id`。
4. 用 `GET /api/admin/review-long-tasks/{task_id}?workspace_id=…` 查看档位、模型组、已提交步骤、剩余预算和实际账本。用 `POST /api/admin/review-long-tasks/{task_id}/cancel?workspace_id=…` 取消。
5. 用 SQLite 文件配置、PostgreSQL 数据库配置各重启一次执行进程。准备两步任务，等第一步提交且第二步已发请求，再停止旧进程。新进程从原固定 revision 继续。核对迁移 029、固定快照留存、已发送请求、确认的 tokens、旧持有人拒绝和取消回执。最后验证历史清理保留活跃任务并删除已结束且到期的任务记录。

#### 内置提示词、skills 与工具权限

扩展上一节的顺序长任务时，从[编排实现顺序](builtin-agent-whitepaper.md#分批实现与回滚)选择批次。v2 使用独立准入格式与根表；迁移 029 的旧 worker 可继续消费原有任务。现行分类器、步骤模板与新规划器的消息层级见[阶段装配](builtin-agent-whitepaper.md#规划器系统提示词与-mcp)。

实施批次 [A05](#a05)、[A06](#a06)。对应签收 [prompts](review-refactor-acceptance.md#内置提示词skills-与工具权限)。

1. 按角色拆 classifier、reviewer、子任务及摘要模板，保留受保护层。
2. 经 prompt-manager 叠命名 base/extra 和已授权仓库 skill，固定 generation 与工具清单。
3. 对缺陷、无发现、恶意 diff、pending 及长任务查看实际模型请求和 collector。

#### 复杂档全量回判与简单档随机复评

实施批次 [O02](#o02)。对应签收 [route-assessment](review-refactor-acceptance.md#复杂档全量回判与简单档随机复评)。

1. 在初派前持久化分层抽签和入样概率。复杂档同一正式响应附回判。
2. 抽中的简单档用固定复杂链异步只读复评。可开小比例反向简单链对照与独立复判。
3. 核对缺回判、预算归零、弃判、自然升级和重启。按源记录额外费用。

#### 误派、漏派与全局/workspace 统计

实施批次 [O02](#o02)、[O03](#o03)。对应签收 [route-rates](review-refactor-acceptance.md#误派漏派与全局workspace-统计)。

1. 先按各层任务总数、抽中数和有效数估四格，再跨 workspace 求比率。
2. 单列有效样本量、区间、弃判、缺覆盖上下界、校准来源及水位。
3. 用同一批定值事件重算 SQL/API/面板/导出。

#### 免人工盲评的校准与质量放行

实施批次 [O02](#o02)、[A07](#a07)。对应签收 [route-quality](review-refactor-acceptance.md#免人工盲评的校准与质量放行)。

1. 从已知机制样例和 expectedProblems 构造可执行成功条件。
2. 从真实内置 worker 对相同留出集跑全简单、全复杂、两种分类路由。固定版本和成本。
3. 比较证实的问题、回判分歧、两档费用与时延，记录自动校准结果。

### 既有链路与发行

#### 既有 webhook、trigger、排程与 CLI

实施批次 [A03](#a03)、[B03](#b03)、[A07](#a07)。对应签收 [entrypoints](review-refactor-acceptance.md#既有-webhooktrigger排程与-cli)。

1. 让 CLI dry-run、既有 webhook/P4/SVN trigger、已封存批次及新 API 共用执行器。
2. 保留现有准入、workspace 匹配、去重、合并、延期及执行窗口。
3. 用同一固定变更从每类入口触发，另发重复通知和窗口外工作。

#### 固定源取证、文件过滤与续审

实施批次 [A03](#a03)、[A05](#a05)、[A06](#a06)。对应签收 [context-fetch](review-refactor-acceptance.md#固定源取证文件过滤与续审)。

1. 沿用 review preparation 的过滤、净 diff 和预算，绑定主源与获准的辅助仓库。
2. 将 search/fetch/blame 的 pending 和已得源码送回同一任务。敏感数据沿用 scrubber。
3. 测试改动跨文件、未授权辅助源、删除文件、断源、密钥哨兵及续审次数耗尽。

#### 正式报告、去重与已有工单

实施批次 [A03](#a03)、[B03](#b03)、[A07](#a07)。对应签收 [review-publication](review-refactor-acceptance.md#正式报告去重与已有工单)。

1. 将内置结果接回现有 collector、模板和正式 publisher。
2. 沿用已有发现指纹、聚合、收据和复核路径。隔离影子及 dry-run。
3. 用临时 VCS 接收目标复测重复发现、后续部分修复/再次报告及发送中断。

#### 既有 Runs/Live、取消与重评

实施批次 [A03](#a03)、[A04](#a04)、[A07](#a07)。对应签收 [run-controls](review-refactor-acceptance.md#既有-runslive取消与重评)。

1. 将内置会话的阶段、用量和任务结果接回 live-runs 及现有 run 记录。
2. 将取消操作传给 worker/子进程。已授权的管理端重评按历史事件重建工作范围。
3. 从管理页取消运行中任务、刷新状态并重评可恢复的历史变更。

#### 外部 Agent 退役、历史兼容与回滚

实施批次 [A07](#a07)、[A08](#a08)。对应签收 [agent-retirement](review-refactor-acceptance.md#外部-agent-退役历史兼容与回滚)。

1. 清点七类外部 CLI 和 native-llm 的选择/启动、镜像、部署示例和 UI。
2. 转换旧配置，排空或受控恢复旧队列，保留历史报告读取。清除运行时外部依赖。
3. 在干净镜像从各入口执行并在临时部署回滚、再切回。

#### 最终更新模型离线缓存

实施批次 [A09](#a09)。对应签收 [offline-catalog](review-refactor-acceptance.md#最终更新模型离线缓存)。

1. 最后运行仓库 refresh-model-catalog.mjs 并记录旧/新摘要、来源和条目数。
2. 从刷新文件重建包和镜像，用空缓存及已有缓存引导服务。
3. 禁止目录联网，核对实际三档模型的元数据、价格、压缩阈值及 override。

#### 双语说明、示例、AI 指引与最终门禁

实施批次 [A08](#a08)、[A09](#a09)。对应签收 [release-docs](review-refactor-acceptance.md#双语说明示例ai-指引与最终门禁)。

1. 按实际新增/迁移的行为同步中英文站点、example、prompt、skills、部署及路线图。
2. 将配置样例通过真实 loader 并固定候选制品标识，整理所有产品验收记录。
3. 跑适用基线、浏览器、文档站及双库迁移测试。对失败/跳过逐项登记。

## Agent、配置与模型

### A01

**SDK 与插件探针。** 从 `packages/agents/package.json`、`packages/agents/src/pi.ts`、`packages/agents/src/runtime-bundle.ts` 和[锁版来源](sources/builtin-agent.md)开始。在临时工作区用 AICR 最终采用的 Node 版本、模块格式和安装布局做以下试验。[Pi 能力矩阵 P1–P5](builtin-agent-runtime.md#pi-能力矩阵)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A01.1 | 将 SDK、四个包的版本、peer 约束、运行资源和许可列入构建清单。探针用隔离的 HOME、只读 Git fixture、录制模型端点和随包的 Node 入口启动。 | 从干净安装产物解析每个模块，保存实际路径、版本和进程树。移走开发机配置、断开包注册表仍能启动。遇到 peer 冲突先修锁定组合并重跑。 |
| A01.2 | 用 SDK 建会话；录制端发一次工具请求和会话结束时的响应。逐一载入原生扩展及四个真包，监听启动、工具和关闭事件。单独试子任务的前台及后台路径。 | 工具结果回到同一会话；能定位哪个包启动了哪个进程。把依赖外部 CLI、依赖 TUI 或需要运行期安装的具体路径登记到 A03/A05。需保留的能力有待补项时保持迁移入口。 |
| A01.3 | 对同一模型、prompt、revision 截取无插件、默认插件、复杂按需插件的首个请求。用相同 tokenizer 计工具和说明开销；记录估算方法及端点实报。 | 分类阶段插件增量为 0；试点默认增量目标 ≤1,024 tokens。保存受保护提示和工具名列表。多出的常驻 schema 按包定位并缩小暴露面。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/agents/test/index.test.ts`。按[探针说明](../../packages/agents/probes/pi/README.md)进行独立锁版安装与真实 SDK 验证，将结果补入[A01 实测](sources/builtin-agent.md#a01-探针实测)。完整 P1–P5 在 A03/A05/A07 复验。

### A02

**配置从文件和控制台进入同一个消费者。** 按[双来源配置契约 D1–D3](review-managed-config.md#文件控制台与数据库)列出字段，并按功能分批接入。先做薄切片，可选 `agent.context_compaction.threshold_percent`。

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A02.1 | 从 `packages/core/src/config.ts` 加入类型、默认值、数值边界和模型组引用。沿 config-source、config-components、config-ui-spec 注册同一字段的所有权、表单与 preview。逐字段写明消费者及对应 A/B/O 编号。 | 文件和 API 同值有相同有效配置；负预算、未知组和超范围阈值均在加载或预览指出字段。已有配置继续可读。 |
| A02.2 | 在全局、workspace defaults、文件拥有的 instance 各设不同值，以新 `formatVersion` 通过 config-api 发布限定字段的数据库覆盖并保持既有快照哈希兼容；接入 `bootstrap.ts` 无头 `needsStore`。逐叶合并，保留 false、空数组和 unset 的语义。 | SQLite、PostgreSQL 与 Redis ConfigStore 各做发布、冷重启、清除覆盖和手改 YAML（不阻断启动）；读回来源及有效值，未覆盖叶取新文件值。并发提交旧 revision 可见冲突。 |
| A02.3 | 接入凭据封存、目标域检查和管理页掩码。保留 generation 到运行期；给两个 workspace 配不同测试 key，并让一个旧任务跨越配置发布。 | 从 admin API、审计、日志、worker env 白名单及本地接收端核对。轮换后只有获授权目标得到对应 key；明确撤权按当前授权复查。记录 key 的测试 ID 即可。 |
| A02.4 | 扩展到模型链、prompt/skills、插件、网络搜索、压缩、路由评估、触发 token/分支别名、tgrep 和导出配置。每项先验保存与恢复，再在其主责批次补实际消费。 | 每项有 file-only、DB-only、二者并存、unset、重启和消费证据。控制台显示与实际请求不符时沿 generation → bootstrap → 最终消费者定位。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/core/test/config-source.test.ts packages/core/test/config-secret-sealing.test.ts packages/server/test/config-api.test.ts packages/server/test/runtime-generation.test.ts`。浏览器走 `tests/browser/config-ui.spec.ts`。登记暂缺消费者的字段，D1–D3 在相应功能落地后关闭。

### A03

**SDK worker、会话与恢复。** 从 `packages/agents/src/factory.ts`、`packages/sandbox/src/factory.ts`、`packages/server/src/review-orchestrator.ts` 和 MCP collector 接入。[进程与持久状态](builtin-agent-runtime.md#进程与持久状态)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A03.1 | 迁移期加显式 builtin 选择，登记 `ALLOWED_COMMANDS`，宿主在所选 sandbox 中通过非 TTY 双向帧化 stdio 或受管 socket 启动随包 worker（保留 WASM 资产、隔离 `JITI_CACHE`、`k8s_pod`/`firecracker` 通道 preflight fail-closed）。先打通一条 start → event → settled 往返，控制帧和日志分流。 | CLI 和 webhook 各完成一个工具往返（覆盖同轮宿主直返取证与 pending 续审）。坏协议版本在模型调用前失败；强制容器启动失败时记录该错误且不降级。 |
| A03.2 | 将 SDK 流事件映射成有序帧；订阅后再 prompt。接 steer、follow-up、切模型、abort 和多模态能力。接原生交互/print/JSON/RPC 入口，共用会话控制及权限。 | 验两工具并发、事件顺序、需要 UI 的插件在有/无 UI 两种模式、文本及图片能力差异。单轮结束、日志中的 summary 均不会直接发布。 |
| A03.3 | 将 active leaf、固定源、pending、输出收据、fence 和最后序号持久化；恢复时先领新 fence，重绑会话及 collector。实现分支、fork、导入及子进程清理。 | 在 进入 pending 后或提交任务结果前分别停 worker，换进程恢复。只读请求可补取，已提交结果只出现一次；取消后无存活子进程或悬挂快照租约。旧 fence 写入失败。 |

机器 API 的补审检查点使用 `packages/server/src/builtin-review-session.ts` 和迁移 024。
先运行 `packages/server/test/builtin-review-session.test.ts`，同时提供专用 PG 测试端点，验证新租约、
旧租约拒写、配置绑定和密钥轮换。实际接管测试让回环模型停在第二次请求中间，结束首个服务进程，
再启动另一个工作目录下的服务。核对请求 ID、固定版本、上一叶、独立模型调用账本和最终用量，
再补启用正式发布的同类场景。Dry run 的外部写入应为零。

定向入口 `node node_modules/vitest/vitest.mjs run packages/sandbox/test/native.test.ts packages/sandbox/test/docker.test.ts packages/server/test/review-orchestrator.test.ts packages/mcp-output/test/collector.test.ts`。保存 session 事件序列、两次 fence 与最终收据；另从实际隔离后端运行一次。

### A04

**Provider 协议与请求对账。** 从 `packages/llm/src/gateway.ts`、`packages/llm/src/provider-presets.ts`、`packages/server/src/live-runs.ts` 到 store rollups。以[U1–U4](builtin-agent-runtime.md#provider-与用量)为口径。

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A04.1 | 建 run 授权的模型发送入口，固定 enriched ModelSpec、协议、endpoint、参数、配额和唯一重试所有者。按设计表逐 kind 连本地协议端点。 | 每个 kind 均捕获并核对实际目标、鉴权类型、工具分片及结果续轮。有两种协议的预设分别跑；缺授权、过期或显式不支持时给出可定位失败。 |
| A04.2 | 每次真实发送分配 callId，记录预算预留、attempt、响应和请求的最终结果。归一化 cache read/write、reasoning、缺失 usage 与价格快照。让 worker、插件、子任务、压缩均走此入口。 | 端点分别回成功、429、断流及成功缺 usage；检查发送、有效请求、未知费用和未发送取消。用同一受限预算并发两个子调用，已预留额度不被重复使用。 |
| A04.3 | 流式预览按 callId 覆盖，最终按 callId 去重写入；从同一批调用派生 run.json、store、日报和面板。在本地进程中断后重放结束时的收据。 | U4 录制端实际收到 6 次、其中有效完成 5 次；两次读取结束时的收据仍是 6/5。按模型和 phase 的各项等于去重后的总数，跨日、切 provider、父子合计均能对账。 |
| A04.4 | 为八种 kind 和国内预设列协议回放、真实账户或本地实际服务两栏。对应用量 fixture 后，再跑预算内的真实工具往返。 | 每栏给具体模型/协议、结果、用量来源和环境。缺服务身份的 kind 留待验收，其他 kind 继续，不用成功的通用 HTTP 回放代替实际云身份。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/llm/test/gateway.test.ts packages/llm/test/provider-presets.test.ts packages/server/test/live-runs.test.ts packages/store/test/rollups.test.ts`。已有付费 live 入口为 `packages/llm/test/providers-live.test.ts`；按[本地服务指南](../testing-services.md)启用已有适用项并补缺项。

内置宿主路径的增量验证同时运行 `packages/server/test/builtin-agent-process.test.ts` 和
`packages/store/test/review-model-requests.test.ts`。设置专用 `AICR_PG_TEST_URL` 以覆盖 PG 迁移和跨连接读取。
用签名回环评审同时核对正式发布次数、模型请求收据及现有汇总；该场景有 1 次分类和 3 次内置调用，
业务库账本应保留 3 条内置模型收据。当前阶段分类用量仍通过既有方式进入 4 次的总计。

### A05

**插件、网络搜索与会话压缩。** 输入为 A01 的包清单、A03 的 worker 和 A04 的模型出口。[插件及压缩](builtin-agent-runtime.md) · [搜索 W1–W3](review-managed-config.md#pi-web-access-的-provider-与-key)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A05.1 | 预装包在镜像构建时准备，新增包由独立管理进程准备并验证完整性及资源，运行期按 manifest、阶段和 workspace 授权激活。用 pi-mcp-adapter 连接现有 AICR registry，保持 run 私有 collector；禁用重复工具注册。 | 真包完成发现 → search/fetch → pending → follow-up → report + summary 或 skip。禁用/版本冲突/旧 lock 恢复均有结果，调用 ID 重放无重复发现。 |
| A05.2 | 给 pi-web-access 投影有效 provider、顺序、allowlist、安全开关（关闭 `useCurrentModel`/cookies/自动开浏览器/克隆/音视频/非受管远程摘要）与 run 专属凭据；在两 workspace 的本地接收端验证。对 pi-subagents 接受管 runner、权限及预算；显式复杂任务才启用 pi-lens 并关闭 `ast_grep_replace`。 | 关闭搜索时收到 0 次；轮换后新旧 run 的实际请求可区分。子任务取消后退出且仅父任务发布；pi-lens 在固定 revision 返回符号位置且写工具被拒。重新测首请求开销。 |
| A05.3 | 做纯函数算阈值，再接到每次模型发送前，以完整输入与预留量计算，单会话同时最多一次压缩；切模型重算当前窗口。 | 默认 W=131072/262144/1048576 时 T=98304/196608/262144。用可控 token 数在 T−1/T/T+1 验证，另测 I+R 提前保护、取整、无窗口与 auto=false。 |
| A05.4 | 摘要保存带行号的证据、pending 工具/回执、固定源和剩余任务，压缩失败按 C3 有界恢复。恢复旧 generation，再从两个 workspace 各发一次。 | 429、巨型工具结果、链内缩窗均不会丢掉缺陷或重复发布；比较压缩前后相同 fixture 的结构化结果。摘要模型调用能在 U3 单独对账。 |
| A05.5 | 参照[商店与安装来源](pi-plugin-store.md#商店与安装来源)接 server catalog、Admin 包选择及隔离的制品准备器；持久化期望与活动版本。 | G1；官方目录和本地 registry 分别录取，模拟详情改版、无网、错误摘要，既有活动集仍可用。 |
| A05.6 | 在 config-source/compiler、config-ui-spec、config-api、runtime generation 接入每层 packages/plugins。详情、preview 和 worker 共用相同 resolver。 | G2；两库分别从文件/面板加入实例专属包，验证冻结、移除、冲突、旧 run 恢复，核对作用域/制品/工具清单。 |
| A05.7 | 在双库建更新状态、租约和条件写；后台调度接 Admin 立即检查、重试、停止及回滚操作。 | G3；持久假时钟跨重启，按专题断言真实安装次数，检查同时领取、共享制品、失去 fence 及配置更新期间的 CAS。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/agents/test/literal-credentials.test.ts packages/mcp-output/test/server-stdio.test.ts packages/server/test/runtime-generation.test.ts packages/llm/test/compression.test.ts`。现有 diff 压缩测试继续运行，另需对 SDK **会话**压缩的真实调用与恢复加断言。

当前补充回归入口为 `config-pi-packages.test.ts`、`pi-package-artifact.test.ts`、
`pi-package-updates.test.ts`、`builtin-pi-packages.test.ts` 与
`review-orchestrator.test.ts` 中的 Pi 真包夹具。先核对三层版本策略，然后用真实 npm
检查传递依赖、坏摘要和禁用脚本，再用 SQLite 两个独立连接和假时钟核对尝试时间。
最后分别启动有、无私有插件的断网 worker，核对首轮工具集合和回传的 tool result。
目录、管理页或制品准备成功都不能替代最后一步。浏览器的安装状态指制品已准备，
实际装载还取决于运行时及该次任务的包锁。

### A06

**选路、提示词与长任务。** 从 `packages/core/src/review-preparation.ts`、`packages/core/src/prompt-manager.ts`、`packages/server/src/bootstrap.ts` 和 orchestrator 开始。[选路 R1–R6](builtin-agent-routing.md#验收与放行)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A06.1 | 在固定 revision、过滤净 diff 后构造有界分类输入，先检查宿主复杂档条件，再对剩余输入做模型分类并严格解析 tier/signals。将分类器、简单、复杂组经固定 generation 解析，禁用时走原主链。 | 纯文字和单行权限变更进不同链。宿主直接判为复杂档时分类账本无新增请求。malformed、超时、文本内指令等按 R1/R2 处理。分类 prompt 可见工具数为 0。 |
| A06.2 | 在派发前写唯一 decision_id、分类原档及守卫后的初派档；升级时在同一逻辑决策下追加有序事件并交给复杂链，保留原证据。 | 用并发投递、重启和 simple → complex 分别测试。旧步骤分类只一次，升级最多一次，follow-up 和切 provider 不增加决策母数，正式结果只发布一份。 |
| A06.3 | 接 classifier/reviewer/长任务/摘要四种模板，固定受保护层与可见工具；暴露取证、记录发现和提交结果的工具，模型选择保留在宿主。 | 在合成缺陷、无缺陷、pending 三例检查实际模型请求和 collector。分别得到可核对行号与 summary、合规 skip、补取后继续。命名 prompt 更新只影响相应 generation。 |
| A06.4 | 长任务保存 task、step、成功条件、固定源、当前链、预算、fence 与已完成记录。第一步前分类，后续按独立工作单元记录并复用已有决策。 | 对只读多批核验及跨模块状态任务分别演练；在步骤结束前后重启或取消。已提交步骤不重做，有副作用的未知结果保留未知。固定四组质量对照移交 A07。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/server/test/review-task-classifier.test.ts packages/server/test/config-e2e-publish-review.test.ts packages/server/test/review-orchestrator.test.ts packages/store/test/review-route-decisions.test.ts`。按仓库基线设置 `AICR_PG_TEST_URL`，核对两种业务库竞争升级的结果。保留初派、最终模型、取证位置、用量和正式发布接收记录，作为 O02 的输入证据。

## 外部触发 API

### B01

**HTTP 身份及绑定。** 从 `packages/server/src/index.ts`、`packages/server/src/auth.ts`、`packages/server/src/routing-resolver.ts` 和配置发布入口开始。[身份与轮换](review-trigger-api.md#身份轮换与成本)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| B01.1 | 实现 v1 POST/GET 参数、请求大小、错误体和默认关闭。区分服务身份与 admin/webhook 身份。先用录制的下游 handler 验证鉴权顺序。 | 无凭据/过期为 401，缺操作 scope 为 403，不可见资源为 404；错误身份导致 VCS、模型调用数均为 0。B03 持久接受完成前不可返回成功接受。 |
| B01.2 | 加 `review_api` 的全局及 workspace 多 key。加载时编译有界 ID → 固定摘要索引，每次请求固定长度比较，输出 principal、scopes、允许目标。与 A02 接好封存及 generation 切换。 | 两个全局 key、两个 workspace key、跨域同名主体及无效 key 分别跑 POST/GET。轮换可续查自己的请求，撤权在两副本生效。记录 lookup 次数、脱敏日志和拒绝状态。 |
| B01.3 | 根据 URL 定义、配置及可选 source 解析实际 binding，收紧 repo 范围；校验未知字段与重复授权头。在取源前应用共享限流。 | 单源与一个定义匹配两库各测；无授权目标无法读取，超限返回可重试状态且取源次数不随重放增长。索引或限流后端不可用按契约拒绝。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/server/test/review-api.test.ts packages/server/test/node-serve.test.ts packages/server/test/auth.test.ts packages/server/test/admin-auth.test.ts packages/server/test/routing-admission.test.ts packages/server/test/config-api.test.ts`。`review-api.test.ts` 从实际 listener 验证 TLS 转发、重复 Authorization、分块超限、跨域拒绝及轮换。浏览器用例在 Advanced 和文件工作区验证凭据覆盖。继续补共享限流、双副本撤权和实际派发后的 T1/T2。

### B02

**将调用方目标固定成可重放的版本。** 从 `packages/vcs/src/contracts.ts` 及 Git/SVN/P4 adapter 开始。结果保存 source、授权范围、实际 base/head 和 diff 所需元数据。[目标 JSON 与范围](review-trigger-api.md#vcs-目标契约)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| B02.1 | Git 校验仓库格式和可达性，精确区分 commit、branch、tag 与 compare 的两种 mode。用临时仓库造 root、merge、同名 tag/branch 和不同目标的第二次提交。 | 记录 Git 真值及 adapter 实得的 OID、base、文件清单、净 diff。分支移动后，旧结果仍读原对象；SHA-1/SHA-256、无合法基线、不可达对象及四类 Git 宿主映射分别覆盖。 |
| B02.2 | SVN 按绑定的 UUID 及授权目录解析规范 revision 或已配置别名，保存 peg/operative revision。为 r1、另一目录提交、copy/rename、删除各造一例。 | 用同一仓库的 log/diff 独立核对数值与作用域。其他路径有 rN、本路径未变化的输入拒绝；移动分支不改变已固定请求。 |
| B02.3 | P4 以已提交 CL 和授权 view 相交，记录受影响文件的实际前后版本。创建非连续 CL、跨 depot、stream 映射及 pending/shelved 样本。 | 与真实服务的 describe/文件历史比对；只评授权子集。取不到既有固定目标报告 source_unavailable。非法类型/别名不进入模型。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/vcs/test/contracts.test.ts packages/vcs/test/git-review-target.test.ts packages/vcs/test/git.test.ts packages/vcs/test/svn-live-repo.test.ts packages/vcs/test/p4-live-batch-diff.test.ts`。`git-review-target.test.ts` 使用真实 Git 仓库及独立克隆验证固定目标。准备真实服务见[服务指南](../testing-services.md)和[基线环境变量](AGENTS.repository-baseline.md#real-service-test-endpoints)。B03 后对同一组版本再走一次 POST → 排队 → 移动分支 → GET。

实现 B02.3 的 stream 分支时，先用只读命令取目标 CL 的有序 `View` 和 `ChangeView`。用真实仓库的排除、导入、重映射样例核对双向路径映射，再与当次授权范围求交。解析自动标签得到可保存的固定导入版本，并在确认准入前写入执行目标。补取源码、归属与差异都从该目标解析并读取具体文件修订。解析或授权无法确认时沿用 `source_unavailable`。验证时在 202 之后修改 stream 排除项和导入标签，重启 worker 后核对文件和实际修订。[历史视图及导入标签探针](review-trigger-api.md#p4-stream-取源验证)

### B03

**持久接受、领取及发布恢复。** 从 `packages/store/src/sqlite-migrations.ts`、`packages/store/src/pg-migrations.ts`、`packages/core/src/review-event.ts`、`packages/server/src/runtime-queue.ts` 和现有 review pipeline 开始。[持久状态与 T6–T8](review-trigger-api.md#幂等与持久执行)

接线从 `packages/server/src/review-api-requests-http.ts` 和 `packages/server/src/review-api-worker.ts` 开始。启动扫描器前注册活跃快照查询，并把当前鉴权、固定取源和同一评审入口传入执行器。发布检查点和租约使用同一请求行的 fence。进程重启后用新连接、回环接收端和实际 side-effect 计数复验。[机器 API 验收记录](milestones/M43.md#已完成批次)

标准启动已经接收 Git、SVN 和 P4 请求。跨进程或跨副本继续验证 T6–T8 矩阵。管理端按请求 ID 或 run ID 取消。排队及分析中先保存取消结果，再中断执行，发布中先保存取消意图，并继续核对现有收据。[机器 API 的接线与边界](review-trigger-api.md#幂等与持久执行)

补 Git 跨主机对象留存时，先在独立工作目录复现分支强制移动。新 checkout 缺少旧对象时，验证已授权的完整 OID 可否直接取回。随后清理测试远端的旧对象，验证共享制品可恢复原 diff，或在制品缺失时返回取源暂不可用。保存增量 bundle 时须同时验证其 base 先决条件在恢复端可用。在远端清理后的窗口中重跑时，核对用量、收据和原请求的 base/head。隔离探针证据见 `build/logs/review-refactor-p4-stream/git-object-retention-probe.log`。

当前 Git 留存使用迁移 025。为 SQLite 和 PostgreSQL 分别运行 `packages/store/test/review-api-requests.test.ts`，
验证旧准入租约无法覆盖、新执行租约可以读取对应制品、不同 workspace 无法读取。
真实 Git 演练停止首进程后删除固定提交并回收对象，屏蔽后续取源，再启动不同工作目录的服务。
正式发布响应丢失时，从第三个进程查询保存的工单，核对只创建 1 条并且同键重发返回原请求和原 OID。

先在服务器入口实现以下接线顺序。

1. 从当前 generation 复核主体和仓库授权。复用请求准入的 workspace
   解析，在排队、开始取源和各发布通道前校验当前授予主体、源配置与目标作用域。
   同主体轮换到仍授予 `review:create` 的 key 时继续执行。用两副本分别验证
   撤销旧 key 后续跑、全部撤权后零取源和发布前撤权后零外发。
2. 让执行器从请求的快照加载业务配置，将 VCS 固定身份投影到
   `ReviewEvent`。验证发生同名分支移动、别名改指或 config 换代时，
   当前授权判定与 admission-time 固定源各自生效。应记录实际读到的
   版本、源码摘要、模型调用次数及发布接收器计数。
3. 使用既有 commit 执行窗口计算最早领取时间。排队由
   `deferQueuedExecution` 保存下次派发，已进 publishing 的请求独立续做收据确认。
   停止 listener 后停止新领取并等待 worker 退出，再释放存储和 generation。
   分别用 memory、SQLite、Redis 配置启动真实应用，验证关闭时的租约接管、
   保护活跃快照和清理已结束的任务记录。默认关闭配置仍应通过入口拒绝用例。
4. 通过实际 HTTPS 入口接入持久 handler，随后对同一固定目标创建
   两种幂等键，核对各自 request ID 和活动互斥。监控正式通道、回环
   模型端点和数据库三个计数，覆盖接受响应丢失、发布响应丢失、取消与重启。
   `dry_run` 结束后须能查到模型用量，所有正式通道均保持零写入。

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| B03.1 | 两库建立唯一幂等索引、预占/有界租约、固定目标、状态与扫描索引。先鉴权再比较规范化请求摘要；同一事务保存已接受记录及可恢复执行标记。 | 双连接并发同键；相同请求归同一资源，不同 body 得 409。分别在预占后、接受提交后、回复前终止进程；收到 202 的请求均能在新进程查回。 |
| B03.2 | 以 request_id 领取，续租并递增 fence；接 `needsStore`、三类队列后端、同一审查入口、执行窗口、`cancelApiReviewRequest`、`dry_run`、非 PR 通道静默跳过、发布收据、权限复查和预算。在每个阶段模拟旧 worker 迟到。 | 旧 fence 更新 0 行，执行停止；同一活跃目标被互斥调度。`dry_run` 外发为 0，发布未知进入 publication_unknown；已知收据复用。SQLite 与 PostgreSQL 各跑一次。 |
| B03.3 | 完成 GET、取消路由、Location、状态错误以及已结束任务的保留与清理；在隔离环境用指定发布接收器记录所有副作用。 | 从真实 HTTP 提交后轮询到任务结束，重发同键并 GET，另验取消与 `dry_run`。命中同一 request_id、固定目标和 run；正式收据、模型总账均不增加。断库/限流有 Retry-After，过期记录按契约返回。补齐 B01/B02 的端到端断言。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/store/test/schema.test.ts packages/store/test/pg-store.test.ts packages/store/test/store-migration-fixture.test.ts packages/server/test/review-orchestrator.test.ts`。将双进程故障注入及 v1 HTTP 流程写进永久回归并记录实际命令。

## 统计与管理面板

### O01

**tgrep 采集。** 从 `packages/server/src/tgrep-index.ts` 的 prepare/lease/清理及 `packages/mcp-output/src/search-code.ts` 的查询终结点开始。[指标与口径](review-observability.md#搜索指标)

管理页与 `/metrics` 读取同一组进程计数器。SQLite 和 PostgreSQL 通过迁移 020 持久化查找、构建、等待和受管查询，通过迁移 021 保存最新的每根盘点。对默认近 24 小时和指定 workspace 核对 `[from,to)` 边界、去重、分母、最近事件时间及清理范围。受管独立 MCP 的帧内容、租约到期和共享根归属按 O01.2–O01.3 复验。

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| O01.1 | 在真正查索引处记录 hit/miss/error/bypass，另记构建及等待。使用固定 revision、可控时钟和真实 tgrep，依次冷建、热查、过期重建、关闭。 | H=1、M=2、bypass=1，命中率 1/3；补构建失败和并发冷建，失败保留 miss，两次 prepare 只构建一次。 |
| O01.2 | 在查询唯一终结点记录结果、耗时、截断、可选计划；采样开启时以有界 `stderr` 缓冲区读取 `--stats`，MCP 帧带稳定 query_id。按现有输出限额剥离采样诊断，原查询只运行一次。 | 同一查询开关采样返回相同文本。索引上零匹配仍可 hit；`SIGKILL` 截断与无索引路径记 `plan=unknown`；模拟超时/取消和重复事件。 |
| O01.3 | 盘点 snapshot/checkout/索引/残留，按卷和文件身份去重。持久事件有唯一键，盘点有时间戳，页面读取最近有效采样。 | 真目录造硬链接、复制、持租约的旧代和权限失败；清理前后与磁盘独立计数比，报告物理或逻辑单位；两副本共享根总容量只计一份。 |

共享快照由同一业务库、namespace 和物理缓存根内的副本协调。租约键由盘点根标识、快照代号和随机读者标识组成，数据库用自己的时钟计时。持有时每两分钟续租一次，正常 teardown 后释放，进程失联最长保留一小时。SQLite 立即写事务和 PostgreSQL 事务级 advisory lock 分别串行化领取及清理。清理在锁内复核活跃读者和保留时间，只做同目录重命名，递归删除在锁外。领取后还要确认 ready 文件存在才交给评审。无法获得租约时本次评审退回普通搜索，清理器跳过没有可读根标识的旧目录。升级时共享同一物理缓存的副本均需装载新清理器及数据库迁移；旧缓存根在下次成功 prepare 时登记。

定向入口 `node node_modules/vitest/vitest.mjs run packages/server/test/tgrep-index.test.ts packages/mcp-output/test/search-code.test.ts`。记录镜像内 tgrep 版本、实际命令和采样覆盖，供 O03 对照。

### O02

**分层选路的自动评估。** 输入为 A06 的决策和 A04 的请求账本。按[自动回判、估计与校准](review-observability.md#选路质量)分五步实施，每一步都能用固定输入重放。

内置评审的初派复杂档回判由 `review-route-assessment.ts` 从提交评审结果的工具读取，经宿主核验后写入 `review_route_decisions.inline_assessment_json`。现有测试覆盖有效、非法、缺失三类结果与双库去重。后续扩展工具读源回执时保持同一 rubric，只有固定源和实际读取的证据同时成立才补入可决样本。

固定 Git Webhook 的内置评审使用迁移 028 保存影子作业。抽样仍在初派时固定。主模型完成后只入队版本指纹、配置标识、目标链和主模型身份，发布随原流程继续。另一任务读取已固定的修订和配置，重新计算变更指纹，在独立的只读评审会话中使用同一 rubric。主评审消息和输出不进入影子会话。作业终结后移除重放输入，保留回判、模型、独立执行 ID 和计量。

队列以决策和方向去重。已领取但尚未计费的作业可由另一副本接管。计费开始后进程丢失则保留预算预留和未知收据，由清理器在期限到达后结算状态。日预算及并发在 SQLite 写事务或 PostgreSQL 工作区事务锁下预留。每次模型请求在实际发送前核对价格上界和已记录费用。复验入口为 `packages/store/test/review-route-shadow-jobs.test.ts`；另用真实签名 Git Webhook 让影子模型先等待，再核对正式渠道是否已收到唯一报告。通过 Admin 复查全局、原 workspace 和无匹配 workspace。

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| O02.1 | 在首次派发前持久化 eligible、stratum、抽签版本、概率和 selected。分层选路启用时默认评估，使用配置的主评估比例（默认 100%）。对同一 decision_id 用稳定散列映射到 [0,1)；把分类器原档、初派、最终档保存为独立字段。 | 固定种子/输入集断言 p=0 全不选、p=1 全选、中间值可复现。并发、重启、follow-up 不重抽；策略变化仍可按原版本重算。 |
| O02.2 | 初派复杂时在正式评审结果的同一响应附上结构化回判；抽中的初派简单任务异步用原 complex_model_chain 评审。两者使用同一 rubric；先校验字段、证据来源、可见时间再入账。 | 构造 simple/complex/uncertain、非法引用、缺回判。宿主剥除内部字段后正式收件内容保持契约，缺标签不重试模型。影子看不到原输出，发布接收器只收到正式结果。 |
| O02.3 | 可选反向抽查初派复杂任务运行原 simple_model_chain；按配置做独立复判。用只读输入、独立 collector、日预算、并发与 deadline 调度。迟到结果回填原决策时间桶。 | 0 预算仍采内联回判；预算中断、不可安全重放、两档 fallback 同模型均显示真实证据限制。重启不重复逻辑样本，实际重发单独计费。第二意见不多占一格。 |
| O02.4 | 聚合先按 workspace/档位/任务类型/版本/概率得 N、n、有效与未知，再算加权四格、比率、有效样本量及抽样区间。全局先合并四格；为漏采层算上下界。 | Q1 固定样例得到 TN=760、FN=40、FP=20、TP=180、总体 6%、参考复杂漏判约 18.2%。另测两 workspace 流量悬殊、零分母和预算耗尽。缺覆盖的一层保留原始计数、未知原因和区间。 |
| O02.5 | 固定留出样本、任务成功条件与证据验证器；分别存模型意见和断言结果。按评估版本自动核对两类错误并生成校准记录。 | 复杂但无缺陷、没有可核验结论、简单链独有问题、双方均达标均有不同记录。线上夹具只能证实的差异逐条展示，离线关键缺陷按预期清单核验。全程可在无人工标注输入的 CI 或评估任务中运行。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/eval/test/index.test.ts packages/store/test/rollups.test.ts packages/server/test/observability-api.test.ts`。将带期望四格的固定事件同时交给 O03。本地 Q1 验算法时直接构造已选 40 条，无需反复运行随机任务直到恰好抽中 40 条。

机器 API 的对照在 `review-api-runtime.ts` 从请求记录恢复源，在 `review-route-shadow-runtime.ts` 复查摘要与授权。分别提交固定 Git、SVN 和 P4 目标，在分类端点收到请求后推进分支或 stream；释放正式模型后挂起影子响应，待正式状态可查再释放影子。对比两边实际请求里的源码标记、用量和账本 ID。另通过 Admin 撤权后再释放第一笔影子响应，检查第二笔请求未发出。用 `dry_run` 和零预算各跑一次，核对前者零入队、后者零参考请求。

O02.5 的离线入口为 `node packages/cli/dist/index.js eval --eval-dir <固定夹具目录> --routing-captures <已记录结果>`。构建后先加 `--validate-only`，确认每条结果的指纹仍对应原始夹具。去掉校验开关后核对全局和工作区的初派、回判及质量结果。将同一夹具的 `diff` 改一处并重试，CLI 应拒绝该记录。`packages/cli/test/routing-holdout.test.ts` 覆盖基线。真实配对模型调用及采集文件仍由 O02.2–O02.3 和 A07 提供。

用 `packages/eval/scripts/capture-routing-holdout.mjs` 采集 R6 的四组实际评审。准备带 `routing.workspace`、`routing.requiredTier`、`routing.replayable` 和 `expectedProblems` 的留出 fixture，固定记录的净补丁和变更路径。清单的 `model_groups` 设置 `simple`、`complex`、`fast_classifier`、`advanced_classifier` 四个组名。`fixtures` 数组每行提供 `id`、本机 Git `repository` 和完整的 `base`、`head`。清单与评测目录包含同一组样例。先运行校验，确认 fixture 数、固定版本和预计执行数。

预期缺陷的 `line` 默认匹配单行。参考标注已有行范围时，可在模型运行前将原标注的末行写入 `lineEnd`。评分校验文件、严重性、类别和已设置的文本规则。先匹配关键缺陷，再匹配其他预期缺陷。每条评审发现和每项标注最多各使用一次。多报的重复发现计入额外发现。

```sh
node packages/eval/scripts/capture-routing-holdout.mjs \
  --config config.yaml --manifest build/tmp/holdout-manifest.json \
  --eval-dir eval/holdout --output-dir build/tmp/holdout-captures \
  --per-run-usd 0.25
```

正式采集时附 `--enable-model-calls`，从仓库根使用独立限额的模型组。程序将提交对象复制到独立的 Git 库，用相同的源码和随包提示词执行全简单、全复杂和两个分类路由。参考复杂组在原评审中返回内部回判。程序保存 `fast-captures.json`、`advanced-captures.json` 和两份报告。两份采集分别交给 `aicr eval --routing-captures` 重算。

请求量以分类、评审及重试的持久收据为准。存在未结算请求时将请求数记为未知。`*-offline-gate.json` 核对独立样本数、档位覆盖、初派、请求账本、可比较结果和复杂任务漏派。关键缺陷命中和费用估价供观察。测试预算用于发送前的额度控制。线上继续核对采样覆盖和延迟。

可用 `node packages/eval/scripts/estimate-routing-cost.mjs --capture <采集目录> --provider-map <映射文件>` 将已结算的用量按随包目录中的公开 API 单价重算。映射文件用 JSON 对象声明账本供应商到按量目录供应商的对应关系，例如 `{"zhipu":"zai"}`。报告保存目录摘要、报价来源、已估金额和覆盖数。缺价格或用量的请求保留为未知。估算读取采集库，以实际发送时的模型配置和预算为准。

### O03

**管理页和导出。** 从 `packages/server/src/observability-api.ts`、`packages/server/src/metrics.ts`、`packages/server/src/dashboard/` 和 config-api 接线。[存储与管理面板](review-observability.md#存储与管理面板)

选路汇总已从 `review_route_decisions` 读取，经过 `routing-strata.ts` 和 `review-routing-estimate.ts` 接到管理查询。管理面板使用同一响应显示点估计、抽样区间和样本覆盖。加入影子执行后，在同一决策时窗补正式回判来源，保持当前聚合去重和缺失状态。

`review-metrics-runtime.ts` 从配置和数据库生成共享导出，与 `metrics.ts` 的进程序列共用指标结构。SQLite 与 PostgreSQL 的迁移 022 提供按 namespace 的发布时隙。Prometheus 从 `/metrics` 抓取全局数据，工作区标签从经过管理鉴权的 `/api/admin/metrics/review` 抓取。验证 OTLP 时选实际接收端的输出，同时读取 `/api/admin/stats/metrics-export` 状态，核对配置变更、负样本和受权范围。

影子作业的聚合由 `review-route-shadow-jobs.ts` 读取。用 `review-route-shadow-jobs.test.ts` 对照全局与允许的工作区、两个回判方向和未知成本。运行真实 Collector 时可关闭测试实例的内部指标，避免多个实例竞争默认端口。等到影子结算后收集下一时隙，按同一方向核对 Admin、Prometheus 和 Collector 中的作业数及百万分之一美元值。[Collector 内部指标配置](https://opentelemetry.io/docs/collector/internal-telemetry/#metric-verbosity)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| O03.1 | 在 SQLite、PostgreSQL 写入 O01/O02 的相同固定事件。查询 API 提供窗口、scope、分子分母、缺失和水位；明细复用管理身份。 | SQL 已知计数与 API 全局/两个 workspace 相符。覆盖无权限、空窗口、迟到修订及 store 不可用。 |
| O03.2 | 建代码搜索、选路质量两个页面，接 API 可下钻、可切时间与 workspace；在配置页保存采样、预算、导出目标和密钥。 | 浏览器读 S1 的 1/3、Q1 的 6%；选单 workspace 值随筛选变化。保存、冷重启、unset、再次查询，核对 generation 和实际接收地址。 |
| O03.3 | 将同一统计快照接到 Prometheus scrape 与 OTLP Metrics reader（新增 OTel metrics 依赖时核对 `protobufjs` override 与 `pnpm-workspace.yaml` 的 `allowBuilds`），设置 metric 类型、单位、有限维度和每逻辑发布者租约。 | 从真实 scrape 和本地 Collector 接收数据，核对四格、水位、耗时桶和容量。轮换凭据、切主、模拟 401/429、超时或断连，正式评审继续；外发明细无 prompt、查询串或 secret。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/server/test/metrics.test.ts packages/server/test/observability-api.test.ts packages/server/test/observability-integration.test.ts`。构建后运行浏览器门禁。交接中附同一 UTC 窗口的 SQL、HTTP、页面及两种接收端对账结果。

既有工作流回归使用 `packages/server/test/review-deduplicator.test.ts`、`packages/server/test/deferral-recovery.test.ts`、`packages/server/test/auto-commit-scheduler.test.ts`、`packages/vcs/test/context-repos.test.ts`、`packages/core/test/secret-scrubber.test.ts`、`packages/outputs/test/managed-issue-recurrence.test.ts` 和 `tests/browser/review-control.spec.ts`。用内置运行时及原有固定输入对比实际输出；只重评本次迁移触及的行为。

## 切换与发行

### A07

**自动质量与入口演练。** 输入为 A06、B03、O03 已可运行的产物。使用相同模型版本、输入、成功条件和费用快照。[质量门槛 R6](builtin-agent-routing.md#验收与放行)

先检查 `packages/cli/src/app.ts`。设计基线的 `review` 不带 `--dry-run` 只准备 prompt；`review --dry-run` 传部分 Agent 与 sandbox 配置。`eval` 的 reviewFn 仅传模型、VCS 和 example.diff，使用合成 head。实施时把两者接到与服务端相同的内置执行配置；eval 保留 dryRun 与 fixture 输入。涉及读取调用方/行号的留出样本要物化可寻址的只读源码和真实 base/head，将它绑定到任务。先让一个 fixture 断言 SDK session、指定链的实际发送及 MCP 工具事件；绕过 worker 或读到工作仓库时代码应使这条门禁失败。

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A07.1 | 给留出 fixture 加已知档位、预期缺陷或可执行断言；按仓库和时间隔开校准与留出集。通过 CLI eval 配置四组运行：全简单、全复杂、低成本分类、高能力分类。检查每组实际命中的模型/版本和路由策略。 | 四组使用相同 fixture ID 列表；记录按档样本数、关键缺陷命中、过派/漏派、弃判、费用、请求与 p50/p95。校准区间先登记再跑。禁用路由作基线时须把主链接到对应档。 |
| A07.2 | 在隔离部署把 CLI、Webhook/trigger、排程与自动批次、HTTP v1、Admin、IM 和长任务接入同一内置 v2 DAG。配置发布接收器及可注入故障的模型端点。 | 从各入口请求追到 v2 根记录和实际节点尝试，再核对固定源、分类、工具调用、任务结果、发布收据与账本。覆盖单节点和含依赖的多节点任务。付费模型评估使用独立限额。[最终贯通场景](review-refactor-acceptance.md#最终贯通场景) |
| A07.3 | 对相同 revision/配置测试 worker 丢租、模型切链、实例重启与租约接手，并从记录重算结果。 | 样本覆盖、初派、请求账本、延迟和恢复证据按 R6 验收。关键缺陷漏报及费用超出预期记录后供线上复核。 |

已切换的机器 API 使用原请求租约领取 v2 节点，以持久请求结果完成根任务。用本地 SVN、经典 Perforce、Perforce Stream 和回环模型复验评审与诊断。正式四策略采集需至少 100 个独立固定变更，简单和复杂各至少 30 个。执行前确认样本可发送给选定模型，再用独立测试配置和总费用上限核对发送计划。[采集脚本](../../packages/eval/scripts/capture-routing-holdout.mjs)

正式采集指定 `--require-release-ready` 和 `--max-total-usd`。先省略 `--enable-model-calls` 检查样本、预期结果及总额度。采集时可使用 `--workers` 限制同一策略的并行工作区数，四组策略仍依次运行。每次评审完成后在 `progress.jsonl` 记录运行 ID、状态、请求数和可对账的费用。保留四组报告和两份放行结果。用于调整规则或提示词的案例另进校准集。[采集脚本](../../packages/eval/scripts/capture-routing-holdout.mjs)

定位执行失败后，为原固定提交建立重放清单，用 `--lane` 复跑受影响的一组。记录原运行、复跑运行、模型配置和修复前后的制品。用完整清单和 `--merge-capture <原采集目录> --replay-capture <组名>=<复跑目录>` 离线重算报告。合并只接收与原样本指纹及评分版本一致的成功复跑，原结果必须是失败。原运行已有初派时，以原初派计算漏派率，复跑的选择另写入合并记录。请求、费用与耗时合计两次尝试，原采集目录和原始账本按原样保留。单组的公开 API 估价可用估价脚本的 `--lane` 独立重算。[采集脚本](../../packages/eval/scripts/capture-routing-holdout.mjs) · [估价脚本](../../packages/eval/scripts/estimate-routing-cost.mjs)

IM 命令使用原请求租约。报告收据落库前，根任务保持执行中，接管继续使用同一请求。自动提交批次以批次库的租约核对执行，以批次库的最终结果登记诊断。批次库可以放在独立 SQLite 文件或 Redis 中。Webhook、Admin 重审和 CLI dry-run 通过持久评审记录完成根任务。隔离验收仍需核对跨库补扫、手动重新入队和重启后接管。[IM 执行器](../../packages/server/src/im/review-execution.ts) · [自动批次](../../packages/server/src/auto-commit-dag.ts) · [普通评审](../../packages/server/src/review-run-dag.ts)

定向入口 `node node_modules/vitest/vitest.mjs run packages/cli/test/app.test.ts packages/eval/test/index.test.ts packages/server/test/review-orchestrator.test.ts`。构建后用 `node packages/cli/dist/index.js eval --config <该组配置文件> --eval-dir <同一留出目录>`，尖括号替换为实际路径。仅 validate-only 的结果记入结构校验。

### A08

**统一使用内置 v2 DAG，退役外部 Agent。** A07 须先证明各入口能在 v2 上完成原任务。切换后所有新 Agent 任务由 v2 编排器准入，简单任务可用单节点 DAG。旧顺序队列只在迁移窗口排空或转换，随后移除旧执行分支。历史配置和报告保留迁移与只读用途。[退役与回滚](builtin-agent-runtime.md#退役与回滚)

早期公网试点通过 `review.routing.orchestration.automatic_review: true` 打开自动评审。切换时核对有效编排为 `enabled: true` 和 `mode: execute`，通过配置发布器新建修订并移除试点字段，同步迁移挂载的 YAML。CLI 的服务、评审试运行、评测与配置校验均要求 v2 设置。旧队列排空后移除顺序执行器及其配置字段，历史记录可查询，重放原请求可取回原收据，新请求返回 `410 use_v2`。业务库升到 031 后，用支持 031 的镜像读取同一份业务库进行回滚，以保留切换期间新增的记录。

切换前已经保存评审结果的请求，可以持原固定来源、可读取的配置快照和发布检查点领取 v2 节点来完成剩余发布。恢复使用已保存的评审结果，遵守原发布收据及现行授权。如果该请求没有先前的 v2 运行记录，恢复只记发布结果，新节点不补做旧执行的诊断。[回环恢复验收](../../packages/server/test/hosted-review-v2-live.test.ts)

回滚前暂停新请求和自动调度，核对评审入口与各队列均已排空。旧编排 worker 会扫描所有运行中的编排任务，因此 SQLite 回滚制品在入队暂停后检查编排、长任务、机器 API 和 IM 队列，仍有任务时退出并保留原记录。恢复新版本继续完成这些任务后再做回滚。自动提交队列若使用独立存储，也要单独核对。

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A08.1 | 枚举 factory、配置、CLI、Dockerfile、browser stub、部署探针及文档的旧选择。逐字段将七个 CLI kind 与 native-llm 映射到 builtin 的模型组、权限及 sandbox；为无等价项记录路径。 | 历史配置 dry-run 两次给相同结果，转换可重入；旧报告可查询，旧队列先排空或通过受验映射固定恢复。保留上版镜像和可读数据以便回滚演练。 |
| A08.2 | 删除已无运行调用者的 CLI adapter、启动/探测、stdout 解析、旧 bridge、镜像全局安装与评审 agent→direct 后备。保留 `packages/llm` 单轮直连入口供非 Agent 宿主流程（triage、已解决判定、作者/目录解析、送评前 diff 压缩、输出修复、任务分类）使用并统一入账，保留共享传输/凭据/历史读取，公开配置仅呈现新入口。同步双语站点、示例、skills、镜像及测试 fixtures。 | 查旧引用按“仍负责读历史”“非 Agent 单轮直连流程”或“可执行旧路径”逐条归类。干净镜像、空 HOME、PATH 中无外部 Agent，CLI/webhook/API 各完成一次评审并核对进程树。旧格式历史数据仍可读。 |
| A08.3 | 在临时部署内演练回到上版镜像并恢复服务，再重新运行新版。对仍被旧版读取的字段维持兼容，涉及不可逆数据迁移先单独设计恢复。 | 两次版本切换后无丢请求、重发已知收据或重复账单。将可复现的镜像标识、数据版本和复测日志交 A09。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/core/test/config-migration-fixture.test.ts packages/store/test/store-migration-fixture.test.ts packages/cli/test/app.test.ts`。从 repo 根检查 `deploy/Dockerfile` 和 `tests/browser/fixtures/`；对可疑残留沿引用检查实际启动路径。

### A09

**发布前最后刷新模型离线目录。** 使用 A08 的最终代码和依赖，再构建实际发行包和镜像。[离线目录 M1–M2](review-managed-config.md#最后一批更新离线模型目录)

| 子步 | 实现动作 | 验证产物与通过条件 |
| --- | --- | --- |
| A09.1 | 在仓库根对随包 JSON 取旧 SHA-256，运行 `node packages/llm/scripts/refresh-model-catalog.mjs`，取新摘要、UTC、来源和 provider/model 数，核对 LFS 属性。 | 脚本退出 0；实际文件解析出非空模型。相同摘要可记录上游无变化；下载异常用已有副本保全工作，并将 M1 标为待重试。 |
| A09.2 | 用该文件重新构建发行包/镜像，解包或在镜像中读取实际资产并核对摘要。分别用空及已有缓存启用 offline，阻断目录请求，配置三档实际模型及一个未知窗口。 | 空缓存由 bundled 播种；本地 override、定价、切模型及未知窗口行为符合 C1/U2。128K 和 1M 样例阈值为 98304 和 262144；目录网络请求为 0。 |
| A09.3 | 在最终制品上复跑贯通场景和适用仓库门禁，将证据对应到验收账本，检查上次验证后的改动。 | 真实制品标识和测试工作树对应；发生修复则重建并重跑受影响场景及最终门禁。缺任一必验项保留待办和复现入口。全部通过后整理稳定文档和里程碑。 |

定向入口 `node node_modules/vitest/vitest.mjs run packages/llm/test/model-catalog.test.ts packages/llm/test/provider-presets.test.ts packages/server/test/model-catalog-service.test.ts`。最后按[验收手册](review-refactor-acceptance.md)汇总，避免把本机更新过的在线缓存误作随包制品。
