# Code Review 重构全功能执行计划

## 整体进度

本轮 15 个批次中，**8 个已通过本批验收，7 个部分完成**。A07 四策略留出集验收已通过，公网 29 个工作区已切换到内置 v2 DAG。正式发行镜像已移除外部 Agent 适配器和旧顺序任务执行器，自循环改进启用。其余批次的扩展验证见下表。

### 批次状态

| 批次 | 状态 | 已有结果 | 完成本批还需要 |
| --- | --- | --- | --- |
| [A01 SDK 与插件探针](docs/ai/review-refactor-implementation.md#a01) | **本批已验收** | Windows、断网 Linux 均完成锁版探针。 | 生产 worker 的组合验收计入 A03、A05、A07。 |
| [A02 配置与凭据](docs/ai/review-refactor-implementation.md#a02) | **部分完成** | 压缩、搜索和插件配置已覆盖 YAML、Admin 与数据库。工作区影子预算和并发覆盖通过 Chromium 的保存和清除回归。 | 核对其余实际消费者并完成 D1–D3。 |
| [A03 内置 worker 与恢复](docs/ai/review-refactor-implementation.md#a03) | **部分完成** | CLI、签名 Webhook、断网 Podman 及机器 API 双库接管已验证。Admin Live 纠偏和追问通过 Chromium 与真实 SVN。正式 CLI 通过会话树、fork 和 dry-run 导入。 | 补更多交互模式和非 API 正式执行入口的持久恢复。 |
| [A04 Provider 与用量](docs/ai/review-refactor-implementation.md#a04) | **部分完成** | 八种 provider 已接入直连与内置 Agent。智谱和 Kimi 两种协议通过真实账户验收，Ollama 通过本地模型直连和 Pi 工具往返。逐请求账本已对账。Copilot 三种协议及 OAuth 刷新通过回环。 | 验证其余需要真实账户的身份与计费，并完成 U1–U4 的统一对账。 |
| [A05 插件、搜索与压缩](docs/ai/review-refactor-implementation.md#a05) | **部分完成** | 插件商店、更新、MCP、四种搜索后端、只读导航和双阈值压缩已定向验证。实际 npm 两版制品通过离线回滚；压缩检查点通过 Windows 到断网 Linux 续审。搜索已与选路数据完成双库导出对账。 | 补 Git 和部署本地包的固定制品登记、正式多副本制品分发及后台任务接管。 |
| [A06 分层选路、提示词与长任务](docs/ai/review-refactor-implementation.md#a06) | **部分完成** | 分类、固定 generation 模型组和持久初派已接入。长任务正式产物通过 Git、SVN、经典 P4 和 P4 stream 的双库双进程接管、证据行核对、零预算和取消。工作区三模型组覆盖通过 Chromium。 | 补 R1–R6 剩余联合验证和真实模型分层对照。 |
| [B01 HTTP API 与鉴权](docs/ai/review-refactor-implementation.md#b01) | **本批已验收** | T1–T2 覆盖 listener 鉴权、TLS、作用域、三层限流、请求归属及真实进程排队撤权。PostgreSQL、Redis 双副本撤权和共享配额已核对。 | 随 B03 和 F3 复验最终制品的跨进程恢复。 |
| [B02 固定 VCS 目标](docs/ai/review-refactor-implementation.md#b02) | **本批已验收** | T3–T5 通过 Git 四类宿主、带只读认证的 SVN、经典 P4 和 P4 stream 实际取源，覆盖历史视图、固定导入标签和越界。 | 随 F3 复验最终制品的授权、原版本及发布收据。 |
| [B03 请求持久化与调度](docs/ai/review-refactor-implementation.md#b03) | **本批已验收** | T6–T8 覆盖双库各 21 个固定源与队列组合、正式发布收据丢失和租约接管。隔离 PostgreSQL 断库后 GET/POST 返回可重试 503，恢复后同键仍返回原版本。 | 随 F3 复验最终制品与发行回滚。 |
| [O01 tgrep 指标](docs/ai/review-refactor-implementation.md#o01) | **本批已验收** | S1–S3 的查询、窗口汇总、容量和共享快照租约通过双库专项。正式制品的双库多进程探针和 Git 夹具复验通过。 | 与选路质量一起纳入 O03 最终双出口对账。 |
| [O02 自动回判与选路评估](docs/ai/review-refactor-implementation.md#o02) | **部分完成** | 固定抽样、复杂档内联回判、离线校准、Git 签名 Webhook 及四种 VCS 机器入口的后台影子已接入。双库正式构建已核对固定源、账本、零预算、dry-run、撤权和 Admin 查询。 | 完成其他入口的配对采集、验证器和 Q1–Q3 联验。 |
| [O03 管理面板与观测导出](docs/ai/review-refactor-implementation.md#o03) | **部分完成** | 正式双库产物以同一签名评审向 Admin、Prometheus 和 Collector 核对搜索与选路回判。影子费用、凭据轮换和出口故障已单独定向验证。 | 补真实模型评估明细及最终联合故障验收。 |
| [A07 候选制品联合验收](docs/ai/review-refactor-implementation.md#a07) | **本批已验收** | 四组覆盖同一批 100 个变更，33 个简单档、67 个复杂档。两组选路均无复杂漏派，400 次评审都有初派或固定策略、物理请求和耗时证据。 | 关键缺陷命中、API 费用估价和线上延迟继续记录。 |
| [A08 切换与退役旧 Agent](docs/ai/review-refactor-implementation.md#a08) | **本批已验收** | 公网活动配置修订 10 的 29 个工作区均执行内置 v2 DAG。正式镜像已移除七种外部适配器和顺序任务执行器，配置校验拒绝旧 Agent 和顺序任务策略。旧任务记录可查询。 | 通过公网业务流量观察实际任务及其诊断回执。 |
| [A09 离线模型目录与发行](docs/ai/review-refactor-implementation.md#a09) | **本批已验收** | 正式镜像断网启动，目录摘要、模型窗口和价格通过复验，上游目录请求为零。公网切换前后均核对配置、业务库及健康检查。 | 保留发行证据和两份可恢复的切换备份。 |

状态按批次统计，子项合并计入所属批次，IM 独立待办另计。**本批已验收**表示已通过本批要求的验收，**部分完成**表示已交付部分能力且仍有未实现或未验证的工作，**待实施**表示尚无本批的实施记录。批次状态变化时同步更新页首计数，在[执行进度](#执行进度)记录新证据和遗留项。

### 后续关口

- **内置 Agent**。复验 A03 的恢复与会话操作、A04 的真实账户和账本、A05 的插件与搜索组合。A06 联验长任务与选路质量，A02 的配置覆盖随各功能验收。
- **外部入口与观测**。B01–B03 已通过本批验收，最终 F3 仍需在发行制品复验。O01 交付搜索组合证据，O02 补更多入口和自动校准，两路共同交 O03 的导出验收。
- 公网已通过 A07 至 A09 的切换与发行检查。继续记录实际评审和自循环改进结果，完成自循环改进的独立样本对照、跨项目容量与恢复验证。

### 内置 Agent 编排实施

按[白皮书实施顺序](docs/ai/builtin-agent-whitepaper.md#分批实现与回滚)推进。运行时和评估增量沿用 A06、O02、A07 的批次计数。

| 增量 | 进度 | 验收与下一关 |
| --- | --- | --- |
| 顺序长任务验收与计量（A06） | 已接入 Admin，SQLite 和 PostgreSQL 专项通过 | 固定 SVN r2 取证、前驱 MCP、独立复核、旧租约恢复、取消和中断计量均已核对 |
| 计划与路由契约（A06、O02） | 已通过 v2 Admin、真实 Pi 回环和 Kimi 影子烟测 | 阈值边界、修正和重复提交、不交工具零节点派发及 system/user 分层已核对。评分稳定性待正式留出集 |
| DAG、闭环、记忆与插件 | 只读 DAG 双库及本地候选镜像的断网验收通过，已接 replan、文件记忆以及机器 API 和 IM 命令的单节点评审 | CLI、Webhook、排程和 Admin 重审还需接入同一编排并保留各自交付收据 |
| 三组编排对照（A07） | 合成收据已可重放，开发模型短请求已通过 | 正式发布核对四组选路的样本覆盖、初派、请求账本和延迟，三组编排对照保留在开发记录中 |

2026-12-04 顺序长任务从标准机器 API 固定 SVN r2，再由 Admin 提交。SQLite 与 PostgreSQL 的真实 Pi 回环均读到了已声明的前驱收据，执行与独立复核分别记账。续跑只重做未提交步骤，账本 10 次尝试中 9 次有总 token 和估价，另 1 次中断。合法引用但缺调用方证据的任务以 `criterion_inconclusive` 停止。变更涉及的 4 项定向测试覆盖两库及第六步取回第一步、历史收据和计量对账。证据见 `build/logs/agent-orchestration-0/native-admin-sqlite.log`、`native-admin-pg.log` 和 `targeted-pg.log`。

同批全量覆盖率验证发现 5,770 项，5,732 项通过，37 项按环境跳过，1 项失败。现有 `im-store-pg.test.ts` 的阻塞入箱用例要求小于 1,000 ms，全量实测约 2,167 ms，新建 PostgreSQL 定向复跑约 1,217 ms。SVN 和 Perforce 专项另有 11 项通过，Perforce 使用仓库约定的 p4d 3042095 和进程级 `P4CHARSET=none`。ESLint、TypeScript、Markdown、包构建、6 份 eval 夹具结构检查和 60 页双语站点构建通过。失败项与复跑分别记录在 `build/logs/agent-orchestration-0/tests.log` 和 `targeted-pg.log`。

2026-12-04 使用开发手册指定的配置，各执行一次智谱和 Kimi 的受限合成代码请求。两项均返回非空结果与用量。记录见 `build/logs/agent-orchestration-v2/dev-llm-smoke.log`。

同日 v2 Admin 在 SQLite 和 PostgreSQL 均通过固定 SVN r2 的真实 Pi 回环。宿主拒绝只有文本输出的计划，并在两个前驱均验收后领取汇合节点。成功运行记录 12 次物理请求，均关联阶段和节点尝试。另用开发 Kimi 账户经真实 Pi 提交一节点影子计划，2 次请求均报告用量，合计 2,319 token。文件记忆定向覆盖工作区与 revision 隔离、TTL 和撤销后重放。证据见 `build/logs/agent-orchestration-v2/native-admin.log`、`native-admin-pg.log` 和 `dev-kimi-shadow.log`。

同一真实 Pi 回环已将任务结束后提取的知识写入文件索引，在后续运行注入，并经 Admin 撤销后验证旧 ID 不再返回。IM PostgreSQL 验收使用连接获取到事务结束的统一期限，原一秒断言保持不变。修复后 15 项双库与 IM 定向用例通过，包含前次失败用例。证据见 `build/logs/agent-orchestration-v2/memory-native.log` 和 `deadline-pg.log`。

本轮先验收本地实现和候选镜像。首次 v2 全量仅有配置清单 U24 失败，已补齐编排字段在全局、工作区默认及实例中的元数据。配置与运行时定向 96 项、真实 SVN/Perforce 专项 11 项通过。后续全量与 rootless 镜像并发期间出现四项 Git 取源或旧评审跟进超时。四项均按原条件定向复跑通过，仍需镜像完成后串行复验全量门禁。证据见 `build/logs/agent-orchestration-v2/final/tests.log` 和 `git-timeout-recheck.log`。

WSL Debian 的本地候选镜像为 `localhost/aicr-orchestration:acceptance-final-20261204185006`，镜像 ID 前缀 `38bbf25ca0f4`。在 `--network none` 容器中用 SVN r2、真实 Pi 和回环模型夹具完成 v2 规划与并行汇合，12 次物理请求逐条对账。镜像复验文件记忆持久化、后续注入和 Admin 撤销，核对随包提示词及 Kilo 7.8.40、Bun 1.4.5 的入口。日志见 `build/logs/agent-orchestration-v2/container-rechecked.log`。

本地实现与候选镜像验收完成。基于同一候选镜像、临时 PostgreSQL 与两套 Redis 执行 Linux 全量覆盖率门禁，5,736 项通过、38 项按环境跳过，行覆盖率 87.12%。Windows 前一轮全量暴露的 IM 取连接取消与记忆并发发布已修复；这两项与同轮 Git 分页、子进程树清理分别纳入最终 Windows 定向复验，合计 26 项通过。ESLint、TypeScript、Markdown、包构建、六份 eval 夹具、三组离线对照、Chromium 57 项及双语配置引用与 60 页站点构建通过。日志见 `build/logs/agent-orchestration-v2/linux-coverage-rechecked.log`、`rechecked-pg.log` 和 `rechecked-win/`。

三组离线对照从合成收据重算的已知用量分别为 400、480、600 token，已知估价为 800、960、1,200 微美元，第三组的用量及估价覆盖均为 11/12。当时的镜像用于本地验收。[离线对照脚本](packages/eval/scripts/compare-agent-orchestration.mjs)

2026-12-04 进入配置迁移和影子验证。v2 影子规划可使用同一配置代次中已完成的机器 API dry-run，v1 和 v2 执行模式继续拒绝该来源。断网候选镜像 `e297143064bd` 使用真实 Pi、固定 SVN r2 和回环模型，确认两次 planner 请求、零节点派发和幂等重放。另从 Admin 发布隔离工作区的 SQLite 配置覆盖后重跑，同样未发布报告。日志见 `build/logs/agent-orchestration-v2/shadow-migration-container.log` 和 `shadow-database-config.log`。

同轮 Linux 全量 5,737 项通过、38 项按环境跳过，行覆盖率 87.11%。新增的 SQLite 回归可将版本 013 的数据库迁至 030，并保留历史评审。Windows 的静态检查、构建、Chromium 57 项和双语站点 60 页通过。证据见 `build/logs/agent-orchestration-v2/shadow-migration-coverage.log`、`shadow-migration-store.log` 和 `shadow-win/`。

公网同主机的隔离演练通过。完整镜像构建受依赖下载和证书问题影响，改用已获授权的同一源码重新编译应用层，复用正式镜像的系统层。演练镜像 `279ba5a06c28` 使用现行文件配置通过校验和 readiness，将一致性 SQLite 副本由 `013_im_reply_payload` 升至 `030_agent_orchestration`，数据库活动配置版本保持一致。该镜像另以合成 SVN 和回环模型完成工作区配置发布及影子验证，确认两次 planner 请求、零节点派发和零报告发布。证据见 `build/logs/agent-orchestration-v2/public-migration-app.log` 和 `public-dynamic-shadow.log`。

旧正式镜像可以打开迁移前副本，对迁移后的副本返回 `schema_version_unsupported`。正式迁移前需保留同一切换窗口的镜像、配置和数据库备份。恢复写入后需备有支持新 schema 的回滚镜像，不能仅回退旧标签。演练结束已删除临时生产配置和数据副本，正式容器、配置和业务库保持原状态。正式 A07 与执行入口切换继续等待放行。证据见 `build/logs/agent-orchestration-v2/public-migration-rollback.log`。

### 最新验收结果

- 2026-12-05 公网只读复查确认，配置修订 9 为 29 个工作区启用了内置 v2 执行，修订生效后有 3 次成功评审，其中 2 次没有 v2 根任务。挂载的 YAML 仍有一处旧 Agent 选择。预演替换该项并写入 v2 执行方案后，文件和当前数据库配置中均未检出旧 Agent 选择或顺序任务策略，合并配置通过候选版本的 v2 校验。正式服务仍运行原镜像。证据见 `build/logs/agent-v2-production-migration/config-v2-strict-preview.log` 和 `production-latest-readonly.log`。
- 同次公网演练用业务库的一致性副本执行迁移 031。迁移前后均有 2,643 条历史评审记录，活动配置修订均为 9。新版本验证迁移后的副本通过，旧版本验证迁移前副本通过。旧版本拒绝迁移后的数据库。正式切换恢复写入前须备妥兼容 031 的回滚版本，以保留切换后的新数据。证据见 `build/logs/agent-v2-production-migration/schema-031-rollback-preview.log`。
- 旧存储层加入迁移 031 定义后，也通过了迁移后副本的校验和历史记录核对。此项验证到存储层为止，整套回滚镜像和服务仍需验收。证据见 `build/logs/agent-v2-production-migration/schema-031-forward-compatible-preview.log`。
- 本轮完整门禁发现 5,795 项测试，5,766 项通过、29 项按环境跳过，行覆盖率 88.35%。ESLint、TypeScript、Markdown、应用构建、6 份 eval 夹具校验、Chromium 57 项和双语站点构建 60 页均通过。文件模式的 v2 启动已通过持久数据库回归。候选镜像 `4c0a352fa1bb` 断网启动后健康和就绪检查均为 200，容器 PATH 中未检出旧 Agent CLI。证据见 `build/logs/agent-v2-production-migration/final-assessment/` 和 `production-candidate-container-smoke.log`。
- 同一候选镜像在断网容器中使用本地 Git 完成 CLI dry-run，返回 v2 根任务 ID。回环端点收到 3 次评审请求和 1 次自循环改进请求，报告外发数为零。证据见 `build/logs/agent-v2-production-migration/production-candidate-linux-review.log`。
- tgrep 修复后的全量覆盖率发现 5,769 项，5,743 项通过，26 项按环境跳过，行覆盖 87.53%。真实服务专项 694 项、长任务专项 4 项、Chromium 57 项及双语站点构建 60 页通过。
- SQLite 和 PostgreSQL 各通过 21 个机器入口与队列组合。同一签名 Git 评审在两库均对账 Admin、Prometheus 和 Collector 的搜索命中、选路回判及请求量。
- Windows tgrep 标记发布回归与其他全量测试均通过。ESLint、TypeScript、包构建、6 份 eval 夹具结构检查、正式制品探针、双语校验及 `git diff --check` 通过。仓库级 Markdown 唯一问题是未跟踪的 `Note.md:32` 缺末尾换行，181 份已跟踪文件检查通过。验收日志在 `build/logs/review-refactor-p4-stream/final-tgrep-identity-baseline/`。
- 已基于公网修订 9 拟定 A07 测试链。公网白名单中的 21 个公开 Git 仓库均可匿名读取。100 个固定提交通过结构预检，其中 33 个简单档样本和 1 个标注了预期缺陷的复杂样本已复核。另 66 个复杂样本仍须核实预期结果。开发配置中的智谱账号用于总预算 10 美元的小测。首轮 16 次评审有 2 次未通过，复跑确认模型在 `lgtm` 后附了说明。调整提示后，两个失败样本重新通过四组评审。另确认模型将回评对象编码成 JSON 字符串，限长解码后同一样本通过了原有证据校验。公网原有每次评审 1 美元上限尚未修改。证据见 `build/logs/agent-v2-production-migration/a07-holdout-draft-validate.log`、`a07-four-strategy-after-fix.log` 和 `a07-assessment-shape-after-fix.log`。
- 公网配置预演已验证独立 `improvement` 模型链可用 `glm-5.3-flash` 和 `glm-5.4`，问题库可放在持久化目录 `/app/data/agent-improvement`。旧镜像不识别自循环改进配置，须随新版一起切换。证据见 `build/logs/agent-v2-production-migration/production-improvement-preview.log`。
- 一个带人工标注的复杂样本首次运行时，三组触发了小测的 100 秒上限。按公网的 1,800 秒上限复跑后四组均完成，两组分类都选择复杂档。两个基线和两组选路都漏掉了人工标注的关键缺陷，报告中其他发现对应不同的代码位置和问题。正式 A07 暂未通过。小测的配置费用上限合计 1.152 美元，其余 100 个草案样本的四组预检上限为 8.84 美元。证据见 `build/logs/agent-v2-production-migration/a07-complex-production-timeout.log` 和对应的两份 `offline-gate.json`。
- 复核上述 MOB 样本发现，人工标注引用了 PR 评论中的 Snowflake 过程。固定 Git 版本的说明只要求交叉联接和行号，评审输入缺少人工作为判定依据的周期配对规则。原结果保留为上下文回归。正式集另固定 33 个简单样本和 67 个来自不同仓库的复杂样本，依据公开评审核对 179 个新增行锚点，其中 16 个为高严重性缺陷。另留两个复杂样本校准。冻结后的 100 个输入已通过零请求发布预检，正式四组的配置费用上限为 8 美元。证据见 `build/logs/agent-v2-full-release/qualified-corpus-freeze.log` 和 `qualified-corpus-preflight.log`。[原 PR](https://github.com/Mirkiux/featkit/pull/17) · [公开参考集](https://github.com/review-bench/ReviewBench)
- 使用完整候选应用重做生产副本演练时发现，试点修订 9 保留了早期 v2 的 `automatic_review: true`。先前文件预演复用了正式镜像中的旧解析模块，未发现完整候选镜像会拒绝此字段。演练通过配置发布器在副本中新建修订 10，保留修订 9，移除试点字段并与迁移后的 YAML 合并。29 个工作区全部通过 v2 校验，随后完成 030 → 031、启动 v2、回滚到可读 031 的旧应用、再启动 v2。三次健康和就绪均返回 200，2,643 条评审记录和 5 条编排记录一致。正式容器保持原镜像和启动时间。证据见 `build/logs/agent-v2-full-release/production-copy-canonical-revision.log`。
- 公网副本迁移将 Kimi 的目录标识校正为 `kimi-code-plan-cn`，以读取模型窗口和报价。开发账号发出的最小请求收到 HTTP 429，服务端返回额度用尽。生产配置迁移演练还验证了旧镜像会扫描尚未结束的 v2 任务。回滚制品在副本有一条在途任务时以 75 退出。核对该任务未被修改后，移除演练用任务，再次通过 v2、回滚和重新切换。证据见 `build/logs/agent-v2-full-release/production-copy-drain-guard.log` 和 `kimi-minimal-request.log`。
- 智谱首轮两个复杂样本共完成 7 次评审，1 次评审抛出 `TypeError`，单独复跑通过。高能力分类两次均初派复杂，其中一条报告命中原标注行范围，另外两个关键缺陷涉及应用实际使用的渲染路径。评审模板增加入口和多实现检查。采集器支持原标注行范围及一对一匹配，并修复 Windows 长路径。正式集保留同一批固定变更和标注，未发模型请求时已重新验证 100 个样本、400 次评审、8 美元配置上限。证据见 `build/logs/agent-v2-full-release/real-calibration.log`、`real-calibration-trace.log` 和 `qualified-corpus-range-preflight.log`。
- 更新提示词后，两个校准样本的 8 次评审均完成。用原标注行范围重算，两组选路各命中 1 个关键缺陷，均漏掉实际 DOM 渲染入口和 GPU 渲染与点击检测不一致的缺陷。两个基准缺陷已通过固定 Git 树中的应用注册与渲染实现复核。正式留出集尚未消耗模型额度。证据见 `build/logs/agent-v2-full-release/coverage-fast-rescored.json` 和 `coverage-advanced-rescored.json`。[原 PR](https://github.com/EdV4H/usketch/pull/534)
- 按维护者确认，本次关键缺陷漏报、估价超出预期和相对费用下降均移出发布门槛。线上出现问题后用原运行记录分析。已刷新离线目录，用 Z.AI 公布的按量价重算校准收据，90 次请求均有可估用量。全简单、全复杂、低成本选路、高能力选路四组估价分别为 0.03588、0.44657、0.39654、0.51277 美元，供对照。实际测试继续使用 Coding Plan 和已登记预算。证据见 `build/logs/agent-v2-a07-revised/official-api-reference-estimate.json`。[Z.AI API 定价](https://docs.z.ai/guides/overview/pricing)
- Linux 正式采集通过固定补丁检查，并用只读 Git 备份作为输入。独立运行器已开始四组评审，实际请求和完成进度写入 `build/tmp/a07-formal/`。发行 Dockerfile 已移除旧 CLI 安装。部署脚本先校验挂载配置，再以 v2 设定启动新服务。配置模板切换到内置 Agent、DAG 和持久 SQLite，v2 管理页提供对应的执行选项。[回滚与退役](docs/ai/review-refactor-implementation.md#a08)
- 复杂基线出现内置 Agent 返回未知工具名的情况。输出解析现会保留格式修复机会，工具接口继续拒绝未注册名称。三个受影响样本均在修复后的候选镜像中完成复跑。离线合并复跑时保留原始收据，并合计两次尝试的请求和耗时。证据见 `build/logs/agent-v2-a07-revised/formal-repair-libatbus.log`、`formal-repair-reviewbench.log`、`formal-repair-reviewbench-6baec.log` 和 `replay-merge-check.log`。
- 更新后的目录包含 327 个供应商和 9,877 个模型。候选镜像中的快照摘要为 `b30381ecf1376069d0da4efde04d9837307f4d8f4962adebdcc79178d162f318`。空缓存、已播种缓存、未知模型和本地覆盖共用同一断网测试，目录网络请求为零。最新公网副本再次通过挂载配置预检、业务库迁移和回滚，原服务的镜像和启动时间保持一致。证据见 `build/logs/agent-v2-a07-revised/final-image-offline-catalog.log` 和 `production-isolated-cutover.log`。
- v2 候选镜像的管理接口通过认证后，在全局、工作区默认、实例和路由四处只提供内置 Agent 和执行模式。模型返回 HTTP 503 时，断网 CLI 记录 1 次内置模型请求，旧 Agent 启动和直连评审回退均为 0。生产副本演练增加了独立评审队列和自动提交队列，1,000 条批次、2,518 条成员及 127 条已派发记录在切换和回滚中均保持一致。证据见 `build/logs/agent-v2-a07-revised/built-image-v2-admin.log`、`v2-fallback-fault-smoke.log` 和 `production-isolated-cutover-with-queues.log`。
- 全简单基线的 100 次正式评审已完成。728 次物理模型请求都有用量，按公开 API 单价重算约 1.2542 美元。其余结果随四组报告登记。证据见 `build/logs/agent-v2-a07-revised/formal-simple-estimate.json`。
- 复杂基线有 4 次模型服务先返回 HTTP 200、随后流中断的记录，四个样本均已复跑完成。低成本组的复跑进一步确认有单次流式响应超过 4 MiB。传输上限现随模型允许的输出量调整，在 4 至 64 MiB 之间，达到上限时记录 `response_limit` 并保留中断收据。证据见 `build/logs/agent-v2-a07-revised/formal-repair-three-streams.log`、`formal-repair-fast-two.log` 和 `model-stream-limit-tests-recheck.log`。
- 严格 v2 配置下旧顺序任务 worker 不启动，历史记录可查询，新请求收到 `410 use_v2`。实际发行候选镜像通过断网 Git、SVN 入口验证，覆盖签名 Webhook、Admin 重审、机器 API、IM、自动批次及 CLI dry-run。部署脚本检查健康和就绪，探针超时返回失败。候选镜像复验发现早于首次队列清扫的关闭会访问已关闭的 SQLite，现已取消首轮定时器并等待正在清扫的任务完成。证据见 `build/logs/agent-v2-a07-revised/retired-worker-image-entrypoints-recheck.log`、`deploy-readiness-order.log` 和 `queued-sweep-shutdown-test.log`。
- 公网新取的数据副本包含一个运行中的自动提交批次。上线前须核对评审和自动提交两个队列排空，再用新副本复验。开发和公网文件使用同一个智谱账号，已停止额外的单样本复跑。证据见 `build/logs/agent-v2-a07-revised/release-check-production-copy.log`、`release-check-public-queue-lease.log` 和 `test-model-isolation.log`。
- 最新源码镜像断网启动，健康与就绪均返回 200，固定 Git dry-run 记录 3 次评审请求、1 次自循环改进请求和 0 次外发。分别清除模型链、问题库路径后，两次评审仍完成，诊断请求均为零。仓库门禁发现 5,796 项，5,767 项通过，29 项按环境条件跳过。Chromium 57 项和双语站点检查、构建均通过。证据见 `build/deploy/agent-v2-full-release/podman-full-source-smoke.log`、`podman-full-source-review.log` 和 `build/logs/agent-v2-full-release/baseline-final/`。
- 低成本选路采集完成 100 个样本，67 个复杂样本均初派复杂链，33 个简单样本中 9 个初派复杂链。原运行失败的 8 个样本已复跑完成，两次运行的记录均保留。原运行的 1,302 次物理请求中 1,297 次有用量，按公开 API 单价估算已知部分为 23.023 美元。证据见 `build/logs/agent-v2-a07-revised/formal-fast-estimate-original.json` 和 `formal-repair-fast-final-three.log`。
- Linux 候选镜像完成 7 项 v2 入口检查，涵盖 Git、SVN、经典 Perforce 与 Perforce Stream，另有 3 个旧模式用例未执行。独立运行实际 Pi 插件委派、会话恢复、DAG 和观测检查共 12 项通过。公网副本完成 29 个工作区迁移，回滚时将原修订 9 恢复为修订 11，再发布修订 12 切回 v2。三次启动健康和就绪均返回 200，2,645 条历史评审及队列统计对账一致。证据见 `build/logs/agent-v2-a07-revised/response-limit-image-all-vcs.log`、`response-limit-image-runtime-checks.log` 和 `release-config-head-restore-rehearsal.log`。
- 宿主收据改动后的完整门禁复跑发现 5,803 项，5,774 项通过，29 项按环境跳过，行覆盖 88.37%。一次 Slack 回环的身份不匹配用例在首轮仅报告断开与错误，定向和整套复跑均通过。ESLint、TypeScript、Markdown、构建、6 份夹具、Chromium 57 项以及双语站点检查和 60 页构建通过。证据见 `build/logs/agent-v2-a07-revised/baseline-response-limit-receipt/` 和 `baseline-response-limit-retry/`。
- 公网主机用归档摘要为 `ab5b8886360c9bf9b13c3e604c23e3679f37acd4e3dca1e36abbbb906125c3c6` 的源码构建候选。使用同一镜像在隔离副本重做迁移和回滚。生产镜像和启动时间保持原样。断网 Linux 候选另通过 Admin 两节点任务，实际 Pi 发出 8 次请求、读取固定 Git 版本 3 次，同键提交增加 0 次请求。证据见 `build/logs/agent-v2-a07-revised/public-source-stage-build.log`、`public-exact-source-rehearsal.log` 和 `response-limit-image-multi-node-dag-recheck.log`。
- 两个 A07 放行报告通过。18 次原运行失败均完成复跑，11 次已记录的原初派从数据库复核。按全简单、全复杂、低成本选路、高能力选路的顺序，p95 分别为 4.65、11.00、20.12 和 11.60 分钟。高能力组选路较全复杂基线增加 5.5%。原始采集中 4,154 次请求有 4,143 次具备用量，按公开 API 单价估算已知部分为 64.94 美元。证据见 `build/logs/agent-v2-a07-revised/formal-final-release-gates.log`、`formal-final-observed-paired-progress.jsonl` 和 `formal-all-estimates-with-replays.json`。[Z.AI API 定价](https://docs.z.ai/guides/overview/pricing)
- 公网切换先排空持久队列，再提交配置修订 10，业务库迁至 031。镜像 `38871c7f41815f42b5d8ff8dbe294451ae3c40b9eb5d86ee43d5f8ae73a6eb85` 已由原 systemd 用户服务运行，本机和公网 HTTPS 的健康与就绪均已核验。挂载文件和活动配置均选择内置 Agent，29 个工作区均走执行模式，独立的评审与自动提交队列收据计数一致。受保护的同窗口备份和可读 031 的回滚镜像已保留。证据见 `build/logs/agent-v2-a07-revised/production-release-activate.log`、`production-v2-after-cutover.log` 和 `public-queue-after-cutover.log`。
- 公网于北京时间 12 月 6 日 00:32 上线退役 v1 的发行镜像 `4ea542def7e4053bf3e4aa5b569669b1526c2d45d7e31754163a8e896cf74e4e`。切换前后配置修订、配置摘要及 2,645 条历史评审记录一致。待执行任务已排空，公网 `/healthz` 和 `/readyz` 均返回 200。回查时还没有修订 10 下自然触发的新评审。保留前一镜像和本次切换前的数据库备份。证据见 `build/logs/agent-v2-a07-revised/v1-final-public-activate.log` 和 `v1-final-public-postcheck.log`。
- 退役后的全量门禁发现 5,521 项，5,492 项通过、29 项按环境跳过，行覆盖率 88.26%。另通过浏览器 57 项、6 份 eval 样本结构校验、双语站点检查与 60 页静态构建。断网环境通过内置 Agent 的实际 CLI、Webhook、IM、自动批次与 SVN、经典 P4、P4 Stream 隔离测试。最终公网镜像用回环模型完成三次评审请求及一次诊断请求，试运行外发为零，去掉任一诊断字段时诊断请求为零。注入 HTTP 503 后外部 Agent 启动和直连评审回退均为零。证据见 `build/logs/agent-v2-a07-revised/baseline-v1-release-recheck/`、`v1-final-linux-entrypoints.log` 和 `v1-final-public-check.log`。

## 内置 Agent 自循环改进

**2026-12-05，评审入口接入。** 已接通全局配置、v2 任务结束后的后台诊断、独立请求账本和按精确键合并的 Markdown 问题库。影子任务和 dry-run 在查询结果中给出预览。[技术白皮书](docs/ai/builtin-agent-improvement-loop.md)

配置 `agent.improvement_loop.model_chain` 和 `agent.improvement_loop.knowledge_dir`，同时有效即为 v2 开启。每次诊断关联一个 v2 根任务 ID。需要发布的入口记录发布成功、失败及结果未知，供后台判断何时诊断。

| 批次 | 已实现的部分 | 待验收或待接入 |
| --- | --- | --- |
| D01 | 全局文件与 Admin 字段、命名组引用校验、固定配置和仓库范围。 | 文件路径错误及配置换代的正式部署验收。 |
| D02–D03 | Admin v2、Webhook、自动提交批次、Admin 重审、机器 API 和 IM 共用诊断并以落库结果触发。CLI dry-run 可以查询预览。区分部分发布、发布结果未知和执行失败。 | 用同一候选镜像对各入口开展联合验收，覆盖恢复和配置切换。 |
| D04 | 迁移 031、精确合并、分目录导出、版本校验和空库恢复。两种数据库分别通过双进程合并和重复投递检查。问题卡支持关闭、复开和撤下。 | 其他同义问题、部署总容量和故障注入矩阵中的剩余场景。 |
| D05 | 问题卡可查看原因和验证方法，支持维护者记录验证结果及修复版本。 | 按人工独立标注的留出集比较诊断和纯规则基线。 |
| D06 | 双语说明、配置示例、启停和恢复验证已更新。与正式镜像一致的诊断模块用真实智谱模型复验合并、关闭及复开。 | 等待第一批公网业务评审，核对真实任务和知识库回写。 |

2026-12-05 自循环改进以 SQLite 和真实智谱模型验证受控失败。合成输入在分类及后续阶段各注入一次 HTTP 429，两次诊断共输出一份索引和一张问题卡，卡片保留两次出现记录。模型曾在 1,024 token 处用尽输出额度，改为 2,048 后两次诊断均正常返回。修复回放移除注入后返回 `no_issue`，关闭原问题卡并导出第三版文件。三次实际模型请求均有用量收据。证据见 `build/logs/agent-v2-full-release/real-improvement-loop-2048.log` 和 `real-improvement-loop-fixed-replay.log`。

两种数据库分别以两个进程录入 1,000 个同类事件，每个进程重复投递首个任务 100 次。两库各保留一张问题卡、两版索引和六条不同证据，受影响任务数均为 1,000。发行候选镜像用回环模型验证了未知工具输出的修复路径。修复成功后评审仍为 `dry_run`，自循环改进收到固定原因码并返回预览，原始工具名未传给诊断模型。证据见 `build/logs/agent-v2-a07-revised/d04-sqlite-convergence-recheck.log`、`d04-postgres-convergence.log` 和 `default-v2-image.log`。

宿主达到响应字节上限时，在物理请求收据中记录 `response_limit`。Admin v2 定向验证把规划和补取阶段的两次超限合入同一张问题卡，另一次原因未知的中断另有一张卡。两张卡分别记录 2 次与 1 次受影响任务。证据见 `build/logs/agent-v2-a07-revised/response-limit-diagnosis-targeted.log`。

新版镜像使用真实智谱模型回放上述两类证据。移除超限后返回 `no_issue`，关闭原卡，再次注入同类事件时复开原卡，受影响任务数从 2 增至 3。四次实际模型请求均有用量收据。证据见 `build/logs/agent-v2-a07-revised/d06-response-limit-real-model.log`。

公网上线后，使用与正式镜像 SHA-256 一致的诊断模块和独立数据库复跑。四次智谱请求均有用量收据。两次可确认的响应超限合入一张卡，原因未知的中断另有一张卡。修复回放返回 `no_issue` 后，通过维护操作关闭原卡。再次触发超限后复开原卡，受影响任务数为 3，知识库仍为两张卡。证据见 `build/logs/agent-v2-a07-revised/v1-release-real-improvement.log`。

在候选镜像的隔离文件系统注入 `ENOSPC`。释放空间并接管后，索引和问题卡正常导出，只保留原有 1 次诊断请求。容量检查写入 272 个不同的问题与一次复发，得到 256 张卡、16 次超额和原卡的 2 次受影响任务。证据见 `build/logs/agent-v2-a07-revised/d04-disk-full-release-image.log` 和 `d04-card-cap-release-image.log`。

默认启用 v2 的候选镜像已用真实智谱模型复验。两次受控的 HTTP 429 记录合入一张问题卡。取消故障注入后返回 `no_issue`，维护者关闭原卡并导出第三版。三次成功调用都有用量收据。首次单模型检查另收到一次 HTTP 429，按正式配置拟定的两模型链复验时，三个请求均由 `glm-5.3-flash` 完成。证据见 `build/logs/agent-v2-a07-revised/d06-final-artifact.log` 和 `d06-final-artifact-with-fallback.log`。

2026-12-05 机器 API 用本地 SVN、经典 Perforce、Perforce Stream 和 Pi 做了 6 项演练。服务重启后仍按准入时固定的版本执行。原执行路径即使配置诊断模型和目录，也没有 v2 根任务或诊断请求。SQLite 和 PostgreSQL 分别核对租约、发布结果未知与后台诊断入队。Admin 专项复验问题卡关闭、复发、撤下、文件恢复，以及同一模型在规划和后续请求返回 HTTP 429 的合并。

普通签名 Webhook、Admin 重审和 CLI dry-run 使用本地 Git 验证，IM 和自动提交批次使用本地 SVN 验证。测试用实际 Pi 和回环模型核对 v2 节点、请求账本与发布记录，确认发布结束后才启动诊断。CLI dry-run 输出根任务 ID，外发报告数为零。启用 v2 部署限制后，Admin 发布旧 Agent 选择会被拒绝。[切换验收范围](docs/ai/review-refactor-implementation.md#a07)

本地门禁记录在 `build/logs/agent-v2-cutover-recheck/`。最终覆盖率运行发现 5,786 项，5,757 项通过、29 项按环境跳过，行覆盖率 88.12%。ESLint、TypeScript、包构建、6 份 eval 夹具结构检查、Chromium 57 项、双语站点检查和 60 页静态构建均通过。站点首页改用普通的 Markdown 编号列表，绕开 Starlight 的 `Steps` 渲染错误，两种语言均保留五条流程说明。

2026-12-05 IM 命令接入用固定 SVN r2、真实 Pi 与回环报告接收器验证。接收器挂起时已记录发布意图，根任务仍在执行，诊断请求为零。确认送达后收到一份报告，三次评审模型请求均关联 v2 节点，一次诊断请求单独记账。SQLite 和 PostgreSQL 均复验租约交接、拒绝旧所有者和部分发布。最终覆盖率运行发现 5,791 项，5,762 项通过、29 项按环境跳过，行覆盖率 88.24%。ESLint、TypeScript、包构建、6 份 eval 夹具、Chromium 57 项以及双语站点检查和 60 页构建通过。证据见 `build/logs/agent-v2-im/routed-live.log` 和 `build/logs/agent-v2-im-final/`。

| 顺序 | 实施工作与落点 | 本步通过条件 |
| --- | --- | --- |
| D01 配置与诊断身份 | 在 core 的 `agentConfigSchema`、配置来源/引用校验和管理面预览登记两字段。在 bootstrap 固定部署、实际项目 scope、输入配置代次、模板摘要及根任务 ID，接通关闭、半配置、启用、改目录和撤权。 | 从文件和受信管理配置走真实 resolver，核验两字段真值表、非法链/路径、旧配置与旧代恢复。未开启时无请求或文件。 |
| D02 任务结果与运行记录 | 按 v2 根任务汇总 DAG 节点、模型请求、工具和交付记录。CLI、Webhook/自动批次、Admin、机器 API 和 IM 迁入 v2 后，将各入口的最终处理结果关联到根任务，再登记诊断作业。接通租约、补扫及 dry-run 预览。 | 一个 v2 根任务只诊断一次，覆盖节点重试、失败、取消及发布收据迟到。以旧外部 Agent、旧顺序任务和历史记录为负例，即使两字段有效，也产生零诊断作业、零诊断模型请求和零知识库写入。 |
| D03 诊断模型链 | 新增宿主专用系统模板、受限证据包、结构化结果与独立的 `improvement_loop` 账本阶段。复用命名组、物理请求计量、超时和受限切链。 | 捕获实际 system/user 输入与模型输出。让首选模型失败、备选恢复；让所有候选失败；注入伪造引用、无问题和证据不足样例。计量对账，原任务的结果和发布次数一致。 |
| D04 文件与归并 | 在 store 增加双库迁移、根贡献唯一约束和问题版本，在 server 生成有界索引和卡片。实现按机制检索、去重、补证、冲突待核、过期/撤销、回收及原子导出。 | SQLite 和 PostgreSQL 各跑双进程故障矩阵。在重复投递、并发同义事件、异因同症、导出中断与磁盘满后，独立重开文件核对链接、数量、计数、权限和容量。 |
| D05 集中改进与质量 | 在索引提供影响范围、复发、成本与证据覆盖。由维护者选卡，生成经核验的回归夹具并关联修复版本。和纯规则基线比较，校准阈值后冻结留出集。 | 按同一旧库、固定模型、预算和输入给出配对结果。核对错合并、漏诊、误诊、拒判、成本及主链延迟。用独立样例验证修复后可关闭、同机制再现可复开原卡。[质量与故障判据](docs/ai/builtin-agent-improvement-loop.md#集中优化与验收) |
| D06 发布前验收与回滚 | 同步双语配置和 dry-run 文档、示例、AI 导航及运行时维护 skill 中已验证的接入点。执行正式制品验证，演练停用、续跑、备份恢复与旧配置读取。 | 验证一条「真实受控模型 → 宿主收据 → 磁盘索引 → 问题文档 → 修复后回放」链路。清除任一字段后验证零新请求，已发送请求的用量可对账。 |

D01 → D02 → D03/D04 → D05 → D06。先扩展 `runtime-generation.test.ts`、`agent-orchestration-runtime.test.ts` 和 `review-model-requests.test.ts` 验证配置、v2 根任务和计量。各入口迁入 v2 后，再以 `review-orchestrator.test.ts`、`review-api-worker.test.ts` 等验证交付与诊断关联。诊断专项另验文件读取、崩溃恢复及跨域隔离，记录发现数、通过数、跳过项和证据位置。离线结构校验与真实模型质量分别验收。

2026-12-05 首批定向测试 224 项通过。Admin v2 入口用录制的模型响应验证首选返回 429 后切链、影子预览、拒绝伪造引用、半配置关闭，以及两个任务合入一张问题卡。SQLite 和 PostgreSQL 均通过并发合并及租约接管。另在提交问题后阻断文件导出，恢复后两库均重新生成索引，模型请求与问题计数各为 1。

同批全量测试发现 5,781 项，5,752 项通过，29 项按环境跳过。ESLint、TypeScript、全仓 Markdown、包构建、6 个 eval 数据集的结构验证、57 项 Chromium 测试和双语站点检查通过。日志见 `build/logs/agent-improvement/`。

站点静态构建在英文首页渲染时出现 `RangeError: Invalid typed array length: 1936722537`。Node 26 和 CI 使用的 Node 24 均失败，隔离的原始提交在 Node 24 上复现同一错误。静态站点发布验证仍待通过。见 `build/logs/agent-improvement/docs-build.log`、`docs-build-ci-node24.log` 和 `docs-build-head-node24.log`。

机器 API 和 IM 命令已进入固定的 v2 节点，模型请求携带节点尝试 ID。接管沿用原请求与发布收据。旧顺序任务执行器及外部 Agent 适配器已随 A08 移除。旧入口收到新任务返回 `410 use_v2`，仍可查询历史任务并取回原请求的收据。

每批最终编辑后按[仓库基线](docs/ai/AGENTS.repository-baseline.md)运行适用门禁。实施涉及运行时的批次执行 lint、typecheck、全量覆盖率、Markdown、build 和 eval 夹具校验。管理配置及双语站点另跑浏览器和站点门禁。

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

A04 内置 worker 的生产协议分支覆盖 OpenAI-compatible、Ollama、Azure OpenAI、Anthropic、Google AI Studio、Vertex Gemini、Bedrock 和目录内的 Copilot 对话模型。真实账户验收按 A04.4 单独记录，当前会话尚未确认 Vertex、Bedrock 和 Copilot 的专用测试身份。

A06.1 隔离探针验证有界 diff、跨文件轮询取样、严格档位/信号检查，以及截断、权限变更和文档内部署命令强制走复杂档。该探针未发起模型调用，模型组配置、持久决策和正式派发仍待实施。证据见 `build/logs/review-refactor-a06/classification-probe.log`。

A06.1 分类器及 `prompts/system/task-classifier.system.md` 已落入源码。分类、网关及三个协议的 5 个文件共 104 项通过，覆盖取样、UTF-8 上限、证据完整性、凭据脱敏、权限修改、超时、取消及预算不足时的处理。录制端点实测 429 后切备用模型，外发两次、成功响应报告 66 tokens，且两次均无工具、输出上限保持 256。证据见 `build/logs/review-refactor-a06/classification-transport-probe.log`。生产配置、持久化派发和真实模型验收仍开放。

2026-12-02 A06.1 和 A06.2 接入签名 Webhook 的净 diff 分类、固定 generation 选链、SQLite/PostgreSQL 决策表及 YAML/Admin 工作区覆盖。配置在分类期间换代时，旧任务仍走旧简单组，后来进入的任务选新组。启用后的有界分类用量并入同一评审。定向复跑见 `build/logs/review-refactor-a06/dispatch/targeted-resume.log`。

A06.2 已接入 `cross_file_context`。成功取到净变更之外的固定版本源码后写一次升级事件，按同一配置选择复杂组，从新会话复核。直连模型的签名 Webhook 夹具验证三次请求、21 tokens，临时报告没有外发。原生 Pi worker 通过真实 Git 和回环录制端点验证六次请求、237 tokens、一次正式发布及 SQLite 读回。真实 PostgreSQL、Redis 和 SQLite 组合专项 112 项通过，包含两连接竞争升级。证据见 `build/logs/review-refactor-a06/dispatch/tiered-pi-webhook-final.log` 和 `final-serial/services.log`。

A06.2 新进程复跑曾只恢复分类用量，漏掉升级前简单档的 135 tokens。升级记录现同时保存已结算用量和费用，重试直接进入复杂档，并以已有费用作为单次执行预算的起点。原生 Pi 新进程只新增两次复杂档请求，返回的统计为六次请求、237 tokens，dry-run 无额外发布。直连回放和数据库专项分别为 37 项通过、1 项有条件跳过，以及 112 项通过。证据见 `build/logs/review-refactor-a06/dispatch/tiered-pi-resume-receipts.log`、`receipt-targeted.log` 和 `final-receipts/services.log`。

O02.4 在固定样例上补验 Q1 的有限总体区间。6% 估计的 95% 区间为 2.6%–15.3%。样本带未知值或整层未抽查时省略点估计并保留区间。枚举覆盖 3,080 个小总体参数组合。正式采集、回判与管理查询仍待接入。证据见 `build/logs/review-refactor-a06/dispatch/routing-interval-probe.log`。

O02 用合成回判事件核对复杂档全量与简单档抽样的加权四格、迟到重复事件、未知证据及采样率为零的层。没有简单档有效覆盖时，总误判率为空。正式回判与实际质量验证仍待接入。证据见 `build/logs/review-refactor-a06/evaluation-matrix-probe.log`。

B01/B02 补充触发器与 workspace 的取源约束，挡住 Git 非规范仓库、SVN 跨端点及 P4 越界 depot。B03 的执行状态变更与持久 HTTP handlers 已写入源码，实际 listener、SQLite 和本地 Git 验证固定目标、权限校验、取消与重放。TypeScript、相关 ESLint 与专项通过，专项为 46 项通过、1 项有条件跳过。证据见 `build/logs/review-refactor-b02/admission-dispatch-targeted.log`。生产启动仍待接持久调度与发布收据。

2026-12-02 B03.2 新增执行器和迁移 017。数据库在切换 publishing 时原子保存分析结果，还支持有界清理与推迟 queued 请求。SQLite 和 PostgreSQL 专项通过同目标互斥、租约接管和旧 fence 拒写。执行器按当前主体权限检查队列任务及发布。SQLite 回环测试覆盖执行前撤权、分析后撤权、取消，以及报告收到但响应丢失后通过远端查询确认，沿用同一 run ID。默认配置快照清理已识别活跃 API 请求引用。

B03 先用测试 listener 验证 Git 分支 dry run 和固定版本取证，查询得到 1 次请求、20 tokens 和零外发。随后接标准 bootstrap，使用真实本地 Git HTTP、模型和 Gitea 报告接收端。分支移动后仍按所接受的版本审查，dry run 为 1 次请求、22 tokens 和零外发。正式请求只创建一条受管问题，同键重放增加 0 次模型请求和 0 次发布，历史行含 API 请求来源。两个阶段分别见 `build/logs/review-refactor-b03/worker/` 和 `build/logs/review-refactor-b03/production-git/`。跨 VCS 的 T6–T8 保持开放。

B01 修正 SQLite 分数时钟后，通过实际无 Admin bootstrap 与 HTTP 503 就绪检查。B02 增加文件与管理控制台的 SVN/P4 别名替换及清除，测试验证恢复文件值、拒绝非授权和跨 VCS 别名。配置、API、数据库组合专项 230 项通过，PostgreSQL 项在该命令按条件跳过。证据见 `build/logs/review-refactor-b01/final-serial/headless-api.log` 与 `build/logs/review-refactor-b02/alias-and-storage-targeted.log`。

O01.1–O01.2 已接 `/metrics` 的快照查找、构建、等待和宿主查询。真实 tgrep v1.2.7 的冷建、热查、过期重建得到 1 次 hit 和 2 次 miss。采样前后查询正文一致，有界 stderr 和空结果、超时、取消、截断专项共 35 项通过。CLI 独立探针另外核对候选数 1/3、3/3、0/3。证据见 `build/logs/review-refactor-o01/query-metrics-targeted.log` 与 `stats-probe.log`。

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

- 2026-12-03 Git 固定源留存、小时容量历史接入后，40 个原生服务文件的 566 项通过。随后全量覆盖率运行发现 5,743 项，5,717 项通过、26 项按环境跳过。构建和六份 eval 夹具结构检查通过。证据见 `build/logs/review-refactor-p4-stream/final-production-git-and-capacity/`。
- 2026-12-03 O01 共享快照租约已从候选接入标准启动和迁移 027。SQLite 与 PostgreSQL 各用两个独立进程访问同一真实 tgrep 快照，第三个进程清理。实际搜索在有效租约下仍匹配，正常释放一个读者和强制退出另一读者后均保留快照。隔离库中将剩余租约设为过期后，下一次清理回收文件和租约。候选证据见 `build/logs/review-refactor-p4-stream/o01-two-process-snapshot-sqlite-staged.log` 和 `o01-active-leases-pg/probe.log`，接入源码的专项及标准门禁继续核对。
- 2026-12-03 两库均用实际候选制品完成 Git 留存探针。旧对象回收且远端拒绝读取后仍恢复同一固定版本，工单响应丢失后只回查，最终只创建一条工单。小时容量探针在两个数据库都对共享根计量一次，精确检出字节为 `9007199254741035`，工作区筛选和过期清理通过。证据见 `build/logs/review-refactor-p4-stream/final-production-git-and-capacity/formal_session.log` 和 `capacity_native.log`。
- 2026-12-03 O01 迁移的 PostgreSQL 目标版本修正到 27 后，原生 tgrep、双库和控制台接口专项 203 项通过。独立 Chromium 发布隔离断言通过，修正第二次评审的跨进程等待顺序，保留原收件地址、模型、报告和历史断言。标准原生服务矩阵有 567 项通过和一项 tgrep 夹具启动超时。全量有 5,718 项通过，一项 IM 既有 PostgreSQL 夹具未通过时间断言。证据见 `build/logs/review-refactor-p4-stream/o01-active-leases-targeted-rechecked/probe.log`、`p7-browser-publication-rechecked.log` 和 `final-production-snapshot-leases/`。
- 2026-12-03 O02 影子候选使用真实 Git 签名入口和 Pi worker。在 SQLite 纯文件配置和 PostgreSQL 数据库配置下，正式评审在影子响应被挂起时完成，只发布一次，共 3 个请求、102 tokens。影子独立执行 2 个请求，受控成本为 106 微美元，未读取正式输出；重启后全局和工作区聚合均可读。PostgreSQL 的反向对照也通过，本地预算设为零时影子请求为 0。证据见 `build/logs/review-refactor-p4-stream/o02-shadow-file-only-sqlite.log` 和 `o02-shadow-pg/`。最新账本和 Admin 明细仍在候选复验。
- 2026-12-03 O01 正式制品在两种数据库均通过真实 tgrep 多进程探针，Chromium 55 项和双语站点 60 页通过。为缩短 Git 夹具启动改用 `fast-import` 后，专项暴露 Windows 全局换行设置改变了归档字节。恢复夹具本地 `core.autocrlf=false` 并复验原断言，15 项通过。证据见 `build/logs/review-refactor-p4-stream/final-production-snapshot-leases/snapshot_native.log` 与 `o01-tgrep-fixture-lf-rechecked/probe.log`。
- 2026-12-03 O02 迁移 028、配置、影子 worker 和控制台明细已接入。两个真实数据库的候选又核对了独立的 2 条模型收据、90 tokens、全局和工作区授权查询，反向对照保留独立统计。零预算没有参考模型请求。证据见 `build/logs/review-refactor-p4-stream/o02-shadow-file-only-admin-ledger.log` 和 `o02-shadow-pg-admin-ledger/`。新一轮全量正在 `final-production-routing-shadow/` 运行。
- 2026-12-03 A04 Bedrock `Converse` 的独立候选以锁定 AWS SDK 对回环端点实际签名。已验证密钥不完整时不发送、有界请求保留输出限制、HTTP 429 和 Retry-After，以及输入缓存的 14 读、3 写与总量 50 tokens。定向 2 项通过，证据见 `build/logs/review-refactor-p4-stream/a04-bedrock-direct-staged-rechecked.log`。内置 Agent 的 `ConverseStream` 接入和真实账户验收仍开放。
- 2026-12-03 O02 正式构建产物完成 SQLite 文件配置和 PostgreSQL 数据库配置的四组影子验收。正向、反向各自读到独立账本，零预算的模型请求为零。浏览器 55 项与双语站点 60 页通过。全量范围内通过 5,720 项，另外一个 IM 既有 PostgreSQL 时限断言未通过。证据见 `build/logs/review-refactor-p4-stream/final-production-routing-shadow/`。
- 2026-12-03 A04 Bedrock 直连和内置流式已接入，冻结锁文件离线安装通过。候选 AWS EventStream 的真实 Pi 工具往返保留思考签名，上游实收 2 次且账本亦为 2 条，总计 100 tokens。授权、缓存计费、固定模型及截断等定向 4 项通过，接入后的原生服务矩阵 574 项通过。证据见 `build/logs/review-refactor-p4-stream/a04-bedrock-final-staged.log` 和 `final-production-bedrock/services.log`。
- 2026-12-03 A04 Copilot 以锁定 Pi 目录选择 Chat Completions、Responses 和 Anthropic Messages。三种真实 Pi 回环各完成工具往返、2 条账本及 40 tokens，并验证两个并发请求只刷新一次隔离 OAuth 文件。实现已接入，冻结锁文件离线安装通过。证据见 `build/logs/review-refactor-p4-stream/a04-copilot-native-oauth-candidate.log` 和 `a04-copilot-frozen-production.log`。正式制品复验和实际订阅验收仍开放。
- 2026-12-03 持久选路的分类调用已接入逐请求账本。回环定向共 6 项通过，覆盖 429 重试、实际发出前取消、OAuth 和计费。真实 Git 签名入口在 SQLite 中核对正式 3 条收据中的 1 条分类收据为 12 tokens，影子 2 条请求独立记账且正式报告仅发布一次。证据见 `build/logs/review-refactor-p4-stream/a04-direct-journal-staged-recheck.log` 与 `a04-classifier-native-staged.log`。
- 2026-12-03 A04 Copilot 从仓库编译产物用真实 Pi 验证三种协议，每种均核对两次模型请求、一次工具调用和 40 tokens。定向原生服务矩阵 580 项、跟踪 Markdown 181 份和两种语言的文档校验通过。证据见 `build/logs/review-refactor-p4-stream/a04-copilot-built-early.log`、`final-production-copilot/services.log`、`a04-copilot-tracked-markdown.log` 和 `a04-copilot-docs-check.log`。
- 2026-12-03 O02 机器入口影子回放在 SQLite 和 PostgreSQL 候选通过 Git、SVN、经典 P4 和 P4 stream。源在分类后推进，P4 stream 还修改了可见视图，影子仍从原固定版本取证。四组的正式模型为 3 次、102 tokens，影子为 2 次、90 tokens，重启后全局及工作区聚合可见。另核对反向样本、零预算、dry-run 零入队及 Admin 撤权后阻止第二次影子请求。功能已接入，正式制品复验仍开放。证据见 `build/logs/review-refactor-p4-stream/o02-machine-shadow-*-staged.log`、`o02-machine-shadow-staged-pg/`、`o02-machine-shadow-staged-pg-withdrawal/`。
- 2026-12-03 O03 在 SQLite、PostgreSQL 各以一个真实 Git 机器 API 影子作业对账。Admin、Prometheus 和 Collector 都读到已知费用 106 微美元，匿名抓取仅含全局行，受权出口包含允许的工作区。双库定向回归核对未知费用和未纳入导出列表的工作区，2 项通过。证据见 `build/logs/review-refactor-p4-stream/o03-shadow-metrics-sqlite-staged.log`、`o02-machine-shadow-staged-pg-metrics-isolated/` 和 `o02-machine-shadow-staged-pg-export-conformance/`。正式制品复验仍开放。
- 2026-12-03 A06 长任务候选以存储租约和已提交步骤为恢复边界。SQLite 和 PostgreSQL 核对旧持有人不能结算、已提交步骤不重跑、丢租预算扣除及未确认外部结果保留为未知。执行器测试核对分类中断后从复杂链继续且不重新调用分类器，三项定向通过。真实 Pi 候选对简单、复杂任务各执行两步，合计两次分类、八次步骤模型调用、176 tokens，四次工具读取均为固定 Git 版本。另验证 YAML 继承、数据库发布与撤销、缺失模型组拒绝。证据见 `build/logs/review-refactor-p4-stream/a06-long-task-staged-pg-worker/conformance.log`、`a06-long-task-native-pi-staged.log` 和 `a06-long-task-config-probe.log`。标准入口、管理页面及跨宿主联验仍开放。
- 2026-12-03 A04 直连与压缩候选经真实 SVN 机器 API 在 SQLite 和 PostgreSQL 各对账 2 次请求和 21 tokens，正式评审与压缩摘要分别入账。影子评审始终未返回结果的负例在 PostgreSQL 只使用预算受控的 Pi 流式请求，未转直连。证据见 `build/logs/review-refactor-p4-stream/a04-direct-compaction-native-staged.log` 和 `a06-long-task-staged-pg-direct/`。对应变更已接入，正式制品复验继续。
- 2026-12-03 O02/O03 正式构建通过了 SQLite 的 Git 和双出口回环，以及 PostgreSQL 的四种 VCS 固定版本、反向抽样、零预算、dry-run、双出口与 Admin 撤权。撤权样本只结算首个影子请求的 53 微美元，正常样本双出口为 106 微美元。证据见 `build/logs/review-refactor-p4-stream/final-production-machine-observability/machine_shadow_native.log`。
- 2026-12-03 A05 插件耗尽后的本地恢复检查使用持久限频，移动选择器仍能继续发现更新版本。Admin 显式重试以运行状态版本和操作 ID 去重，回滚核对旧制品身份并暂停更新，恢复后继续跟踪。原生定向 111 项通过，1 项按数据库环境跳过，包含真实 npm 两版制品的离线回滚，回滚未访问 registry。Chromium 裁定作用域后发送当前运行版本，并正确处理排队回执。证据见 `build/logs/review-refactor-p4-stream/a04-a05-integrated-targeted.log` 和 `operator-controls-browser-rechecked.log`。
- 2026-12-03 A03 Admin Live 的控件已通过 Chromium。独立原生 Pi 验证相同操作只入队一次、任务结束后关闭控件和斜杠命令拒绝。标准 SVN 机器 API 候选在固定版本上收到两类输入，分两回合送达，正式账本合计 4 次请求、147 tokens，影子请求保持独立。双库正式产物继续复验。证据见 `build/logs/review-refactor-p4-stream/a03-live-admin-native-staged.log`、`a03-live-machine-entry-staged.log` 和 `operator-controls-browser-rechecked.log`。
- 2026-12-03 A05 检查点候选只记录插件制品身份与资源。SQLite 和 PostgreSQL 各验证旧租约拒绝、取回原制品及撤权后停止。实际 npm 两版制品经三个断网 Podman worker 验证，新任务使用 1.0.1，恢复读取独立目录中的 1.0.0，缺件和撤权失效均发生在写入会话和发起模型调用之前，恢复访问 registry 0 次。后台委派原生候选使用同一工具按需启动与收集，前台 3 次共 75 tokens，后台 4 次共 100 tokens，取消留下 1 条中断收据。证据见 `build/logs/review-refactor-p4-stream/a05-session-pin-staged-pg-revocation/conformance.log`、`a05-pinned-takeover-linux-revocation.log` 和 `a05-background-native-staged.log`。上述功能仍需在正式构建及真实入口联合复验。
- 2026-12-03 A05 固定版本恢复和前后台委派已加入源码。原生回环核对每次子任务在父账本记录一条 `subagent` 收据，并验证取消留下同阶段的中断记录。源文件和新增回归的 eslint 通过，候选机制专项 1 项通过。证据见 `build/logs/review-refactor-p4-stream/a05-background-attributed-native.log` 和 `a05-background-unit-staged.log`。
- 2026-12-03 A06 长任务固定源执行器以真实 Pi 运行简单、复杂各两步。13 次模型调用覆盖五次固定 Git 读取及一组伪造引用负例；未读取的路径不能进入已完成步骤。分类只有文本，步骤只开放固定范围读取。标准 Admin 入口候选在两个数据库各用独立进程接管固定 SVN revision 2，首步和分类均未重发，复杂任务共 6 条收据，包含中断的第二步请求。低预算零调用，运行中取消后模型连接关闭。证据见 `build/logs/review-refactor-p4-stream/a06-fixed-runtime-native.log`、`a06-admin-entry-native-sqlite-cancel.log` 和 `a06-admin-entry-native-postgres/standard-entry.log`。正式产物和 Chromium 配置复验仍开放。
- 2026-12-03 正式控制版的 lint、类型检查和构建已过，原生服务矩阵 48 文件、694 项通过。全量覆盖率 5,734 项通过、26 项跳过、2 项既有 IM PostgreSQL 时限失败。根 Markdown 仍仅报告未跟踪的 `Note.md`。直接账本、Live、机器影子双库联合探针、Chromium 57 项及双语 60 页构建均通过。证据见 `build/logs/review-refactor-p4-stream/final-production-operator-controls/`。下一轮正式基线复验已纳入插件检查点与后台委派。
- 2026-12-03 A06 长任务入口、步骤账本与策略表已纳入源码，数据迁移为 029。SQLite 回归通过管理查询对账，简单任务为 5 次请求及 108 tokens，中途接管为 6 次请求及 108 tokens。源码定向 eslint、`git diff --check` 和 181 份跟踪 Markdown 文件通过。证据见 `build/logs/review-refactor-p4-stream/a06-admin-entry-native-sqlite-usage.log` 与 `a06-tracked-markdown.log`。
- 2026-12-03 B03 用四种 Git 宿主的实际适配器连接本地 Git 回环，分别以 memory、SQLite 和 Redis 队列启动，共 12 组。每组完成固定目标的机器评审和独立影子评审，分支推进后仍使用原提交，重启后读回结果。正式模型每组 3 次、102 tokens，影子 2 次。证据见 `build/logs/review-refactor-p4-stream/b03-machine-host-queue-matrix/`。
- 2026-12-03 A03 会话树候选按固定 Pi SDK 提取两个已提交分支，并分别启动内置 worker 继续。每支 1 次请求、20 tokens，模型只收到选定分支，原文件保持不变，跨工作区授权拒绝后无导入文件。证据见 `build/logs/review-refactor-p4-stream/a03-session-navigation-native.log`。CLI 入口和正式构建仍需复验。
- 2026-12-03 插件检查点与后台委派版的完整覆盖率通过 5,737 项，26 项按环境跳过。原生服务专项 694 项、Chromium 57 项及双语文档构建通过。根 Markdown 仍只报告未跟踪的 `Note.md`。证据见 `build/logs/review-refactor-p4-stream/final-production-pinned-delegation/`。
- 2026-12-03 A03 标准 CLI 候选已在两个真实 Git 工作区核对会话树、fork 和 dry-run 导入。继续选定分支产生 2 个工具回合、3 次模型请求、135 tokens。其他工作区在模型调用前被拒绝。功能已入源码，和长任务入口一起复验正式构建。证据见 `build/logs/review-refactor-p4-stream/a03-session-cli-native.log`。
- 2026-12-03 A07 四策略采集程序已纳入仓库，两个固定 Git 样本经真实内置 Pi 共完成 20 次回环请求。验证模式模型请求为零，采集输出两份可重算报告。已知简单样本的过派及参考回判均按预置结果捕获。证据见 `build/logs/review-refactor-p4-stream/a07-routing-holdout-repository.log`。真实模型账户和正式留出集验收仍开放。
- 2026-12-03 A05 在 Windows 内置 worker 由 SDK 触发一次真实压缩并继续正式回合，持久账本依次为 `compaction`、`primary`，合计 2 次、40 tokens。将已提交检查点导入断网 Linux Podman 后，只用摘要和保留内容继续，1 次、20 tokens，无未提交尾部或被压缩的旧正文。证据见 `build/logs/review-refactor-p4-stream/a05-compaction-portable-native.log`。
- 2026-12-03 B03 补验 SVN、经典 P4 和 P4 stream 各三种队列。9 个标准机器入口组合均保持固定版本、独立影子收据及重启可读，加上 Git 共 21 个组合。A06 另通过 Admin 在 PostgreSQL 对文件 workspace 启用独立简单模型组，正式请求命中新组，重启后继续使用固定策略。证据见 `build/logs/review-refactor-p4-stream/b03-machine-host-queue-matrix/` 和 `a06-admin-entry-native-postgres/standard-entry.log`。
- 2026-12-04 当前正式构建的覆盖率 5,740 项通过、26 项按环境跳过。服务专项 694 项、新增机制专项 4 项和 Chromium 57 项通过。CLI 参考补齐 `--session-output` 后，双语检查通过并建出 60 页。根 Markdown 唯一失败是未跟踪的 `Note.md` 缺末尾换行。证据见 `build/logs/review-refactor-p4-stream/final-production-long-task-navigation/` 和 `final-docs-session-and-long-tasks/`。
- 2026-12-04 正式产物双库各验证 21 个机器入口组合。真实 Collector 联合样本在两库均为 1 次 tgrep 命中、1 次初派过高的回判及 1 次正式发布，评审请求 4 次、147 tokens。正式 Pi 插件接管用三只断网容器重验，旧版可恢复，依旧无 registry 调用。四策略报告由独立的 `aicr eval` 完全重算，小样本自动留在未放行状态。证据见 `build/logs/review-refactor-p4-stream/b03-machine-host-queue-matrix-pg/`、`o03-joint-tgrep-routing-built-sqlite.log`、`o03-joint-tgrep-routing-built-pg/`、`a05-pinned-takeover-linux-production.log` 和 `a07-routing-holdout-repository.log`。
- 2026-12-04 长任务以正式 Admin 入口在 SQLite 和 PostgreSQL 补验 Git、经典 P4 和 P4 stream。新增六组均在源推进后从原版本取回行证据，P4 stream 测试还改变可见视图。第二步中断后换进程继续，分类与首步各只执行一次，复杂任务均为 6 条请求收据及 108 tokens。两库的低预算和主动取消也通过。证据见 `build/logs/review-refactor-p4-stream/a06-fixed-source-matrix/`。
- 2026-12-04 A07 留出集采集改用物理请求账本，两个 Git 回环样本的全简单及全复杂各为 2 次请求、48 微美元，选路各为 3 次、59 微美元。4 种策略共 20 次实际回环请求，校验模式 0 次；CLI 可重算两份报告。另用 102 条合成结果验证失败、同模型回退、缺初派、缺价格、缺账本、超预算和漏关键缺陷均能阻止放行。证据见 `build/logs/review-refactor-p4-stream/a07-ledger-capture-positive.log` 和 `a07-ledger-capture-gates.log`。
- 2026-12-04 全量复跑发现 5,766 项，5,738 项通过、26 项跳过。失败为 Windows 偶发的 tgrep 共享缓存标记重命名 `EPERM`，以及既有 IM PostgreSQL 的 1 秒断言。tgrep 加入最多四次的原子重命名尝试，三项回归验证恢复、采用其他副本的标记及耗尽后的清理。证据见 `build/logs/review-refactor-p4-stream/final-rework-all-local-baseline/tests.log`。修复后的全量门禁另记。
- 2026-12-04 用仓库指定的本地测试配置验证智谱 `glm-5.3-flash` 和 Kimi `kimi-for-coding`。OpenAI 兼容和 Anthropic 两种协议分别通过直连及内置 Pi 工具往返。Pi 四组均各调用 2 次，账本合计依次为智谱 648、647 tokens，Kimi 638、647 tokens。四组仅发送合成算术代码，无报告外发。证据见 `build/logs/review-refactor-p4-stream/a04-native-provider-live/` 和 `a04-provider-*-designated-live.log`。
- 2026-12-04 B01 与 B02 完成批次验收。复核了当前原生服务 694 项专项、PostgreSQL 与 Redis 双副本轮换、生产入口进程重启后撤权，以及双库 42 组固定源执行。批次结论覆盖 T1–T5。证据见 `build/logs/review-refactor-p4-stream/final-tgrep-identity-baseline/services.log`、`queued-revocation.log` 和 B01/B03 下方的分项记录。
- 2026-12-04 A04 在临时回环 Ollama 0.40.19 使用固定摘要的 `qwen3:0.6b`。直连为 1 次请求及 46 tokens；用显式工具选择验证 Pi 往返，1 次工具调用和 2 次模型请求共 566 tokens，逐请求收据与汇总一致。首次自由选工具时模型直接回答，证据单列。运行仅使用合成输入，测试服务已随进程结束清理。证据见 `build/logs/review-refactor-p4-stream/a04-ollama-live/`。[Ollama 发行版](https://github.com/ollama/ollama/releases/tag/v0.40.19) · [固定模型标签](https://ollama.com/library/qwen3:0.6b)
- 2026-12-04 B03 完成 T6–T8 批次验收。当前正式构建已在双库验证固定 Git 源回收、跨进程接管和原工单唯一发布。真实 PostgreSQL 关停时，标准机器 API 的 GET/POST 均返回带 `Retry-After` 的 503，模型调用为 0。恢复后的同键重放仍指向 SVN r2，未增加账单；记录到期后 GET 改为 404，同键新请求固定为 r3。还验证管理会话不能当作机器凭据。证据见 `build/logs/review-refactor-p4-stream/b03-api-outage/http.log` 与 `final-tgrep-identity-baseline/formal_session.log`。最终 F3 随发行制品复验。
- 2026-12-04 tgrep 修复后的本地基线全部跑完。278 个测试文件通过，8 个按环境跳过；5,743 项通过、26 项跳过。Windows tgrep 临时锁的定向回归和真实 PostgreSQL 双副本租约通过。Chromium 57 项通过，双语站点建出 60 页。仓库级 Markdown 唯一报错为 `Note.md:32`。隔离的 PostgreSQL 和 Redis 进程已停止。证据见 `build/logs/review-refactor-p4-stream/final-tgrep-identity-baseline/`。

- 2026-12-03 O01 最新源码在原生服务矩阵通过 31 个文件的 543 项断言。独立 PostgreSQL 隔离库以签名 Webhook 执行真实 Pi 和 tgrep，重启后读取 1 条匹配查询、1 次索引构建与 1 个完整容量根，检出目录为 106 字节、索引为 4,678 字节。1 条完成审计、1 次发布，生命周期告警为 0。全量发现 5,731 项，5,705 通过，26 按环境跳过。Chromium 54 项、构建、6 份 eval 结构、双语检查与 60 页站点构建通过。根级 Markdown 仅 `Note.md` 一项失败。证据见 `build/logs/review-refactor-p4-stream/final-search-capacity-mcp/` 与 `o01-pg-lifecycle-actual-capacity.log`。
- O03 导出以同一数据结构生成 Prometheus 和 OTLP。Collector 0.166.0 核对直方图、计数、路由估计、重试等待及部分拒绝。最新源码在真实 SQLite 和 PostgreSQL 分别从文件启用，通过管理接口更换地址及封存凭据，拒绝携带旧凭据换址。重启后仍使用数据库配置。匿名抓取只有全局共享指标，受权抓取可读允许工作区的活动和容量。双连接同一时隙只选一个发布者，时隙到期后可接管。证据见 `build/logs/review-refactor-p4-stream/o03-actual-sqlite-file-db-collector.log`、`o03-actual-postgres-file-db-collector.log` 和 `o03-shared-metric-series-collector.log`。影子评估明细和联合故障验收仍开放。
- O03 Chromium 实际录入并掩码显示 header，Collector 连接测试从回环接收端核对凭据。真实 Collector 组合覆盖 401、429、重定向、部分拒绝、断连、超时和不可信 TLS。单独的签名评审在 Collector 持续返回 429 时仍只发布一次，4 次模型请求共 147 tokens。原生矩阵 546 项、Chromium 全量 55 项通过。证据见 `build/logs/review-refactor-p4-stream/o03-actual-collector-browser.log`、`o03-actual-collector-tls-faults.log`、`o03-review-during-collector-failure.log` 和 `final-review-metrics-export/services.log`。
- 观测导出版本的全量覆盖率发现 5,734 项，5,700 通过、28 跳过、6 失败，并有 Git 初始化钩子超时。非 IM 失败来自 Git/Tgrep 的时限和超时后清理，按原时限隔离复跑。原报告另有既有 IM 时限失败、工作区 `Note.md` 末尾换行、双语参考字段未拆分。双语字段路径已修正并待复验。证据见 `build/logs/review-refactor-p4-stream/final-review-metrics-export/`。
- A03.3 会话检查点候选从 Windows 导出已提交 Pi 叶节点。断网 Linux 容器通过独立目录导入并持久写入下一条消息，拒绝覆盖已有检查点。过期租约和跨作用域解封被拒绝。SQLite 与 PostgreSQL 的请求租约候选均验证原持有人无法再写入，新持有人能读回原检查点，同序列同内容重试幂等。证据见 `build/logs/review-refactor-p4-stream/a03-session-windows-to-linux-candidate.log`、`a03-session-fence-sqlite-candidate.log` 和 `a03-session-fence-postgres-candidate.log`。生产 worker 接入、共享制品留存、模型账本及真正进程丢租组合仍开放。
- A03.3 断网 Linux 的实际 Pi worker 从仅含加密制品的只读目录恢复，由 Windows 宿主通过 stdio broker 完成后续流式模型调用。接收端确认请求包含已提交对话，排除未提交尾部。新叶节点不同，1 次请求合计 45 tokens。本轮仍使用受控模型端点和候选检查点接线。证据见 `build/logs/review-refactor-p4-stream/a03-shared-artifact-cross-platform-candidate.log` 与 `a03-cross-platform-active-worker-rechecked.log`。
- O02.5 七个固定输入的校准候选分开统计初派及参考回判。样例覆盖有缺陷、无缺陷但需深入评审、同模型回退、缺少断言和不可重放。分别得到初派 1 次漏派、1 次过派和 1 个未知，参考回判 1 次漏派和 2 个未知。质量对比使用 4 个可比较样例。证据见 `build/logs/review-refactor-p4-stream/o02-holdout-calibration-candidate.log`。这些是固定结果对比，真实强弱链回放和影子流水线仍待接入。
- O02.5 已接入 `eval --routing-captures`。实际编译代码在没有服务配置和密钥时完成全局与工作区的初派、回判和质量统计。原始差异被修改后拒绝校准，报告不含模型原文。CLI、eval 和配置相关 147 项通过，双语文档构建 60 页通过。证据见 `build/logs/review-refactor-p4-stream/o02-actual-holdout-calibration.log`、`o02-actual-cli-and-config-tests.log` 与 `o03-o02-docs-build-rechecked.log`。
- 上轮 Git/Tgrep 超时相关的 8 项在 4 个文件隔离复跑全部通过，保持原 hook 和测试时限。隔离筛选的全项目覆盖率门槛仍保持启用。最新代码修正了 OTLP 凭据删除及空映射来源，Chromium 实际删除后下一次推送没有旧头，并可清除数据库覆盖。最新完整门禁见 `build/logs/review-refactor-p4-stream/final-metrics-and-holdout/`。隔离测试见 `o03-isolated-git-baseline-recheck.log` 和 `o03-actual-header-clear-rechecked.log`。
- B03 自包含 Git bundle 候选只从固定 base/head 创建临时 ref，完成立即删除。原仓库实际清理旧 head 后，独立空库从同一制品恢复了两个 OID 和原始差异。拒绝其他工作区读制品、撤权后读制品及不一致的物件收据。证据见 `build/logs/review-refactor-p4-stream/b03-self-contained-source-candidate.log`。尚待机器入口在提交接受前写入制品、配置限额及过期清理，并验证正式发布和多宿主恢复。
- 2026-12-02 B02.3/P4 stream 接通。标准 HTTP fixture 通过别名和数字 CL 两种请求。别名跳过最新排除 CL，在移动文件和改视图后重建服务仍读取原文件。真实 P4 Server 2026.1 只读验证重映射、导入标签移动、越界导入、归属和 pending/shelved 拒绝，服务端创建 client 数为 0。证据见 `build/logs/review-refactor-p4-stream/http-live.log`、`native-shelved.log`。
- B02/B03 Git 机器入口限定于 heads 与 tags，避免公有库首次接受被批量 PR refs 拉取拖住。GitHub、GitLab 嵌套命名空间及 Forgejo 的实际公开仓库均通过 branch/OID dry run，目标与独立 `git ls-remote` 相符。Gitea 在独占回环容器完成正式评审，收到 202，实际创建 1 张工单，同键重放返回 200 且工单与模型调用各保持 1 次。容器已清理。证据见 `build/logs/review-refactor-p4-stream/git-live-hosts-rechecked.log`、`gitea-formal-live.log` 和 `git-machine-targeted.log`。
- B02/T4 复验启用了只读密码身份的真实 `svnserve`。公开读被拒绝，同级目录独有数字修订返回 404。收到 202 后结束进程并删除分支，新进程仍从原数字修订完成评审，1 次调用、8 tokens。证据见 `build/logs/review-refactor-p4-stream/svn-network.log`。
- B01/B03 排队撤权复验通过。旧进程已返回 202，换进程前移除旧主体并配置另一主体。旧凭据读取返回 401，另一主体读取返回 404。业务库中该请求为 `cancelled`、原因 `authorization_revoked`，模型调用 0 次。证据见 `build/logs/review-refactor-p4-stream/queued-revocation.log`。
- O02.1 接通持久抽样。签名 Webhook 定向核对旧 generation 概率 0、新 generation 概率 1、复杂档全取、对照抽样和重放后抽样记录逐字相同。该部分写入初派决策，评估调用及聚合仍待接入。证据见 `build/logs/review-refactor-p4-stream/routing-sample-e2e.log`。
- O02.1 另用两个 workspace 的 128 个固定输入检查中间概率、守卫前模型档和初派档。重开 SQLite 并将新开关设为关闭后，重放仍保持原记录，分类器额外调用 0 次。证据见 `build/logs/review-refactor-p4-stream/routing-sampling.log`。
- B03 跨主机对象留存探针。新 checkout 缺少已移出分支的 OID。远端保有旧对象时可按 OID 取回，远端清理后旧 OID 获取失败。以已有 base 为先决条件的固定 bundle 可在另一工作目录恢复原内容。共享制品保存、授权读取与清理仍待实现。证据见 `build/logs/review-refactor-p4-stream/git-object-retention-probe.log`。
- P4 优化后的真实服务矩阵 173 项通过。实施与验收手册的 43 个功能标识一一对应，验收编号表识别 53 项。记录见 `build/logs/review-refactor-p4-stream/final-verified/services.log` 与 `manual-parity.log`。
- B03 在工单接收后丢弃响应并终止原进程。首次恢复回查确认工单后又走了更新路径，出现 404。修复后用同一夹具等待实际 90 秒租约，到期由新进程接管。同一 run 成功完成，两次查询，实际写入和模型调用各 1 次。GitHub、Gitea 和 GitLab 的回执复用及独立工单专项共 95 项通过。证据见 `build/logs/review-refactor-p4-stream/receipt-loss.log`、`receipt-loss-rechecked.log` 及 `publication-targeted.log`。
- 工单回执修复后的真实服务矩阵发现 175 项，174 项通过。Git 机器入口的 dry run 已在 SQLite 落为 `succeeded`，随后的正式请求在测试达到 45 秒总时限时仍为 `resolving`，没有执行或发布。保留原轮询与时限复查，失败证据见 `build/logs/review-refactor-p4-stream/final-after-receipt/services.log`。
- Git Trace2 复查确认夹具的重复本地 push 和执行期间的重复分支刷新均占用时间。改为通过回环 HTTP 直接提供合成仓库，真实 HTTP 专项保留原时限通过。固定执行优先验证已取得的原对象，独立候选适配器验证远端不可用时仍可读原范围和内容，每次读取均检查当前授权。证据见 `build/logs/review-refactor-p4-stream/git-machine-http-native-trace.jsonl`、`git-machine-local-native.log` 和 `git-candidate-isolated.log`。
- O02.2 内置复杂档从现有的结果提交工具读取结构化回判，按固定净变更核验引用。SQLite 和 PostgreSQL 均验证身份约束、重开和重复写入。真实 Pi worker 复验有效、非法和缺失回判的三个分支，正式报告不含内部字段。签名 Webhook 固定 Git 用例通过，初派复杂、回判简单，实际 3 个模型请求、102 tokens 和 1 次发布。以上为候选隔离验证，标准门禁正在复验。证据见 `build/logs/review-refactor-p4-stream/o02-staged-store.log`、`o02-staged-builtin.log` 和 `o02-staged-webhook.log`。
- 落入实际源码后，真实服务组合 175 项通过。签名 Webhook 再次核对原模型用量和仅一次正式发布。上一轮覆盖率发现 5,714 项，5,687 项通过、26 项按环境条件跳过、Git 元数据分页一项超时。Chromium 51 项与双语构建在该轮通过。记录见 `build/logs/review-refactor-p4-stream/final-with-inline/services.log`、`o02-actual-webhook.log` 和 `final-after-receipt/`。
- O02.4 使用同一组 1,005 条固定决策在 SQLite 与 PostgreSQL 试算。全局 6%，两个工作区分别为 5% 和 10%。无覆盖的工作区或有未知结果的窗口省略点估计，范围边界正确。独立数值探针复验 3,080 个小总体参数组合。管理查询、面板和导出待接入，探针见 `build/logs/review-refactor-p4-stream/o02-strata-dual-probe.log` 和 `o02-estimate-probe.log`。
- 内联回判轮次全量发现 5,717 项，5,689 项通过、26 项按环境跳过、2 项失败。独立 SQLite 副本在开启 WAL 时因 `SQLITE_BUSY` 启动失败，同一断言隔离复跑通过。实际启动现先安装忙等待，再复用现有 WAL 或有限重试模式切换。另一失败为既有 PostgreSQL IM 用例超过其 750 毫秒断言，归本轮仓库基线记录。证据见 `build/logs/review-refactor-p4-stream/final-with-inline/tests.log` 和 `replica-sqlite-recheck.log`。
- O02/O03 已接入 `GET /api/admin/stats/routing` 和看板。等待查证、证据无效、未选中及缺采样覆盖按不同状态计算。最小有效样本数按初派档判定，默认 30，可由文件或控制台配置。候选接口已通过无凭据、空工作区、统计不可用、聚合不泄漏证据路径等定向检查。上线代码与 Chromium 的定向验证待完成。
- 2026-12-03 实际源码定向 2 项通过，覆盖选路统计 API 的鉴权、工作区和样本不足，以及两个独立 SQLite 服务的中断恢复。真实服务矩阵 175 项中 174 项通过，固定 Git 目标一项超过 60 秒。原断言独立复验同样超过时限。Git 候选缩短拒绝路径、并行读取固定对比端点，在相同断言下两项通过。证据见 `build/logs/review-refactor-p4-stream/routing-dashboard-and-sqlite-recheck.log`、`final-routing-dashboard/services.log`、`git-fixed-target-unchanged-recheck.log` 与 `git-fixed-target-candidate-native.log`。
- 选路页面 Chromium 原生复验 2 项通过，覆盖工作区查询和阈值保存、读回、清除。全量发现 5,718 项，5,690 项通过、26 项按环境跳过，固定 Git 目标超时和旧登出脚本夹具缺少 `Option` 造成两项失败。SQLite 多进程接管在该轮通过。仓库 Markdown 发现 183 份文件，唯一问题为工作区草稿 `Note.md` 缺少末尾换行，已保留原文。证据见 `build/logs/review-refactor-p4-stream/routing-dashboard-browser-native.log`、`final-routing-dashboard/tests.log` 与 `final-routing-dashboard/markdown.log`。
- 代码搜索持久统计的双库隔离探针验证重复事件、时间窗口、workspace、共享根 ID 去重和较新不完整盘点保留完整样本。证据见 `build/logs/review-refactor-p4-stream/o01-durable-dual-store-probe.log`。
- 代码搜索进程指标、Admin 鉴权接口、面板与采样设置已接入。候选核对 1 次命中与 2 次 miss、结果匹配率与空结果计划的独立统计、超过 JavaScript 安全整数的精确容量字符串、部分盘点标记。证据见 `build/logs/review-refactor-p4-stream/o01-staged-metric-probe.log` 和 `o01-staged-admin.log`。上一快照 Chromium 52 项和双语站点 60 页通过，日志位于 `final-routing-dashboard/`。新版本门禁待复验。
- 当前源码定向 4 项通过，覆盖代码搜索指标、Admin 鉴权、比例的数据库覆盖与清除、登出时忽略旧会话响应。真实 tgrep 的两次签名 Webhook 使用采样率 0、1，返回相同的搜索正文，分别记录 0、1 个索引计划，各 4 次模型调用、147 tokens 和 1 次正式发布。证据见 `build/logs/review-refactor-p4-stream/search-dashboard-actual-targeted.log` 与 `o01-signed-search-parity.log`。
- Chromium 组合复验发现全局采样字段缺少配置页归属，导致管理配置接口返回 500。补齐 **Review → Code search index** 后，配置规范及 API 120 项通过。Chromium 原生 4 项通过，覆盖真实统计接口、选路筛选、采样持久化和清除，以及工作区阈值编辑。证据见 `build/logs/review-refactor-p4-stream/search-dashboard-config-spec-targeted.log` 与 `search-dashboard-browser-config-fixed.log`。
- 真实服务矩阵发现 337 项，335 项通过，旧 Git 建库夹具中的两项分别超过原 60 秒和 20 秒上限。真实 Git 候选将合成对象和 refs 改为批量导入，固定版本及重命名断言和时限保持原值。候选两项共 49.31 秒通过，完整源码门禁需复验。证据见 `build/logs/review-refactor-p4-stream/final-search-dashboard/services.log` 与 `git-batched-fixture-native.log`。
- O01/O03 接通宿主搜索事件的 SQLite/PostgreSQL 迁移、批量写入、保留、全局和工作区窗口。真实双库专项 63 项通过。两次真实 tgrep 签名评审在关闭和重建服务后，各保留 1 次持久匹配、1 次 miss 和 1 次构建，新进程计数为 0。采样从 0 调到 1 后，记录从 0 个索引计划变为 1 个，搜索正文、4 次模型请求、147 tokens 与 1 次发布保持一致。证据见 `build/logs/review-refactor-p4-stream/search-window-targeted.log`、`o01-durable-signed-0.log` 与 `o01-durable-signed-1.log`。
- 持久窗口的 Chromium 定向 4 项通过，含真实 Admin 窗口、workspace 请求和无数据状态。上一轮构建、6 个 eval 夹具、Chromium 54 项、双语站点检查及 60 页构建通过。该轮覆盖率跨越源码修改，发现 5,671 项，5,631 通过、26 跳过、14 失败，包括配置清单、接口契约与既有 PostgreSQL IM 等待时限。已补齐 UI 归属，并按 schema 约定在消费者应用遥测默认值。当前固定源码门禁已通过 ESLint 和 TypeScript，继续执行真实服务专项及全量。两轮日志见 `build/logs/review-refactor-p4-stream/search-window-browser-native.log`、`final-search-dashboard/` 与 `final-search-window/`。
- O01 共享根与独立 MCP 回传完成隔离探针。Windows 两个进程通过不同路径观察同一缓存根得到同一标识，独立目录得到各自标识。MCP 有界事件探针核对重复、部分帧、越界时间和超限。两项仍待生产接线。证据见 `build/logs/review-refactor-p4-stream/o01-cache-root-identity-windows-native.log` 与 `o01-mcp-receipt-prototype.log`。
- 真实服务专项发现 388 项，387 项通过，固定 Git 目标的旧时限保留并通过。唯一失败为历史 SQLite 夹具从当前库倒删迁移账本却保留了新版表。改用真实历史 DDL 从空库建档后，迁移、字段清单与采集器 50 项通过。证据见 `build/logs/review-refactor-p4-stream/final-search-window/services.log` 与 `search-window-schema-fixtures-rechecked.log`。
- PostgreSQL 独立库复验通过真实 tgrep、签名评审及服务重建，重启前后持久窗口仍为 1 次匹配、1 次 miss、1 次构建和 1 个索引计划。即时关闭时日志还记录了既有 Webhook 审计及排程恢复的连接关闭顺序问题。Chromium 最新字段的采样比例与保留期均通过保存和清除。双库容量租约探针验证同根并发只有一个持有者、过期持有者不可回写、部分样本保留较早完整值。日志见 `build/logs/review-refactor-p4-stream/o01-durable-signed-postgres.log`、`search-window-browser-retention.log` 与 `search-capacity-owner-dual-store.log`。
- SQLite 启动兼容专项复现遥测连接留存导致 Windows `EBUSY`。候选在每次遥测操作结束后关闭附加连接，直接关闭主库后 DB 文件可删除。独立 PostgreSQL 的相同签名夹具中，生命周期候选仍读回 1 条已完成审计和同一用量，立即重启的审计及排程警告由 2 降为 0。见 `build/logs/review-refactor-p4-stream/search-window-bootstrap-regression.log`、`search-window-sqlite-connection-candidate.log`、`o01-pg-lifecycle-baseline.log` 与 `o01-pg-lifecycle-candidate.log`。
- 生命周期修复已落入源码，定向发现 216 项，215 项通过，唯一失败为 Windows 沙箱阻止 Git 夹具启动子进程。上轮全量发现 5,728 项，5,694 通过、26 跳过、8 失败，含历史 SQLite 夹具 1 项、SQLite 遥测连接 6 项与既有 PostgreSQL IM 等待时限 1 项。构建、Chromium 54 项和双语检查已通过。当前原生门禁与日志见 `build/logs/review-refactor-p4-stream/final-search-lifecycle/`。
- A04 核对 Vertex Gemini 区域和全局的标准 REST 路径。回环候选验证端点检查在授权前执行，任务输入与工具按固定请求发送，刷新令牌由宿主注入，Gemini 用量读取为 20 tokens。候选使用合成令牌，有待实现部署身份、接入生产模型链及真实账户验收。见 `build/logs/review-refactor-p4-stream/a04-vertex-transport-prototype.log`。
- A04.2 内置宿主模型账本候选使用 SQLite 和 PostgreSQL 的迁移 023。原生 Pi 实际发出成功、429、取消各 1 次，重开数据库读回不同调用，成功为 45 tokens，429 和取消的用量为未知。标准启动下，两个数据库各完成一次真实 Git 和 tgrep 的签名评审，正式发布 1 次，重启后仍有 3 条内置模型收据、135 tokens。现有总计包含分类，仍为 4 次、147 tokens。证据见 `build/logs/review-refactor-p4-stream/a04-production-ledger-{sqlite-staged,postgres-staged-rechecked}.log` 和 `a04-signed-ledger-{sqlite-staged-rechecked,postgres-staged}.log`。分类和直连计量、跨进程汇总和预算对账继续归 A04。
- 内置账本迁移及宿主写入已合入源码。完成参数和端点校验后才预占，预占后取消且未交给网络时记为 `not_sent`。同时将 Git 元数据夹具的建库改为 `init` 和 `fast-import`，保留原来的合并、作者、中文路径与分页断言。三组定向共 8 项通过，含两种业务库。证据见 `build/logs/review-refactor-p4-stream/a04-ledger-source-and-git-fixture.log`，前一轮完整门禁见 `final-metrics-and-holdout/`。
- 会话恢复接线候选通过 SQLite 与 PostgreSQL 的真实两进程试验。已接受的 SVN 目标保持固定，首进程在补审发送后被终止，次进程使用新租约和轮换密钥恢复旧叶。上游实际收到 4 次请求，其中 1 次在中断时无结算，最终评审汇总 3 次、135 tokens。新提示带已提交消息，未带未提交尾部；dry run 无正式发布。证据见 `build/logs/review-refactor-p4-stream/a03-real-api-session-{sqlite-staged-rechecked,postgres-staged}.log`。同时，已接入源码的账本阶段通过 lint、类型检查和原生服务矩阵 557 项，见 `final-production-ledger/services.log`。
- 迁移 024、补审恢复及失去租约的保护已接入源码。三组回归共 9 项通过，覆盖两种数据库、密钥轮换、作用域、旧 fence 拒写、发布期拒写和活跃请求执行器。证据见 `build/logs/review-refactor-p4-stream/a03-api-session-source-targeted.log`。前一轮账本的覆盖率为 89.27% 行，真实模型代理在两库各收录 4 个收据，发送 3 次，另一次明确为未发送。签名评审经 Git、tgrep 和 Pi 正式发布 1 次，重启后的账本和完成汇总分别为 135 和 147 tokens。见 `build/logs/review-refactor-p4-stream/final-production-ledger/`。
- A03 本轮源码在 SQLite、PostgreSQL 通过真实进程接管 dry run，原生服务 559 项通过，行覆盖率 89.25%。随后定位正式 Git 场景的 tgrep 宿主路径差异，内置 Agent 改用结构化搜索指导。SQLite 的三进程探针在模型中断后恢复，并在正式工单写入而响应丢失后只读对账。评审共应答 3 次、135 tokens，上游物理收到 4 次，外部工单恰好 1 条。见 `build/logs/review-refactor-p4-stream/final-production-session/` 和 `a03-real-api-session-git-portable-search.log`。
- A04 Vertex Gemini 通过锁定 Google Auth Library 的合成元数据服务完成令牌更新，固定端点拒绝了跨域 URL。实际 Pi 两次流式调用和一次直连共 60 tokens，保留工具签名，分类请求输出限制为 256。实现已接入源码。真实 Google 账户、Bedrock 与 Copilot 仍待验证，当前会话未检测到对应测试身份。证据见 `build/logs/review-refactor-p4-stream/a04-vertex-production-broker-lazy-auth.log`。
- 跨宿主提示修复和 Vertex 源码通过含双库的原生服务矩阵 566 项。锁文件离线安装通过，类型检查通过，Vertex、Google AI Studio、Pi 与 tgrep 的定向回归 21 项通过、1 项按环境跳过。证据见 `build/logs/review-refactor-p4-stream/final-production-vertex/services.log` 与 `a04-vertex-source-targeted.log`。
- B03 固定 Git 制品接线候选在 SQLite 和 PostgreSQL 均通过三个独立进程的正式 API 评审。服务终止后删除旧分支并回收对象，新进程在远端取源不可用、工作目录为空的情况下读回加密制品。发布接收后响应丢失，第三进程确认原工单，模型仍为上游 4 次、有效 3 次、135 tokens，正式写入恰好 1 次。SHA-1 和 SHA-256 根提交另外通过空仓库恢复。证据见 `build/logs/review-refactor-p4-stream/b03-retained-source-api-git-{sqlite,postgres}-staged.log` 与 `b03-root-git-bundle-candidate.log`。
- 固定 Git 制品的迁移 025 与 API 接线已合入源码。前一轮 Vertex 与跨宿主提示修复的全量覆盖率为 5717 项通过、26 项环境跳过、89.26% 行覆盖。新版 Git 留存正在重跑数据库、VCS 与全量门禁。前一轮日志见 `build/logs/review-refactor-p4-stream/final-production-vertex/`。
- O01 的迁移 026 已将小时盘点接入管理 API 与 **Code search**。双库候选验证多副本对同根只保留一份记录，同一小时的部分盘点保留已完成字节，工作区和 namespace 各自隔离，过期历史可清理。精确全局用例为 9007199254741035 字节。证据见 `build/logs/review-refactor-p4-stream/o01-capacity-history-{sqlite,postgres}-staged.log`。
- 本轮原生真实服务专项在 30 个文件发现并通过 542 项，包含 Git、SVN、P4、两种业务库存储、控制台配置及生命周期回归。当前源码的真实 PostgreSQL 签名夹具重启后仍读回 1 条审计，关闭警告为 0。证据见 `build/logs/review-refactor-p4-stream/final-search-lifecycle/services.log` 与 `o01-pg-lifecycle-production.log`。
- O01 容量候选在 SQLite、PostgreSQL 的实际 tgrep 签名评审和重启后均得到 1 个根、106 字节 checkout 和 4,678 字节索引，其他 workspace 查询为空。实际独立 MCP stdio 三次调用在采样关闭、采样打开和文件不可用时返回相同正文，第二次确认索引计划。证据见 `build/logs/review-refactor-p4-stream/o01-capacity-signed-candidate.log`、`o01-pg-lifecycle-capacity.log` 和 `o01-mcp-telemetry-stdio-candidate.log`。
- O03 真实 OpenTelemetry Collector 0.166.0 接收 OTLP/HTTP Protobuf 候选的计数、直方图与 gauge，核对量纲、桶计数及固定时窗。回环故障端核对 429 的重试等待、401、禁止跟随重定向及部分拒绝。生产推送、管理配置与全局输出租约仍未接入。证据见 `build/logs/review-refactor-p4-stream/o03-otlp-collector-rechecked.log`。
- 关闭顺序修复轮次的完整覆盖率发现 5,730 项，5,703 通过、26 跳过、1 失败。失败项为既有 PostgreSQL IM 的 1 秒限制，实测约 1.17 秒。构建、Chromium 54 项、双语站点检查及 60 页构建通过。仓库 Markdown 唯一问题仍是未跟踪的 `Note.md`。日志见 `build/logs/review-refactor-p4-stream/final-search-lifecycle/`。
- 共享容量与独立 MCP 已接入源码。最新源码构建后的两条真实 tgrep 签名路径各保留 1 个查询及 1 个容量根，重启后进程匹配数为 0，业务库仍各为 1。内置 Agent 调用回环模型 4 次、147 tokens。独立 MCP 用合成外部启动器驱动真实 stdio 会话，未访问模型端点。两条路径各发布 1 次，立即关闭不丢审计。Chromium 定向 2 项通过。证据见 `build/logs/review-refactor-p4-stream/o01-search-actual-builtin.log`、`o01-search-actual-stdio.log` 与 `search-capacity-browser-actual.log`。
- 将 181 份已跟踪 Markdown 的当前内容和仓库规则复制到临时目录，用同一 CLI 检查，全部通过。仓库总检查仍记录未跟踪的 `Note.md:32` 一项。证据见 `build/logs/review-refactor-p4-stream/search-window-tracked-markdown.log` 与 `final-search-dashboard/markdown.log`。
- 2026-12-02 SVN、经典 P4 和管理取消增量通过全量门禁。266 个测试文件共发现 5,708 项，5,682 项通过、26 项按环境条件跳过，行覆盖率 90.02%。真实数据库与 VCS 专项 154 项、Chromium 51 项、ESLint、TypeScript、182 个 Markdown 文件、包构建、6 个 eval 夹具结构检查及双语站点检查与 60 页构建均通过。临时 PostgreSQL 和 Redis 的回环监听已关闭。日志见 `build/logs/review-refactor-b03/svn-p4/final/`。
- 2026-12-02 B02/B03 接通 SVN 和经典 P4 固定读取。真实 VCS 定向 13 项通过，覆盖 SVN 分支改名、删除、固定补取与归属，以及 P4 版本和别名边界。标准启动 HTTP 定向 16 项通过，实测关闭服务并重建实例后，SQLite 接受的 SVN/P4 请求仍从原历史版本完成 dry run，各用 1 次模型请求、8 tokens。P4 仅读取，未创建客户端。P4 stream 依赖历史视图仍返回 503。日志见 `build/logs/review-refactor-b03/svn-p4/`。
- B03 跨进程复查分别使用真实 SVN 与 P4 仓库。HTTP 202 后强制结束原进程，删掉 SVN 分支或推进 P4 分支，再启动另一进程连接同一 SQLite。请求 ID 和版本保持不变，两个评审各 1 次模型请求、8 tokens，模型只见授权历史内容。证据见 `build/logs/review-refactor-b03/svn-p4/svn-process.log` 和同目录的 `p4-process.log`。
- B03 真 PostgreSQL 的两个独立进程使用不同工作区目录。同键并发一次返回 202，另一次返回 `503 pending_request`，重放返回同一请求 ID，异体返回 409。完成只调用一次模型，另一个请求从另一副本取消后没有调用模型。证据见 `build/logs/review-refactor-b03/svn-p4/pg-replicas.log`。
- B02/B03 数字目标的真实 HTTP 回环验证 SVN revision 和 P4 changelist。仅触及兄弟作用域的第 2 版请求均返回 404。第 1 版在进程中断及原分支变化后仍成功，各一次模型调用。以 SVN revision 分别配置 Memory、SQLite、Redis 评审队列复验通过，机器请求由同一 SQLite 业务库恢复。日志在 `build/logs/review-refactor-b03/svn-p4/`，文件为 `*-numeric.log` 和 `process-queue-*.log`。
- B03 管理取消、既有取消及 worker 专项 41 项通过，覆盖按请求 ID、按 run ID、旧租约失效及发布中的取消意图。证据见 `build/logs/review-refactor-b03/svn-p4/`。
- B02.3 复查真实 P4 stream。文件查询即使带旧 changelist，仍按当前视图排除文件。可变的导入标签移动后，旧视图仍保留相同标签名，按已固定的文件修订才读到旧内容。证据见 `build/logs/review-refactor-b03/svn-p4/p4-stream-files-probe.log` 和同目录的 `p4-stream-label-probe.log`。
- 2026-12-02 Git 标准启动入口。首次全量 5,679 项通过、26 项按环境跳过，行覆盖率 90.00%。Chromium 51 项、包构建、6 个 eval 夹具、双语站点检查和 60 页构建通过。该轮覆盖率运行与最后鉴权补丁有时间重叠。
- SVN/P4 增量之前的 Git 轮次在 265 个文件发现 5,705 项，5,677 通过、26 项按环境跳过、2 项失败。既有 P4 多 depot 路由超过 15 秒，隔离复跑 5.13 秒通过。另有一项既有 PostgreSQL IM 锁等待时限断言失败，两项均在上方最新全量通过。Git 轮次完整业务专项 103 项通过。证据见 `build/logs/review-refactor-b03/production-git/final-verified/`、`services-reverified.log` 和 `classic-p4-isolated.log`。
- 2026-12-02 机器 API 执行与固定 Git 取源。原生 Git 配合临时 PostgreSQL、Redis、SVN、P4 Server 和 tgrep 串行复跑，265 个文件发现 5,702 项，5,676 项通过、26 项按环境条件跳过，行覆盖率 89.99%。真实数据库与 API 专项 100 项通过。证据见 `build/logs/review-refactor-b03/worker/native-baseline-final/`。
- Debian 对同一编译产物复验 SHA-1、SHA-256、分支移动、固定取源和重命名通过。首轮 Windows 全量记录了 Git 进程超时、既有 IM 锁等待时限失败，以及 HTTP 夹具遗漏提示词占位符。已修正夹具并原样复跑失败的断言。对照日志见 `build/logs/review-refactor-b03/worker/baseline/` 和 `linux-fixed-git.log`。
- 2026-12-02 分层选路、跨文件升级与恢复。串行全量使用真实 PostgreSQL、Redis、SVN、P4 Server 和 tgrep，发现 264 个测试文件、5,696 项，5,670 项通过、26 项按环境条件跳过，行覆盖率 89.97%。真实数据库专项 143 项通过。ESLint、TypeScript、Markdown、包构建、6 个 eval 夹具结构检查、Chromium 51 项及双语文档站检查和 60 页构建均通过。浏览器验证了文件工作区的分层模型组与启用开关可保存、读回、清除。证据见 `build/logs/review-refactor-a06/dispatch/final-verified/`。
- 本次复验修正 PostgreSQL 迁移目标版本和 SQLite 历史库回退夹具。真实 Pi 新进程验证已结算用量与固定取证的恢复。真实供应商质量、结算前中断的逐请求对账和整套 R4–R6 仍开放。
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
| A07 依赖 A06、B03、O03 | 自动回放留出夹具、影子评估与小规模显式切换。CLI、VCS trigger、既有排程、新 HTTP 入口共用 worker，记录可验证缺陷、实际请求、API 估价、延迟和内存。 | 按 R6 核对样本覆盖、初派、模型请求、延迟和恢复证据。关键缺陷漏报和费用偏差留待线上复核。 |
| A08 依赖 A07 | 将 CLI、Webhook、排程、批次、API、Admin 和 IM 的新 Agent 任务统一交给内置 v2 DAG。迁移旧配置、排空或经验证转换在途任务，移除外部 Agent 的选择、启动、适配器、镜像依赖和评审直连后备，同步双语文档、示例、eval 及维护指引。 | 干净镜像中，各入口均可从原请求追到 v2 根任务、节点尝试和最终收据。故障注入时外部 Agent 启动数为零，旧队列和历史报告可核对。通过后进入 A09。 |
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
| SDC-10-live | 在专用 workspace/guild/Bot、公开 HTTPS 回调上逐平台验证安装、注册、实际四命令、报告显示、长任务结果与回滚；跨 readiness 刷新周期验证命令接收，无回复时取得客户端原始错误及回调状态 | L01–L03；Slack 按 HTTP/Socket Mode 核对命令投递、ACK 和应用开关；分别核验实际 slash 调用、命令定义与 inline 初始回复；元数据/readiness 和其他平台通过不能替代本平台命令验收 |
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

## 仓库 Agent 指引维护

本表单独跟踪仓库开发指引的维护验收。前述代码评审重构仍按其原批次推进。
下表中的 skill 名称对应[本地技能索引](.agents/skills/README.md)，
`initialization` 指[全面维护流程](.agents/skills/ai-agent-maintenance/references/initialization.md)，
环境与格式检查见[仓库基线](docs/ai/AGENTS.repository-baseline.md)。
客户端运行证据位于本机 `build/logs/agent-guidance-merge/`。覆盖状态按独立编号计数。

| ID / 要求 | 适用性与依据 | 实际落点（文件或章节） | 状态 | 验证证据或阻塞 |
| --- | --- | --- | --- | --- |
| A01 完整输入 | 指定的维护材料 | 本节 | 已覆盖 | 已读至 AI-INIT-PROMPT-END，核对正文表格、条件、来源及六份附件 |
| A02 保护工作区与授权 | 维护现有项目 | AGENTS.md · Working rules | 已覆盖 | 核对 Git 状态、原有计划、客户端文件及工具边界；保留并发编辑 |
| A03 覆盖、计数与交接 | 全面维护 | ai-agent-maintenance · initialization / Coverage and ownership | 已覆盖 | 本表逐项列出适用性、实际落点、状态及证据；规则、运行和质量各有编号 |
| A04 证据、范围与设计取舍 | 项目规则 | AGENTS.md · Working rules；agent-behavior-guardrails | 已覆盖 | 从调用方、源码和测试判定行为；只读设计交付场景与待决问题 |
| A05 单一入口与按需读取 | 跨客户端共享 | AGENTS.md · Task references；skills/README.md | 已覆盖 | 根规则指向本地 owner，流程与按需资源可独立于外部笔记读取 |
| A06 授权、能力发现与不可信输入 | 工具和外部数据可能进入上下文 | AGENTS.md · Working rules；sources/mcp.md · Changes to MCP connections | 已覆盖 | 区分数据来源和执行授权；保留项目的沙箱、CI 与访问控制边界 |
| A07 外部事实维护 | 替换适用指引中的定期复核要求 | docs/ai/source-index.md；sources/ 下的 authoring、clients、mcp 和 shell-and-tooling | 已覆盖 | 保留当前合同、适用版本或条件、来源及变更触发条件 |
| A08 根规则的内容与门禁导航 | 现有 TypeScript/pnpm 项目 | AGENTS.md · Working rules / Task references / CodeGraph | 已覆盖 | 项目边界、工作路径、文档入口、索引回退和最终门禁可从根定位 |
| A09 客户端和文件选择 | 仓库开发指引 | CLAUDE.md；AGENTS.md；sources/clients.md | 已覆盖 | 检查跟踪文件、忽略的本地覆盖和技能目录；独立区分产品生成的 adapter bundle |
| A10 Claude 兼容层 | 已有共享导入 | CLAUDE.md；sources/clients.md · Claude Code | 已覆盖 | 静态解析 @AGENTS.md，保留混合版本/设置的回退与 skill 索引 |
| A11 Claude 客户端实际加载与调用 | 项目已有 Claude 入口 | sources/clients.md · Claude Code | 阻塞 | 本机未发现 claude 可执行文件。需在目标会话从根和子目录检查 /context、skill 路径、调用与权限 |
| A12 其他客户端、专属桥和路径规则 | 本次无这些维护客户端的交付目标 | sources/clients.md；agent-runtime-integration | 不适用 | VS Code Copilot、OpenCode、Kilo、Pi、OMP、Command Code、Zoo、OpenClaw、Hermes、Devin、Antigravity 未新增专属入口；产品适配器另有归属 |
| A13 标准字段、命名、资源 | 项目已有及新增 skills | ai-agent-maintenance · Verification；initialization · Skill and client checks | 已覆盖 | 逐个解析 YAML、检查名称/目录、描述及支持的扩展；核对本地资源 |
| A14 渐进加载与已有调用入口 | 仓库 skills | ai-agent-maintenance · Instruction ownership / Skill routing | 已覆盖 | 旧技能原名保留，新工作流独立验收；四个新入口仅使用 name、description |
| A15 调用方式与执行权限 | 项目 skills 跨客户端使用 | sources/authoring.md · Agent Skills open standard；initialization · Skill and client checks | 已覆盖 | 保留已有 user-invocable 客户端扩展；区分发现、显式调用、模型选择及操作授权 |
| A16 外来资源、供应链与脚本合同 | 吸收本地附件 | ai-agent-maintenance · Instruction ownership；initialization · Skill and client checks | 已覆盖 | 检查六个源目录，仅有 Markdown；保留审查正文、脚本、出站访问及非交互退出的维护规则 |
| A17 新增可执行资源验收 | 附件及交付均为指引 | initialization · Skill and client checks | 不适用 | 本次未引入 skill 脚本、hooks 或依赖；验证夹具位于忽略的 build 目录 |
| A18 澄清行为合同 | 术语歧义、状态及写入者影响调用方 | agent-behavior-guardrails · When two interpretations change the outcome | 已覆盖 | 同提交不同 delivery ID 示例、能区分解释的观测、待定与兼容影响 |
| A19 沿调用方验收实现 | 确定的跨层功能 | implement-verified-slice | 已覆盖 | 原入口、独立读者、空字段与分隔符、首个偏差及外部未验边界 |
| A20 反复失败诊断 | 两次修复共享前提与首个失败点 | diagnose-repeated-failures | 已覆盖 | 用生效/固定 generation 区分原因，回到原判据并复验相邻成功输入 |
| A21 性能对比 | 有可比基线与交付结果 | compare-performance | 已覆盖 | 核对实际消费量、错误、冷热缓存、交替采样、统计单位和波动 |
| A22 经授权的独立分工 | 需分工时的项目流程 | coordinate-independent-work | 已覆盖 | 检查依赖、文件/服务隔离、模型预算、交接失败与主 agent 的生产者到消费者验收 |
| A23 维护 skill 触发及路由 | 同产出合并、近似任务或发现缺失 | ai-agent-maintenance · Skill routing | 已覆盖 | 按产出判断改正文、改描述、新建 skill 或先检查遮挡；保留原调用方 |
| A24 各类任务分流 | 简单文案、缺陷、功能、设计、性能与部署 | skills/README.md；AGENTS.md · Task references | 已覆盖 | 简单任务走最小路径，专门工作流可从同一个本地索引导航 |
| A25 自定义角色、交接、继承与隔离 | 维护已有开发流程 | coordinate-independent-work；initialization · Coverage and ownership | 已覆盖 | 记录创建条件、只读工具要求、上下文和资源隔离、模型选择及失败返回 |
| A26 创建永久角色、hooks 或初始化 OpenSpec/Superpowers | 本次目标是已有指引 | AGENTS.md · Task references；Plan.md | 不适用 | 未请求配置新角色或此类工具。已有设计、路线图和执行计划承载合同 |
| A27 MCP 版本与权限 | 改连接时按实际协议核对 | sources/mcp.md · Model Context Protocol / Changes to MCP connections | 已覆盖 | 记录来源、版本、传输、授权、句柄、路径与目标校验、脱敏日志和限制 |
| A28 实际接入或迁移 MCP | 未要求变更连接 | sources/mcp.md | 不适用 | 仅维护连接指导，未更改 SDK、server、配置或协商版本 |
| A29 临时目录、秘密与清理 | 本地、CI、部署 | AGENTS.md · Working rules；repository baseline · Discovery and boundaries；PowerShell reference | 已覆盖 | 任务产物分目录；受控凭据输入、日志脱敏、解析路径与清理归属 |
| A30 CI 与部署准备 | 维护相关规则 | repository baseline · Discovery and boundaries；remote-deployment · Prepare the authorized change | 已覆盖 | 短期/最小凭据、第三方 action SHA、隔离发布；核对目标制品、健康与回滚 |
| A31 部署、改工作流或发布 | 本次仅改仓库维护资产 | repository baseline · Applicable gates | 不适用 | 没有运行时代码或工作流变更，也没有外部部署请求 |
| A32 风险匹配的测试与完成证据 | 验证仓库指引 | repository baseline · Applicable gates / Discovery and boundaries；implement-verified-slice | 已覆盖 | 从现有入口确认发现数、独立结果与失败边界；分列本地、mock 与目标环境 |
| A33 超时、重试与副作用 | 自动化调用 | modern-cli-toolkit；PowerShell reference · Exit status and failure boundaries | 已覆盖 | 区分等待、进程和总预算，确认原进程/写入结果，限次退避并尊重 Retry-After |
| A34 现代 CLI 清单、回退与安装 | 开发机和运行镜像不同 | AGENTS.md · Working rules；tool-catalog · Selection / Installation changes | 已覆盖 | 核对原表 30 项；本机 rg 16.0.0、jq 1.8.2、Mike Farah yq 4.54.3；fd、sd、bat 未在 PATH 发现 |
| A35 非交互、退出码和结构化输出 | 终端任务 | modern-cli-toolkit；tool-catalog · Selection | 已覆盖 | 保留 rg、jq -e 的状态、工具语义、采样范围、分页和参数边界 |
| A36 Windows 与跨环境 Git | 仓库支持 Windows/WSL | powershell-for-agents · Commands and text；tool-catalog · Cross-environment Git transfers | 已覆盖 | 参数数组、字面路径、BOM/换行、PID、临时 Git 服务与提交范围 |
| A37 文档、计划、术语与交接 | 项目已有 roadmap/spec/Plan | docs/ai/index.md；agent-behavior-guardrails；initialization · Coverage and ownership | 已覆盖 | 在原计划独立登记；术语回写所属设计；保留既有业务任务及开放项 |
| A38 自循环改进与查找问题原因 | 重复故障、错误路由或过时事实 | AGENTS.md · Task references；initialization · Skill and client checks | 已覆盖 | 先查原因，确定性回归优先验证，仅沉淀有证据的局部规则 |
| A39 ClawHub 检索或安装 | 已提供本地 skill 全文 | initialization · Coverage and ownership | 不适用 | 无需注册表候选或安装，直接审阅和适配六个本地来源 |
| A40 Codex 从根及子目录实际加载 | 当前开发客户端 | AGENTS.md；skills/README.md | 已覆盖 | codex debug prompt-input 在根与 packages/core 均含根规则和 14 个描述；未提前展开性能 skill 正文 |
| A41 同名与禁用 | 客户端加载条件 | initialization · Skill and client checks | 已覆盖 | app-server skills/list 在夹具列出两个同名路径；按路径禁用后根及子目录均返回 enabled=false |
| A42 显式调用 | 本次六个流程归属的项目入口 | A18–A23 对应的六个 skill | 已覆盖 | 逐项通过 app-server 的结构化 skill 输入，6/6 完整正文进入本机回环请求；端点仅捕获请求，未运行模型 |
| A43 自然选择、误触发及留出查询 | 新增四类触发意图 | ai-agent-maintenance · Verification；initialization · Skill and client checks | 阻塞 | 真实 Codex 调用未进入模型；自动审批拒绝向外部服务传送私有 skill。需获准的模型环境复测正负例及近似、隐式、留出请求 |
| A44 同条件新旧产物质量 | 实质性 workflow 变更 | initialization · Skill and client checks | 阻塞 | 缺少获准的模型对照运行；保留相同输入、工具、预算和版本，分别验收产物并记录样本、耗时与用量 |
| A45 仓库格式、链接、模板与差异 | 所有本次落点 | repository baseline · Applicable gates；本节验收记录 | 已覆盖 | Markdown 全仓发现与隐藏目录覆盖、元数据、本地引用及 git diff --check 通过 |
| A46 图表、站点或双语产品示例 | 未改 UI、用户配置或产品行为 | docs/ai/index.md；repository baseline · Applicable gates | 不适用 | 没有变更图示、公开站点、运行时提示词或示例。使用维护 Markdown 门禁 |

### 指引验收记录

覆盖表共 46 项。已覆盖 36 项，不适用 7 项，待处理 0 项，阻塞 3 项。
Windows 仓库根目录运行 `node node_modules/markdownlint-cli2/markdownlint-cli2-bin.mjs`
及 `git diff --check`。本机 `structure.json` 记录解析的 skill、引用、清单及发现数。
Codex CLI 0.173.0-alpha.4.1 的 `prompt-input.json`、`discovery.json` 和六份 `explicit-<skill>.json`
分别记录有效上下文、启用路径和显式调用结果，文件均在上文日志目录。

A43、A44 可从下列对照场景续验。用相同模型、工具、权限和输入分别运行现版与基线，
记录实际读取的 skill 路径和产物。将未参与调优的近似请求留给最后一轮。

| 自然语言请求 | 相邻请求 | 可独立检查的结果 |
| --- | --- | --- |
| 同样 100 次搜索，候选更快但两轮各少了约 20 条结果，能宣布提速吗？ | 只定位一条慢查询的耗时 | 比较完整输出、错误数、运行顺序和波动，区分单次追踪与版本比较 |
| 两次改默认队列，原任务仍在旧队列运行，怎么区分配置覆盖和固定版本？ | 首次遇到队列选错 | 对照任务固定的 generation、当前生效值和新旧任务的结果 |
| 导出报告应保留空字段和带分隔符的值，请实现并证明消费端能读 | 只改导出按钮的措辞 | 从实际入口导出，用独立读者复核记录数、字段及两种边界值 |
| 已授权分工，生产者和消费者共用临时数据库，怎样安排并验收？ | 要求单人只读审查一个函数 | 隔离写入或按依赖顺序执行，最后让真实消费端读取生产端样例 |
