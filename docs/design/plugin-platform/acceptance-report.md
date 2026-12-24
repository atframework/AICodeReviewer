# AICR 插件平台重构验收与交接报告（P01–P13 / T01–T96）

本报告记录 AICodeReviewer 插件平台架构重构从 P01 到 P13 的全部工程交付、端到端自动化验证结果、改造前后功能/性能/资源/费用对比、现行旧实现调用方排查矩阵，以及需依赖真实第三方账号、付费模型质量或公网部署环境方能完成的**待外部环境验收项**。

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
| T07 | 分区定期轮检、90%→92% 覆盖率重算、重复回执与断点续跑 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T08 | 前缀缓存首个差异段、用量重算、缺失账单与清空本地缓存 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts`、`packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实商用模型提供方线上缓存命中账单待真账号对账 |
| T09 | 远端失联 202 对账、脚本副作用后异常退出、宿主重启防重 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`plugins/output/script/test/p08-script-output.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已通过（本地自动化） | 无 |
| T10 | 多库对比评测、未标注不判胜负、会话插件不计入排名与切换回滚 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实代码库长期付费模型质量收益待线上样本积累 |
| T11 | 多回合循环、技能渐进加载、越界拦截、人工输入与取消 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T12 | MCP 协议版本门控、分页发现、冲突拦截、取消与重连 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 第三方外部 MCP 远端服务待按接入方环境验收 |
| T13 | 并发工具超长回包公平配额与原始/可见回包分离 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T14 | 主动压缩阈值（T−1/T/T+1）、硬上限（H/H+1）与切换模型重算 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T15 | 压缩反增/空摘要拦截、纠偏不丢、溢出恢复上限与费用核对 | `plugins/engine/pi/test/p05-models-context-pi-engine.test.ts` | 已通过（本地自动化） | 无 |
| T16 | `billion-context` 长会话插件、`delegate:false`、分支隔离与不进知识排名 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T17 | 重复回调去重、未验签拒绝、成员同步防误删与禁用即撤权 | `packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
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
| T32 | 渐进式加载（目录→正文→引用）、按需补选与隐藏项零暴露 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T33 | 摘要版本更新先撤旧再建新、失败回退作者说明与迟到响应拦截 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T34 | 工作区私有摘要存储隔离、角色隔离、禁止外发与沙箱不可见 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T35 | 四组技能路由对照口径（全量/作者说明/增强摘要/全文检索） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实生产模型下四组留出集质量比较待线上采样 |
| T36 | 分流开关默认开启 75%（槽位 0–7499 路由 / 7500–9999 规则）与工作区覆盖 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T37 | 评审任务固定分组（2499/2500、5999/6000）、重试/回退/配置更新不换组 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T38 | 回归统计口径：同评审不重计、故障不剔除分母、缺失不填 0 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T39 | Admin 双语统计与权限视图、缺样提示、冲突/回滚与到期封锁 | `packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`tests/browser/plugin-platform-dashboard.spec.ts`、`tests/browser/` | 已通过（本地自动化） | 真实 Chromium 桌面与窄屏已直接验收新管理端中英文渲染与 API 交互 |
| T40 | 摘要删除与换版原子撤销、检索/模型/回放立即可见性清零 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T41 | 多后端摘要清理清单核验、离线受阻重试与备份恢复防复活 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts` | 已通过（本地自动化） | 无 |
| T42 | 评审前提交可信资源快照、未改动规则生效与增量缓存 0 传输 | `packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化） | 无 |
| T43 | Git 可信基线（Base 覆盖 Head）、fork/浮动分支隔离与重启固定 | `packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化） | 无 |
| T44 | 真本地 SVN 仓库 UUID + peg 历史版本、删除重建路径重用与增量拉取 | `packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T45 | P4 历史流视图摘要、已提交基线 `@CL` 与搁置 `@=CL` 严格区分 | `packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实 p4d 服务端流变更与 authz 权限视图待接入真实 p4d 复测 |
| T46 | 资源来源绑定（默认 Base/指定版本/共享库/外部插件/影子 Head 隔离） | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T47 | 资源分页不完整零模型发送、并发接管同快照与权限收紧阻断 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/review/test/p06-triggers-vcs-resources.test.ts` | 已通过（本地自动化） | 无 |
| T48 | 资源发布/重评历史 Base/移除清理与后端断连恢复不误删他区 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T49 | 中大型仓库常规容量占用、分页流式读取与峰值内存记录 | `packages/server/test/p13-deployment-migration-and-acceptance.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化）+ 待外部验收 | 生产超大型仓库压测待实际仓库规模执行 |
| T50 | 局部上限临界点（N−1/N/N+1）、任务接管不重置计数与轮检续跑 | `packages/runtime/test/p03-budget-guard-timeline-retention.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T51 | 配对抽样临界槽位（1999/2000、499/500、999/1000）与工作区关闭 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T52 | 技能选择影子评估（本地重算零模型、不可见正式清单、复用记录） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T53 | 完整评审配对评估（唯一正式报告与知识增量、影子零外发与独立账单） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T54 | 共同遗漏检测（80/6/10/4 覆盖率 86% vs 90% 净增 4pp 与独立清单） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T55 | 离线消融实验（单项/组合移除、防依赖回引与重复运行不增独立样本） | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T56 | 配对统计重算（26% 漏选估计、95% CI）、中英文视图与撤销/过期封锁 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts` | 已通过（本地自动化） | 无 |
| T57 | 改进任务归并、工具故障归运行诊断、未经复核影子不触发优化 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T58 | 摘要与描述建议隔离生成、拒绝无依据说明且不改动正式资源 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T59 | 路径规则建议增删对比、禁止删空扩至全仓与仅手动技能隔离 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T60 | 同源修复跨组隔离、连续两轮停滞停止与 18pp 泛化差距拦截 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T61 | 建议隔离影子验证、严重漏报立即停止且通过不改正式配置 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T62 | 缺失技能发现与合并、新技能草稿仅隔离目录可见 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T63 | 维护者手动编辑与仓库合入复查、系统禁止代写/代提交/自动应用 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts` | 已通过（本地自动化） | 无 |
| T64 | 建议与草稿换版/删除/撤权即时封锁清理及迟到响应拦截 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T65 | 修改建议管理端中英文查看/导出/重验、无直接应用入口（`405`） | `packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`packages/server/test/p13-deployment-migration-and-acceptance.test.ts` | 已通过（本地自动化） | 无 |
| T66 | 技能与知识共用评估流程、边界槽位与复用调用单次计费 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T67 | 逐项核对知识链路首个丢失环节与独立清单共同遗漏 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T68 | 知识更新后复查（30s→3s + 显式覆盖）、索引追平与错误隔离修正 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T69 | 长期收益验证（100 次适用/40 次采用 = 40% 复用、+3/−1 = +2 净增） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化）+ 待外部验收 | 真实自然变更长周期观察待生产运行积累 |
| T70 | 多库边际贡献（70/79/77/85、+6/+8）与别名/缓存防绕过移除 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T71 | 知识蜕变测试、违反率与已知删项召回率及撤权立即阻断 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T72 | 外部 `Port.Scorer` 独立包仅实现 `score` 编译注册、70% 覆盖率与版本分列 | `packages/plugin-sdk/test/standalone-pack-consumer.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T73 | 知识检索与融合策略自动优化、留出隔离与无需人工确认 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T74 | 知识策略 10% 灰度自动发布、严重退化自动回退与保留正确增量 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T75 | 知识管理端统计筛选、越权/过期封锁与查询零模型调用 | `packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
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
| T90 | 可选对账能力显式协商（有/无 `reconcile` 均仅写入一次） | `packages/plugin-host/test/plugin-host.test.ts`、`packages/review/test/p04-first-e2e-pipeline.test.ts` | 已通过（本地自动化） | 无 |
| T91 | 取消与完成/超时/撤权竞争、取消后零新模型/工具/投递/维护调用 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts` | 已通过（本地自动化） | 无 |
| T92 | 同一变更重复评审 20 次×2 请求 = 20 次评审 / 1 独立变更 / 1 标注 / 40 次发送 | `packages/review/test/p07-specialists-tools-billion-context-skills.test.ts` | 已通过（本地自动化） | 无 |
| T93 | 连续无付费额度仅运行免费检查、保留进度与迟到上周账单不增当日额度 | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T94 | 投递未决期间看详情/维护不延 7 天期限、到期断开订阅 `410` 并保留最小对账 | `packages/review/test/p04-first-e2e-pipeline.test.ts`、`packages/runtime/test/p11-live-details-and-observability.test.ts` | 已通过（本地自动化） | 无 |
| T95 | 单机存储资格预检（独立密钥/到期拒解密/外置删除账本）与缩短期限防重开 | `packages/runtime/test/p03-storage-auth-sandbox-egress.test.ts`、`packages/runtime/test/p03-budget-guard-timeline-retention.test.ts` | 已通过（本地自动化） | 无 |
| T96 | 发布权限边界（仅授权知识策略自动灰度回退、技能仅建议、越权改预算失败） | `packages/knowledge/test/p09-p10-wiki-codegraph-audit-eval.test.ts`、`packages/dashboard/test/p12-admin-ecosystem-and-samples.test.ts` | 已通过（本地自动化） | 无 |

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
| `packages/outputs` / `packages/mcp-output` | `plugins/integration/{github,gitea,gitlab,wecom,feishu,slack,discord,telegram}`、`plugins/output/{im-render,http,script}`、`plugins/tools/{files,search-and-mcp}`（锁定 `pi-web-access`）、`packages/review/src/publication/managed-issue-lifecycle.ts` | **已迁移并彻底删除** | `plugins/search/tgrep/test/c02-integrations-and-tgrep.test.ts`、`plugins/output/script/test/p08-script-output.test.ts` |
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

以下项目受限于真实外部账号、付费模型 API 密钥或生产主机部署授权，无法在纯本机隔离环境中冒充通过，明确列为**待外部环境验收**：

| 待验收项 | 关联编号 | 阻塞原因 | 所需外部条件与执行方式 |
| --- | --- | --- | --- |
| 真实商用 LLM 提供方线上计费、前缀缓存命中率与自然评审质量对比 | T08、T10、T35、T69 | 需要真实付费 API 凭据及足够规模的独立人工复核样本 | 注入对应 provider 测试凭据，在授权测试仓库上运行配对/留出集评测并记录真实账单 |
| 真实第三方代码托管与 IM 平台在线联调（GitHub/Gitea/GitLab/Feishu/WeCom/Slack/Discord/Telegram） | T09、T12、T20 | 需要测试组织/测试群/测试账号与公网回调或长连接授权 | 使用测试账号与 `tests/services/with-{gitea,gitlab,svn,deployment-services}.sh` 逐项登记真实回执 |
| 真实 P4 服务端（`p4d`）历史流视图与权限视图联调 | T45 | 当前 Windows 测试宿主机未安装运行态 `p4d` 服务端 | 在配备 `p4d` 与 `p4` 的 Linux/WSL 环境设置 `AICR_P4D_TEST_EXECUTABLE` 运行真机验证 |
| 生产规模大型仓库压测与多副本跨主机故障切换观察 | T04、T49、P13 正式切流 | 需要多实例部署环境与真实生产规模仓库镜像 | 按第 5 节演练步骤在预发/隔离集群执行空库部署、切流与回退演练，完成后再下线旧代码包 |
