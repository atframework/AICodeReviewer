# AICR 执行计划

## 插件平台重构

插件平台重构已完成[产品规格与验收](docs/design/plugin-platform/spec.md)、[技术白皮书](docs/design/plugin-platform/whitepaper.md)、
[软件设计说明书及分册](docs/design/plugin-platform/sdd.md)和[分步执行计划](docs/design/plugin-platform/plan.md)的编写。
产品代码尚未启动实施，后续将从 P01 的现行行为清单开始。首版正式接入 LLM Wiki 与 CodeGraph，逐次增量维护与定期分区轮检并行运行；
`billion-context` 作为[会话上下文插件](docs/design/plugin-platform/context-execution.md#billion-context)单独验收。
[技能路由评估](docs/design/plugin-platform/plan.md#技能路由的配对评估)按同一次变更核对技能选择、完整评审和共同遗漏，另用固定回归集做离线消融实验。
[技能修改建议和新技能草稿](docs/design/plugin-platform/plan.md#技能修改建议和新技能草稿)通过隔离试验验证效果。有权限的维护者自行修改技能或提交到仓库，后续按可信版本复查。
[知识库持续评估](docs/design/plugin-platform/plan.md#知识库持续评估与自动优化)复用技能路由的评估和自循环改进流程，跟踪每次更新的长期收益与多库边际贡献，用蜕变测试复查知识变化，按预设条件自动优化、发布和回退检索与融合策略。
[工作区数据与资源管理](docs/design/plugin-platform/plan.md#变更知识后台预算与插件数据)按变更隔离未合并知识，统一限制后台费用与并发。插件升级时验证数据迁移，卸载后由宿主按期限自动清理。
新平台采用空库全新部署，旧数据归档后按需导入知识与历史记录。下方继续独立跟踪现行版本的未完成验收项。

## 评审结果与投递 Hook

[通用 Hook 调度](docs/design/plugin-platform/result-delivery-hooks.md)已接通 `result.validate`、`result.commit`、`delivery.prepare`、`delivery.send` 和 `delivery.reconcile`。阶段 0 已在 SQLite 和 PostgreSQL 验证无订阅、拒绝、收紧、观察异常、崩溃恢复与对账。[阶段记录](docs/ai/milestones/review-hooks-and-diagrams.md)列出了调度、图表、管理端与双库验收证据。

在管理端提供[Hook 执行链](docs/design/plugin-platform/result-delivery-hooks.md#hook-执行链可视化)，按目标和尝试查看各插件的决策、耗时、限制变化及最终回执。[策略试运行](docs/design/plugin-platform/result-delivery-hooks.md#hook-策略试运行)默认关闭，仅抽样开启后新受理的正式评审。在隔离环境中比较候选策略，不回放历史记录，不产生实际投递或自动发布。

[Hook 性能基线](docs/design/plugin-platform/result-delivery-hooks.md#hook-性能基线)按插件和阶段比较 P50、P95、P99 与超时率。试运行结束后生成[策略影响报告](docs/design/plugin-platform/result-delivery-hooks.md#策略影响报告)，列出预计新增拦截和解除拦截的比例、受影响渠道、限制变化和样本缺口。两者沿用执行链与试运行记录，和图表插件分开验收。

## Review 问题关系图

按[关系图插件说明](docs/design/plugin-platform/review-diagram.md)默认开启图示。每份报告最多一张图，按证据和风险选最多 3 个问题，无关路径分区展示。按致因选择流程图、时序图或状态图，支持新旧对比和风险高亮。复用评审证据，按渠道脱敏，在管理端提供交互和源码定位。按[布局与压缩试验](docs/design/plugin-platform/review-diagram-research.md)验证透明 PNG、原生图表和 ASCII。企微默认允许正文加原图两条，受限时回退单条 ASCII。上线前按授权渠道核对转码、显示效果和速率。

同一 PR/MR 的 IM 通知[省略重复附图](docs/design/plugin-platform/review-diagram.md#跨轮次图表去重)，有空间时提示“图示未变”。[图表反馈](docs/design/plugin-platform/review-diagram.md#图表独立反馈)单独统计，维护者确认有误后暂停复用，修正并核验后重新附图。通知正文沿用现有脱敏规则。

## 评审效率与质量专项

按表中顺序交付，每阶段记录入口、真实调用链、回归和待验项，最终按[仓库门禁](docs/ai/AGENTS.repository-baseline.md)复验。基线为 93e707b8 加本地 047、模板与质量视图。公网原始汇总只放在本地分析报告，公开文档仅使用合成或脱敏样例。

| 优先级与阶段 | 基线与目标 | 验收与进度 |
| --- | --- | --- |
| P0 诊断与任务收尾 | 固定 11 例中 2 次多报。分离重复取证、缓存交付、恢复与证据不足。按剩余时间和进展提醒收尾，保护发布与取消 | 本地 11 例多报降到 0，匹配 4 例，漏报 0。已验重复读取缩写、流中断、重试与真实 Pi 回环交付，待线上自然样本 |
| P0 代码搜索 | 固定版本 24 次查询，705 行。试验路径缩写约省 27% 返回文本。按意图定位证据、有限补查、紧凑分页，保留普通模式 | 已实现。tgrep 1.2.7 本地同排序 705 行还原一致，o200k_base 从 19184 降至 14266。两组合成仓库的 316 个坐标跨页还原一致。24 个定义首屏从 19 增至 24。待核对线上账单与召回 |
| P1 专项角色 | 047 可区分入队和请求完成。补足请求、有效检查、核验、未覆盖与预算，按角色给出开销和证据 | 已接入模板、最近运行、独立复核、预算与未覆盖状态。待获准后核对自然入队样本 |
| P1 质量与管理面板 | 已分离报告与抽检。补充排查入口、风险分组、样本分母、可比较基线及历史、CI、模型提示的来源 | 已接入概览下钻、跨页键盘导航、抽检趋势、异常分流与分组导出，纳入已评审但跳过发布的零发现任务。待积累同口径人工样本 |
| P1 失败与恢复 | 保留固定摘要和待复核位置，区分发布失败与主审完成 | 验证密封检查点、累计限制、权限撤回、复开分类、专项分段计时和独立 AI 盲审。按盲审模型链核对实际费用，按仓库复查自适应构建耗时 |
| P1 综合复验 | 公网仅只读核对，区分基线、合成测试与真实效果 | 验证范围包括中英文文档、示例、AI 指南、回归、性能和完整门禁。未获授权不部署、不发通知、不调用付费模型 |

## 整体进度

内置 v2 切换与备份恢复演练记录见 [M43](docs/ai/milestones/M43.md)。后续继续用独立业务样本和已授权模型建立 D05 对照，
并在发布后核对真实影子作业、导出故障与原时间桶回填。

### 公网运行观察

按镜像、配置修订、入口和工作区登记自然流量。选路回判以 2026-12-11 11:43（北京时间）为此次修复的分界。留存脱敏摘要，注明观察范围及缺少的样本。

| 批次 | 待核对 |
| --- | --- |
| [A07 选路与用量](docs/ai/review-refactor-implementation.md#a07) | 新版上线后核对跳过分类的比例、初派与升级、阶段请求数、输入和输出 token、缓存命中与 p50/p95。有可核实的漏报或费用异常时，用固定源码和收据复核。费用按带日期的公开 API 价格离线估算，标明未知用量。 |
| [A08 入口与诊断交付](docs/ai/review-refactor-implementation.md#a08) | 补 Webhook、调度、自动批次、机器 API、Admin 重审及长任务、IM 的自然运行和恢复证据。关联 v2 根任务、固定来源与配置、节点收据和发布结果。核对每次交付后的诊断登记、同类问题归并、重复发布、运行回退，以及摘要上限生效后的请求数和延迟。 |
| [A09 生产模型目录](docs/ai/review-refactor-implementation.md#a09) | 在生产请求、目录刷新或回退时核对模型解析来源、窗口、输出限制、价格、快照及就绪状态。离线模式核对实际目录来源和上游目录请求数。 |

后续跳过 SVN 专项验收。其余 VCS 等公网正式环境产生对应样本，再按后端和入口核对仓库范围、固定版本、作者、重试取源和发布恢复。没有样本的组合记为待观察。[F3 验收](docs/ai/review-refactor-acceptance.md#最终贯通场景) · [IM 验收](docs/design/im-acceptance.md#7-vcs-和评审语义-v01v08)

## 执行进度

| 批次 | 剩余工作 |
| --- | --- |
| [A02 配置与凭据](docs/ai/review-refactor-implementation.md#a02) | 补核对 D1–D3 和其余配置读取方。复验多副本文件同步、发布后恢复旧任务、撤权与凭据目的地隔离。 |
| [A03 内置 worker 与恢复](docs/ai/review-refactor-implementation.md#a03) | 补非 API 入口的持久恢复、跨宿主会话读取和交互模式，核对快照、租约及发布收据。 |
| [A04 Provider 与用量](docs/ai/review-refactor-implementation.md#a04) | 用获准账户核对其余身份和计费，完成 U1–U4 的分类、直连、宿主节点和跨进程对账。 |
| [A05 插件、搜索与压缩](docs/ai/review-refactor-implementation.md#a05) | 补 Git 和本地插件制品登记、分发及后台委派接管。沿用已有摘要调用量基线，对照多文件合并与逐文件摘要的关键缺陷、行号和送审 token。 |
| [A06 分层选路与长任务](docs/ai/review-refactor-implementation.md#a06) | 公网已核对 `033_agent_orchestration_window`。补 R1–R6 剩余组合，验证评审续取上下文、节点内切链、长任务满载时的记忆写入和快照释放。 |
| [O01 tgrep 跨版本增量索引](docs/ai/tgrep-incremental-index.md#实施与回滚) | 12 月 9 日基准的全量构建更快，增量默认开启后应分仓核对回退与过期率。用现有 A/B 评估器补代表性仓库和共享盘样本，核对查询一致性、p50/p95、回退和磁盘峰值。跟踪各仓库主动全量和定期复测的成本，评估 managed view/blob 复用与常驻构建器。 |
| [O02 自动回判与选路评估](docs/ai/review-refactor-implementation.md#o02) | 分类输入不完整的原因已在公网 Admin 显示。按切换时间继续核对未知回判、分类原因和简单档影子覆盖，做各入口配对采集和 Q1–Q3 联验。核对恢复和保留期清理时的影子预算收据。 |
| [O03 管理面板与观测导出](docs/ai/review-refactor-implementation.md#o03) | 公网已确认 034 的选路与搜索持久指标入库。工作区已实现按时间桶查询和逐指标曲线，待发布后核对自然流量。继续核对真实影子作业与 Prometheus、OTLP 接收端的联合故障。[Admin 历史曲线方案](docs/ai/review-observability.md#admin-历史曲线方案) |

### 内置 Agent 编排实施

继续校准节点评分和独立复核收益，用相同输入、模型和预算对照。联合验证长任务恢复、预算等待和跨进程接管。跨主机 Git 对象留存和恢复按 F3 等待公网样本。[编排设计](docs/ai/builtin-agent-whitepaper.md#分批实现与回滚) · [离线样例](example/builtin-agent-orchestration.md#三组离线对照样例) · [F3 验收](docs/ai/review-refactor-acceptance.md#最终贯通场景)

## 内置 Agent 自循环改进

| 批次 | 剩余工作 |
| --- | --- |
| D01 配置与任务身份 | 复验公网配置换代、改目录及诊断开始后撤权。 |
| D02–D03 运行记录与诊断链 | 模型中断与重试、重复取证及逐通道发布收据已通过本地验收。上线后按入口核对收据覆盖率，用正常大变更对照重复请求异常。[诊断证据](docs/ai/builtin-agent-improvement-loop.md#诊断证据改进) |
| D04 容量与同类合并 | 在公网共享卷核对每个项目只保留一份完整导出，复查旧版及临时目录回收、恢复和磁盘占用。评估闲置库归档的配额释放，补同义问题合并证据。[文件保留规则](docs/ai/builtin-agent-improvement-loop.md#文件知识库与同类归并) |
| D05 质量对照 | 11 个合成标注样本已建立规则基线。已从脱敏摘要定位中断和高调用量采样窗口。补根任务级收据、独立标签及正常大变更对照，用同一留出集比较模型与规则的漏报、误报、证据支持率、错误合并、调用和费用。[离线回放](docs/ai/builtin-agent-improvement-loop.md#诊断质量离线回放) |
| D06 上线回写 | SQLite 与 PostgreSQL 已验证证据不足后带有效收据复开、验证范围内复发及旧任务收据迟到。上线后按 A08 核对自然复发和各入口实际回写。 |

[技术设计与验收](docs/ai/builtin-agent-improvement-loop.md)记录容量、索引和问题卡格式。

## 评审质量与开发者反馈

RQ01 至 RQ09 覆盖评审、反馈处理和质量验收。主审支持按路径取证，候选核验和九类专项均为可选影子作业。已覆盖全文压缩、三轮复查提示、GitHub 和 Gitea 引用旧摘要行及宿主 CI 文件读取。已用三个托管平台的模拟回执验证四轮复发、同提交重投和旧提交迟到。[自动复开](example/README.md#reopen-a-confirmed-recurrence)默认关闭。部分覆盖时保留缺席项。

签名 VCS 反馈、IM 陈述与撤回、独立分析、两轮比较和[质量页裁决](docs/ai/review-observability.md#评审质量与裁决)已接通。托管工单的短码可定位原 PR 或 MR，工单复开后旧短码仍有效。GitLab 支持行评与摘要，Forgejo 沿用 Gitea 兼容事件。可信宿主可分页补收归档事件。飞书和 Telegram 支持回复本人原反馈或单问题机器人报告，飞书支持群内原作者撤回。Telegram 可选同步编辑，Slack 可选同步频道反馈、编辑和删除。质量页支持跨轮发布标注、重复率、复发计数和脱敏导出。

后续在已授权测试仓库抽查 GitLab 行评、工单评论和通知回执，核对跨轮标注。在[评审抽检](docs/ai/review-observability.md#评审抽检)中纳入零发现任务，核对样本召回率、误报占比和覆盖数，分别统计专项角色上限对成本与漏报的影响。用跨项目真实样本做[离线配对回放](docs/ai/review-quality-plan.md#离线配对回放)，核对固定 Git 源码、候选过滤、误抑制、漏检、复发、反馈链与专项评审成本。用隔离环境验证异常降级和恢复。

[评审流程与角色](docs/ai/builtin-agent-whitepaper.md#普通评审的执行流程) · [分步实施与验收](docs/ai/review-quality-plan.md) · [反馈来源、引用与模型链](docs/design/review-feedback.md)

## IM 剩余验收

| 任务 | 待核对 | 验收出口 |
| --- | --- | --- |
| IM-11、IM-17 | 真实重启时的授权、目录与按钮动作。 | A08、X01、X03 |
| IM-14 | SQLite 和 Redis 已通过本地跨进程接管。Redis 领取后退出可在锁过期后恢复，长任务续锁至完成，每个请求仅执行一次。按 A08 在对应队列后端核对实际中断和接管。 | R10–R13 |
| IM-13、IM-19 | 本地已核对提交作者与聊天操作者隔离。补真实重启、多连接竞争和验收映射，其他 VCS 取源按公网样本核对，跳过 SVN 专项。 | V03、R05、R16、X01–X10 |
| IM-20、IM-22 | 为其余验收断言补齐源码、测试和执行证据的对应关系，完成适用门禁。 | [IM 验收矩阵](docs/design/im-acceptance.md) |

[IM 实施规范](docs/design/im-implementation-spec.md) · [验收矩阵](docs/design/im-acceptance.md) · [企业微信与飞书验收](docs/ai/milestones/M38.md) · [Slack、Discord 和 Telegram 验收](docs/ai/milestones/M39.md#用户确认的真实平台验收)

## 全功能手册

[实施手册](docs/ai/review-refactor-implementation.md) · [验收手册](docs/ai/review-refactor-acceptance.md) · [仓库门禁](docs/ai/AGENTS.repository-baseline.md) · [AI 文档导航](docs/ai/index.md)

## 仓库 Agent 指引维护

本节跟踪开发本仓库时使用的指引和 skills。Claude Code 的 A11 兼容性检查见[开发客户端资料](docs/ai/sources/clients.md#claude-code)。

- A43 在获准的模型环境复测 skill 自然选择，覆盖正负例和留出的近似请求。
- A44 用相同输入、模型、工具、权限和预算比较现版与基线的产物、耗时和用量。此前未获准将私有 skill 发往外部模型。
