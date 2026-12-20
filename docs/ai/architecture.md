# AICodeReviewer 架构与实现规范

这份文档承接原先 `Plan.md` 里稳定、细节化、不会每轮都变的设计说明。
路线图已并入 [AI 维护导航](index.md)的前瞻扩展与里程碑归档；需要设计细节时按需读取这里。

本页的章节编号供长期引用，独立于路线图的章节与任务顺序。

Workspace 多工程匹配、数据库配置管理与自动迁移已交付 P0–P7：配置存储、schema 迁移与
PostgreSQL 后端见 [M17](milestones/M17.md)，来源合并、路由图与发布服务见 [M18](milestones/M18.md)，
运行时配置 generation 与管理 API 见 [M19](milestones/M19.md)，管理表单与管理页面见
[M20](milestones/M20.md)，集成测试与跨版本进程矩阵见 [M21](milestones/M21.md)。稳定设计约定收敛在
§3.10–§3.16；任务期 spec/plans 文档在 P8 退役，不再作为引用入口。

## 按需阅读

本文件保留稳定章节锚点供代码、skills 和历史引用。先用 `rg -n "^#{2,4} "`
定位标题，再读取对应章节；无需通读。跨主题入口见 [文档导航](index.md)。

| 主题 | 章节 |
| --- | --- |
| 触发、调度、延期 | §3.1 |
| VCS、认证、多源上下文 | §3.2 |
| 压缩、LLM、模型目录 | §3.3、§3.5、§3.13 |
| Prompt、skills、adapter、sandbox | §3.6–3.8、§4 |
| 输出、MCP、模板、问题生命周期 | §3.9 |
| 配置、store、observability、reflection | §3.10–3.12 |

## 2. 技术方向与仓库组织

### 2.1 技术栈基线

- 核心实现使用 TypeScript / Node 22.23.4+（下限由当前文档站和运行时依赖的 engines 共同决定；CI 与部署镜像使用 Node 24）。
- 工作区用 pnpm 管理，TypeScript project references 负责跨包构建。
- LLM 直连与外部 Agent CLI 两条路径并存，但长期主路径是“服务编排 + AgentAdapter + Sandbox”。
- 运行环境以单容器自托管为主，Podman 与 Docker 平等支持。

### 2.2 工作目录与资产分层

- 工作目录以 `workspaces/<workspace_id>/` 扁平布局组织。
- 每个 workspace 自包含 `source/`、`agent/`、`tmp/` 等运行目录。
- 运行隔离是硬性要求（L09）：每次 run 的所有可变状态写入单一 `runs/<runId>/` 根
  （source/agent/tmp/context-repos），共享 sourceRoot 只作仓库缓存；同工程并行 run
  互不覆盖。布局目录经 symlink/junction 越界校验（执行前与物化后各一次，L08）；
  崩溃遗留的 run 目录由引用保护 + 24h 陈旧阈值回收（L12），活动 run 永不误删。
- 克隆隔离是硬性要求：仓库克隆固定在 `workspaces/<workspace_id>/source/<repo 清洗名>/`
  （`buildSourceRootResolver`，`/`、`:` 清洗为 `_`），git 子模块缓存在其旁的
  `source/.aicr-submodules/<url hash>/`，run 物化、context-repos、agent/tmp 全部派生自同一
  workspace 根。任何按 trigger+repo 缓存 adapter 或目录的结构都必须把 workspaceId 计入键；
  两个 workspace 监听同一仓库时各自持有独立克隆，互不读写。P4/SVN 元数据走服务端命令
  （`changes`/`log`/`diff2`/`print`），不在本地落代码；P4 client 名按 trigger 配置的
  `workspace` 值加 client root 哈希后缀派生（`<workspace>-<sha256(root)[:10]>`），同一
  (workspace, root) 重启复用、不同 root 永不共享 server 端 client spec，多实例/多主机
  共用一个 p4d 时也不会互改 Root（L11）。
- AI 维护资产分三层：
  - 平台/产品内置层
  - 用户/运营公共层
  - 项目 / workspace / repo-local 层
- 公共模块（如 `packages/cli/src`）保持平台中立，不在公共 API 中泄漏 Gitea/GitHub/P4 等 provider 命名。

### 2.3 文档分层

- `docs/ai/index.md`：前瞻扩展与里程碑归档（原 `Plan.md` 路线图已并入）
- `docs/ai/architecture.md`：稳定设计约定
- `docs/ai/decisions.md`：长期有效决策
- `docs/ai/milestones/*.md`：已完成阶段归档
- `docs/output-channels.md`、`docs/podman.md`、`docs/prompt-research.md`：专题文档

## 3. 核心组件约定

### 3.1 触发器与 ReviewEvent 归一化

- 入站面包含：`/webhooks/*`、`/triggers/*`、手工触发、定时触发。
- 所有入口都应收敛到统一 `ReviewEvent`，避免在公共模块暴露平台私有字段名。
- 触发器需要在**鉴权/签名校验通过后**再创建 run。
- Git 系四类 webhook(GitHub/GitLab/Gitea/Forgejo)都允许挂多个同类 trigger profile;服务端先按请求凭据确认候选 profile,再按仓库标识与 workspace `match` 规则选择,避免把不同仓库的 secret、token 或过滤规则混用。GitHub/GitLab 的历史语义:只要任一 profile 声明了 `repos`(或解析出单仓库 `repoRef`)约束,单个 profile 也按仓库白名单过滤,未列出的仓库在签名校验通过后返回 `202 repository_not_configured`;完全未声明约束的 profile 作为 catch-all。Gitea/Forgejo 的历史单 profile 路由不做仓库过滤,该语义保留:只有声明了 `match` 规则(经 `resolveWorkspace` 解析器)或同路由挂多个 profile 时才执行范围过滤。
- workspace `match` 规则执行两阶段准入:接受阶段在签名校验后用验证过的 payload 构造来源描述符并解析定义——无命中返回 `202 repository_not_configured`,多个 definition 命中返回 `202 ambiguous_route`,两者都经 `recordWebhookEvent` 记为 `ignored`;单命中把 `WorkspaceResolution` 的 definition 与 binding（instanceId、workPath）随 `ReviewEvent.resolution` 固定,执行期复用绑定路径,同一 `work_path` 模板对同一事件必须渲染出同一路径。显式 `source_repo`/`repos[].match` 绑定优先于 `match` 规则(legacy 优先级不变);`match` 与 `source_repo` 互斥由 schema 保证。
- Review request 事件属于主动 re-review 入口：GitHub `pull_request` 的 `review_requested` action 与 Gitea/Forgejo `pull_request_review_request` 的 `review_requested` action 都归一为 PR `ReviewEvent`；`review_request_removed` 不创建 review run。
- Webhook 实现必须保持平台边界清晰：共用签名校验、repo mapping、payload schema 与 ReviewEvent 构造放在 `packages/server/src/webhook-common.ts`；Gitea/Forgejo、GitHub、GitLab 的事件语义分别放在对应平台文件；`webhook-translator.ts` 只负责按 provider 分发。
- 当开启 async 语义时，入口应尽快返回 `202` 与 `runId`，后台完成 review。
- `ReviewEvent` 要覆盖提交者、目标、仓库映射、变更集、workspace 等最小稳定字段。
- P4 trigger 只负责最小 metadata POST；服务端负责拉取和补足 diff/describe。
- SVN trigger 同样只负责最小 metadata POST（revision、author、可选 changed_files）；服务端使用配置的 `repository_url` 与 `svn diff --summarize` / `svn cat` 拉取实际 diff。
- 提交者可见元数据必须来自事件或 provider/VCS 查询结果，不能回退成分析用 workspace 或 agent 本地环境。
- **Issue triage 仅支持 Gitea/Forgejo 且必须按事件 provider 族门控**：`resolveIssueTriageOptions`（`packages/server/src/bootstrap.ts`）只构造单个 `GiteaApiClient`（同时兼容 Gitea 与 Forgejo），因此 `packages/server/src/index.ts` 的 triage 分支只在 issue 事件的 `provider` 属于 `"gitea"`/`"forgejo"` 时执行，跳过 GitHub/GitLab/P4/SVN。门控依据**事件 provider 族**，而不是 trigger `kind` 派生的标签：早期版本 Forgejo-kind trigger 只由 `/webhooks/gitea` 路由服务且事件带 `provider: "gitea"`；现在 forgejo profile 注册进 `/webhooks/forgejo`(事件 `provider: "forgejo"`),旧 gitea 路由上的 Forgejo 部署仍上报 `provider: "gitea"`——用 trigger kind 做相等比较会静默跳过 Forgejo triage。否则 GitHub/GitLab/P4 的 issue 事件会被 Gitea 客户端处理，指向内部不可达或语义不兼容的 URL，每次都以 `issue_triage_failed` / `fetch failed` 失败。当前不存在 GitHub triage 客户端，未新增对应 client 前不要把非 Gitea workspace 接入 triage。

#### 3.1.1 Review 去重与合并

- async 模式下，服务端维护一个内存中的 `ReviewDeduplicator`，对同一 target 的并发 review 进行去重。
- 去重 key 由 `triggerName:workspaceId:provider:repoRef:targetKind:targetId` 构成，避免同仓库不同 trigger/workspace 互相合并。
- `targetId` 优先使用 `branch`，其次使用目标 `url`，再回退到 `headSha` / `baseSha`；这保证同一 PR/MR 的多次 `/aicr review` 在新 commit 推送后仍能合并，同时缺少 SHA 的评论命令不会全部落到同一个 `unknown` target。
- 当同一 target 已有 review 正在运行时，新到达的 review 请求（如 `/aicr review` 评论命令）不会立即创建新 run，而是被记录为 **pending re-review**，覆盖同一 target 的任何先前 pending 请求。
- 当 running review 完成后（无论成功或失败），deduplicator 自动检查该 target 是否有 pending re-review；如果有，用最新的 `ReviewEvent` 重新触发一次 review。
- 去重只影响 async 调度层，不影响 review orchestration 本身的业务逻辑；sync 模式不受此机制影响。
- 代码真源：`packages/server/src/review-deduplicator.ts`；集成点在 `packages/server/src/index.ts` 的 `scheduleTriggerProcessing` 中。

2026-09-09 实现核验：自动提交事件（Git 服务 push、P4 `change-commit`、SVN
`post-commit`）统一走持久接收与调度，不再由内存 timer 直接启动：

- 接收：`handleReviewOrchestration` 按 provider+事件名+targetKind 分类，命中自动提交即调用
  `AutoCommitRuntime.accept`（`packages/server/src/auto-commit-runtime.ts`）原子写入 receipt，
  成功返回 202 与 `processing.receiptId`（`runId` 同值，语义为接收回执编号），持久化失败返回
  可重试 503；PR/评论/issue/手工路径仍走直接处理，不写入 receipt。deliveryKey 始终哈希 provider、事件、trigger、
  workspace、repo、scope 与投递头（无投递头时使用 coverage），同一投递可分别进入多个 workspace。
- 路由准入（p4/svn 多 scope，2026-09-12 实现核验）：match 引用的 p4/svn trigger 不在 HTTP 内联
  抓取元数据；路由按 `(provider, triggerName, revision)` 幂等写入 routing receipt（202 返回
  `processing.routingIds`，重投递返回原记录），profile 与提交摘要不一致时 202
  `repository_not_configured`。调度 tick 先跑 `RoutingReceiptResolver`
  （`packages/server/src/routing-resolver.ts`）：以 `listCommitMetadataPage` 有界拉取该 CL/r 的
  元数据（P4 查询全部配置 scope，描述路径缺失或截断阻断转换），按 p4 streams∩变更路径、svn project_roots∩变更路径切分 scope；无交集不回退第一 scope 或仓库根，经
  `WorkspaceRuntime.resolveForSource` 解析后用 delivery id `routing:{routingKey}:{scopeRef}`
  调 `AutoCommitRuntime.accept`——HTTP 重放、调度重放、跨进程重复全部塌缩为同一正式 receipt
  （W14）。`no_match`/`ambiguous`/profile 移除以 note 完成路由记录，不丢弃、不谎报接收；
  元数据失败按指数退避重试，预算耗尽转 terminal 且记录可查（W13）。逐 scope 解释在首次
  到达 workspace 解析时与验证后的 ReviewEvent 一并固化进 routing receipt（`recordRoutingReceiptResolution`
  set-if-null，V14）：已固化事件重试时不再查 VCS；持久 routing retry 计入三后端 readNextWake。配置变更不导致同一 intake 前后
  绑定到不同 workspace。resolution 固定进
  receipt 与 ReviewEvent（`resolution` 字段），执行目录由 `layoutForEvent` 直接使用固定结果，
  不再依赖接收与执行之间的配置不变性。legacy 单 profile 路由保持逐字节旧行为。
- 存储：`createAutoCommitStoreFromConfig` 跟随 `queue.kind` 选择 memory/SQLite/Redis 后端；
  memory 的非持久性在启动日志显式可见。receipt/成员/批次/租约/outbox 约定在
  `packages/core/src/auto-commit-store.ts`，三后端共享 conformance 场景。
- Git 组批先按 `coverReceiptId` 保留完整 push 单元，同事件的多作者和 merge commit
  不拆分。跨 push 仅合并连续、到期、同原始作者且不含 merge/rewrite 的单元，合并
  上限 50，切点只能在事件之间；单 push 可超过 50，原子封存最多 4,096 个成员。
  超限整体标记 `push_batch_too_large`，内部排除缺口标记 `exclusion_scope_conflict`，
  不执行部分范围。准备按 512 成员分页，执行按 512 ID 分块读取，封存后不重新分组。
  分支 stream 独立记覆盖；同 SHA 从已评审分支合入另一受监控分支仍是新事件。
  排队年龄取接收时间，与 commit 时间无关。P4/SVN 同来源连续合并规则保持 50 上限。
- 调度：`AutoCommitScheduler`（`packages/server/src/auto-commit-scheduler.ts`）单去抖 timer
  按最早到期信号唤醒，扩展（有界 VCS 元数据页 + 来源快照 + 排除判定）→ 组批封存 →
  窗口内派发执行；执行桥 `createAutoCommitBatchExecutor` 以固定 runId、成员列表和端点调用
  `runReviewOrchestration`。扩展前固定 `assemblyCutSeq`，持续新通知不阻止旧批次前进。
  日历下限和元数据重试预算持久化；元数据读取及每次执行前重新检查时段；`stop()` 立即 abort
  在执行的批次（`interrupted_by_shutdown` 重入队列），部署重启不等待长分析结束。
  `ExecutionConcurrency` 在进程内统一限制自动批次、普通 worker、PR/issue/comment/手动
  分析及每次重试，读取当前未固定代的 `queue.workers.concurrency`（默认 4）和
  `per_workspace_concurrency`（默认 1）。扫描不等待分析结束，按 workspace 有界准备元数据，
  跳过已满 workspace 后再截取派发候选；Redis 用有界游标推进，避免忙 workspace 队首阻塞。
  退避和日历等待释放名额，实际开始前重新检查时段。动态降低上限不取消活动任务，提高上限
  唤醒等待者；人工 Retry 重排后立即 kick。停止时排空启动恢复、扫描、路由、准备和执行任务。
  三后端还原子限制共享 store 的批次租约并发；跨入口共享名额是进程内预算，不能描述为
  集群总并发。单个 stream 保持串行。租约过期禁止旧消费者写完成状态和检查点。
  恢复语义（2026-09 运维决策）：已保存 `completed` 检查点只重试本地结果记账；`started`
  重试整体重放，旧版本写入的检查点可能已有远端副作用。`publication_pending` 有有效载荷时进入
  逐目标恢复：检查点携带分析产物（problems/summaries）、原模型用量/费用与逐渠道回执
  （`pending`/`published`/`failed`/`unknown`，含 externalId 与尝试次数），重入时跳过
  LLM/分析阶段，只续发未完成渠道。HTTP 4xx（除 408）记 `failed`；传输失败、408、5xx 与部分
  消息已发送的渠道记 `unknown`（写入可能已生效）。全部消息确认后才把渠道记为 `published`；缓冲中
  （`buffered`）与仅本地收集的结果只记 `pending`。payload 与回执随检查点 1 MiB 上限序列化，
  携带 `publication.remote` 的检查点超限会停止发布并保留最后持久状态；超大分析载荷不能启动
  远端写入。旧的无载荷检查点仍重放分析，损坏或未知版本载荷拒绝执行。
  每个渠道发送前检查租约，完成后先保存回执，再处理下一渠道；持久化失败或失去租约立即停止。
  Redis 将检查点保存为不经过 Lua 解码的 JSON 字符串，保留嵌套空数组与空对象。
  首次到达终态失败的批次消费其唯一一次自动恢复（attempts 重置、
  重入 outbox）；再次终态失败则 terminally skip 并释放流，同时以失败 run 行持久化拒绝原因
  （如 `review.max_patch_bytes exceeded`），Recent Runs 可见；管理端重排会删除该标记行让重试
  记录自己的结果。调度器启动时按 consumerId 立即回收上一进程的租约，并把升级前遗留的 dead
  批次重新排队。管理端 `POST /api/admin/auto-commit/batches/:id/retry` 可人工重排 terminal
  批次（看板 Queue 页）；人工重排会清除批次的准入配置快照固定，重试按**当前**准入代执行——
  运维调参（如调大 `review.max_patch_bytes`）后重排即可生效。批次列表 API
  （`GET /api/admin/auto-commit/batches`）返回每批的 `publications` 与待发布操作
  `publicationOperations`，含写入/对账次数，不暴露端点和原始响应。人工重排保留已有远端日志与
  分析载荷；当前配置改变不确定请求时停止发送，不清空操作身份。
  `queued_timeout_hours`（默认 72）把超过时限的待处理条目与排队批次
  （`dispatch_pending`/`queued`/`retry_wait` 及恢复前的过期/中断执行）终结为 `queued_timeout`
  并释放流，对应进行中 run 行标记 `timeout`；Events 决策翻转为 `timeout`——正式
  receipt 按 `detail.receiptId` 翻转，routing 接收的事件经
  `listRoutingIntakeIdsForReceipts` 映射按 `detail.routingId` 翻转。清扫在
  bootstrap 周期执行（10 分钟），且在 `scheduler.start()` 之前先按各 workspace
  边界执行一次；IM 工作器也按保存的请求配置清扫等待请求，并写入
  `im.queued_timeout` 和通知 outbox。IM 请求按 dispatchSeq 交接队列唤醒 job
  （`maxAttempts:1`，job 与请求表配置版本不一致拒绝执行）；重复唤醒被请求租约
  挡下，丢失唤醒由 due 扫描按新序号补投递。执行中断按阶段恢复：分析崩溃按
  `attemptsByPhase` 有界重试（`retry_wait` 持久退避，默认每阶段 3 次），发布中断
  按持久 checkpoint 仅恢复发布（不重跑 LLM）；不可证明送达的发布终态
  `publication_unknown` 不自动重发。批次 `created_at` 继承最早成员的
  `firstAcceptedAt`，包含元数据准备与首次延迟；此外**所有自动恢复路径都按首次接收时间
  预检超龄**：启动时的租约回收、中断恢复和 dead 批次重新排队，每 tick 的过期租约回收、
  以及 `dispatchOne` 的领取边界，超龄批次一律终态 `queued_timeout`
  （run 行经 `onBatchTimedOut` 钩子标 `timeout`），绝不恢复执行；仅管理端
  人工重排（Retry）重置等待期限且保留发布日志。清扫保留当前活动控制器和
  有效租约，过期租约取消使用 lease token/到期时间 CAS。已完成 receipt 不改超时。
  操作员可提前终止：IM
  `aicr cancel`（见 im-bots 文档）与看板 Queue 页 `Cancel/Requeue` 走
  `review-cancellation.ts` 协调器——排队批次经 `cancelQueuedBatches` 终态跳过
  （成员 `skipped`、outbox 删除、流释放），运行中批次先持久化终态，再经调度器
  `cancelRunningBatch` 以 `BATCH_CANCEL_REASON` 中止（不再重试、不消耗
  自动恢复），IM 请求经 `cancelImReviewRequest` CAS 终态 `rejected` 并自增
  fence 使在途 worker 的后续写失效；运行记录标记 `cancelled`（仅活跃行）。
  完整扫描分页面后再修改状态，取消按 workspace/trigger/repoRef 精确匹配。
  重评（看板 Runs 页 `Re-review`）用保存的完整 ReviewEvent 走当前
  准入代执行，保留提交区间、PR/MR 和 fork；数据不足的历史记录返回 422。
  有效载荷与逐目标回执避免
  分析重跑与已确认渠道的重复发布。单次报告写入先保存稳定操作标识，再调用 HTTP；Git 平台
  查询正文标记、状态或删除结果，飞书应用在去重有效期内复用 UUID，webhook 不盲目重发
  不确定消息。查询在 managed issue 列表读取前执行，避免远端已创建的 issue 改变恢复分支。
  分页有界且不跟随外域链接；消息序号区分同内容的多条摘要。协议、超时与未知结果边界见
  [输出渠道规范](../output-channels.md#automatic-commit-batch-publication)和 D51。内存后端重启、
  旧写入器及未保存身份的历史任务仍有重复风险；不能承诺端到端 exactly-once。
- 直接路径（PR/MR、issue、评论命令）复用同一周计划：async 触发处理把首次尝试和每次重试的
  定时器经 `clampDelayToExecutionWindow`（`packages/server/src/index.ts`）钳制到
  `nextAllowedInstant`，窗口外到达的事件记录 `trigger processing deferred by execution window`
  日志并推迟到下一窗口打开；每次真正开始尝试前再次检查当前时间，防止进程暂停或时钟跳变越窗。
  窗口外的新事件持久化替换同目标信封，不占用正在运行的去重标记；窗口内运行期间的事件排队重审。
  同步（`asyncTriggers: false`）嵌入模式立即执行，不做推迟。
  bootstrap 经 `getExecutionSchedule(workspaceId, targetKind)` 接入该路径：pull_request 事件
  优先使用 `review.pull_request.schedule`（三层整体替换解析，见 `pull-request-policy.ts`），
  各层均未设置时回退到 `AutoCommitRuntime.policyFor(workspaceId).schedule`，其余 target kind
  始终使用后者；PR/MR 无首次接收延迟、不组装提交批次。
- 窗口外延期由 `ReviewDeferralManager`（`packages/server/src/deferral-manager.ts`）接管：
  有可观测 store 时事件信封（provider/eventName/payload/ReviewEvent）按 dedup key 持久化到
  `review_deferrals` 表，按存储返回的 `not_before` 启动定时器；同目标新事件替换信封，
  恢复时刻不提前。触发后原子 claim，经 `resumeHandler` 重新进入常规调度，
  交接成功后只删除仍为 claimed 的行，不删除交接时再次延期的 pending 行；读取或交接异常
  保留任务重试，写入失败时读取最新内存回退。启动恢复把 claimed 重置为 pending 并恢复全部
  定时器。执行开始后的结果（含内存重试链）归 run 生命周期管理，与既有异步路径同级。
  无 store 时退化为进程内存定时器，重启即丢失。窗口内到达的新事件通过 `cancel` 取代同目标
  的待执行延期。评论命令（reason 以 `:comment_review` 结尾）被延期时复用 output publisher
  在 PR/MR 回复一条说明计划开始时间的评论（`bypassNoProblemsPolicy`，只发一次）。
- 配置：`review.auto_commit`（global/defaults/instance 三层）支持 `delay_seconds`（默认 300）、
  多组 `days+windows` 周计划（整体替换、`rules: []` 清除限制、默认 UTC）、`exclude_sources`
  glob/RE2 来源排除；workspace schedule 不跨层深合并。`review.pull_request.schedule` 形状相同
  （仅 `timezone` + `rules`），同样三层整体替换。
- `review.exclude_branches` 按工作区实例、默认工作区、全局顺序取最近一层，`[]` 清除继承。先按精确名称排除自动推送分支、PR/MR 目标分支，再应用相应允许名单。命中沿用 `branch_not_watched` 或 `target_branch_not_watched`。不回溯已接收任务。
- `include_branches`（同三层、最近层整体胜出、`[]` 清除继承回全部分支）是接收侧分支白名单：
  解析出非空列表时，仅接受 `reviewEvent.branch` 在列的自动提交事件（在 `autoCommit.accept`
  之前判定，未列分支不落 receipt，记 `ignored`/`branch_not_watched`，回 200）；
  PR/issue/comment 流程不受影响，无分支事件（P4/SVN hook）永不过滤；不进入
  `policyVersion`，已封存 receipt 不回溯。
  名称区分大小写、精确匹配，不带 `refs/heads/`，不展开 glob/regex；GitLab 原生
  `Push Hook` 与兼容入口 `git_push` 也按 push 接入此筛选及持久化队列。Git 平台的
  before/after SHA 全零通知统一忽略，避免将分支创建、删除作为可分析范围。
- `review.pull_request.include_target_branches`（同三层、同语义）是 PR/MR 分析的目标
  （base）分支白名单：`ReviewEvent.targetBranch` 由 Gitea/GitHub `pull_request.base.ref`、
  GitLab `object_attributes.target_branch` 及评论命令 PR 详情 enrichment 的 `base.ref`
  映射；解析出非空列表时目标分支未列出的 pull_request 事件在接收时忽略（记
  `ignored`/`target_branch_not_watched`，回 200，不产生 run），目标分支未知
  （enrichment 失败）时放行，push/issue/手动流程永不过滤。
  目标分支同样精确匹配；webhook 提供的 ref 必须是非空字符串，不能把无效类型当作
  缺失值放行。两个列表仅管接收，已接收的 receipt 和延期事件不重新筛选。
- 跨通知合并按 stream 汇总到期成员后才封存 batch；通知只保存 receipt/成员关联，不能
  每条通知单独触发分析。设计中的 A1–A3、A4–A5、B1 三条通知得到 A1–A5、B1 两批，
  重叠通知不把已归属批次的成员重新入队；没有通知覆盖的提交不主动补扫。
  P4 分组键至少匹配 User+Client；SVN `svn:author` 按可变性做来源快照与冲突阻断。
  P4/SVN 单条 hook 只覆盖所报 revision，批次基线为首个 revision 的前一编号。
  来源字段支持后续补齐，但冲突不能被重投递清除；范围重写证据始终属于最早覆盖通知。
  已消费或排除成员与重写范围相交时，剩余成员以 `exclusion_scope_conflict` 失败，避免扩大净 diff。
  批次 diff：Git 端点 `base..head`，P4 `diff2` 端点 file revision（已对真实 p4d 2025.1
  核验：`diff2 -Od -q` 只枚举有差异的文件头，供文件列举与 diff 共用；不能只列批次 head
  的文件。过滤候选文件后逐文件读取 `-u` 文本 hunk；add/delete 条目用 `p4 print` 取存活
  端点内容合成单 hunk，二进制（NUL 探测）与空内容保持无 hunk 但不丢条目，print 失败明确
  报错而非误判无变更；print 次数有界 ≤ 过滤后的 add/delete 块数）。P4 diff 异常在模型
  调用前向上抛出，不能以缺失 diff 的审查结果标记 `lgtm`。参数语义见
  [P4 diff2 文档](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_diff2.html)。

### 3.2 VCS Adapter 与 scoped fetch

- VCS adapter 维持统一三段式约定：
  - 列举变更
  - 按 review 目标做 scoped fetch
  - 在需要时获取额外上下文或归因
- 公共路径与对象工具函数放在 `packages/core/src/utils.ts`，不要在其他模块复制实现。
- Git 默认浅拉取并允许在闸门下 deepen；P4 / SVN 保持 provider 原生方式。
- 多源上下文默认关闭：只有 workspace 配置显式声明 `context_repositories` alias 才物化辅助仓库，规则见 §3.2.2。
- `normalizePath` 必须统一反斜杠、压缩重复斜杠并去除前导 `./`。
- `isPlainObject` 必须拒绝 `Date`、`RegExp` 等内建类实例。
- Git blame / P4 annotate / SVN blame 等 attribution 能力属于 best-effort 上下文工具，不应污染默认 fingerprint。
- 提交时间解析是可选的 advisory 方法 `fetchRevisionCommittedAt(revision)`：orchestrator 在
  scoped fetch 后对 `headRevision` 调用一次，结果写入 `review_runs.head_committed_at` 供
  Dashboard 展示；接口约定**永不抛错**，解析失败返回 `undefined`。实现：git 用
  `git log -1 --format=%cI --end-of-options <rev> --`（浅克隆会按需 deepen），SVN 用
  `svn log --xml --limit 1 -r N:N <url>@N` 取 `<date>`，P4 用 `p4 -ztag describe -s N`
  取 submitted changelist 的 `... time <epoch>`，pending 不作为提交时间。
  mock adapter 与 provider API 路径可以不实现，列保持 NULL；orchestrator 同样隔离查询异常。
- P4 需要支持：
  - `describe` / `print` / `diff`
  - ticket/password 失败后的非交互 `p4 login` 重试
  - SSL 指纹未信任（首次连接提示或 `P4PORT IDENTIFICATION HAS CHANGED`）时自动 `p4 trust -y` 并重试一次；指纹已存在但不匹配（密钥轮换）时 `p4 trust -y` 会拒绝替换，适配器退到 `p4 trust -y -f` 强制替换。`p4 login` 遇到 trust 提示走同一修复路径。trust 错误在瞬时 IO 分类中仍属永久错误，不靠重试分类器兜底。
  - 配置的 client workspace 在服务器上被删除（`Client '<name>' unknown - use 'client' command to create it.`）时，适配器用最小只读 spec 经 `p4 client -i` 自动重建（Root 指向 AICR workspace 目录，View 映射 `<depot_path>/...`），每条命令最多重建一次并重试；AICR 不执行 `p4 sync`，client 记录只需存在即可。重建失败按原错误路径降级（listChanges/diff 落空并告警）。
  - basename 级别 glob 过滤
  - trigger payload 中的提交者用户名与 client/workspace 透传
  - `aicr.fetch_more_context` 请求未在 scoped tree 中的相关文件时，按当前 revision 执行最小 VCS 补拉并回灌工作区：git 适配器用 `git show <revision>:<path>`，P4 适配器在配置 depot 内用 `p4 print <path>@<revision>`，均不扩大成全仓同步；仓库中确实不存在的路径（或子模块 gitlink）会被拒绝作为"停止重试该路径"的信号
- SVN 基础 adapter 使用 Subversion 原生命令，不做全仓 checkout：`svn diff --summarize`
  列变更，`svn cat -r <revision>` 最小物化 changed/related 文件，
  `svn diff --git` 供统一 diff parser 消费；`watch_path`、
  `include_cr_file`、`exclude_cr_file` 与 P4 adapter 使用同一过滤语义。
  `aicr.fetch_more_context` 对未物化相关文件回拉
  `<repository_url>/<path>@revision` 等价内容，并拒绝配置 `repository_url` 外的 URL。
  自动提交元数据页已过真实 `file://` 仓库实测（M15）；本机 `svnserve` 的真实
  post-commit hook、带认证 HTTP 入口、SQLite 调度、跨通知合批和重投去重也已验收
  （`milestones/local-priority-queue.md`）。部署环境的账户、ACL 和 HTTP 认证仍待验收。
- **归因（attribution）能力**是 best-effort 上下文工具，通过 `VcsAdapter` 上的**可选**
  `fetchAttribution(req, ws)` 方法提供，不污染默认 fingerprint，也不强制每个 adapter 实现
  （provider API 路径与 mock adapter 可省略）：
  - 请求 `AttributionRequest` 复用 `{ path, startLine?, endLine?, revision?, reason }` 形态；
    结果 `AttributionResult` 返回 `status: ok | not_found | partial` 与逐行
    `AttributionEntry`（`line` + 可选 `revision`/`author`/`authorEmail`/`summary`），不含文件内容。
  - 解析来源：git 用 `git blame --line-porcelain`（支持 SHA-1/SHA-256），P4 用
    `p4 annotate -c` 逐行 changelist 再批量 `p4 describe -s` 补 author/summary（describe 失败降级为
    `partial`），SVN 用 `svn blame` 文本（仅取 revision + author，不解析内容列）。
  - 路径越界统一复用 scoped fetch 的守卫：git 经 `normalizeChangedPath` 拒绝 `../`，P4 经
    `toDepotPrintPath` 限定在配置 depot 内，SVN 经 `toLocalPath` 限定在配置 `repository_url` 内；
    文件/revision 不存在或无可解析输出时显式返回 `not_found`，部分缺失 author 时返回 `partial`。
  - `aicr.try_blame` MCP 工具已接入 `@aicr/mcp-output` registry/server、runtime bundle manifest
    与 review orchestrator；orchestrator 对 MCP state/JSON stream 中的 attribution request 调用
    `VcsAdapter.fetchAttribution`，再把结构化归因结果回灌 follow-up pass。没有 attribution backend
    的 adapter 返回 `not_found`，不得让模型猜测作者。

#### 3.2.1 GitHub App 认证（M12）

> 状态：M12 已完成。P1–P4 为本地实现闭环，P5 已部署到公网正式环境：`atframework-aicr` App 已安装到 `atframework` 和 `owent` 账号，生产 `config.yaml` 的两个 GitHub trigger 已切到 `app` 认证，App webhook secret 已同步，`owent/hiredis-happ` 已加入已选仓库，三个目标仓库均通过 token 解析验证。决策见 `docs/ai/decisions.md` D32。

**动机与现状**：当前 GitHub 出站认证只消费一个静态字符串 token，在
`packages/server/src/bootstrap.ts` 启动时经 `resolveEnv(token_env)` 解析一次且不刷新。
用户可把外部生成的 GitHub App installation token 粘进 `token_env`，但 installation token
约 1 小时过期，长期运行不可用。M12 引入 App 原生 JWT → installation token 的自动签发与刷新。

**配置约定**（`packages/core/src/config.ts` `triggerSchema`，仅 `kind: github`）：

- 在 trigger 上新增可选 `app` 子对象，与 `token_env` 互为出站认证方式（二选一）：
  - `app_id`（数字 App ID）或 `client_id`（GitHub 现推荐的 issuer）至少提供其一。
  - `private_key_env`（PEM 或 base64 PEM 存于环境变量）或 `private_key_path`
    （挂载的 `.pem` 文件路径）恰好提供其一。
  - `installation_id` 可选；缺省时按仓库动态解析并缓存。
- `superRefine` 校验：`kind: github` 时允许 `token_env` 或 `app`；若给出 `app`，强制
  `app_id`/`client_id` 至少其一且 `private_key_env`/`private_key_path` 恰好其一。
- 出站 token 解析优先级不变：channel 级 `token_env` > trigger 级 `token_env`/`app`。
- 新增配置字段必须同步 `packages/core/test/config.test.ts`、`example/config.yaml` 与本节。

**Token 服务约定**（新增 `packages/server/src/github-app-token.ts`，零新增依赖）：

- 用 `node:crypto`（`crypto.createSign('RSA-SHA256')`）签发 RS256 App JWT：
  `iat = now - 60s`（容忍时钟偏移）、`exp = now + 540s`（< GitHub 10 分钟上限）、
  `iss = app_id || client_id`。
- `getInstallationToken(installationId)`：`POST {api}/app/installations/{id}/access_tokens`
  带 `Authorization: Bearer <jwt>` 与 `Accept: application/vnd.github+json`；解析
  `{ token, expires_at }`，按 installation id 在内存 Map 缓存，剩余有效期 < 5 分钟时刷新。
- `resolveInstallationId(owner, repo)`：`GET {api}/repos/{owner}/{repo}/installation` 用 JWT
  换 `id`，按 `owner/repo` 缓存，支持一个 App 装到多仓库而无需硬编码 installation id。
- API base：github.com 用 `https://api.github.com`；GitHub Enterprise 由 trigger `base_url`
  推导 `{base_url}/api/v3`。
- 私钥与签发出的 token 绝不写日志/模板/输出；`secret-scrubber` 的 `gh[pousr]_` 已覆盖
  installation token 前缀 `ghs_`，`private_key`/`jwt` 规则覆盖 PEM 与 App JWT。

**注入点约定**（全部位于 `packages/server`，`vcs`/`outputs` 仍只接收字符串 token）：

- **VCS**：`vcsFactory`（`packages/server/src/bootstrap.ts`）改为异步，在构造 git adapter 前按事件
  `owner/repo` 解析当前 installation token；`packages/vcs/src/git.ts` 的 `x-access-token:<token>@`
  约定不变。一次 review 在 token 有效期内完成，故按事件解析一次即可。
- **输出**：`createOutputPublisherResolverFromConfig` 的 resolver 改为**异步**（返回
  `Promise<ReviewOutputPublisher | undefined>`），按事件解析一次 token 后把字符串传入各
  dispatcher；同步更新 `ReviewOutputPublisherResolver` 类型与两个调用点
  （`packages/server/src/index.ts`、`packages/server/src/review-orchestrator.ts`）。channel 级
  `token_env` 优先于 trigger 级 `app` token。
- **Webhook PR 详情拉取**：`VcsWebhookConfig` 承载 `appTokenResolver`（闭包到
  `GithubAppTokenService`）；GitHub `issue_comment` 事件在
  `translateGithubWebhookToReviewEvent` 中用 payload 的 `installation.id`（schema 已
  `.passthrough()`，直接读取）签发 token，再传入共享的 `translateIssueCommentReviewCommand`。
  App trigger 缺省静态 token 时，回退到 PR URL 作为去重身份的既有行为保持不变。
- **`base_url` 语义统一**：GitHub trigger 的 `base_url` 语义是**主机**
  （`https://github.com` 或 GHE 主机），供 App JWT 与 git clone 使用。GitHub REST
  输出 dispatcher 需要 API base，由 server 层 `resolveGithubApiBaseUrl`
  （`packages/server/src/github-app-token.ts`）统一派生：`https://github.com` →
  `https://api.github.com`，GHE 主机 → `{host}/api/v3`；已是 `https://api.github.com`
  或以 `/api/v3` 结尾的旧配置原样透传（向后兼容）。派生只作用于 GitHub 输出通道，
  URL-template 链接仍用主机 `base_url`，gitea/gitlab dispatcher 不受影响。
- 代码真源：`packages/server/src/github-app-token.ts`（`GithubAppTokenService`、
  `resolveGithubAppTriggerAuth`、`createGithubAppTokenService`、`resolveGithubApiBaseUrl`）、
  `packages/server/src/bootstrap.ts`（`createAppTokenServices`、`resolveTriggerTokenForContext`、
  `buildWebhookConfigFromTrigger` 的 `appTokenResolver` 注入、GitHub 输出通道的
  `githubApiBaseUrl` 派生）。

**Webhook 事件与安全边界**：

- `installation` / `installation_repositories` 事件不对应 review，返回
  `202 unsupported_event`（`translateGithubWebhookToReviewEvent` 对未识别事件返回 `null`，
  路由层据此返回 202）。
- 签名校验（`x-hub-signature-256` + webhook secret）对 App 与 PAT 通用，不改动。
- App 最小权限与订阅事件：Contents `Read`、Pull requests `Read/Write`、
  Issues `Read/Write`、Metadata `Read`；订阅 Pull request、Push、Issue comment、Issues。

#### 3.2.2 多源上下文聚合（M14，context_repositories）

**动机**：评审经常需要引用主仓库之外的共享库/协议定义仓库（内部 SDK、协议定义、公共配置）。
M6 起接口层就预留了“显式 selector/alias 才访问辅助仓库”的边界，M14 把它落成
workspace 级声明式配置 + 只读挂载。

**配置约定**（`packages/core/src/config.ts`，`workspaces.defaults` 与
`workspaces.instances.<id>` 均可声明 `context_repositories` 数组；merge 语义为整体替换）：

- 每项必填 `alias`（path-safe：`^[A-Za-z0-9][A-Za-z0-9._-]*$`，同一 workspace 内唯一）与
  `kind`（`git` / `p4` / `svn`）；schema 按 kind 强制必填字段并拒绝跨 kind 字段：
  - `git`：`url`（必填）、`ref`（branch/tag，缺省远端默认分支）、`token_env`
    （仅 http(s) 认证，env 名间接寻址）。
  - `svn`：`repository_url`（必填）、`revision`（可选 pin）。
  - `p4`：`depot_path`（必填，通常以 `/...` 结尾）、`port`、`user_env`、
    `ticket_env`/`password_env`、`revision`（changelist pin）。
  - 通用：`max_mb`（可选，默认 512；物化后超上限即判失败并清理）。
- 连接信息只能来自 `config.yaml`；trigger payload 任何字段都不能注入或改写辅助仓库
  （与 SVN trigger “configured repository_url wins” 同一原则）。

**物化约定**（`packages/vcs/src/context-repos.ts` `materializeContextRepositories`）：

- 每次 run 在确认存在变更文件后全新物化（先 wipe 再拉取），不做跨 run 缓存；
  目标目录 `<run>/context-repos/<alias>`；物化前清扫
  不在当前配置 alias 集合内的残留目录，失败 alias 的目录在 catch 中清理。
- git：`git clone --depth 1 [--branch <ref>]`；token 经 `GIT_CONFIG_COUNT/KEY/VALUE`
  环境变量注入 `http.extraHeader`（scheme 与 adapter 一致用 `token`），既不进 argv
  进程表也不写入 `.git/config`；clone 每次重试前重建空目录，避免部分检出导致重试必败。
- svn：未 pin 时先用 `svn info --show-item revision` 解析数字 HEAD，再按该 revision
  执行 `svn export --force --quiet --non-interactive --no-auth-cache --revision N`。
  每次导出重试前重建空目录；解析失败则该 alias 失败，避免记录的版本与内容不一致。
- p4：与 adapter 共享 `isP4TrustError`/`isP4FingerprintChangedError`/`isP4DeleteAction`/
  `isP4AuthenticationError` 判定（`packages/vcs/src/p4.ts` 导出）；任意命令遇 trust 错误
  先 `p4 trust -y`、指纹变更回退 `p4 trust -y -f` 后重试一次，认证失败（含 session/ticket
  过期）且配置了 password/ticket 时 `p4 login`（stdin 送密）后重试一次；用
  `p4 files -e <depot>[@rev]` 列文件（跳过 delete/`move/delete`），以有界并发
  （4）逐文件 `p4 print -q` 按字节原样导出（buffer stdout，支持 binary），
  **不执行 `p4 sync`**；文件数上限 5000，字节在导出循环内累计、超 `max_mb` 立即中止。
- 所有 VCS 子进程带 10 分钟超时（SIGKILL）；多仓库以有界并发（3）物化；
  CLI 调用经共享 `withTransientIoRetry` 分类器重试瞬时 IO 错误。
- 单仓库失败隔离：告警 + 结果记 `status: failed`，不阻塞评审，其余仓库照常物化；
  失败的 alias 不出现在挂载与 prompt 中。
- 物化后统计 fileCount/totalBytes；超过 `max_mb` 判失败并删除目录，错误信息给出
  可操作指引（收窄 depot_path/repository_url/ref 或调大 max_mb）。

**暴露面**（`packages/server/src/review-orchestrator.ts`）：

- 仅 agent 路径（`sandbox` + `agentAdapter`）物化；直连 LLM 路径不物化（无 shell 可消费）。
- 容器沙箱经 `extraMounts` 只读挂载到 `/workspace/context-repos/<alias>`；native 沙箱
  直接读 host 路径。每个 agent pass（含修复/上下文 follow-up）都带同一组挂载。
- task prompt 在 diff 之后列出可用 alias、kind、已解析 revision 与沙箱路径，并约束
  “problem 仍必须锚定本次变更文件，辅助仓库只作 supporting evidence”。
- `aicr.fetch_more_context` 约定不变，仍只服务主仓库；辅助仓库内容经只读文件系统访问。
- `ReviewOrchestrationResult.contextRepositories` 记录每个 alias 的
  status/resolvedRevision/fileCount/totalBytes，并经 `summarizeReviewOrchestrationForWebhook`
  进入 webhook 响应与 run 快照，供可观测性与排障。
- 注意：`workspaces.cache.max_total_gb` 当前无运行时执行，`context-repos` 目录不受其约束；
  运维需按 workspace 数 × `max_mb` 估算 `/app/workspaces` 卷容量。

### 3.3 Compression 与上下文管理

AICR 采用**两层上下文管理**，两者互补：

#### 3.3.1 AICR 侧 Diff 压缩（review model 看到之前）

- 压缩先尝试用本地渲染保留全部文本改动行和文件路径。全部变更块在配置的数量和输入预算内时，直接交给评审模型。
  需要用模型摘要时，单次 diff 压缩最多发出 16 次摘要模型请求，
  其中包含重试和切换模型。文件按其优先级最高的变更块排序。未生成模型摘要的文件保留文件状态和变更块数，
  选中的原始变更块继续按输入预算保留。
- 触发阈值由 token 预算与输入占比共同决定。
- 当 `compression` 配置缺失时，bootstrap 从 review model 的 `contextWindow` 派生默认配置
  （`toDefaultCompressionConfig`：`trigger_tokens = min(131072, max(8192, floor(contextWindow × 0.6)))`，
  无 `contextWindow` 时取 131072；`max_input_ratio: 0.6`、`keep_hunks_top_k: 30`、`context_lines: 5`），
  确保大型 PR/changelist 不会因为未配置而溢出。
- `estimateTokens` 需要正确处理 CJK 字符，避免低估上下文成本。
- 压缩输出必须保留文件级摘要、关键 hunk 与足够的定位上下文。
- 是否压缩、选择哪些 hunk、使用哪个 summarize model 都应可配置。

#### 3.3.2 Agent 运行时上下文自动压缩（conversation 级）

- agent CLI（Kilo / opencode / Zoo / Claude Code）在 review 期间通过工具调用、文件读取
  等持续积累对话上下文。如果超出 model context window，provider 返回 `ContextOverflowError`
  导致整个 review 失败。
- `agent.context_compaction`（默认启用）将各 agent 原生的 auto-compaction 设置注入生成的配置：
  - **Kilo**：`kilo.json` 的 `compaction.auto` / `threshold_percent` / `prune`。
    Kilo 只为**声明了 contextWindow 的 model** 跟踪并自动压缩，因此必须启用
    `llm.model_catalog`（或在 `overrides` 中设置 `context_window`）让 contextWindow 注入 model 信息。
  - **opencode**：`compaction.auto` / `prune`（`prune` 仅 v1 生效；v2 归一化时作为不支持的旧设置丢弃）。
  - **Zoo**：`autoCondenseContext` / `condenseContextPercentThreshold`，写入 Zoo Code 当前 `.roo/settings.json` 兼容路径。
  - **pi**：只注入 `settings.json` 的 `compaction.enabled`；触发时机与阈值由 CLI 管理，manifest 记为 delegated。
  - **oh-my-pi**：注入 `config.yml` 的 `compaction.enabled` / `thresholdPercent`，manifest 记为 injected。
  - **Claude Code**：默认自动压缩（delegated，不注入额外配置）。
  - **Copilot CLI**：无上下文管理面（not_applicable）。
- manifest 记录 `contextCompaction.{enabled,mode}`（`injected` / `delegated` / `not_applicable`）。
- `agent.web_search`（默认关闭）治理各 agent 内置搜索工具：omp 自身默认启用 web_search 且免凭据
  抓取器（duckduckgo/startpage 等）开箱可用，kilo/opencode/claude-code/copilot-cli 也各自内置搜索
  工具且在 `--auto`/skip-permissions/allow-all 自动批准下默认可达，因此 AICR 对支持配置面的 agent
  **始终**物化显式开关保证评审默认封闭。映射面：omp 写 `config.yml` 的 `web_search.enabled` +
  `providers.webSearchOrder/webSearchExclude/webSearchTimeoutSeconds` + 自托管 `searxng.*`；kilo 写
  `kilo.json` 的 `permission.websearch: allow/deny` 并以 `KILO_ENABLE_EXA=1` 激活（只接受 Exa；
  v7.2.40 registry 仅 kilo provider 或该 flag 下才向模型提供工具）；opencode 写 `opencode.json` 的
  `permission.websearch`，按 `providers` 顺序选择第一个 Exa/Parallel，并以对应的
  `OPENCODE_ENABLE_*` + `OPENCODE_WEBSEARCH_PROVIDER` 激活（未列 provider 时仅有 Parallel
  凭据才选 Parallel，否则选 Exa）；v2 不再读取这些激活 env，`websearch` 工具与其 provider 默认注册并可匿名
  调用，因此 v2 bundle 始终写 deny 规则并以配置 `websearch: false` 隐藏工具（启用时写 `websearch.provider`
  选择后端，verified v2.4.0）；claude-code 禁用时追加 `--disallowedTools WebSearch`
  （引擎为 Anthropic 自有后端）；
  copilot-cli 禁用时追加 `--excluded-tools=web_search,web_fetch`（Copilot 订阅后端；`--deny-url`
  只门控 shell/web-fetch，管不到 `web_search`，verified v1.0.80）。凭据走 env 名间接
  寻址：`credentials` 把 provider id 映射到宿主机 env 名（如 `tavily: AICR_SEARCH_TAVILY_KEY`），
  adapter 注入 agent 原生 env（`TAVILY_API_KEY`/`EXA_API_KEY`/`PARALLEL_API_KEY` 等）的 `${VAR}`
  引用，密钥不落盘，且禁用搜索时不注入任何搜索凭据；仅支持已验证 env 名的 provider（OAuth 型在每次运行临时生成的
  `PI_CODING_AGENT_DIR` 内无 auth store，天然不可用）。单个 agent 用不到的字段以启动告警 +
  manifest 降级的方式跳过（不硬失败，便于一份全局配置服务混合 agent 的 workspace）。manifest 记录
  `webSearch.{enabled,mode}`（omp/kilo/opencode 为 `injected`，claude-code/copilot-cli 为
  `delegated`（仅开关、引擎归 CLI 自有后端），zoo/pi 为 `not_applicable`）。
- 当 agent 运行仍然触发上下文溢出（例如首轮 task 本身已超限），orchestrator 检测到
  `ContextOverflowError` / `context length exceeded` 模式后抛出 `AgentContextOverflowError`，
  携带 model limit、requested tokens 与可操作修复建议（启用 model_catalog / 配置 compression /
  缩小 diff scope），而不是裸 `review_orchestration_failed`。
- 新评审通过内置 v2 DAG 运行，任务使用固定的配置版本和源码。模型请求由宿主发送并记录，
  评审节点通过沙箱读取固定输入。模型窗口、压缩与重试见[内置 Agent 运行时](builtin-agent-runtime.md)。

### 3.4 Secrets Scrubber

- Scrubber 在进入 prompt 前执行一次，在 problems / summary 输出前再执行一次。
- 检测策略包含：
  - 明确规则匹配
  - 熵检测
  - 常见键值对模式
- Scrubber 是安全兜底，不替代调用方的最小暴露原则。
- 日志、模板渲染和错误信息都要走同样的脱敏边界。

### 3.5 LLM Gateway、Fallback 与预算

- LLM 调用经统一 gateway 进入 provider client。
- 单次调用层支持 bounded retry，尊重 `Retry-After`。
- provider fallback chain 与队列 retry 是两层不同机制，不要混用。
- provider 明确返回余额不足、周期额度耗尽、套餐失效或 spend limit 时，继续重试同一模型
  不会恢复服务：gateway 立即切到 `llm.model_chain` 下一条；普通 429、
  `RESOURCE_EXHAUSTED`、throttling 或共享容量不足仍按 bounded retry 处理，不能仅凭 HTTP
  状态码误判为长期额度耗尽。400/402 也可能携带明确额度错误，必须按业务码和消息分类。
- agent 路径不经过 gateway，因此 orchestrator 必须对 CLI 的终端流事件、错误信封和非零退出
  采用同一保守分类；命中后以完整充实的下一条 `ModelSpec` 重新物化 runtime bundle 并重跑，
  成功结果记录实际 provider/model 与跨模型 `fallbackCount`。所有候选耗尽时保留最后一个原始
  错误到 `LlmFallbackExhaustedError`，方便 webhook 日志定位真正的额度原因。
- 每日预算、每 provider 覆盖与速率限制独立配置。
- provider 兼容层要对外暴露统一模型抽象，而不是把厂商字段散落到上层编排代码。
- **按 token 类别的成本估算**：`ChatCompletionUsage` 携带 `cachedPromptTokens`（缓存命中的输入）
  与 `cacheCreationTokens`（缓存写入，Anthropic）。gateway 的 `estimateCost` 用 catalog 的
  `costCacheReadPerMTok` / `costCacheWritePerMTok` 对缓存 token 计费（缺失时回退输入价），再叠加
  非缓存输入与输出价；只有完全无 catalog 价格时才回落到 `(tokens/1000)*0.002` 占位估算。`promptTokens`
  语义统一为“总输入（含缓存命中）”，由 provider extractor 归一化（Anthropic 把 `cache_read_input_tokens`
  折进 `promptTokens`），保证 `nonCachedInput = promptTokens - cachedPromptTokens` 在所有 provider 下成立。
- **两条 review 路径的 usage 透传口径**：review 编排有两条调用路径，dashboard 的 token 统计必须正确区分。
  直连 LLM 路径（无 `sandbox`+`agentAdapter`）调用 `options.llm.complete()`，返回的 `ChatCompletionResult.usage`
  是 provider 真实上报值，经 `summarizeReviewOrchestrationForWebhook` → `ReviewOrchestrationWebhookSummary.llmUsage`
  透传到 `persistReviewRunToStore`，写入 `llm_usage.tokens_in/out/total` 及缓存拆分列
  `cached_tokens`/`cache_creation_tokens`（`usageSource: "llm_gateway"`）。
  agent 路径（默认 `agent.default: "kilo"`）在子进程内消耗 token，**不经过本项目 gateway**；token 仅能从
  agent stdout 的 JSON 流解析——kilo（基于 opencode）每个模型回合发一个 `step-finish` 事件，字段为
  `tokens.{total,input,output,reasoning,cache.{read,write}}` 与 `cost`（浮点 USD）；opencode v2 沿用同一事件
  形状（verified v2.4.0）。kilo 的计数是**互斥**口径：
  `input` 是非缓存输入，`cache.read/write` 单列，`total = input + output + reasoning + cache.read + cache.write`。
  `extractKiloJsonStreamContent` 跨回合累加原始计数后，按项目统一约定折算成 `ChatCompletionUsage`：
  `promptTokens = input + cache.read + cache.write`（含缓存的总输入）、`completionTokens = output + reasoning`
  （含推理的总输出），从而保证 `promptTokens + completionTokens == total` 且
  `nonCachedInput = promptTokens - cachedPromptTokens - cacheCreationTokens == input`，与直连路径口径一致；
  挂到该次 completion 的 `llmResult.usage`。`runReviewOrchestration` 还必须把一次 review 内的首次调用、
  上下文/格式修复调用和最终直连 LLM 兜底的 usage、cost、request/retry/fallback 全部累加到 run 级结果；
  只保留最终 completion 会漏掉此前已经计费的绝大多数 token。usage 全来自 agent 时标记
  `"agent_stdout"`，全来自直连 gateway 时标记 `"llm_gateway"`，两者都有时标记 `"mixed"`。
  agent 路径的 `estimatedCostUsd` 取 agent 上报的 cost（kilo `step-finish` cost、pi/omp
  `message_end.message.usage.cost.total`、Claude `total_cost_usd`）；当上报值为 0 或缺失而 usage 可解析时，
  回落到 AICR 自算的 `estimateCost(usage, extractModelPricing(model))`（与 gateway 同一实现，含无价格时的
  `(tokens/1000)*0.002` 占位估算），避免注入 models.json/models.yml 的占位 cost 0 被原样记账为免费。
  订阅制 provider（如 models.dev 的 `zhipuai-coding-plan`）每 token 价格本就是 0，此时 0 是真值而非占位。
  当 agent 路径未发出可解析的 usage 事件时（如非 kilo agent 或输出被截断），该次调用不臆造 usage；
  若整个 run 都没有真实 usage，dashboard 的 `llm_usage` token 列显示 0/—，同时
  `review_runs.prompt_token_estimate`（本地 prompt 估算，独立存储、不混入 `llm_usage`）作为旁显参考值。
  **不要把 `promptTokenEstimate` 当作真实 usage 写入 `llm_usage.tokensTotal`**。

### 3.6 Prompt Manager 与 AI 资产装配

- 常驻仓库规则只放在 `AGENTS.md`；`AGENTS.md` 与 `.agents/skills/` 是跨工具共享真源。
- 任务流程放在 `.agents/skills/*/SKILL.md`；较长约定按具体触发条件读取引用。
- 坑点和来源入口只做主题导航，不要求通读全部条目；验证命令统一放在
  `AGENTS.repository-baseline.md`。
- Claude / Zoo / Kilo / Copilot 等私有格式只做桥接，不维护重复正文；共享规则写在
  canonical 层，工具私有文件只保留最小差异。
- 历史阶段说明放在 `docs/ai/milestones/*.md`。
- Prompt Manager 负责发现、筛选、排序和合并 repo-local AI 资产。
- 保护性规则必须稳定压在更具体但较弱的项目规则之上。

#### 3.6.1 repo-local AI 资产发现与冲突处理

- 自动发现 `AGENTS.md`、path-specific instructions 和 Agent Skills。
- 技能命名以能力/工作流命名，不使用 `M0`、`M1` 之类阶段编号。
- 需要检测并记录：
  - 重名 skills
  - 重叠 path instructions
  - alias/桥接文件与 canonical 资产的冲突
- 只对当前 review 路径相关的 repo-local 规则做激活，避免把全仓规则一次性塞进主 prompt。

#### 3.6.2 默认评审 prompt 上下文策略

- Diff hunks 不够用于准确评审。默认 prompt 强制要求 agent 在报告任何问题前
  主动读取完整变更文件、接口/类型定义、调用方/被调用方、配置和 schema。
- agent 必须使用 `aicr.fetch_more_context` 或 shell 只读工具（`rg`、`fd`、`bat`
  等现代工具，完整清单见 `.agents/skills/modern-cli-toolkit/`）
  获取相关代码，不允许仅基于 diff 片段发表猜测性问题。
- 当无法获取验证所需的上下文时：高影响问题可附带不确定性声明报告；中低影响问题
  应跳过。
- 默认 prompt 复用既有 mission、review policy 和 problem policy，并在单一
  `<output_discipline>` 段收敛输出克制规则，避免用多个近义段落重复同一要求。
- problem、summary 与 stdout 工作笔记都以发现的问题为中心，不枚举、不叙述检查过但没
  问题的部分；无 actionable problem 时 `aicr.skip` 即完整输出。
- `buildJsonToolContract()`、MCP `aicr.fetch_more_context` 等工具描述已对齐
  这一策略，在 JSON 格式指引和工具元数据层面都要求先读后报、输出聚焦问题。

#### 3.6.3 Agent Runtime Bundle

- 每次 run 在隔离 `agent/` 目录物化整套 runtime bundle：
  - LLM 配置
  - MCP 配置
  - 生效中的 instructions
  - 生效中的 skills
  - env 注入
  - manifest / 审计信息
- 代码真源：`packages/agents/src/runtime-bundle.ts`。
- `materializeRuntimeBundle()` 接受 adapter、model、instructions、skills、mcpTools 和 env 变量，输出完整文件集和 `manifest.json`。
- orchestrator 在 `runAgentReview` 中调用 `materializeRuntimeBundle` 替代原来的 `adapter.materializeConfig`，确保每次 agent run 都有完整 bundle。
- 不得修改开发者的全局 Agent CLI 配置目录。
- 适配器原生支持不足时，可以降级为：
  - 注入简版 skill 摘要到 prompt
  - 把完整 skill 文件作为只读资源挂载
  - 用 stdout tool-call 作为兼容回退
- MCP 工具名必须来自注册表，而不是从 prompt 文本反推。
- Runtime bundle 当前默认物化本地 stdio `aicr-output` MCP server；`@aicr/mcp-output` 也支持显式启动的本地 Streamable HTTP endpoint（`--transport http`），复用同一工具注册表和 `.aicr-output-state.json` 约定。
- 原生接入面接线（2026-08 起，对照各 CLI 当期官方文档核验）：
  - **instructions**：合并写成工作目录根部 `AGENTS.md`（Kilo/OpenCode/Copilot CLI/Zoo 均原生自动加载；pi 在 trust 判定之前也加载 cwd/祖先 `AGENTS.md`，oh-my-pi 经规则发现原生加载）；Claude Code 另写 `CLAUDE.md`（内容为 `@AGENTS.md` 导入）。`instructions/` 保留逐来源副本供 manifest/审计使用，不再通过 Kilo/OpenCode `instructions` glob 重复加载同一内容；归一化后的文件或 skill 路径冲突直接报错，禁止静默覆盖。OpenCode v2 关闭项目发现后不再读取 bundle 根的 `AGENTS.md`，orchestrator 把同一内容镜像到本次运行隔离的 `XDG_CONFIG_HOME/opencode/AGENTS.md`（v2 仍加载的全局指令文件，manifest `nativeSurfaces.instructions` 同步记录该镜像面）。
  - **skills**：统一物化为标准布局 `.agents/skills/<name>/SKILL.md`（OpenCode、Copilot CLI、oh-my-pi 原生发现；Kilo 经 kilo.json `skills.paths` 指向同一目录；pi 原生发现但项目级 skills 受 trust 门控，headless 必须 `--approve` 才会加载——bundle 目录完全由 AICR 物化，trust 是安全的）；Claude Code 另写 `.claude/skills/<name>/SKILL.md` 副本。opencode.json 加 `permission.skill: {"*": "allow"}` 避免 headless 技能加载被交互确认卡住；OpenCode v2 另写配置 `skills: [".agents/skills"]`，因为关闭项目发现后目录扫描不再覆盖它。
  - **MCP**：kilo 经 `kilo.json` `mcp` 段、opencode 经 `opencode.json` `mcp` 段接线（v2 条目另设 `codemode: false`，否则其工具只能经 Code Mode 的 `execute` 调用，事件流里也只剩 `execute`）；Claude Code 经 `--mcp-config <inline-json> --strict-mcp-config`（与用户/项目 MCP 配置隔离）；Copilot CLI 经 `--additional-mcp-config=<inline-json>`；oh-my-pi 原生支持 MCP，经 `$PI_CODING_AGENT_DIR/mcp.json` 接线（工具以 `mcp__<server>_<tool>` 暴露，命中现有 `<prefix>_aicr_<tool>` 归一化规则）；**pi 无内置 MCP（上游明确的设计决策）**，runtime bundle 生成用户级扩展 `.pi-agent/extensions/aicr-output.ts`。扩展 factory 只注册生命周期 handler；`session_start` 中启动 stdio JSON-RPC 子进程、完成发现并以 `pi_aicr_<tool>` 注册，`session_shutdown` 回收子进程。server 规格经 `AICR_PI_MCP_SERVERS` env 传入扩展。canonical `{type:"local",command:[...]}` 形态由 `packages/agents/src/mcp-config.ts` 转换为各家原生形态（claude stdio 的 `command`/`args` 拆分、copilot local 的 `command`/`args`/`tools`、omp 的 `command`+`args`+`env` / http `url`+`headers`）。
  - orchestrator 给 `aicr-output` server 注入 `AICR_OUTPUT_STATE_PATH` 绝对路径（native 沙箱用宿主 agent 目录，docker 沙箱固定 `/workspace/agent/...`），状态文件落点不再依赖宿主 CLI 拉起 MCP server 时的 cwd。server 脚本路径同样按沙箱类型改写：容器沙箱用 runtime 镜像内的 `/app/packages/mcp-output/dist/server.js`，native 沙箱改写为相对本模块解析的宿主 `packages/mcp-output/dist/server.js`（`adaptMcpServersForSandbox`），否则 MCP server 在 native 沙箱内启动失败、agent 静默退化为 stdout JSON 约定。同一注入模式用于 pi/oh-my-pi 的 `PI_CODING_AGENT_DIR`：其值必须是沙箱可见路径（容器固定 `/workspace/agent/.pi-agent` 或 `.omp-agent`），由 orchestrator 在已知沙箱 workdir 后注入，而不是由适配器在 host 侧物化。
  - manifest 增加 `nativeSurfaces.{instructions,skills,mcp}` 记录实际接线面；无原生面的 adapter（如 zoo 的 MCP）显式记为 `none` 而不是静默走 prompt-only。适配器支持多个 CLI 主版本时（OpenCode），manifest 与 bundle 结果另记 `cliMajorVersion`，标明本次生成所用的契约。

### 3.7 历史记录：外部 Agent 与模型翻译

本节记录已退役的外部 Agent。当前配置、评审和扩展见[内置 Agent 运行时](builtin-agent-runtime.md)。

- `AgentAdapter` 统一封装 Kilo、Claude Code、OpenCode、Zoo、Copilot CLI 等外部 agent。
- 每个 adapter 都要显式说明支持能力：
  - 模型配置
  - 原生 MCP
  - 原生 skill 目录
  - repo instructions
  - 隔离 HOME
  - stdout fallback
- 不支持的能力需要在 manifest 和测试中显式降级，不能静默丢弃。

#### 3.7.1 适配目标

- Kilo Code 是部署与端到端验收的首要目标。
- Claude Code、OpenCode、Zoo、Copilot CLI、pi、oh-my-pi 作为并行适配面。
- 新 adapter 应尽量复用 runtime bundle 物化与 sandbox contract，而不是重新发明一套配置树。

#### 3.7.2 调用约定

- adapter 的输入至少包括：工作目录、模型、工具、超时、skill/instruction 层和输出收集器。
- adapter 的输出要么是 MCP 工具调用结果，要么是兼容回退解析后的同构结果。
- 工具调用与普通文本输出必须分流处理。
- Zoo Code adapter 对外 `AgentKind` 使用 `zoo`；按 2026-07-02 核验的上游源码，CLI 二进制和项目配置路径仍沿用 `roo` / `.roo` / `.roomodes` 兼容面，因此不要臆造 `.zoo` 路径或 `zoo` 二进制。
- 各 CLI 调用面（2026-08 对照当期官方文档核验；改动 adapter 前先复核官方 CLI 参考，不要沿用记忆里的 flag）：
  - **Kilo**：`kilo run --auto --format json --dir <agentDir> [--model p/m] [--variant effort]`；NDJSON 事件流由 orchestrator 提取正文/工具调用/用量/成本。
  - **OpenCode**：适配器按目标执行环境探测 `<binary> --version` 判定 CLI 主版本（v1 只输出版本号，v2 输出 `opencode v2.4.0`；`cliMajorVersion` 可显式固定，从未探测时按 v1）。orchestrator 通过 `resolveRunIsolation(..., { probeVersion })` 在原生或容器沙箱内使用本次运行的隔离目录探测，容器结果按镜像或沙箱实例缓存；本次解析的 `cliMajorVersion` 贯穿隔离、bundle 物化与 `buildCommand`。v1：`opencode --pure run --format json --auto --dir <agentDir> [--model provider/model] [--variant effort]`（`--pure` 禁用 runtime bundle 之外的外部插件；`--cwd`/`--timeout` 不是 `run` 的 flag）；项目根 `opencode.json` 由 sandbox cwd/`--dir` 原生发现，不把 host absolute path 写进 `OPENCODE_CONFIG`。v2（verified v2.4.0）：`opencode run --format json --standalone [--auto] [--model provider/model#variant]`，没有 `--pure`/`--dir`/`--variant`；`--standalone` 让本次运行使用继承 bundle 环境的私有 server，而不是共享的后台 service。因 v2 `Variant.resolve` 按协议生成子集（如 `@ai-sdk/openai-compatible` 仅含 `low|medium|high`），v2 配置显式物化 `models.<id>.variants` 防止 `VariantUnavailableError`；v2 另过滤布尔型 `interleaved`（保留字符串字段名）、关闭 `automations`，并通过 `OPENCODE_DISABLE_MODELS_FETCH=1` 与 `OPENCODE_FILEWATCHER_DISABLE=1` 停掉一次性运行中的后台 catalog 拉取与文件监听（不再输出 v2 已不读取的 `OPENCODE_DISABLE_TERMINAL_TITLE`/`OPENCODE_DISABLE_LSP_DOWNLOAD`）。v2 的 `run` 以 `$PWD` 优先于 cwd 定位目录，并从工作目录逐级向上到文件系统根查找 `.opencode`/`.claude`/`.agents`/`opencode.json`，因此 `resolveRunIsolation` 让 orchestrator 注入与 cwd 一致的 `PWD`、以沙箱可见路径显式传入 `OPENCODE_CONFIG` 并设置 `OPENCODE_CONFIG_PROJECT_DISABLE=1`。v1 形状的 `provider`/`permission`/`mcp`/`compaction`/`skills` 块在 v2 由其加载器归一化，bundle 不重复实现迁移。两代 JSON 流的 `text` / `tool_use` 数据均位于 `part`，`step_finish` 承载 usage/cost，orchestrator 兼容解析这些事件；非零退出时总是提取流内最后一个 `error` 事件（保留 `error.type` 与有界 `error.response.body`，即使 `stderr` 有告警也不丢失，且两者均空时回退有界纯文本 `stdout`），驱动上下文溢出识别与持久配额错误（`provider.quota`/`budget-limit`/`free-limit`/`go-limit` 等）的模型链回退。
  - **Claude Code**：`claude -p --output-format json [--model] [--effort] [--dangerously-skip-permissions] [--mcp-config json --strict-mcp-config]`，prompt 经 stdin 管道传入；stdout 的 result 信封由 orchestrator 解出正文/`usage`/`total_cost_usd`/`num_turns`。`--timeout`/`--cwd`/`--thinking` 不是通用会话 flag（已移除）；thinking 预算走 `MAX_THINKING_TOKENS`（自适应推理模型需同时设 `CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING=1`），输出上限走 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`，beta header 走 `ANTHROPIC_BETAS`；`ANTHROPIC_VERSION`/`ANTHROPIC_MAX_TOKENS`/`ANTHROPIC_THINKING_BUDGET_TOKENS`/`ANTHROPIC_BETA` 均不存在于 Claude Code 环境面。沙箱一次性 run 另设 `DISABLE_AUTOUPDATER`/`DISABLE_TELEMETRY`/`DISABLE_ERROR_REPORTING`/`CLAUDE_CODE_DISABLE_TERMINAL_TITLE`。
  - **Copilot CLI**：面向当前 `copilot` 二进制（`gh copilot suggest` 扩展已弃用）：`copilot --prompt <task> --silent --no-ask-user --no-color --no-auto-update [--model=m] [--effort=e] [--allow-all-tools --allow-all-paths] [--additional-mcp-config=json]`；headless 认证用 `COPILOT_GITHUB_TOKEN`（优先级高于 `GH_TOKEN`/`GITHUB_TOKEN`）。
  - **pi**：`pi --mode json --approve --no-session [--model provider/id] [--thinking level] -- <task>`；prompt 走位置参数，适配器 `buildStdin()` 返回空串避免 stdin 双写。`--approve` 让 bundle 目录的项目级 `.agents/skills` 在 headless 下通过 trust 门控；`--no-session` 保持一次性 run 无会话残留。配置目录隔离靠 orchestrator 注入的 `PI_CODING_AGENT_DIR`（指向 bundle `.pi-agent/`，含 models.json/settings.json/桥接扩展），另设 `PI_OFFLINE=1`（关更新检查与安装遥测）/`PI_TELEMETRY=0`。
  - **oh-my-pi**（pi fork）：`omp -p --mode json --auto-approve --no-session [--model provider/id] [--thinking level] -- <task>`；同样位置参数 + 空 stdin。`PI_CODING_AGENT_DIR` 指向 bundle `.omp-agent/`（models.yml/config.yml/mcp.json），原生 MCP 与 `.agents/skills` 发现无需额外 trust 处理。
  - pi 与 oh-my-pi 输出同族 NDJSON 事件流（`session` 头 + `agent_start`/`turn_*`/`message_*`/`tool_execution_*`/`compaction_*`），orchestrator 用共享提取器：正文取 `message_end` 的 assistant 文本块，usage 只聚合 `message_end.message.usage`（disjoint 计数器，与 kilo 同款折叠），工具调用取 `tool_execution_start` 的 `toolName`/`args`；`message_update` 的累计快照不混入求和。终态 assistant 消息 `stopReason: "error"` 时抛出 `Agent stream error`，让上下文溢出分类与 kilo 顶层 `error` 事件行为一致。
  - 把 task 放进单个参数的 adapter 通过 `taskTransport: "argv"` 声明传输方式。orchestrator 在任务超过平台安全预算时把完整内容写入 bundle 根部 `.aicr-task.md`，仅传递要求读取该文件的短 prompt；每轮运行先删除旧交接文件。Linux 的单参数上限是 128 KiB，Windows native 的完整命令行上限约 32K UTF-16 code units，因此两条路径使用不同安全预算。stdin adapter 不走文件交接。
  - effort 映射：AICR `minimal` 档对 Claude Code/Copilot CLI 均映射为 `low`（两家都接受 `low/medium/high/xhigh/max`）；pi/oh-my-pi 原生接受 `off/minimal/low/medium/high/xhigh/max`，AICR 档位直接透传，无映射损耗。

#### 3.7.3 ModelSpec 翻译

- 统一抽象 `ModelSpec` / `thinkingLevel` / provider 级覆盖配置。
- 再按 provider 翻译为 Azure、Vertex、Bedrock、OpenAI-compatible、Anthropic、Gemini 等原生字段。
- 可选字段传递时需注意 `exactOptionalPropertyTypes`，避免直接写入 `undefined`。
- Reasoning effort 档位为 `minimal/low/medium/high/max`：direct-LLM 路径按
  `reasoningEffort ?? defaultReasoningEffort ?? thinkingLevel` 解析为请求体
  `reasoning_effort`（`thinkingLevel: max` 映射为 `max`）；Kilo adapter 会把
  `supportedReasoningEfforts` ∪ `{defaultReasoningEffort, reasoningEffort}` 物化为
  `.kilo/kilo.json` 模型条目的 `variants`，并在存在
  `defaultReasoningEffort ?? reasoningEffort` 时给 `kilo run` 追加 `--variant <effort>`
  （Kilo ≥7 的 `--variant` 只有在模型条目定义了同名 `variants` 时才会生效）。

### 3.8 SandboxBackend

- 支持 native、docker、podman，保留 `docker_socket`、`k8s_pod` 与 `firecracker` 扩展位。
  `agent.sandbox.kind` 无默认值:未设置时自动探测引擎并允许回退 native;显式容器
  类型 preflight 不可用时任务失败,不静默降级 native(P4/H04)。
- 容器后端必须通过 allowlist 验证允许执行的命令。
- 容器 `--env-file` 必须位于挂载工作区之外的临时路径，运行后删除。
- 源码工作区默认只读挂载，agent 工作目录与临时目录隔离。
- 白名单、cwd、超时、网络/命令限制由 sandbox 统一守卫。
- Podman 与 Docker 要共享一套容器约定，而不是两套分叉实现。
- **超时必须杀整个进程树（含 `setsid` 逃逸的 worker）**：native/docker 后端超时时调用共享 `killProcessTree`（`packages/sandbox/src/process-tree.ts`）终止整棵后代进程，而非只杀直接子进程。Agent 二进制（如 Kilo）会 `setsid` 把 worker 子进程放进独立 session/进程组，因此仅 `detached: true` + `process.kill(-pid)` 杀进程组**不足以**覆盖它们——worker 会逃逸、被 reparent 到 PID 1 继续运行并持有继承的 stdio，导致 spawn promise 挂起、`durationMs` 远超 `agent.timeout_seconds`（实测 600s 配置跑到 700s–1640s），重试越拖越慢形成 CPU 耗尽死亡螺旋。Linux 下 `killProcessTree` 必须额外按 `/proc` 的 PPID 链遍历后代（`setsid` 不改 PPID）并逐个 kill（先深后浅），再叠加 `kill(-pid)` 进程组信号与 `proc.kill(signal)`；Windows 用 `taskkill /T /F`。配 SIGTERM→SIGKILL 级联与强制 resolve 兜底。`packages/sandbox/test/native.test.ts` 同时覆盖继承 stdio 的孙进程与 `setsid` worker 回归（后者 Linux-only）。
- **外层容器必须 `--init` 回收僵尸**：`deploy/deploy.sh` 用 `podman run -d --init` 启动服务（不要删 `--init`）。否则 Node 作为 PID 1 不会回收逃出沙箱 kill 的后代（如 #49 的 `setsid` worker），它们以 `Z` 状态堆积在 PID 1 下（生产实测 31 个），在退出前持续拖慢重试。`--init` 让 `tini`/`catatonit` 作为 PID 1 回收 reparent 的僵尸，是容器内 Node-as-PID-1 的标准修复。

#### 3.8.1 后端能力与边界

| 后端 | 状态 | 说明 |
| --- | --- | --- |
| `native` | 已交付 | 直接 spawn 子进程，不依赖容器引擎；适用开发环境或无容器权限的场景。 |
| `docker` | 已交付 | 通过 CLI 调用 Docker，支持镜像、allowlist、只读挂载、env-file 隔离。 |
| `podman` | 已交付 | 与 Docker 共享同一容器约定，CLI 解析为 `podman`；支持 rootless。 |
| `docker_socket` | 已交付（映射实现） | 复用 `docker` 后端的容器实现，仅 `kind` 标识不同；适用于通过 Unix socket 访问 Docker daemon 的场景，不额外引入 Docker Engine API 客户端。 |
| `docker` (nested) | 已验证 | 当 AICR 本身运行在 Podman/Docker 容器内时，通过挂载宿主机容器引擎 socket + Docker 静态二进制实现嵌套容器隔离。见 `docs/podman.md` "Nested container sandbox"。 |
| `k8s_pod` | 预留扩展位 | 尚未实现。计划通过 Kubernetes API 创建 Job Pod，挂载 source/agent/tmp 卷，流式回传日志。需要集群环境、`@kubernetes/client-node` 和有效的 kubeconfig。 |
| `firecracker` | 预留扩展位 | 尚未实现。计划通过 Firecracker API 创建 microVM，以块设备或 virtiofs 挂载 workspace，流式回传日志。需要 `firecracker` 二进制和 API socket。 |

### 3.9 输出通道、模板与 MCP 工具

- 输出分为：PR/MR 行级评论、summary、issue、IM 通知等。
- MCP 输出工具当前稳定集合为：
  - `aicr.report_problem`
  - `aicr.publish_summary`
  - `aicr.skip`
  - `aicr.fetch_more_context`
  - `aicr.try_blame`
  - `aicr.get_review_commits`
  - `aicr.get_review_context`
  - `aicr.search_code`（tgrep 索引搜索，见 §3.17）
- 审查元数据查询由 `packages/server/src/review-data.ts` 接入 VCS；原生 MCP 将请求记入
  `reviewDataRequests`，宿主查询后回填，JSON/stream 回退共用相同 handler。
  `get_review_commits` 的 ids/files/diffs/summary 四种投影支持分页及作者、仓库信息开关；
  Git 枚举完整 `base..head` 可达集合，独立于自动调度的 first-parent 元数据协议。
  无 base 只查 head，自动提交 `head_only` 同样限定 head；merge patch 与第一父提交比较。
  `summary` 为本页提交文件并集，完整汇总需要遍历全部页；响应超限显式失败，不截断 diff。
  游标绑定本次 review 和查询投影并签名；Git ref 在编排入口解析为固定 SHA。
  `get_review_context` 返回有效文件范围和端点，超过 1000 个文件时明确标记截断。
  PR/MR 事件保留 `sourceRepoRef`/`targetRepoRef`，缺失来源不冒充目标；commit 两端相同。
  字段和示例见双语 [MCP 工具](../site/src/content/docs/zh-cn/integrations/mcp-tools.md)。
- 尚未完全落地的工具（如 memory/skill recall）不能提前宣传为已实现能力。
- problem 约定保持最小稳定字段；`message` 讲问题与影响，`suggestion` 给修复建议。
- 模板渲染与最终发布由输出层统一控制，而不是让 agent 直写各平台方言。
- Agent CLI 的自由文本 stdout 不是正式审查结果；无法解析出 AICR tool payload 时先触发结构化修复重试，避免中间思考泄露到 IM 通知。
- `@aicr/mcp-output` 的 stdio 与 Streamable HTTP server 使用同一组稳定工具和 state file 约定；Kilo runtime bundle 默认仍走 stdio，HTTP endpoint 供支持远程/HTTP MCP 的客户端或本地集成测试显式启用。
- Kilo 等原生 MCP agent 写入 `.aicr-output-state.json` 后，orchestrator 必须读取其中的 problems / summaries / skip、`contextRequests` 和 `attributionRequests`；`contextRequests` 通过 VCS `fetchExtraContext` 执行，`attributionRequests` 通过 VCS `fetchAttribution` 执行，并回灌到 follow-up prompt，而不是只计数或发布“无法访问完整仓库代码”的摘要。
- Kilo JSON stream 中的 `tool_call` / `tool_use` 事件在 MCP state 缺失时作为兼容回退执行，确保 `aicr.fetch_more_context` 与 `aicr.try_blame` 不会因为 stdout 中没有最终 JSON payload 而丢失。
- 每次 agent run 启动前要清理旧 `.aicr-output-state.json`，避免上一次 repair pass 的工具状态污染下一次输出。
- 如果 Agent 结构化修复后的自由文本明确表示“无问题 / 无可审查代码”，orchestrator 会归一为 `aicr.skip`，避免把格式修复失败的 fallback 文案发布到 IM；若仍无法解析且不属于无问题语义，则改走直连 LLM 修复兜底。
- Summary 中声称“发现问题”但没有 `aicr.report_problem` 记录时，也视为未满足输出渠道规范并触发结构化修复，避免 `problemCount=0` 的问题被 `no_problems` 策略静默压掉。
- Skip reason 或 summary 要求人类补 diff/source context，或声称无法访问完整仓库/源码而无法验证时，orchestrator 也会修复为“只读命令检查已物化源码、`aicr.fetch_more_context` 补拉具体路径，或 `aicr.try_blame` 请求 VCS 归因”的流程，并在拿到上下文后要求最终结构化输出。
- 任一轮成功补取上下文后，problems、summary 和 skip 均视为临时结果；orchestrator 清除这些结果，把累计获取的源码、归因和元数据回灌后要求逐条复核。最后一轮 Agent 和直连 LLM 回退遵守相同规则。Agent 格式修复最多一次，上下文续审最多两次；仍未完成则转直连 LLM，直连阶段最多三次调用。只有失败的上下文请求不使已确认的问题失效。次数耗尽仍无经过复核的最终输出时抛出错误，不发布成功摘要、不保存发布检查点、不执行托管问题对账；触发器沿用独立错误通知路径。
- `aicr.fetch_more_context` 可用于缺失/过窄 diff 下的完整变更文件，以及为验证变更行所必需的窄范围相关文件；problem 仍必须锚定到本次变更的文件与行。
- IM 通知保持 `Review target` / `Summary` / `Problems` 分段结构，问题位置必须来自 `aicr.report_problem.file` 与 `line`。
- 复合输出 publisher 必须隔离单通道发布失败：某个 channel（例如 GitHub issue API 403）失败时记录 `DispatchResult.status=failed` 和告警日志，继续尝试后续 channel；只有成功发布的 dispatch 才使 run 状态成为 `published`，若全部 dispatch 都失败则 run 以 `skipped/output_dispatch_failed` 结束，而不是把触发器升级为 `review_orchestration_failed`。
- 支持回调的 IM 应用渠道（飞书应用群聊目标、企业微信应用显式收件人）的报告卡片可携带「重新评审」按钮：发送前发行仅含服务端不透明动作 ID 的卡片（24 小时有效，企业微信 `task_id` 与按钮 key 都只用动作 ID），平台发送回执（飞书 message_id / 企业微信 TaskId）落库绑定后点击才可消费；点击复验真实操作人、平台消息/任务标识、会话与命令绑定授权，同事务创建重评请求，重复点击返回原请求，转发、伪造来源、撤权与过期拒绝。webhook、appchat 等无回调渠道不显示按钮；协议依据见[来源记录](sources/im-integrations.md)，行为约定见[IM 集成设计](../design/im-integrations.md)。

#### 3.9.0 PR Review Summary 更新模式

- PR/MR review 通道（`gitea_pr_review`、`github_pr_review`）支持 `review_update_strategy` 配置：
  - `always_new`：每次推送创建新的 review/comment。
  - `update_existing`（默认）：查找 PR 上已有的 AICR 管理的 summary comment，通过 PATCH 更新而非新建。
- 更新模式下 summary comment 使用 HTML 注释标记（`<!-- aicr:managed=pr-review -->`、`<!-- aicr:problems=fp1,fp2 -->`）做身份识别与 fingerprint 跟踪；`problem-meta` 同时保留旧诊断、位置和范围，供后续语义复核。
- 问题分三类呈现：**Still Open**（指纹在旧 comment 和当前均存在）、**New**（仅当前存在，标注引入 commit）、**Resolved**（旧指纹消失且生命周期模型明确确认已修复，标记 ✅ 不删除）。旧指纹消失只生成候选：文件不在当前 review、旧元数据不足、模型调用失败或输出未确认时继续列为 open。Resolved 项优先显示元数据标题，旧 comment 无元数据时显示可读占位而不是 raw fingerprint。
- `publishProblem` 只缓冲问题；`publishSummary` 将所有问题、summary 和代码引用集中到一个 Markdown reply body。即使 PR review 通道只配置在 `line_comments` 路由下，也必须通过 summary flush 发布，避免缓冲问题丢失。
- 配置字段：`outputs.channels[].review_update_strategy`，类型 `always_new | update_existing`。

#### 3.9.1 `no_problems` 与 target 渲染

- `no_problems.action` 按全局 → channel → workspace 分层覆盖。
- 这是**每个通道**独立决策，不是整个复合 publisher 共享一个布尔值。
- 目标链接通过标准化 `target` 上下文渲染，不把所有 URL 都写成 `View PR`。
- 非 PR/MR 目标如果没有安全可用的链接，就只输出纯文本标签。

#### 3.9.2 Attribution 与只读上下文工具

- attribution 来源只能是事件、provider API 或只读 VCS 工具。
- agent 不得根据 commit message、diff 文本或昵称猜测作者。
- best-effort attribution 缺失时，必须显式返回 `not_found` / `partial`。
- `aicr.try_blame` 已作为只读 MCP 上下文工具落地：registry/server 暴露 schema，runtime bundle manifest 宣告工具，orchestrator 将 MCP state 的 `attributionRequests` 与 JSON stream 的 `tool_call` / `tool_use` 统一转换为 `VcsAdapter.fetchAttribution` 请求，并把 `ok` / `partial` / `not_found` 结果回灌 follow-up pass。
- `aicr.report_problem` 不接收 agent 自报 attribution；归因结果只作为经 AICR/VCS 验证的上下文，不进入默认 fingerprint。

#### 3.9.3 模板引擎

- 内置模板使用 Handlebars。
- workspace 可以覆盖模板，但变量约定要与内置模板对齐。
- 模板变量属于稳定约定的一部分，变更时需同步文档、测试与示例。

#### 3.9.4 作者解析与 @-mention

- 作者解析优先事件用户名，再补 display name、邮箱或 provider profile。
- IM bot channels（当前实现 `feishu_bot`、`wecom_bot`，未来可扩展 `dingtalk_bot`、`slack_bot` 等）的 mention 方言由输出层负责转换，各平台使用 `im-markdown.ts` 中对应的 `toXxxMarkdown()` transformer 适配 Markdown 子集。
- IM 发布恢复复用 journal 中的原卡片动作 ID，等待发送绑定后返回；动作的发行快照在未消费且未过期时阻止 GC。
  严格校验发布检查点，超限或写入失败停止新远端发送并保留最后有效 journal；缺少完整验收的恢复/授权行为见 [Plan.md](../../Plan.md)。
- 黑名单邮箱不能用于自动 mention。
- IM 总结要尽量输出 `@username (Display Name)` 这样的稳定格式；平台原生 mention tag（`<at>`、`<@user>` 等）由 `author-resolution.ts` 通过 `MentionChannelKind` 处理，模板只负责人类可读格式。

#### 3.9.5 Managed problem issue 生命周期

- managed problem issue 的创建、关闭与清理属于输出层职责。
- 最近问题列表受 `review.problem_issue.max_recent_issues` 控制。
- 零 problem 正常 review 的抑制逻辑，不能误伤错误报告、告警或生命周期回收。
- 支持 `issue_mode` 控制创建策略：
  - `consolidated`（默认）：一次分析的所有问题合并为一个 issue，基于 **target-aware scope fingerprint** 做生命周期管理。scope fingerprint 按审查目标区分：
    - **push 事件**：按批次（`channel + repo + headSha`）独立成 issue；同一次 push 的问题合并，不同 push 不会合并。
    - **pull request / MR**：按 PR 号（`channel + repo + pr_number`）归并；同一 PR 的更新复用同一个 issue（无 PR 号时回退到 headSha）。
    - **其他目标**：manual/scheduled 或未提供 `targetKind` 时回退到 `channel + repo`。
    - 当前 scope 创建或更新后，dispatcher 协调其他 consolidated scope 的旧 issue；这不是合并 scope，而是逐 fingerprint 回收已重新验证的问题。
  - `per_problem`：每个问题创建独立 issue，基于 fingerprint 做生命周期管理。
  - `per_commit`：按 commit scope fingerprint（`channel + repo + headSha`）创建 issue；不同 commit 的 issue 相互独立，禁止跨 scope 回收。
- `resolved_action` 支持：
  - `close`（默认）：关闭 issue。
  - `delete`：删除 issue（仅 Gitea）。
  - `mark_resolved`：在 issue 正文顶部添加 ✅ Resolved 标记并关闭。
  - `none`：不执行任何操作。
- consolidated 模式下 labels 使用最高严重级别，assignees 汇总所有关联负责人。
- `assign_committer`（默认 `true`）仅在创建时添加评审作者：事件 login →
  `outputs.author_resolution.email_mappings` → head commit API 的 `author.login` →
  push 保留的 `fallbackUsername`。GitHub 路径为 `/repos/{owner}/{repo}/commits/{headSha}`，
  Gitea/Forgejo 为 `/repos/{owner}/{repo}/git/commits/{headSha}`；查询使用输出仓库及凭据，
  每个 dispatcher 缓存进行中的请求及成功/失败结果。黑名单和关闭指派都会阻止作者查询与兜底，
  OWNERS 独立合并去重。仅明确的 422 assignee 校验失败允许去掉 assignees 重试一次；
  其他错误及重试失败向上传递。平台权限不足可能静默忽略指派，创建成功不等于指派成功。
  GitLab 目前仅有 `gitlab_mr_review`，未实现 issue 创建/指派。
  事件作者兼容边界与权限要求见[输出渠道规范](../output-channels.md#assignee-resolution)。
- managed issue 标题由输出层生成：
  - `per_problem`：前缀 + 严重级别 + 缩短位置 + 简短摘要。
  - `consolidated`：单问题复用 `per_problem` 格式；多问题使用前缀 + 最高严重级别 + 问题数 + 代表摘要。
- `aicr.publish_summary.title` 只影响 issue body 里的 summary heading，不控制 managed issue 标题。
- consolidated issue 支持 per-fingerprint 解决跟踪与 webhook 重放保护：
  - body 包含 `<!-- aicr:commit={headSha} -->`、`<!-- aicr:open_problems=fp1,fp2 -->` 和逐问题 `<!-- aicr:fp={fp} -->`；位置解析同时支持 `file:line` 与 `file:start-end`。
  - 同 scope 更新通过 VCS compare 验证顺序：ahead 时分类；相同 commit 不解决问题；behind/diverged 时跳过；compare 失败时更新但不分类。
  - 跨 scope 回收只用于 `consolidated`：必须同时存在存储 commit 与当前 head，并且 compare 明确确认当前 commit 位于存储 commit 之后；失败或未知结果都跳过。
  - 旧 issue 只接收其原有 `open_problems` 中仍存在的当前 fingerprint。已覆盖且消失的 fingerprint 先进入待复核集合，只有 `llm.triage_model_chain`（缺省继承代码分析链）明确确认后才进入 Resolved；未覆盖、诊断元数据不足或复核失败的 fingerprint 保持 open。只有 open fingerprint 归零时才执行 `resolved_action`。
  - 部分更新保留旧 scope fingerprint、当前验证 head 和原历史 summary；若 retained fingerprint 元数据无法解析，保守跳过重写。相同 scope 的竞态重复 issue 仍会回收。
  - 缺少新标记或原诊断的旧 body 在启用生命周期模型时无法安全复核，保持 open；不同 scope 也不使用旧版整 issue 回收捷径。
- 问题生命周期关闭必须同时通过 reviewed file-scope 守卫与模型复核：
  - 只有当前 review 实际重新分析了包含该问题的文件时，才允许标记已解决并关闭 managed issue。
  - `reconcileProblems` 通过第 3 参数 `{ reviewedFiles }` 接收 `changedPaths`。
  - per_problem body 嵌入 `<!-- aicr:file=<path> -->`；旧 body 解析 `Location: path:line` 回退。
  - consolidated body 通过 `parseConsolidatedBodyProblemInfo` 提取逐 fingerprint 的单行/范围位置，再由 `prepareStoredConsolidatedReconciliation` 处理普通与空结果审查。
  - `isFileCoveredByReview` 在 `reviewedFiles` 为空/未提供时兼容返回 true；文件不在非空 scope 或无法确定时返回 false。
  - 部分更新把未覆盖或模型未确认的旧 fingerprint 作为 retained open problem 写回 `open_problems` 和正文；只有已覆盖、当前结果缺失且模型明确确认的 fingerprint 才能进入 Resolved。
- GitHub managed problem issue 需要 `token_env` 指向具备 Issues read/write 权限的 PAT 或 GitHub App installation token；Webhook 的 `Issues` / `Issue comments` 事件订阅只控制入站事件，不授予 REST API 创建/更新 issue 的权限。

### 3.10 配置体系

- 配置 schema 的代码真源是 `packages/core/src/config.ts`。
- `parseConfigDocumentText` / `loadConfigFile` 的管线为原始 YAML → 内存旧格式转换 →
  一次 schema parse → secret 引用校验。原文限制为 1 MiB，保留从 1 开始的 source
  locations，拒绝重复键、循环别名和原型键；`config_version: 1` 作为元数据剥离，
  更高版本拒绝。旧 `fallback_chain`、`triage_fallback_chain` 和数组 `model_chain`
  转为命名分组，冲突或非法形状仍报错，输入对象与文件均不改写。
- P0 的 `config-source.ts` 提供来源合并、数据库实体投影及纯 changeset 操作。
  文件实体整体锁定，全局字段按叶子锁定，父路径写入也必须检查后代锁；数组整体替换。
  模型组 value 使用有序数组，其他实体使用对象，记录映射键与不可变 ID 一致。
  无效实体不能在合并中丢失；来源视图保留被文件遮盖的数据库字段值。
  `unset` 只移除数据库 override，文件有效值保持不变。
- `config-format.ts` 提供版本、错误码、revision、matcher 形状与实例身份的纯类型和校验规则；
  matcher 编译、路径 AST、存储 CAS 与引用完整性已由 P1–P3 交付,管理 API 与热发布
  见 §3.16。
  `config-components.ts` 的 U24 检查声明字段、默认值和实体所有权。
  `config-capabilities.ts` 在 `validateDatabaseDocument` 发布路径上执行已知 passthrough
  字段的类型化 DTO 校验与 kind×字段能力检查：9 种可发布 channel kind、provider 连接字段
  按 vertex_ai/bedrock/anthropic 归组、trigger 文件过滤与 `app` 按 kind 限定、
  `resolved_action` 逐 kind 取值；错误码 `invalid_field_type` / `unsupported_capability`,
  未知扩展键保留不拒绝。catalog 提示键与字段清单 parity 由测试锁定。
  模型条目 `overrides` 自 P4 起在 `resolveModelSpecFromChain` 接线(map 按 key
  合并、数组替换,身份/端点/凭据不可覆盖)。
  阶段交付与验收见 M17/M18，稳定合并与发布规则见 §3.14–3.15。
- P1a 的 `config-matcher.ts` 把 RE2/glob 编译收敛为共享纯函数(`auto-commit-exclusion` 行为
  不变,`autoCommitGlobToRegexSource` 为共享实现别名),新增 exact matcher 与来源字段目录
  (`vcs`/`repo_ref`/`repository`/`namespace`/`project_key`/`branch`/`ref`);`config-path-template.ts`
  提供隔离 Handlebars 实例、AST 白名单(仅 `segment`/`default`/`hash`/`lower`,禁 block/partial/
  lookup/原型/this)与渲染输出校验(相对路径、禁 `..`/绝对/盘符/UNC/反斜杠);编译期另校验
  完整字面段（`..`/设备名/非法字符/尾随点空格，mustache 相邻段与变量合并、仍在渲染期
  校验）;`config-workspace.ts`
  提供 match 校验(`source_repo` 互斥、trigger 引用、相同规则歧义、规则/字节预算)、
  `WorkspaceBinding`(instance_id = sha256(definition/trigger/vcs/canonicalProjectKey))与
  `legacy_v1`/`isolated_v2` 布局(legacy 镜像现行 `workspaces/<id>/source/<repoRef_>` 派生)。
  schema 新增 `workspaces.instances.*.match[]/work_path` 与 `workspaces.root`,错误码新增
  `matcher_invalid`/`template_invalid`/`match_rule_invalid`。
- P1b 起 git 系 webhook 的运行时匹配已接线:`packages/core/src/config-resolution.ts` 定义
  来源变量/主机字段与解析矩阵（legacy 绑定优先、规则 OR/字段 AND；多定义命中报歧义；
  停用 legacy 绑定与停用 match 定义一样被跳过但仍占有其 trigger——无其他规则可绑定
  时结果为 `no_match`，绝不落入 `unbound` 首 workspace 回退；v2 图模式下路由选中的
  workspace 若无任何规则可绑定该来源，准入即抛 `no_route` 而非回退首 workspace）,
  `packages/server/src/source-descriptors.ts` 只从签名校验后的 payload 提取
  GitHub/GitLab/Gitea/Forgejo 描述符
  (tag ref 的 branch 为 null、GitLab namespace 保留子组),`workspace-runtime.ts` 统一
  admission/翻译/执行三处的布局解析(`isolated_v2` = `workspaces.root`/`work_path`/`instance_id`,
  段编码后实例根仍带 sha256 后缀;布局约定为 `/` 分隔,runtime 边界转主机分隔符)。
  布局经 `ReviewEvent.resolution.binding` 传到 orchestrator；match 元数据缓存独立位于
  `.metadata/<hash>`，legacy 缓存保持原位置。Git ID/编号、P4 changelist、SVN info 描述符
  均已接线；完整 variables/provenance 随 binding 固定。`scheduled.*` 缺受信引擎而不可用，
  `manual.*` 仅来自受信 CLI。每个 run 独立 sandbox/HOME/XDG/临时目录，P4 client 按
  主机与运行根隔离，reflection 按 instance ID 保存。`WorkspaceLayout.policyRoot` 指向
  definition 的旧策略目录，作为 templates/AGENTS/skills 的只读回退，实例/源码资源优先。
- `workspaces` 采用三段式：
  - `workspaces.cache`
  - `workspaces.defaults`
  - `workspaces.instances.<id>`
- workspace 配置文件不能写系统级字段。
- 当多个 GitHub / GitLab trigger 共用同一路由时，`workspaces.instances.<id>.source_repo.trigger` 必须显式绑定到对应 trigger profile；不同 repo 需要独立 token / webhook secret / 文件过滤规则时，不应复用同一个 trigger 名称。
- 需要长期保持覆盖完整性的关键配置包括：
  - `compression`
  - `llm.model_chain`（分组名到非空有序列表）
  - `llm.default_model_chain`（全局主链组名，默认 `default`）
  - `llm.triage_model_chain`（可选生命周期分析组名）
  - `workspaces.defaults` / `workspaces.instances.<id>` 的 `model_chain` / `triage_model_chain` 分组引用
  - `llm.retry`
  - `llm.budget`
  - `llm.per_provider_overrides`
  - `llm.model_catalog`（M10 已交付，见 §3.13）
  - `queue.workers`
  - `queue.rate_limit`
  - `queue.retry`
  - `queue.dead_letter`
  - `queue.sqlite`（path、lock_ttl_seconds）
  - `review.problem_issue.max_recent_issues`
  - `review.log_thinking`
  - `review.reflection.memory`
  - `workspaces.defaults.agent`
  - `agent.context_compaction`（auto / threshold_percent / prune，见 §3.3.2）
  - `agent.web_search`（enabled / providers / exclude / timeout_seconds / credentials / searxng，各 agent 映射见 §3.3.2）
  - `workspaces.defaults.prompt.base_system_prompt_file`
  - `workspaces.defaults.prompt.system_prompt` / `workspaces.defaults.prompt.extra_system_prompt`（`prompts.system` 命名引用）
  - `workspaces.defaults.prompt.force_skills`
  - `outputs.templates`（命名模板文档，channel `templates.{problem,summary}` 引用）
  - `prompts.system`（命名 system prompt 文档）
  - `outputs.channels[].mention_fallback`
  - `outputs.routes`
- `queue.retry` 的规范字段是 `attempts` 与 `backoff`；旧配置中的
  `max_attempts` / `backoff_seconds` 仅作为兼容输入归一化，新增示例不要继续使用。
  未配置时 `attempts` 默认 3（针对超时、连接失败等瞬时 IO 错误）；`context_overflow`
  属于确定性失败，永远不重试。
- **瞬时 IO 错误重试（分层）**：共享分类器与有界重试助手在
  `packages/core/src/io-retry.ts`（`isTransientIoError` / `withTransientIoRetry`，
  默认 3 次、指数退避 500ms 起、封顶 5s、带抖动，退避复用 `queue.ts` 的
  `computeBackoffDelay`）。分类覆盖 Node/undici 错误码
  （ETIMEDOUT/ECONNRESET/ECONNREFUSED/ENOTFOUND/EAI_AGAIN/UND_ERR_* 等）、
  `TimeoutError`、HTTP 408 与全部 5xx、以及 git/p4/svn CLI stderr 中的网络短语
  （Could not resolve host、Connection timed out、Connect to server failed 等），
  并沿 `cause` 链递归；HTTP 429 刻意排除（`Retry-After` 须由 LLM gateway 层处理）。
  应用点：LLM gateway（连接失败纳入 retry/fallback 资格）、
  outputs `defaultFetch`（全部分发调用点共享，含瞬时 HTTP 状态重试）、
  VCS `runGit`/`runP4`/`runSvn`、GitHub App token 交换、issue triage Gitea 客户端、
  trigger 级 `queue.retry`（默认 3 次，仅重试分类为瞬时的错误）。
  输出与 triage 层仅对幂等方法重试，非幂等 POST 不重试（响应丢失不会重复建单/重复评论）。
  永久性错误（4xx、文件不存在、revision 非法、p4 trust 指纹变更、context overflow）
  不重试；直发 LLM 路径的 context overflow（`LlmFallbackExhaustedError` 包裹溢出错误）
  也会归类为 `context_overflow` 而不重试。
- **SQLite durable queue（P4 已落地）**：`queue.kind: "sqlite"` 使用原生 `better-sqlite3` 实现
  durable queue（`packages/core/src/sqlite-queue.ts`），`review_queue_jobs` 表存储 job 状态、
  attempt、backoff、available_at、worker_id。原子 claim 通过单条 `UPDATE ... RETURNING`
  完成（`SELECT ... LIMIT 1` 子查询 + `UPDATE` 在同一语句中原子执行），多个 worker 不会
  重复领取同一 job。`dequeue` 前自动 reclaim 超过 `lock_ttl_seconds`（默认 300s）的 stale
  running job，处理 worker 崩溃恢复。enqueue/dequeue/complete/fail/retry/dead-letter/purge
   全部实现，backoff 复用 `computeBackoffDelay`，跨进程安全（WAL + busy_timeout）。
- **Redis 队列（已接入）**：`queue.kind: "redis"` 使用 `packages/core/src/redis-queue.ts`。
  连接参数读取 `queue.redis`（queue schema 为 `.passthrough()`，按原样透传）：`url_env` /
  `url` / `host` / `port` / `password_env` / `password` / `db` / `tls` / `key_prefix`
  （默认 `aicr:`）。`queue.kind: "rabbitmq"` 尚未实现：启动时告警并回退 memory 队列
  （`packages/core/src/queue-factory.ts`）。
- **dead-job 生命周期与 `queue.dead_letter` 的距离**：三种后端的队列约定都实现了
  dead-job 操作（retry 耗尽置 `dead`、`getDeadJobs` / `requeueDead` / `purgeDead`），
  但 server 侧当前不调用 requeue/purge，也不读 `queue.dead_letter`
  （`enabled` / `max_age_hours`）——该配置只被 schema 接受，无消费方。
- 计划中的内置观测首页认证配置与 trigger API key 分离；配置文件只保存 env var 名称，
  不保存超级管理员用户名/密码明文。密码哈希 env（如 `*_PASSWORD_HASH`，格式
  `sha256:<hex>`）优先且可单独使用；小型内网部署允许 raw password env，但必须
  固定长度 digest 比较、限速并禁止进入日志、snapshot 或 metrics label。
- 数据库、缓存和对象存储配置必须使用顶层 `storage` 命名空间,供观测、队列、
  artifact、runtime 等能力复用,不复用 `queue.kind` 或 `workspaces.cache`:
  - `storage.database.kind`: `sqlite`(默认)或 `postgres`,两者均已接入运行时
    (stats/catalog/reflection/deferral/webhook-events,pg 后端见 §3.14)。
  - `storage.database.sqlite.path`: 默认 `/app/data/aicr.sqlite`。
  - `storage.database.postgres.url_env`: 指向 Postgres 连接串环境变量。
  - `storage.database.migrate`: `auto`(默认)/`verify`,启动期 schema 迁移模式(§3.14)。
  - `storage.cache.kind`: `memory`（默认）、`redis` 或 `none`。
  - `storage.cache.redis.url_env`: 指向 Redis 连接串环境变量。
  - `storage.object.kind`: `filesystem`（默认）或 `s3`。
  - `storage.object.filesystem.root`: 默认 `/app/data/objects`。
  - `storage.object.s3.endpoint_url_env`: 可指向 AWS S3、MinIO、RustFS 等 S3-compatible endpoint。
  - `storage.object.s3.bucket`: 对象存储 bucket 名称。
  - `storage.object.s3.region_env`、`access_key_id_env`、`secret_access_key_env`: 通过环境变量引用凭据和区域。
  - `storage.object.s3.force_path_style`: 支持 MinIO / RustFS 这类常见 S3-compatible 部署。
  - `storage.retention.deleted_project_grace_days`: 已删除项目统计硬删除宽限期。
  - `storage.retention.recent_runs|events|queue`: 各有 `max_count` 和 `max_age_months`，
    默认数量分别 2000/2000/1000，时长均为 6 个 UTC 日历月（跨月末取目标月末）。
    任一超限淘汰，数据库覆盖 YAML，重置回退 YAML/默认值；连接字段仍由文件控制。
    `history-maintenance.ts` 启动、每 60 秒及历史读取前有界清理，每类最多 500 条；查询本身
    即时限制可见历史。`review_runs.history_pruned` 标记不可恢复的详情清理，删除错误、
    event/target/VCS 展示信息，保留 run ID 与数值记账事实，汇总及检查点去重不变。
    Recent Runs 用部分时间/ID 索引，Events 用时间/ID 索引，usage 只聚合当前页的 run ID。
    Queue 只删除终态 batch/outbox，保留活动 stream 引用和 receipt/member 去重身份；
    Redis 按状态维护有序集合，首次升级按 SCAN 页回填，常规分页不再 SCAN 全库。
    保留策略不清理运行目录或所有统计事实；增加上限不能还原已淘汰详情。
- 输出路由、模板、queue、review 行为都支持全局 → workspace default → workspace instance 覆盖。`agent.default` 和 `sandbox` 的 workspace 层覆盖也已按 run 生效：bootstrap 经合并后的 analysis selection 解析（`analysis.sandbox ?? generationConfig.agent.sandbox`、`analysis.agent?.default ?? generationConfig.agent.default`，H03/H04），全局 `agent` 配置仅作回退；每次运行独立创建沙箱实例，显式容器沙箱 preflight 失败拒绝该 run，不降级 native。
- 当配置 shape 变化时，要同步更新 schema 测试、示例配置、专题文档和 `docs/ai/index.md` 的前瞻扩展摘要。

#### 3.10.1 Per-workspace prompt 覆盖

- `workspaces.defaults.prompt` 和 `workspaces.instances.<id>.prompt` 支持四个字段：
  - `base_system_prompt_file`：指向自定义 system prompt 模板文件的路径（相对于部署根目录）。设置后，该 workspace 的 review 使用此模板替代全局 `--base-prompt` 加载的模板。
  - `system_prompt`：引用 `prompts.system.<name>` 的命名 system prompt 文档，替换基底 prompt；解析顺序为 命名引用 → `base_system_prompt_file` → 内置默认（管理配置优先于文件，文档 frontmatter 仅作界面元数据，运行时只消费正文）。
  - `extra_system_prompt`：引用 `prompts.system.<name>` 的命名文档，拼接在解析后的基底 prompt 之后（空白文档跳过）。
  - `force_skills`：技能名称数组，强制激活指定技能，忽略 `Applies To` glob 过滤。适用于需要始终运行的审计、安全等技能。
- Bootstrap 阶段为每个 workspace 注册 `baseSystemPromptResolver`（命名引用 → prompt 文件 → 内置默认）、`extraSystemPromptResolver` 和 `forceSkillsResolver`，均按当前 generation 解析；orchestrator 在调用 `prepareReviewPrompt()` 前解析 workspace 级配置并把 extra prompt 拼到基底之后。
- 代码真源：`packages/server/src/bootstrap.ts`（resolver 注册）、`packages/server/src/review-orchestrator.ts`（运行时解析）、`packages/core/src/markdown-document.ts`（frontmatter 解析）。

### 3.11 Run 状态与可观测性

- 状态与持久化 schema 真源是 `packages/store/src/schema.ts`。
- **In-flight marker 生命周期**：执行开始时 `onExecutionStart` 以
  `insertReviewRunOnce` 写入 `analyzing` marker 行（`aicr running`、
  `listImQueryRuns` 的活跃视图来源）。所有终态持久化路径必须让完整结果行
  **替换** marker：webhook、auto-commit 与 IM 终态均通过
  `insertReviewRunOnce(store, result, true)` 在同一事务内替换活跃或重启占位行，
  并写入结果与用量；已取消或其他终态保持权威。否则 dedup 插入对已存在的 marker no-op，
  marker 永远停留 `analyzing`（僵尸行：`aicr running` 永久显示已完成任务、
  重启清扫 `failActiveReviewRuns` 又把它们误翻成 `failed`）。取消/超时路径
  用 `cancelActiveReviewRun` 及带活跃状态前置条件的超时更新保护终态记录。
  启动清扫须在调度器与 IM 工作器启动之前完成，避免清扫新任务。
  migration 012 增加 `review_event_json` 保存完整事件供重评使用。
  延期注册表同样在恢复、周期清扫和执行领取前按保存的配置检查超时，
  操作员取消用状态、更新时间和事件内容 CAS 删除等待事件，保护新事件与已领取任务。
- 操作员干预面：看板 Runs 页 `Re-review`（使用保存的完整事件，
  `POST /api/admin/runs/:id/rereview`，当前准入代执行）、Queue 页
  `Cancel/Requeue`（`POST /api/admin/auto-commit/batches/:id/cancel|requeue`）、
  Runs/Live 的 `Terminate`（`POST /api/admin/runs/:id/cancel`），
  实时运行注册表始终启用，IM 取消不依赖 Web Admin 开关；
  IM 请求取消（`POST /api/admin/im/requests/:id/cancel`）；中止信号传给 LLM
  和 sandbox，等待任务可退出共享并发队列，活动任务结束后才释放并发名额。边界与协调器见
  §3.1.1 的 `review-cancellation.ts` 说明。
- 运行记录至少要覆盖：
  - run 元数据
  - target / workspace
  - provider / model
  - triggerName
  - 产出与错误摘要
- async trigger 的调度、完成、失败都要有结构化日志。
- 发布失败和 review 失败应保留足够上下文供 replay，而不是只吐一条裸字符串。
- 当 `dryRun` 为 `false` 时，run status 不能因为没有 publisher 而错误回落到 `dry_run`。
- Prometheus histogram bucket、sum、count 必须按进程生命周期累计；只能把原始 duration 样本缓冲做滑动窗口裁剪。
- `/metrics` 计数与 `runs/<run_id>/run.json` 快照应覆盖同步和异步触发的 review run，不能只记录后台模式。
- `aicr eval --validate-only` 只校验 `eval/*.json` fixture 约定，不加载 config、bootstrap review orchestration 或调用 LLM；root `pnpm ci` 在 build 后运行该无密钥校验。完整 `aicr eval` benchmark 仍会加载配置并调用 LLM，属于需要 secrets / pipeline 权限的外部验收。

#### 3.11.1 内置观测首页（M8 follow-up — 已交付）

- 内置观测首页是 Prometheus/OTel 的补充，不是替代：外部时序系统存在时可以联动，
  但默认部署不应因为未配置 Prometheus 就失去基础统计能力。
- 页面和对应 JSON API 必须在认证后访问；认证面独立于 webhook/trigger API key。
  超级管理员用户名与密码或密码哈希通过环境变量 `AICR_ADMIN_USERNAME` +
  `AICR_ADMIN_PASSWORD` 或 `AICR_ADMIN_PASSWORD_HASH` 引用；比较时转为固定长度
  SHA-256 digest 后使用 `timingSafeEqual`。Session token 为 32 字节随机 hex，默认
  TTL 86400 秒。服务端不得打印或落盘密码原值。
- 持久化数据使用 `@aicr/store` 的 SQLite/PostgreSQL 适配器；SQLite 使用 Drizzle ORM。
  代码真源为 `packages/store/src/schema.ts`，连接通过 `createStoreDb()` 初始化。
  SQLite 连接启用 WAL、`foreign_keys=ON`、`busy_timeout=5000` 和 `synchronous=NORMAL`。
  迁移通过内联 SQL + `_migrations` 跟踪表在启动时自动运行。
  `runs/<run_id>/run.json` 仍用于审计与问题排查，但不作为统计聚合查询真源。
- PostgreSQL 已接入统计与管理 API（§3.14）；Redis 可提供配置源、缓存及调度存储，
  不作为 dashboard 业务统计数据库。显式数据库连接失败时不能静默落回 SQLite。
- 统计 schema 包含八张表：
  - `projects`：由 `workspaceId + triggerName + repoRef` 派生的 project identity，
    含 `deleted_at` 软删除标记。
  - `review_runs`：run 事实表，含 provider、model、status、problem/summary/dispatch 计数、
    duration、skip reason、compression 标记、token 估算、target 元数据，以及 VCS stamp：
    `branch`（事件携带的分支/ref）、`head_sha`（adapter 解析的 git sha / SVN revision / P4 changelist）、
    `vcs_kind`（git/svn/p4，取执行 adapter 类型；未执行时从事件 provider 映射）、`head_committed_at`
    （adapter 尽力解析的提交时间，解析失败为 NULL）。
  - `code_metrics`：每 run 的文件变更数、增删行数、分析字节数。
  - `llm_usage`：每 run 的 provider+model 级请求数、token 数、缓存命中/写入 token
    （`cached_tokens`/`cache_creation_tokens`，均已含在 `tokens_in` 内；命中率 =
    `cached_tokens / tokens_in`，未命中输入 = `tokens_in - cached_tokens -
    cache_creation_tokens`）、成本、重试/fallback/失败次数、延迟。
  - `output_events`：每 run 的 channel dispatch 事件，含 issue/comment 创建标记。
  - `daily_rollups`：按 `project_id + UTC 日期(YYYY-MM-DD)` 聚合的物化视图表。
    每次 run 完成持久化（`insertReviewRun`）或写入 output event（`insertOutputEvents`）时，
    由 `recomputeDailyRollup(store, projectId, date)` 从原始表（`review_runs`/
    `code_metrics`/`llm_usage`/`output_events`）重算该 project+UTC 日期分区并
    delete+insert 原子替换（idempotent、自愈）。日期分区取 run `started_at` 的 UTC 日，
    与 Dashboard 时间窗口（today/thisWeek/thisMonth 均按 UTC 计算）一致。
    Dashboard 查询当前仍以实时聚合为主路径，`daily_rollups` 作为预聚合缓存供后续切换；
    任何未来会修改 run/output 事实的写入路径（例如 `updateRunStatus` 接入生产）也必须
    触发对应分区的 `recomputeDailyRollup`，否则该缓存会与实时聚合不一致。
  - `webhook_events`：webhook/trigger 事件的接收时刻日志（Events 面板真源），含 provider、
    事件名、workspace/trigger/repo/target 溯源字段、decision（executed/deferred/queued/
    duplicate/deduplicated/ignored/rejected）、reason 与 JSON detail（命中 label、
    resumeAt、receiptId 等）。只记录接收时刻的决定，不写逐次重试结果；每次插入后由
    `pruneWebhookEvents` 按历史保留策略有界清理；不参与 `recomputeDailyRollup`。
  - `review_deferrals`：执行窗口延期的队列状态（见 §3.1.1 直接路径段），按 dedup key
    单条记录目标事件信封与 `not_before`；pending→claimed 原子迁移，执行开始时删除，
    启动恢复把 claimed 重置为 pending 并恢复定时器。
- Admin API 端点（Hono 子路由 `/api/admin`）：
  - `POST /login`：验证用户名/密码，返回 session token + 过期时间。
  - `POST /logout`：撤销 session token。
  - `GET /stats`：返回 overview + today/thisWeek/thisMonth 四个时间窗口统计、
    project 列表、provider+model 统计、最近 20 条 run。
  - `GET /stats/projects`：按 project 聚合统计，支持 `?since=` ISO 日期筛选。
  - `GET /stats/providers`：按 provider+model 聚合统计，支持 `?since=` 筛选。
  - `GET /runs`：最近 run 列表，支持 `?limit=` (1..100) 和 `?page=`（从 1 开始）。
    带 page 返回 `{items,page,hasMore}`，不带 page 保留原数组响应。每条 run 附带跨 `llm_usage`
    行聚合的 `llmUsage`（输入/输出/总量与缓存命中/写入拆分）；未记录 usage 时省略该字段。
    同时返回 VCS stamp（`branch`/`headSha`/`vcsKind`/`headCommittedAt`）。
  - `GET /runs/live`：当前正在执行的分析列表，来自进程内 `LiveRunRegistry`，返回
    `{ serverTime, runs }`，禁止 HTTP 缓存。每条 entry 含 runId、独立 executionId、
    workerId（本进程活动分析槽位）、source（webhook/auto_commit）、attempt、
    workspace/trigger/repo、VCS stamp、model provider/modelId/agentKind、phase
    （preparing→analyzing→publishing）、startedAt、promptTokenEstimate/compressed，以及
    累计 metrics（tokens、缓存命中/写入、请求数、重试/fallback、成本）、metricsUpdatedAt。
    未注入 registry 时返回空列表。
  - `GET /events`：最近 webhook/trigger 事件日志（`webhook_events` 表），支持
    `?limit=` (1..100) 和 `?page=`，分页信封同 `/runs`，detail 以解析后的 JSON 返回。
  - `GET /auto-commit/batches`：按状态筛选批次，支持相同分页信封；历史策略仅过滤终态，
    活动、待重试及仍被 stream 引用的批次保留。
  所有端点（`/login` 除外）需 `Authorization: Bearer <token>` 头。
- Dashboard SPA 嵌入于 `/dashboard` 和 `/` 路径，由 `packages/server/src/dashboard/dashboard.html`
  提供。深色主题、登录表单、选项卡视图（live / overview / projects / providers / runs / events / config）。
  即使尚未配置 admin env，`/` 与 `/dashboard` 也必须返回 dashboard shell，并显示
  setup-required 提示而不是 404；若启用了 `path_prefix`，顶层 `/` 与 `/dashboard`
  应重定向到带前缀的 dashboard 入口。
  Config 标签（M20）是配置管理页面，由 `packages/server/src/dashboard/client/` 下的原生
  ES module 组成：`config-app.js`（应用编排与保存约定）、`renderer.js`（ConfigUiSpec DOM
  渲染器）、`api-client.js`（`/api/admin/config` 客户端），首次进入该标签时由
  `dashboard.html` 懒加载，无框架、无 Node API。构建时
  `packages/server/scripts/copy-assets.cjs` 把 dashboard HTML 与 client 模块复制到
  `dist/dashboard`，并把 core 编译产物 `config-ui-runtime.js` / `config-form-state.js` /
  `weekly-schedule.js` 一并复制到 `dist/dashboard/client`（缺失资产令构建失败）；服务端经
  `getDashboardClientAsset` 的白名单（`^[a-z0-9-]+\.js$` 平坦文件名，拒绝分隔符与遍历）
  从 dist 提供这些模块，白名单外或缺失文件一律 404。渲染硬规则（A14）：所有动态字符串只经
  `textContent` / `createTextNode` 进入 DOM，任何带数据的 `innerHTML` 都不允许。
  Overview 标签有时间窗口选择器（today / this week / this month / all），Recent activity
  表与 Runs 标签同样展示每条 run 的 token 总量、缓存命中/未命中拆分与命中率；
  两处 run 表还带 Revision 列：分支 + 缩写 revision（git 短 sha、SVN `r<N>`、P4 `CL <N>`，
  鼠标悬停显示完整 revision）+ 浏览器本地时区的提交时间，缺失时间显示 `—`；
  `vcs_kind` 未知时保留完整 revision，属性值单独转义引号；
  Projects 与 Providers 标签各自独立支持时间维度切换，按需调用
  `GET /stats/projects?since=` 与 `GET /stats/providers?since=`；Runs 标签首次进入时
  调用 `GET /runs?limit=20&page=1` 服务端分页（Prev/Next）；
  Events 与 Queue 同样按页查询，每次用一条 lookahead 判断 hasMore，序号防止旧响应覆盖。
  Events 展示接收时刻的
  事件与处理决定。Overview 标签是首个选项卡与默认落地页；Live 标签调用 `GET /runs/live`，用响应式 worker 卡片展示
  槽位编号、run ID、任务、attempt、workspace/trigger/repo、Revision、model、phase、
  开始时间与 elapsed、累计 token、缓存命中率、LLM 请求数、重试/fallback、成本及用量更新时间。
  尚无 usage 时单独显示 `~N est. prompt`，不伪装成已消耗 token。
  Refresh 默认手动，可选前次请求结束后 5/15/30/60 秒轮询；禁止重叠请求，离开 Live 或
  隐藏页面暂停，退出登录清空快照与定时器。失败时标注快照过期，旧 session 响应不覆盖新状态。
  elapsed 每秒本地跳动，用响应里的 `serverTime` 校正客户端时钟偏差。
- 首屏统计包含：总 review 次数、成功/失败/跳过次数、发现问题的 run 次数、
  problem 总数、创建 issue 数、分析代码量、LLM 请求数、输入/输出/总 token、
  prompt 缓存命中率（命中/未命中 token 拆分）、估算成本、平均 duration。
- 工程级维度按 project 聚合：Projects 面板以表格展示各工程的 reviewCount、successCount、
  failureCount、skipCount、problemTotal、issueCreatedCount、filesChangedTotal、
  linesAddedTotal / linesDeletedTotal、llmRequestTotal、tokensTotalTotal、
  cachedTokensInTotal（含命中率）、costUsdTotal、avgDurationMs；支持 today/thisWeek/thisMonth/all 筛选。
- provider+model 维度：Providers 面板以表格展示各 provider+model 的 requestCount、
  tokensIn、tokensOut、tokensTotal、cachedTokensIn/cacheCreationTokens（含命中率）、
  costUsd、retryCount+fallbackCount+failureCount、avgLatencyMs；支持 today/thisWeek/thisMonth/all 筛选。
- Store DB 仅在 `adminAuthConfig` 可用时初始化（即设置了 `AICR_ADMIN_USERNAME` +
  `AICR_ADMIN_PASSWORD`，或设置 `AICR_ADMIN_USERNAME` + `AICR_ADMIN_PASSWORD_HASH`）。
  `bootstrapServerApp` 解析 admin auth config 后创建 `StoreDb` 实例，并注入
  `ServerAppOptions.store` 和 `observability`。
- `LiveRunRegistry`（`packages/server/src/live-runs.ts`）是同一条件下创建的进程内 Map。
  `runReviewOrchestration` 在入口 `start()`、finally `finish()`；更新/清理用独立 executionId，
  同一 runId 的重叠 attempt 各占一个 worker 槽位，旧执行不影响新执行。槽位释放后可复用，
  不表示操作系统线程或其他服务实例。registry 同时注入 API 与 orchestration options。
  native/Docker/Podman 的 `SandboxSpawnOptions.onStdout` 提供解码后的只读流，观察回调失败
  不改变子进程结果。Kilo/OpenCode 的 `step_finish`、pi/omp 的 assistant `message_end`
  复用最终解析器生成每轮 usage 预览；不累计 `message_update`，未闭合行最多缓存 1 MiB 字符。
  最终调用结果替换预览，再计入整个 run，避免双计。其他格式和直连 LLM 完成后才更新；
  直连 gateway 内部的 retry/fallback 模型在返回前不可见。条目随执行结束或重启消失，
  已完成的 run 走 `review_runs` 表。
- Review run 持久化通过 `persistReviewRunToStore`（成功）和 `persistFailedRunToStore`
  （失败）函数在 `scheduleTriggerProcessing` 和 `handleReviewOrchestration` 中调用。
- `/metrics` 保持低基数、进程累计语义；高基数查询走 SQLite 持久库。
- 观测数据只保存运行与用量元数据，不保存 prompt、完整 diff、secret 或未脱敏输出。
- 删除项目清理已实现：
  - `softDeleteMissingProjects(store, activeIdentities)`：启动/配置 reload 时将
    不在 active set 中的 project 标记 `deleted_at`；空 active set 时软删除所有 project。
  - `hardDeleteExpiredProjects(store, graceDays)`：按宽限期硬删除已软删除 project，
    通过外键 `ON DELETE CASCADE` 级联清理关联数据。
  - **Dashboard 与软删除保持一致**：观测查询（`getOverviewStats` / `getProjectStats` /
    `getRecentRuns`）都包含处于宽限期内的软删除 project，`ProjectStats.isActive` 标记是否仍在
    配置中（`deleted_at IS NULL`）。这样 workspace 改名 / repo 调整导致 project 被软删除时，
    历史统计在宽限期内仍可见、Overview 与 Projects/Recent Runs 三处口径一致；只有
    `hardDeleteExpiredProjects` + 级联才从所有视图移除数据。`getProjectStats` 与
    `getRecentRuns` 不再用 `deleted_at IS NULL` 过滤即时隐藏 project。

### 3.12 Reflection 与 memory

- reflection / memory 是 M7 阶段的**已落地能力**，当前支持 "light" 模式。
- 配置 schema（`review.reflection`）：`enabled`（boolean）、`mode`（`"off"` | `"light"` | `"thorough"`）、`memory.max_size_kb`、`memory.max_entries`、`memory.retention_days`。
- 已交付的基础设施：
  - 存储表 `reflection_memory`（`packages/store/src/schema.ts`），含 `workspaceId`、`fingerprint`、`content`、`sourceRunId`、`createdAt`、`expiresAt`。
  - 数据库迁移 `002_reflection_memory`，自动在 store 初始化时运行。
  - 读写 API：`writeReflectionMemory()`、`readReflectionMemory()`、`compactReflectionMemory()`（`packages/store/src/reflection.ts`）。
  - 按 workspace 隔离，支持 TTL 过期和条目上限压缩。
- 已交付的流程集成：
  - **Pre-run memory 读取**：`memoryHintsResolver` 在 review run 开始前从 store 读取当前 workspace 的 memory 条目，经 `buildMemoryHintsForPrompt()` 去重、限长、脱敏并把 `Repo convention:` 条目排在普通 reflection 前，再注入 `memoryHints`，通过 prompt pipeline 渲染到 `{{MEMORY_HINTS}}` 模板占位。`memoryHintsResolver` 优先于静态 `memoryHints` 字段。
  - **Post-run reflection 提取与写入**：`postRunCallback` 在 review run 完成后调用 `extractReflections()` 与 `extractRepositoryConventions()`（`packages/core/src/reflection-extractor.ts`），从 `outputState` 提取 per-category 问题模式、文件类型范围、summary 标题、repo convention 抽象模式等 reflection 条目，写入 store。每个条目使用 `sha256(workspaceId:pattern)` 生成 fingerprint 实现幂等覆盖。
  - **Compaction 触发**：每次写入后检查 `review.reflection.memory.max_entries` 配置，若设置则调用 `compactReflectionMemory` 清理过期和超限条目。
  - **Bootstrap 自动配置**：`bootstrapServerApp` 在 store 可用且 `review.reflection` 未显式禁用时，自动注入 `memoryHintsResolver` 和 `postRunCallback`。Post-run callback 异常仅输出 warn 日志，不阻塞 review 主流程。
- Light mode 提取规则：
  - Skipped run：记录 skip reason 作为 reflection。
  - 问题归纳：按 category 分组，统计 severity 分布、关联文件扩展名，3 条以内附加具体位置。
  - 文件类型范围：统计 changed files 的扩展名分布。
  - Summary 标题：记录最新 review 的 summary title。
  - Repo convention：从已发布问题提取 `Repo convention:` 抽象提示，只包含 severity、category、文件类型/顶层目录和必要的相对路径+行号；不保存源码片段、problem 正文、commit message 或作者猜测。
- Thorough mode（跨 run 聚合，最小实现已交付）：
  - `reflection_memory` 表新增 `occurrence_count` 列（每次 fingerprint 命中递增，迁移 `004_reflection_occurrence`，迁移运行器已包裹在 `sqlite.transaction` 中保证原子性）。
  - Post-run callback 在 `mode: "thorough"` 时，写入 light reflections 后读取 workspace 全量 memory entries，调用 `extractCrossRunPatterns()`（`packages/core/src/reflection-extractor.ts`），对 occurrence_count ≥ 阈值（默认 3）的 category 生成跨 run 重复模式 hint（如 `"style" reported in 8 recent reviews`），使用 `stableFingerprint(workspaceId, "thorough", "recurring", category)` 保证幂等覆盖。
- 约束：
  - memory 的写入边界由 extractor 的 fingerprint 保证幂等。
  - workspace 隔离已通过 `workspaceId` 列与 `readReflectionMemory(store, workspaceId)` 读路径保证；当前明确不做跨 workspace 知识迁移。
  - memory content 经过 secret scrubber 同样的脱敏规则；prompt 注入前再由 `buildMemoryHintsForPrompt()` 做 scrubber 兜底。
  - memory hints 是历史模式提示，不是当前代码证据，不能覆盖 base system prompt、repo-local instructions 或本次源码检查。

### 3.13 模型元数据 Catalog（models.dev）

> 状态：**基本完成（M10）**。代码真源以 `packages/core/src/config.ts`、
> `packages/llm/src/model-catalog.ts`（纯解析/归一化）、`packages/store/src/model-catalog.ts`
> 与 `model_catalog`/`model_catalog_source` 表、`packages/server/src/model-catalog-service.ts`
> 编排、`packages/agents/src/model-metadata.ts` 注入与各 adapter 实现为准。Redis 结构化
> 缓存后端已接入本地接口层，复用 `storage.cache.redis`。

#### 3.13.1 目标与职责

- 为每个被使用的 provider+model 提供统一的**模型参数元数据**：上下文窗口、最大
  输入/输出 token、输入/输出/缓存价格，以及是否支持工具调用、视觉/附件、搜索（若
  上游 catalog 提供）、推理、结构化输出等能力。
- 经过 GPT/OpenAI、Claude、Gemini、DeepSeek、GLM、Kimi 等主流模型能力面对照后，
  元数据分两层：
  - **运行时 ModelSpec 字段**：会影响压缩、预算、请求参数裁剪、agent 配置注入或输出解析。
  - **Catalog/vendor metadata**：用于审计、告警、映射和 UI，不直接变成请求参数。
- 元数据用于三个消费面：
  1. **压缩与预算**：`compression` 用 `contextWindow` 计算触发阈值；`llm.budget`
     与观测成本统计用真实价格计费——`estimateCost` 已按 token 类别（非缓存输入、缓存命中、
     缓存写入、输出）分别套用 catalog 价格，`costCacheReadPerMTok` / `costCacheWritePerMTok`
     缺失时回退输入价；只有完全无 catalog 价格时才回落到 `(tokens/1000)*0.002` 占位估算。
  2. **ModelSpec 充实**：把元数据合并进 `ModelSpec`，让 `contextWindow`、
     `supportsToolCall`、`supportsVision`、`supportsCachePrompt` 等字段无需用户
     手填即可生效。
  3. **Agent/CLI 配置转换**：把元数据正确写入外部 Agent CLI 的模型配置（见
     §3.13.5），特别是那些**不会自己读取 models.dev、完全依赖用户配置**的自定义
     provider 路径。
- 数据来源是 models.dev 的 `https://models.dev/api.json`（provider+serving 视图）。
  数据为非 secret 的公开元数据；fetch 只读、只解析 JSON，不执行远端内容。

#### 3.13.2 缓存存储与三层回退顺序

刷新缓存使用**结构化按键存储**，复用顶层 `storage` 命名空间（见 §3.10、决策 D28），
**不在读路径上解析整份 `api.json`**：

- **默认 SQLite 后端（按模型点查）**：store 新增 keyed 表 `model_catalog`，主键
  `catalog_id` = `<provider>/<model>`，每个模型一行，存解析后的字段（`context`、
  `input`、`output`、各项 `cost`、能力 flag、`modalities`、`source`、`fetched_at`、
  `etag`），并用同一 SQLite 数据库记录每个 `source_url` 的上次整表刷新时间与 ETag。
  复用 `storage.database`（`sqlite.path` 默认 `/app/data/aicr.sqlite`）。新增表与迁移
  `003_model_catalog`（`packages/store/src/schema.ts`、`packages/store/src/database.ts`），
  随 store 初始化自动运行。
- **可选 Redis 后端**：`llm.model_catalog.cache.backend: redis` 时，使用
  `storage.cache.redis` 作为结构化缓存后端。启动时通过 `ioredis` 连接配置的
  `redis.url_env`，扫描当前 `key_prefix` 下的 catalog namespace 并加载到内存索引；刷新
  或 bundled snapshot seed 会同步更新内存索引，并持久化
  `entry:<encoded_catalog_id>`、`model:<encoded_model_id>` 与 `source:<encoded_source_url>`
  key。必须在 `storage.cache.kind: redis` 且 `redis.url_env` 可解析时启用，否则启动时
  显式报错。Redis 后端是派生缓存，不作为唯一历史统计存储。
- **memory 后端仅用于测试/临时开发**：不满足跨进程持久化，不应作为生产默认。
- **读路径是点查**：取某个 provider+model 参数是 SQLite 主键点查；Redis 后端在启动时加载 namespace 后用内存 entry/model 索引做同步点查。
  整份 `api.json` 只在刷新时解析一次并逐行 upsert，绝不每次读都全量解析整份 JSON。

远端访问按 `source_url` 的刷新元数据判定，而不是“某个模型未命中就无条件拉远端”，避免
未知模型导致每次 lookup 都触发远端请求：

1. **刷新（最新）**：从未成功刷新过，或上次整表刷新超过 `refresh_interval_hours`
   （默认 24h = 每天一次，可配置）时，拉一次 `source_url`，解析后逐行 upsert 进后端并
   更新 source-level 刷新元数据；周期内直接点查本地缓存，不访问远端。
2. **过期本地行（其次）**：远端拉取失败时，先用本地后端中已有（可能过期）的模型行。
3. **打包保底快照（最旧，只读）**：随构建产物发布的
   `packages/llm/assets/model-catalog/models-dev.json`，每次打包从
   `https://github.com/anomalyco/models.dev`（或其 `api.json`）拉取刷新并签入仓库，保证
   离线/无网络构建也能发布保底数据。仅当本地后端缺该模型时**按需 seed 一次**进
   `model_catalog` 后端；保底 JSON 可以在首次 seed 时解析一次，但不能在每次读时重复解析。

全部未命中时保留用户在 config 里显式写的字段，**不臆造**缺失值。`offline: true` 时直接跳过
远端，只用本地结构化缓存 + 打包保底快照。每条解析结果都标注来源
（`override` / `cache` / `remote` / `bundled` / `config`），写入 run 快照便于观测和排障。

`bootstrapServerApp` 已把 store 初始化条件扩展为：admin auth、`llm.model_catalog` SQLite 后端、reflection memory 任一持久化需求都会创建 `StoreDb`。模型解析顺序保持为“初始化 catalog service → `ensureRefreshed()` → 解析并充实 primary / fallback / summarize / triage `ModelSpec` → 创建 LLM gateway / runtime bundle”，避免 `resolveModelSpecFromConfig()` 早于 store 初始化而拿不到 catalog。issue triage 与 resolved-problem verifier 的模型都由 `resolveIssueTriageModelSpecFromConfig()` 解析：`llm.model_chain` 定义命名有序模型组，主链引用按 workspace instance → workspace defaults → `llm.default_model_chain`（默认 `default`）解析；triage 引用按 instance → defaults → `llm.triage_model_chain` → 当前 workspace 主链解析。bootstrap 按组缓存 enriched `ModelSpec`、agent 故障切换列表和 resilient client（共用 retry / budget / per_provider_overrides / pricing 配置），在每次 review、issue triage 和 resolution verification 中按 workspace 选择，避免跨组切换；继承主链时复用同一模型与 client。压缩摘要从当前主链组内选第一个匹配 role 的具体条目，避免同 provider 的多个模型被混淆。分组为空、引用不存在、旧数组形式均在 schema 阶段报错；分层配置合并时同名组的列表整体替换。输出层只负责确定性候选与 fail-closed 生命周期；server 注入的 `createProblemResolutionAnalyzer()` 在当前物化源码上做批量语义复核，并在同一 run 内按 fingerprint 缓存结果，避免多个输出通道重复调用。

#### 3.13.3 解析链（providerId + modelId → catalog 条目）

models.dev 的 key 是 `<providerId>/<modelId>`（AI SDK 标识）。自定义 provider 通常
不会与 models.dev 的 provider id 对齐，因此按以下顺序解析，**显式配置永远优先**：

1. `llm.model_catalog.overrides["<providerId>/<modelId>"]`（手填覆盖，最高优先）。
2. override / provider 上的显式 `catalog_id`。
3. provider 配置了 `catalog_provider` 时用 `<catalog_provider>/<modelId>`。
4. 直接用 `<providerId>/<modelId>`。
5. 跨 provider 按 `<modelId>` 模糊匹配（最后兜底，命中多个时记录歧义告警）。
6. 全部未命中：保留用户在 config 里显式写的字段，**不臆造**缺失值。

#### 3.13.4 ModelSpec 充实与合并优先级

- `ModelSpec`（`packages/llm/src/index.ts`）在现有 `contextWindow`、
  `supportsToolCall`、`supportsVision`、`supportsCachePrompt` 基础上，新增可选字段：
  `maxInputTokens`、`maxOutputTokens`、`costInputPerMTok`、`costOutputPerMTok`、
  `costCacheReadPerMTok`、`costCacheWritePerMTok`、`costReasoningPerMTok`、
  `costInputAudioPerMTok`、`costOutputAudioPerMTok`、`supportsReasoning`、
  `supportedReasoningEfforts`、`defaultReasoningEffort`、`thinkingModes`、
  `supportsInterleavedReasoning`、`interleavedReasoningField`、`supportsStructuredOutput`、
  `supportsTemperature`、`supportsStreaming`、`supportsLogprobs`、`supportsAttachment`、
  `supportsSearch`、`supportsComputerUse`、`nativeToolCapabilities`、
  `supportedRequestParameters`、`unsupportedRequestParameters`、`inputModalities`、
  `outputModalities`、`catalogSource`。
- models.dev → ModelSpec 映射：`limit.context`→`contextWindow`，
  `limit.input`→`maxInputTokens`，`limit.output`→`maxOutputTokens`，
  `tool_call`→`supportsToolCall`，
  `attachment`（或 `modalities.input` 含 `image`）→`supportsVision`，
  `attachment`→`supportsAttachment`，`structured_output`→`supportsStructuredOutput`，
  `temperature`→`supportsTemperature`，`reasoning`→`supportsReasoning`，
  `reasoning_options[type=effort].values`→`supportedReasoningEfforts`（按 `string[]`
  原样保留所有档位并保序去重，含 GPT-5.x `xhigh`、DeepSeek `max`、`none`、`default` 等
  非 canonical 档位，不收窄到 `minimal/low/medium/high`），`reasoning_options[].type`
  →`thinkingModes`（`effort`/`toggle`/`budget_tokens`），
  `interleaved`→`supportsInterleavedReasoning` 与 `interleavedReasoningField`，
  `cost.cache_read`/`cache_write` 存在→`supportsCachePrompt`，
  `cost.input_audio`/`output_audio`→对应 audio 成本字段，`search` / `web_search`（若上游
  schema 提供）→`supportsSearch`，`cost.*`（每百万 token USD）→对应 `cost*PerMTok`。
  当前已核验的 models.dev schema 未保证搜索字段存在；缺失时只允许用户通过 overrides
  显式补充。
- 主流模型额外能力映射：OpenAI/Gemini 的 web/file search、URL context、code execution、
  computer use 等归入 `nativeToolCapabilities`（如 `"web_search"`、`"file_search"`、
  `"url_context"`、`"code_execution"`、`"computer_use"`）；Claude/GLM/Kimi/DeepSeek 的
  thinking/effort/mode/`reasoning_content`/`reasoning_details` 等归入 reasoning、
  `supportedReasoningEfforts`、`defaultReasoningEffort`、`thinkingModes` 与 interleaved 字段；
  DeepSeek/Kimi 的 `response_format`、OpenAI structured outputs、Gemini structured outputs 归入
  `supportsStructuredOutput`；DeepSeek 的 `logprobs` / `top_logprobs` 归入 logprob 与
  request-parameter support；Kimi 的 `prompt_cache_key`、DeepSeek 的 cache hit/miss 价格与
  GLM context caching 归入 cache 能力和 cost 字段。provider 文档中明确废弃或不支持的参数
  （如某些 penalty 参数）必须进入 `unsupportedRequestParameters` / `dropParams`，避免 adapter
  继续发送。
- Catalog/vendor metadata（不直接写进请求参数）：`catalogId`、`displayName`、`family`、
  `knowledgeCutoff`、`trainingCutoff`（若 provider 明确区分）、`releaseDate`、`lastUpdated`、
  `modelStatus`（`stable`/`preview`/`experimental`/`alpha`/`beta`/`deprecated`/`shutdown`）、
  `openWeights`、`license`、`modelLinks`、`providerDisplayName`、`providerNpmPackage`、
  `providerEnvVars`、`providerApiBaseUrl`、`providerDocsUrl`、`providerModelAliases`、
  `providerModelIds`（如 Claude API / Bedrock / Vertex / Foundry ID）、`apiProtocol` /
  `preferredEndpoint`（如 OpenAI Responses、Anthropic Messages、Gemini GenerateContent、
  OpenAI-compatible chat completions）、`latencyClass`、`priorityTierSupported`、
  `rateLimitTier`、`concurrencyLimit`、`throughputHintTokensPerSecond`。
  这些字段用于选择/告警/映射和 dashboard，不应让 adapter 自动发送给 LLM API。
- 合并优先级：**用户在 `llm.providers[]` / `overrides` 里显式写的字段 > catalog
  元数据**。catalog 只填补缺口，用户随时可覆盖。

#### 3.13.5 各 Agent/CLI 的配置转换（关键）

不同外部 Agent CLI 对 models.dev 的支持不同，转换策略必须按工具区分，避免“工具本身
能读 models.dev 时重复注入”或“工具不读 models.dev 时漏注入”：

| Adapter | 是否原生读 models.dev | 转换策略 |
| --- | --- | --- |
| **opencode** | 原生 provider 可交给 models.dev；OpenAI 兼容与自定义 Anthropic provider 显式注入 | 按协议指定 SDK，生成 `provider.<provider-id>.models.<model-id>`；transport/auth 放 provider `.options`，请求参数放 model `.options`。仅注入完整的 `limit.{context,output}` / `cost.{input,output}` 对及已知能力；未自定义端点的原生 Anthropic 可委托目录。v2 在加载时归一化这些 v1 形状的块（`npm` 映射到内置原生实现，baseURL 约定不变），并把模型条目的 `attachment`/`reasoning`/`temperature` 视为不支持而丢弃，v2 bundle 不再输出它们。 |
| **Kilo Code** | 是（OpenCode 派生实现） | OpenAI/Anthropic 兼容 provider 显式指定 SDK；模型注入 `limit.context/output`、`cost.input/output/cache_read/cache_write`、`attachment`、`reasoning`、`tool_call` 等原生字段。完整限额/价格对才写入对应块。 |
| **Zoo Code** | 否（未验证到原生 models.dev 读取面） | Zoo Code 当前 `.roo/settings.json` 兼容路径的 `apiConfiguration.openAiCustomModelInfo` 注入 `contextWindow`、`maxTokens`、`supportsImages`、`supportsComputerUse`、`supportsPromptCache`、`inputPrice`、`outputPrice`。 |
| **Claude Code** | 否（依赖内置 Anthropic 目录 + 环境变量） | 无 file 级模型元数据面；有 `maxOutputTokens` 时设置 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`，有 `contextWindow` 时设置 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（对 gateway/自定义 model ID 修正 Claude Code 假定的上下文窗口），价格依赖 Anthropic 内置目录。能力缺失时在 manifest 显式降级。 |
| **pi** | 否 | `$PI_CODING_AGENT_DIR/models.json` 写自定义 provider：`api` 映射为 `openai-completions`/`anthropic-messages`/`google-generative-ai`，`apiKey` 用 `$ENV` 引用不落盘（keyless provider 写无害占位字面量）。模型条目必填 `contextWindow`/`maxTokens`——catalog 无法提供时适配器直接报错并指引启用 `llm.model_catalog`，不编造限额；cost 未知填 0（仅 CLI 展示用，AICR 成本自算）。 |
| **oh-my-pi** | 否 | `$PI_CODING_AGENT_DIR/models.yml`（同一 schema，顶级仅 `providers:`）；`apiKey` 值先按 env 名解析（写 env 名即可不落盘），keyless provider 用原生 `auth: none`。`contextWindow`/`maxTokens` 同 pi 必填。 |
| **Copilot CLI** | 否（Copilot 订阅固定目录） | 模型目录由 Copilot 订阅固定，无注入面；记为 N/A 并在 manifest 标注。 |

- 平台预设只预填 provider 草稿；目录提供元数据，端点与账户权限按官方文档核查。
  `kind` 决定协议，不能被目录 `providerNpmPackage` 覆盖。Anthropic 根地址不含 `/v1`；
  OpenCode/Kilo 的 AI SDK 配置补上 `/v1`，直连、Claude Code 和 pi 系列保留根地址。
  Kilo 的 `KILO_CONFIG` 由 orchestrator 指向沙箱内生成配置，允许凭据引用解析；
  不得将仓库自带配置作为这个受信任入口。Zoo 当前拒绝 Anthropic 协议。

- 注入只在**自定义/未被工具原生解析**的 provider 路径发生；工具能自己从 models.dev
  解析时跳过，避免双写冲突。
- runtime bundle manifest（§3.6.3）记录每个模型“哪些参数被注入、哪些委托给工具
  原生目录”，能力不支持时显式降级而不是静默丢弃。

#### 3.13.6 配置、观测与安全

- 配置 schema：`llm.model_catalog`（`enabled`、`source_url`、`refresh_interval_hours`、
  `fetch_timeout_ms`、`offline`、`apply_to_model_spec`、
  `cache`、`overrides`）与每个 `llm.providers[]` 上可选的 `catalog_provider` /
  `catalog_id`。`cache.backend`（`sqlite` 默认 | `redis` | `memory`）选择结构化刷新缓存
  后端：`sqlite` 复用 `storage.database`（keyed `model_catalog` 表，按模型点查），
  `redis` 复用 `storage.cache.redis` 并要求 `storage.cache.kind: redis`，`memory` 仅适合
  测试/临时开发。不引入单独的 JSON 缓存文件路径。详见 §3.10 与
  `packages/core/src/config.ts`。
- 观测：`llmUsage` 与 `runs/<run_id>/run.json` 记录解析到的价格与 `catalogSource`，
  让 Dashboard 成本统计基于真实价格而非固定估算；catalog 刷新失败回退时记录告警。
- 安全：fetch 只取公开元数据，不含 secret；遵守全局 `http_proxy`；缓存写在
  `storage.database` / `storage.cache`，不写进只读 source/agent 挂载；解析前校验 JSON 结构。

### 3.14 配置存储与 schema 迁移(ConfigStore / MigrationRunner)

- 代码真源:`packages/core/src/config-store.ts`(backend 中立异步约定)、
  `config-store.ts` 内的 memory 实现、`sqlite-config-store.ts`、`redis-config-store.ts`、
  `pg-config-store.ts`;选择器 `config-store-factory.ts` 由 `storage.database` 决定,
  不在每个消费方各自分叉。管理端 session 经同一约定持久化
  (`packages/server/src/admin-auth.ts` 只存 token 哈希 + TTL,支持跨副本登出)。
- 关键约定:每 namespace 的 CAS head(`commitChangeset` 携带 `baseRevision` +
  `operationId`,同 operationId 重试返回同 revision,同 ID 不同内容拒绝);不可变
  revision 文档与原子 audit;runtime snapshot 记录(pin/refcount,GC 不清除被引用
  快照);generation 以十进制字符串出 Redis/PG API,守住 2^53 精度。
  operation 重试同时比较文档、fileDigest 与 formatVersion;快照幂等比较
  namespace、文件摘要、数据库版本、resolver 版本和实际有效配置。
- Redis 后端(`redis-config-store.ts`):单 hash-tag 槽位、不可变 revision 键 +
  ZSET 分页、operation 去重键、session PEXPIREAT;配置提交和快照/binding 多步写入走 Lua,
  先校验全部索引类型与 generation 上限,
  head 最后提交(redis 事务不回滚);代际计数器提供并发 fencing。没有租约式
  分阶段迁移:发布是单 Lua 原子提交,M09/M10 的保护目标由 CAS + 代际计数承担。
- schema 版本由 `MigrationRunner`(`packages/core/src/migration-runner.ts`)按
  namespace 账本(`schema_migrations`:namespace/id/checksum/from/to/appVersion/
  appliedAt/minReaderProtocol/minWriterProtocol/transactionMode)协调;
  SQL runner 当前读/写协议均为 1，仅接受 `atomic` 事务模式；历史账本缺字段按协议 1
  解释，首次 apply 在同一事务中补列，不改历史 SQL checksum。status/check 报告协议
  要求且不补列；不兼容协议拒绝启动。启动路径 `storage.database.migrate`:`auto` 应用待执行步骤,
  `verify` 只校验并在缺失/落后/漂移/未知高版本时拒绝启动。CLI
  `aicr migrate --status|--check|--apply` 与启动共用同一 runner;status/check 严格
  只读(不建文件、不建账本表),退出码 0/1/2 = 干净/待执行/不安全。checksum 漂移
  与未知高版本、非连续账本永远拒绝写入(M16),不自动修复。CLI 同时处理
  SQLite/PostgreSQL 的 config/store 命名空间;两个 PostgreSQL namespace 共用
  advisory 锁,创建账本也在锁和事务内。
- 首次升级必须先关闭所有旧实例入口、停止新 claim、等待在途任务排空并停止旧进程，
  备份后再迁移并启动新实例。迁移锁只协调遵循协议的迁移者，不能阻止旧二进制继续
  写入，也不能证明闲置旧进程已退出。固定历史基线为 `c5d221c`：SQLite/PostgreSQL
  先排空停止旧进程后升级，旧程序重启会拒绝 schema 2；Redis 保留原有键/JSON 格式，
  两版本的 v1/v2 文档读写和 stale CAS 由独立进程矩阵验证。更早版本或未来不兼容
  格式不在滚动升级窗口内，须另行验证。证据见 `migration-version-process.test.ts`。
  首次发布 workspace 叶覆盖前应先更新所有读写副本，使其能读取 v3。现有 v1/v2
  修订和会话快照继续可读，未引入覆盖的常规发布沿用 v2。
  PG 会话迁移锁等待上限 5 秒，事务内 lock/statement timeout 为 5/30 秒；锁失败
  保留旧状态并报告失败，不能当作已排空。
- 业务 StoreDb 双后端:`packages/store` 的 sqlite 分支保留 legacy `_migrations`
  (001–006 文本冻结,append-only,新增步只允许追加;M02 用该前缀构建真实旧账本
  fixture);postgres 分支经 `pg-migrations.ts` 复用同一 MigrationRunner
  (`pg_advisory` 会话锁包住 CREATE SCHEMA + 迁移)。pg 低权限部署在启动期得到有界
  `store_unavailable`,不创建半套表(M08)。
- 运行时 generation 固定(P4)、配置管理 API(P5)与管理表单(P6)已接线，见 §3.16。
  配置库 schema 2 增加 runtime state 的 CAS 账本。
  数据库文档/有效配置读写范围为 v1–v2；`validateDatabaseDocument` 与
  `parseEffectiveConfig` 在解析前拒绝其他版本。原始文件版本仍单独限定为 v1。

### 3.15 配置来源合并、路由图与发布服务(config-source / config-compiler / config-publish)

- 代码真源:`packages/core/src/config-source.ts`(原文→合并→单次 schema 解析
  管线)、`config-compiler.ts`(执行图)、`config-publish.ts`(prepare/CAS/install)、
  `config-preview.ts`(无副作用预览与 readiness)。全部为纯函数 + 显式 store
  参数,无文件/网络/env 副作用。
- 合并约定:文件显式配置优先并锁定(实体锁 + 全局叶字段锁),数据库补充;
  文件实体遮蔽同名的数据库记录(shadowed 可见、可导出、可删除,不报错);
  显式空数组/false/0 是有效声明,与缺省区分;defaults 只在单次最终解析时
  应用一次。每字段 provenance(file/database/default)可查询。
  显式例外:`agent`、`review`、`queue.workers|rate_limit|retry|dead_letter`、
  `storage.retention.recent_runs|events|queue`
  前缀(`DATABASE_PRIORITY_PREFIXES`)按 数据库 > 文件 > 默认值 合并,文件锁
  对这些前缀豁免,UI 保持可编辑并提供按前缀 unset 的"重置数据库配置";
  `queue.kind`/`queue.sqlite`、storage 连接字段和 `deleted_project_grace_days`
  仍属 bootstrap 信任边界不可写。
- 数据库配置文档 v3 允许 Admin 对文件 workspace 的
  `agent.context_compaction.{auto,threshold_percent,prune}` 和
  `agent.web_search.{enabled,providers,exclude,timeout_seconds}` 逐字段 `set/unset`。
  固定目的地的 `agent.web_search.credentials.<provider>` 也可逐键覆盖。该路径复用
  部署 env 授权和字面密钥封存，读取只返回掩码或 env 名。SearXNG 自定义目的地及其
  凭据由配置文件提供。
  `workspaceOverrides` 按 workspace ID 存差异，有效配置使用原有 workspace
  schema。撤销覆盖后恢复最新文件或继承值。如果文件删除源 workspace，启动
  忽略该差异，发布时需清除悬挂覆盖。工作区身份和沙箱配置仍由文件定义。
- changeset 词汇:`create/update/delete/rename/set-enabled` 操作实体集合
  (providers/model_groups/triggers/channels/workspaces/routes/templates/prompts;
  template/prompt 的记录值是 markdown 文档字符串,frontmatter 仅作界面元数据,
  运行时只消费正文,模板/prompt 路径不当作凭据封存、读取不脱敏),`set/unset`
  操作全局叶路径和上述受控 workspace 叶路径;实体值经 capability 校验(§P0 字段矩阵),文件拥有的实体
  与锁定的叶路径返回 `file_owned`;引用修改与被引用实体必须同一 changeset
  提交,发布后逐项解析 provider/model_group/trigger/channel/workspace 引用,
  缺失即 `invalid_reference`,整批不提交。channel `templates.{problem,summary}`
  引用 `outputs.templates` 名称、workspace `prompt.system_prompt`/
  `extra_system_prompt` 引用 `prompts.system` 名称,同样参与引用检查。旧
  `outputs.routes.rules[].match.trigger`
  同样参与引用检查，删除 trigger 必须一并移除或修改这些规则。
- 执行图:`compileExecutionGraph` 把 v2 `routing.rules`(显式 priority、AND
  条件 + OR 列表、空数组关闭、缺省继承)与旧 `outputs.routes` 兼容图统一为
  同一 resolveRouteForEvent/resolveAnalysisSelection/resolveOutputChannels
  入口;同 trigger 受两代路由声明控制是 `routing_conflict`,优先级同分且结果
  冲突是 `ambiguous_route`(由 stableSerialize 比较 workspace/analysis/outputs
  判定),一个事件至多匹配一条规则,无隐式 fan-out 与隐式回退;启用规则指向不存在
  或停用（`enabled: false`）的 workspace 在发布期即 `invalid_reference`（R03）。
  分析参数按
  全局 → workspace defaults → 实例 → 路由规则四层合并,数组整体替换。
- 发布事务:prepare 纯函数(结构校验 + 引用解析 + 图编译 + workspace match/模板校验
  （与文件加载路径同一 `validateWorkspaceDefinitions`，非法定义绝不落库后才在
  generation build 失败；混合路径模板中确定非法的字面量也在此拒绝，事件变量在渲染时
  再校验）+ capability/secret 检查;不评审、不建 webhook、不调模型、
  不拉镜像);`commitChangeset` CAS 是
  线性化点(revision + audit + head 原子,三后端等价);commit 后 snapshot 写入
   或本机 generation install 失败返回 `committed_activating`,不谎报 rollback;
   operationId 可查询已提交结果(响应丢失恢复),旧操作重试不得激活已被替换的
   revision。contentHash 是稳定 JSON 的 SHA-256;快照 ID 同时绑定 namespace、
   revision、fileDigest、formatVersion 与 resolver 版本。audit diff 只含实体名与全局
   路径,不含值。restore 以历史 revision 文档重跑当前文件锁/capability/secret
   校验后发布为更高 revision,保留历史 formatVersion,审计与当前版本比较。
   空 `globals: {}` 没有全局字段，不作为根路径占用所有文件锁。
   注册明文凭据字段（§3.16 明文凭据）在 prepare 之后、落库之前由公共发布服务
   统一封存：revision 文档与运行时快照只存密文；预览返回
   `sealableSecrets` 标记，副本未配置 `AICR_CONFIG_SECRETS_KEY` 时发布
   以 `secrets_key_missing` fail-closed，不提交任何内容。
- preview/readiness:`previewConfigChangeset` 返回与真实发布相同的校验结论与
  影响视图(零写库),空库 baseRevision 为 null,affected 使用合并后的有效值;
  未指定 formatVersion 时沿用当前 revision 的版本，空库才默认版本 1。
  `previewConfigRoute` 复用准入同一路径函数,显式路由仍须通过 workspace 准入,
  layout 由实际 binding 决定,输出规则命中、
  workspace 绑定、完整最终目录、模型组与输出 channel;v2 规则已命中但请求未给
  repoRef 时返回命中结果并附 note(实例绑定与布局变量在准入时解析),不再误报
  unbound;`diagnoseConfigReadiness`
  报告 disabled/store_unavailable/empty/snapshot_missing/ready 五态。

### 3.16 运行时配置 generation 与管理 API(runtime-config / config-api)

`config_sources.database.enabled` 默认关闭。启用后，`backend: storage` 使用
SQLite/PostgreSQL 配置库，`backend: redis` 复用 `storage.cache.redis` 连接声明。
CLI 传入 legacy 转换后的原始文件文档与 SHA-256 digest；defaults 只在合并后应用。
namespace 与 API 采用同一规则：1–64 个字母、数字、点、下划线或连字符，以字母或数字开头。

`RuntimeConfigManager` 将 effective config 深度冻结，并构建执行图和 workspace
runtime。每次 webhook 在 profile 查找及鉴权前重读持久 head，通过异步请求作用域
固定 generation；跨 await 的凭据解析、路径选择和接收 pin 不混用版本。head 消失、
倒退、读取失败或合并配置校验失败时暂停新接收，HTTP 返回 503 `config_unavailable`。
`/readyz` 也验证 admission。后台刷新只加速切换，不能替代屏障；关闭配置 store
会停止刷新和 session sweep。统计初始化失败时，若配置库可用且 catalog/reflection
不依赖统计库，管理员配置 API 保持可用，统计端点返回 `stats_unavailable`。
接收请求唤醒共享调度器时退出请求作用域，避免定时器继承旧 generation；具体任务
执行时再进入其 snapshot 作用域。

admission 串行采用 head，延迟的 publish install 重新读取 head，不能装回旧版本。
每个进程用启动时加载的文件与数据库 head 合并。文件 digest 只参与快照标识，不要求
与发布该 revision 时的 digest 一致。手改文件后重启可采用同一 head，并生成或重用
对应的合并快照。已接收任务按原快照的标识解析，不使用本机文件重建历史内容。
已有行的身份、namespace、resolver 或内容校验失败时拒绝激活，不覆盖不可变行。
空命名空间先持久化 revision 0
快照，保证第一次发布之前接收的任务也可在重启后恢复。首次启动以 CAS 建立唯一
 legacy_import，历史 null 引用统一解析到此版本；新任务省略版本时固定当前代。该迁移
 保留旧业务行，跨发布和重启不漂移。已有非空 pin 缺失时失败，不自动改用最新配置。

明文凭据（literal credentials）：下列注册凭据支持与 `*_env` 对应的明文字段
（`api_key`/`token`/`webhook_secret`/`private_key`/`password`/`ticket`/`webhook_url`/
`secret`/AWS 三件套/`google_application_credentials`，`user`/`username` 是标识符不封存，
web_search `credentials` 值可用 `{ value }` 对象形式），schema 层强制二者互斥，运行时
明文优先。数据库文档与运行时快照在持久化前经 `config-secret-sealing` 以 AES-256-GCM
信封加密封存（格式 `enc:v1.<kid>.<nonce>.<ct+tag>`，AAD 绑定字段名，kid 为密钥指纹
前 8 位 hex）；密钥只来自部署环境变量 `AICR_CONFIG_SECRETS_KEY`（32 字节，hex 或
base64），`AICR_CONFIG_SECRETS_KEY_PREVIOUS` 以逗号分隔退役密钥（仅解密），轮换即
换主密钥、旧密钥列入 previous，历史 revision/快照保持可解。generation 构建（含
revision 0 与快照加载）开封供运行时使用；预览、发布和恢复先认证存量密文，
缺密钥、未知密钥或认证失败时拒绝提交，加载失败时拒绝激活。
只有 env 引用的配置无需密钥。文件配置中的明文按运维自有风险处理、不封存，但数据
库模式下并入有效配置的文件明文同样经快照边界封存。管理读取 API 对所有注册明文
字段（含 `webhook_url`/`private_key`/`ticket`/`aws_access_key` 与 credentials `{ value }`）
返回 `<redacted>`；实体 update 省略注册明文字段时自动保留存值（脱敏回显无损往返），
显式 JSON null 清除；数据库侧校验依旧拒绝带凭据 URL、`private_key_path` 与未注册
的 credentia 命名键进入数据库配置。

相同 operationId 的重试按解密后配置比较，复用已提交的密文；快照并发恢复也比较
解密后内容并保留原快照，随机 nonce 不改变幂等语义。文件中继承的明文凭据受原
路径与目的地约束，数据库覆盖端点时须提供自己的凭据，不能转发文件密钥。
支持范围以 schema/能力表为准；存储连接等部署字段不自动增加明文对应项。

请求及实际编排通过 lease 持有 generation；最后一个旧 lease 释放后才 dispose，
已释放对象不留在可租借缓存中。若 worker 已租借即将激活的快照，head adoption
复用同一个 generation 及资源；租约统计独立于缓存键，异步加载租约也计入 drain。
`optionsResolver` 每次运行解析一次模型、agent、
sandbox、Review 路径策略、语言、VCS 和 publisher。模型链 entry overrides 的 map
按 key 合并（含 logit_bias），数组替换，不修改 provider 原对象。receipt/batch、
P4/SVN routing envelope、延期 envelope 和去重重审目标均传递 configSnapshotId；
metadata adapter 使用覆盖 receipt 的快照；组批在快照边界切分。

`review.include/exclude/max_files` 应用于 changedPaths，复用仓库路径 glob：
`*` 不跨目录，`**` 匹配零个或多个目录。默认 `**/*` 包含根文件，
`**/vendor/**` 仅排除 vendor 目录。sandbox 未设置 kind 时自动探测并允许 native
回退；显式容器 kind 的 preflight 失败则拒绝运行。scheduler concurrency 在 claim
边界读取当前 generation，降低限制不取消正在执行的批次。

管理员 API 挂载在 `/api/admin/config`，复用 Bearer session：

| 端点 | 当前行为 |
| --- | --- |
| GET / | 配置外壳：单次 head 读取返回 head/fileDigest/namespace、provenance、各集合记录数与 secretEnvs，不含记录与字段数据 |
| GET /collections/:kind | 单集合记录分页（limit/offset），保留禁用记录与不可变 ID，返回有效值 |
| GET /fields?page=\|prefix= | 页面字段值（页面字段与数据库优先前缀并集）或任意路径前缀下的字段值；page 未知 400 |
| GET /globals?prefix= | 全局视图先按完整路径脱敏再截取子树，集合区段不外泄 |
| GET /builtin-assets?kind=templates\|prompts、/provider-presets | 按页面加载内置模板、基底 prompt 或供应商预设 |
| GET /schema、/options/:source | 字段清单、capability、ConfigUiSpec 与协议版本；动态选项包括实体、已授权 env 名和路径模板补全 |
| POST /validate、/preview-route | 零写库预览；路由预览支持 providerFields，可选 draft 携带 baseRevision/operations，经发布前校验后解析，过期数据库基线拒绝 |
| POST /changesets | prepare → publish → install；数据库版本/operation 冲突时返回 409；持久提交但激活失败时返回 202 committed_activating |
| GET /operations/:id、/revisions、/revisions/:revision | 持久操作状态与脱敏历史、审计 |
| POST /revisions/:revision/restore | 以当前 head 为父创建新版本，重跑文件锁、引用与凭据检查 |
| GET /status | manager 状态与实际 admission 诊断；无法激活时 available=false、HTTP 503 |

JSON 按实际流式 UTF-8 字节限制为 1 MiB，提前拒绝原型键、过深结构和缺失 value。
跨源写入被拒绝；env 只返回引用名和存在性。注册明文凭据字段允许入库（封存后落库，
见上段）；带凭据 URL、`private_key_path` 与未注册的 credentia 命名键不允许新增
或恢复；读取历史值时覆盖短凭据、URL userinfo、凭据命名的查询参数
（token/api_key/secret/password/sig/signature/key 等，与写入策略同一键集）、注册明文
字段名及 headers——非凭据查询值（如 `?tenant=`/`?api-version=`）保持可见，脱敏视图可原样
回写编辑；未知驱动错误不回传原文。请求可带旧版 `fileDigest` 字段，服务端忽略它并使用
自己加载的文件。引用不存在的 baseRevision/目标 revision 与 GET 缺失 revision 同为 404；webhook 准入
中间件仅将 ConfigError 映射为 503 `config_unavailable`，下游 handler 的其他错误
按 500 处理，不邀请 provider 重试。状态查询尝试再次激活已提交
版本，实例列表按持久心跳报告当前版本和可用性。

Config 页面通过 `config-ui-spec` 声明控件，`config-ui-runtime` 与
`config-form-state` 负责草稿、继承、嵌套列表/map 和 changeset 编码。
字段 ID 与配置路径分离，行内使用相对路径；数组原子替换，未知扩展和显式空值保留。
kind 不适用的字段（如 anthropic 专属字段之于 ollama provider）渲染为不可见并
以占位符保留草稿；整区块无可见字段时隐藏该区块。模板/prompt 实体是字符串形状
记录：文档控件直接编辑整条记录值，Templates/Prompts 页下方列出只读内置资产
（各 channel kind 的内置模板与内置基底 prompt），可"复制为新数据库配置"。
页面按需加载：进入页面时先取外壳 GET /（head 与集合计数），再按页面并行取
/collections/:kind、/fields?page= 与 /globals?prefix=；同一 activeRevision 的并发
读取共享单次加载（单槽 memo），仅在读取对应资源时构建记录列表与字段视图；客户端
合并分页并校验游标。选项响应也携带 head/fileDigest，整页请求相对固定基线校验后才
一起写入缓存，跨修订时整页重试一次。失败可重试，切页后的旧响应不能覆盖新页。
刷新外壳清理未修改会话，脏草稿及暂存项保持原始基线。供应商预设和两种内置文档
各自按页读取，周计划模块在控件出现时动态导入；通用表单模块与 schema 共享。
这采用 [MDN 按需加载](https://developer.mozilla.org/en-US/docs/Web/Performance/Guides/Lazy_loading)
的入口与功能拆分方式，保留现有原生 ESM 和表单协议。
跨页暂存共享同一基线，新增引用可从暂存记录选择，统一发布一个 changeset。
重复编辑同一记录或全局页面时保留累计草稿和原始基线，重新编码完整操作；恢复到
原始值会移除对应暂存修改。丢弃暂存后清理对应编辑会话，避免旧草稿重新出现。
路由预览包含已暂存操作；尚未暂存的编辑不加入预览，草稿只保存在当前页面内存。
409 展示差异并由管理员决定重试；响应丢失先查询 operation，重试保持原 ID 和完整请求。
202 锁定该提交的编辑，继续查询激活状态。历史恢复创建新 revision，使用相同恢复协议。
文件锁定值只读，同名 shadowed 数据库实体只允许删除；脱敏占位符禁止回写。

runtime state 账本采用 memory/SQLite/PostgreSQL/Redis 同一 CAS 约定，记录
legacy_import、instance、接收 pin、queue version 和 catalog 结果。接收先写 pin，
再写 receipt/job，成功持久化前不返回接受；pin 结束后保留到对账。GC 先读 pin，
再完整读取 receipt/routing/batch/deferral/queue 引用；任何后端失败都停止回收。
未展开、可重试或 claimed 任务仍算引用；活跃 owner 的 pin 保留，失联 owner 和
无任务引用的遗留 pin 经 5 分钟宽限回收。configVersion 写入结果和 run.json；
队列使用应用账本，不修改 BullMQ 私有键。关闭等待 GC 和任务 lease。

v2 routing 在已鉴权来源范围内选择 workspace、路径、analysis 和输出；显式空列表
关闭该类输出，禁用最后一条规则仍是 v2。global → defaults → instance → route
合并 agent/search/sandbox/review，数组整体替换。repository-owned 配置仍只可选择
agent.default，不能借代码仓库调整批准、搜索凭据或沙箱权限。

Review 路径筛选在 fetchScoped 前执行。max_patch_bytes 和 fetch_extra 按 UTF-8
计数；`max_files` 与 `max_patch_bytes` 只计过滤后参与分析的文件——diff 以过滤后
pathspec 请求，被 include/exclude 排除的文件从不计入预算（dry run 分析集为空时预览
性 diff 不触发预算拦截）；VCS 适配器必须遵守请求的 pathspec，返回未裁剪 diff 会破坏
该约定。额外上下文请求串行占用每次 run 的文件/字节预算，拒绝越界路径和超额读取。
incremental=false 追加 head 完整文件（同样只计分析集），受 patch 字节上限约束；skip_lgtm 仅控制
分析提示。head_only/per_commit 消费有界提交元数据（256 条/1 MiB），后者在一次分析
中提供带提交标记的补丁，并要求核对最终 head；历史改写保持端点比较。根提交采用
[Git diff-tree --root](https://git-scm.com/docs/git-diff-tree)，不硬编码 SHA-1 空树。
reflection 同时执行过期、保留期、条数和 UTF-8 字节限制；窗口删除语义分别依据
[SQLite](https://www.sqlite.org/windowfunctions.html) 和
[PostgreSQL](https://www.postgresql.org/docs/current/functions-window.html) 的窗口函数规则。

catalog 配置和 triage 按 generation 构造；激活前固定全部配置模型的目录结果，CAS
持久保存并校验 hash，旧任务重启后不随共享目录刷新变化。目录缓存与连接按 backend
共享，到 generation drain 后关闭。并发限制在新 claim 更新；共享 token bucket
保留发布前额度，实际 LLM 请求逐 provider 限流。原生 agent CLI 按 launch 限流，
内部 HTTP 请求由对应 CLI 管理。预算累计已报告费用，后续调用前检查新上限；一次
请求可能在返回费用后超过上限，不能作为远端计费硬封顶；进程重启不保留内存日预算。

CLI `serve` 收到可捕获的 SIGTERM/SIGINT 后关闭监听并停止 admission/claim，等待
已接收 HTTP、worker、异步审查 timer/retry、发布及结果落库，再关闭数据库和队列。
`RuntimeConfigManager.status()` 显示 draining、pendingTasks 与 activeLeases；
`/readyz` 在排空时返回 503。QueueWorker 在 claim 仍未返回时也必须等待，30 秒未排空
明确失败，不能关闭其存储。Redis 队列关闭 Worker/Queue 两个连接。进程管理器强杀、
Windows 的强制进程终止不触发该协议；部署升级必须确认全部旧进程已退出。

secret 授权来自原始文件引用及仅文件可写的 config_sources.secret_refs：env、稳定
目标路径和 destinations 必须完整匹配。修改 endpoint、代理、关联 trigger 或继承
凭据的 model/search/channel/context repository 目的地需要相应用途授权。预览、
发布、restore 和新 head 激活使用同一检查，未授权环境变量不会被查询。规则依据
[OWASP 出站目标白名单原则](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)，
约束配置可引用的凭据与目的地；它不替代部署网络层的 DNS/重定向访问控制。

未指定 trigger 的 channel 会使用接收事件的兼容 profile；secret policy 因此检查全部
兼容 profile 的凭据和有效目的地。显式 trigger 缩小候选集合。GitHub App token 按
输出 channel 的 trigger 与目标仓库获取。GitLab MR 输出保留完整 namespace 路径，
只接受项目内 MR iid；Note Hook 从顶层 merge_request 读取。

预览 API 保留已验证并计算出的 workspaceInstanceId 与 layout，避免 SHA-256 标识被
通用高熵脱敏器误删；来源变量仍经过脱敏，预览不写 revision、审计或目录。

P4/P5 本地验收见 M19，P6 管理 UI 验收见 M20，P7/P8 集成与同版本跨进程验收见
M21/M22；复审修复见 [M23](milestones/M23.md)，指定旧版本兼容、CLI 排空和两平台
真实服务最终证据见 [M24](milestones/M24.md)。

### 3.17 tgrep 代码搜索缓存

- 运行镜像在 amd64/arm64 内置固定版本的 `microsoft/tgrep`。Git 评审从普通 clone
  用 `git archive` 提取评审 revision，再用 `tgrep index` 构建磁盘索引。检索语料以
  Git archive 为准，受 `export-ignore` 等 Git 属性及 tgrep 文件资格限制。
  解包读取到管道 EOF，再检查 Git 与 tar 的退出状态，避免将归档结束块后的填充误判为失败。
  P4、SVN 与 dry-run 走各自的 VCS 上下文路径。
- 默认缓存位于 `<instanceRoot>/.tgrep-cache/`，可将 `search.tgrep.data_dir` 指向
  其他服务端本地目录。按仓库与 revision 复用未过 TTL 的快照。新 revision 或 TTL
  到期会建立独立快照，索引完成后才发布。在途评审保留原快照直至沙箱退出，
  每小时清理无在途评审的旧快照。默认保留最近使用的一代，超过
  `cleanup_after_days` 后也会清理该快照。
- `search.tgrep.incremental` 默认开启，可显式关闭。按[各仓库的最近耗时](tgrep-incremental-index.md#按仓库选择构建方式)选择全量或增量，定期复测。
  选择增量时，支持的 Linux 环境将新 archive 的内容差异
  同步到私有构建目录，等待固定版 tgrep 完成校验，再封存独立评审快照。启用时每个
  兼容范围最多保留最近三代，失效代停止发放，已有租约释放后回收。文件哈希使用有界并发，
  批量核对私有前驱的路径、inode、大小、纳秒级时间戳和执行位。重算变化文件哈希并比对完整树摘要。
  持有写锁时直接更新清单中的变化项，省去同步后的整树扫描。
- 外部 Agent 的 MCP 子进程收到 `AICR_TGREP_INDEX_DIR` 与 `AICR_TGREP_SOURCE_DIR`。
  Native 沙箱使用宿主路径，Docker/Podman 分别只读挂载 checkout 和索引到
  `/workspace/tgrep-cache/checkout` 与 `/workspace/tgrep-cache/index`。
  容器索引的 `meta.json` 记录容器内绝对路径，数据文件用硬链接共享，必要时复制。
  Native LLM 在宿主执行 JSON 工具调用，把结果放入后续上下文。自定义 Agent
  镜像没有 tgrep 时也可用这一条 JSON 路径。
- `aicr.search_code` 支持正则、`literal`、`path_glob`、`case_insensitive` 和
  `max_results`。整个查询默认最多 50 条，硬上限 200 条和 64 KiB。
  结果用于定位源码，提交问题前读取当前评审 revision 的相关代码。索引不可用时，
  有 shell 的 Agent 可查物化文件，各路径均可按需请求 VCS 上下文。
- `search.tgrep` 可选字段及默认值由 `resolveSearchTgrepConfig` 定义。省略整段时，
  规范化配置维持原有形状，避免改变旧快照的 hash。

[增量索引与回收设计](tgrep-incremental-index.md)
记录了私有构建目录、发布边界和验收条件。

## 4. 默认评审 Prompt 规范

- 默认 system prompt 只保留稳定硬规则、输出协议与安全边界。
- 详细调研、采纳/拒绝理由和样例留在 `docs/prompt-research.md`。
- repo-local AI 资产按路径和优先级按需装配，不直接把全量仓库文档塞进系统 prompt。
- 删除行、旧代码、上下文缺失等高风险区域需要在 prompt 中显式约束，降低 hallucination。
- 工具接口约定是真源；prompt 不应单方面扩展未实现的工具名或字段。
- 输出以发现的问题为中心：无 actionable problem 时 `aicr.skip` 即完整输出；summary 只
  框定已报问题，不枚举检查过但没问题的文件或方面。

## 6. 安全模型

- webhook / trigger 入口先鉴权，后入队。
- secret scrubber 作用于 prompt、日志和最终输出。
- 数据库中的明文凭据只存 AES-256-GCM 信封密文，密钥仅来自部署环境；读取面一律脱敏。
- sandbox 保证最小权限、最小挂载、最小网络/命令能力。
- 归因、作者信息、target URL 等外部可见数据必须可验证，不能靠模型猜测。
- 远端部署和调试流程中不得打印 `.env` 或 secret 文件原文。

## 7. 测试与验证策略

- 默认仓库级验证顺序：
  1. ESLint
  2. TypeScript build / typecheck
  3. Vitest
  4. markdownlint
  5. 构建
- Dashboard 浏览器门禁：`pnpm test:browser` 运行 Playwright 套件（`tests/browser/`），
  覆盖管理 UI 的组合交互；CI 中以独立 job「Dashboard browser gate (P6)」执行。
- 变更配置 contract、输出 contract、runtime bundle、sandbox 行为时，都要补对应测试。
- AI 资产变更至少要过 markdownlint，并检查 skill frontmatter / 目录名 / `name` 一致性。
- 文档不是“写完就算”，它们与示例、测试、配置 shape 一起构成实现约定。

### 7.1 测试 ID 家族图例

代码注释与断言中引用的历史测试矩阵 ID 对照：

| 家族 | 含义 | 执行位置 |
| --- | --- | --- |
| S01–S13 | ConfigStore | core/test/config-store-conformance.ts 与各后端测试 |
| M01–M20 | 迁移/版本 | migration-runner、store-migration-fixture、post-migration-consumption |
| H01–H18 | 运行时消费者 | runtime-generation、runtime-config、config-components |
| R/B | 路由/组批 | runtime-http、routing-admission、auto-commit 系列 |
| A01–A08 | 管理 API | server/test/config-api.test.ts |
| U01–U24 | 表单与字段清单 | core config-ui/form-state/config-components、browser config-ui |
| E01–E10 | 组合端到端 | config-e2e-publish-review、进程/live/browser 测试 |

ID 只作历史索引，新证据直接引用测试文件与断言。

## 10. 扩展点

### 10.1 Context Provider 插件

- 为 AST、LSP、RAG、跨仓额外上下文等能力预留插件接口。
- 插件应返回结构化 `ContextChunk`，由 orchestrator 统一参与压缩与 prompt 组装。
- 外部 MCP server 如果只是上下文提供者，应通过 AICR 的 allowlist 和单一工具面暴露。

### 10.2 Output Pipeline 中间件

- 输出在 dispatch 前可经过 `redact`、`dedupe`、`render`、`rateLimit` 等中间件。
- 审批流未来以中间件形式扩展，而不是硬编码到 dispatcher。
- 状态机的新增中间态只在启用审批等能力时可见，对默认部署透明。

## 11. 部署概览

- 首选单容器自托管，监听 HTTP，由反向代理处理 TLS。
- 生产部署应保留：
  - `config.yaml`
  - `.env`
  - 数据目录
  - 日志目录
  - workspace 持久卷
- Podman / Docker 使用同一构建与运行约定，差异通过 engine 选择吸收。
- 健康检查统一使用 `/healthz`。
- 远程部署的操作性说明以 `example/README.md`、`docs/podman.md` 与仓库技能为准；`development/README.md` 是当前仓库操作约束，不是对外产品文档。
