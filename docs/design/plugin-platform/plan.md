# AICR 插件平台执行计划

下一步实施 [P14–P19](#轻量-graph-与组件复用)。先让单机 SQLite 和多实例 PostgreSQL 通过同一套领取与恢复测试，再将轻量 Graph 编排器、Pi 会话和工具接入正式评审。依据[产品规格](spec.md)的 T01–T112 验收，接口和执行顺序见[软件设计说明书](sdd.md)。

## 实施进度与验收索引

下表保留 P01–P13 当时的验收记录。拆包和旧代码清理已经结束。部分测试直接调用组件或使用模拟数据库，尚不能证明服务启动后能自动跑完整次评审。需要补验的项目和退出条件列在下表之后。

| 批次 | 当时的状态 | 关键交付与验证记录 | 覆盖的验收编号 |
| --- | --- | --- | --- |
| P01 行为清单 | 已完成 | [P01 基线报告](p01-baseline.md)、[固定回归样本](../../../eval/plugin-platform/p01-regression-suite.json)、改造前的基线测试（6/6 通过；8 模型、15 渠道、8 工具、9 专项、本地 Git/SVN/P4 实测；改造前全量门禁 5,642 通过） | 基线与样本准备（支撑 T01–T96） |
| P02 SDK 与装配 | 已完成 | `@aicr/plugin-sdk`、`@aicr/plugin-host`（`@deepseek-ai/cordis@4.2.1` 私有适配 + Wire v1 跨进程执行器）、`@aicr/plugin-output-http` 与空白项目 `pnpm pack` 消费测试（4 个测试文件 15/15 通过，零 Cordis/宿主类型泄漏，`pnpm build`/`tsc -b`/`eslint` 全通过） | T01、T03、T11、T21、T28、T31、T36、T40、T42、T49、T51、T66、T72、T76、T83、T90 |
| P03 授权与存储基础 | 已完成 | `packages/runtime`（`RestrictedEgress`、`BackgroundBudgetLedger`/`ConcurrencyArbiter`、`LoopGuardLedger`/`SharedRetryBudget`、`TimelineStore`/`StreamingChunkRedactor`、`PluginDataManager`）、`packages/review`（受理去重键）、`packages/knowledge`（作用域键）及 `plugins/storage/sqlite`、`plugins/storage/filesystem`、`plugins/auth/local`、`plugins/sandbox/native`（6 个测试文件 25/25 通过；真 SQLite 事务回滚、租约过期接管与 fence 拦截、重启恢复、AES-256-GCM+独立删除账本防复活、本地认证/撤权、沙箱拒绝降级、SSRF 防护、后台预算并发 CAS、循环保护与 7 天保留期实测通过；`pnpm build`/`tsc -b`/`eslint` 全通过） | T04、T11、T17、T18、T19、T23、T24、T25、T27、T29、T30、T33、T36、T40、T42、T80–T89、T90、T93–T95 |
| P04 首条完整评审链路 | 已完成 | `plugins/vcs/git`、`plugins/model/openai-compatible`、`plugins/tools/files`、`plugins/knowledge/llm-wiki` 及 `packages/review`（`AgentResourceManager`、`ReviewPipeline`、`MachineApiHandler`）；端到端实测通过（7 个测试文件 27/27 通过；真本地 Git、HTTP Machine API、Base 覆盖 Head 信任边界、增量缓存命中、LLM Wiki 检索、503 故障重试、多轮工具调用、成本核对、202 丢失回执对账仅外发 1 次、7 天保留期 410、崩溃重启接管 fence 与取消竞态全通过） | T01、T04、T08、T09、T13、T42、T43、T66、T80、T88、T89、T90、T91、T94 |
| P05 模型与 Pi 引擎 | 已完成 | `plugins/model/providers`（8 类模型提供方全部接入 + 模型目录 + `ChainPolicy` 过滤/429/402/合规门控，修复 Anthropic `totalTokens` 与缓存加回口径）、`packages/runtime/src/context`（逐轮 `H/T/Q/target`、工具公平配额、反增摘要拦截、溢出恢复、前缀首个差异段诊断）、`plugins/engine/pi`（真实 `@earendil-works/pi-coding-agent@1.9.0` `SessionManager`/`SettingsManager` 单一重试调度与 `=T` 边界、steer CAS、checkpoint/resume）；8 个测试文件 31/31 通过 | T08、T13–T15、T23–T27、T30–T35、T38、T52、T53、T58 |
| P06 触发与代码获取 | 已完成 | `plugins/vcs/svn`（真本地 `svnadmin`/`svn` UUID+peg 历史路径重用隔离）、`plugins/vcs/p4`（流视图摘要/已提交基线/搁置 CL 与状态演进）、`plugins/ingress/triggers`（GitHub/Gitea/GitLab/SVN-P4 Hook/IM 统一入口）及 `packages/review/src/ingress/batch-and-defer.ts`（自动合批与 PR 延期）；9 个测试文件 34/34 通过 | T17、T18、T44–T46、T59、T62、T77–T79、T88、T89 |
| P07 评审策略与工具 | 已完成 | `plugins/policy/specialists`（9 类专项 + 4 类定向核查、三值逻辑、并发 DAG 与去偏盲审 `Joiner`）、`plugins/context/billion-context`（正式实现，`delegate:false` + BCP v1 + 分支隔离 + 撤权与到期清理）、`plugins/tools/search-and-mcp`（固定源码搜索、受控公网搜索、受控 MCP + 锁定 Pi 扩展核验）及 `packages/review/src/skills/*`（4 格式适配、三目录分离、仅手动强拦截、私有摘要撤权与多后端核验清理、75%/20%/5%/10% 路由与配对/消融评估、仅建议与草稿自循环引擎）；10 个测试文件 38/38 通过 | T02、T03、T11–T16、T21–T41、T44–T65、T66、T67、T73、T80、T81、T91、T92、T96 |
| P08 输出与反馈 | 交接时组件测试通过，正式装配按平台复查 | `plugins/output/im-render` 双语摘要、`plugins/output/script` 执行与对账、`plugins/integration` 的平台实现与 `Delivery` 契约。受管工单、成员目录和反馈有组件用例，正式能力见下方实施记录 | T09、T19、T20、T25、T26、T58、T59、T62、T63、T90、T94 |
| P09 知识主库 | 已完成 | `packages/knowledge/src/maintenance.ts`（`KnowledgeMaintenanceEngine` + 独立 `RuntimeDiagnosticsStore`）与 `plugins/knowledge/llm-wiki`：增量幂等登记、零问题核验、取消阻断维护、独立 `Judge` 冲突裁决与历史恢复、旧分支防覆盖、未合并隔离与合入复查、后台预算顺延 | T06、T09、T68、T69、T77–T79、T82、T88、T89、T91、T93 |
| P10 多库与评测 | 已完成 | 正式实现 `plugins/knowledge/codegraph`（独立建图、增量同步与全量一致、动态调用标 `unknown`、撤权即删）与 `packages/knowledge/src/multi-kb-and-eval.ts`（加权 RRF 融合/影子隔离、分区轮检与 0 预算免费检查、共同遗漏、长期收益、多库边际贡献、蜕变测试、外部 `Scorer` 与授权自动灰度/发布/回退）；12 个测试文件 42/42 通过 | T05–T07、T10、T49、T50、T68–T74、T82、T92、T93、T96 |
| P11 详情与可观测性 | 已完成 | `packages/runtime/src/live/live-details-server.ts`（跨副本 `Last-Event-ID` SSE 断线重连、`no-store` 正文补拉与访问审计、撤权 `403` 与 7 天到期 `410`）及 `plugins/telemetry/observability`（低基数 Prometheus `/metrics` 剥离 `runId` + OTLP 导出剥离正文）；13 个测试文件 43/43 通过 | T04、T08、T10、T19–T22、T25、T26、T29、T30、T33–T35、T38–T41、T47、T48、T56、T60、T61、T64、T65、T75、T83–T87、T92–T95 |
| P12 管理端与插件生态 | 已完成 | 交付仅依赖 `@aicr/plugin-sdk/browser` 的 `packages/dashboard`（双语 `zh-CN`/`en` 插件/配置/模板/技能/知识库/预算/数据清理统一管理界面 + Admin HTTP 路由 + 建议直接应用返回 `405`）、全部 9 项新增后端协议验证样例（`plugins/samples/protocol-samples`：LDAP/SAML/OIDC/Langfuse/S3/RustFS/受限进程沙箱/SAG2/GraphRAG）、双语 SDK 接入指南（`docs/site/src/content/docs/{zh-cn,en}/development/plugin-sdk.md`）与平台参考配置（`example/config.plugin-platform.yaml`）；`docs:check`、`docs:build`（62 页）与 `markdownlint-cli2` 全通过 | T04、T08、T10、T19、T20、T33–T35、T38–T41、T47、T48、T56、T62–T65、T75、T83–T87、T95、T96 |
| P13 替换与切换 | 本机与隔离演练已完成（待外部生产切流） | 交付新平台空库启动装配（`packages/server/src/bootstrap/platform-bootstrap.ts`）、独立离线归档/选择性导入/切换回退模块（`@aicr/runtime/migration`，线上不加载）、改造前后性能/资源/费用对比（`build/logs/p13-post-refactor-metrics.json`）与 [T01–T96 全量验收及旧实现调用方排查报告](acceptance-report.md)；`p13-deployment-migration-and-acceptance.test.ts` 3/3 通过；需真实外部账号/付费模型/公网切流项单独保留为待外部验收 | T01–T96 全量核对、空库部署/归档/导入/回退演练与旧实现退场排查 |

## 轻量 Graph 与组件复用

后续实施和验证进度记录在下表之后。发现问题时优先保留修复前会失败的用例。入口、存储、Agent 和投递共用一批固定输入，按[测试决策](spec.md#测试决策)核对。旧报告中的通过记录不自动计入下列批次。

| 批次与依赖 | 实施内容 | 退出条件与验收场景 |
| --- | --- | --- |
| P14 存储与租约，接 P13 | 在 `plugins/storage/{sqlite,postgres}` 统一领取过滤、顺序、去重和到期判断。补齐 `OutboxEntry` 的优先级和 `StateStore.commit` 的租约校验条件。在同一事务核对当前租约与业务版本，写入业务事实和可领取的发件箱记录。保留 SQLite 短事务与 PostgreSQL 行锁的差异 | T98、T99、T100。使用文件型 SQLite 和真实 PostgreSQL，从两个独立连接争抢。验证不同工作区和主题、刚好到期、无人接管、重新领取、旧进程恢复。失败、取消、改期和转存均不能越权写入 |
| P15 服务自动执行，依赖 P14 | 在 `server/bootstrap` 解析存储、模型等实例，`runtime/jobs` 启动消费、续租、停机排空与重启恢复。接通评审、投递、知识维护、轮检、评估与清理。消除先写受理记录再单独入队的间隙。报告提交与发送分开 | T97、T98、T100 及 T90。通过正式 API 提交，测试不得手动调用 `processNextJob`。在事务和确认前后逐点杀进程，核对唯一报告、增量、各目标意图与外部回执。有效续租期间不能被抢走，失联后能接管 |
| P16 轻量 Graph 与专项，依赖 P15 | 在 `runtime/graph` 实现[就绪调度、缺口传播和计划修订](sdd.md#轻量-graph-编排器)。在 `contracts/routing` 补齐技能目录、预选与已检查范围，复用 `ReviewPlan`、角色和 `Joiner`。补齐主审与最终路径，分离影子作业。Admin 从计划和尝试记录还原各版本 | T101、T102、T103、T104、T109。覆盖非法图、单主审、慢分支、失败依赖、可选缺口、相同根因、影子超时、旧版修订和重启。验证单节点追加核查能改变最终报告。通过后移除专项插件内的批量调度 |
| P17 Pi 会话与恢复，依赖 P16 | 在 `engine/pi` 接入 `createAgentSession`、受控模型和工具钩子。流水线改调 `AgentEngine`，去掉独立的 12 回合默认值。持久化条目、分支、未决工具和人工输入。按[临时委派](agent-execution.md#pi-subagents-适配)验证 `pi-subagents`，在出口统一取消、重试和计费 | T105、T106、T107、T108 及 T24–T27。用锁定发行包验证两个独立会话、单槽委派、回包顺序、拒绝调用、取消后无新发送和跨进程继续。显式覆盖第 13 回合、工作区限额和总期限。通过后移除流水线与引擎内重复的模型工具循环 |
| P18 通用组件复用，依赖 P17 | 按[组件清单](whitepaper.md#其他组件怎样复用)逐项核对 `pi-ai` 厂商差异、官方 MCP SDK、`pi-mcp-adapter`、`pi-web-access`、文件和源码工具。合并路径匹配，接入真实 CodeGraph，核对 Cordis 卸载、观测导出、身份与平台回调 | T110、T111、T112。逐项保存协议样本、授权差异、取消与故障结果。对照全量和增量索引，用标准采集器和指标客户端读取结果。通过一项再删除对应重复实现，未通过的保留原因和失败样本 |
| P19 两种部署整体验收，依赖 P18 | 用同一发行包和固定版本变更执行下列部署矩阵。核对 Admin、费用、知识版本、回执、详情清理、故障接管与性能。核查实际装配的插件和运行入口，清理失去调用方的代码 | T97–T112 全部复验，并回归 T01–T96。列出实际运行项、差异、跳过与仍需外部验证的部分。任一部署需要手动推进、额外工作流服务或另一套业务代码时不得通过 |

### 实施记录

- **P14 存储契约已接通**。SQLite 与 PostgreSQL 在同一事务中写入业务状态和可领取的作业。已用文件型 SQLite 和真实 PostgreSQL 各两个连接复现旧实现的发件箱冲突和到期续租问题，并通过修复后的回归。测试同时覆盖主题、工作区、去重、优先级、失败回滚和过期接管。T98、T100 的完整服务和跨进程验证仍待与 P15、P19 一并完成。测试入口为 `packages/runtime/test/p14-storage-queue.test.ts`。
- **P15 正式入口与工作区投递已接通**。评审、时间线和作业同事务受理。报告与各目标投递作业同事务提交。独立投递 Worker 读取已提交的报告，并在外发前记录状态。SQLite 与 PostgreSQL 跑同一个 HTTP 用例，向配置的回环 HTTP 和审核过的脚本各投递一份相同报告，核对 202 回执只查询状态。PostgreSQL 另起一个服务实例读取同一评审和正文。已拒绝未经授权的通道选择，通道被撤销或重新配置后，旧作业不会转发到新地址。平台账号绑定、脚本沙箱、后台知识与评估作业及统一插件装配仍需接入。
- **P16 正式入口接通轻量 Graph 与多轮专项**。单主审仍直接完成。SQLite 和 PostgreSQL 的 HTTP 用例按工作区配置并发运行迁移与并发专项，核对同一候选只走一次核验，并在读取固定源码后进入唯一报告。分支事件与私有检查点按顺序持久化。Admin 已接入工作区评审列表、计划版本选择、依赖节点、执行事件与正文。Chromium 用实际单主审验证了查看权限和详情加载。专项独立模型链、单次模型执行器和独立影子作业仍待接入。
- **P16 接通了有源码依据的计划修订**。主审或原定专项读取固定改动后，可以申请独立核查指定行。重复申请合并，共用评审的重规划额度。处理计划时校验旧版、租约与范围，同事务写入新计划和可复用的节点结果。新增节点只读取指定文件，结果在固定源码上复验后进入报告。SQLite、PostgreSQL 的正式回归均核对了唯一新增核查、主审结果复用、模型用量和 Admin 两版内容。另在第二版计划保存后、专项第一次模型应答前强制退出持有进程，两种部署均由接手进程完成同一计划。见 `build/logs/p16-formal-replan-both.log` 与 `build/logs/p19-process-replan.log`。
- **P16 接通了单次模型专项**。正式入口按工作区绑定不同的专项模型，受理时保存配置。两种数据库均以配置专项跑一次无工具的结构化请求，独立核验从固定源码确认后写入报告。结果引用本次变更以外的文件时拒绝该结果，报告保留专项缺口。见 `build/logs/p16-single-model-specialist.log`。
- **P16 接通了独立的影子专项作业**。基准测试变更可触发性能影子专项。正式报告和后台作业一起登记，作业沿用评估队列、额度和统计。两种数据库均在影子模型仍等待回复时读到了正式报告，影子结算后正式报告未变化。Admin 展示对照摘要和单节点执行记录。见 `build/logs/p16-formal-shadow-usage.log`。影子作业的中断接管和预算耗尽恢复继续纳入 P19。
- **P16 补验了影子专项与详情收尾的顺序**。SQLite 和 PostgreSQL 在正式报告已提交时暂停写入详情结束时间，影子专项先等收尾，随后只请求一次模型并独立结算。报告在等待期间仍可读。见 `build/logs/p19-retention-and-t103-both.log`。
- **P12、P19 补验了数据封存和密钥期限的恢复**。两种数据库均在封存记录写入后让密钥服务失败。服务重启后自动应用原截止时间，到期拒绝解密，后台核查删除应用数据和文件，重复卸载沿用原期限。此用例从数据管理器入口执行。正式卸载见后续记录，跨后端备份恢复仍待验收。
- **P09 与 P15 接通报告后的知识更新**。报告提交时同时登记知识维护作业，Worker 按工作区预算领取。配置独立维护模型后，使用固定版本中可验证的改动判定已有知识是否过期及是否漏记。Git 版本合入可信分支后写入正式 Wiki，未合入版本写入独立临时范围。Wiki 历史读取须带知识范围，固定快照只能取到对应范围版本已存在的知识。SQLite 和 PostgreSQL 的正式入口已用同一个回环模型验证已合入与未合入的维护结果和独立请求。证据在 `build/logs/p15-knowledge-worker.log`。分区轮检、合入与关闭事件、长期收益评估、真实模型质量和 Admin 指标仍需接通与验收。
- **P06 复查接通了 SVN 和 P4 正式评审入口**。服务按授权工作区及仓库 ID 选择版本库。机器 API 用本地 SVN 仓库验证了对 `trunk` 的固定版本评审，系统提示取基线版本，工具读取目标版本差异。另用启用认证的 P4 2026.2 验证 SQLite 和 PostgreSQL 均能读取已提交基线和暂存变更，同一变更中另一 depot 视图的内容被排除。另一工作区无法使用这些绑定。P4 本机证据在 `build/logs/p06-p4-real-review.log`。完整导入视图、部分合入和真实平台触发还需验收。
- **P17 正式评审已接入 Pi 会话和工具边界恢复**。正式入口用锁定版本的 `createAgentSession` 执行模型和工具，宿主统一扣减额度、保存用量与事件，移除了流水线的独立循环和 12 回合限制。下一次模型请求前，由当前持有者保存 Pi 会话、已暂存的草稿、读取依据和用量，再用事务登记恢复点。已完成的工具回包随会话恢复。`packages/runtime/test/p17-pi-session.test.ts` 覆盖独立会话取消、重复工具调用 ID 拒绝、输入超限拒绝、超长回包配对和另一个引擎恢复。私有检查点不可通过 Admin 正文接口读取，随详情到期清理。压缩节点切换、人工输入持久化、单槽委派、外部模型和完整上下文验收仍待完成。
- **P17 补齐模型出口的容量计数与固定源码预览**。工具声明、调用参数和调用 ID 纳入报文上限，复验超大工具声明时的零发送。超长文件回包保留完整可见行和补读位置，未知远程回包保留成对的工具状态。真实 Pi SDK 用例覆盖多语言回包、发送容量限制和检查点恢复，见 `build/logs/p17-pi-context-window.log`。主动压缩候选验证、长会话插件和上游超窗恢复仍待验收。
- **两种部署均完成了 14 次模型请求的评审**。全局与工作区复用同一份循环保护配置。受理时固定额度与总期限，重启接管时继续使用原值。文件读取在同一节点内复用已成功的相同请求，周期性重复在工具入口拦截。回环 503 在原 Pi 会话内按共享额度和退避重试，失败发送单独计量。超时用例推进到原评审期限，核对没有发出新的模型请求。需继续验证跨进程的单次请求恢复、长时间退避后的持久唤醒、跨模型切换及冗余审批。
- **P18 已使用 CodeGraph 1.6.0 及同版原生包**。在隔离的源码副本上建图，按工作区、用途和固定版本查询。用本机原生库核对跨文件调用、重命名与删除、全量和增量查询一致、另一实例重新打开、撤权后旧引用失效和动态调用保留缺口。技能与专项共用 `runtime/src/routing/repository-path.ts`，按仓库相对路径匹配，包含隐藏文件和重命名两侧，拒绝越界规则。
- **P10 与 P18 接通 CodeGraph 的正式建库和检索**。启用 CodeGraph 的工作区受理评审时固定 Wiki 版本和已经可用的 Base 索引。缺少 Base 索引时，在受理事务中登记建库作业，并记录当前评审的检索缺口。新增版本按工作区、仓库绑定和 Base 隔离，可从同范围的已有图增量构建。SQLite 和 PostgreSQL 均通过正式入口的旧版、新版与无索引场景。回环模型证据在 `build/logs/p18-formal-codegraph-longpath.log`。还需验收影子检索、知识评估、索引到期清理及 Admin 统计。
- **P06、P07 正式评审接通可信资源和渐进式加载**。受理时固定可信版本和附加来源，移动分支后由重启的 Worker 沿用已保存版本。回环模型只先看到符合范围的技能说明，按别名激活时才收到当前技能正文。测试同时覆盖 `disable-model-invocation` 和 Codex 的 `allow_implicit_invocation`。默认分流为 75%，工作区可调整或指定必需的合规技能。工作区摘要、显式手动技能及配对评估仍需接入。
- **P06、P18 正式入口补验了签名触发和受控 MCP**。GitHub 和 Gitea 事件通过工作区签名和仓库绑定检查后受理，重复事件沿用同一评审。锁定的官方 MCP SDK 通过 Streamable HTTP 连接回环服务，Pi 目录只含获准的只读工具，调用之前复核当前租约。标准观测出口、公网搜索和其他平台渠道仍需接入。
- **P11、P18 正式评审接通标准观测出口**。完成评审、知识查询和建图用 `prom-client` 登记计数、用时和索引写入量。链路由 OpenTelemetry SDK 批量导出，仅发送允许的名称、状态和时间。用 OpenTelemetry Collector 0.167.0 验证评审与知识检索信号，核对接收端没有工作区、仓库、提示词和评审 ID。停止 Collector 后，第二次评审仍正常提交，并记录两条导出失败的链路。Prometheus 3.17.0 的 `promtool check metrics` 验证了正式接口的计数与直方图。证据在 `build/logs/p18-observability-native-tools.log`。待继续验收工作区管理统计、完整节点链路和其他观测插件。
- **P07 复查修复手动技能和摘要撤销边界**。手动请求以工作区、操作者和操作 ID 去重。重复请求沿用原记录，其他工作区不能查询或撤销该授权。撤销摘要时原子删除旧记录，生成结果提交也要核对撤销序号。测试覆盖重复撤销后保留新版本和另一工作区的同名摘要。正式手动入口与摘要生成作业仍待接入。
- **P07 接通了可信发布的技能摘要和独立选择模型**。评审报告提交时登记后台作业，只有当前可信发布的完整清单可以推进摘要版本。摘要利用共用后台预算生成，按工作区和代次加密。显式配置选择模型后，该模型按说明和摘要选择别名，评审模型只收到选中的正文。SQLite 和 PostgreSQL 均用真实 Git 验证了旧 Base 重评、同版本去重、换版、删除及仅手动技能零外发。换版后旧摘要和选择回放均已清除，其余评审回放可读。见 `build/logs/p07-formal-summary-selector-both.log`。仍需验收撤销与进程恢复竞态、其他资源来源和备份恢复。
- **P10、P18 接通了单库影子检索**。受理时固定抽样和候选库快照。评审提交时登记共用评估作业，后台按相同查询执行单库对照。SQLite 和 PostgreSQL 均验证已建索引与固定快照缺失的情况，四次评审只有四次正式模型请求。Admin 可查当日按候选库汇总的可比数、不可比数、正文完全匹配、两侧独有条目和耗时，授权范围以工作区为限。见 `build/logs/p10-formal-retrieval-evaluation.log`。独立质量核查、长期收益和完整配对仍需接入。
- **P10 接通了两侧空结果的独立抽检**。SQLite 和 PostgreSQL 均验证固定源码中的 3 秒默认值未被正式和影子检索送达，另一份无事实的文件完成核查后遗漏数为零。两次模型核查单独结算，Admin 只展示计数，Wiki 版本保持为 0。工作区只覆盖抽检比例时，仍继承全局的对照库、检索比例和核查模型。见 `build/logs/p10-empty-agreement-audit-both.log`。非空结果的独立核查、按环节定位、抽检权重和核查中断恢复仍待验收。
- **P09、P15 接通了定期分区轮检**。后台在没有新评审时固定仓库版本并轮转来源清单。SQLite 和 PostgreSQL 均验证了额度为零时只核对来源、恢复额度后继续剩余分区、独立提取和裁决、补入带固定行号的 Wiki 条目，以及覆盖进度。精确查验与文本搜索分别记录，空查只记状态未知。见 `build/logs/p09-periodic-audit-both.log`。轮检每阶段的进程接管和长期收益仍需验收。
- **P09、P15 接通了未合并知识到期清理**。Wiki 到期立即阻止取回临时知识，后台先封存范围，再删除条目正文、历史版本和临时增量。SQLite 和 PostgreSQL 均用正式评审验证了到期拒绝、无人值守清理、清理回执和主库继续可读。见 `build/logs/p09-workspace-temp-cleanup-both.log`。真实合入、关闭重开和备份恢复仍需验收。
- **P07、P10 接通了技能选择影子对照**。已抽中的评审记录各节点实际加载的技能与对照输入。规则对照复算固定目录，路由对照只调用获准的选择模型并计入后台预算。共用评估作业按工作区和日期汇总共同选择、两侧独有选择与不可比节点。两种数据库已验证正式走路由时，规则对照没有新增模型请求，Admin 统计未包含技能正文或摘要。见 `build/logs/p10-formal-skill-shadow-both.log`。反向分组、共同漏项核验和完整配对仍需验收。
- **P11 与 P12 接通实时订阅和工作区预算视图**。浏览器按最后一个事件序号恢复连接。两个实例之间验证了运行中追加事件和撤销令牌后拒绝续发。预算视图从账本读取当日正式费用、后台限额、预占、结算和未知费用，并显示实际插件数据清理数量。正式入口在两种数据库中均验证了已产生的评审与知识费用，以及未验权和其他工作区的拒绝。统一并发和按用途的积压统计仍需接入。
- **P19 两种部署已通过模型、工具和投递的进程中断演练**。使用编译后的 CLI 和独立服务入口，分别在首次模型请求、工具完成后的下一次模型请求、接收端收到报告后尚未应答时强制结束持有进程。SQLite 重开同一数据目录，PostgreSQL 用两个新进程共用数据库和内容目录。两种部署在租约到期后各保留一份报告。工具回包已保存的场景重用第一次固定 Git 差异的回包。投递未应答的场景接手后只查询一次状态，接收端只收到一次 POST。证据分别在 `build/logs/p19-process-smoke-retest.log`、`build/logs/p19-process-settled-tool.log` 和 `build/logs/p19-process-delivery.log`。
- **P19 补验了受理和报告提交边界**。用本地测试钩子在发行包中精确暂停事务，分别在受理数据与发件箱已写入但事务未提交、受理已提交但 API 未应答、报告已提交但尚未投递时结束进程。SQLite 和 PostgreSQL 各跑三个场景。提交前的状态已回滚，提交后的任务重开服务后自动继续。每个场景都通过正式 API 重投，最终各有一份报告、一份知识增量和一次投递。证据在 `build/logs/p19-admission-report-matrix.log`。
- **P18 接通了固定版本代码搜索和受控公网查询**。正式评审可搜索固定 VCS 版本。启用工作区 SearXNG 绑定后，宿主通过官方 MCP 客户端调用锁定的 `pi-web-access` 子进程，使用独立配置和有限响应。正式入口回归验证了请求只发往回环绑定、出站脱敏、返回外部证据标记，以及评审完成后的报告。见 `build/logs/p18-pi-web-access-review.log`。公网端点、异常重定向和搜索中止仍需验证。
- **P17 接通了单槽临时核查**。正式主审可委派已经读取的代码行，宿主在父会话等待时启动独立受控 Pi 会话。子会话只取得限定行范围和专项提示词。SQLite 和 PostgreSQL 均验证了重复请求复用唯一结果、子会话不再委派、报告按实际请求合计用量，以及 Admin 可查看子节点事件。见 `build/logs/p17-formal-single-slot-delegation-both.log`。当前使用预先选择的受控执行路径，扩展包的逐次模型和工具拦截仍需验收。还需覆盖父子会话进程中断、撤权及迟到回包。
- **P17 补验了同批工具的拒绝回包**。Pi 对目录外的工具给出带原调用 ID 的错误，继续执行同批获准的固定代码搜索和网页查询。下一轮按原调用次序收到三条结果，回环端点只收到一次已授权查询。见 `build/logs/p17-ordered-denied-tool-result.log`。
- **P19 验证了子会话完成后的接管**。父会话等待时，在子会话结果已提交但尚未返回父会话的边界结束进程。SQLite 和 PostgreSQL 的新进程复用该结果，各完成一份报告和一次投递。见 `build/logs/p19-delegation-takeover.log` 中的 SQLite 记录与 `build/logs/p19-delegation-takeover-postgres-isolated.log`。子会话权限撤销、调用失败和迟到回包仍需验收。
- **P05、P17 接通了原生 Pi 压缩的提交边界**。宿主生成摘要前先保存已配对的旧回包，候选压缩在单独内存视图验证输入体积和工具配对。摘要走受控模型出口，实际请求计入用量和整次评审请求额度。新检查点提交失败时，出站屏障拒绝发送。真实 Pi 组件场景已验证空摘要回退、宿主拒绝和已批准上下文恢复，见 `build/logs/p17-pi-compaction.log`。窗口参数支持全局默认值和工作区覆盖，受理时随评审固定。
- **P17、P19 接通了模型的压缩提议和接管**。在两种数据库关闭自动压缩后，模型提议经 Pi 完整工具回包、ACP 范围核验和旧检查点保存后才生成摘要。相同会话再次提议不会增加摘要请求。受保护范围的回归中跳过了模型摘要，评审从原分支继续。发行包在新检查点写入后强制退出，接任进程沿用同一摘要和已确认的工具结果，并成功执行搜索和解压。两边各有一次摘要请求、维护和投递。见 `build/logs/p17-model-compaction-proposal-both.log` 与 `build/logs/p19-model-proposal-takeover-{sqlite,postgres}.log`。
- **P17、P19 补验了上游超窗与压缩节点接管**。真实 Pi 会话遇到明确的上游超窗后压缩并重试一次，再次超窗终止。两种发行包部署均在新压缩检查点提交后终止进程，恢复发送带有已批准的摘要。接任进程第一次请求才遇到超窗的场景也在两种数据库通过，已有读取未重跑。见 `build/logs/p17-context-input-boundary.log`、`build/logs/p19-compaction-takeover-*.log` 和 `build/logs/p19-overflow-takeover-*.log`。分块摘要引用核验仍待完善。
- **P17、P19 接通了 Admin 纠偏与追问**。两种数据库验证了节点漂移拒绝、幂等受理、工具回包后的纠偏、本轮结束后的追问、消费前撤权和到期清理。发行包在纠偏和检查点一起提交后终止进程，接任进程复用该消息及已完成的工具回包，按序消费未处理的追问。每次评审仍只有一次报告、一次投递和一份知识增量。见 `build/logs/p17-review-input-http.log` 和 `build/logs/p19-input-takeover-*.log`。真实 Pi 组件另验证了压缩过程中受理的纠偏可以进入本次恢复请求。
- **P05、P17 接通了工作区模型回退**。机器入口和平台触发统一采用受理时保存的模型链。两种数据库验证 `Retry-After` 的秒数和 HTTP 日期写法、不同限流池之间的切换、同池别名跳过、后续评审沿用共享冷却和耗尽尝试额度后停止。Admin 记录各次发送使用的绑定及切换原因。模型能力协商、等待过程中接管及外部账单仍待验收。
- **P05、P18 接通了部署级模型绑定**。SQLite 和 PostgreSQL 的正式评审均从 OpenAI 兼容主网关切换至独立 Anthropic 网关。后备沿用已配对的工具历史，并继续调用获准工具。未授权工作区受理失败，两边均没有收到请求。出站端点、鉴权头、厂商模型 ID 和缓存费率均逐笔核对。见 `build/logs/p18-independent-model-gateways.log`。发行包在受控网关变更后的接管验证中停止旧任务，新任务正常使用新网关，见 `build/logs/p19-model-binding-takeover-{sqlite,postgres}.log`。其余厂商和流式协议仍需继续验收。
- **P07、P10 补验了规则组的反向技能对照**。首次执行前保存选择模型、目录和摘要代次的指纹，后台重算时须匹配指纹并重验权限。正式规则组照常完成。SQLite 和 PostgreSQL 都验证了同版本能取得对照结果，以及摘要在正式回包前撤销时不再发送模型请求，统计记为不可比。见 `build/logs/p10-skill-shadow-frozen-revocation.log`。整次评审配对、共同遗漏核验和回归分析仍待接入。
- **P17、P19 接通了可选的 billion-context 压缩和找回**。锁定 `billion-context-pi@0.1.83`，隔离进程在内存中评估压缩范围和搜索摘要。SQLite、PostgreSQL 的发行包分别在检查点提交后终止进程，接任进程能搜索旧摘要并分页找回固定源码片段，六次原始读取没有重跑。两种部署各提交一份报告、一项知识增量和一次投递。更换仓库绑定后接任进程停止出站。分支组件用例覆盖祖先隔离、来源条目失效和撤权，仍需验收正式分叉、模型提议压缩和旧详情到期清理。见 `build/logs/p17-bcp-search-branch-policy.log` 与 `build/logs/p19-bcp-recall-takeover-*.log`、`build/logs/p19-bcp-source-revoked-*.log`。
- **P16 补验了专项重试与必需路径阻塞**。两种数据库都通过同一组正式 HTTP 场景。遇到 503 时仅重试迁移专项，主审和回滚专项各执行一次。迁移专项最终失败时，独立专项仍可完成，汇合、核验和报告节点记录阻塞来源，无成功报告或投递。见 `build/logs/p14-p19-vitest.log` 中的 T02、T103 回归。
- **P16 接通了跨文件的同因汇合**。主审沿用已有 `Joiner` 汇合专项按固定源码位置和机制登记的问题。两种数据库均验证迁移与回滚的两个现象只提交一条独立核验。同一位置的不同机制仍各自核验。核验漏读原因行时，问题不会进入报告。Admin 保留两侧的原始位置。见 `build/logs/p16-cross-file-cause-both.log`。影子作业接管及旧尝试迟到后的正式回执仍待验收。
- **C01 补验了正式服务的 SDK 触发路由和已审核插件加载**。SQLite 正式服务通过工作区授权和完整包摘要挂载独立插件，改动入口间接导入的文件、工作区越权或参数不合规均在执行入口前拒绝。旧请求在发布新版本后仍沿用原版本完成受理，新请求由新路由受理。已通过第三方插件原字节验签、拒绝读取上次请求正文，以及发行包检查并加载插件的验证。见 `build/logs/c01-checked-deployment-body-reader.log` 和 `build/logs/c01-cli-artifact-smoke.log`。持久化发布、隔离执行器接入和卸载仍待验收。
- **C01 接通了正式入口的前后钩子**。验证签名、归一化和受理各有独立阶段。正式回归覆盖受理前拒绝时无模型请求、拒绝后钩子收到结果，以及提交后观察钩子出错时仍返回原回执。见 `build/logs/c01-ingress-paired-hooks.log`。
- **P17 接通了工具派发和结果展示的成对钩子**。SQLite 和 PostgreSQL 均通过正式评审回归。前置拒绝保留同一调用 ID，缩小搜索上限与裁剪预览独立生效，扩大上限被拒，后置观察出错后工具没有重跑。运行期间切换到新一代插件时，旧评审继续使用原有策略。两种数据库的发行包也验证了安装只提供钩子的已审核插件并按策略拦截读工具。见 `build/logs/t03-formal-tool-hooks-both.log` 和 `build/logs/t03-cli-policy-*.log`。发布版本和授权在多副本上的恢复、远程流式结果和持久订阅仍待验收。
- **P07、P17 接通了 Admin 手动技能调用**。两种数据库均验证了仅手动技能的正文和名称在确认前不会进入模型请求。工作区控制权限与操作员口令分别校验，跨技能依赖整组确认，重复操作复用原回执。调用在 Pi 的安全边界进入上下文，撤销后迟到的模型回复不会产生成功报告。见 `build/logs/t22-formal-manual-skill-both.log`。仍需验收带此技能的压缩与接管、干净上下文重建、短期交互凭据及技能生命周期钩子。
- **P19 补验了知识维护中断后的接管**。先提交已核对的更新内容和预期版本，再逐条写入主库。SQLite、PostgreSQL 的发行包均在第一条写入提交后终止，接任进程复用已确认的回执并补齐第二条。两条知识各保留一个版本，维护模型只调用一次。见 `build/logs/p19-wiki-claim-recovery-*.log`。轮检和评估作业的进程中断仍需单独验证。
- **P09、P10 复查了同名仓库的知识隔离**。Wiki、CodeGraph、知识维护和轮检共用当前仓库绑定作为隔离范围。两种数据库均保留原提交，改为指向另一个仓库目录，新评审没有收到原目录的 Wiki 内容。重新绑定原目录后，可按原分区检索。见 `build/logs/p10-wiki-scope-both.log`。
- **C02 接通了固定版本搜索和原生 tgrep**。SQLite 和 PostgreSQL 的正式评审均通过 Git 固定提交建索引、重用索引、候选路径回读、归档排除文件续查和二进制不可用后回退。文本扫描区分本页读取缺口和续页。真实 SVN 夹具确认缺少子目录与仓库不可达返回不同结果。两种数据库都验证了并发读者防止提前清理，封存后中断可接管并只移动一次缓存目录。见 `build/logs/c02-formal-native-tgrep-both.log`、`build/logs/c02-pinned-search-coverage.log` 和 `build/logs/c02-shared-search-retirement.log`。Linux 增量发布、多副本异地缓存和真实仓库性能仍待验收。
- **P10 接通了融合检索的成员移除对照**。`compare_member_removal` 与影子检索共用固定样本和后台作业。SQLite 和 PostgreSQL 的正式评审均复查了仅查 Wiki、仅查 CodeGraph 与正式融合的条目差异。索引尚未就绪时单列不可比，后台对照未新增模型请求。Admin 分开显示各成员的得失和耗时。见 `build/logs/p10-marginal-retrieval-both.log`。以缺陷检出率为指标的完整评审配对继续按 T70 验收。
- **P09、P10 接通了 Git 评审的后续知识机会统计**。修改路径匹配和固定 Base 祖先核验在知识检索前完成。同源评审和相同 Head 重提分别验证排除与去重。两种数据库均核对了单项新增前后的检索差异，以及该知识跌出检索结果后仍计入适用机会。Admin 列出适用、查回、可单独移除和对照数。配置支持全局默认和工作区覆盖。见 `build/logs/p10-knowledge-update-ablation-both.log`。依赖更新重放、完整质量配对、按版本的长期指标和 SVN、P4 追溯继续按 T69 验收。
- **P03、P15 接通了正式和后台模型的共用名额**。同一事务预占后台费用和调用名额，评审、摘要、轮检与选择对照共用该边界。两种数据库均验证了后台最多占 12 个名额中的 3 个、等待的正式请求优先、单名额空闲借用和显式关闭。Admin 按用途列出当前占用和等待名额的正式请求。正式入口回归见 `build/logs/p15-capacity-formal-regression.log`。后台积压时长、完整配对和各模型端点独立限额仍待补齐。
- **P03、P15 补齐了跨日预占和迟到回执**。每次付费请求按原 UTC 日期登记。后台费用未结时继续占用可用额度，Admin 单列往日未结金额。可靠回执清除预占，递增回执版本修正原日金额，重复和旧回执不影响结算。SQLite 和 PostgreSQL 均通过接手后结算、迟到覆盖和重复回执回归，见 `build/logs/p15-model-capacity-late-receipts.log`。外部账单接入仍待验收。
- **P18 接通了 GitHub 和 Gitea 的 PR 与 issue 回复**。宿主在受理时固定评论仓库、编号与通道，报告提交后通过受控 HTTP 出口发送平台插件渲染的正文。SQLite 和 PostgreSQL 均通过签名 PR 入口、API issue 入口、重复投递和平台返回数字评论 ID 的回归。普通推送跳过评论通道。见 `build/logs/p18-formal-forge-comments.log`。真实平台账号、管理 issue、行内建议评论和其他通道仍待验收。
- **P18 接通了 GitLab 的合并请求和 issue 评论**。沿用受控投递与回执账本。SQLite 和 PostgreSQL 的正式入口均验证签名、超时签名拒绝、仓库和工作区授权、签名事件 ID 去重、含子组的项目路径和按目标类型选择接口。见 `build/logs/p18-formal-gitlab-and-retention-both.log`。实际 GitLab 实例及托管工单继续验收。
- **P08、P18 复查了 GitLab 工单入口和原有托管工单**。普通工单回调沿用可信版本和脱敏分析流程，两种数据库核对了重投、保密工单拒绝进入模型，以及按项目内编号投递一条回复。托管问题工单的组件用例不足以证明正式装配，仍需从发布配置验证创建、按固定源码核对后关闭、复发、作者指派和不确定回执对账。
- **P18 补验了 MCP 会话失效后的只读恢复**。SQLite 和 PostgreSQL 的正式评审在旧会话的调用收到 404 后重新握手、分页核对目录，接收端只执行一次读取。模型沿用原调用 ID 得到结果。SDK 回环另验目录变更通知、重连后 schema 变化与回复丢失。见 `build/logs/p18-mcp-formal-session-renewal-both.log` 和 `build/logs/p18-mcp-session-renewal.log`。评审进程更换后的远程目录固定、受控 stdio 和写操作对账继续按 T12、T110 验收。
- **P18、P19 固定了外部工具绑定**。评审受理时记录 MCP 与公网搜索配置摘要，实际发送前复验授权和工作租约。两种发行包部署都在首轮模型请求发出后终止进程，换掉 MCP 端点再接手。旧评审没有到达替换端点，也没有再次发送模型请求。新评审正常向新端点发现工具。见 `build/logs/p19-mcp-binding-takeover-{sqlite,postgres}.log`。
- **P14 补齐了分支删除后的受理重投**。先核对已验证的事件请求，再解析尚未受理的版本。业务去重命中时也保存事件与评审的关联。两种数据库验证了原分支删除并重启服务后仍返回原评审，同一键修改输入返回 409，不同输出目标各有一份评审。仅有提交权限的令牌收到去重回执。见 `build/logs/p14-admission-replay-and-forge-both.log`。
- **P18、P19 接入真实的本机 Gitea 验收**。Gitea 1.25.4 原生服务产生签名推送回调。两种发行包部署均受理、识别原请求重投并拒绝无效签名。通过机器 API 受理的 issue 评审将评论写入 Gitea，GET 核对到原评论 ID。见 `build/logs/p19-real-gitea-push-issue-{sqlite,postgres}.log`。原生工单与 PR 后续验证见下方记录。
- **P19 验证了同一 MCP 端点的进程接管**。先完成一次远程读取，再在下一轮模型请求发出后终止发行包。配置和目录一致时，SQLite、PostgreSQL 各复用一次原工具结果并保持调用 ID，远程只执行一次读取。端点相同但工具参数变化时，接任者只发现目录，随后阻断续跑。见 `build/logs/p19-mcp-result-takeover-{sqlite,postgres}.log` 和 `build/logs/p19-mcp-catalog-takeover-{sqlite,postgres}.log`。
- **C01、P12 接通了已审核插件的安装 ID**。来自同一工作区、实例和插件包的配置更新与重启沿用控制库记录。发行包的 SQLite 重启与 PostgreSQL 双实例首次启动均通过，改后路由生效。卸载排程拒绝未绑定的插件，重复请求沿用原期限。见 `build/logs/p19-plugin-installation-identity-{sqlite,postgres}.log` 和 `build/logs/p12-stable-plugin-installations.log`。
- **C01、P12 接通了第三方触发插件的正式卸载**。无私有数据、钩子和依赖方的实例支持授权预览、版本核对和持久回执。SQLite 和 PostgreSQL 均通过重复操作、已开始的回调被拦截、旧插件树释放、重启及同包其他工作区继续服务的测试。已在 CLI 提供的中英文管理页通过桌面和窄屏操作验收。见 `build/logs/p12-durable-trigger-uninstall-both.log` 与 `build/logs/p12-trigger-uninstall-browser.log`。私有数据移交、同名重装和升级继续验收。
- **C01、P12 接通了私有文件数据集的正式封存**。由已审核的触发插件在两个工作区通过 SDK 写入文件。Admin 卸载一个实例时，在同一事务保存安装撤销、回执和清理计划。SQLite 和 PostgreSQL 均验证了换实例和跨工作区拒读、提高配置期限后仍按原期限清理，以及其他工作区继续访问其内容。见 `build/logs/p12-owned-dataset-uninstall-both.log`。
- **P12 补验了分批迁移的恢复与回执**。数据管理器在两种数据库均验证了核验失败后复用已完成批次、重放完成回执、阻断循环游标和期间写入后的旧来源，以及清理到期数据集时删除迁移记录。正式包的候选数据切换和同名重装仍需验收。见 `build/logs/p12-migration-receipts-and-purge.log`。
- **P12 补验了已封存数据的配置缩短**。部署默认与工作区覆盖共用 0 至 30 天上限。SQLite 和 PostgreSQL 都在重启时将已封存的数据期限从两天收紧到一天，再调长配置也沿用较早的截止时间。到期立即拒绝解密，后台核验删除。见 `build/logs/p12-retention-config-both.log`。
- **P09 补验了同版本 Git PR 的临时知识取回**。SQLite 和 PostgreSQL 均通过真实 Git 与正式机器 API 验证同一身份重评时取回证据，另一平台实例、伪造同名来源的另一令牌、Fork、可信目标缺失、Head 变化及到期时均不读取。移除工作区配置并重启后，后台按原记录删除条目和历史。见 `build/logs/p09-temp-wiki-retention-both.log`。跨版本重验、平台关闭和重开事件、P4 与 SVN 正式复用仍待验收。
- **P06、P19 补验了真实 P4 同号重新搁置**。P4D 2025.1 的授权视图中，固定文件清单和差异后再受理。SQLite 和 PostgreSQL 均通过正式 API 向模型加载已提交的 Base 规则，同号替换后以新版本创建新评审，继续命中 Base 资源缓存。旧评审的事件重投返回旧回执，读取旧差异及文件时拦截新内容。见 `build/logs/p19-native-p4-shelf-{sqlite,postgres}.log`。多层历史流、标签和权限变更继续验收。
- **P10 补验了非空一致结果抽检**。SQLite 和 PostgreSQL 均以固定 Base 抽取独立事实。空结果与非空一致结果分开入账，后一组实测一项均覆盖、一项均遗漏、一项无法判定。正式统计未附带事实正文，Wiki 版本没有被评估改写。见 `build/logs/p10-nonempty-agreement-audit-both.log`。
- **P10、P19 补验了抽检作业接管**。两种数据库都在事实提取检查点提交后暂停原消费者。新实例取得租约后只请求证据核对，恢复原实例后仍只有一次核对请求和一份汇总。见 `build/logs/p19-audit-checkpoint-and-pg-isolation.log`。
- **P07、P19 接通了技能的完整评审配对**。两种数据库均从正式入口固定代码、资源和知识，后台使用同一个 Graph 与 Pi 入口完成另一种技能策略的评审。对照模型等待时，正式报告已投递。对照报告的费用与后台账单一致，详情和正式评审共用到期日。见 `build/logs/p19-t53-skill-pair-both.log`。跨进程故障、专项差异和独立检查项还需补验。
- **P10、P19 接通了知识库完整评审配对**。SQLite 和 PostgreSQL 均在关闭影子检索时独立抽取完整对照。两种部署都确认了精确 Base 索引、另一组实际读到的知识、索引未就绪时的不可比原因，以及副本独有的发现和后台账单。对照等待时正式报告已投递。见 `build/logs/p19-knowledge-paired-review-findings.log`。仍需补验配对进程接管、同批独立标注的四组对照及真实长期收益。
- **C02、P19 补验了 Gitea 原生工单回调**。两种发行包部署接收 Gitea 1.25.4 发送的原生回调，固定可信分支。无效签名被拒绝，重投沿用同一评审，工单正文中的测试密钥在进入模型前已遮蔽。Gitea 只收到一条评论，GET 查到的评论 ID 与宿主回执一致。见 `build/logs/p19-native-gitea-issue-{sqlite,postgres}.log`。工单自动关闭策略仍待整体验收。
- **C06 核对了设计文档的仓库内链接**。逐个检查了 665 个相对链接。当前行为指向实际入口或覆盖用例，P01 原版基准保留可检索的历史提交。两种语言的 Gitea 接入示例使用当前工作区配置。
- **P09、P19 补上了单项知识更新后的完整对照**。两种数据库均从后续 Git 评审出发，排除 Wiki 的一项新增。完整对照复用移除该条知识后的检索检查点，固定同一份代码、资源和知识版本。验证了两侧收到的知识与实际报告差异、同一 Head 只生成一份对照，以及没有查回的更新仍计入适用机会。见 `build/logs/p19-wiki-full-update-both.log`。
- **C02、P19 补验了真实 Gitea PR**。本机 Git for Windows 无法启动子 shell。夹具通过回环 Git HTTP 传输完成临时仓库读写，使用只针对测试仓库的空 Git 钩子目录。Gitea 1.25.4 仍由自身创建 PR、发出并签名回调。两种发行包部署核对受理、重投、签名拒绝和真实 PR 评论 ID。见 `build/logs/p19-native-gitea-pr-final-{sqlite,postgres}.log`。
- **P07、P19 接通了技能共同遗漏抽检**。两种数据库在正式入口提交两组均未选择的样本。获准的独立模型先从固定 Base 列出检查项，再读自动技能的作者说明。分别核对路径过滤、没有对应说明和待复核三类结果，同时验证手动技能信息未泄露及独立账单。见 `build/logs/p19-skill-common-audit-both.log`。仍需复查等价与依赖组合、正式报告漏项和跨进程接管。
- **C02、P19 接通了 Slack 和 Discord 的摘要输出**。在两种数据库的正式评审中验证了双语模板、Slack 正常回执与 Discord 消息 ID，并确认未知回执在重启后未重投。凭据变更时，旧绑定拒发且无请求到达新地址，持久记录只保存绑定摘要。见 `build/logs/p19-native-im-webhooks-both.log`。真实账号、其他 IM 输出及回调仍需验收。
- **C02、P19 接通了飞书和企业微信的摘要输出**。两种数据库的回环用例同时核对四种通道的确认条件、飞书签名轮换后拒发、企业微信文本长度和重启后的未知回执。飞书签名在发送时生成，URL、密钥和签名均未写入投递记录。见 `build/logs/p19-im-webhooks-four-both.log`。真实账号、Telegram 和各 IM 的回调继续验收。
- **C02、P19 接通了 Telegram 机器人的摘要输出**。同一套投递流程核对聊天 ID、消息 ID、错发回执保留待确认、令牌轮换拒发和重启不重投。两种数据库均通过回环用例。见 `build/logs/p19-im-telegram-both.log`。真实机器人及其回调待联调。
- **P07、P19 接通了技能改进线索归并**。两种数据库各提交两次同一固定变更。Admin 记录两次核查、各自费用及唯一一项有依据的候选过滤线索。手动技能的说明未发送给模型，目录中的该项限制也使缺少说明的结果留待人工核对。分析阶段沿用已有审核请求。见 `build/logs/p19-skill-analysis-independent-both.log`。候选、草稿、跨版本归并和隔离验收继续推进。
- **P11、P12 核对了统计显示和建议导出权限**。桌面英文和窄屏中文均显示技能线索数、共同遗漏及知识轮检数值。技能核查模板已列入管理页。建议接口用受控样本验证授权列表、单项导出、跨工作区拒绝和无自动应用入口。见 `build/logs/p19-skill-improvement-browser-both.log` 和 `build/logs/p19-skill-suggestions-admin-auth.log`。真实建议记录、撤权清理、重验继续验收。
- **P07、P12、P19 接通缺失技能草稿**。SQLite 和 PostgreSQL 的正式 API 用例覆盖同一变更重提、同一差异的不同提交以及第二份独立差异。后台只起草一次，Admin 核对了查看、导出审计和到期拒绝。定时清理删除了加密正文。临时仓库没有新增文件，后续正式模型请求没有加载草稿。见 `build/logs/p19-missing-skill-draft-both.log`。已有技能的修改建议和隔离验证继续实施。
- **P07、P19 核对了草稿撤权与并发写入**。两种数据库均验证了来源撤权后草稿即不可读，后台提前删除草稿及其记录，评审的其他详情按原保留期管理。PostgreSQL 回归中，评审结束与评估写入曾撞到同一条记录。修复后，短事务冲突只重新提交元数据，已上传的对象得到复用。见 `build/logs/p19-skill-draft-revocation-cleanup.log`。来源换版、进程接手及备份导入继续验收。
- **P07、P19 补验了撤权后的技能摘要回复**。摘要模型发送前复查可信版本和资源权限，收到回复后再复查。SQLite 和 PostgreSQL 都让请求先发出，再撤销资源快照并返回模型响应，后台拒绝发布。新快照按撤销序号重新核对已保存的摘要。见 `build/logs/p19-skill-summary-late-revoked-both.log`。
- **P07、P12、P19 接通了已有技能的路径建议**。两种数据库的 Git 用例都从两份独立差异核对同一项技能的路径过滤，并只登记一份窄范围追加建议。维护者可以导出前后对照。后续正式评审仍读取仓库原规则，后台无需为这条路径建议追加模型请求。见 `build/logs/p19-skill-path-advice-both.log`。SVN、P4、跨目录反例和隔离验证继续验收。
- **P10、P19 复查了知识策略的灰度状态**。SQLite 和 PostgreSQL 均核对了授权参数范围、候选保存、重启后结算、缺账单与样本不足时等待，以及严重退化、权限变化和到期后保留稳定参数。旧试验的结果不能发布新试验的参数。见 `build/logs/p19-knowledge-canary-transition-both.log`。正式流量分组、留出样本和主库追平仍须接通后验收。
- **P10、P19 补验了融合对重复与冲突的处理**。同一库用不同编号重复返回同一事实时，排序与引用保持一致。不同库返回编号相同而陈述相反的事实时，两项都保留，撤销的来源从融合输入中滤除。见 `build/logs/p19-knowledge-fusion-metamorphic.log`。隔离的建索引和模型使用回归继续验收。
- **P07、P19 接通了技能描述建议**。规则能选中而模型路由反复遗漏的技能，须有两份独立差异支持。只向批准的模型链发送当前技能的作者说明与正文，从引用核对能否补充原描述。两种数据库均验证了建议导出、费用和到期处理，以及后续正式评审仍读取仓库原件。见 `build/logs/p19-description-and-backend-metrics-both.log`。摘要单项建议、跨工作区反例及隔离重验继续验收。
- **P07、P19 修正了留出分组**。共享分组代码按问题家族和固定种子分配。增加新家族或重新排序不会移动旧样本，重复样本只计一次。见 `build/logs/p19-holdout-stable-split.log`。正式验收仍须验证家族识别、留出集访问与消耗记录。
- **P10、P19 补上了按知识库计量的查询指标**。两种数据库的正式评审验收了 Wiki 与 CodeGraph 的调用次数、后台对照标签与耗时直方图。导出的指标不含工作区 ID 或代码路径。见 `build/logs/p19-description-and-backend-metrics-both.log`。工作区内历史查询、资源消耗和 Admin 筛选继续验收。
- **C01、P10、P19 接通了外部评分插件**。两种数据库均从已审核的独立包加载评分贡献。共同遗漏核验只传匿名检查状态，跨消费者接管后仍只登记一份有效指标。测试插件返回的伪造宿主指标被拒绝，工作区统计保留内置评估和实际账单。同一轮还核对了未启用技能描述建议的工作区拒绝导出另一工作区的建议。见 `build/logs/p19-hosted-scorer-and-skill-scope-both.log`。
- **P10、P19 核对了评分接管和双语显示**。SQLite 夹具在事实提取后接管，PostgreSQL 夹具在覆盖判断后接管。恢复使用原检查点，评估模型调用次数和指标登记次数均可核对。两种浏览器尺寸下都显示了已批准评分的分子、分母和可比数。见 `build/logs/p19-canary-and-score-takeover-both.log` 与 `build/logs/p19-external-score-browser-recovery.log`。
- **P10、P19 接通了灰度参数到正式检索的路径**。两种数据库的 Git 用例预先登记已通过影子验证的候选。相同源码和 Wiki 版本在候选组实际只向模型提供一条事实，模拟严重退化并回退后恢复两条，Wiki 的增量版本保持可查。结算记录与策略一并提交。见 `build/logs/p19-canary-decision-and-selection-both.log` 与 `build/logs/p19-canary-and-score-takeover-both.log`。真实候选生成、独立留出执行和按初始分组评价收益继续验收。
- **P07、P10、P19 复查了费用和评估记录**。SQLite 和 PostgreSQL 各用同一固定差异受理 20 次正式评审。回环模型端点收到 20 次主评审和 20 次技能选择请求，Admin 账本登记 40 次，技能选择统计共 20 次可比对照。描述建议使用独立提示词和模型用途，即使关闭日常摘要也遵循建议的授权。评分插件的无效回包只登记已声明指标的不可用状态，正式检索同时记录灰度分组和实际使用的参数组。见 `build/logs/p19-counts-and-description-boundaries-first.log` 与 `build/logs/p19-skill-description-quotation.log`。独立标注、试验收益及留出验收继续实施。
- **P07、P12、P19 分开核对了评审、固定变更和有效标注**。两种数据库各用同一补丁完成 20 次评审。正式请求 40 次，另有独立事实提取和覆盖复核各一次，最终归并为 1 项固定变更和 1 项有效标注。仅进入优化组的补丁可参与生成技能建议。两份独立留出补丁仍能完成评估，后台未生成建议或交给生成作业的证明材料。见 `build/logs/p19-eval-protected-samples-first.log`。
- **P02、C01 复查了跨进程调用边界**。已取消和已过期的请求在写入前结束。传输发送失败时释放请求名额。现有 HTTP 输出插件继续通过进程内和跨进程的对账用例。见 `build/logs/p19-framed-peer-contract.log`。部署可信边界仍按容器和远程插件场景单独验收。
- **P07、P10、P19 接通了作者说明路由和打包遗漏复查**。两种数据库均通过只使用作者说明选择技能、选中后才加载正文以及资源撤权后阻断对应回放的用例。知识用例实测两条事实已通过融合并进入排序结果，因打包额度没有送达。后台另行复查，并在同一工作区统计中登记两个打包遗漏。见 `build/logs/p19-packing-and-author-direct.log`。配对复跑同时核对了摘要预热期间的选择失败和后续一次完整对照，见 `build/logs/p19-author-routing-pairing-recon-both.log`。跨进程连接断开也已验证会结束调用并取消在途处理，见 `build/logs/p19-transport-disconnect-contract.log`。
- **P06、P09、P19 补验了 SVN 和 P4 的定期轮检**。两种数据库各接入一个本机 SVN 仓库和一个 P4 Stream。后台自动固定 SVN revision 1 及 P4 已提交的 changelist 2。零费用额度时只核实单元来源，额度恢复后完成两个分区，并分别写入一条保留版本及行号的 Wiki 事实。第二轮分别更新到 SVN revision 2 和 P4 changelist 3，两条 Wiki 事实沿用各自 ID，保留两个历史版本。每套部署两轮合计四次提取、四次裁决。见 `build/logs/p19-native-audit-revision-{sqlite,postgres}.log`。
- **P10、P19 补验了大文件切片与无新提交的下一轮轮检**。两种数据库均按原文件字节核对分母，保留第 901 行的引用。在配置的周期过后，对同一提交再次提取，已验证的 Wiki 事实沿用原版本。见 `build/logs/p19-audit-slicing-and-same-revision-both.log` 与 `build/logs/p19-audit-slicing-unit.log`。
- **P10、P19 接通了知识打包候选的独立验证**。优化样本找回两项已确认的遗漏后登记候选。两种数据库均用另一份固定补丁核对同一候选，原有检查在两侧均保留，重复评审各组只计一次。未登记候选前仍进行共同遗漏核查。见 `build/logs/p19-packing-independent-validation-second.log`。后续独立留出、完整评审配对与自动灰度仍需验收。
- **P10、P19 接通了知识打包方案的影子对照**。候选在原有额度和固定知识版本下跳过放不下的条目，继续检查后面的条目。两种数据库均验证候选多送达两项独立核实的事实。同一补丁重评仍只登记一次候选对照。组件通过候选授权和发布记录检查。见 `build/logs/p19-packing-shadow-and-shared-sampling-first.log` 与 `build/logs/p19-packing-strategy-canary-state.log`。验证组、独立留出及正式质量收益继续验收。
- **P16、P19 补验了任务计划的版本切换**。实际 CLI 由主审请求新核查，双语浏览器在断线重连后能切换两版计划，核对复用的主审、专项依赖和模型回包。SQLite、PostgreSQL 的正式失败用例同时核对了失败节点、已完成的独立节点和依赖阻塞状态。见 `build/logs/p19-browser-plan-versions-first.log` 与 `build/logs/p19-formal-node-states-both.log`。
- **P15 接通了单进程内多个评审消费者**。用正式 API 在 SQLite 和 PostgreSQL 各提交三次评审，配置的两个消费者同时运行，第三次等待，释放后逐一完成并按实际调用入账。每个消费者沿用当前的租约和模型预算。见 `build/logs/p15-configured-review-workers-both.log`。
- **C01、T90 接通了已审核的 SDK HTTP 输出**。SQLite 和 PostgreSQL 均用独立包验证通道审批、正式报告的异步回执与重启对账。更换实例参数后，旧投递保留已有状态和原绑定，插件试图为其他报告准备内容时，出口拒绝调用。见 `build/logs/c01-hosted-output-both.log`。
- **早期阶段回归发现的缺口**。正式入口按工作区配置本地 Git 仓库。Git、SVN、P4 的 VCS 调用传递固定仓库，SVN 同时保留经核对的子路径。执行详情按工作区冻结保留天数，读取与清理按游标分页，已补超过 1,000 条事件及跨运行分页的回归用例。SQLite 和 PostgreSQL 均已验证本地文件后端按工作区卸载期限清理并复查结果。有效配置与已挂载路由的管理接口已接入工作区授权。正式触发器、平台输出绑定、外部存储清理、自动登记卸载与配对评估仍需端到端验证。
- **P14、P15 补齐存储契约、租约续期与启动资格检查**。PostgreSQL 补齐持久 `staged` 配置表、`schema_migrations` 表与 `sessionStore` 旋转/撤销/清扫，并修复字面量前缀扫描转义；Redis 队列补齐工作区隔离、去重与到期严格拒写；全部六个后台队列消费入口统一接入 `withLeaseHeartbeat` 自动续租；未通过进程内信任的隔离插件统一走包产物与 Wire v1 子进程执行器，启动阶段自动执行迁移并核验私有正文存储资格；`PluginDataManager` 补齐同包重装新建安装 ID、数据移交、缩短封存期限与到期前恢复。`p14-storage-queue.test.ts` 与 `c03-storage-and-sandbox.test.ts` 在 SQLite、真实 PostgreSQL 与真实 Redis 全部通过。
- **P16 补验两版计划（M/A/B/C/S/V/D）全链路**。轻量 Graph 调度器支持 `waiting_retry` 槽位释放与 `shouldReplan` 提前中断（跳过旧版 `D1`），计划版本化节点与时间线持久化 `reusedFrom` 原始尝试引用，循环保护计数按计划版本隔离，影子专项结果保存 `allowFinished` 检查点防止接管重发模型。`packages/server/test/p16-two-version-plan.test.ts` 在 SQLite 与真实 PostgreSQL 均完整复现 `M/A/B` 并发、`B` 遇 `429` 退避且不阻断 `A`、核验节点 `V` 触发 v2 跳过 `D1`、v2 复用 v1 节点并带溯源、新增 `C` 依赖 `A` 且写入最终报告。
- **P17 补齐前缀缓存诊断、压缩差异与循环保护冗余额度**。`plugins/engine/pi` 接入 `createPrefixPolicy` / `validateCacheUsage` 与三段稳定前缀标记，写入 `context.prefix_observed` 事件；压缩检查点保留 `summaryPreview`/`summaryBytes` 差异信息；恢复时发现未配对 `toolCall` 显式返回 `errors.pi_unpaired_tool_call_recovery_blocked` 阻止盲目重放；评审流水线接通 `+20%` 向上取整冗余额度批准（`loop_guard.redundancy_approved`）、第 3/5 轮空转收尾引导与主动取消传播。
- **P18 扩展 8 类模型流式协议、动态平台/VCS 路由与托管问题工单**。OpenAI 兼容、Anthropic 与 Gemini/Vertex 均支持真实 SSE 增量流解析（含 JSON 回退）；补齐 Gemini/Vertex 工具序列化与 Bedrock 工具定义、`cachePoint` 及 AWS SigV4 签名；宿主配置与 `configured-plugins.ts` 动态挂载全部 8 类平台（GitHub/Gitea/GitLab/企业微信/飞书/Slack/Discord/Telegram）及 SVN/P4 HTTP 钩子路由；输出通道支持 `mode: problem_issue` 托管问题工单跨提交开启、关闭与复发对账；模型调用发射 `review.model_call` OTLP 链路；脚本输出终止整棵子进程树；后台定时回收过期且未固定的 CodeGraph 索引。见 `packages/server/test/p18-providers-triggers-outputs.test.ts`。
- **P07、P10 补齐持续评估与自动优化闭环**。技能路由修复 10,000 槽位无偏取模，补齐 Horvitz-Thompson 加权漏选估计（`26%`）、按变更聚类的 95% 置信区间、SRM 卡方检验与 T55 消融依赖不可用标记；路由关闭或比例为 0 时停发付费摘要，摘要留存清理接通真实对象存储删除适配器；技能建议补齐 `summary`/`body` 类型与维护者手动修改后的独立复验。知识库补齐 7 环节遗漏定位、`evaluateMultiKbSchemes`（`70/79/77/85` 与 `+6/+8` 双向边际贡献）、`computeKnowledgeLearningImpact`（`40%`、`3/1`、`+2`）、打包增益自动触发 10% 灰度策略（无需人工确认），以及 `reconcileTemporaryScopes` 合入重验/关闭撤销/回归隔离回滚。见 `packages/knowledge/test/p10-skills-knowledge-eval-loop.test.ts`。
- **P11、P12、P19 落地四张 Admin 设计稿与双库全量门禁复验**。管理端完整实现 `review-live.svg`、`review-replay.svg`、`skill-comparison.svg`、`knowledge-comparison.svg` 对应的中英文桌面与窄屏页面：运行概览 5 页签、暂停/恢复跟随、乱序补洞、429 重试卡、工具调用三阶段视图、压缩差异、保留期 410 后继续展示非正文摘要、工作区取消鉴权、原地切语保留当前会话，以及技能 25%/26% 漏选公式和知识库动态基线切换与缺陷下钻。真实 Chromium（`pnpm test:browser`，`build/logs/p19-browser-e2e.log`）17/17 通过。
- **P19 深度边缘、独立 OS 进程双库恢复与协议闭环（工作块 1）**。新增受控官方 MCP `stdio` 客户端 `createOfficialStdioMcpBackend`（隔离宿主凭据、硬字节截断与 `nextCursor` 分页、写操作意图账本防重放），并修复 `packages/server/src/bootstrap/model-bindings.ts` 省略 `modelEndpoint` 时的空值保护。`packages/server/test/p19-deep-edge-and-cross-process.test.ts` 在 SQLite 与真实 PostgreSQL 5/5 全部通过（`build/logs/p19-work-block-1.log`）：覆盖编译后独立 CLI OS 进程的 SQLite `SIGKILL` 重启恢复与 PostgreSQL 双 OS 进程实况 SSE/去重、真实 MCP `stdio` 子进程、Wire v1 独立子进程插件与紧急撤权、`PluginDataManager` 同名重装移交与 FS+S3 跨后端离线补扫及删除账本防复活、模型切窗重算、仅手动技能分支隔离、四组知识方案边际贡献（`+6/+8`）与 `40%` 后续采用、授权自动灰度与严重退化自动回退、`405` 技能拒绝直接应用与 `403` 越权发布阻断（T96）、T104 并发修订 CAS、T25/T107 跨重启冷却与 T20 反馈去重。
- **P19 WSL Linux 原生权限、tgrep 1.2.7、Podman 沙箱与 TLS 服务验收（工作块 2）**。在 WSL2 Linux（`6.18.58.1`、`node v24.21.0`、无根 `podman 5.4.2`、原生 `tgrep 1.2.7`）通过 `tests/services/with-deployment-services.sh` 拉起真实 PostgreSQL SCRAM/TLS/角色、Redis TLS/ACL/AOF 与 SVN HTTPS/authz 服务，`build/logs/p19-wsl-linux-suite.log` 全部 0 失败、0 跳过通过：`deploy-private-permissions.test.ts`（2/2 POSIX 私有权限）、`plugins/sandbox/container/test/p19-wsl-container-sandbox.test.ts`（1/1 真实无根 Podman `--read-only --network none` 只读网络隔离）、`p08-script-output.test.ts`（1/1 POSIX 脚本沙箱）、`c03-storage-and-sandbox.test.ts`（4/4 PG/Redis TLS）、`p19-deep-edge-and-cross-process.test.ts`（5/5 Linux 独立 OS 进程双库恢复）以及 T111 原生 `tgrep 1.2.7` SQLite+PostgreSQL 索引与回退回归。
- **P19 真实商用模型提供方实测（工作块 3）**。实测发现并修复 `plugins/model/openai-compatible` 与 `plugins/model/providers` 对已含版本后缀（如 `/paas/v4`、`/coding/v1`）的 `baseUrl` 重复拼接 `/v1` 导致 `404` 的真实生产缺陷，并补齐 `tests/services/with-local-secrets.mjs` 路由。`packages/server/test/p19-real-commercial-llm-live.test.ts` 在严格脱敏与有界 token 限额下通过全部四组真实商用端点（`build/logs/p19-real-commercial-llm.log`，零凭据泄漏）：`zhipu`（`glm-5.3-flash`）OpenAI 兼容与 Anthropic 协议 SSE 流式与工具调用、两轮稳定前缀缓存实测（OpenAI 协议第二轮 `cacheReadTokens=2304/2391`，命中率 `96.4%`，单次成本由 `2847` 降至 `1028` 微美元；Anthropic 网关实测 `cacheReadTokens=0` 如实记录）；`kimi_coding_backup`（`kimi-for-coding`）OpenAI 兼容与 Anthropic 协议 SSE 流式推理（`reasoning_delta`）、工具调用与两轮高命中前缀缓存（OpenAI `2454/2535 = 96.8%`、Anthropic `2454/2508 = 97.8%`）；真实 Pi 1.9.0 会话完成 `read_policy` 只读工具调用与双轮确认并触发 `context.prefix_observed`，以及发送前主动取消验证。小型固定样本对照仅验证行为与口径，不替代大规模留出集人工标注评测。
- **P19 本机真实 Perforce P4D 2026.1 只读与双库评审验收（工作块 4）**。遵循最小拉取边界（只读，严禁全仓 `sync` 与远端写入），在 `ssl:speedtest.net.p4.w-oa.com:8666`（流 `//Prx/Prx_Main`、`fixed_view` 严格限定 `Source/LyraGame/{Character,Tests/Characters,VoxelVisibility}/...`）上通过 `packages/server/test/p19-real-p4-live.test.ts`（`build/logs/p19-real-p4-live.log`）：核对跨工作区隔离拒绝、已提交 CL `@11583` 自动解析真实基线 `@11575` 与两份 C++ 变更文件（`5075` 字节真实 diff）、路径穿越拦截、搁置变更 `@=9974` 双哈希固定与视图外 `Docs/System/...` 严格排除，以及 SQLite 与真实 PostgreSQL 双库正式端到端 P4 评审均 `completed`。除“公网正式环境下的真实第三方代码托管与 IM 平台联调及生产切流”外，本执行计划全部实施批次均已关闭。

### 两种部署怎样对照

| 条件 | 单机 SQLite | 多实例 PostgreSQL |
| --- | --- | --- |
| 启动 | 空目录、一个服务进程、本地数据库文件与文件存储。停用 Redis、独立队列和外部工作流服务 | 空库、两个服务实例、共用事务库和内容存储。先关闭可选缓存和通知，再单独测试丢失唤醒 |
| 接管 | 强制退出后重开同一数据目录，丢弃全部进程内状态 | 暂停持有租约的实例，另一实例接管后再恢复原实例 |
| 核对 | 从正式入口观察领取、回放、投递、后台维护和到期清理 | 用同一测试入口和断言，额外检查跨实例竞争、重连和旧进程迟到的写入 |

1. 先固定代码、可信资源、知识快照、分组和模拟模型的响应。跑一条普通评审和一条含两个专项的评审，再加入取消、超时、重投和外部回执丢失。两种部署只替换存储绑定和进程数量。
2. 对齐业务键，剔除生成的 ID、时刻和独立分支的完成顺序，对比正式发现、必需覆盖、未覆盖范围、模型与工具调用、费用、知识变化和每个目标的外部结果。单独检查依赖先后、等待原因与恢复位置，不能用最终文字一致代替过程验收。
3. 保存服务启动参数、存储版本、计划和尝试记录，以及模型、工具和投递接收端的脱敏记录。用受控时钟验证完整时限，另做跨多个真实租期的进程试验。模拟连接池、内存检查点和进程内直接调用只用于组件测试。真实 PostgreSQL 未运行时，该项保持待验。
4. 用[性能回归场景](#端到端验收)对照单主审开销和多专项耗时，记录队列等待、续租失败、恢复时间、重复发送和费用差异。升级第三方依赖时复跑对应样本，既有首版能力不得因适配困难降为样例。

### 本机负载复查

用同一个 4,096 文件的 Git 仓库复跑冷启动、缓存命中、96 文件变更、14 次模型请求和 24 次并发评审。每种部署完成 33 次评审和 33 笔投递，24 次重投沿用原回执。回环服务核对了 78 次模型请求和 7,800 微美元的模拟账单。变更 `plugin_platform.review_workers` 后用同一输入和响应复跑，模型请求数、投递数和费用一致。

| 部署 | 单消费者并发批次完成时延 p95 | 每实例四个消费者完成时延 p95 | 每秒完成评审数（四个消费者） |
| --- | ---: | ---: | ---: |
| 单机 SQLite | 34.156 秒 | 13.557 秒 | 1.756 |
| PostgreSQL 双实例 | 21.955 秒 | 11.375 秒 | 2.090 |

本机样本的两台 PostgreSQL 服务实例共用一个 Node 进程，独立数据库进程的资源占用另计。`build/logs/p19-local-load-{sqlite,postgres}.log` 记录各阶段的时延、资源缓存命中、服务进程内存和内容目录用量。真实模型、跨主机和持续运行容量继续验收。

另用 P01 的三文件样本各执行 12 组冷、热读取。核对路径、状态和差异内容后，合并 Git 版本与变更命令将改造版冷跑 p95 从 454 毫秒降到 166 毫秒，P01 同机重测为 89 毫秒。跟踪仍有差距的版本验证与读取开销，见 `build/logs/p19-p01-git-comparison.log`。

## 交付边界

| 交付范围 | 首版验收标准 |
| --- | --- |
| 现有能力迁移 | 当前在用的所有模型提供方、触发入口、VCS 适配器、输出渠道、认证授权、评审工具、评审流程、存储、可观测性、Pi 扩展包和管理功能全部通过 SDK 装配；允许重新设计旧配置、接口与目录 |
| 新增正式能力 | 交付脚本输出、远程 HTTP 输出、默认 LLM Wiki、可选 CodeGraph、多库对比评测、评审后增量自动维护、定期分区轮检、并发专项、上下文缓存管理与完整执行回放；`billion-context` 作为独立会话压缩插件正式实现，不参与知识库对比 |
| 技能路由评估 | 首版交付技能选择影子评估、完整评审配对评估、共同遗漏检测及 Admin 对照页面。消融实验随离线评测交付，仅在固定回归集上运行 |
| 技能自循环改进 | 交付摘要、描述、路径和正文的修改建议、新技能草稿、隔离验证和后续复查。有权限的维护者自行修改或提交到仓库，系统不代为应用建议 |
| 知识库持续评估 | 首版复用技能路由的评估和改进流程，交付增量更新后的长期收益验证、多库边际贡献、蜕变测试、检索与融合策略的自动优化及管理端统计。知识方案在授权范围内自动验证、发布和回退 |
| 工作区数据和资源 | 首版交付[未合并代码的知识隔离、后台统一预算与插件数据管理](#变更知识后台预算与插件数据)。支持全局默认与工作区独立配置，插件卸载后到期自动清理 |
| 其余新增后端 | LDAP、SAML、OIDC、Langfuse、S3、RustFS、受限进程沙箱、SAG2 和 GraphRAG 在首版交付 SDK 接口规范与可运行的验证样例，生产实现另行立项 |
| 兼容性与数据切换 | 采用全新空库部署，旧数据库、旧配置与旧运行数据独立归档；按需选择性导入知识与历史记录，不要求旧版双写、双读或在途任务接管 |

在旧版本仍在线上运行期间，[当前运维与剩余验收](../../../Plan.md#公网运行观察)继续独立跟踪，自然流量、真实第三方账号和跨主机恢复等尚缺的验证记录单独列出。已确认完成的既有 IM 平台验收予以归档，新平台只对迁移后发生实际变化的边界补充验证。本文档规划本身不触发任何外部账号操作、部署动作或数据导入。

## 批次和依赖

P01–P13 记录最初的迁移顺序。下表及后续专项清单保留原批次编号，供回归时定位接口、配置和历史用例。新增工作统一归入 [P14–P19](#轻量-graph-与组件复用)。

| 批次 | 前置依赖 | 实施内容与现行源码入口 | 退出条件 |
| --- | --- | --- | --- |
| P01 行为清单 | 无 | 盘点 `core/config`、`config-capabilities`、`server/bootstrap`、`dashboard`、测试套件与部署镜像中的真实入口、资源、访问范围、状态及调用方；固定小型 Git、P4、SVN、PR、IM 与模型回放样本 | 8 种模型提供方、15 种输出渠道、8 个评审工具、9 类专项均对应到固定样本，完整记录冷启动与缓存命中时的延迟、内存、请求数、最终输出、用量、权限、故障路径及已知缺口 |
| P02 SDK 与装配 | P01 | 新建 `plugin-sdk`、`plugin-host` 及测试宿主，同步调整 workspace、构建、容器镜像、覆盖率与打包配置；验证 Cordis、版本锁文件、按实例注入、配置版本切换、数据集声明与逆序释放 | 空白项目仅安装打包后的 SDK 即可编译运行示例插件；新增插件无需修改宿主分支；缺依赖、循环依赖、版本错配、重复注册、加载抛错、新旧两代并存与卸载均有自动化断言 |
| P03 授权与存储基础 | P02 | 从 `admin-auth`、`review-api-auth`、`config-store`、`store`、`runtime-queue` 和 `sandbox` 迁入首条链路需要的功能。用一种真实存储验证身份校验、隔离执行、受限出口、任务租约、事件记录、内容引用和预算预占，检查密钥和删除能力 | 从空库启动，两个工作区互不干扰。撤权、旧租约拦截、超时、事务回滚和重启恢复均有验证记录 |
| P04 首条完整评审链路 | P03 | 串联机器 API、固定 Git、Agent Resource SDK、Pi、回环模型、只读工具、Wiki 读取样本与测试接收端 | 首次调用前提交可信资源快照。模拟重投、模型中断、重启和投递回执丢失，能完整回放、恢复和对账。只受理一次，接收端只收到一份报告 |
| P05 模型与 Pi 引擎 | P04 | 迁入 `agents/builtin-*`、`llm`、`server/builtin-agent-process`、模型目录与模型链；接入 Agent 主循环、原生压缩、按调用组限制工具回包与可见上下文 | 相同输入下与基线对比工具调用、消息、用量和失败语义；覆盖 429 限流、明确额度耗尽、不完整响应、取消、压缩临界等号、模型链切换、委派与恢复；无多余请求或宿主密钥泄漏到 Worker |
| P06 触发与代码获取 | P04 | 迁入 Webhook、定时调度、CLI、API、Admin、IM、自动提交合批、延期与 `vcs`；各入口接入资源发现、增量拉取、版本固定、变更状态核对和清理协议 | Git、SVN、P4 均能独立固定代码与指令版本；覆盖 fork、流视图、历史路径重用、批量合并、乱序、重复事件、权限撤销与故障恢复 |
| P07 评审策略与工具 | P05、P06 | 迁入任务路由、长任务编排、并发专项与委派、Skill、MCP、Pi 扩展包、文件、代码搜索和 `tgrep`；交付 `billion-context` 会话插件、上下文变换和提示词资源管理 | 可追溯每轮路由与选择决策，必需专项失败阻断发布，故障恢复不重复执行工具；实测长会话分叉、压缩、解压、人工追问、权限撤销、回放与计费 |
| P08 输出与反馈 | P06、P07 | 逐平台迁入 `outputs`、`server/im`、受管工单、回复、图片、反馈及成员目录；实现脚本输出、远程 HTTP 输出、投递回执对账与权限撤销 | 全部渠道逐项核对目的地、内容和调用次数；网络失联、脚本产生副作用后异常退出、202 异步受理、429、重复回调、部分成功和宿主重启均不引发重复外发 |
| P09 知识主库 | P04、P07 | 迁入 `reflection` 与项目记忆，隔离运行故障诊断卡；实现 LLM Wiki、版本日志、来源反查、变更内临时知识、合入后复查、增量维护作业、独立模型裁决与自动覆盖 | 每次正式评审均产出增量记录；缺失新增、过期替换、冲突覆盖、并发冲突重算、历史版本恢复、限额等待与权限变更全部通过 |
| P10 多库与评测 | P09、P07 | 交付 CodeGraph 插件，验证独立建图、融合检索、回退、影子对照、索引同步、定期分区轮检、持续评估、策略优化、费用归属及知识管理页 | Wiki 与 CodeGraph 可分别独立评估和联合检索，影子查询不改变正式输入；按适用关系计算差异，轮检覆盖进度可重算；会话插件不进入知识统计 |
| P11 详情与可观测性 | P04、P05、P07–P10 | 迁入 Live 列表、历史运行页、本地指标、Prometheus、OTLP、跨副本事件流、历史回放、访问审计、缓存管理和到期清理 | 从 Live 列表点开完整执行过程，授权用户可按需补拉、实时跟随、跨副本重连和历史回看；可解释缓存前缀首个差异；从分析结束时起算，默认 7 天与自定义期限均精确到秒，备份恢复不复活已删正文 |
| P12 管理端与插件生态 | P02–P11 | 完成其余认证、存储及远程能力代理的迁移，统一插件、配置、模板与双语资源管理界面；补齐新增后端协议验证样例、SDK 文档、双语指南、示例配置、数据升级、卸载和恢复说明 | 仅安装发布包即可在管理端完成实例新增、差异预览、配置覆盖、发布、回滚、停用及卸载，核对后台账单和到期清理状态；配置与模板无重复入口，中英文变量严格一致 |
| P13 替换与切换 | P12 | 清理已无调用方的旧分支、过渡适配器和过期计划；验证全新部署、旧数据只读归档、可选导入、运行恢复和外部投递对账 | 完成下述全部端到端验收与适用仓库门禁；保留可复核的差异报告与回滚演练记录；未通过项保持开放状态 |

P04 先用事件记录还原整次评审，P11 接入跨副本实时查看和历史页面。P05 和 P06 可并行。P09 接入真实 Wiki，再与 P10 核对增量和评估。数据升级和完整清理在 P11、P12 验收。需要持久保存私有正文的功能，在对应存储和清理能力通过前不得启用。

### 关键批次的交付顺序

| 批次切片 | 需要跑通的调用路径 | 验收用例与检查项 |
| --- | --- | --- |
| P02.1 → P02.2 | [拆包与依赖白名单](packages.md) → [HTTP 输出插件样例](sdk.md)与仅实现 `score` 的评分插件 → 进程内与远程跑同一套件 | 空白工程仅装打包 SDK 即可注册插件，无宿主代码改动；注入拒绝、超时、权限撤销与后置钩子报错（T01、T03） |
| P05.1 → P05.2 | Pi AI 与引擎复用 → 三个锁定扩展实际加载 → 请求分段与缓存用量归一化 | 回环对照实际工具与模型报文；验证连续相同前缀、修改首段、压缩以及提供方缺失用量（T08） |
| P07.1 → P07.2 | [角色注册与计划](agent-execution.md) → 两节点并发 → 取消与接管 → 独立核验与汇总 | 以单槽现状作对照；单次调用专项与 Pi 子会话均可独立追踪，分支失败不重跑已成功的兄弟节点（T02、T03） |
| P07.3 → P11 → P12 | [配对抽样](sdd.md#技能路由的配对评估) → 选择对照与完整评审 → 共同遗漏复核 → 离线消融实验与管理端对比 | 核对两侧的选择清单、主审与专项记录、费用账单和外部接收器日志，确认额外调用可追溯且不会重复投递或更新知识库（T51–T56） |
| P07.4 → P08 → P11 → P12 | [自循环改进](sdd.md#技能的自循环改进) → 独立验证 → 修改建议 → 人工修改后的复查 | 对照原件与建议，验证建议不能改变正式评审，已撤销的内容无法恢复（T57–T65） |
| P08.1 → P08.2 | 登记目的地 → 远端确认与后台对账 → 脚本沙箱与执行回执 | 通过测试接收器确认网络断连和脚本退出状态不明均不会触发重复外发（T09） |
| P09.1 → P09.2 | 构建 Wiki 与来源反查 → 每次增量与主库条件提交 → 回归复查与历史回滚 | 模型自动裁决冲突，无问题评审同样做知识核验，迟到的旧版本提交不会覆盖新事实（T06、T09） |
| P10.1 → P10.2 | [CodeGraph 适配](knowledge-plugins.md) → 独立建图与增量同步 → 能力协商与配对对照 | 核对固定版本、语言解析覆盖率与调用边端点，撤销权限后派生图数据立即消失（T05、T10） |
| P10.3 → P10.4 | [独立来源清单](knowledge-audit.md) → 分区轮转与断点续跑 → 自动修补与回归复查 → Admin 汇总 | 仓库无新提交仍按计划轮检，额度不足时只做免费检查并保留进度；用不同分区规模、限额、无权限项和重复回执重算四项覆盖率（T06、T07、T10） |
| P10.5 → P10.6 → P11 → P12 | [多库与更新对照](#知识库持续评估与自动优化) → 蜕变测试与外部专项评分 → 自动优化与灰度 → 管理端核验 | 按更新版本重算长期收益，按组合重算边际贡献。候选未通过时保留有效版本（T66–T75） |
| P11.1 → P12 | 回放与到期清理 → [缓存管理](context-cache.md) → 跨工作区对比 → 中英文浏览器验收 | 从 Live 到历史页核对每个子请求、前缀变化段、权限边界与费用账单（T04、T08、T10） |

### 基础 SDK 与模块故障验收

| 所属批次 | 必须跑通的运行路径 | 验收用例与检查项 |
| --- | --- | --- |
| P02、P03 | [五个基础入口](agent-sdk.md)在空白工程编译通过并由测试宿主加载，串联配置、认证、存储和租约 | 外部插件仅依赖发布产物；重复登录、权限撤销、崩溃接管和旧令牌拦截均有记录可查（T11、T17、T19） |
| P02、P03、P04 | [Agent Resource SDK](agent-resources.md) 先交付五个资源端口、三项 VCS 补充接口、全局与工作区 schema、事务快照及固定 Git 端到端用例 | T42、T43；测量冷启动、命中缓存和单文件更新开销；真实出口确认分类前已提交快照、未改动指令生效且默认配置下 Head 无权覆盖 Base |
| P06、P07 | 交付 SVN 历史定位、P4 已提交基线与历史流映射、共享资源库、声明式插件、角色预检、节点补充读取和摘要版本对账 | T44、T45、T46；使用真实历史数据验证路径重用、受限导入、分支移动与同名冲突；外部 SDK 样例验证权限与成本边界 |
| P07、P11、P12 | 接入撤销记录、引用计数、依赖失效、孤儿回收、配置预览、运行详情和中英文诊断提示 | T47、T48；覆盖并发接管、分页缺失、重评旧 Base、旧摘要清除、连接与挂载回收；普通升级与紧急撤销权限分别核验 |
| P04、P05 | [逐轮上下文规程](context-execution.md)先跑通原生 Pi 路径，收集数据后核对最终发给模型的报文 | 覆盖超长工具与并发回包分配、T−1/T/T+1 与 H/H+1 临界点、摘要反增、溢出恢复和人工纠偏（T13、T14、T15） |
| P06 | [源码拉取与任务路由](operations.md)打通固定版本、检索、索引和容器沙箱 | 覆盖分支移动、路径更名、权限视图变化和切换模型链后仍保有有效源码依据（T17、T18） |
| P07 | 打通 Skill 渐进加载、双向 MCP、专项等待与汇合，并验证独立长会话上下文插件及真实扩展包 | T11 验收技能与回合，T12 验收 MCP 发现、取消与重连，T13–T15 验收容量与恢复；T16 在同一固定会话对比原生 Pi 与 `billion-context`，核对分支隔离、费用和子任务调度器唯一性 |
| P02、P07、P11 | [技能调用规范](skill-invocation.md)先实现文档头 `paths` 解析，再迁移资源格式，交付清单、双目录、可信命令、撤销和回放 | T21、T22、T28；对照新旧格式的路径候选集，禁止已转换格式下发给旧解析器；核对请求正文、加载来源、手动菜单权限与跨节点隔离 |
| P02、P05、P07 | [技能路由规范](skill-routing.md)先交付四种来源适配器、作者说明基线、节点选择和受控补读，移除 Worker 全量正文注入和重复扫描 | T31、T32；从实际模型报文核对不选技能、强制项、专项补选、目录分页和引用读取；仅手动条目不进入任何自动入口 |
| P03、P05、P07、P11、P12 | 接入工作区私有摘要链路、版本作业、受限检索、撤销权限后清理、管理预览和费用对比 | T33、T34、T35；用迟到响应、跨工作区探测和备份恢复验证隔离与失效；保留作者说明回退，依据四组保留集结果决定推广范围 |
| P02、P03、P07 | 发布[分流开关](skill-routing.md#全局默认值与工作区开关)、工作区覆盖、规则对照、变体权重与评审任务固定分配 | T36、T37；默认开启且 75% 进路由组、25% 进规则组；逐槽测试边界值，跨副本恢复、配置更新和重复事件均不改变旧任务分组 |
| P05、P07、P11、P12 | 汇总检索方案、预期与实际模型、费用和复核标注，接入 [Admin 概览](skill-routing.md#管理端交互)与回归分析 | T38、T39；独立重算组间指标，通过浏览器验证配置继承、筛选、样本不足提示、过期封锁和双语权限；恢复继承后正确显示上层生效值 |
| P02、P03、P07、P11、P12 | 在启用模型摘要前先交付[删除与换版协议](skill-summary-lifecycle.md)，覆盖工作区存储、索引、上下文、回放、备份和清理状态页 | T40、T41；用带标记副本验证立即拒绝读取、迟到写入拦截、跨版本防误删、故障恢复与逐后端核验；未全部核验前不得标为已清理 |
| P03、P05、P07 | [循环保护](loop-guard.md)先持久化计数账本，再接入模型出口、工具批次和专项回退检查 | T23、T24、T27；回放重复读取、有效翻页、连续空转、依赖等待和任务接管；在其他限制有余量时分别测试四项上限的临界值（上限前一项、上限值、超出一项），核对整次评审和各节点的用量 |
| P03、P07、P11 | [配额配置与历史测算](loop-guard.md#配置层级与发布)打通 schema、工作区授权、Admin 模拟测算和版本发布 | T29；按[正式环境口径](whitepaper.md#公网正式环境的评审样本)区分完整计数、近似值与下界；新账本补齐所有工具意图、逻辑回合与重规划记录后再做并发专项压测 |
| P03、P05、P07、P11 | [冗余预留](loop-guard.md#怎样使用冗余预留)打通两部分余额、并发原子扣减、故障恢复和逐笔回放 | T30；同输入下对照关闭冗余与默认比例，核对必需检查完成率、额外费用、误停率和冗余未用量；重复申请或旧租约不会增加余额 |
| P02–P07、P10–P13 | 统一各领域默认值和继承来源，使 VCS、资源、知识、上下文与工具均支持分批流式读取，并接入 Admin 的有效上限与触限原因视图 | T49、T50；按[容量样本](whitepaper.md#中大型项目的容量校验)对三种 VCS 分别实测冷启动、缓存命中和并发，核对模型窗口、费用、吞吐、缺口和释放后残留 |
| P05、P08、P11 | 统一重试调度、流式中断对账、恢复逻辑和费用展示 | T25、T26；注入可控时钟和随机数，结合多副本共享限流模拟器，从出口请求数、账单和写入接收器验证无隐藏重试 |
| P08、P11、P12 | 打通投递与反馈、观测积压、到期清理、双语资源和离线改进评测 | 覆盖远端回包丢失、旧标签漂移、乱序反馈和连接中断，确认不产生重复外部动作（T09、T19、T20） |

### 技能路由的配对评估

| 批次 | 实施顺序 | 退出条件 |
| --- | --- | --- |
| P01、P02、P03 | 准备注释修改、鉴权逻辑修改、路径迁移、等价技能与跨专项重复发现的固定样本。冻结独立检查清单和已确认缺陷，接入全局与工作区抽样配置、独立模型链和作业限额 | T51。按[默认配置](skill-routing.md#全局默认值与工作区开关)核对 75% 正式路由、20% 选择对照、5% 完整配对和一致样本 10% 抽检，逐项测试继承、显式关闭、临界槽位与接管 |
| P05、P07 | 从规划前快照执行本地规则重算、影子选择和完整评审。SQLite 和 PostgreSQL 已验证重叠抽样时保存同一份选择答复，完整配对读取它且只计一次费用。见 `build/logs/p19-skill-shared-select-target.log` | T52、T53。继续核对跨角色输入、工具范围、专项拆分、配额和接手。在完整评审中再核对外部回执与知识更新 |
| P07–P10 | 接入独立检查清单、盲审和人工复核。沿用评测接口运行固定任务的单项与组合消融，保存每次移除前后的实际加载结果 | T54、T55。分别复现路径过滤、共同空选、等价替代、执行遗漏和漏报，核对 100 项样本中的四种结果。确认消融不会改变正式配置或通过依赖重新加载已移除项 |
| P11、P12 | 将[配对统计](skill-routing.md#配对指标的计算)接入 Admin，按检索方案、技能版本和各阶段模型筛选，支持从汇总查看同一份变更的两侧执行记录 | T56。独立复算分母、加权估计、费用和配对置信区间。浏览器验证中英文视图、缺样提示、工作区隔离、标注更正、撤销和详情过期 |
| P13 | 归档固定样本版本、抽样结果、复核清单、故障记录与脱敏对照报告 | 选择对照、完整配对、离线消融和真实分流分别出具验收记录。缺少真实模型或足够的独立标注时，明确保留效果待验项 |

### 技能修改建议和新技能草稿

| 批次 | 实施顺序 | 退出条件 |
| --- | --- | --- |
| P01、P02、P03、P07 | 归并同源修复，固定独立留出集，接入[建议配置](skill-optimization.md#全局与工作区配置)、权限和预算 | T57、T60。近似提交不跨组，建议和起草可分别关闭。只分析已有记录时不新增模型费用，拒绝自动应用或灰度技能的配置 |
| P05、P06、P07、P08 | 用已复核的技能选择记录、缺陷和后续修复定位问题。生成与作者原件分离的摘要、补充说明和路径候选，在 Git、SVN、P4 固定版本上复查适用范围 | T57、T58、T59。重复事件不重复生成，核对实际模型输入、目录、原文行号、匹配增减与缓存失效。已加载未执行的问题不能误改路径 |
| P07、P11 | 用当前版本和建议版本分别回放。筛选候选、验收留出集、核对相邻技能和隔离试验 | T60、T61。复算 18 个百分点的泛化差距。严重漏报停止试验，验证通过也不改变正式分流、摘要或资源 |
| P06、P07、P08、P12 | 从共同遗漏中发现缺少的检查方法，合并重复建议，验证[新技能草稿](skill-optimization.md#新技能草稿与人工审核)。模拟维护者手动编辑和仓库提交 | T62、T63。比较未合入、已合入和内容不同三个版本的快照与模型输入，核对写入者身份和后续复查。验收期间不向真实仓库提交 |
| P03、P07、P11、P12 | 清理已撤销的建议和草稿，接入管理端及备份恢复 | T64、T65。中英文页面可查看、导出和重新验证。检查越权、过期与迟到请求，确认页面与接口均不能直接应用建议 |
| P13 | 归档无正文的样本版本、验证结果、实际修改和复查记录 | 单列试验与人工修改后的效果。合成样本只验证行为与计算口径，真实效果仍需单独记录 |

### 知识库持续评估与自动优化

先用同一份固定变更跑通[技能与知识共用的评估流程](sdd.md#技能路由与知识库共用的评估流程)。新增知识后端只补充[关系、适用范围和专项评分](knowledge-plugins.md#知识评估插件)。各批次沿用同一套抽样、作业恢复、回放、账本、留出集和自循环改进端口。

| 实施批次 | 交付内容 | 验收记录 |
| --- | --- | --- |
| P01、P02、P04、P07 | 固定代码、权限、实验分组、检查项和模型输入。用一次正式评审同时触发两类对照，复用评估运行和统计接口 | T66、T67。核对边界槽位、工作区覆盖、恢复记录、执行与计费次数，逐项重算查回、送达和实际采用的比例 |
| P09、P10.1 | 将主库提交、索引追平、回归作业和后续适用机会串起来。按变更日志构造排除目标更新的只读副本 | T68、T69。用受控时钟推进观察期，核对即时修正、依赖更新、同源变更去重、无机会、没有收益、过期和撤权 |
| P10.2–P10.5 | 在相同配额下跑纯源码、单库、联合、移除和理想上下文对照。在建索引前和送入模型前分别做蜕变测试，接入外部评分样例 | T70、T71、T72。复算边际贡献、已知缺口检出和违反率。在空白工程中只安装 SDK，验证仅实现 `score` 的 `Scorer` 可编译和注册，复核指标版本、能力不足、替换和卸载 |
| P07.4、P10.6 | 复用已验证的改进流程，加入检索与融合参数差异、授权范围、影子验证和灰度。接入预设条件下的自动发布、停止和回退 | T73、T74。核对同源样本隔离、独立留出、无改善停止、严重退化、迟到写入和切库前后的增量。知识流程不设人工确认步骤 |
| P11、P12、P13 | 完成[知识管理页面](knowledge-evaluation.md#统计指标与管理端)、统计导出、清理和交接。用新任务核实长期效果 | T75。浏览器验收中英文、筛选与权限。分别记录固定样本、线上影子与灰度结果。观察期未满或机会不足时只验收统计行为，实际收益继续跟踪 |

### 变更知识、后台预算与插件数据

三项能力随原有批次交付。先在宿主固定变更身份、数据归属和费用归属，再由各领域接入。统一使用现有队列、事务账本、迁移租约和清理作业。

| 实施批次 | 交付内容 | 验收记录 |
| --- | --- | --- |
| P01、P02 | 固定同仓与 Fork PR、搁置 CL、SVN 合入样本，准备两个共用存储的工作区、跨日账单和两个格式版本的测试插件。三组配置由 SDK 生成预检与默认值 | T76。逐字段核对顶层默认、工作区默认、指定工作区和部署上限，检查 0 值及错误配置 |
| P02、P03、P11、P12 | 声明[私有数据集](plugin-data.md#sdk-如何声明迁移能力)，实现安装记录、分批转换、索引重建、写入隔离和配置与数据版本的原子切换 | T83、T84。记录中断前后的批次回执、核验差异、失败恢复与切换后的新写入，验证不能回退到缺少记录的副本 |
| P03、P04、P07 | 在模型与计费服务出口接入[后台统一预算](background-budget.md)，先用回环调用验证，再接入摘要、影子评审和搜索改进 | T80、T81。复算正式费用、共享预占和并发。用两个副本争抢最后一笔额度，核对接收端真实调用次数 |
| P06、P09 | 由 VCS 适配器核实变更状态，按来源拆分增量，接入[临时范围与合入复查](knowledge.md#从首次评审到合入或关闭) | T77、T78、T79。验证强推、重新搁置、部分合入、迟到与丢失通知、撤权、关闭后重开和到期补扫 |
| P09、P10 | 让轮检、增量回归、完整配对及自动优化共用同一账本。临时知识与正式更新分开计量 | T82。核对低频仓库的维护额度、跨日请求、账单修正和未执行原因。压力下复核正式评审等待时长和后台积压 |
| P03、P11、P12 | 在实例解绑和卸载时登记[有期限的清理作业](plugin-data.md#卸载后如何自动清理)。管理端提供数据移交、恢复预检、费用与清理状态 | T85、T86。删除测试插件包后，无需用户操作直接推进时钟，逐个核对工作区、密钥、存储对象及重装实例 |
| P11、P12、P13 | 在备份恢复演练中加入全副本停机、离线存储、工作区删除和远端删除回执缺失 | T87。分别记录到期拒绝访问时间与逐后端核验完成时间。验证中英文页面与审计导出，未完成的清理作业重启后能继续 |

### 跨模块验收

沿用前述批次的固定样本、测试接收器和受控时钟。每项只保留一份验收记录，记录实际使用的配置、请求、账单和可核对的结果。

| 批次 | 场景 | 核对内容 |
| --- | --- | --- |
| P04、P06、P09 | T88、T89 | 受理时记录的版本、队列恢复后的模型输入、跨工作区事件映射、关闭重开与两次主动重评 |
| P02、P04、P08 | T90 | 查询能力协商、未知结果的恢复和接收端实际写入次数 |
| P04、P07、P09 | T91 | 取消与完成的提交顺序、各专项和维护请求的发送记录、撤权后的清理 |
| P07、P10、P11 | T92 | 同源重评的分组、独立样本量、有效标注与模型账单 |
| P09、P10、P11 | T93 | 连续无付费额度时的覆盖进度、跨日账单和恢复后的第一项检查 |
| P04、P08、P11 | T94 | 分析结束时间、未完成的投递、详情到期前后与可用的对账记录 |
| P03、P11、P12 | T95 | 最小部署的存储预检、缩短期限后的密钥与删除记录、断电恢复 |
| P07、P10、P12、P13 | T96 | [发布权限](sdd.md#谁能修改和发布)、独立试验、实际写入人、唯一正式报告与统一账本 |

### 整体验收

P19 交接时逐项核对 T01–T112。涉及真实第三方账号、计费和平台行为差异的项须在真实环境中单独记录，不能用录制样本冒充真实结果。如果某个锁定扩展包无法支持逐次拦截与精确计费，在派发前改用独立受控会话并重新验收；若某项首版正式能力无法达标，必须保留为未通过项，不能将其降级为验证样例后宣布首版完成。

## 替换与删除条件

| 现行代码位置 | 目标所有者与允许删除的前提条件 |
| --- | --- |
| `core` 中的集中配置、`kind` 分支与 `server/bootstrap` | 迁入 SDK 清单生成机制（类型、表单、校验与文档）；用一个仓库外的独立插件证明无需手改宿主枚举、启动分支或前端选项 |
| `agents`、`llm`、`model-translator` | 迁入 Pi 引擎与模型插件；保留必要的厂商协议差异，经请求格式、身份认证、费用和流式行为回放核对一致后再删除重复客户端 |
| `builtin-mcp`、`mcp-output` 及硬编码工具名 | 由同一份工具目录生成 Pi 工具、MCP 服务和结构化入口；若 Pi 原生 MCP 未通过首轮发现、作用域隔离、权限撤销和取消测试，则保留窄适配层 |
| `server` 顶层领域文件、`core` 内嵌业务逻辑 | 按领域分别迁至 `review`、`runtime`、`knowledge` 或对应插件，`server` 只保留启动装配与 HTTP 传输；禁止新增跨领域通配导出 |
| `store`、`sandbox`、`vcs`、`outputs` 内的实现分派 | 迁入统一端口接口及一致性测试；关键事务和故障恢复须先在真实后端通过验证，再移除旧分派代码 |
| 模板目录、提示词文件与代码内默认回退正文 | 逐一梳理旧路径、调用方、目标所有者、资源 ID 与校验摘要，核对 `template-engine.ts` 内嵌回退与实际模板的差异，打包验收后再清除重复正文；无插件归属的公共资源保留原位 |
| Dashboard 中的平台分支与重复常量 | 迁入声明式插件描述、SDK 浏览器子路径与统一语言包；下拉选项由公开 schema 自动生成，旧平台标识只允许出现在离线历史导入器中 |

每完成一个领域的迁移，都要同步排查静态导入、动态注册、部署脚本、容器镜像、文档站点、测试和辅助脚本，并留存新旧实现在固定输入下的输出对比。不要为了兼容旧格式而长期保留过渡适配层；如果仍有未迁移的合法调用方，需明确记录阻塞原因、责任批次和退出断言。历史数据导入器单独打包，线上服务运行时不加载。严禁以“新旧接口名称不同”为借口删减原有业务断言。

## 可运行的协议验证样例

| 新增后端 | 首版验证样例覆盖内容 | 严禁据此宣称的结论 |
| --- | --- | --- |
| LDAP、SAML、OIDC | 使用本地测试目录、本地 IdP 或标准协议测试向量，覆盖认证挑战、回调校验、错误主体、过期、防重放、成员组撤销与登出 | 企业级目录、具体商业 IdP 或完整组织策略已在生产通过 |
| Langfuse | 使用本地录制的 OTLP 与提示词版本服务，验证链路追踪与拉取提示词的权限分离、本地缓存、版本固定和正文隔离 | 已接通真实租户或完全兼容所有线上版本 |
| S3、RustFS | 用同一套 `BlobStore` 一致性测试运行文件系统和对象协议样例，覆盖条件写入、范围读取、孤儿清理、多版本删除和重建 | 任意对象存储产品均可直接替换 |
| 受限进程沙箱 | 验证能力探测、不满足要求时拒绝启动以及最小资源读写边界；操作系统支持时补充原生拒绝用例 | 任意操作系统或普通子进程都能安全隔离未审核代码 |
| SAG2、GraphRAG | 分别提供多跳检索、图路径和社区报告的受控样例，走通 SDK 版本绑定、权限过滤、独立专项评分、蜕变测试、耗时计量和来源撤回流程 | 已正式集成对应产品或复现其论文基准效果 |

## 端到端验收

在统一固定输入下，先逐项核对 VCS 原始路径、可信资源清单和最终发给模型的报文，验收记录必须把“发现”“传输”和“加载”三个阶段分开统计。随后通过重评历史旧任务验证不会回退当前发布目录，再发布新版可信资源并撤销一项能力，对照清理记录与其他工作区的可读性。只有在 Git、SVN、P4 三种版本源的端到端链路全部跑通后，才能删除基于临时工作树扫描、`policyRoot` 按名称补缺和 Git 单独拉取规则的旧代码分支。

1. **插件生命周期**：从空库安装一个包含配置、触发器、工具、模板和双语说明的独立插件包。经权限差异预览后发布两个实例，验证某工作区的越权请求被拦截。升级插件版本期间，运行中的旧任务继续读取旧模板，新任务读取新模板；执行紧急权限撤销后，新旧两代实例均立即停止向外发送请求。卸载完成后，检查监听器、文件句柄、子进程和租约全部归零。
2. **模型调用与故障恢复**：重投同一条 webhook delivery，在工具调用成功后模拟模型流中断、切换候选模型并由新副本接管旧租约。核对模型调用记录、工具计数、固定代码版本、费用和检查点，确认旧 Worker 迟到的结果被拒绝覆盖。再模拟远端输出已成功但回包丢失，验证管理端正确标为“结果未知”且远端未收到重复写入。
3. **知识更新与多库对比**：在同一仓库的两个工作区上，依次执行连续三次提交、一次迟到的旧提交和一条内容相反的分支提交。验证增量集合仅包含受影响页面，独立模型裁决后自动更新主库且历史版本可查；模拟索引断开再恢复，确认只重建受影响投影。最后对无知识、仅 Wiki、候选库、多库融合和影子对照五组做同题重放，核对资源计量、已知相关项召回和最终结论的配对差异。
4. **完整执行回放**：录制一次同时包含子任务、流式工具输出、附件、上下文压缩、按需补读、人工纠偏、模型中断和投递失败的复杂评审。将每次实际发往模型的脱敏输入与回放重建结果逐字节比对，按工具调用 ID 和事件序号核对回包。断线后从另一副本重连，确认无事件丢失或重复。核对普通工作区查看者可正常浏览、无权限用户无法凭对象地址直接读取、撤销权限立即切断推送、跨分块密钥不泄漏。通过受控时钟以分析结束为起点，验证结束前、到期前 1 秒、到期时刻、清理完成和备份恢复五个时间点的行为。
5. **管理端操作与多渠道输出**：在中英文两种界面下，分别验收配置编辑、资源筛选、冲突检测、预览、覆盖、发布和回滚。验证停用企业微信插件后，Slack、Discord 和 Telegram 的摘要模板依然正常渲染。对全部既有渠道核对实际 HTTP 目标、无问题策略和工单引用；对新增脚本与 HTTP 输出验证拒绝用例、超时限制和幂等重放。真实平台结果与本地模拟结果分开登记。
6. **容量与性能回归**：在相同输入、并发度和限额下，对比改造前后的 p50/p95 延迟、吞吐、峰值内存、临时磁盘占用、网络传输和模型调用数，区分冷启动、缓存命中、大型 PR、长会话和高频工具调用场景，记录饱和点、清理延迟、故障恢复时间和费用变化。所有结论以 P01 采集的基线和事先约定的容量目标为准，样本不足时不得宣称性能提升。

## 全新部署与归档

1. **排空旧系统并划清分界**：冻结旧入口和定时调度，盘点运行中、延期、排队、未确认投递以及在途知识维护作业，按需等待排空或显式关闭。对账所有外部写入，记录最后消费游标、已发回执和切换分界点，确保旧系统此时只有一个写入者。
2. **独立归档与新环境初始化**：归档旧数据库、配置文件、知识数据和必要投递回执；凭据单独加密托管，校验归档摘要并验证只读可恢复。归档受原有保留策略约束，不把新系统的 7 天回放正文纳入永久归档。在新环境独立生成密钥、插件版本锁文件、空数据库和初始管理员授权。
3. **按需选择性导入**：默认不导入旧数据。确需导入知识或历史记录时，先运行预览查看作用域映射、版本、重复项、拒绝项和预计体量，再按“归档 ID + 来源 ID + 版本”幂等写入。导入的历史记录仅作只读查询，绝不重新发布、不恢复旧任务、也不触发知识学习；缺少可复核来源的知识统一标记为待核验。严禁导入旧会话、可执行插件、旧密钥、过期详情和未确认投递任务。
4. **验证切换与观测**：先在新环境用本地回环来源跑通启动与端到端评审，再按切换分界迁移外部入口，防止旧 webhook 重试落入新系统生成重复任务。没有可信历史映射的受管工单禁止自动覆盖。上线后重点监控任务失败率、队列积压、重复率、配额消耗、回放写入和知识维护延迟。
5. **应急回退预案**：若需回退，先暂停新入口，盘点新系统已经受理的任务和已产生的外部副作用，核对分界点后再恢复旧系统。保留新库的只读副本供事后对账，严禁让旧镜像读取新表结构，也严禁向外部平台重放结果不明的动作。

## 验证和交接

每个批次完成后，按[仓库验证基线](../../ai/AGENTS.repository-baseline.md)运行全部适用门禁：涉及运行时代码、配置、构建和工具的变更，必须通过 lint、类型检查、带覆盖率的单元测试、Markdown 检查、完整构建和 `eval` 结构校验；涉及管理端改动时加跑浏览器测试；涉及文档站或配置参考时运行 `docs:check` 与 `docs:build`。交接前核对实际扫描到的包数、测试数、双语字段、模板和构建产物。新增的 SDK 测试套件按本计划覆盖空项目安装、零宿主依赖、端口一致性、远程协议和故障注入。

每份验收记录须包含：构建产物摘要、配置版本、运行环境、执行命令、发现项数、通过/失败/跳过数及跳过原因、关键观测数据和脱敏日志路径。临时文件放在 `build/tmp/`，运行日志放在 `build/logs/`，部署准备文件放在 `build/deploy/`。凡涉及外部可见行为的变化，须在同一变更中同步更新中英文用户文档、示例、AI 维护指引和路线图。整批验收通过后，将稳定约束沉淀进主题文档，将完成记录归档到里程碑，并及时清理已无用途的临时计划。

> P01–P13 与 C01–C07 的本地验收和外部待验项见[原验收报告](acceptance-report.md)。P14–P19 的记录按批次追加，分别标明单机与多实例结果。
