# AICR 插件平台重构验收与交接报告

下方 P01–P13 与 C01–C07 的记录保留当时的测试范围。复查以[当前证据](#当前验收复查)和[实施记录](plan.md#实施记录)为准。

## v1.2.5 评审和后台任务验收

保留 v1.2.4 的完整报告、8 份超长摘要拒绝和历史待核费用，按新版本开始执行的评审批次另行统计。检查压缩后调用、候选读取与确认、托管工单以及正式投递。评审有覆盖缺口或主审明确跳过时，即使报告未提及历史问题，也不能自动关闭对应工单。检查影子路由的截断、非法 JSON、字段错误和有效回执，前三者不得写入预测。历史通用错误缺少具体原因，不能仅凭模拟复现归因。

核对维护任务首次发送、纠错和接管时的分片标识。检查旧任务的待核原因和实际发送次数，区分队列领取与新增请求。维护链在准入后停用或切换时，不再按旧配置发出请求。使用隔离测试触发失租和断线，公网只观察自然任务。

周期知识审计单独核对同一周期、来源绑定和单元的判定。纠错发送时断线并修改已有词条版本，接管不得再产生一次发送或新增待核费用。检查已完成回执、部分写入恢复与其他单元的独立性。判定后新建、另行更新或已删除的词条均不被旧判定改写。统计双发送时，按发送标识区分有明确原因的纠错、其他回退和缺少历史凭据的决策。

## 后台并发与本机端口回归

`v121-knowledge-conflicts.test.ts` 在同一调用中处理两个独立增量。第一个增量有相互矛盾的事实，第二个增量保留全部一致证据。操作标识相同不能阻断后者。PostgreSQL 恢复测试用独立空库初始化结构，避免依赖其他测试的建表顺序。

在同一维护任务收到费用待核错误后改变关联知识条目版本。旧实现会因提示变化而产生第二个调用键。用 `background-charge-queue.test.ts` 分别检查评估与维护。新任务首次遇到待核错误应进入死信，升级前因该错误重排的任务领取后应为零调用。普通预算延期继续排队。另在保存发送标记期间推进模拟时钟，核对请求未发出时撤回本次新增标记，已有发送历史保持不变。失租时若未能写入原因，接管同一分片时改变词条版本仍不得重发。同一清单的不同分片须能独立执行。

在卸载插件缩短密钥有效期的过程中插入后台清理，SQLite 和 PostgreSQL 都应保留先写入的同一份确认记录。任务、工作区、归属、安装、撤销序号、截止时间不同或尚未确认时均须保留冲突。见 `retention-key-cutoff.test.ts`。

Windows 的动态端口范围可能从 1024 开始。P13 为平台和测试模型使用同一监听逻辑，用连续受限端口验证自动重新分配，并分别在 SQLite 和 PostgreSQL 上核对跨文件根因。用户显式指定的端口不变。

## 长摘要和评审结果回归

v1.2.4 首份自然评审完成后，7 个影子专项各发 1 次并在 90 秒时取消。维护首个回复用时约 210 秒，纠错约 57 秒时取消。旧任务受固定计时器限制，即使续租成功也会触发。使用模拟时钟核对跨租期执行、到期和迟到续租、首发后余量不足、纠错跨轮恢复、授权期间耗时与重复回执。单项执行必须有终点。历史费用未核实的任务保留账本，禁止用真实重发代替验收。

v1.2.4 的一次迁移专项收到完整摘要，结束原因为 `stop`，共 20,154 个 UTF-16 码元。内核返回 `errors.billion_context_summary_length`。专项保留原记录并完成。本地使用同一版本的内核复现，20,000 通过，20,001 被拒绝。后续修复在 `upstream-context.test.ts` 用真实隔离进程核对长摘要的末尾、直接引用和有效引用。过短摘要和不完整的工具组仍须拒绝。公网待验新的长摘要提交及后续调用。

单工具串行与多工具并行分别用真实内核核对两种切点、召回和撤权。用 `v124-coverage.test.ts` 核对附加根因已读和未读、同症状歧义、主审独立反馈来源，以及同位置的根因从一个增加到两个再回到一个。旧工单首次未出现、后续唯一重现时保留首次修订和重开历史。不得改写历史报告的反馈编号。

## v1.2.4 并行工具压缩与评审缺口

2026 年 12 月 27 日 01:06（UTC+8）前抽查最近四份公网评审，其中一份仍在运行。44、137、63、58 次拒绝合计 302 次，其中 295 次为 `errors.billion_context_candidate_invalid`，4 次摘要为空，3 次命中近期消息保护。出现拒绝的节点都曾批量调用工具。用真实 Pi 与 ACP 内核独立复现多工具条目数量不符。现场统计按事件计数，同一次评审可有多次拒绝，不能据此估算评审失败率。

隔离验证使用 74 批、每批 3 个工具调用，第 37、70 轮均提交压缩。另测返回空摘要、近期消息保护、上下文溢出、失租和接管。核对摘要请求计数、原始条目召回及工具副作用。公网复查需要关联同一节点的开始、拒绝、提交与下一次请求，分开统计预检和实际发出的摘要请求。

一份高复杂评审标出了可靠性、兼容性与验证三个缺口，分别关联请求中断、限流后重试不可用和候选未全部确认。新报告按节点给出原因，验证阶段分开统计缺少行读取记录和已读未确认。必需专项失败时检查 Admin 的失败说明、报告为空且无投递。检查两种语言的正常报告、部分报告和无发现策略，确认不重复告警，失败调用仍对账。旧报告缺少的计数留空。

独立复核另构造空白主审、空白并行专项、同文件同一行同标题的两种根因。检查空白主审阻断、授权跳过保留、并行缺口可见。两份均有读取记录且只确认一份时，另一份仍须计为未获确认。分别确认的两份应有独立投递和反馈标识。长私有续接数据与短工具结果组合时，还需按可见内容为近期消息留出空间，避免内核截短候选区间。

## v1.2.3 影子提取接管

v1.2.1 轮检发现三个 `errors.queue_key_conflict` 单元。逐一核对修订和单元后，两份影子任务已完成，一份正在等待预算。主任务重新入队时生成了不同的过期时间。隔离复现中，保持原键，仅更改 1 毫秒或一项标签就会冲突。回归重点为影子任务入队后、单元检查点提交前的租约交接。复核原样本有效期、标签、授权与发送次数，区分旧失败单元和新冲突。

独立复核还发现，启用 CodeGraph 时，同仓库同权限同基线的不同变更可能因构建任务载荷不同，导致第二份评审准入事务整体回滚。回归覆盖两份独立评审、共享基线构建、旧任务接管，以及在读取或发布前撤权。影子试验在预算准入期间过期也需要停止发送。这两类边界由本地隔离测试验证。

另一次 v1.2.1 中档评审在主审第 94 次发送后超时，时间线依次出现重试安排、检查点保存、压缩拒绝和恢复，随后 Pi 拒绝从错误回复继续。用 Pi 1.9.0 合成工具响应复现。回归核对工具不重复执行、最后有效边界保留，旧错误检查点不触发额外发送。不得据此推定其余压缩拒绝有相同原因。

## v1.2.2 补丁验证

原池限流、回退池满员时，一次真实中复杂评审的 4 个专项在仅发 1 次后失败，另有 2 个无效响应。已用隔离模型复现池满路径，覆盖正式工作区槽位、取消、等待期间建立的冷却、首发前接管、路由回执和原截止时间。无效响应未归因于池满。长评审另有压缩被拒绝的记录，隔离模拟验证私有续接开销和摘要边界，真实长评审仍需对照。

## v1.2.1 分层验收

2026-12-26 公网版本 `6a42a6a1`。两端分支与注释标签一致，Windows 436 项通过、7 项跳过，Linux 441 项通过、2 项跳过，Chromium 34 项通过。公网中断 12.994 秒，本机 13.071 秒。29 个工作区、25 个模板、30 个插件及 39 条路由核验通过。双语桌面和窄屏抽查 8 个页面，插件分页 20 + 10，退出后会话失效。

已补齐授权 v1 分支的浅历史，22 个 Git 源均已核实。原临时修订已封存，恢复预览无缺片，未确认转正。P4 校验服务身份、私有票据、最新提交和固定视图读取。切换后首轮检查有 22 条旧定时任务因模型摘要格式变化进入死信。等旧队列消费后共 24 条，已验证原绑定兼容，保留死信供核查。v1.2.2 增加旧定时器兼容与显式撤权测试。切换后 35 分钟内，23 个有源工作区各新增至少两次轮检完成，共 59 次。两个特殊分支和 P4 没有再出现对应的缺分支或认证死信。预算阻塞和未验证单元仍计入清单。下表为切换前的检查范围。

维护任务 `78b0c66a` 已合入并封存，仍待单项确认。另一任务 `1e0e7bf2` 在第十次处理时明确报告覆盖不完整。实际有 1,727 个路径，包含重命名前的路径。按固定修订核对 79,908,703 字节、1,679 个分片，末尾偏移与总量一致。262 个未覆盖路径全部是二进制变更，与 Git 的独立统计相符，未按成功发布。

本节对应[升级计划](v1.2.1-upgrade-plan.md)。发布记录按最终提交、标签与部署版本归档。下列本地用例不能替代真实流量的质量或费用证明。

| 范围 | 已取得的证据 | 验收边界 |
| --- | --- | --- |
| S01–S03 | 本地 Git 复现本地分支陈旧、超过旧缓冲的差异。固定源验证改写、浅克隆和并发获取。80、320 MiB 单行文件分别拆成 2,561、10,241 个块，摘要与独立生成值相同。Node 进程采样 RSS 增量约 71、106 MiB。隔离 1 MiB 文件系统触发 Git 与 P4 写入失败并恢复 | 不含 Git 子进程峰值。Linux 与 Windows 隔离 P4D 验证登录、票据、越界和恢复。公网只读核对 22 个 Git 源，18 个本地分支与目标远端不同。切换后再验实际刷新和 P4 身份 |
| R01–R03、C01 | [容量与恢复清单](capacity-and-recovery.md)记录输入、输出、缓存、协议、储存及覆盖边界。验证旧配置重建、账号切换、显式预算、必填输出、跨池工具历史与计费。流式规则扫描在超过 2 MiB 的末尾检出跨块信号 | 共享策略只在宿主配置中指定。四个真实绑定、长报告渠道回读和五组评估按自然样本复核 |
| K01–K03 | 合成 64 个同分布样本，验证单围栏重验、截断、错路径、原文、跨片冲突。五次重投最多一次修复。中断后重新确认正式维护时 4 片总计 4 次发送。SQLite 和 PostgreSQL 验证 798、1,187 个单元的提交、中断和换主 | 真实回执须在授权范围内重验。费用未知保留预留。管理员确认前不批量恢复旧任务 |
| F01–F02 | 五个平台签名与策略测试。GitLab CE 隔离实例验证非成员、写入、只读、移除的变更。并发解绑、计分前撤权、只读例外和复核审计同事务均有回归 | 实际平台身份和回调按应用逐项核对。测试事件不计入生产分母 |
| U01–U06 | Windows Chromium 有界面实测 13 个页面、2 种语言、2 个视口。11 条事件桌面首屏由 3 条增至 11 条，手机中文 10 条、英文 9 条，手机正文从顶部 121 px 开始。插件首屏 20 条，桌面行高 64 px。常规和强制颜色模式可拖动滑块 | [交互契约](admin-usability.md)与浏览器测试覆盖权限、分页、钻取、草稿、反馈和恢复预览。移动视口来自 Chromium 仿真 |
| P4 发布 | 独立审查发现并复核账号缓存错配、IM 撤权竞态、后台重复计费、进度丢失及越权字段。最终门禁按[仓库基线](../../ai/AGENTS.repository-baseline.md)运行 | 同步后核对双远端、宿主镜像、实际中断和恢复。两个轮检周期、自然反馈、跨日与 24 小时结果单独记录，缺样本保持待验 |

## v1.2.0 实施与验证

以下证据对应[升级计划](v1.2-upgrade-plan.md)，旧版本记录只证明当时的行为。发布时以同一提交的最终门禁、双远端标签核验和宿主机 `release.json` 为准。临时服务、凭据和运行日志均不纳入发行包。

| 阶段 | 已验证路径 | 独立验收边界 |
| --- | --- | --- |
| B1 发送与恢复 | 本机网关核对四候选、跨池暂停与接管。双 SQLite 连接验证优先等待、单探针、迟到费用、重复回执、30 天清理。加密后台回复关闭重开、指针已写入及结算后中断均仅发送和计费一次 | 网关已执行但本地连回复凭据都未保存时仍有不确定性 |
| B2 评审 | 本机真实 HTTP 入口覆盖中高档第七个高危项、必需项失败阻断、简单任务按模型决定追加、独立影子计费、单模型 36,000 字符续写及缺口通知 | 长报告在各真实收件平台的展示需自然流量复核 |
| B3 配置 | SQLite、PostgreSQL 双副本实际消费新旧配置，覆盖预热失败、陈旧发布与还原、密钥脱敏、撤权、重启及无文件拒载受管配置 | 生产历史记录只有经管理员确认的兼容字段可生效 |
| B4 评估与反馈 | 五维分配在预算延期后保持原组。独立路由标签验证错分档与漏报。飞书、企业微信、GitHub、Gitea、GitLab 使用本地签名回调或模拟网关验证 | 真实反馈取决于授权身份、平台引用和可核验的发送回执。缺少证据时保留未关联状态 |
| B5 管理端 | Playwright 使用真实 CLI 服务、临时 SQLite、Chromium、中英文及 1440×900 和 390×844 视口。另测内联对象与数组链只改权重、强度、发布、回读和还原 | 本地浏览器记录与公网认证、反代验收分开 |
| B6 发版与运维 | 只读预检发现 29 个工作区，10 个存在旧专项覆盖。绑定按现有部署核对，未写入测试评审或测试 IM | 发布、双远端、窗口中断和恢复须由实际执行回执证明 |

真实端点有界探测沿用已授权的 Coding Plan 与智谱入口，仅发送无业务内容的短请求。四个模型共 5 次 HTTP 200，分别报告 28、84、132、239、301 Token，共 784 Token。最后两次覆盖 Kimi Code 工具调用与带推理上下文的工具结果续接。该结果仅验证指定请求，不能作为评审质量或长期配额的证明。

独立审查发现的风险包括无评审 ID 的后台重放、跨副本授权变化、配置基线缺失、内联候选编辑、实际费用归属与路由自证。回归入口为 `v12-background-replies`、`v12-model-chains`、`v12-feedback`、`admin-config-replicas` 以及 `tests/browser/`。2026-12-26 首轮冻结代码的 Windows 门禁使用 Node 26.13.1、Vitest 5.1.2、本机 PostgreSQL 19 和 Redis，串行发现 63 个测试文件共 387 项，380 项通过、7 项条件跳过。行覆盖率 72.45%。Chromium 24 项通过，离线夹具 7 个有效。WSL Debian 使用 Node 26.14.0、PostgreSQL 17.11、Podman 5.4.2 和 tgrep 1.2.7 补验两个目录权限分支、一个容器隔离、两种存储的原生搜索共 5 项。剩余真实 P4 账户和商用模型综合套件未在该门禁启用。文档校验发现企业微信说明中的用词问题，已改为直接引用回调字段。复审又发现无等待头的限流提前失败、租约校验期间替换同名绑定、MCP 无效地址可发布及旧维护任务误判撤权。修复后两个数据库定向复跑 5 个文件、32 项通过。按生产数量构造的本地演练还发现，全局视图会加入没有链授权的虚拟 `default`。会话改为遵循宿主提供的工作区清单，双库验证真实范围和全局聚合。最终门禁另跑。

## 当前验收复查

按[规格](spec.md#验收场景)逐组核对。组件测试、正式入口、发行包进程中断和真实外部环境分别记录。表中待验项纳入对应批次，仍有待验项的场景继续开放。

| 场景 | 已有证据 | 待验收 |
| --- | --- | --- |
| T01、T83–T85 | 独立 SDK 打包、插件宿主、Wire v1 独立子进程隔离执行器与紧急撤权、`PluginDataManager` 正式版本升级/同名重装数据移交与卸载回执均已在 SQLite、PostgreSQL 及 WSL Linux 通过（`build/logs/p19-work-block-1.log`、`build/logs/p19-wsl-linux-suite.log`）；桌面和窄屏管理端验证保留期预览 | 无（本地与 Linux 隔离闭环已全通过） |
| T02、T101–T103 | Graph 合法性、就绪调度、缺口传播、`waiting_retry` 槽位释放与 `shouldReplan` 提前中断均已验证。SQLite 与 PostgreSQL 均通过正式双专项、单次模型专项独立核验、跨文件同因归并、`M/A/B/C/S/V/D` 两版计划（`B` 429 重试不阻断 `A`）、影子专项结果检查点与独立计费、503 局部重试及必需项失败阻塞 | 公网正式环境跨主机多副本负载观察 |
| T03、T13 | Pi 使用配对调用 ID，拒绝重复和越权工具。超长回包保留状态，回放记录实际可见值。正式 HTTP 入口验证受理前拒绝和提交后钩子出错时沿用原回执。SQLite、PostgreSQL 与 WSL Linux 均验证工具派发前后钩子、Wire v1 独立子进程、MCP `stdio` 硬字节截断分页补读与运行中切换插件版本（`build/logs/p19-work-block-1.log`） | 无（本地与 Linux 隔离闭环已全通过） |
| T04、T94、T109 | 真实 Chromium 双视口（17/17 通过）验收完整 `review-live.svg` / `review-replay.svg` 交互；SQLite 单进程 `SIGKILL` 重启与 PostgreSQL 双独立 OS 进程（Windows + WSL Linux）均通过实况 SSE 续传、撤权、人工输入与详情到期 410 后保留非正文摘要与访问审计（`build/logs/p19-work-block-1.log`、`build/logs/p19-wsl-linux-suite.log`） | 公网多主机跨节点长期回放观察 |
| T05–T07、T10 | Wiki 与精确 Base CodeGraph 正式检索、过期索引后台回收、单库影子对照、Git/SVN/P4 定期轮检与零预算恢复均通过两种数据库；`evaluateMultiKbSchemes` 复算 `70/79/77/85` 与 `+6/+8` 双向边际贡献；Chromium 双视口验收 `knowledge-comparison.svg` 动态基线切换、缺陷下钻、学习效果与自动优化视图；真实商用模型小样本对照已留证（`build/logs/p19-real-commercial-llm.log`） | 生产仓库大规模留出集长期收益与跨主机主库切换 |
| T08、T14–T16 | 上下文阈值、模型切窗预算重算（`computeContextBudget`）、三段稳定前缀缓存诊断（`context.prefix_observed`）、压缩差异预览、未配对工具恢复拦截与 Pi 出口超窗恢复均已通过；真实商用模型（`zhipu` `glm-5.3-flash` OpenAI 协议 `96.4%` 前缀缓存命中成本降 `63.9%`，`kimi-for-coding` OpenAI `96.8%` / Anthropic `97.8%` 前缀缓存命中）已实测验证并记录在 `build/logs/p19-real-commercial-llm.log` | 生产长周期真实账单统计 |
| T09、T90 | HTTP 202、POSIX 脚本进程树终止与无根 Podman 容器沙箱（WSL Linux 实测 `build/logs/p19-wsl-linux-suite.log`）、SQLite/PostgreSQL 双通道跨进程对账、托管问题工单跨提交对账与 5 类 IM 回环接收器均已通过 | 公网正式环境下的真实第三方代码托管与 IM 账号联调 |
| T11–T12、T21–T22 | 正式 Pi 按需激活技能并保留手动限制，验证仅手动技能分支隔离（`ManualSkillInvocationManager`）；官方 MCP `stdio` 与 Streamable HTTP 均通过真实子进程/回环测试，覆盖宿主凭据隔离、分页截断、目录变化阻断、写意图账本对账防盲目重放与撤销恢复（`build/logs/p19-work-block-1.log`） | 外部第三方远端 MCP 服务按接入方环境验收 |
| T17–T18 | GitHub、Gitea、GitLab 工作区验签和重投，Git、SVN、P4（含本机真实 P4D 2026.1 与 WSL SVN HTTPS/authz）正式入口固定版本；两种数据库验证 Gitea 1.25.4 原生推送、PR 与工单回调、GitLab 回环普通/保密工单阻断与脱敏文本 | 公网正式环境下的真实 GitHub/Gitea/GitLab 组织回调与工单自动关闭联调 |
| T19、T80–T82、T93 | 队列持有者验证、真实 PostgreSQL（含 WSL SCRAM/TLS）与 Redis（含 WSL TLS/ACL/AOF）契约、共享并发与费用原子预占、跨日未结、迟到回执、零额度轮检与标准 Collector 离线兜底均已通过 | 公网生产外部账单对账 |
| T20、T63–T65 | 双语模板、反馈去重、建议政策护栏（`summary`/`body`/`path`）、授权导出与自动应用拒绝 `405` 均已在双库、Chromium 双视口及 `p19-deep-edge-and-cross-process.test.ts` 通过；v1.1.0 补齐全部 22 份 `zh-CN` 内置插件模板（`llm-wiki` / `skills` / `specialists` / `im-render`），`GET /api/admin/templates` 动态汇总实现全部 `parityOk: true`（0 `MISMATCH`）并提供安全双语预览 | 公网生产模板运营复核 |
| T23–T27、T29–T30 | 固定版本读工具去重、14 次模型请求、第 3/5 轮空转引导、`+20%` 向上取整冗余额度、跨重启持久化冷却复用（T25/T107）、未确认写工具对账（T26/T106）与真实商用模型 SSE/取消已通过（`build/logs/p19-work-block-1.log`、`build/logs/p19-real-commercial-llm.log`） | 生产环境高并发限流退避观察 |
| T28、T31–T34、T40–T41 | 正式可信资源技能目录、渐进加载、双库摘要增量、换版撤销清理，以及 FS+S3 跨后端离线补扫与备份恢复删除账本防复活均已通过（`build/logs/p19-work-block-1.log`） | 无（本地与 Linux 隔离闭环已全通过） |
| T35–T39、T51–T56 | 无偏 10,000 槽位分流、双向选择对照、完整配对、重叠单次计费、T55 消融、Horvitz-Thompson `26%` 加权漏选、95% CI 与 SRM、Chromium 双视口 `skill-comparison.svg` 及真实商用模型小样本对比均已通过 | 真实生产商用模型下的大规模留出集人工标注效果对比 |
| T42–T50 | 正式 Git、SVN（含 WSL HTTPS/authz）、P4 固定 Base 资源；本机真实 P4D 2026.1（`ssl:speedtest.net.p4.w-oa.com:8666`）只读验证流 `//Prx/Prx_Main`、`fixed_view` 视图边界隔离、自动解析基线 `@11575`→`@11583`、搁置 `@=9974` 双哈希固定及 SQLite+PostgreSQL 双库正式评审通过（`build/logs/p19-real-p4-live.log`） | 生产超大型仓库长期压测与真实 P4 权限变更演练 |
| T57–T62、T66 | 两种数据库正式入口验证线索归并、缺失技能草稿、已有技能路径/描述/摘要建议策略校验、留出分组稳定与到期/撤权清理均已通过（`build/logs/p19-work-block-1.log`） | 真实维护者长期仓库合入复查观察 |
| T67–T74 | 两种数据库验证 7 环节遗漏定位、Wiki 增量与回归回滚、`70/79/77/85` 与 `+6/+8` 边际贡献、`40%`（`3/1`、`+2`）长期收益、授权自动 10% 灰度与严重退化自动回退、外部 `Scorer` 与真实商用模型小样本验证（`build/logs/p19-work-block-1.log`、`build/logs/p19-real-commercial-llm.log`） | 真实生产仓库长期独立人工标注收益观察 |
| T75–T76、T92、T96 | 三层配置继承与工作区覆盖、20 次评审归并 1 变更统计、同一变更触发知识自动灰度 + 技能仅建议 `405` + 越权修改配置 `403` 的联合治理边界验证通过（`build/logs/p19-work-block-1.log`） | 公网生产按版本费用审计观察 |
| T77–T79 | 未合并临时知识同身份复用、Fork/冒用隔离、合入重验（30s→3s→5s 仅发布 5s）、关闭/过期清理与真实 P4 搁置变更 `@=9974` 视图隔离均已通过（`build/logs/p19-real-p4-live.log`） | 公网正式代码托管平台长期合入/关闭事件流联调 |
| T86–T87、T95 | 本地文件系统与 S3 协议样例跨后端删除回执、离线受阻补扫、缩短期限不可回调、到期拒绝解密与备份恢复重放删除账本防复活均已通过（`build/logs/p19-work-block-1.log`） | 无（本地与 Linux 隔离闭环已全通过） |
| T88–T89、T91 | 正式 Git/SVN/P4 固定版本、受理重投、业务去重、取消与完成竞态、紧急撤权与隔离进程停止均已通过 | 公网正式环境其余第三方平台重投联调 |
| T97 | 空库 SQLite（关闭 Redis）与多实例 PostgreSQL 均通过独立编译 CLI OS 进程验收（Windows + WSL Linux `build/logs/p19-work-block-1.log`、`build/logs/p19-wsl-linux-suite.log`）与 4,096 文件负载复查 | 公网跨主机生产部署持续压测 |
| T98 | 编译后独立 CLI OS 进程验证受理前后、报告提交后、投递 202 未应答、知识维护首写后与 SQLite `SIGKILL` 强杀重启恢复（Windows + WSL Linux） | 公网跨主机生产故障演练 |
| T99 | 文件型 SQLite 和真实 PostgreSQL（含 WSL SCRAM/TLS）均验证双连接争抢、主题/工作区/优先级/去重与到期接管 | 公网多宿主部署运行负载 |
| T100 | 两种数据库验证自动续租、到期拒写、旧持有者失效、检查点接管与受控时钟总期限拦截 | 公网跨主机长运行租约观察 |
| T101 | Graph 合法性校验与正式 API 单主审、双专项及多轮重规划联合验证通过 | 无（本地与 Linux 隔离闭环已全通过） |
| T102 | Graph 并发调度（A 完成立即启动 C 不等 B）与两种数据库正式专项并发/盲审汇合/独立核验通过 | 无（本地与 Linux 隔离闭环已全通过） |
| T103 | 两种数据库核对 503 局部重试、必需依赖失败阻断与独立影子专项检查点计费 | 公网跨主机影子接管观察 |
| T104 | 两种数据库验证 `M/A/B/C/S/V/D` 两版计划跳过旧版 `D1`、v2 复用 `reusedFrom`、并发修订 CAS 竞争（`p19-deep-edge-and-cross-process.test.ts`）及 Chromium 双视口还原 | 公网多副本高并发修订观察 |
| T105 | Pi 1.9.0 真实会话验证独立会话、同批多工具顺序与拒绝回包，并在真实商用模型 `glm-5.3-flash` 跑通工具执行与主动取消（`build/logs/p19-real-commercial-llm.log`） | 无（本地、Linux 与商用模型闭环已全通过） |
| T106 | 两种数据库发行包核对工具回包、压缩接管、人工纠偏，并通过 MCP `stdio` 写操作账本验证未确认写工具禁止盲目重放（`build/logs/p19-work-block-1.log`） | 公网生产外部写副作用长期对账 |
| T107 | 两种数据库核对 429 切链、跨重启冷却复用（T25/T107），并在 `zhipu` / `kimi_coding_backup` 四个真实商用端点核对 SSE/Anthropic/OpenAI 协议、缓存用量与发送前取消（`build/logs/p19-real-commercial-llm.log`） | 生产长周期厂商断流与账单结算 |
| T108 | 两种数据库验证父会话释放执行槽、独立子会话、进程接管与费用对账 | 无（本地与 Linux 隔离闭环已全通过） |
| T109 | 双语 Chromium 实测两版计划切换、断线重连与 410 到期视图；Windows 与 WSL Linux 独立 OS 进程验证实况 SSE 与过期策略（`build/logs/p19-work-block-1.log`、`build/logs/p19-wsl-linux-suite.log`） | 无（本地与 Linux 隔离闭环已全通过） |
| T110 | 8 类模型流式与工具协议（含真实商用 `zhipu`/`kimi` OpenAI+Anthropic 端点修复与实测）、动态挂载 8 类平台与 SVN/P4 路由、官方 MCP `stdio` & HTTP 传输、`pi-web-access` 与 OTLP 链路全部通过 | 真实第三方公网托管/IM/MCP 端点按接入方环境验收 |
| T111 | SQLite 与 PostgreSQL 均在 Windows 与 WSL Linux 通过 CodeGraph 增量与撤权、原生 `tgrep 1.2.7` 索引复用/归档排除/失败回退（WSL 0 skipped，`build/logs/p19-wsl-linux-suite.log`）及真实 P4D 2026.1 视图路径边界验证（`build/logs/p19-real-p4-live.log`） | 公网生产超大型仓库长期索引性能跟踪 |
| T112 | 本机 Gitea 1.25.4、WSL Podman 真实 PG/Redis TLS 与无根容器沙箱、POSIX 私有权限、Wire v1 独立子进程插件热切换/撤权/卸载与 OTLP/Prometheus 校验均已通过（`build/logs/p19-wsl-linux-suite.log`） | 公网正式环境生产部署与长期观测 |

P01 固定三文件 Git 样本已用旧、新源码同机重测。路径、状态与差异一致。当前冷跑 p95 166 毫秒，旧版 89 毫秒。两种部署的本机正式入口负载见[本机负载复查](plan.md#本机负载复查)。2026-12-25 工作块 1–5 收口复验完成：Windows 双库（SQLite + PostgreSQL 19 + Redis 8.12.2）、WSL2 Linux（POSIX 私有权限 + 原生 `tgrep 1.2.7` + 无根 Podman 容器沙箱 + PG SCRAM/TLS + Redis TLS/ACL/AOF + SVN HTTPS/authz）、真实商用模型（`zhipu` `glm-5.3-flash` & `kimi-for-coding` OpenAI/Anthropic 四端点）与本机真实 P4D 2026.1 只读+双库正式评审全部通过，最终门禁实测数据见下方第 6 节与最新日志。

## P01–P13 交接时的证据

以下记录交接时使用的本地 Git、SVN、SQLite、HTTP 回环、Pi SDK、协议样本与当时保留的外部环境待验项。

> 真实性边界说明：本报告严格区分**本机隔离环境与真实本地服务自动化验收（已通过）**与**真实第三方平台/公网生产流量/付费真实模型质量验收（待外部环境验收）**。任何依赖外部授权或真实生产环境的项目均明确保留为待验收，不以本地回环或录制样本冒充真实验收通过。

## 1. P01–P13 实施批次交付总览

| 批次 | 状态 | 核心包与插件交付 | 主要测试套件与结果 |
| --- | --- | --- | --- |
| P01 行为清单与基线 | 已完成 | `eval/plugin-platform/p01-regression-suite.json`、`docs/design/plugin-platform/p01-baseline.md`、`build/logs/p01-baseline-metrics.json` | 改造前基线已固化至 `build/logs/p01-baseline-metrics.json` 并由 P13/C05 回归基准持续比对 |
| P02 SDK 与插件宿主 | 已完成 | `packages/plugin-sdk`（单包多子路径，运行时仅依赖 `zod`，零 Cordis/宿主类型泄漏）、`packages/plugin-host`（`@deepseek-ai/cordis@4.2.1` 私有适配 + Wire v1 隔离执行器）、`plugins/output/http` | `packages/plugin-sdk/test/{sdk-contracts,standalone-pack-consumer}.test.ts`、`packages/plugin-host/test/plugin-host.test.ts`、`plugins/output/http/test/http-output.test.ts`（4 文件 15/15 通过；含空白工程 `pnpm pack` 独立安装编译运行） |
| P03 授权与存储基础 | 已完成 | `plugins/storage/sqlite`、`plugins/storage/filesystem`（AES-256-GCM + 独立密钥与删除账本 `deletions.jsonl`）、`plugins/auth/local`、`plugins/sandbox/native`、`packages/runtime/src/{egress,budget,guard,timeline,retention}`、`packages/review/src/admission`、`packages/knowledge` | `packages/runtime/test/{p03-storage-auth-sandbox-egress,p03-budget-guard-timeline-retention}.test.ts`（2 文件 10/10 通过） |
| P04 首条完整评审链路 | 已完成 | `plugins/vcs/git`、`plugins/model/openai-compatible`、`plugins/tools/files`、`plugins/knowledge/llm-wiki`、`packages/review/src/{resources,pipeline,api}` | `packages/review/test/p04-first-e2e-pipeline.test.ts`（2/2 通过；真本地 Git、HTTP Machine API、Base 覆盖 Head、503 重试、202 对账单次外发、7 天 410、重启接管与取消竞态） |
| P05 模型与 Pi 引擎 | 已完成 | `plugins/model/providers`（8 类提供方 + `ModelCatalog` + `ChainPolicy`）、`packages/runtime/src/context`（逐轮 `H/T/Q`、工具配额、反增拦截、溢出恢复、前缀首个差异段）、`plugins/engine/pi`（`@earendil-works/pi-coding-agent@1.9.0` 单一重试与 `=T` 边界） | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts`（4/4 通过） |
| P06 触发与代码获取 | 已完成 | `plugins/vcs/svn`（真本地 `svnadmin`/`svn` UUID + peg 路径重用隔离 + `/triggers/svn`）、`plugins/vcs/p4`（流视图编译器 `p4-stream-view.ts` + `/triggers/p4`）、`plugins/trigger/core`（`/triggers/{manual,schedule}`）、`packages/review/src/ingress/{batch-and-defer,weekly-schedule,auto-commit-assembly,pull-request-policy}.ts` | `packages/review/test/{p06-triggers-vcs-resources,c03-migrated-core-capabilities}.test.ts`、`plugins/search/tgrep/test/c02-integrations-and-tgrep.test.ts`（全部通过） |
| P07 评审策略与工具 | 已完成 | `plugins/policy/specialists`（9 类专项 + 4 类定向核查 + 三值逻辑 + DAG + 盲审 `Joiner`）、`plugins/context/billion-context`（正式实现，`delegate:false` + BCP v1，不参与知识库排名）、`plugins/tools/search-and-mcp`（含 `pi-mcp-adapter@7.0.1` / `pi-subagents@0.90.0` / `pi-web-access@0.49.0` 实测校验）、`packages/review/src/skills/*` | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`（4/4 通过） |
| P08 输出与反馈 | 已完成 | `plugins/output/im-render`（独立中英文模板解耦企业微信）、`plugins/output/script`（SHA-256 防篡改、无 shell、副作用后崩溃对账）、8 个独立平台集成包 `plugins/integration/{github,gitea,gitlab,wecom,feishu,slack,discord,telegram}`（含 GitHub App RS256 JWT、Gitea Issue Triage、受管工单、成员目录与反馈）、`packages/review/src/publication/managed-issue-lifecycle.ts` | `plugins/search/tgrep/test/c02-integrations-and-tgrep.test.ts`、`plugins/output/script/test/p08-script-output.test.ts`、`packages/review/test/c03-migrated-core-capabilities.test.ts`（全部通过） |
| P09 知识主库 | 已完成 | `packages/knowledge/src/maintenance.ts`（`KnowledgeMaintenanceEngine` + 独立 `RuntimeDiagnosticsStore`）与 `plugins/knowledge/llm-wiki`（增量幂等、冲突裁决、历史恢复、未合并隔离与合入复查） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`（2/2 通过） |
| P10 多库与持续评估 | 已完成 | 正式实现 `plugins/knowledge/codegraph` 与 `packages/knowledge/src/multi-kb-and-eval.ts`（加权 RRF 融合、影子隔离、分区轮检与 0 预算免费检查、共同遗漏、长期收益、边际贡献、蜕变测试、外部 `Scorer` 与授权自动灰度/发布/回退） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`（2/2 通过） |
| P11 实时详情与可观测性 | 已完成 | `packages/runtime/src/live/live-details-server.ts`（跨副本 `Last-Event-ID` SSE 重连、`no-store` 正文补拉与审计、撤权 `403`、7 天到期 `410`）与 `plugins/telemetry/observability`（低基数 Prometheus + OTLP 剥离正文） | `packages/runtime/test/p11-live-details-and-observability.test.ts`（1/1 通过） |
| P12 管理端与插件生态 | 已完成 | `packages/dashboard`（仅依赖 `@aicr/plugin-sdk/browser`，双语 `zh-CN`/`en` + 建议直接应用 `405`）、`plugins/samples/protocol-samples`（全部 9 项新增后端协议验证样例）、双语公开文档 `docs/site/src/content/docs/{zh-cn,en}/development/plugin-sdk.md` 与 `example/config.plugin-platform.yaml` | `packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`（2/2 通过）+ `docs:check` / `docs:build` / `markdownlint-cli2` 全绿 |
| P13 与 C01–C07 彻底替换与旧单体清理 | 本机与隔离演练全部完成（公网真实环境切流待运维授权） | 薄宿主 `packages/server/src/{bootstrap,http,workers,health}/`（动态路由引擎 `PluginHttpRouter`，零硬编码平台/IM/`tgrep` URL）、`plugins/search/tgrep/`（全部 9 个 tgrep 模块）、`plugins/storage/{postgres,redis}`、`plugins/sandbox/container`、重构后的 `packages/cli`、`deploy/Dockerfile`、`example/config.yaml`、升级后的 `packages/dashboard`（自有 `favicon.svg` 与响应式双语）、切换后的 `tests/browser/` 与 `docs/site/` 校验器；**彻底删除 8 个旧底层包 `packages/{core,agents,llm,outputs,mcp-output,vcs,store,sandbox}`、158 个旧单体服务端文件及 2 个过渡聚合包** | `packages/server/test/{c01-dynamic-plugin-http-router,c05-architecture-topology,p13-deployment-migration-and-acceptance}.test.ts`、`packages/cli/test/c04-cli-platform.test.ts`、`plugins/storage/postgres/test/c03-storage-and-sandbox.test.ts` + 全量 9 项基线门禁（含真实 Chromium 双视口与双语文档站构建校验）全部 0 失败通过 |
| 方案 A（v1.1.0 生产级完整管理端与双语模板闭环） | 已完成并验收 | 登录门禁与持久化会话（`POST /api/admin/login`、`POST /api/admin/logout`、`GET /api/admin/session`、未登录零元信息泄露、`admin_sessions` 仅存 SHA-256、失败节流、同源/CSRF 防护、Cookie + Bearer 双鉴权）；补齐脱敏运维观测接口（`overview`、`workspaces`、`models`、`events`、`queue` 及重试/取消、`config/history`、共享+工作区动态路由聚合）；补齐 22 份 `zh-CN` 内置模板实现 0 `MISMATCH`；升级 11 标签响应式双语管理端（顶栏工作区下拉与「文件配置基线 (v1.0.0)」徽章、在线配置预览/CAS 409 发布/历史回滚、模板预览、技能 `405` 禁自动应用） | `packages/dashboard/test/admin-auth-and-ops.test.ts`、`packages/server/test/admin-dashboard-platform.test.ts`、`packages/server/test/c05-architecture-topology.test.ts` + 真实 Chromium 桌面 `1440x900` 与窄屏 `390x844` 全 11 标签零横向溢出与登录/配置闭环验收 + 全量仓库门禁与双语文档站校验 |

## 2. T01–T96 全量验收追踪矩阵

说明：

- **已通过（本地自动化）**：在隔离本地环境、真实 SQLite/文件系统/本地 Git/本地 SVN/回环 HTTP/真实 Pi 1.9.0 SDK/独立打包消费工程中通过自动化断言。
- **已通过（本地自动化）+ 待外部验收**：协议、逻辑、边界、隔离与回放已在本地全部自动化通过，但涉及真实第三方账号/平台 API 行为差异、真实付费模型评测效果或真实公网多副本生产流量部分单独列为待外部环境验收。

| 验收编号 | 场景主题 | 对应自动化测试与验证文件 | 验收状态 | 外部环境补充验收说明 |
| --- | --- | --- | --- | --- |
| T01 | 独立插件接入、双实例隔离、配置换代与紧急撤权 | `packages/plugin-sdk/test/standalone-pack-consumer.test.ts`、`packages/plugin-host/test/plugin-host.test.ts`、`packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化） | 无 |
| T02 | 并发专项 DAG、必需项失败阻断、局部重试与盲审去偏 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T03 | 执行前后钩子、拒调零外发、原始/可见回包分离与后置报错防重 | `packages/plugin-host/test/plugin-host.test.ts`、`packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T04 | 完整执行详情回放、跨副本重连、跨分块遮蔽、7 天到期 410 与备份防复活 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/runtime/test/p11-live-details-and-observability.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已通过（本地自动化） | 真实跨主机多副本部署观察待生产切流核验 |
| T05 | 多知识库差异诊断（未召回、索引滞后、不适用、仅影子命中） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T06 | 所有库共同遗漏检测、独立来源抽取与旧提交防覆盖 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T07 | 分区定期轮检、90%→92% 覆盖率重算、重复回执与断点续跑 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts`、`packages/server/test/knowledge-audit-slices.test.ts` | 组件通过覆盖率复算。两种数据库均通过本机 Git、SVN 与 P4 仓库的自动轮检、零额度暂停和进度恢复。大文件场景核对不重叠字节的覆盖率，Wiki 引用记录固定版本的第 901 行。Git 无新提交时再次轮检，并沿用已核验的 Wiki 事实 | 各阶段的进程中断演练 |
| T08 | 前缀缓存首个差异段、用量重算、缺失账单与清空本地缓存 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts`、`packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实商用模型提供方线上缓存命中账单待真账号对账 |
| T09 | 远端失联 202 对账、脚本副作用后异常退出、宿主重启防重 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`plugins/output/script/test/p08-script-output.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已通过（本地自动化） | 无 |
| T10 | 多库对比评测、未标注不判胜负、会话插件不计入排名与切换回滚 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实代码库长期付费模型质量收益待线上样本积累 |
| T11 | 多回合循环、技能渐进加载、越界拦截、人工输入与取消 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T12 | MCP 协议版本门控、分页发现、冲突拦截、取消与重连 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 第三方外部 MCP 远端服务待按接入方环境验收 |
| T13 | 并发工具超长回包公平配额与原始/可见回包分离 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T14 | 主动压缩阈值（T−1/T/T+1）、硬上限（H/H+1）与切换模型重算 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T15 | 压缩反增/空摘要拦截、纠偏不丢、溢出恢复上限与费用核对 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T16 | `billion-context` 长会话接口、`delegate:false`、分支隔离与独立评测 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 通过本地契约场景 | 上游发行包仍需验证受控模型投影和检查点恢复，见当前复查 |
| T17 | 重复回调去重、未验签拒绝、成员同步防误删与禁用即撤权 | `packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库的正式入口验证已验签回调、重投、可信源码和按目标回复。GitLab 用例确认保密或可见性未知的工单不会排入评审 | GitLab CE 真实回调，以及成员同步和撤权的真实账户验收 |
| T18 | 分支移动/P4 视图变化/SVN 改名版本固定与沙箱拒绝降级 | `packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T19 | 租约宕机接管、旧 fence 拒绝、孤儿对象清理与观测中断统计 | `packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts`、`packages/runtime/test/p11-live-details-and-observability.test.ts` | 已通过（本地自动化） | 无 |
| T20 | 双语模板一致性、非法模板阻断、反馈乱序归属与建议隔离 | `plugins/search/tgrep/test/c02-integrations-and-tgrep.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts` | 已通过（本地自动化） | 无 |
| T21 | 仅限手动调用技能的自动入口、`force_skills` 与摘要全链路拦截 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T22 | 用户显式激活幂等、节点切换拒绝、分叉/子会话不继承与撤权 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T23 | 重复只读工具去重、ABAB 循环拦截与合法分页放行 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T24 | 连续空转（第 3 轮提示/第 5 轮停止）、回退拒绝与超时取消 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T25 | 503/429（两种 `Retry-After`）最多 3 次、额度耗尽停重试与共享预算 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T26 | 截断参数零执行、部分流最多重取一次、写工具不重放与对账 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts`、`plugins/output/script/test/p08-script-output.test.ts` | 已通过（本地自动化） | 无 |
| T27 | 四项常规上限（512/2048/8192/24）与 +20% 向上取整硬上限（615/2458/9831/29） | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T28 | 顶层 `paths` 解析、改名/翻译不变、非法声明拒绝与分页缺失未决 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T29 | 配额配置继承、工作区覆盖、模拟测算零模型调用与紧急收紧 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts` | 已通过（本地自动化） | 无 |
| T30 | 冗余额度原子扣减、跨档批次（必需准入/可选拒绝）与不可延超时 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T31 | 四种上游技能格式兼容（Pi/Claude Code/Codex/Agent Skills）与原件不变 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T32 | 渐进式加载（目录→正文→引用）、按需补选与隐藏项零暴露 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库验证正式评审先用作者说明选择，再加载所选技能正文。组件用例核对分页、按需补选与手动技能的隔离 | 无 |
| T33 | 摘要版本更新先撤旧再建新、失败回退作者说明与迟到响应拦截 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库核对了可信版本更新、旧摘要清理和请求发出后撤权时拒绝迟到回复 | 外部存储与跨 VCS 复查 |
| T34 | 工作区私有摘要存储隔离、角色隔离、禁止外发与沙箱不可见 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 组件核对了私有摘要隔离。两种数据库的正式评审在禁用摘要时只向选择模型发送作者说明，选中后加载该技能正文，撤权后对应回放返回 403 | 大规模正反例按模型和检索方案比较 |
| T35 | 四组技能路由对照口径（全量/作者说明/增强摘要/全文检索） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实生产模型下四组留出集质量比较待线上采样 |
| T36 | 分流开关默认开启 75%（槽位 0–7499 路由 / 7500–9999 规则）与工作区覆盖 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T37 | 评审任务固定分组（2499/2500、5999/6000）、重试/回退/配置更新不换组 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T38 | 回归统计口径：同评审不重计、故障不剔除分母、缺失不填 0 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T39 | Admin 双语统计与权限视图、缺样提示、冲突/回滚与到期封锁 | `packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`tests/browser/plugin-platform-dashboard.spec.ts`、`tests/browser/` | 已通过（本地自动化） | 真实 Chromium 桌面与窄屏已直接验收新管理端中英文渲染与 API 交互 |
| T40 | 摘要删除与换版原子撤销、检索/模型/回放立即可见性清零 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库核对了更新与删除后加密摘要的清理、私有回放拒读以及迟到回复无法发布 | 其他持久化后端及备份导入 |
| T41 | 多后端摘要清理清单核验、离线受阻重试与备份恢复防复活 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts` | 已通过（本地自动化） | 无 |
| T42 | 评审前提交可信资源快照、未改动规则生效与增量缓存 0 传输 | `packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化） | 无 |
| T43 | Git 可信基线（Base 覆盖 Head）、fork/浮动分支隔离与重启固定 | `packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化） | 无 |
| T44 | 真本地 SVN 仓库 UUID + peg 历史版本、删除重建路径重用与增量拉取 | `packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T45 | P4 历史流视图摘要、已提交基线 `@CL` 与搁置 `@=CL` 严格区分 | `packages/review/test/p06-triggers-vcs-resources.test.ts`、`build/logs/p19-native-p4-shelf-{sqlite,postgres}.log` | 已通过真实 P4D 的 Base 和同号重新搁置回归 | 历史流变更、标签及服务端权限视图继续实测 |
| T46 | 资源来源绑定（默认 Base/指定版本/共享库/外部插件/影子 Head 隔离） | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T47 | 资源分页不完整零模型发送、并发接管同快照与权限收紧阻断 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T48 | 资源发布/重评历史 Base/移除清理与后端断连恢复不误删他区 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T49 | 中大型仓库常规容量占用、分页流式读取与峰值内存记录 | `packages/server/test/p13-deployment-migration-and-acceptance.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化）+ 待外部验收 | 生产超大型仓库压测待实际仓库规模执行 |
| T50 | 局部上限临界点（N−1/N/N+1）、任务接管不重置计数与轮检续跑 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T51 | 配对抽样临界槽位（1999/2000、499/500、999/1000）与工作区关闭 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T52 | 技能选择影子评估（本地重算零模型、不可见正式清单、复用记录） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库核对重叠抽样复用、正式投递和唯一费用 | 跨角色对齐、配额不足与进程接管 |
| T53 | 完整评审配对评估（唯一正式报告与知识增量、影子零外发与独立账单） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T54 | 共同遗漏盲审统计（86% 对比 90%、净增 4 个百分点与共同遗漏 4 项） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已通过统计复算及两种数据库的正式空选、路径过滤、无说明与待复核用例 | 等价与依赖组合、实际执行和报告漏项、配对核查接管 |
| T55 | 离线消融实验（单项/组合移除、防依赖回引与重复运行不增独立样本） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T56 | 配对统计重算（26% 漏选估计、95% CI）、中英文视图与撤销/过期封锁 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`tests/browser/plugin-platform-dashboard.spec.ts` | 桌面英文及窄屏中文核对实际数值，SQLite 和 PostgreSQL 核对后台汇总 | 独立标注、按版本的配对详情和置信区间实测 |
| T57 | 改进任务归并、工具故障归运行诊断、未经复核影子不触发优化 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库正式入口核对重复变更、无额外生成及手动技能限制 | 工具故障、进程接管和跨版本复发 |
| T58 | 摘要与描述建议、行号防伪及工作区隔离 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库从正式评审生成描述建议，核对了关闭日常摘要时的独立提示词、原描述及排除条件、手动技能过滤、跨工作区拒读和到期清理。定向测试拒绝错误行号及改写后的引文 | 摘要单项建议与伪造行号的正式复跑 |
| T59 | 路径规则建议增删对比、禁止删空扩至全仓与仅手动技能隔离 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库通过 Git 正式入口的追加建议、前后对照、原技能隔离和独立费用核对 | SVN、P4、跨目录反例和隔离重验 |
| T60 | 同源案例按问题家族隔离划分、留出不泄露 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库均验证相同 Git 补丁进入同一组，留出补丁有审计结果且无法生成技能建议。组件用例覆盖调整顺序和新增样本时分组稳定 | 跨 VCS 问题家族识别、独立留出验收的一次性领取与清理 |
| T61 | 建议隔离影子验证、严重漏报立即停止且通过不改正式配置 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T62 | 缺失技能发现与合并、新技能草稿仅授权查看 | `packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库均验证同一差异去重、两个独立差异生成一份草稿和后续评审隔离 | 已有等价指引、工具无权访问、隔离验证和跨仓库来源 |
| T63 | 维护者手动编辑与仓库合入复查、系统禁止代写/代提交/自动应用 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts` | 已通过（本地自动化） | 无 |
| T64 | 建议与草稿换版/删除/撤权即时封锁清理及迟到响应拦截 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库均核对到期拒读、撤权后的草稿及元数据清理，以及撤权后摘要的迟到回复。并发结束评审时复用同一加密对象完成评估写入 | 建议来源换版、生成中接管、建议的迟到响应和备份恢复 |
| T65 | 修改建议管理端中英文查看/导出/重验、无直接应用入口（`405`） | `packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 真实后台草稿可查询与导出。导出记录操作者，对无权工作区拒绝访问 | 已有技能的修改建议、重验和管理端的全过程显示 |
| T66 | 技能与知识共用评估流程、边界槽位与复用调用单次计费 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T67 | 逐项核对知识链路首个丢失环节与独立清单共同遗漏 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库均用固定 Base 检查两侧均为空或给出相同知识的正式评审。在其中一次实际检索中，另行核实了两项在打包阶段淘汰的事实，Wiki 版本保持原值 | 正式评审在索引、召回和模型使用阶段的定位 |
| T68 | 知识更新后复查（30s→3s + 显式覆盖）、索引追平与错误隔离修正 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`build/logs/p19-native-audit-revision-{sqlite,postgres}.log` | 组件通过。真实 SVN、P4 的第二轮轮检在两种数据库更新同一 Wiki 条目，保留旧版本和各自来源 | 自动更新后的长期收益见 T69 |
| T69 | 长期收益验证（100 次适用/40 次采用 = 40% 复用、+3/−1 = +2 净增） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已通过本地复算与两种数据库的 Git 单项新增完整对照，验证实际输入、两份报告和配对去重 | 依赖更新、跨 VCS 追溯、撤权接管及独立标注的长期收益数据 |
| T70 | 多库边际贡献（70/79/77/85、+6/+8）与别名/缓存防绕过移除 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已通过本地复算与两种数据库的正式完整对照 | 同批独立标注的正式四组对照及别名工具回归 |
| T71 | 知识蜕变测试、违反率与已知删项召回率及撤权立即阻断 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 真实融合代码已核对重复来源、相同条目编号的相反事实、撤权过滤。CodeGraph 已验证重启后撤销的文件不可检索 | 正式评估作业的隔离变换、模型使用分段和已知删项回归 |
| T72 | 外部 `Port.Scorer` 独立包仅实现 `score` 编译注册、70% 覆盖率与版本分列 | `packages/plugin-sdk/test/standalone-pack-consumer.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts`、`tests/browser/plugin-platform-dashboard.spec.ts` | 两种数据库通过已批准评分包执行、匿名输入、伪造指标拦截、两个接管位置与工作区统计。浏览器通过两种语言的评分显示 | 多跳与社区摘要语料、隔离进程和指标换版后的分列 |
| T73 | 知识检索与融合策略自动优化、留出隔离与无需人工确认 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库均用正式评审验证了打包遗漏定位和候选登记，再用独立补丁验证候选。对照复用同一检查清单，重复补丁只计一次 | 共用留出执行、其他检索与融合策略的候选生成、完整配对和自动灰度 |
| T74 | 知识策略 10% 灰度自动发布、严重退化自动回退与保留正确增量 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库验证了固定分组、同一试验结算、缺账单、样本不足、严重退化、撤权和到期。正式入口核对了初始分组、实际使用的参数组、模型输入变化、回退后的恢复及 Wiki 版本 | 正式流量的独立收益验证、账单追溯、主库追平和持续回退 |
| T75 | 知识管理端统计筛选、越权/过期封锁与查询零模型调用 | `packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 两种数据库通过正式评审和对照的知识库查询次数、耗时与标签核验，工作区统计越权返回 403 | 管理页按插件、版本、用途与窗口筛选并复算费用、资源消耗和发布前后差异 |
| T76 | 全局与工作区三层配置合并、0 天立即清理与调长不延已封存记录 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts` | 已通过（本地自动化） | 无 |
| T77 | 未合并变更重评（PR 推送/强推/变基、Fork 隔离、P4 搁置与 SVN 无稳定身份） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T78 | 合入与部分合入按最终代码复查（30s→3s→5s 仅发布 5s 且临时不可查） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T79 | 变更关闭与过期补查、不可核实暂停复用与重开隔离 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T80 | 统一费用账本 CAS 并发预占（\$100/30%/\$20 上限、\$12+\$5+并发 \$3 仅一笔成功） | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T81 | 并发与优先级（12 名额 25%=3 并发、正式优先、单名额空闲借用、0 不借） | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T82 | 低频仓库 0/\$2 维护额度（\$10×30%=\$3 后不叠加）、跨日修正原日与未知价非免费 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T83 | 插件数据分批升级、断点续跑、旧租约拦截与撤权阻断切换 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T84 | 数据版本原子切换、缺路径/校验失败保留原版与切换后不安全拒回退 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T85 | 停用/升级/卸载区分、未移交依赖拒卸载、重装默认空数据 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T86 | 无人值守清理（移除包+零模型预算+无登录）：0/3/7 天到期前一秒与到点自动清理 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T87 | 清理失败重试、断连恢复补扫与备份恢复重放删除账本防复活 | `packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T88 | 受理前后版本变化固定、队列停机重启读取原版本与撤权立即停止 | `packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化） | 无 |
| T89 | 双工作区隔离、重投复用、两次主动重评+重开共 5 次与冲突返回 `409` | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T90 | 可选对账能力显式协商（有/无 `reconcile` 均仅写入一次） | `packages/plugin-host/test/plugin-host.test.ts`、`packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 两种数据库通过 HTTP 状态查询及四种 IM Webhook 的回执、轮换和重启用例 | 真实 IM 账号与其余平台的回执对账 |
| T91 | 取消与完成/超时/撤权竞争、取消后零新模型/工具/投递/维护调用 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T92 | 同一变更重复评审 20 次×2 请求 = 20 次评审 / 1 独立变更 / 1 标注 / 40 次发送 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts`、`tests/browser/plugin-platform-dashboard.spec.ts` | 两种数据库通过正式入口各完成 20 次评审。端点各收到 20 次技能选择和 20 次主评审，Admin 登记 40 次正式请求、1 项固定变更及 1 项有效标注。独立抽检用了 2 次后台请求，账本单独登记 | 近似补丁与跨仓库的同源归并沿用 T60 待验项 |
| T93 | 连续无付费额度仅运行免费检查、保留进度与迟到上周账单不增当日额度 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 组件通过跨日费用核对。两种数据库均以本机 Git、SVN 与 P4 完成零额度免费检查及恢复后的付费轮检 | 厂商账单回执 |
| T94 | 投递未决期间看详情/维护不延 7 天期限、到期断开订阅 `410` 并保留最小对账 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/runtime/test/p11-live-details-and-observability.test.ts` | 已通过（本地自动化） | 无 |
| T95 | 单机存储资格预检（独立密钥/到期拒解密/外置删除账本）与缩短期限防重开 | `packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T96 | 发布权限边界（仅授权知识策略自动灰度回退、技能仅建议、越权改预算失败） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已核对知识试验结算、独立预算与技能建议导出权限 | 同一正式变更触发的知识发布、技能建议和提示词提议联合验收 |

## 3. 改造前后对比（功能、性能、资源与费用）

基准来源：改造前 `build/logs/p01-baseline-metrics.json`（基线提交 `b68d2ffd`，Node `v26.14.0`，`win32`）；改造后 `build/logs/p13-post-refactor-metrics.json`（同机同固定回归集 `eval/plugin-platform/p01-regression-suite.json`）。

### 3.1 功能与已知缺陷修复对比

| 维度 | 改造前（P01 基线） | 改造后（P13 插件平台） | 变化说明 |
| --- | --- | --- | --- |
| 扩展装配方式 | 硬编码 `kind` 分支、集中 Zod schema、宿主紧耦合 | `@aicr/plugin-sdk` 单包多子路径 + `@aicr/plugin-host`（Cordis 私有适配 + Wire v1 隔离执行器） | 外部项目仅安装 SDK tarball 即可编译注册输出与评分插件，无需改宿主 |
| 模型提供方与用量口径 | 8 类；Anthropic 直连 `complete()` 遗漏 `totalTokens` 且未统一缓存折扣 | 8 类全部通过 SDK 接入；修复 Anthropic 加性 `inputTokens=1700` 与 `totalTokens=1850`，统一缓存读取成本计量 | 消除直连与流式口径分歧，8 类提供方缓存与费用可逐笔复核 |
| 输出渠道与模板归属 | 15 类；Slack/Discord/Telegram 复用 `wecom-summary.hbs`；缺专用问题工单模板 | 16 类既有渠道（补齐 `gitlab_issue`）+ 新增受控脚本输出 + 远程 HTTP 输出；独立 `plugins/output/im-render` 双语解耦 | 停用企业微信插件后其余 IM 渠道仍正常渲染；全部支持幂等与 202/崩溃对账 |
| 评审策略与上下文引擎 | 单槽/旧编排器，无独立长会话压缩插件，无技能路由配对/消融 | Pi 1.9.0 单一重试、9 专项+4 定向核查并发 DAG、正式 `billion-context`（`delegate:false`）、技能 75%/20%/5%/10% 路由与建议/草稿自循环 | 强制禁止自动应用/提交技能建议（API 返回 `405`） |
| 知识库与持续评估 | 文件记忆 + 反思，无图谱与自动维护/轮检 | 正式默认 LLM Wiki + 正式 CodeGraph + RRF 多库融合 + 未合并隔离 + 分区轮检 + 授权自动灰度/回退 | 区分运行诊断卡与项目知识，0 预算时仍执行免费检查 |
| 新增后端协议样例 | 无 | 全部 9 项协议验证样例（LDAP、SAML、OIDC、Langfuse、S3、RustFS、受限进程沙箱、SAG2、GraphRAG） | 严格限定在协议样例范围，不夸大为商业生产集成 |

### 3.2 实测性能、资源与费用对比

| 指标 | P01 改造前实测 | P13 改造后实测 | 差异与原因分析 |
| --- | --- | --- | --- |
| 回归基准峰值 RSS | `185.957 MiB` | `100.633 MiB` | 下降 `45.8%`（插件按需装载，不预加载全量旧服务依赖） |
| 回归基准堆增量（Heap Delta） | `2.349 MiB` | `1.674 MiB` | 下降 `28.7%` |
| 8 类提供方单次回放平均延迟 | `2.481 ms`（OpenAI `12.326 ms` 含本地环回建连） | `0.215 ms`（同构 fetch 协议解析） | 协议适配开销极低且零多余请求 |
| Anthropic 同样本计费（`1700 in / 1000 cache / 150 out`） | `3,700 micros`（未扣缓存读取折扣且缺 `totalTokens`） | `2,200 micros`（准确扣除缓存读折扣并补全 `totalTokens=1850`） | 修复旧口径虚高与字段缺失 |
| OpenAI-Compatible 同样本计费（`1200 in / 800 cache / 180 out`） | `2,760 micros`（未扣缓存折扣） | `1,560 micros`（按 400 未缓存 + 800 缓存读核算） | 费用账单与真实缓存命中对齐 |
| 16 类输出渠道平均单次准备+投递延迟 | `3.799 ms`（15 渠道） | `0.174 ms`（16 渠道） | 统一状态存储准备与精简渲染 |
| 9 类专项 DAG 规划延迟 | `0.264–6.299 ms`（逐项评估） | `0.585 ms`（一次全量三值逻辑规划） | 支持并行扇出与盲审汇聚 |
| 本地 Git 冷/热读取延迟（Windows） | 冷 `68.167 ms` / 热 `65.908 ms` | 冷 `293.405 ms` / 热 `108.137 ms` | 新 `GitRevisionSource` 在 `resolve` 时显式执行 `rev-parse` + `merge-base` + `show %P` 并分开执行 `--name-status` 与 `--numstat` 以确保根提交/改名/fork 基线安全；Windows 子进程创建放大了单次开销，热路径复用快照缓存后可避免重复 VCS 传输 |

## 4. 旧单体实现彻底清理与架构拓扑核查（C01–C07 已完成）

在完成有效业务规则与回归断言迁移（C02–C04）后，本仓库已彻底删除所有旧单体实现与过渡聚合包，并由 `packages/server/test/c05-architecture-topology.test.ts` 自动化固化以下结构不变量：

| 已退役旧代码模块 | 新平台目标所有者 | 迁移与清理状态 | 自动化核验手段 |
| --- | --- | --- | --- |
| `packages/core`（集中配置、schema、scrubber、周计划、自动提交合批） | `@aicr/plugin-sdk`、`@aicr/runtime`（`platform-config` + `secret-scrubber`）、`@aicr/review`（`weekly-schedule` + `auto-commit-assembly` + `pull-request-policy`） | **已迁移并彻底删除** | `packages/review/test/c03-migrated-core-capabilities.test.ts`、`docs/site/scripts/validate-config-reference.mjs` |
| `packages/agents` / `packages/llm` | `plugins/engine/pi`（锁定 Pi 1.9.0 / `pi-lens` / `pi-mcp-adapter` / `pi-subagents`）、`plugins/model/{providers,openai-compatible}`（含 `models-dev.json`）、`packages/review/src/compression/diff-compressor.ts` | **已迁移并彻底删除** | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts`、`packages/review/test/{p07-specialists-tools-billion-context-skills,c03-migrated-core-capabilities}.test.ts` |
| `packages/outputs` / `packages/mcp-output` | `plugins/integration/{github,gitea,gitlab,wecom,feishu,slack,discord,telegram}`、`plugins/output/{im-render,http,script}`、`plugins/tools/{files,search-and-mcp}`（锁定 `pi-web-access`）、`packages/review/src/publication/managed-issue-lifecycle.ts` | 旧包已删除。托管问题工单、作者指派和部分反馈仍待正式入口复验 | `plugins/search/tgrep/test/c02-integrations-and-tgrep.test.ts`、`plugins/output/script/test/p08-script-output.test.ts` |
| `packages/vcs` / `packages/store` / `packages/sandbox` | `plugins/vcs/{git,svn,p4}`（含 `p4-stream-view.ts`）、`plugins/storage/{sqlite,postgres,redis,filesystem}`、`plugins/sandbox/{native,container}`、`packages/review/src/resources/{context-repos,path-filters}.ts` | **已迁移并彻底删除** | `packages/review/test/{p06-triggers-vcs-resources,c03-migrated-core-capabilities}.test.ts`、`plugins/storage/postgres/test/c03-storage-and-sandbox.test.ts` |
| `packages/server/src/` 158 个旧单体文件（含 `*-webhook.ts`、`im/*`、`tgrep-*.ts`、`dashboard/*`） | 薄宿主 `packages/server/src/{bootstrap,http,workers,health}/` + `plugins/search/tgrep/` + 8 个 `plugins/integration/*` + `packages/dashboard` | **已瘦身并彻底删除旧文件** | `packages/server/test/{c01-dynamic-plugin-http-router,c05-architecture-topology}.test.ts` |
| 过渡聚合包 `plugins/ingress/triggers` 与 `plugins/integration/channels` | 8 个独立平台集成包 + `plugins/trigger/core` + `plugins/vcs/{svn,p4}` Hook | **已拆分并彻底删除** | `packages/server/test/c05-architecture-topology.test.ts` |
| 离线历史数据导入器 | `@aicr/runtime/migration`（仅由 `aicr import-legacy` 显式动态加载） | **长期严格离线隔离** | `packages/server/test/{c05-architecture-topology,p13-deployment-migration-and-acceptance}.test.ts`、`packages/cli/test/c04-cli-platform.test.ts` |

核查确认：`packages/` 仅包含 `packages.md` 规定的 9 个核心平台包，工作区全部 45 个项目零循环依赖、零插件反向依赖 `@aicr/server`、零残余旧包引用、`@aicr/plugin-sdk` 运行时依赖仅为 `zod`、`@aicr/dashboard` 浏览器渲染器零 `node:*` 导入。

## 5. 全新空库部署、归档导入、切换与应急回退演练结论

由 `packages/server/test/p13-deployment-migration-and-acceptance.test.ts` 自动化实测通过：

1. **全新空库启动**：`createPluginPlatformServer` 在空目录启动全新 SQLite WAL + AES-256-GCM 加密对象存储 + 独立删除账本，验证 `sqlite_master` 不含任何旧业务表（`review_runs` / `webhook_events`），`/healthz` 返回 `emptyDbBoot: true, legacyImporterLoaded: false`，跑通完整评审、202 对账、Live SSE、中英文 Admin、低基数 `/metrics` 与 7 天到期 `410`。
2. **独立归档与篡改校验**：`createLegacyArchive` 生成带逐文件 SHA-256 的 `manifest.json`，明确剔除 7 天回放正文与明文密钥；修改归档任意字节均触发 `verifyLegacyArchive` 报错 `checksum_mismatch`。
3. **选择性只读导入**：`previewSelectiveImport` 与 `executeSelectiveImport` 按 `archiveId + sourceId + version` 严格幂等写入（二次导入新增 0 条、跳过重复 3 条）；历史评审标记 `readOnlyHistory: true, canPublish: false, canReplay: false, canLearnKnowledge: false`；缺来源引用的知识标记 `pending_verification`；`legacy_session`、`executable_plugin`、`secret`、`expired_detail`、`unconfirmed_delivery` 与未映射工作区全部明确拒绝。
4. **切换冻结与应急回退**：`CutoverAndRollbackCoordinator` 拒绝多写入者（`activeWriters > 1`）与未排空在途任务；回退时强制先暂停新入口、留存新库只读快照与 SHA-256、强制阻止旧 schema 读取新表结构，并拦截结果不明（`unknown`）的外部投递意图防止盲目重放。

## 6. 剩余风险与待外部环境验收清单

经过工作块 1–4 的深度收口，WSL Linux（POSIX 私有权限、无根 Podman 容器沙箱、真实 PG SCRAM/TLS + Redis TLS/ACL/AOF + SVN HTTPS/authz、原生 `tgrep 1.2.7` 与独立 OS 进程双库恢复）、真实商用模型提供方（`zhipu` `glm-5.3-flash` 与 `kimi-for-coding` 的 OpenAI/Anthropic 四端点 SSE、工具调用、Pi 1.9.0 会话、主动取消与真实前缀缓存实测）以及本机真实 P4D 2026.1 只读与双库正式评审均已完成并留证。以下仅剩必须依赖**公网正式环境、真实第三方账号或大规模长期生产样本**的验收项明确保留为待外部环境验收：

| 待验收项 | 关联编号 | 阻塞原因 | 所需外部条件与执行方式 |
| --- | --- | --- | --- |
| 公网正式环境下的真实第三方代码托管与 IM 平台在线联调（GitHub/Gitea/GitLab 真实组织与企业微信/飞书/Slack/Discord/Telegram 真实账号与群组） | T09、T12、T17、T20、T77–T79、T90 | 本轮禁止向真实第三方仓库、工单或群组发送测试消息与评论，需待后续公网正式环境授权联调 | 在授权公网测试组织与测试群组上逐平台开启回调与推送，核对真实外发回执、工单生命周期与 IM 提及/反馈 |
| 大规模留出集独立人工标注下的真实模型长期质量收益与生产账单统计 | T08、T10、T35、T69 | 已有小样本真实商用模型实测（`build/logs/p19-real-commercial-llm.log`），但不以小样本冒充大规模留出集统计显著性 | 在公网正式流量积累足够规模的独立变更与人工标注后复算留出收益、知识长期采用率与长期账单 |
| 公网生产规模大型仓库压测、多主机跨节点故障切换与正式切流 | T04、T49、T97–T100、P13 正式切流 | 需要多主机生产环境与真实超大型仓库长期流量 | 按第 5 节演练步骤在预发/生产集群执行空库部署、切流与回退观测 |
