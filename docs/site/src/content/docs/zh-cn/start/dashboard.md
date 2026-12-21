---
title: Dashboard 与日志
description: 启用管理后台 dashboard、导航它、读取 /metrics，并定位 run 日志与快照。
---

AICR 内置管理后台 dashboard（可观测性统计与配置管理）和 Prometheus metrics 端点。
dashboard 的可观测性部分覆盖基础统计；有外部时序系统时两者可以互补。本页在[快速上手](/zh-cn/start/quick-start/)的健康检查基础上，介绍如何启用管理员登录、导航 dashboard、读取 `/metrics`，以及定位 run 日志和快照。

## 启用管理员登录

dashboard 有独立于 webhook HMAC 和 trigger API key 的超级管理员登录。设置管理员环境变量即可启用：

```bash
# .env
AICR_ADMIN_USERNAME=admin
AICR_ADMIN_PASSWORD=<强密码>
# 或改用哈希（优先级更高）：
# AICR_ADMIN_PASSWORD_HASH=sha256:<hex>
```

对应 config（默认值已显示）：

```yaml
admin:
  username_env: AICR_ADMIN_USERNAME
  password_env: AICR_ADMIN_PASSWORD
  password_hash_env: AICR_ADMIN_PASSWORD_HASH   # 可选，优先级更高
  session_ttl_seconds: 86400                      # 字段单位是秒，不要用 minutes
```

:::note[用 `session_ttl_seconds`，不是 minutes]
session TTL 字段是 `session_ttl_seconds`（默认 `86400` = 24 小时）。`session_ttl_minutes` 字段会被静默忽略。密码比较使用固定长度 SHA-256 digest 和 `timingSafeEqual`；服务端永不打印或落盘密码原值。
:::

配置管理员认证后，AICR 按 `storage.database.kind` 初始化统计库：SQLite 使用
`storage.database.sqlite.path`（默认 `/app/data/aicr.sqlite`），PostgreSQL 使用
`storage.database.postgres.url_env` 指定的环境变量中的 URL。统计库初始化失败时，
只要独立配置库可用，Config API 仍可提供配置管理。

## 导航 dashboard

英文界面的浏览器标题和页面标题为 **AICodeReviewer Admin**。管理面板按浏览器的
语言偏好顺序选择第一个支持的语言，均不支持时使用英语。登录前后均可通过 **语言**
切换，选项保存在当前浏览器中。选择 **跟随浏览器** 可恢复自动选择。界面支持英语、
简体中文、繁体中文、日语、韩语、西班牙语、法语、德语和巴西葡萄牙语。配置字段
说明和服务端诊断可能以英文显示。

配置编辑器只显示在当前页面。
切换 Config 子页面会关闭未修改或只读面板；有未保存修改时，可放弃修改或取消切换。
切换顶层标签会隐藏编辑器并保留草稿。明文凭据使用密码输入框：不编辑即保留，输入
新值即替换，点击 **Clear stored value** 清除。搜索凭据条目可选择环境变量或明文值。

访问 `http://<aicr-host>:8080/dashboard`（或 `/`）。即使尚未配置管理员环境变量，该路由也会返回 dashboard 外壳并显示 setup-required 提示而不是 404；如果设置了 `path_prefix`，根路径会重定向到带前缀的入口。

登录后，dashboard 默认落在 **Overview** 标签，顶层包含以下标签：

- **Overview**——落地标签：总评审次数、成功/失败/跳过次数、发现问题的 run 次数、problem 总数、创建 issue 数、分析代码量、LLM 请求数、输入/输出/总 token、prompt 缓存命中率（含命中/未命中 token 拆分）、估算成本、平均 duration。时间窗口选择器切换 today / this week / this month / all（均按 UTC）。Recent activity 表格与 Runs 标签一样展示每条 run 的总 token、缓存命中/未命中拆分与命中率，外加分支、缩写 revision 与提交时间。
- **Live** 显示当前进程中正在执行的分析。卡片列出任务、工作区、固定版本、模型、阶段和耗时，并随内置 Agent 的请求收据更新 token、缓存、请求数和估算成本。任务结束或服务重启后条目消失。默认手动刷新，可设置每 5、15、30 或 60 秒刷新。
- **Projects**——按 project 聚合（`workspaceId + triggerName + repoRef`）：评审/成功/失败/跳过次数、problem 总数、创建 issue 数、变更文件数、增删行数、LLM 请求数、token、缓存命中 token 与命中率、成本、平均 duration。软删除的 project 在宽限期内仍可见，并用 `isActive` 标记。
- **Providers**——按 provider+model 聚合：请求数、输入/输出 token、缓存命中 token 与命中率、成本、重试/fallback/失败次数、平均延迟。
- **Routing quality**——按全局或工作区查看分层选路的策略计数、样本覆盖、估算误派率与后台对照作业费用。
- **Code search**——查看 tgrep 代码搜索快照命中率、查询结果、耗时、增量构建指标与缓存容量盘点。
- **自循环改进** 展示知识库配额、各状态的问题卡数和诊断作业积压。按库、状态、组件或关键词筛选，打开「详情」核对样本、原因、验证方法和处置记录。启用自循环改进且库中有保留的已导出任务时，可标记已解决、因证据不足关闭或撤下问题卡。停用时仍可查看已保存的报告。
- **Runs**——保留范围内的运行记录，每页从服务端取 20 条，用 Prev/Next 翻页。每行展示真实 token 用量：总 token、命中/未命中输入拆分与命中率；run 未上报可解析 usage 时显示 `—`。Revision 列展示分支、缩写 revision，以及 VCS adapter 解析成功时的提交时间。
- **Events**——保留范围内的 webhook/trigger 事件，每页从服务端取 20 条。每行展示接收时刻的处理决定：`executed`（已接受执行）、`queued`/`duplicate`（auto-commit 回执）、`deferred`（执行窗口延期，含计划恢复时刻）、`deduplicated`（合并进待重审）、`ignored`（label 忽略、不支持的事件、仓库未配置）或 `rejected`（签名无效、payload 非法、触发器未配置），以及原因和细节（命中的 label、回执 id 等）。

- **Config**——数据库配置、字段来源、路由预览与版本历史。启用
  `config_sources.database.enabled` 后可使用配置管理。

Events 将 `queued` 显示为 **queued at receipt**（接收时已入队），`executed` 显示为
**execution accepted**（已接受执行），`deferred` 显示为 **deferred at receipt**
（接收时延期），均使用中性色徽标。API 保留原始决定值；批次完成后，接收记录仍可能是
`queued`，执行过程不会更新这项接收决定。Queue 展示当前批次状态，Live 展示活动分析快照。
管理端批次 API 在发布待完成时提供逐渠道 `publications` 回执。有效载荷恢复会跳过分析与已确认
渠道，保留原模型用量与费用；部分或结果不确定的写入在重试时可能重复。旧版无载荷或超限
检查点会整体重放，损坏的恢复数据会停止执行。回执 `attempts` 统计执行器尝试次数，不是
HTTP 请求数；完成后的检查点只保留本地记账结果。
比较当前任务数量前，先刷新 Live 或开启自动刷新。
评审结果写入后才会出现在 Recent Runs。若长期没有新记录，应检查所配置 auto-commit
存储中的 receipt 成员、batch 和 stream 状态，包括执行时段和重试时间。无法读取的固定
配置快照可能阻止 receipt 展开。健康检查或旧的接收决定本身不能证明队列正在推进。

用量按完整 review run 聚合，包括首次模型调用、上下文/格式修复调用以及最终直连 LLM 兜底。
对 Kilo 而言，每个 `step_finish` 模型回合计为一次请求。本地 prompt 大小估算单独保存，只有拿不到
真实 usage 时才作为参考显示，绝不会混入 provider token 总数。

使用持久 SQLite 或 PostgreSQL 时，内置 Agent 还会按工作区和评审 run 将逐请求收据存入业务库。
上游拒绝或流中断时，用量可以是未知。已预占但在发送前取消的请求会记为未发送。
收据按 Recent Runs 的保留时长清理。面板继续使用上述已完成评审的汇总数据。

缓存命中 token 已含在输入总量内：命中率 = `命中 token / 输入 token`，未命中输入 =
`输入 - 命中 - 缓存写入` token。provider 尚未上报非零输入的 usage 时命中率显示 `—`。

Projects 和 Providers 标签各自调用带时间窗口的 API
（`GET /api/admin/stats/projects?since=` 和 `.../providers?since=`）。Runs 标签通过
`GET /api/admin/runs?limit=20&page=1` 服务端分页，Events 和 Queue 使用相同分页规则。
Recent Runs / Events 默认各保留最近 2000 条，Queue 保留最近 1000 条终态批次，
最长均为 6 个日历月。数量和时长分别通过
[`storage.retention`](/zh-cn/configuration/storage/#storageretention) 配置；
清理保留汇总统计，并保护 Queue 中的活动和待重试任务。Live 标签轮询
`GET /api/admin/runs/live`，读取当前进程的内存注册表。已结束的 run 可在 Recent Runs
的保留范围内查询。dashboard 以实时聚合为真源。

内置 Agent 正在分析时，可在 Live 选择 **Send input**，发送下一回合的纠偏消息，
或把追问排在当前工作之后。投递未确认时，可重试同一条消息来查询原请求。该操作绑定页面显示的执行实例。

分支随 webhook 事件携带，实际分析的 head revision 和 VCS 类型来自 adapter 解析的范围和类型。
提交时间由 VCS adapter 在 scoped fetch 后尽力解析（`git log` / `svn log` / `p4 describe`）：
Git 取 committer date，SVN 取 `svn:date`，P4 仅对 submitted changelist 展示提交时间。
时间按浏览器本地时区显示。无法解析的提交时间显示 `—`；旧记录或未知 VCS 类型保留完整
revision，不按字符串形状猜测 hash 格式。

## 管理配置

Config 编辑器的 JavaScript 在首次打开时加载，各配置页分别请求自己的记录、字段值与
引用选项。供应商预设、内置模板、内置 Prompt 和周计划模块在对应页面需要时加载；通用
表单模块与导航 schema 共享。整页读取的 revision 与文件摘要一致后才更新缓存，遇到
修订变化自动整页重试一次。加载失败可点击 **Retry**，切页后忽略上一页的迟到响应。
新修订清理未修改的表单会话，未保存草稿保留原始冲突基线。

在 **Config** 中编辑 provider、模型组、trigger、channel、路由、workspace 和全局设置。
文件定义的记录通过 **View** 查看，**Copy as new database config** 需要填写不同的名称。数据库配置补充文件的
显式配置。同名 shadowed 数据库记录可以删除；要改变有效值需修改其文件来源。
`agent`、`review`、`queue.workers|rate_limit|retry|dead_letter` 前缀例外：数据库值
优先于文件值，对应页面（Agent、Review、Queue）保持可编辑，并可用
**Reset database overrides** 清除数据库覆盖、回落到文件或默认值。

对于文件定义的 workspace，打开 **Workspaces → View → Workspace compaction
overrides**，可为该 workspace 保存 `auto`、`threshold_percent`（1–100）、内置 Agent 的 `trigger_tokens` 或
`prune`。面板显示生效值和文件值。**Clear override** 恢复文件值或继承值。
仓库绑定、工作路径和沙箱设置继续由文件配置。

在 **Review → Review routing** 设置全局分层选路。文件定义的工作区可通过
**Workspaces → View → Workspace review routing** 覆盖分类、简单和复杂模型组及启用开关。
管理员重试自动提交批次时沿用原 run ID，并使用当前配置。配置换代后会重新分类，
上次因预算耗尽而失败的批次也可以在重试时再次分类。
先保存必需的分类组和简单组，再启用。清除工作区覆盖后恢复该字段的文件值或上层继承值。
启用分层选路后默认开启质量评估。`review.routing.evaluation.sample_rate` 控制两档的主评估抽样，默认 `1`（100%），可用 `simple_shadow_rate` 单独覆盖简单档。抽样在派发前记录。内置 Agent 在已抽中的初派复杂档评审响应中附带内部回判。打开 **Routing quality**，按全局或工作区查看样本覆盖、疑似误派率和抽样区间。样本覆盖不足或有效样本数低于设置时，页面省略总体点估计，并展示两档有效样本量与门槛、未知原因及仅基于已判样本的分歧率。区间明确标为抽样与部分识别区间；未知结果会展宽区间，不会被静默丢弃。设置 `shadow_daily_budget_usd` 和抽样概率后，固定版本 Git Webhook 及 Git、SVN 或 Perforce 的机器 API 正式评审可执行后台对照。页面列出两个对照方向各自的完成数和已记费用，正式报告独立发布。选路导出家族包含窗口内的作业数量和以百万分之一美元计的已知费用。

同一页面按保存的策略名称统计评审选路和已接收的 v2 任务，抽样关闭时仍显示这些计数。可在配置文件或工作区的 **Workspace review routing** 面板设置 `review.routing.strategy_name` 和 `review.routing.orchestration.strategy_name`。
采样评审即使没有发现问题，也会在终态附上内部回判。宿主从终态工具调用或其结构化文本回退读取回判。缺填或非法回判计为未知，评审照常发布。

**分类输入不完整的决策**统计因无法取得完整分类输入而直接进入复杂档的决策。同一条决策可记入多个原因，例如文件数超限（`file_limit`）、输入预算不足（`input_budget`）或变更块截断（`incomplete_hunk`）。未保存原因的历史决策显示为 `unrecorded`。关闭评估抽样后仍可查询这些计数。

选路质量和代码搜索面板从部署配置的业务库读取记录。未接入 Prometheus 或 OTLP 时，仍可查询已有时间窗。代码搜索另提供当前服务进程的实时视图。

两页默认打开最近 24 小时的**趋势**。可选择工作区、时间范围、指标组和粒度。悬停可查看所处时间段及样本数，也可用方向键浏览，按 Enter 查看明细。点击**放大到此时间段**后，曲线与摘要都使用该时段。摘要显示整个所选窗口的统计。

选路曲线在有足够信息时显示区间。样本覆盖不足的时间段会在估计误派率曲线上留空，可切换至小时或日粒度，查看更大的样本是否支持估计。回判未知原因和分类输入不完整原因可分别查看。

历史窗口复用完整的 UTC 小时桶，近期窗口的边缘可复用完整分钟桶，不足整桶的部分读取原始记录。迟到回判和参考作业费用归入原决策窗口。小时汇总按 `observability.review_metrics.retention_days` 保留，分钟桶保留 48 小时。

**候选复核**使用工作区独立预算 `review.routing.evaluation.candidate_daily_budget_usd`，默认为零。启用前开启评估，将持久化存储迁移到 `037_candidate_shadow`，在所有副本配置相同的 `AICR_CONFIG_SECRETS_KEY`，使用数字预算时还需设置模型价格和 token 上限。对符合条件的 GitHub、Gitea PR Webhook，服务从固定补丁中选取一条候选独立复核。工作进程在结算或过期处理时清除加密输入。结论不改变正式评论，也不计入选路统计。将预算归零可停用。

**数据完整性专项检查**在主审没有发现时也能运行。将存储迁移到 `039_specialist_shadow`，沿用上文的密钥、评估和模型定价要求。为工作区单独设置正数 `review.routing.evaluation.specialist_daily_budget_usd`，候选复核预算可以保持为零。在「附加数据路径」中每行填写一个仓库相对文件或目录，如 `db/ledger`，上层配置的路径仍然生效。

留空 `specialist_timeout_seconds` 和 `specialist_max_attempts` 即继承主审生效的超时和提供方、LLM 或队列的尝试上限。次数包含首次请求。发现和核验各自拥有一个超时窗口，重试和退避共用该窗口。工作区按每个角色的两个阶段及最大尝试次数预留费用。

在最近运行展开专项详情。排队时长从入队到首个请求登记，发送前时长从本次尝试开始计算。响应头、首字节、总耗时都从发送起算，不能相加。↻ 标记重试。推理 Token 可能已计入输出。缺少回执显示为横线。渠道交付独立显示，主审完成后仍可能有渠道发布失败。GitHub 403 只按明确的限流、重试或权限信号分类，缺证据保留未知。

自循环将证据不足关闭后的新样本、已验证范围内复发和未分类复开分开。成功恢复的宿主取消单独计数。高请求量按单次执行判定，避免把多轮恢复累计归入单轮。

**独立 AI 盲审**为可选功能。迁移到 `050_blind_audit`，开启评估和 `blind_audit_enabled`，将 `blind_audit_daily_budget_usd` 设为正数。沿用持久化存储、密钥和配置价格及 token 上限的模型。`blind_audit_sample_rate` 范围 0–1，默认 0.1。可将 `blind_audit_model_chain` 设为已有模型组名。留空时继承主审经过路由和升级后最终使用的模型链。每次只请求一次链首模型，只传编号补丁行，不切换模型重试。样本中可查看使用的模型链和模型。已完成的零发现评审也可入样。跳过试运行、敏感输入、版本未固定、补丁或行数据超过 64 KiB 的样本。

在「评审抽检」看入样、完成和未知数量，以及可核算费用和费用未知的任务数。零发现和已分配专项两组单列各自的入样数与总数。新位置按文件序号和行号显示，可能与原问题同源。人工复核自愿，精确率和召回率只计人工抽检。盲审不发布评论，不回填历史评审。

符合条件的 GitHub、Gitea PR 使用内置评审时，迁移或破坏性数据操作会并行触发迁移和恢复检查，事务或附加数据路径会触发恢复检查。每个入选角色最多追加一次独立核验。结果只供内部对照，不改变正式评论。将预算归零可停用新调用。

同一 PR 和基线下连续三个不同版本出现唯一匹配时，质量页提示复查设计。它不会改写人工标注或关闭问题。

使用 `serve --trusted-ci <file>` 时，质量页按运行统计已上报的检查通过、失败、等待或跳过以及不可用。每条记录包含 `workspace`、`trigger`、`provider`、`repository`、`base`、`head`、`source`（固定为 `host-ci`）、`attempt`、`issuedAt`（含时区）和 `checks`。单个文件为 JSON 数组，最多 256 条、256 KiB。检查项的 `kind` 可为 `build`、`test`、`static_analysis`，`outcome` 可为 `passed`、`failed`、`pending`、`skipped`。每个目标只保留最新一次尝试，每类只列一次。超过 15 分钟、未来时间、跨仓库或版本不符的结果不可用。专项结果不完整时请复查覆盖范围。

可选的 `specialist_extended` 在迁移和恢复之外按风险选择权限、部署、内存安全、并发、兼容性、配置或性能检查，默认每批最多 4 个角色，可将 `specialist_max_roles` 设为 1–9。内存安全角色关注 C/C++ 的存储和视图、Rust 裸指针和 Go 的 `unsafe` 操作。它只核对补丁中的生命周期、指针、范围和初始化证据，结果仅供影子评估。预算为零时不发起请求。

专项检查和候选复核各自支持将预算设为 `unlimited`，允许调用未定价模型，不设每日费用上限。请求数、超时和供应商配额仍生效。

在**概览**中，可从最近 20 次运行中筛出失败和超时的任务、有问题的任务，或按 Token 用量降序查看。时间选择器只影响汇总卡片。跳过总数下方单列零发现而未发布的评审数，失败和超时分别显示，同时列出已记录的平均运行时长。**代码搜索**分别显示复用快照和查询找到结果的比例。即使命中快照，查询也可能返回空结果。

最近诊断任务在刷新或筛选后保留展开状态。最近活动支持按工作区、模型筛选。点击指标查看失败、Token 或请求数较高的任务。超过 64 次的占比只统计有用量记录的运行，供排查用。自循环卡片覆盖所有问题库。抽检入口会标明工作区，点击可直接查看对应样本。专项触发率的分母为筛选后的全部运行，执行率为有请求回执的已分配角色数除以已分配角色数。展开详情查看有效检查、不同候选、重复候选、复核结果、失败原因（如输出被截断、JSON/结构无效、超时或 HTTP 状态码）、预算不足和未覆盖角色。耗时为整批专项检查及复核耗时，请求数和 Token 总量包含复核并附输入/输出拆分，缺少用量时显示未知。

迁移至 `047_specialist_assignments` 后，**最近活动**和**最近运行**按任务显示专项 Agent。角色先显示为「已分配」，收到完成回执后移至「模型请求已完成」。仍需核对检查结果是否有效。横线表示没有保留可展示的角色记录。

**用户反馈误判率**统计当前报告中收到明确误判反馈的问题数占全部问题数的比例。每个报告版本中的同一问题只计一次。未回复按未报误判计算，不等于确认缺陷。相反意见会另标争议。撤回或撤权后刷新即可重算。模型推测和人工裁决不改变此项统计。

抽检页自动汇总评审、零发现、报告发现和专项触发数量。需要抽检时展开「已抽检任务」。未抽检的运行无需处理。失败和超时单独列出，展开可区分执行超时、Agent 异常退出、重启中断和其他失败。30 天视图同时显示所列记录中最近 7 天的数量。推送、P4/SVN 提交、PR/MR、批量、手动、定时、IM 和 API 等所有服务端评审均可触发专项检查。需要有固定版本的补丁、匹配的风险和已开启的预算。试运行不触发，大补丁可能只覆盖部分风险块。

此页的用户误判率按有回复入口和发布回执的问题统计。同一运行的同一问题在多个渠道只算一次。用户未回复按未误判统计，不增加人工确认数。

打开**评审质量**后，想知道报告里哪些问题属实，选「核对报告中的问题」。想查漏报，选「评审抽检」。没有可用反馈工作区时，页面先打开抽检。点击分类旁的数字筛选明细，顶部指标仍按整个样本计算。例如报告里有 3 条真实缺陷、1 条误报，检查变更又发现 2 条漏报，依次填 3、1、2。样本召回率为 60%，误报占比为 25%。

**评审抽检**位于「评审质量」。迁移至 `046_review_run_audits` 后，已启用评估的工作区可抽检最近 30 天内最新 100 条保留的已评审任务。零发现时系统可能跳过发布。除成功任务外，发现数为零且跳过原因是 `lgtm` 或 `no_problems_suppressed` 的运行也可抽检。无变更等其他跳过任务不参与抽检。逐项对照变更和报告，填写确认缺陷、误报、核实漏报数，每个缺陷只计一次。允许更正或撤回，无需开通反馈渠道。样本召回率为确认数除以确认数与漏报数之和。误报占比为误报数除以确认数与误报数之和。分母为空时显示破折号。两项指标仅代表已抽检任务。

在这批样本内可按模型及近 7 天、30 天筛选。抽检准确率用确认数除以确认数与误报数之和，漏报率用漏报数除以确认数与漏报数之和。建议同时抽查零发现和触发专项的高风险任务。失败和超时另列最近 20 条。抽检不足 10 次或任一分母不足 10 时提示样本较少，超过此数仍要注意抽样偏差。导出每日计数及覆盖情况，另记版本，按相同范围、模型和抽样方法对比。后续修复、CI 和专项复核可提示排查方向，只有人工裁决影响这些比率。

迁移至 `048_search_delivery` 后，**代码搜索**区分首次匹配、补查找回和截断。引用率以已追踪的命中为分母，要求随后由宿主读取对应行，最终报告再引用同一版本的该行。即使命中也需核对缺陷。搜索 Token 只估算返回文本，模型用量及目录估价另计。缺少测量值的旧记录不进入这些新指标的分母。

嵌入式宿主可以用 `trustedReviewChecks` 提供固定版本的 CI 状态。可选的 `candidate_context_enabled` 允许复核者使用主审已读且明确引用的行，最多 64 行和 8 KiB。两项配置默认关闭。

**核对报告中的问题**需要迁移到 `045_review_issue_closures`。选择已启用反馈的工作区，可按 PR、近 7、30 或 90 天筛选。页面最多显示最新 100 份可定位的已确认报告。每次问题出现独立计数。展开每日趋势查看报告日期对应的样本分母。空分母显示横线。所列影子作业仅涵盖仍能关联的候选和专项检查。

在 **发布类型** 一栏标注新报问题或跨渠道镜像。对比两轮时，先选较早的短码，再选较晚的短码。也可点击移行或改写提示。核对同一 PR 的两个不同提交后，保存 **同一缺陷**，再标注无新证据的重复报告、修复后复发或摘要保留。只有确认中间修复和再次引入时才标为复发。撤销关联会使依赖它的标注失效。标注不会修改公开报告。

先查看发布标注覆盖率。跨轮重复率的分母为已标注的新报、重复和复发次数之和，分子只计无新证据的重复报告。同一提交可以有多份报告。缺少快照的报告单列。

点击 **导出汇总** 下载 `review-quality.json`。服务端按上次应用的工作区、PR 和天数重新计算，忽略页码和本地状态筛选。文件包含跨轮统计、UTC 日统计、截断标志、过期裁决数和分列的候选与专项费用。费用未知单列。文件省略工作区、PR、账号、短码和原文。

对照反馈与模型建议，分别判定缺陷和修复建议，保存或撤销。两轮对比可以记录同一问题或不同问题。若证据变化，请刷新并重新核对。撤回反馈和撤销裁决会重新计算原报告日的统计，不会修改已发布评论。

可设 `review.routing.evaluation.enabled: false` 关闭评估。关闭期间记录的决策仍计入策略使用量，历史质量样本不会补录。
`storage.retention.recent_runs.max_age_months` 控制选路决策和关联影子作业的保留期。
领取中的分类、未到期的待处理影子作业和计入当日影子预算的记录继续保留。

工作区选路面板可覆盖每日影子预算及影子作业的并发上限。

打开 **Code search** 可查看快照命中率、miss 率、查询结果、耗时与计划覆盖。选择时间窗口并按需输入 workspace ID，可读取业务数据库中的活动记录，并查看该范围内当前缓存容量、未完成和过期的盘点数。展开 **Hourly cache inventory** 可查看每小时容量、完整采样的根数和最新样本未完成的根数。选择 **This server process** 可查看最近一次本地缓存盘点。容量以逻辑字节计，同一缓存根内的硬链接只算一次。通过 **Config → Review → Code search index** 设置 `observability.review_metrics.retention_days` 和 `observability.review_metrics.query_plan_sample_rate`，分别控制活动及容量历史保留期和查询诊断采样，默认 30 天及关闭采样。

在指标选择器中选**每小时缓存盘点**，可查看容量、就绪快照及已盘点根数的曲线。缺少完整盘点的小时会留空。使用更粗粒度时，每个点取该时段最近一次有完整样本的小时，可在明细中核对具体时间。

增量构建覆盖率和成功率同时展示分子与分母。回退率与成功率使用相同分母，分子包括成功和失败的全量回退。关闭查询计划采样后，仍记录快照校验、
运行时索引警告及隔离次数。

按仓库比较全量对照、自适应全量与增量更新。前两项都是计划内全量构建，共用一组耗时分桶，均不计入失败回退。精确快照命中和首次构建不参与策略比较。

增量更新和全量对照各积累至少两次后，如果最快的增量仍比全量中位数耗时多 5% 以上，优先全量。样本数为偶数时，这一步取中间两个全量耗时中的较大值。否则继续收集每种方式最近 8 次样本。增量 p50 至少降低 10% 且 p95 不升高时才优先增量。连续采用同一方式 7 次后，再试一次另一种方式。

跨版本增量索引默认开启，设置 `search.tgrep.incremental: false` 并重启可关闭。「代码搜索」分别展示精确快照命中率和跨版本索引指标。增量覆盖率为增量发布数除以请求该策略的构建数。增量成功率为增量发布数除以增量发布与全量回退总数，包含回退失败。初次构建和增量发布分别展示 p50、p95 桶上界。

迁移到 `049_search_expiry` 后，TTL 过期未命中率为因过期未命中的查找次数除以已记录归因的查找次数。库存过期率为采样时过期快照数除以就绪快照数。数据不足显示不可用。租约能保留已过期快照，按保留策略清理的数量单列。

评估仓库是否适合保持开启时，可运行 `node packages/server/scripts/evaluate-tgrep-strategy.mjs --repository /path/to/repository --output /path/to/knowledge/evaluations/tgrep/repository-a.json --pairs 8`。该评估器在隔离缓存目录中，对相同两个 revision 和查询交错比较全量与增量准备流程，不调用模型、不发布评审、不修改现有缓存。其他仓库用 `--query` 和 `--query-expect` 指定固定检索文本。报告只包含哈希、revision、条目与字节数、耗时、回退和查询一致性。新版离线报告按仓库、构建、工具、环境和策略筛选，再按摘要去重。单次评审不会引用目录里的历史报告。只有结果一致、每仓库至少 8 对样本、无回退、增量 p50 至少快 10% 且 p95 不回退时才给出候选开启建议。查询结果不一致或 p50 慢 5% 以上会建议关闭，其余情况为证据不足。报告仅用于诊断，不会自动修改配置。

共享物理缓存的服务副本需要使用同一业务数据库和 namespace。清理保留有活跃评审租约的快照。进程视图的活跃租约数只统计当前进程。

在 **Config → Review → Metrics export** 选择指标族并配置 Prometheus 或 OTLP/HTTP Protobuf 接收地址。通过 **Metrics export status** 查看最近成功推送，或向当前接收地址发送一个诊断 gauge 测试连接。启用后，`/metrics` 提供全局共享指标。需要工作区标签时，从经过管理鉴权的 `/api/admin/metrics/review` 抓取允许名单内的工作区。每个 namespace 的共享 gauge 使用单一抓取目标。

打开 **Workspaces → View → Workspace web search overrides**，可设置搜索开关、
provider 顺序、排除列表或超时。为列表中的 provider 配置凭据时，选择
**Use environment variable** 可使用部署已授权的环境变量，选择 **Set new key** 可写入
新密钥。面板对保存的密钥显示掩码。**Clear search key override** 恢复该 provider
在文件中设置或从上层继承的凭据。选择 `searxng` 后可编辑端点和过滤项。数据库配置使用
格式 4 时，可在此面板或部署 YAML 设置 SearXNG 端点和凭据。改为不同的端点或清除覆盖会删除该覆盖层保存的
SearXNG 凭据；保存与继承值相同的端点只会固定目的地，不会删除凭据。新端点需要鉴权时，请设置它自己的凭据。
清除后可能恢复文件或上层继承的凭据。在 Bearer 和 Basic 之间切换时，会移除该层的另一种认证凭据。

在 **Advanced → Machine review API** 管理全局机器凭据，在 **Workspaces → View → Workspace review API credentials**
管理单个工作区的凭据。保留 token ID 即可保留已遮罩的密钥。工作区记录需要 `id`、`principal`、
`scopes`，以及 `secret_env` 或 `secret`。全局记录还需要 `workspaces`。新录入的字面值使用
`{"secret":{"value":"…"}}`，配置数据库会封存。启用 API 需要持久 SQLite 或 PostgreSQL 业务库。
保存 `[]` 可清空该范围的令牌列表，刷新后表单仍显示空列表。
服务写入固定 VCS 目标并排队后才接受请求。持久派发不可用时返回 503。
使用内置 Agent 处理 API 评审时，在共享业务库的 worker 上设置 `AICR_CONFIG_SECRETS_KEY`，
接替的 worker 即可从补审前的加密检查点继续。轮换密钥时，活动评审还未结束前，
将旧密钥保留在 `AICR_CONFIG_SECRETS_KEY_PREVIOUS`。
同一密钥也用于加密留存满足体积上限的 Git 制品，以供接替的 worker 恢复。
较大的仓库继续通过 Git 来源提供的固定对象 ID 执行评审。

Queue 的预留字段（`workers.lock_ttl_seconds`、`dead_letter.*`）没有运行时消费者，
仍保持只读。重置也会丢弃当前页未保存的编辑；revision 冲突时展示最新数据库值再重试。
Queue 的预留字段（`workers.lock_ttl_seconds`、`dead_letter.*`）没有运行时消费者，
仍保持只读。重置也会丢弃当前页未保存的编辑；revision 冲突时展示最新数据库值再重试。
凭据控件只接受已授权的环境变量名。历史值被脱敏时，保存前需要替换或清除占位符。

**Templates** 和 **Prompts** 页管理命名模板（`outputs.templates`）与 system prompt
（`prompts.system`）文档：markdown 正文即运行时内容，可选 frontmatter 仅作界面元数据。
页面下方列出只读的内置资产（各 channel kind 的内置 problem/summary 模板与内置基底
prompt），点击 **Copy as new database config** 以正文为草稿新建数据库配置。
channel 的 `templates.{problem,summary}` 和 workspace 的
`prompt.system_prompt`/`prompt.extra_system_prompt` 通过下拉引用这些名称。
文档文本原样保存和读取，包括 URL 片段、凭据格式示例及以 `_env` 结尾的名称。
预览和版本历史包含这些实体。删除或禁用被引用的文档前需清除引用，
也可把引用清理和文档删除放入同一次暂存发布。
文档文本原样保存和读取，包括 URL 片段、凭据格式示例及以 `_env` 结尾的名称。
预览和版本历史包含这些实体。删除或禁用被引用的文档前需清除引用，
也可把引用清理和文档删除放入同一次暂存发布。

新建 provider 时可从 **Platform preset** 选择国内常见平台（Kimi For Coding、Kimi
开放平台、智谱、Z.AI、阿里云百炼、腾讯云、DeepSeek），一键预填端点、协议
（OpenAI 兼容或 Anthropic 兼容）和目录映射；预设只预填草稿，保存前仍可修改。
各平台端点与套餐注意事项见
[LLM 提供方与模型](/zh-cn/configuration/llm/#平台预设管理页面)。

单条记录使用 **Save**，全局设置使用 **Save page changes**。关联修改可在各页面分别
点击 **Stage changes** 或 **Stage page changes**，最后点击 **Publish staged changes**。
例如先暂存 provider，再在新模型组中选择它，一次发布两者。暂存修改共享同一 revision，
只保存在浏览器内存，刷新页面会丢弃。

重新打开已暂存的记录或页面可继续编辑草稿。再次暂存会保留前面的修改；把字段恢复为
已发布值会撤回该字段的修改。**Discard staged changes** 同时清除对应编辑器草稿。

Routing 的 **Preview** 包含已暂存修改且不发布；打开的编辑需先暂存。
Workspace 路径补全以 `{{` 开始，插入 `segment` 表达式，为可空变量添加 `default`；
发布前请选择适合的兜底值。周计划可设置多个星期和时间窗口。

保存成功后显示 revision。冲突保留草稿，提供差异比较后再决定是否重试。
响应丢失时先检查操作状态，**Resubmit** 重试原请求。
**Stored, activation pending** 表示已持久化但尚未激活，确认该状态后再提交其他编辑。
**Versions → Restore** 创建新 revision，继续执行文件锁与引用校验。
新接收的任务使用已发布版本，已接收的任务保留原配置。

## 管理 API

提交事件的 **not before** 表示首次接收延迟和执行窗口共同决定的最早可执行时间，
已有任务仍可能让实际开始时间更晚。

除 `/login` 外所有端点都需要 `Authorization: Bearer <token>`。

| 端点 | 用途 |
| --- | --- |
| `POST /api/admin/login` | 校验用户名/密码，返回 session token + 过期时间 |
| `POST /api/admin/logout` | 撤销 session token |
| `GET /api/admin/stats` | overview + today/this-week/this-month 窗口、projects、providers、最近 run |
| `GET /api/admin/stats/projects?since=` | 按 project 聚合 |
| `GET /api/admin/stats/providers?since=` | 按 provider+model 聚合 |
| `GET /api/admin/runs?limit=&page=` | 保留的 run 列表（limit 1..100、page 从 1 开始），含 token 用量、缓存拆分与 VCS stamp；带 page 返回 `{items,page,hasMore}`，否则返回数组 |
| `GET /api/admin/runs/live` | 进程内注册表中正在执行的分析：phase、开始时间、累计 token/请求数/成本 |
| `GET /api/admin/events?limit=&page=` | 相同分页规则的事件日志，含接收时刻的处理决定与原因 |
| `GET /api/admin/quality` | 列举工作区，按 `workspace`、`days`、`pull` 查询。两轮比较还需 `previous` 和 `current`。导出汇总用 `format=summary`，不能同时比较。 |
| `POST /api/admin/quality` | 按预期版本和操作 ID 保存或撤销人工裁决。冲突返回 409。 |
| `GET /api/admin/improvement/reports` | 查询自循环改进问题报告列表、知识库容量配额、诊断作业健康汇总与最近诊断作业；支持 `library`/`workspace`/`status`/`component`/`q`/`sort`/`page`/`limit` 筛选 |
| `GET /api/admin/improvement/libraries/:libraryId/issues/:issueId` | 查询单张问题卡的完整观测样本、分析、补充说明、解决/复开记录与可用导出参考任务 |
| `GET /api/admin/config` | 配置外壳：head、fileDigest、来源信息与各集合记录数 |
| `GET /api/admin/config/collections/:kind` | 单集合记录，按 `limit`/`offset` 分页 |
| `GET /api/admin/config/fields`、`/globals` | 按页面/前缀的字段值与 globals 子树；脱敏保留完整路径的规则 |
| `GET /api/admin/config/builtin-assets?kind=templates\|prompts`、`/provider-presets` | 单页内置文档或供应商预设 |
| `GET /api/admin/config/schema`、`/options/:source` | 表单描述和动态选项 |
| `POST /api/admin/config/changesets` | 携带 `baseRevision`、`operationId`、`operations` 原子发布 |
| `POST /api/admin/config/preview-route` | 只读事件预览；可选草稿携带 `baseRevision` 和 `operations` |
| `POST /api/admin/config/validate` | 无副作用的 changeset 校验；返回脱敏后的预览报告，不写入 |
| `GET /api/admin/config/revisions/:revision` | 单个 revision 的文档及其审计条目 |
| `POST /api/admin/config/revisions/:revision/restore` | 以旧版本为准发布新 revision；需要 `baseRevision` 和 `operationId`，保留文件锁与引用校验 |
| `GET /api/admin/config/operations/:id`、`/revisions`、`/status` | 操作恢复、版本历史和激活状态 |

### 查询旧顺序任务

通过 `GET /api/admin/review-long-tasks/{task_id}?workspace_id=…` 查询历史任务及收据。
用原操作 ID 重发原请求，可以取回已有收据。旧入口收到新请求时返回 `410 use_v2`。

## v2 长任务

启用 `review.routing.orchestration` 可试用 v2 长任务。
`POST /api/admin/review-long-tasks/v2` 沿用现有长任务的标识、期限和预算字段，并用
`acceptance: [{id, criterion}]` 代替 `steps`。
默认 `shadow` 模式保存版本化计划，状态为 `planned`。
`mode: execute` 允许就绪节点并行读取固定版本，结果保存在 Admin 收据。
从 `/api/admin/review-long-tasks/v2/{task_id}` 带 `workspace_id` 查询，添加 `/cancel` 后缀可取消。
任务结果含 `planning_strategy`，每版模型生成的计划含 `planner_model_chain`。
启用记忆提取后，即使任务执行达到并发上限，已完成任务的记忆也会继续提取。

工作区启用 v2 且 `review.routing.orchestration.mode: execute` 时，新的机器 API 和 IM 命令评审进入固定的 v2 评审节点，使用内置 Agent。查询时使用原机器或 IM 请求 ID。
此时向旧顺序长任务接口提交新任务会返回 HTTP 410 和 `use_v2`。已接收的顺序任务仍可重放、查询和取消。

在全局配置中同时设置 `agent.improvement_loop.model_chain` 和
`agent.improvement_loop.knowledge_dir`，即可开启自循环改进。
诊断入队后，v2 任务查询会显示 `improvement_loop`、`improvement_usage` 和
`improvement_requests`。在配置目录中打开编号最大的版本里的 `INDEX.md`，或在管理面板打开 **Improvement（自循环改进）** 标签即可浏览问题卡与最近诊断作业。
工作区启用 v2 执行后，Webhook、自动提交批次、Admin 重审、机器 API 和 IM 命令均可参与。
影子任务和 dry-run 的诊断预览保存在任务查询结果中。CLI dry-run 输出相应的 `orchestration_task_id`。
同类记录会更新原问题卡。例如同一项目的同一模型在不同阶段返回 HTTP 429 时，
这些记录会合入一张卡，各阶段仍可在卡片中查看。

有收据时，`diagnostic_evidence` 按尝试显示取证次数及匿名通道的发布结果。
请求账本显示宿主记录的中断环节、流终止事件及已关联的重试。问题卡的建议验证列出缺失证据、待核对字段和通过条件。收据齐全且没有异常信号时，宿主可直接完成诊断。

验证修复后，通过
`POST /api/admin/review-long-tasks/v2/{task_id}/improvement/issues/{issue_id}/resolve?workspace_id=…`
将问题标为已解决。使用同项目已导出诊断结果的执行任务 ID，提交索引版本
`expected_edition`、修复标识 `fix` 和简短验证结果 `verification`。
默认以当前构建指纹和配置快照作为验证范围。若已单独验证其他范围，提交 `verified_scope`，包含 `build` 和可选的 `snapshot`，可从验证任务的 `diagnostic_build` 和 `diagnostic_snapshot` 取得。同类问题在验证范围内再次出现时可复开。

待处理或已复开的卡若缺少判断依据，在「详情」中展开「因证据不足关闭」，用不超过 256 个字符说明缺少的证据，确认后核对「已关闭」状态及原因。版本冲突会重载最新内容，核对后再提交。已关闭和已解决分开统计。

原任务的配置快照过期时，管理员可通过 `POST /api/admin/improvement/libraries/{library_id}/issues/{issue_id}/resolve` 提交相同字段。证据不足时，改用同一知识库和问题卡地址的 `/close` 操作，提交 `expected_edition` 和 `reason`。已关闭的卡保留证据，可以按「已关闭」筛选。当同类问题带来宿主确认的新证据时，原卡可复开。关闭或解决前启动的任务，其迟到收据只增加历史计数。知识库须已发布，并保留至少一个已导出任务以安排文件重导出。导出完成后在问题详情中复核。

要撤下问题卡，改用 `/withdraw` 后缀并提交 `expected_edition`。导出完成后，索引和保留的旧版本会清除该卡。

验证上线配置时，在启用了 v2 `shadow` 的工作区通过机器 API 提交 `dry_run: true`。
待该请求进入 `succeeded` 或 `skipped` 后，将请求 ID 填入影子任务的 `source_request_id`。
两个请求使用同一配置代次，各自保存收据。影子任务在生成计划后结束，节点派发和报告发布均为零。
`execute` 模式需要普通评审请求作为固定源。

## `/metrics`

`/metrics` 暴露低基数、进程生命周期的 Prometheus 计数器和直方图，覆盖同步和异步 review run。高基数查询（按 project、按 provider）属于 dashboard 背后的 SQLite store，不属于 `/metrics`。直方图 bucket、sum、count 按进程生命周期累计；仅原始 duration 样本做滑动窗口裁剪。

dashboard 只保存运行和用量元数据——绝不保存 prompt、完整 diff、secret 或未脱敏输出。

## run 日志与快照在哪里

按 run 的产物位于 workspace 目录下：

```text
workspaces/<workspace_id>/runs/<run_id>/run.json
```

`run.json` 是某次 run 的审计快照：target/workspace、provider/model、`triggerName`、产出与错误摘要、解析到的 model-catalog 来源、token 估算和分派计数。该 run 物化的 agent 运行时 bundle 位于 `workspaces/<workspace_id>/agent/`（instructions、技能、MCP 配置、`manifest.json`、`.aicr-output-state.json`）。

服务级日志进入 `aicr-logs` 卷（容器内 `/app/logs`）；用 `docker compose logs -f` 或你的容器运行时日志驱动查看。

## 下一步

- [配置字段参考](/zh-cn/reference/config-fields/)——`admin` 和 `storage` 命名空间。
- [常见问题](/zh-cn/troubleshooting/)——用 dashboard 和 run 快照诊断跳过的 run 和分派失败。

## 核对专项、交付和问题卡

在最近运行中，先看主审和编排状态，再展开渠道回执。GitHub 返回 403 时检查授权范围和限流原因。已确认的消息无需重发。专项的请求完成只代表收到回复，判断有效性还要核对角色、引用和未覆盖原因。无法安全重放的 P4 简单档样本单列为覆盖缺口。

代码搜索把匹配数除以匹配和空结果总数。错误率以全部查询为分母。查看首轮和回退结果时，按原因区分正则、glob、进程、I/O、索引、取消和超时。快照命中率只统计命中与未命中。同版本复用机会还包括过期、范围不符或校验失败的同版本条目。

在自循环改进中，核对问题和修复版本，填写修复标识及可复核的验证结果，再标记已解决。详情显示验证构建与配置快照。等待后台导出完成后核对索引和问题卡。证据不足时单独关闭，后续有修复证据可重新标记。检查复发时要比对证据时间、构建和配置范围。
