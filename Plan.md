# Code Review 重构全功能执行计划

## 本轮需求与实施范围

2026-11-30 设计基线为 `c2b4a7d`。实施状态见下方执行进度。每次领取一行，将本行编号、实际修改、测试命令、发现的用例数及遗留项记入交接记录。先读本行的专题，遇到共享接口再读相邻专题。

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

| 批次 | 当前状态 | 本批证据与剩余工作 |
| --- | --- | --- |
| A01 | 探针通过 | Windows 与断网 Linux 各 10 个 profile。生产 worker 的 P1–P5 组合验收归 A03/A05/A07。[实测](docs/ai/sources/builtin-agent.md#a01-探针实测) |
| A02.1–A02.2 | 首批已接通，综合门禁未全过 | 文件 workspace 的 `agent.context_compaction.{auto,threshold_percent,prune}` 可从 Admin 发布、清除覆盖。v3 按 workspace 存差异。SQLite 验证重开数据库、手改 YAML、旧快照和冲突。三种 ConfigStore 定向测试 293 项通过、1 项跳过。旧进程矩阵通过 v1/v2 兼容、v3 写入及 v4 拒绝。 |
| A02.3–A02.4 | 固定目的地的搜索覆盖已验证 | 文件 workspace 的搜索开关、provider 顺序、排除项、超时和固定目的地凭据可在 Admin 保存、轮换和清除。SearXNG 自定义地址的凭据绑定、模型组、提示词、插件、路由、触发、观测和无头 `needsStore` 分批接入，完整 D1–D3 待验。 |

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
