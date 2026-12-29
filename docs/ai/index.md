# AI 文档导航

从任务涉及的代码开始。下面只用于定位资料，不要求先读路线图、整份架构或历史。
长文先搜索标题/符号，再读对应章节；仅当当前约定解释不足时补充相关决策或里程碑。
设计文档和双语用户说明的统一入口见[文档目录](../README.md)。

| 任务 | 首选实现与参考 |
| --- | --- |
| 当前待办与验收边界 | [执行计划](../../Plan.md)、[路线图](#路线图)；Workspace 动态配置规则见架构 §3.10、§3.14–3.16 |
| 插件平台目标设计与验收 | [规格与验收](../design/plugin-platform/spec.md)、[白皮书](../design/plugin-platform/whitepaper.md)、[SDD 及接口分册](../design/plugin-platform/sdd.md)、[拆包](../design/plugin-platform/packages.md)、[分步计划](../design/plugin-platform/plan.md)、[T01–T112 验收记录](../design/plugin-platform/acceptance-report.md) |
| 内置 Agent 与外部调用设计 | [Pi 运行时](builtin-agent-runtime.md)、[官方插件商店、作用域与更新](pi-plugin-store.md)、[模型选路与提示词](builtin-agent-routing.md)、[触发 API](review-trigger-api.md)、[调研来源](sources/builtin-agent.md) |
| 内置 Agent 任务规划与计量提案 | [技术白皮书](builtin-agent-whitepaper.md)、[三档选链示例](../../example/builtin-agent-orchestration.md) |
| 内置 Agent 自循环改进提案 | [技术白皮书、研究依据与知识库格式](builtin-agent-improvement-loop.md)、[分步执行与验收](../../Plan.md#内置-agent-自循环改进) |
| 评审质量、跨轮复审与开发者反馈提案 | [评测、独立复核与质量验收](review-quality-plan.md)、[IM 和 VCS 提及、回复、引用与反馈分析](../design/review-feedback.md) |
| 内置 v2 的实施与验收 | [源码与测试](review-refactor-implementation.md)、[通过条件、证据与放行检查](review-refactor-acceptance.md)、[未完成项](../../Plan.md#执行进度) |
| 现有管理面板与配置 | [tgrep、选路评估与观测导出](review-observability.md)、[文件/数据库覆盖、网络搜索与模型离线刷新](review-managed-config.md) |
| Config / workspace / model groups | `packages/runtime/src/config/platform-config.ts`、`packages/server/src/bootstrap/platform-bootstrap.ts`；[架构 §3.10](architecture.md#310-配置体系)、[配置坑点](pitfalls/AGENTS.config-and-state.md) |
| Webhook / 调度 / 去重 / PR 延期 | `packages/server/src/http/plugin-http-router.ts`、`packages/review/src/ingress/`、`plugins/integration/*`；[架构 §3.1](architecture.md#31-触发器与-reviewevent-归一化)、[调度坑点](pitfalls/AGENTS.scheduling.md) |
| VCS / 多源上下文 / GitHub App | `plugins/vcs/{git,svn,p4}`、`plugins/integration/github`、`packages/review/src/resources/`；[架构 §3.2](architecture.md#32-vcs-adapter-与-scoped-fetch)、[VCS 坑点](pitfalls/AGENTS.vcs.md) |
| Prompt / agent / MCP / sandbox | `plugins/engine/pi`、`plugins/tools/*`、`plugins/sandbox/{native,container}`、`packages/review/src/resources/`；[运行时 skill](../../.agents/skills/agent-runtime-integration/SKILL.md)、架构 §3.6–3.8 |
| 输出 / 模板 / IM / 问题生命周期 | `plugins/integration/{github,gitea,gitlab,wecom,feishu,slack,discord,telegram}`、`plugins/output/{http,script,im-render}`、`packages/review/src/publication/`；[输出渠道规范](../output-channels.md)、[输出 skill](../../.agents/skills/output-channel-contracts/SKILL.md) |
| Store / 用量 / 实时面板 | `plugins/storage/{sqlite,postgres,redis,filesystem}`、`packages/runtime/src/{live,timeline,budget,retention}`、`packages/dashboard`；[架构 §3.11](architecture.md#311-run-状态与可观测性) |
| 模型目录 / 压缩 / reflection | `plugins/model/{providers,openai-compatible}`、`packages/review/src/compression/`、`packages/knowledge`；架构 §3.3、§3.5、§3.12–3.13 |
| 验证 / 工具 / 公开文档站 | [基线门禁](AGENTS.repository-baseline.md)、[文档 skill](../../.agents/skills/docs-writing-style/SKILL.md)、[构建坑点](pitfalls/AGENTS.build-and-docs.md) |
| AI 提示词与 skills 维护 | [维护 skill](../../.agents/skills/ai-agent-maintenance/SKILL.md)、[技能索引](../../.agents/skills/README.md)、[来源地图](source-index.md)、[指引维护验收](../../Plan.md#仓库-agent-指引维护) |
| 易回归问题 / 设计取舍 | [坑点地图](AGENTS.known-pitfalls.md)、[决策索引](decisions.md)，按议题选择 |
| 默认评审 prompt 依据 | [设计依据](../prompt-research.md)、[实际模板](../../prompts/system/code-reviewer.system.md) |
| 部署 / 用户示例 | [部署 skill](../../.agents/skills/remote-deployment/SKILL.md)、[Podman](../podman.md)、[示例](../../example/README.md) |

## 路线图

抽查大规模 P4 目录搜索的服务端范围、固定视图回退、建图各阶段耗时和磁盘占用。按基线核对超时重试次数、取消后的临时目录与最终索引覆盖率。对比活跃和低频流的前序 CL 查询耗时、触发器超时率及轮询补收情况。

跟踪 P4 上游中断后的票据恢复、轮询水位和未发出模型请求的评审。分别核对网络错误、续期锁冲突及外部票据失效的处置记录。

抽查知识对照任务切换预算模式后跨进程接管的记录，核对原账本释放凭据、重复记录阻断及实际发送次数。

按订阅池跟踪连续限流后的发送间隔、恢复率和耗尽重试预算的决策数，分开统计服务商指定的等待时间和本地冷却。

抽查对照任务中断后的预留释放、同一投递意图的恢复和平台确认次数。核对配置连续发布期间未产生首个水位的 P4 绑定能否按时告警。

按[工作区资源统计口径](../design/plugin-platform/admin-usability.md)观察长评审的请求准备次数、真实发送次数、模型池等待和密文增长。持续比较不同并发负载下的等待时间、缓存读取与专项收益。抽查 P4 自然提交和迟到触发器是否复用同一评审，并在升级后复核回滚材料及保留清单。

对照[问题卡自动诊断](../design/plugin-platform/background-budget.md#问题卡自动诊断)的同请求恢复证据与费用回执。按工作区抽查低置信度建议、重复发生率和人工纠正，核对失联接管与旧回执恢复后没有追加计费。抽查并发人工处置时整批未覆盖旧记录。对照临时知识对账耗时与时间线到期清理延迟。

观察发布产物分支被排除后的推送回执，按工作区核对忽略原因、正式评审与后台调用次数，并抽查同名标签和 PR 的处理。

在下次正常发布后，核对首轮请求多项补查时的计划版本数、各补查的扣次和最终核验轮数。分别抽查并行工具和连续历史召回后的长评审压缩，区分切点预检、实际摘要发送和提交，按节点核对重复发送、空摘要与溢出。遇到超过 20,000 字符的自然摘要时核对完整提交、窗口节省与后续工具调用。对照必需专项阻断、可选专项失败、缺少读取记录及已读未确认的数量和最终投递。保留历史报告原文，缺少验证明细的旧记录不补推原因。

在真实反馈中复核主审独立出报告时的来源和核验器补充根因时的两处读取。跟踪同一位置多根因的托管工单，重点核对旧记录隔次重现时的重开次数。

对比有覆盖缺口的报告与后续完整报告，核对未出现的历史问题是否保留。复核影子路由不可用回执和维护配置切换期间的发送次数。

按工作区核对[知识账本](../design/plugin-platform/background-budget.md#知识任务的费用策略)的准入和结算。抽查共享额度为零时的核验进度、切换账户后的历史预留，以及对照接管时缺失回执的发送次数。

抽查跨越首次租期的影子专项和知识纠错，核对续租、单次请求时限、延期后的回执复用和待核费用，单独记录总执行时限是否触发。

核对升级前已排队且费用待核的评估与维护任务，确认领取后没有再次发出模型请求。对照后台已准入、已发送与延期样本数，检查知识条目版本变化时的账本归属。另按周期和单元复查知识审计断线后的接管，分开统计有凭据的结构化纠错、费用待核和缺少历史凭据的请求。

观察插件卸载与后台清理并发时的回执，区分同次撤销已确认和不同操作的写入冲突。Windows 回归保留动态端口从 1024 起的环境。

核对 v1.2.3 的知识轮检接管。追踪同一周期与单元的影子任务数量、到期时间和发送次数，区分历史 `errors.queue_key_conflict` 与新增冲突。观察 CodeGraph 同一基线的多次评审准入和构建次数。核对 Pi 中断后的检查点、原决策发送次数和结算回执。

跟踪 v1.2.2 在限流与池满同时出现时的等待、接管、正式调用次数和取消结果，核对长工具链的压缩拒绝率。按仓复核旧定时器兼容迁移、新增死信及账本，无授权不重放历史任务。

按 [v1.2.1 验收计划](../design/plugin-platform/v1.2.1-upgrade-plan.md)跟踪公网 Git 可信修订、P4 续期、两个轮检周期的持久进度与正式增量。核对[模型、费用与存储](../design/plugin-platform/capacity-and-recovery.md)的跨日占用和 24 小时趋势。逐平台跟进五种授权反馈、实际长报告及 [Admin](../design/plugin-platform/admin-usability.md) 生产只读验收。待授权的旧任务保留预览及阻塞原因。

按 [v1.2 验收清单](../design/plugin-platform/v1.2-upgrade-plan.md)持续跟踪真实授权反馈、共享池压力下的高复杂任务等待时间、五组对照的独立有效样本及长报告完整性。将真实流量、签名回放和模拟网关证据分栏记录在[验收报告](../design/plugin-platform/acceptance-report.md)。调整策略前先核对[配置世代和恢复流程](../design/plugin-platform/config-activation.md)。

[执行计划 P14–P19](../design/plugin-platform/plan.md#轻量-graph-与组件复用)已全面完成实施与实测收口（覆盖 T01–T112 本地双库与独立 OS 进程恢复、WSL2 Linux POSIX/原生 `tgrep 1.2.7`/无根 Podman 沙箱/PG+Redis TLS、真实商用模型 `zhipu`/`kimi` OpenAI 与 Anthropic 四端点 SSE 与前缀缓存实测、本机真实 P4D 2026.1 只读与双库评审，以及 4 张 Admin 设计稿双视口 Chromium 实测），仅剩余“公网正式环境下的真实第三方代码托管与 IM 平台联调、大规模留出集长期收益与跨主机生产切流”项集中在[验收与交接报告](../design/plugin-platform/acceptance-report.md#6-剩余风险与待外部环境验收清单)持续跟踪。
单机 SQLite 与多实例 PostgreSQL 共用[轻量 Graph 编排器](../design/plugin-platform/sdd.md#轻量-graph-编排器)、Pi 会话、自动派发与租约续期恢复，并发专项委派与前缀缓存按[执行设计](../design/plugin-platform/agent-execution.md)和[缓存管理](../design/plugin-platform/context-cache.md)运行，
回合循环、Skill、MCP 与上下文管理按[基础 SDK](../design/plugin-platform/agent-sdk.md)和[上下文执行规程](../design/plugin-platform/context-execution.md)执行。
`billion-context` 仅负责长会话上下文；LLM Wiki 与 CodeGraph、逐次增量维护、定期分区轮检及授权自动灰度按[插件实现](../design/plugin-platform/knowledge-plugins.md)和[核查与轮检](../design/plugin-platform/knowledge-audit.md)执行。
[技能修改建议](../design/plugin-platform/skill-optimization.md)只在隔离环境中验证，由维护者手动修改或提交（接口拒绝直接应用返回 `405`）。
[临时知识](../design/plugin-platform/knowledge.md#未合并代码的知识管理)、[后台预算](../design/plugin-platform/background-budget.md)和[插件数据迁移与清理](../design/plugin-platform/plugin-data.md)按工作区隔离运行，覆盖合入复查、跨日对账与卸载到期自动清理。
P01–P13、C01–C07 与 P14–P19 的完整证据及外部待验项见[验收与交接报告](../design/plugin-platform/acceptance-report.md)。

按[评审效率与质量专项](../../Plan.md#评审效率与质量专项)对照重复取证、收尾提示、搜索开销与抽检结论。新版本须保留样本量、来源和未覆盖范围。按固定版本对照[自动提交恢复](review-observability.md#自动提交恢复与交付)的摘要复用和发布交付，复核单次执行与多轮累计的差异。跟踪专项重试后的成功率和预算阻断，按盲审模型链核对实际费用，用自愿抽检校准[独立 AI 盲审](review-observability.md#独立-ai-盲审)的新增位置线索。先核对已评审但跳过发布的零发现样本，再按模型和风险分组比较召回。搜索对照同时计算工具定义与返回文本开销，并单列固定行补读和引用。

评审质量改进优先完成[真实留出与配对验收](review-quality-plan.md#离线配对回放)、[人工裁决](review-observability.md#评审质量与裁决)抽查。用真实群聊提及、动态工作区和 GitLab 数字项目 ID 核对普通参与者的误判回复、未回复分母及撤回后的汇总，并与人工抽检分开比较。用授权测试仓库的通知回执核对跨轮发布标注、重复率和复发计数，记录缺少快照和未标注的样本。核对固定 Git 源码和候选快照，完成[反馈链盲审](review-quality-plan.md#反馈链离线对照)。用真实账号验收 GitLab MR、托管工单、单问题 IM 报告引用、Slack 频道反馈修订、Telegram 乱序编辑及[归档补收](../design/review-feedback.md#gitlabforgejo-与补收)。核对[工单复开](../output-channels.md)回执与飞书原作者撤回。抽查 GitLab 行评和工单旧引用在跨轮更新后的归属。按相同角色上限和预算策略对照[评审抽检](review-observability.md#评审抽检)与离线金标，比较[专项检查](builtin-agent-whitepaper.md#数据完整性专项检查)的召回、成本和时延。单独统计[内存安全专项](builtin-agent-whitepaper.md#内存安全专项)的误报、证据不足和因名额限制未执行的样本。[评审流程与角色](builtin-agent-whitepaper.md#普通评审的执行流程) · [执行计划](../../Plan.md#评审质量与开发者反馈)

公网新任务使用内置 v2 DAG。自循环改进继续核对同类问题复发时的归并、独立样本质量、导出总字节与闲置库回收。[执行计划](../../Plan.md#内置-agent-自循环改进)

内置 Agent 后续继续校准节点评分、核对预算等待和局部恢复，并在留出集衡量独立复核的作用。[执行计划](../../Plan.md#内置-agent-编排实施) · [编排设计](builtin-agent-whitepaper.md#分批实现与回滚)

A07 至 A09 的公网观察集中登记在[执行计划](../../Plan.md#公网运行观察)。选路质量按部署切换时间核对终态回判的未知原因，并检查分类输入不完整的比例及简单档影子覆盖。[管理面板和观测](review-observability.md)记录排查入口。
选路和代码搜索默认从本地业务库读取。持久分钟与小时桶待在生产流量和实际接收端复核。[本地指标缓存](review-observability.md#本地指标缓存) 自循环诊断待核对固定版本重复取证中缓存命中的比例、授权撤回和新收据的生产覆盖率，并在独立业务样本对照规则和真实模型。[离线回放](builtin-agent-improvement-loop.md#诊断质量离线回放)
HTTP 入口的跨主机 Git 对象留存与恢复待公网样本。Prometheus 和 OTLP 后续补齐影子评估细分指标和联合故障验收。[机器触发接口](review-trigger-api.md) · [发布里程碑](milestones/M43.md)

动态配置后续需在多副本滚动重启时验收文件同步、接收快照分离及旧队列续跑。手动改文件
不需要发布数据库修订，稳定约定见[架构 §3.16](architecture.md#316-运行时配置-generation-与管理-apiruntime-config--config-api)。

分层选路的部署验收需核对自动提交批次在配置换代和预算恢复后的重试，以及历史清理与影子作业并发时的预算记录。v2 长任务负载验收同时检查执行并发满载时记忆仍会写入、配置快照引用能释放。[选路生命周期](builtin-agent-routing.md#一次路由的生命周期)

在 v2 自然评审中验收多轮补取上下文和节点内模型切链后的续审，核验累计上下文、
最终问题复核和次数耗尽时的失败状态与错误通知。构造测试和部署健康检查不能
替代真实模型完成审查的证据；次数与发布边界见[架构 §3.9](architecture.md)。

托管问题生命周期的长期验收需覆盖多次部分修复、累计进度保留、跨提交再次报告
已修复项（包括本轮没有新修复项）、计入 Resolved 前缀的临界正文降级、最终正文与关闭状态一致，以及下一次自然提交的
逐指纹复核日志。还需在自然提交中验收差异外候选文件的固定提交补取、长源码中的问题行保留，
以及企微正文与手机提醒的独立回执和跨重启恢复。单次人工修复和健康检查不能
替代自然流量验收；规则见[输出规范](../output-channels.md)。

企业微信、飞书及 Slack、Discord、Telegram 的既定真实平台验收已由用户确认完成。[企业微信与飞书记录](milestones/M38.md) · [Slack、Discord 和 Telegram 记录](milestones/M39.md#用户确认的真实平台验收)

下一轮按[工单详情与 IM 通知](../../Plan.md#工单详情与-im-通知)核对工单去重、摘要链接、单份报告授权和飞书业务回执。
继续核对插件平台与旧版的企业微信应用和智能机器人、Slack 应用及 Socket Mode、Discord Bot、Telegram 收发与目录能力。按通道分别验证真实回执、图片和入站命令。跟踪同提交多引用的评审次数与增量验证的证据命中和遗漏情况。
IM 任务进度和验收条件见 [Plan.md](../../Plan.md)，接口边界见
[IM 实施规范](../design/im-implementation-spec.md)，外部协议见[来源记录](sources/im-integrations.md)。
[评审结果与投递 Hook 调度](../design/plugin-platform/result-delivery-hooks.md)已接入正式评审和投递。以[阶段记录](milestones/review-hooks-and-diagrams.md)中的双库接管用例为基线，新增媒体操作时继续核对每次写入的准备、发送、回执与对账。

独立验收[执行链可视化](../design/plugin-platform/result-delivery-hooks.md#hook-执行链可视化)和[策略试运行](../design/plugin-platform/result-delivery-hooks.md#hook-策略试运行)。核对逐插件耗时、观察异常、业务回执和明细过期。试运行只抽样启用后新受理的正式评审，验证旧任务、重试和接管不补采，正式投递与配置不受候选策略影响。

核对[Hook 性能基线](../design/plugin-platform/result-delivery-hooks.md#hook-性能基线)在不同副本、窗口和插件版本下的样本数、分位值和超时率。用[策略影响报告](../design/plugin-platform/result-delivery-hooks.md#策略影响报告)验证按操作与评审分开去重、不可比较样本单列、重启后只结算一次，候选策略不污染正式指标。

[图表插件](../design/plugin-platform/review-diagram.md)默认开启。核对默认群通知与仓库图示保留函数、表和字段名，显式隐藏与投递中途收紧的渠道继续使用别名。检查飞书机器人启用状态与诊断阶段是否一致。按[实施记录](milestones/review-hooks-and-diagrams.md)区分离线验证与外部验收。在获授权的测试目标核对飞书同租户上传和卡片、企微正文加透明 PNG 的顺序与单条 ASCII、客户端深浅色背景和缩放。复核真实平台上限、上传权限与转码。跟踪不同模型的关系字段 token 增量、证据合格率、降级次数、去重连续性及独立反馈误归属。

后续对通知变更单独核对仓库链接、工单与 PR/MR 简报、无有效链接时的全文回退，以及发布恢复后的 GitLab 评论锚点。[输出规范](../output-channels.md)
主要未完成项：

- IM-11、IM-17：补原平台动作/范围目录在真实重启组合中的授权证据；命令持久 readiness 和当前授权复查已有实现。
- IM-14：SQLite 和 Redis 已通过本地独立进程接管验证，含 Redis 领取后退出的过期作业恢复和长任务续锁。部署后按 A08 核对实际中断和接管。[验证记录](milestones/M43.md#2026-12-11-队列恢复和升级演练)
- IM-13、IM-19、IM-20：补真实重启、多连接竞争和逐项验收证据。后续 VCS 核对见[公网运行观察](../../Plan.md#公网运行观察)。

## 路线图：运行控制与队列治理（RUN，2026-10）

跟踪同等变更规模下固定 Git 页读取、模型池等待、复核轮数与核验缺口。对照逐行标识启用前后的正式提取失败比例、可比影子样本占比与费用待核数量，单列无对照事实的旧样本。

跟踪[精简后的执行记录](review-observability.md#评审结束后的执行记录)每千次事件的空间、读取耗时、后台评估继续写入量和故障恢复。对照正式评审核心路径、等待时长和质量指标。按当前修订分别统计免费来源检查、通过核验的单元、知识写入量和跨日预算等待，抽查纠错后的逐行引用与事实归属。

稳定约定见[架构 §3.1.1、§3.11](architecture.md)，已完成事项与验证边界见
[M36](milestones/M36.md)、[M37](milestones/M37.md)。后续工作：

- RUN-1：为自动提交排队超时增加按输出渠道推送的通知。当前通过日志、
  run 行 `timeout` 与 Events `timeout` 呈现；IM 请求已复用通知 outbox。
- RUN-2：为缺少完整事件的历史记录设计受控的事件补录；新记录支持保留
  PR/MR、fork 和提交区间重评，不能从旧 run 的 head 猜测原目标。
- RUN-3：将管理端重评接受记录转为持久化待执行载体。当前 202 返回新
  runId，可在 Runs/Live 查询并取消，但进程内等待任务重启后不会自动续跑，
  会由启动清扫标记中断；不得宣称该入口具备跨重启执行保证。
- RUN-4：将取消控制面扩展到尚未封存的 push 收据和成员。当前批次 Cancel 仅覆盖
  已封存批次；取消长 push 积压须同时检查未封存成员，不能据批次数宣称清空队列。
  需要持久禁止取消收据再次展开，并覆盖分页、并发封存和重复投递。

## 路线图：搜索索引与工具链维护（M41 之后）

- 下次计划发布时用正常推送核验[分支与标签同时投递](../design/plugin-platform/source-recovery.md#同批推送分支与标签)。分开核对入站耗时、原因码、固定提交和评审任务，避免以标签成功推断分支已受理。
- 核对生成站点分支的排除记录，确认不产生自动评审任务。用自然发生的推送、P4 提交及 PR 核对[专项角色](review-observability.md#专项-agent-的分配和执行)在模板与最近运行中的归属，对照待执行、已返回和缺失回执的情况。
- 用同一批固定版本查询对照连续同文件匹配的路径压缩，逐条核对还原后的文件、行号和内容。分别记录工具返回量、会话未缓存输入、后续补读和漏报。
- 按[观测验收表](review-observability.md#验收样例)核对持久指标汇总、真实影子作业、迟到结算及导出故障。
- 在公网内置 v2 评审中核对 MCP 调用、真实仓库首次归档、Docker/Podman
  内的索引命中和连续 revision 评审。用 `tgrep --stats` 确认查询使用索引。
- 有界并发哈希与前驱元数据核验已降低增量开销，但 2026-12-09 基准中全量仍更快，默认开启后须按仓库核对增量收益、TTL 未命中与过期库存。
  按仓库核对受控 A/B 评估的查询一致性、p50/p95 和回退，验证容器隔离及运行报告的覆盖缺口。
  跟踪各仓库的全量选择和增量复测耗时，继续评估 managed view/blob 复用和常驻构建器，按[增量索引设计](tgrep-incremental-index.md)
  核对独立全扫描抽检、代表性仓库、共享盘和磁盘峰值。精确快照命中率与增量构建成本分开评估。
- 单独评估 TypeScript 7 的编译与 ESLint 生态迁移，覆盖运行时包和文档站；
  typescript-eslint 8.74.0 与 `@astrojs/check` 的 peer 范围目前仍不含 7.x。
- 镜像工具 jaq v3.2.0、tgrep v1.3.0 已发布，当前仍钉 v3.1.2 / v1.2.7。升级 tgrep 前需在
  真实索引与 `--stats` 下验证，并同步 `tgrep-index` 相关测试与来源记录。
- `packageManager` 仍钉 pnpm 10.20.0（10.x 线最新为 10.34.9）；升级前按本机 store
  约定单独验证，避免 `ERR_PNPM_UNEXPECTED_STORE`。

## 前瞻扩展（未纳入当前交付）

以下候选项未纳入当前交付。

- `k8s_pod` / `firecracker` sandbox：明确隔离需求和运行环境后实现，当前为报错占位。
- Agent 查询成员目录：先定义按渠道授权、候选数量与脱敏返回；不将整份目录交给评审 MCP。
- `queue.workers.lock_ttl_seconds`、`dead_letter.*`：仅 schema 预留，没有运行时能力。

跨 workspace 知识迁移、版本 bump/tag 不在范围。

## 里程碑归档

归档简述问题、解决方式和必要验收限制；当前行为以源码和主题规范为准。

| 里程碑 | 主题 |
| --- | --- |
| [M0](milestones/M0.md) | 项目骨架 |
| [M0.5](milestones/M0.5.md) | 默认评审提示词 |
| [M1](milestones/M1.md) | Git 与单模型评审闭环 |
| [M2](milestones/M2.md) | Agent CLI 与沙箱 |
| [M3](milestones/M3.md) | 大差异与失败恢复 |
| [M4](milestones/M4.md) | 多渠道输出与作者提醒 |
| [M5](milestones/M5.md) | 多 Agent 与 MCP |
| [M6](milestones/M6.md) | 跨 VCS 评审 |
| [M7](milestones/M7.md) | Workspace 定制与记忆 |
| [M8](milestones/M8.md) | 可观测性与离线评估 |
| [M9](milestones/M9.md) | 部署交付 |
| [M10](milestones/M10.md) | 模型元数据 |
| [M11](milestones/M11.md) | 双语用户文档站 |
| [M12](milestones/M12.md) | GitHub App 认证 |
| [M13](milestones/M13.md) | pi 与 oh-my-pi 接入 |
| [M13.1](milestones/M13.1.md) | Agent 搜索与凭据隔离 |
| [M14](milestones/M14.md) | 多源上下文 |
| [M15](milestones/M15.md) | 自动提交调度 |
| [M16](milestones/M16.md) | PR/MR 执行时段与延期 |
| [M17](milestones/M17.md) | 配置存储与迁移 |
| [M18](milestones/M18.md) | 配置合并与发布 |
| [M19](milestones/M19.md) | 运行时配置与管理 API |
| [M20](milestones/M20.md) | 配置管理页面 |
| [M21](milestones/M21.md) | 集成测试与 SVN 修复 |
| [M22](milestones/M22.md) | 配置组合验收 |
| [M23](milestones/M23.md) | 动态配置复审 |
| [M24](milestones/M24.md) | 跨版本迁移与停机排空 |
| [M25](milestones/M25.md) | Workspace 与动态配置复审 |
| [M26](milestones/M26.md) | 配置版本生命周期复审 |
| [M27](milestones/M27.md) | 管理页面与文档实体 |
| [M28](milestones/M28.md) | 逐渠道发布恢复与配置示例校验 |
| [M29](milestones/M29.md) | 文档精简与 Gitea 验收 |
| [M30](milestones/M30.md) | 真实服务验收与 SVN 物化修复 |
| [M31](milestones/M31.md) | 验收范围与部署验证 |
| [M32](milestones/M32.md) | P4 提交者归属 |
| [M33](milestones/M33.md) | 自动批次远端对账 |
| [M34](milestones/M34.md) | GitLab 端到端验收 |
| [M35](milestones/M35.md) | 品牌图标与静态资源 |
| [M36](milestones/M36.md) | 运行控制与队列治理 |
| [M37](milestones/M37.md) | Git push 完整评审单元 |
| [M38](milestones/M38.md) | IM 回调重新评审与恢复修复 |
| [M39](milestones/M39.md) | Slack、Discord、Telegram 本地接入 |
| [M40](milestones/M40.md) | 社交 IM 复审与依赖、模型快照维护 |
| [M41](milestones/M41.md) | 提示词与工具链现代化、依赖升级、tgrep 索引 |
| [M42](milestones/M42.md) | OpenCode v2 适配、依赖与模型快照维护 |
| [M43](milestones/M43.md) | 内置 v2 发布与旧 Agent 退役 |
| [P0–P15](milestones/local-priority-queue.md) | 本地优先执行队列 |

归档规则见根 [AGENTS.md](../../AGENTS.md)；详细过程由 Git 历史追溯。
