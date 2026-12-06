# Code Review 重构全功能最终验收手册

本手册供实施者和接手验证的模型按功能签收。与[全功能分步实施手册](review-refactor-implementation.md)使用相同的功能标识。每个功能从实际入口验证，记录期望、实测和证据；最终运行跨功能场景并检查整份清单。验收范围为本轮需求及其影响到的既有路径，IM 专项沿用独立计划。

## 领取与交接

可将下面这段交给下一次会话，替换编号即可。

> 请实施功能 otlp。先读全功能实施手册的 OTLP 小节、O03 批次、最终验收手册的同名签收项和上次交接。按需替换功能名称和批次。核对当前 diff 与依赖是否已到位，从表中的现有测试入口定位消费者。写下预期和故障样例，运行会暴露缺口的检查，完成修改后重跑。记录实际命令、发现/通过/跳过数、预期与实测、脱敏证据路径、未完成项和下一子步。到仓库基线选取本次改动需要的完整门禁。前置功能未接完时分别报告已验证的边界和待联调的入口。

1. 在仓库根记录源码版本、工作树差异和运行环境。工作树有未提交改动时给受测内容另记摘要或 patch 标识。一次领取一项子步；若上一项已有证据，先确认对应代码、输入、配置和运行环境是否相符。
2. 使用 `build/tmp/` 准备临时服务和数据，用 `build/logs/` 留脱敏证据。为每次执行建独立子目录；持久回归 fixture 放 `eval/` 或所属包的 test 目录。运行日志不入库。旧 run/旧账本/上版镜像用于回放时使用副本。
3. 在子步记录里分别写“实际改动”“验证命令与输入”“期望→观察值”“后续项”。建议状态用 pending、passed、failed、blocked、skipped；缺少真实后端、身份或预算时写缺少哪一项及重跑方法。一个命令含跳过时逐项记录实际覆盖，进程退出零只作为其中一项证据。
4. 已知例外有明确的后续批次：A01 探针由 A03/A05 完成兼容验证；A02 字段的最终消费由 B/O/A 功能批次验证；B01/B02 的 HTTP 接受与恢复由 B03 完成；A06 的真实模型质量和 O02 回判校准由 A07 完成；A08 的运行切换由 A09 在最终制品复验。交接写清接手编号，局部通过即可继续独立工作。

Windows 从仓库根使用 PowerShell 7。以下两条命令可先准备目录和核对环境；`pnpm` 版本及 Node 要求见根 package.json。

```powershell
New-Item -ItemType Directory -Force -Path build/tmp,build/logs | Out-Null
Get-Command node,pnpm,git,rg
```

针对一个子步运行实施手册所列 Vitest 命令，先核对收集的 suite/用例和新增断言，再按[仓库基线](AGENTS.repository-baseline.md)执行该改动的完整门禁。涉及数据库时设置测试用 PG/Redis，迁移从既有 schema 升级并二次启动。浏览器检查在构建后运行。新增公开字段验证中英文文档站及示例。IM 保留既有通用测试覆盖，本轮无需准备 IM 账号或做 IM 专项联调。[临时服务与清理](../testing-services.md)

## 逐功能签收

[配置与凭据](#配置与凭据) · [外部 API 与版本目标](#外部-api-与版本目标) · [代码搜索、管理报表与指标导出](#代码搜索管理报表与指标导出) · [运行时、插件与网络搜索](#运行时插件与网络搜索) · [模型、评审策略与统计](#模型评审策略与统计) · [既有链路与发行](#既有链路与发行)

每个主验收编号可以复用一次已录制的场景。下列每一行“功能”对应一份可定位的子结果，功能标识写入该主验收的 features 数组。同一轮运行可以提供多个子结果。各自记录实测值与证据位置。其余契约用例和跨功能场景继续使用原编号。

### 配置与凭据

#### 文件、数据库与 workspace 覆盖

功能 `config-layers` · 主验收 `D1` · 必验组合 `yaml sqlite postgresql` · [实施步骤](review-refactor-implementation.md#文件数据库与-workspace-覆盖)

- **执行**　用两个文件定义的 workspace，分别经 YAML、控制台保存 SQLite/PostgreSQL（启用 Redis 配置库时同测 Redis ConfigStore 三后端一致性），手改未覆盖字段，再清除覆盖。
- **通过条件**　同层 DB 覆盖按契约生效。false、空数组和继承可区分。重启后 UI、worker/API/exporter 取值相符，手改 YAML 直接载入且不因文件摘要变化阻断启动，已有快照哈希保持兼容。
- **保存证据**　逐字段来源、配置版本、快照兼容记录和消费结果。

#### 管理控制台发布、冲突与回滚

功能 `config-console` · 主验收 `D2` · 必验组合 `inherit override unset restart` · [实施步骤](review-refactor-implementation.md#管理控制台发布冲突与回滚)

- **执行**　两个浏览器从同一 revision 各修改一项。发布第一个，再提交第二个，重启并回滚。
- **通过条件**　过期 revision 报冲突。旧任务固定业务配置，新任务用新值，重置后显示文件底值及来源。
- **保存证据**　浏览器结果、revision、实际请求。

#### 搜索、触发和导出凭据管理

功能 `credentials` · 主验收 `D3` · [实施步骤](review-refactor-implementation.md#搜索触发和导出凭据管理)

- **执行**　从面板写入及轮换测试 key/header，再尝试把继承凭据发往未授权目的地。
- **通过条件**　未授权发送为零，读取仅见掩码或引用。合法轮换后新接收端身份正确，撤权后的访问被拒。
- **保存证据**　脱敏 API、审计与接收器计数。

### 外部 API 与版本目标

#### 外部创建、状态查询与错误契约

功能 `http-reviews` · 主验收 `T8` · [实施步骤](review-refactor-implementation.md#外部创建状态查询与错误契约)

- **执行**　用合法单源请求获取 202 和 Location。重复 POST、轮询到任务结束，验证可选 `dry_run` 与取消接口，再试无 Web Admin 时启用 API、缺键、媒体类型错误和断库。
- **通过条件**　有效请求可查到同一固定目标与 run，无 PR 通道静默跳过、`dry_run` 外发为 0、取消递增 fence 并停止执行。重放已结束的请求返回 200。非法输入 400/415，断库 503，无凭空的成功接受。
- **保存证据**　脱敏 HTTP、request_id、run、取消状态和收据。

#### 机器鉴权、多 token 与授权范围

功能 `api-auth` · 主验收 `T1` · 必验组合 `global-multi workspace-multi rotation revocation` · [实施步骤](review-refactor-implementation.md#机器鉴权多-token-与授权范围)

- **执行**　全局与 workspace 各两 key。两库同名主体轮换，尝试跨库查询、无 read scope、过期 key、触发限流。
- **通过条件**　有权者成功，401/403/404/429 按契约。未授权时 VCS 和模型调用都为 0，单次查找数不随 key 总数增长。
- **保存证据**　状态矩阵、索引次数、调用计数。

#### 动态 workspace 与具体项目绑定

功能 `api-binding` · 主验收 `T2` · [实施步骤](review-refactor-implementation.md#动态-workspace-与具体项目绑定)

- **执行**　用仅授权库 A 的 token 访问同定义下 B。换可见但匹配歧义的输入。
- **通过条件**　越域与不可见目标返回 404。歧义 422。合法请求中的 binding 和 worker 实际仓库一致。
- **保存证据**　定义、绑定、固定源与接收状态。

#### Git commit、分支、tag 与比较

功能 `git-target` · 主验收 `T3` · 必验组合 `sha1 sha256 github gitlab gitea forgejo` · [实施步骤](review-refactor-implementation.md#git-commit分支tag-与比较)

- **执行**　提交 SHA-1/SHA-256、root、merge、带注解 tag、两类 compare。接受后移动分支，同键重放。
- **通过条件**　对照独立 git diff 的 base/head 与文件。原目标不变。不可达对象或无唯一比较基线被拒。
- **保存证据**　Git 真值、HTTP 固定目标、实际 diff。

#### SVN revision 与分支别名

功能 `svn-target` · 主验收 `T4` · 必验组合 `revision branch` · [实施步骤](review-refactor-implementation.md#svn-revision-与分支别名)

- **执行**　从 HTTP 传 revision 和别名，在排队时再提交一次。另请求仅其他目录有改动的 revision。
- **通过条件**　实际 UUID、路径、peg、文件与独立 SVN log/diff 相符。只评授权目录，原请求不移到新版本。
- **保存证据**　SVN 真值与取源记录。

#### P4 changelist、depot 与 stream

功能 `p4-target` · 主验收 `T5` · 必验组合 `changelist branch` · [实施步骤](review-refactor-implementation.md#p4-changelistdepot-与-stream)

- **执行**　在真实 p4d 提交跨 view 的 CL，分别经 HTTP 传 CL/stream 别名。收到 202 后提交新 CL、修改 stream 排除规则、移动导入的自动标签，再重启 worker。
- **通过条件**　worker 文件/版本与历史 view 和 p4 describe 在授权范围的交集一致。补取使用接受时的导入版本。pending、shelved、范围外拒绝。只读凭据可以完成整个流程。
- **保存证据**　P4 真值、旧/新视图、旧/新标签指向、裁剪清单、固定版本及服务端客户端数量。

#### 幂等、执行窗口与发布恢复

功能 `api-recovery` · 主验收 `T6` · 必验组合 `sqlite postgresql` · [实施步骤](review-refactor-implementation.md#幂等执行窗口与发布恢复)

- **执行**　SQLite、PostgreSQL 各用双进程竞争。丢首次响应、关闭窗口、排队撤权、远端收据未知。
- **通过条件**　每键一个请求和固定目标。异体 409，失去 fence 无法提交，未知发送进入 publication_unknown，已知收据无重发。
- **保存证据**　两库记录、fence 序列、发布接收器。

### 代码搜索、管理报表与指标导出

#### tgrep 索引命中与 miss

功能 `tgrep-snapshot` · 主验收 `S1` · 必验组合 `hit miss bypass` · [实施步骤](review-refactor-implementation.md#tgrep-索引命中与-miss)

- **执行**　同一提交冷建、热查、过期重建，再停用。另注入构建失败。
- **通过条件**　H=1、M=2、bypass=1，命中率 1/3、miss 率 2/3。失败构建仍有一次 miss 并单列失败。
- **保存证据**　固定时钟、快照事件、SQL 计数。

#### 搜索匹配、计划、耗时与退化

功能 `tgrep-query` · 主验收 `S2` · [实施步骤](review-refactor-implementation.md#搜索匹配计划耗时与退化)

- **执行**　有结果、无结果、超时、截断、无计划各一次。重复 MCP 事件。
- **通过条件**　空结果仍可使用索引。未知不计 scan，回放不多计，采样不触发第二次查询。面板展示匹配率和诊断覆盖。
- **保存证据**　tgrep 版本、查询事件与桶。

#### 索引容量、租约与清理

功能 `tgrep-capacity` · 主验收 `S3` · [实施步骤](review-refactor-implementation.md#索引容量租约与清理)

- **执行**　同一根创建硬链接和真复制，SQLite 和 PostgreSQL 分别用两个读者进程打开同一快照。第三个进程执行清理，依次释放一个读者、强制退出另一读者、在隔离库将剩余租约设为已过期并重扫。再令一次盘点失败。
- **通过条件**　硬链接一份、复制两份。有效租约下真实 tgrep 仍能查到源文件，释放单一读者或最后一个读者退出但租约未过期时仍保留快照，过期后文件和租约可回收。盘点失败显示未知及上次水位，容量注明逻辑字节口径。
- **保存证据**　独立磁盘计数、两个读者和清理器的时序，以及租约和容量采样。

#### 管理面板的代码搜索视图

功能 `search-panel` · 主验收 `E1` · 必验组合 `global workspace` · [实施步骤](review-refactor-implementation.md#管理面板的代码搜索视图)

- **执行**　用 `packages/store/test/search-observations.test.ts` 带真实双库验证去重、时间边界、工作区与保留清理。经签名评审触发真实搜索，再关闭并重开服务。浏览器切换全局、A、B 和空窗口。请求无权限状态并临时停 store。
- **通过条件**　分子分母与 SQL 相等，重启后库中计数仍在，进程计数重新开始。空窗口和暂不可用可区分，未授权无明细。发布及查询输出在采样开关两侧一致。
- **保存证据**　浏览器断言、重启前后 HTTP、同窗口 SQL、实际模型请求与发布次数。

#### 管理面板的选路质量视图

功能 `routing-panel` · 主验收 `E1` · 必验组合 `global workspace` · [实施步骤](review-refactor-implementation.md#管理面板的选路质量视图)

- **执行**　载入 Q1 再载入未采样层，分别在全局及 workspace 切换筛选。
- **通过条件**　完整窗口显示总体 6%。无覆盖时只有可识别范围与缺口。分档百分比和参考复杂漏判率各有分母。
- **保存证据**　浏览器、四格、版本与样本明细。

#### Prometheus 指标与抓取配置

功能 `prometheus` · 主验收 `E2` · 必验组合 `scrape reload` · [实施步骤](review-refactor-implementation.md#prometheus-指标与抓取配置)

- **执行**　开启两个指标族后抓取，再缩小 allowlist、禁用并切主。对照同窗口本地统计。
- **通过条件**　抓取显示授权维度及正确四格/桶/字节。无重复副本汇总或私有路径，关闭新增族后原有评审指标可抓。
- **保存证据**　scrape 原文、配置 revision、同窗统计。

#### OTLP Metrics 与控制台导出设置

功能 `otlp` · 主验收 `E3` · 必验组合 `push rotation failure` · [实施步骤](review-refactor-implementation.md#otlp-metrics-与控制台导出设置)

- **执行**　从控制台保存目标再冷启，旧、新接收端各录请求。注入 401/429/断网，再恢复。
- **通过条件**　成功值与本地及 scrape 同单位，旧凭据不发往新目标。队列有界、失败可见，正式评审和本地统计继续。
- **保存证据**　Collector 收件、错误计数、正式回执。

### 运行时、插件与网络搜索

#### Pi 核心会话与隔离执行

功能 `pi-session` · 主验收 `P1` · [实施步骤](review-refactor-implementation.md#pi-核心会话与隔离执行)

- **执行**　用受控端点发并行工具和多轮回答，运行支持的图片/推理用例，取消子进程，令显式容器启动失败。
- **通过条件**　实际从随包 SDK 启动，事件可回溯，发布仅由宿主终结。隔离失败可见且不会降成无隔离执行。
- **保存证据**　SDK 版本、能力清单、事件与进程树。

#### 会话分支、恢复与交互模式

功能 `pi-resume` · 主验收 `P2` · [实施步骤](review-refactor-implementation.md#会话分支恢复与交互模式)

- **执行**　两 workspace 开同名文件。创建分支、导入、重启并恢复指定叶。交互请求在两类宿主分别运行。
- **通过条件**　原分支可读、范围不串、已提交结果无重放。无人值守调用得到明确的结束结果。
- **保存证据**　会话树、叶 ID、UI/RPC 记录。

#### Pi 插件兼容、安装与首轮上下文

功能 `pi-packages` · 主验收 `P3` · [实施步骤](review-refactor-implementation.md#pi-插件兼容安装与首轮上下文)

- **执行**　在干净且运行期离线的制品加载未改插件。切两代包，测原 run 及首请求 token。
- **通过条件**　原生能力有逐项证据、旧任务用原包。分类工具增量 0，默认插件增量符合既定 1,024 token 试点目标。
- **保存证据**　lock、SDK 诊断、三份首请求计量。

#### Pi 官方商店与制品安装

功能 `pi-gallery` · 主验收 `G1` · 必验组合 `official scoped stale registry install` · [实施步骤](review-refactor-implementation.md#pi-官方商店与制品安装)

- **执行**　分别搜索普通与 scoped 包，模拟空结果、页面变化、npm 回退及错误摘要。由 Admin 将真包加入一个 workspace。
- **通过条件**　搜索时包安装和模型调用均为 0；成功准备后指定 workspace 可用，错误制品未获激活，回退来源和最近成功时间可见。
- **保存证据**　官方目录样本、包元数据、安装状态、制品摘要和实际工具表。

#### 全局与 workspace 插件合并

功能 `plugin-overrides` · 主验收 `G2` · 必验组合 `yaml sqlite postgresql inherit freeze disable unset` · [实施步骤](review-refactor-implementation.md#全局与-workspace-插件合并)

- **执行**　同一场景分别用 YAML、Admin→SQLite、Admin→PostgreSQL；更新全局、冻结一个实例、停用另一个，再删除局部覆盖。
- **通过条件**　每个作用域的有效清单与合并表一致，旧 run 持原 lock。其他 workspace 不得出现私有包，重复来源或资源冲突明确报错。
- **保存证据**　各层原始与有效值、版本所有者、两库记录与 worker 清单。

#### 自动更新与失败冷却

功能 `plugin-updates` · 主验收 `G3` · 必验组合 `success cooldown exhausted restart replicas recovery` · [实施步骤](review-refactor-implementation.md#自动更新与失败冷却)

- **执行**　固定 registry 返回同一版本并持续 503；在 t0、+1h、+24h、+96h、+192h 检查，期间重启并反复打开 Admin。再供应新版本且验证成功。
- **通过条件**　关闭抖动的 fixture 累计尝试为 1/1/2/3/3，耗尽后普通扫描无第四次安装；旧版保持服务。新版本另计，旧 run 恢复原版。
- **保存证据**　两库作业、外部调用次数、绝对下次时间、活动指针及 UI 状态。

#### pi-mcp-adapter 与评审 MCP

功能 `pi-mcp` · 主验收 `P3` · [实施步骤](review-refactor-implementation.md#pi-mcp-adapter-与评审-mcp)

- **执行**　用真包搜索、申请上下文、补取后报告。再以同一工具 ID 重放。
- **通过条件**　可观察到 registry 到实际工具的映射和固定 revision。收据与发现只计一次，只有宿主对外发布。
- **保存证据**　MCP 请求/回执、正式发布记录。

#### pi-web-access 的 provider、密钥与回退

功能 `web-search` · 主验收 `W1` · 必验组合 `global workspace disabled` · [实施步骤](review-refactor-implementation.md#pi-web-access-的-provider密钥与回退)

- **执行**　A 继承 Brave/Tavily，B 仅用自己的 Tavily，另关掉搜索。两 workspace 同时搜，轮换后重试。
- **执行**　用两个不同的 SearXNG 端点回放 Bearer 和 Basic；在文件 workspace 的 Admin 配置端点、录入和清除 token，另用返回 302 的本地端点复测。
- **通过条件**　正确后端收到所属 key，fallback 在有效集合内，关闭时出站搜索为 0。SearXNG 端点改变时父层凭据不随迁，旧快照继续持有原版本，响应重定向未跟随。
- **保存证据**　真包版本、脱敏身份及调用序列。

#### pi-subagents 的委派、预算与清理

功能 `pi-subagents` · 主验收 `P5` · [实施步骤](review-refactor-implementation.md#pi-subagents-的委派预算与清理)

- **执行**　运行一项需要证据的子任务，触发深度/并发限制并取消父任务。检查外部进程树。
- **通过条件**　子任务不能发布或读其他 workspace，共享请求账本。取消后无遗留进程或额外发送。
- **保存证据**　父子 session、费用、资源清理。

#### 按需代码导航插件 pi-lens

功能 `pi-lens` · 主验收 `P5` · [实施步骤](review-refactor-implementation.md#按需代码导航插件-pi-lens)

- **执行**　启用时按符号及指定行读取已知片段，提交越界路径和原始写工具调用。禁用后复跑；分层接通后对简单档复跑。另在断网容器验证。
- **通过条件**　返回带固定 Git revision 的片段。写调用、越界读取均被拒绝，快照未被改写。禁用及简单档的首轮没有导航 schema。
- **保存证据**　返回的符号位置和 revision、工具清单、文件比对、断网容器结果。

### 模型、评审策略与统计

#### 各模型 provider 与国内平台预设

功能 `providers` · 主验收 `U1` · 必验组合 `openai_compatible ollama azure_openai anthropic google_ai_studio vertex_ai bedrock copilot` · [实施步骤](review-refactor-implementation.md#各模型-provider-与国内平台预设)

- **执行**　逐 kind 检查 openai_compatible、ollama、azure_openai、anthropic、google_ai_studio、vertex_ai、bedrock、copilot。逐 preset 检查订阅/按量与双协议。
- **通过条件**　每个 kind 有协议回放和适用的真实服务身份记录。单个缺凭据仍待验。切链后凭据、模型、协议及费用归属正确。
- **保存证据**　按 kind/预设的端点、请求和状态矩阵。

#### 请求、token、费用与预算对账

功能 `usage` · 主验收 `U4` · [实施步骤](review-refactor-implementation.md#请求token费用与预算对账)

- **执行**　执行 U4 的分类、429 后主评审、摘要及两个子任务，再重放结束时的收据。另测成功缺 usage 和预算竞争。
- **通过条件**　录制端发送 6、完成 5，预览和父子未重复，未知保留未知。影子/压缩/子任务可分列且与总数相符。
- **保存证据**　callId 账本、端点计数、run 与聚合。

#### 全局与 workspace 双阈值压缩

功能 `compaction` · 主验收 `C4` · 必验组合 `absolute percent both global workspace` · [实施步骤](review-refactor-implementation.md#全局与-workspace-双阈值压缩)

- **执行**　默认 W=128K/256K/1M 分别运行 T−1/T/T+1。再只改 A、只改 P、同时改，跨 generation 恢复。
- **通过条件**　默认阈值为 98304/196608/262144。无额外容量保护触发时等号开始压缩。证据、pending、收据保留且摘要费用入账。
- **保存证据**　配置来源、模型窗口、token 和摘要事件。

#### 快速分类、简繁评审与 model_chain

功能 `review-routing` · 主验收 `R1` · [实施步骤](review-refactor-implementation.md#快速分类简繁评审与-model_chain)

- **执行**　两个 workspace 选不同命名组，分类文本正常/非法/超时分别跑。检查守卫、实际模型及一次升级。
- **通过条件**　简单项去配置的便宜链，高风险和证据不足走复杂链，预算不足时结束。禁用额外分类请求为 0。分类模型选择有 R6 实测依据。
- **保存证据**　决策、有效链、调用及校准对照。

#### 长程任务分类、检查点与恢复

功能 `long-tasks` · 主验收 `R4` · [实施步骤](review-refactor-implementation.md#长程任务分类检查点与恢复)

- **执行**　分别在 SQLite 文件配置及 PostgreSQL 数据库配置下运行简单只读和跨服务两步任务。先提交固定机器评审，再移动分支。第一步提交前后分别更换执行进程。补测同操作 ID 重放、未知引用、低预算、跨 workspace 查询和运行中取消。
- **通过条件**　两类任务进入各自模型组，分类工具数为零。步骤只能引用所读的固定版本行。恢复会跳过已提交步骤和分类，中断请求留账。预算不足时外发为零，取消后活动模型连接关闭。Admin 查询/账本的请求数及已报告 tokens 相符。
- **保存证据**　源 revision、两个进程的任务状态、分类与步骤收据、取消和重放响应。另核对活跃任务保护配置快照，历史清理只淘汰已结束且到期的任务记录。

#### 内置提示词、skills 与工具权限

功能 `prompts` · 主验收 `R5` · [实施步骤](review-refactor-implementation.md#内置提示词skills-与工具权限)

- **执行**　同一 fixture 在简单/复杂、旧/新模板、压缩前后运行，另测不可信输入和不可见上下文。
- **通过条件**　有发现按行给证据和 summary。无发现合规 skip。pending 后补取，分类无工具，子任务无发布权限。
- **保存证据**　模板版本、受控输入、工具和任务结果。

#### 复杂档全量回判与简单档随机复评

功能 `route-assessment` · 主验收 `Q2` · 必验组合 `inline shadow reverse-shadow uncertain` · [实施步骤](review-refactor-implementation.md#复杂档全量回判与简单档随机复评)

用 `packages/store/test/review-route-shadow-jobs.test.ts` 带 SQLite 和 PostgreSQL 连接执行队列、预算与双副本回归。对固定版本 Git Webhook 增加三个实际组合。正向、反向及零预算均配置抽样率为 1。让参考模型端点等待信号，同时核对正式渠道已有唯一报告。随后释放参考端点并重启服务，查询 `/api/admin/stats/routing` 的全局、原 workspace 和空 workspace。检查主四格只用主参考，两个方向分别记账。零预算时参考模型调用为零。主模型与参考模型的请求收据使用各自的运行 ID。

通过机器 API 再执行 Git、SVN、经典 P4 及 P4 stream。让分支在分类后前移，stream 样例还应修改视图。正式结果和影子均只读已接受的固定版本，重启后评估范围和用量可查。逐项核对 dry-run 零入队、零预算零请求，以及第一笔影子调用后撤权时没有第二笔外部请求。

- **执行**　同一决策重启、升级后复跑。同时给出简单、复杂、弃判、证据不足。比较关闭和启用反向对照两次。
- **通过条件**　单个 decision 在主四格只占一次。正式结果不等影子且无重复发布。未随机抽中的升级仅作诊断。
- **保存证据**　抽样记录、预算、实际链及收件计数。

#### 误派、漏派与全局/workspace 统计

功能 `route-rates` · 主验收 `Q1` · [实施步骤](review-refactor-implementation.md#误派漏派与全局workspace-统计)

- **执行**　800 初派简单抽 40 个，其中 2 个回判复杂。200 初派复杂全取，其中 20 个回判简单。再将一层采样置零。
- **通过条件**　TN/FN/FP/TP=760/40/20/180，总体 6%。已派简单中疑似漏派 5%，参考复杂漏判约 18.2%。缺覆盖不报总体点值。
- **保存证据**　分层母数、四格、上下界与全局结果。

#### 免人工盲评的校准与质量放行

功能 `route-quality` · 主验收 `R6` · 必验组合 `all-simple all-complex cheap-classifier strong-classifier` · [实施步骤](review-refactor-implementation.md#免人工盲评的校准与质量放行)

- **执行**　使用未参与调参的跨仓库/时间样本，纳入复杂无缺陷、两链各有独有问题以及不可安全重放的长任务。
- **通过条件**　四组都有实际 worker 证据，按 R6 核对样本覆盖、初派、请求账本和延迟。证据不足列未知。报告关键缺陷命中和按公开 API 单价计算的费用估价。
- **保存证据**　留出集版本、断言、四组账单与质量报告。

### 既有链路与发行

#### 既有 webhook、trigger、排程与 CLI

功能 `entrypoints` · 主验收 `F1` · 必验组合 `cli webhook trigger schedule http` · [实施步骤](review-refactor-implementation.md#既有-webhooktrigger排程与-cli)

- **执行**　回放代表性 webhook/trigger、已排程批次、CLI dry-run、v1。再重复一个事件并跨执行窗口。
- **通过条件**　各入口保留原绑定与固定变更。dry-run 外发 0，重复通知沿原规则去重，延期在窗口内续跑。
- **保存证据**　入口、队列、run、实际发送与收据。

#### 固定源取证、文件过滤与续审

功能 `context-fetch` · 主验收 `R5` · [实施步骤](review-refactor-implementation.md#固定源取证文件过滤与续审)

- **执行**　跨两文件的缺陷需读固定版调用方。先返回 pending，补到源码后再跑，再故意令取源失败。
- **通过条件**　证据的版本、文件及行可追溯。范围外取源被拒，敏感值不进 prompt/日志。取源失败不会被当作无问题。
- **保存证据**　源绑定、脱敏输入、工具序列与报告。

#### 正式报告、去重与已有工单

功能 `review-publication` · 主验收 `T7` · [实施步骤](review-refactor-implementation.md#正式报告去重与已有工单)

- **执行**　在同一受管 issue 连做重复报告、部分修复、相关问题再次出现。另重放已确认及未知发布。
- **通过条件**　issue/评论、指纹和状态符合已有输出契约。保留未决项，已确认收据无重发，未知发送不盲重试。
- **保存证据**　脱敏发布账本、远端状态与指纹。

#### 既有 Runs/Live、取消与重评

功能 `run-controls` · 主验收 `F1` · [实施步骤](review-refactor-implementation.md#既有-runslive取消与重评)

- **执行**　在 Runs/Live 查同一 run，取消后刷新。在临时库对保留完整事件的旧 run 发起管理端重评。
- **通过条件**　任务结果与账本一致，取消后没有新发送。重评沿原有授权与版本语义。管理端入口和新 v1 持久接受入口分别记录恢复边界。
- **保存证据**　浏览器、live 事件、历史来源和两次 run。

#### 外部 Agent 退役、历史兼容与回滚

功能 `agent-retirement` · 主验收 `F6` · [实施步骤](review-refactor-implementation.md#外部-agent-退役历史兼容与回滚)

- **执行**　无外部 CLI/全局 HOME 的最终镜像读取历史数据。用两代镜像跑切换，记录不等价配置的诊断。
- **通过条件**　每个新 Agent 任务均可追到内置 v2 DAG 根记录。模型链耗尽或节点失败时，在 v2 上按策略重试或结束，外部 Agent 启动数和旧评审直连后备调用数均为零。历史可读，回滚时已接受工作与已知收据不丢不重。
- **保存证据**　迁移预览、镜像、进程树及回滚结果。

#### 最终更新模型离线缓存

功能 `offline-catalog` · 主验收 `M2` · 必验组合 `package image empty-cache warm-cache` · [实施步骤](review-refactor-implementation.md#最终更新模型离线缓存)

- **执行**　在最终镜像禁目录 HTTP，从空缓存取三档模型，再持久重启。另测未知窗口和上游刷新失败。
- **通过条件**　随包 JSON 实际摘要等于刷新结果。离线解析正确、目录请求为 0。刷新失败不签 M1，重启不靠宿主在线缓存。
- **保存证据**　刷新记录、包/镜像摘要与离线解析。

#### 双语说明、示例、AI 指引与最终门禁

功能 `release-docs` · 主验收 `F6` · [实施步骤](review-refactor-implementation.md#双语说明示例ai-指引与最终门禁)

- **执行**　从文档样例启动候选制品。分别检查两种语言的配置/默认值、CLI、触发 API 和管理面板说明。
- **通过条件**　示例能加载并产生文档中的行为，自动校验发现用例，适用门禁全部通过。所有功能签收齐备后才汇总放行。
- **保存证据**　双语构建、示例实测、最终基线及制品标识。

## 验收编号与依赖

| 验收 | 关闭该项的任务 | 检查证据 |
| --- | --- | --- |
| P1–P5 | A03、A05，在 A07/A08 确认统一入口 | 锁版包、SDK 事件、原生插件及子进程、会话分支恢复、交互/无人值守、首轮开销 |
| G1–G3 | A02、A05，在 A07/A09 用最终制品重验 | 商店及独立安装、双来源和多作用域合并、自动更新及冷却次数；对照[专题固定样例](pi-plugin-store.md#admin实施与验收) |
| D1–D3、W1–W3 | A02 及对应消费者，搜索在 A05 | YAML → 有效配置、控制台 → 两种数据库 → 冷重启 → 实际请求和凭据目标 |
| U1–U4、C1–C4 | A04、A05 | 按 kind/协议/模型的发送与用量账本、压缩边界、失败恢复和回执 |
| R1–R6、Q1–Q3 | A06、O02，质量及校准在 A07 | 同一决策从初判到最终链、加权四格、未知原因和四组留出集报告 |
| T1–T8 | B01、B02，在 B03 关闭 HTTP 全链路 | 两层授权、真实 VCS 固定目标、幂等/租约故障及恢复、收据与副作用数量 |
| S1–S3、E1–E3 | O01、O03 | 真实 tgrep、容量口径、同窗口 SQL/面板/Prometheus/OTLP 对账和失败处理 |
| M1–M2 | A09 | 来源、旧新摘要、模型数量、包/镜像资产、空缓存断网与持久缓存重启 |

## 最终贯通场景

用两个临时 workspace（一个继承、一个覆盖）、专用发布接收器、一次性数据库、已知 Git/SVN/P4 版本及受控模型端点。先让端点记录实际请求数、模型和受支持的协议字段，再开启服务。实时费用与模型质量使用限额内的实际服务另测。同一套输入保留到 A09，用最终镜像重跑。以下 F1–F6 各要求一份对账记录。

F3 表格保留原始验收场景。后续跳过 SVN 专项，其他 VCS 的固定取源和恢复按公网自然运行记录核对。通用的鉴权、队列、数据库恢复和发布去重继续使用受控测试验证。[公网运行观察](../../Plan.md#公网运行观察)

| 编号 | 从用户入口执行 | 必须能够独立核对的结果 |
| --- | --- | --- |
| F1 执行与兼容 | 从 CLI `review --dry-run`、Webhook/trigger、排程与自动批次、HTTP v1、Admin 和 IM 各提交已知变更。再运行可恢复的长任务及真插件子任务，检查无外部 Agent 的干净镜像。 | 每个入口均可按同一 v2 根 ID 核对 DAG、节点尝试、内置 session、固定源和请求账本。dry-run 外发 0，正式发布仅有预期收据。核验 P1–P5、G1–G3 及七种旧 CLI 配置的迁移记录。 |
| F2 选路和用量 | 同一留出集执行四组对照，再从外部请求触发一次普通审查及一次有 shadow 的审查。用易改档、单行权限和复杂无缺陷三类样本核对回判。 | 报告样本、未知结果、模型版本、缺陷命中、API 费用估价和时延。按 R6 核对覆盖、初派与延迟。比对 U4 发送 6 次、完成 5 次。Q1 用固定 1,000 条选路记录得 6%。默认阈值边界 C4 通过单测及真实会话核对。 |
| F3 身份、VCS 与恢复 | POST 后移动分支、模拟响应丢失，以相同 key 重放并 GET。评审中换 worker，排队时撤权，再覆盖发布收据未知。Git、P4、SVN 用各自的真实仓库。 | 比较原始 VCS 版本、HTTP 的 resolved_target、worker 实际 diff 和报告版本；已接受请求指向同一原始变更。已知收据重放数为 0；拒绝鉴权导致的取源与模型调用为 0。两个数据库均保有任务结束时的结果。 |
| F4 配置隔离 | 对 A02 字段矩阵经文件、控制台分别更改。两个 workspace 同时运行，新旧 generation 跨过一次发布；轮换搜索 key、导出 header 和触发 token，重启后清除覆盖。 | 核对每个实际生效值/来源和两类外部接收器的身份记录；旧任务业务配置固定，当前撤权生效，其他 workspace 不串用凭据；重启后可恢复，清除覆盖回到文件值。 |
| F5 指标与管理页 | 固定 UTC 窗口灌入 O01/O02 fixture，切换全局、两个 workspace、空窗口，进行真实 scrape 和 OTLP 推送。让一个接收端短暂拒绝，再轮换目的地址。 | 核对 S1 的 H/M、磁盘字节口径、Q1 的四格及两类分母。SQL、API、UI、两接收端使用相同单位/窗口；失败可见，正式评审、计费与本地查询继续。 |
| F6 发行与回滚 | A08 在隔离环境预演上版回滚和切回。A09 刷新、重建并以最终制品从空目录离线启动；阻断模型目录出网，模型服务使用允许的测试端点。 | 最终包/镜像内资产摘要等于刷新文件，能解析实际三条模型链。恢复历史数据和已有缓存成功，旧版回滚演练可追溯。保存最终基线发现数、镜像标识、全套报告及资源清理结果。 |

**HTTP 复验示例。** B03 完成后，在仓库根设置 `AICR_TEST_REVIEW_BASE` 为临时服务的受信 HTTPS 基址，`AICR_TEST_REVIEW_TOKEN` 为有 create/read 授权的合成身份。将 B02 创建的一次性 bare Git 仓库作为 `payments` 的单源，设置 `AICR_TEST_GIT_ORIGIN` 为其本地地址。该库放在本次的 `build/tmp/` 子目录中；预先让 `release/2.1` 指向提交 A，让 `fixture-next-tip` 指向有后续改动的提交 B。示例会在首次接受后将前一个引用从 A 移到 B，使用同一幂等键重放并轮询到任务结束。每轮使用独立 fixture，完成后按 F3 对照 run 和收据。

```powershell
$reviewBase = $env:AICR_TEST_REVIEW_BASE.TrimEnd('/')
$reviewUri = "$reviewBase/api/v1/workspaces/payments/reviews"
$reviewHeaders = @{ Authorization = "Bearer $env:AICR_TEST_REVIEW_TOKEN"; 'Idempotency-Key' = [guid]::NewGuid().ToString() }
$reviewBody = @{ target = @{ kind = 'branch'; name = 'release/2.1' } } | ConvertTo-Json
$postArgs = @{ Method = 'Post'; Uri = $reviewUri; Headers = $reviewHeaders; ContentType = 'application/json'; Body = $reviewBody }
$fixtureRoot = (Resolve-Path 'build/tmp').Path + [IO.Path]::DirectorySeparatorChar
$fixtureRepo = (Resolve-Path -LiteralPath $env:AICR_TEST_GIT_ORIGIN -ErrorAction Stop).Path
if (!$fixtureRepo.StartsWith($fixtureRoot, [StringComparison]::Ordinal)) { throw '需要本次临时 Git fixture' }
$isBare = git -C $fixtureRepo rev-parse --is-bare-repository
if ($LASTEXITCODE -ne 0 -or $isBare -ne 'true') { throw '需要临时 bare 仓库' }
$oldHead = git -C $fixtureRepo rev-parse --verify 'refs/heads/release/2.1^{commit}'
if ($LASTEXITCODE -ne 0) { throw 'fixture 缺少原始提交' }
$nextHead = git -C $fixtureRepo rev-parse --verify 'refs/heads/fixture-next-tip^{commit}'
if ($LASTEXITCODE -ne 0 -or $nextHead -eq $oldHead) { throw 'fixture 需要第二个不同的提交' }
$first = Invoke-RestMethod @postArgs -StatusCodeVariable firstStatus -ResponseHeadersVariable firstHeaders
if ($firstStatus -ne 202 -or !$first.request_id -or $first.resolved_target.head -ne $oldHead -or !$firstHeaders.Location) { throw '首次请求未固定到预期提交' }
git -C $fixtureRepo update-ref refs/heads/release/2.1 $nextHead $oldHead
if ($LASTEXITCODE -ne 0) { throw 'fixture 分支移动失败' }
$again = Invoke-RestMethod @postArgs -StatusCodeVariable replayStatus
if ($replayStatus -notin 200,202 -or $again.request_id -ne $first.request_id -or $again.resolved_target.head -ne $first.resolved_target.head) { throw '幂等重放改变了原请求' }
$pollPath = "/api/v1/workspaces/payments/reviews/$($first.request_id)"
$pollUri = [uri]::new([uri]$reviewBase, [string](@($firstHeaders.Location)[0]))
$expectedPollUri = ([uri]"$reviewBase$pollPath").AbsoluteUri
if ($pollUri.AbsoluteUri -cne $expectedPollUri) { throw 'Location 与已接受资源不匹配' }
$pollHeaders = @{ Authorization = $reviewHeaders.Authorization }
$deadline = [DateTimeOffset]::UtcNow.AddMinutes(5)
$replyHeaders = $firstHeaders
do {
  $parsedDelay = 1
  if ($replyHeaders['Retry-After']) { [void][int]::TryParse([string](@($replyHeaders['Retry-After'])[0]), [ref]$parsedDelay) }
  $delay = [Math]::Max(1, $parsedDelay)
  if ([DateTimeOffset]::UtcNow.AddSeconds($delay) -ge $deadline) { throw '轮询超时' }
  Start-Sleep -Seconds $delay
  $status = Invoke-RestMethod -Uri "$reviewBase$pollPath" -Headers $pollHeaders -TimeoutSec 10 -ResponseHeadersVariable replyHeaders
  if ($status.request_id -ne $first.request_id) { throw '查询返回其他请求' }
} while ($status.state -in 'queued','running','publishing')
if ($status.state -notin 'succeeded','skipped' -or $status.resolved_target.head -ne $first.resolved_target.head) { throw '任务状态或固定版本错误' }
```

## 最终证据清单

在 `build/logs/review-refactor/<candidate>/` 保存 `acceptance.json` 及每项的脱敏明细。candidate 可用本次唯一的制品标识。JSON 顶层字段为 candidate 和 cases 数组；每个验收 ID 占一项，包含该 ID 的所有子样本。总清单需覆盖前文列出的全部功能。每个主验收的 `features` 数组包含它负责的签收项，字段为 `id`、`status`、`check`（在同一证据文件中的测试名、行号或 JSON 路径）、`observed`（实测值）。标有“必验组合”的功能另填 `variants` 对象，键与手册相同，值含各组合的 `status` 和 `observed`。例如 providers 的 U1 记录逐 kind 填写授权类型、实际服务和工具往返结果，另在证据中附预设表逐行核对结果。真实服务或后端缺失时，对应子结果记 blocked/skipped，报告列出环境、期望与实际、跳过或失败原因。前面批次的原始证据可以引用；最终汇总注明适用版本，变更影响到的行为须在候选制品上复验。例如 `variants.sqlite` 填写对象 `{"status":"passed","observed":"重启后 GET 返回初次接受的 request_id"}`，对应故障注入的编号需能在主证据中定位。以下为一条**未执行**记录的格式。

```json
{
  "candidate": "example",
  "cases": [
    {"id":"Q1","status":"pending","command":"","exit_code":null,"observations":0,"evidence":"Q1.log",
     "features":[{"id":"route-rates","status":"pending","check":"Q1 加权四格","observed":""}]}
  ]
}
```

**清单完整性检查。** 在仓库根用 PowerShell 设置 `$env:AICR_ACCEPTANCE_DIR` 指向候选证据目录，然后运行下段。检查器从本手册读取功能与主验收对应关系，核对每个功能及必验组合的状态、实测值和主证据文件。每个报告中的具体业务断言由对应套件或测量程序验证。失败时按输出的编号补跑，保留失败的原始日志。

```powershell
$guidePath = (Resolve-Path -LiteralPath 'docs/ai/review-refactor-acceptance.md' -ErrorAction Stop).Path
$evidenceDir = (Resolve-Path -LiteralPath $env:AICR_ACCEPTANCE_DIR -ErrorAction Stop).Path
$reportFile = Join-Path $evidenceDir 'acceptance.json'
$report = Get-Content -Raw -LiteralPath $reportFile -ErrorAction Stop | ConvertFrom-Json -AsHashtable -ErrorAction Stop
$guide = Get-Content -Raw -LiteralPath $guidePath -ErrorAction Stop
$featurePattern = '(?m)^功能 \x60(?<id>[a-z][a-z0-9-]*)\x60 · 主验收 \x60(?<gate>[A-Z][1-9][0-9]*)\x60(?: · 必验组合 \x60(?<variants>[a-z0-9_ -]+)\x60)? · \[实施步骤\]'
$featureSpecs = [regex]::Matches($guide, $featurePattern)
$byFeature = @{}
foreach ($spec in $featureSpecs) {
  $featureId = $spec.Groups['id'].Value
  if ($byFeature.ContainsKey($featureId)) { throw "手册中功能重复 $featureId" }
  $byFeature[$featureId] = $spec
}
if (!$byFeature.Count) { throw '无法从手册读取功能清单' }
$groups = [ordered]@{ P=5; G=3; D=3; W=3; U=4; C=4; R=6; Q=3; T=8; S=3; E=3; M=2; F=6 }
$required = foreach ($group in $groups.Keys) { foreach ($i in 1..$groups[$group]) { "$group$i" } }
$problems = [Collections.Generic.List[string]]::new()
if ([string]::IsNullOrWhiteSpace($report.candidate)) { $problems.Add('缺少 candidate') }
foreach ($row in @($report.cases)) {
  if ($row.id -cnotin $required) { $problems.Add("未知编号 $($row.id)") }
}
foreach ($id in $required) {
  $rows = @($report.cases | Where-Object { $_.id -ceq $id })
  if ($rows.Count -ne 1) { $problems.Add("$id 条目数 $($rows.Count)"); continue }
  $row = $rows[0]
  $validExit = ($row.exit_code -is [long] -or $row.exit_code -is [int]) -and $row.exit_code -eq 0
  $hasObservations = ($row.observations -is [long] -or $row.observations -is [int]) -and $row.observations -ge 1
  if ($row.status -cne 'passed' -or !$validExit -or !$hasObservations -or [string]::IsNullOrWhiteSpace($row.command)) {
    $problems.Add("$id 未通过或缺少执行记录")
  }
  $name = [string]$row.evidence
  if ($name -notmatch '^[A-Za-z0-9_-]+\.(log|json|txt|md)$' -or $name -ieq 'acceptance.json' -or !(Test-Path -LiteralPath (Join-Path $evidenceDir $name) -PathType Leaf)) {
    $problems.Add("$id 缺少本目录的证据文件")
  } elseif ((Get-Item -LiteralPath (Join-Path $evidenceDir $name)).Length -eq 0) { $problems.Add("$id 证据为空") }
}
foreach ($spec in $featureSpecs) {
  $featureId = $spec.Groups['id'].Value
  $gate = $spec.Groups['gate'].Value
  $parents = @($report.cases | Where-Object { $_.id -ceq $gate })
  if ($parents.Count -ne 1) { $problems.Add("$featureId 缺少唯一主验收 $gate"); continue }
  $children = @($parents[0].features | Where-Object { $_.id -ceq $featureId })
  if ($children.Count -ne 1) { $problems.Add("$gate 缺少唯一功能结果 $featureId"); continue }
  $child = $children[0]
  if ($child.status -cne 'passed' -or [string]::IsNullOrWhiteSpace($child.check) -or [string]::IsNullOrWhiteSpace($child.observed)) {
    $problems.Add("$featureId 缺通过状态、证据位置或实测值")
  }
  foreach ($variant in ($spec.Groups['variants'].Value -split ' ' | Where-Object { $_ })) {
    if ($child.variants -isnot [Collections.IDictionary] -or !$child.variants.Contains($variant)) {
      $problems.Add("$featureId 缺组合 $variant"); continue
    }
    $result = $child.variants[$variant]
    if ($result.status -cne 'passed' -or [string]::IsNullOrWhiteSpace($result.observed)) { $problems.Add("$featureId/$variant 待验证") }
  }
}
foreach ($row in @($report.cases)) {
  if ($null -eq $row['features']) { continue }
  if ($row['features'] -isnot [Collections.IList]) {
    $problems.Add("$($row.id) 的 features 须为 JSON 数组"); continue
  }
  foreach ($child in $row['features']) {
    if (!$child.id -or !$byFeature.ContainsKey($child.id) -or $byFeature[$child.id].Groups['gate'].Value -cne $row.id) {
      $problems.Add("$($row.id) 包含未知或放错位置的功能 $($child.id)")
    }
  }
}
$implementationPath = Join-Path (Split-Path -Parent $guidePath) 'review-refactor-implementation.md'
$implementation = Get-Content -Raw -LiteralPath $implementationPath -ErrorAction Stop
$workItems = @([regex]::Matches($implementation, '(?m)^实施批次 .+对应签收 \[(?<id>[a-z][a-z0-9-]*)\]') | ForEach-Object { $_.Groups['id'].Value })
if (!$workItems.Count -or (Compare-Object ($workItems | Sort-Object) ($byFeature.Keys | Sort-Object) -CaseSensitive)) {
  $problems.Add('实施手册与验收手册的功能清单不一致')
}
if ($problems.Count) { throw ($problems -join [Environment]::NewLine) }
"$($report.candidate) 已收齐 $($required.Count) 项验收记录及 $($byFeature.Count) 项功能签收"
```

最终记录同时附上[基线门禁](AGENTS.repository-baseline.md#applicable-gates)实测结果。运行时代码按 lint、typecheck、带覆盖率测试、Markdown、构建、eval fixture 验证的顺序，另运行适用的浏览器、站点及服务门禁。若门禁失败或某项尚待真实服务验证，列出已通过的范围、具体差项和重跑命令；对应验收编号继续开放。
