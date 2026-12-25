# SDK v1 领域端口与数据规范

现有组件与目标插件的归属关系见[组件接口表](extensions.md)，插件注册、跨进程传输和前后钩子机制见[插件开发指南](sdk.md)。本文档定义各业务领域端口的请求输入、返回结果与副作用约束，代码按 `@aicr/plugin-sdk/contracts/<domain>` 子路径导出。

下表中每个操作对应一个结构化请求对象，末尾均额外传入宿主生成的 `Call` 参数；箭头表示返回 `Promise`，`stream` 表示返回 `AsyncIterable`。同一单元格内包含多个操作时以方法名区分。凡标注为“可选”的能力，都必须在预检或握手阶段显式协商，绝不能靠返回“空成功”冒充支持。

## 共享类型和错误

| 基础类型 | 必填字段与语义约束 |
| --- | --- |
| `Call` | 包含 `scope`、`callId`、`logicalCallId`、`parentId`（根调用为空）、`operationId`、`attemptId`、权限句柄、`fence`、`deadlineMs`、`signal`；权限句柄与 `AbortSignal` 仅在本地有效，不跨进程序列化 |
| `Ref` / `BodyRef` | 包含受权来源定位或对象 ID、内容摘要、字节长度、媒体类型、作用域和过期时间；调用方只读，每次按范围读取都会复验权限 |
| `Limit` | 包含 `deadlineMs`、`maxBytes`、`maxTokens`、`maxCalls`、`maxConcurrency`、`costMicros`、`currency`；缺省字段回退到宿主默认上限，绝不解释为“无限制” |
| `Page` | 包含 `items`、`next`（末页为空）、`snapshot`、`truncated`、`reasonCode`；首次查询固定过滤条件与快照，后续分页游标不可跨版本混用 |
| `Change` | 包含 `operationId`、`expectedVersion`、`inputDigest`、`payload`；创建时要求目标不存在，更新或删除必须匹配预期版本；复用同一 `operationId` 但摘要不同返回冲突 |
| `Receipt` | 包含 `id`、`operationId`、`state`、`at`、`digest`、`proofRef`、`reasonCode`；外部投递状态为 `confirmed`、`rejected`、`unknown`，可附带 `retryAfterMs` 和 `remoteRef` |
| `Failure` | 包含 `code`、`messageKey`、`args`、`retryClass`，可选 `retryAfterMs` 和 `diagnosticRef`；错误分类限定为 `permanent`、`transient`、`quota`、`cancelled`、`uncertain` |
| `Resource` | 包含 `owner`、`kind`、`name`、`version`、`locale`、`schemaRef`、`digest`、`bodyRef`；稳定标识常量、国际化文案键和默认正文分开管理 |

所有数据定义都是单一事实来源，上线前同步生成 TypeScript 类型、运行时双向校验器、管理端描述、正向示例与负向测试用例。遇到未知必填字段、超限集合、越界路径、未声明版本或非法枚举值时统一返回 `invalid_contract` 并阻止执行；权限拒绝、旧租约令牌、对象过期、版本冲突分别返回 `denied`、`lost_lease`、`expired`、`conflict`。外部副作用无法确认时必须返回 `uncertain` 并保留原投递意图，禁止直接走普通重试。所有时间戳统一用 UTC 毫秒表示，耗时、token 数、字节数和百万分之一货币单位（micros）分列存储。

## model、engine

| 端口 | 方法签名 | 实现约束 |
| --- | --- | --- |
| `ModelCatalog` | `list(filter, cursor) → Page`<br>`resolve(modelRef) → Model`<br>`refresh(snapshot) → revision` | `Model` 包含提供方、模型 ID、协议、上下文窗口、工具支持、推理能力、输入模态、`CacheCaps`、价目版本和有效期 |
| `ModelProvider` | `capabilities(model) → Caps`<br>`validate(request) → Issues`<br>`stream(request) → stream Frame`<br>`complete(request) → Reply` | `Request` 包含 `purpose`、`modelRef`、`messages`、`tools`、`limits`、`outputSchema`、缓存提示与协议专属字段；`Reply` 包含有序内容块、工具调用、结束原因和 `usageRef` |
| `ModelProvider` | `classifyError(status, code, phase) → Failure`<br>`normalizeUsage(rawRef, protocolVersion) → CacheUsage` | `Frame` 包含请求 ID、`seq`、`kind`、`contentRef`、`toolCallId`；拒绝流结束后的迟到增量与伪造工具 ID；流式与单次调用共用同一套用量归一化逻辑 |
| `CredentialSource` | `acquire(binding, purpose, audience) → Handle`<br>`refresh(handle, version) → Handle`<br>`revoke(handle) → Receipt` | 临近过期的刷新请求按身份合并，避免并发雪崩；即使刷新前已颁发的句柄也逐次校验；密钥明文仅在获权的出口处使用 |
| `ChainPolicy` | `expand(chain, stage) → Candidate[]`<br>`filter(candidates, requirements) → eligible + excluded`<br>`rank(eligible, stats) → ordered`<br>`next(history, error, remaining) → wait / switch / stop`<br>`settle(attempt, usage) → chargeProposal` | 完整记录所有候选的淘汰原因、优先级、重试时间和预估费用；宿主二次核对资格、账户隔离、窗口与余额，并掌握唯一扣账权 |
| `AgentEngine` | `open(SessionSpec) → Session`<br>`run(session, turn) → stream AgentEvent`<br>`steer / followUp(InputCommand) → Receipt`<br>`abort(session) → Receipt` | 会话绑定具体实例、当前会话节点（leaf）、工具目录和插件配置版本；区分“已受理”与“实际消费”，取消原因记入控制日志 |
| `AgentEngine` | `checkpoint(session) → Checkpoint`<br>`resume(checkpoint) → Session`<br>`close(session) → Exit` | 检查点保存会话节点、消息与工具摘要、已确认请求、待办事项和资源锁；恢复时按当前 `Call` 复验权限，关闭时返回退出状态与未决调用 |
| `LoopPolicy` | `prepare` / `decide` / `validate` | 见[主循环规范](agent-sdk.md#agent-loop)，控制回合继续、等待依赖、收尾、中止与停滞保护 |
| `ProgressPolicy`、`RetryPolicy` | `inspect(GuardView) → Restriction`<br>`restrict(failure, ordinal, earliestMs, remaining, candidates) → 限制` | 见[循环与重试](loop-guard.md)，只允许收窄动作、排除候选或推迟重发；计数、去重与唯一发送权归宿主 |

**接入新模型协议**时，只需注册 `ModelProvider`（以及可选的 `ModelCatalog`），声明配置 schema、凭据用途、允许端点、流式能力与错误分类规则。验证时先用固定单次请求比对末条消息、工具调用和费用，再接入 Pi 流式路径。如果只是扩展选模或降级策略，只需注册 `ChainPolicy`。例如，当主候选模型不支持结构化输出时，会在 `filter` 阶段被淘汰；若备用候选在首次发送前触发限流，`next` 会返回等待下界。若模型已经发出工具调用，必须先核对工具状态再决定是否切换候选模型，且每次切换都记录理由与费用。

## ingress、auth

| 端口 | 方法签名 | 实现约束 |
| --- | --- | --- |
| `Trigger` | `routes() → Route[]`<br>`normalize(verifiedEnvelope) → ReviewIntent[]`<br>`ack(receipt) → ProtocolReply` | `Route` 声明 HTTP 方法、路径、内容类型、大小上限、认证方式、超时与回调模式，由宿主分配路由前缀；原始信封保留未解析的字节引用、规范化请求头、来源地址与接收时间 |
| `Subscription` | `open(binding, checkpoint) → stream Envelope`<br>`ack(cursor, receipt) → offset`<br>`close(reason) → Receipt` | 断线恢复从最后确认的游标继续；按平台时限区分“连接层确认”和“业务受理确认”，重复消息复用原受理记录 |
| `RequestVerifier` | `verifyRaw(bodyRef, headers, time)` / `verifyToken(tokenHandle, audience) → Principal`<br>`replayKey(envelope) → key + expiry` | 基于原始字节验签，防重放记录跨副本共享；`Principal` 携带来源域、外部唯一 ID、认证强度与有效期 |
| `Authenticator` | `discover(binding) → LoginMethods`<br>`begin(returnTarget, transaction)` / `respond(challenge, responseHandle)` / `callback(transaction, envelope) → Step` | `Step` 返回 `challenge`、`redirect`、`verified` 或 `denied`；登录事务绑定浏览器、实例、随机防伪值、回跳白名单与过期时间；口令等敏感认证材料仅由可信处理器消费 |
| `Authenticator` | `refresh(grantHandle) → Step`<br>`logout(session, returnTarget) → LogoutAction` | 登出时先撤销本地会话，外部身份源登出失败不会令本地会话复活；回调校验归属后原子消费登录事务 |
| `Directory` | `lookup(externalId) → Member`<br>`groups(member, cursor) → Page`<br>`delta(watermark, cursor) → Page`<br>`disable(member, reason) → invalidation` | 按“外部来源域 + 稳定 ID”联合映射用户；`disable` 仅触发本地权限失效，默认绝不反写外部目录 |
| `Authorizer` | `decide(subject, action, resource, environment) → effect + scopes + obligations + expiry + reason` | 所有必需策略取交集，拒绝优先，超时即拒；工作区管理员无法越权赋予平台管理员权限 |
| `SessionStore` | `issue(principal, expiry)` / `rotate(session, expectedVersion) → SessionRef`<br>`revoke(session)` / `invalidatePrincipal(id)` / `sweep(before) → Receipt` | 会话轮换后旧令牌立即失效，按主体和过期时间建索引；紧急恢复管理员独立于外部身份源，避免外部故障导致彻底锁死 |

- **LDAP**：实现 `begin`、`respond` 和 `Directory`。用户口令换取一次性凭据句柄，在加密连接内查找唯一 DN、执行绑定并解析限深度的成员组。零匹配、多匹配、空口令、明文降级以及组映射过期均需通过拒绝测试。
- **OIDC**：实现 `discover`、`begin`、`callback`、`refresh` 和 `logout`。持久化 `issuer`、`client`、`state`、`nonce`、PKCE 与回跳地址绑定，严格校验签发方、受众、有效期及一次性授权码，以 `issuer + subject` 作为用户唯一标识。
- **SAML**：发布 SP 元数据并注册限定 ACS 地址，固定 IdP 信任锚、证书与请求关联。严格校验断言签名、受众、`Destination`、`Recipient`、时间窗及重放 ID，且只消费经成熟安全库校验后的断言节点；首版只验收受控发起的 SP-initiated 登录。
- **HTTP 机器 API**：提交 `workspaceId`、`repositoryId`、`base`、`head`、`target`、`outputPolicy` 与 `Idempotency-Key`，按[受理规则](operations.md#评审受理与去重)区分操作和重试，成功受理返回 `runId`、`statusUrl` 和 `acceptedAt`。未认证返回 `401`，越权返回 `403`，幂等键冲突返回 `409`，非法绑定返回 `422`，超限返回 `429`，且对外错误提示不得泄露其他租户是否存在。详细安全要求见[身份与授权约束](extensions.md#触发身份与授权)。

## source、search、sandbox

| 端口 | 方法签名 | 实现约束 |
| --- | --- | --- |
| `RevisionSource` 可选能力 | `changeStatus(repo, changeRef, cursor) → state + revision? + targetRevision? + next?` | [核实变更状态](knowledge.md#如何识别同一项变更)。返回 `open`、`integrated`、`closed` 或 `unknown` 及可验证的版本引用。缺少能力或证据时只允许当次使用，不能据此更新目标分支 |
| `RevisionSource` | `resolve(repo, target) → RevisionSet`<br>`listChanges(repo, base, head, cursor) → Page`<br>`diff(repo, pair, paths, limit) → DiffRef` | 固定仓库、视图、`base`、`head` 和父提交关系，完整保留新增、删除、改名、文件模式、二进制标记、编码和截断状态 |
| `RevisionSource` | `listTree(TreeQuery) → Page<Entry>`<br>`statMany(Batch) → 逐项元数据结果`<br>`readMany(ReadBatch) → 逐项 BodyRef 结果` | 见[资源增量获取](agent-resources.md#增量获取与完整性)，固定版本与视图；目录枚举独立于 `listChanges`，明确区分版本不符、无权限、内容缺失与截断 |
| `RevisionSource` | `readRange(repo, revision, path, range) → BodyRef`<br>`blame(repo, revision, path, range) → Page`<br>`history(ref, cursor) → Page`<br>`materialize(repo, snapshot, paths) → TreeRef`<br>`release(tree) → Receipt` | 按具体 VCS 语义校验路径与版本，视图不全时明确返回缺口；其他插件不得直接接触宿主机绝对路径 |
| `ResourceDiscovery`、`ResourceResolver` | `declare(DiscoveryInput) → ResourceRule[]`<br>`resolve(rules, candidates, coverage) → accepted + conflicts + gaps` | 见[Agent Resource SDK](agent-resources.md#sdk-接口与接入步骤)，汇总插件资源声明并做冲突解析；可信版本由宿主裁定，解析器不能扩大来源范围 |
| `ResourceSnapshot`、`ResourceMaterializer` | `stage` / `open`<br>`load` / `release` | 仅宿主有权提交快照与评审任务的绑定；各执行节点按固定版本、当前权限和配额按需加载，释放操作幂等 |
| `ResourceLifecycle` | `reconcile(binding, previous, current, authority) → affected + cursor`<br>`invalidate(event, cursor) → Receipt` | 仅可信发布或完整对账才能推进当前版本；消费方按目标版本失效，历史评审、分页不全或影子结果均不能触发删除 |
| `SourceLease` | `acquire(snapshot, view)` / `renew(lease, fence) → Lease`<br>`verify(lease) → validUntil`<br>`release(lease) → Receipt` | `Lease` 包含持有者、`fence`、`expiresAt` 与树摘要；持有者或范围变化时必须重新领取 |
| `Indexer` | `build(tree, version)` / `incremental(previous, delta) → Index`<br>`verify(index, snapshot) → Coverage`<br>`stats(index) → Usage`<br>`expire(index) → Receipt` | `Index` 记录来源、权限分区、解析器版本、清单摘要和同步进度；不满足增量前提时回退全量重建 |
| `Search` | `plan(question, scope) → Queries`<br>`query(index, query, cursor) → Page`<br>`expand(hit, depth) → Hits`<br>`rerank(hits, question) → ranked`<br>`cite(hit) → Ref` | 每条命中保留命中理由、范围、版本、截断状态和重读校验摘要；公网搜索结果只作外部参考，不替代仓库源码 |
| `Sandbox` | `probe(hostProfile) → Caps`<br>`negotiate(required, available) → Profile 或拒绝`<br>`prepare(profile, tree) → SandboxRef` | 限定只读挂载、临时写目录、运行身份、网络、IPC、CPU、内存和进程数；明确声明真实隔离级别，`native` 模式不得冒充安全沙箱 |
| `Sandbox` | `spawn(ref, programId, args, stdinRef) → stream ProcessEvent`<br>`abort(ref, reason) → Receipt`<br>`collect(ref) → Exit`<br>`dispose(ref) → Receipt` | 分离 stdout、stderr、资源用量与退出码；按整棵进程树终止，销毁前核查残留，清理失败时隔离资源并告警 |

## routing、agent、prompt、tool

| 端口 | 方法签名 | 实现约束 |
| --- | --- | --- |
| `RoutePolicy` | `evaluate(stage, facts, candidates, remaining) → pass / exclude / propose + reason + evidenceIds` | 每个路由阶段在清单中声明可读写字段；同输入重放排序可解释，调用模型做分类时需记录输出版本 |
| `Specialist`、`Planner`、`Joiner` | `describe` / `match` / `prepare` / `parse`<br>`propose` / `revise`<br>`group` / `verify` / `compose` | 计划统一使用 `ReviewPlan` 和 `PlanNode`，由[轻量 Graph 编排器](sdd.md#轻量-graph-编排器)执行。角色和报告见[专项注册与编排](agent-execution.md#专项注册) |
| `PromptSource` | `list(owner, cursor) → Page`<br>`resolve(resource, version, locale) → Resource`<br>`preview(resource, vars) → Rendered` | 远端标签在配置发布时解析为具体版本，运行期读取校验摘要；预览使用脱敏样本和同一套渲染器 |
| `PromptPatch` | `apply(blockId, baseDigest, patch) → Block` | 只允许对许可段执行 `prepend`、`append`、`replace`、`remove`；受保护段禁止改写，变量不匹配或基线摘要漂移时拒绝 |
| `SkillSource`、`SkillSelector` | `list` / `resolve` / `read`<br>`match` | 见[Skill 规范](agent-sdk.md#skill)，分开管理来源、加载和引用分页读取；选择器只看自动目录，[用户手动调用](skill-invocation.md)由宿主独立受理与撤销 |
| `SkillSummarizer`、`SkillIndex` | `generate(SummaryInput) → SkillHints`<br>`update(Change) → Receipt`<br>`search(SkillQuery) → Page<SkillHit>` | 见[技能路由配置](skill-routing.md#配置和插件接入)，限定模型链、工作区与版本；生成器只产出候选提示，索引只返回受限命中，宿主掌握发布与逐次鉴权 |
| `SkillSummaryRetention` | `purge(target, cursor) → Receipt`<br>`verify(target, cursor) → PurgeCheck` | 见[删除与换版协议](skill-summary-lifecycle.md)，按精确版本清理并逐页核验存储与索引后端，宿主掌握撤销权并核对所有后端记录 |
| `ContextContributor`、`ContextPolicy`、`ToolPresenter` | `collect`<br>`transform`<br>`present` / `read` | 分段输入、裁剪策略、工具回包展示和按需读取见[上下文端口](agent-sdk.md#上下文) |
| `Compactor`、`SessionMemory` | `propose` / `compact` / `restore`<br>`append` / `recall` / `fork` / `expire` | 见[上下文执行规程](context-execution.md)，约定候选节点切换、检查点恢复与分支边界；会话记忆不作为知识库参与评测对比 |
| `PrefixPolicy` | `plan` / `explain` | 分段排布与前缀缓存策略见[上下文缓存](context-cache.md#sdk窗口和压缩)；真实缓存读写量由模型提供方独立回报 |
| `ToolProvider` | `list(session, cursor) → Page`<br>`resolve(toolId, version) → ToolDefinition`<br>`dispose(session) → Receipt` | 在会话首轮请求前冻结工具目录；存在同名冲突或依赖未就绪时拒绝启动，释放仅影响对应会话 |
| `ToolDefinition` | `describe() → name + inputSchema + outputSchema + effects + capabilities`<br>`invoke(args) → stream ToolEvent`<br>`cancel(toolCallId) → Receipt` | 进度输出有界，唯一结束事件携带 `contentRef`、`structuredRef`、`isError` 和摘要；明确声明只读/写入属性及幂等性，工具输出始终视作不可信数据 |
| `McpConnector` | `initialize` / `listTools` / `invoke` / `cancel` / `shutdown` | 见[MCP 协议桥](agent-sdk.md#mcp)，固定协议版本、传输通道、工具目录、调用 ID 映射与取消语义 |

接入新的 MCP 工具时，按实例命名空间注册 `ToolDefinition`、输入输出 schema、所需权限、传输配置和返回字节上限，并由 [Pi 工具桥](agent-execution.md#三个内置扩展)生成映射，工作区只能选用已授权的子集。文件写入工具必须持有沙箱写句柄、相对路径和预期文件摘要，并返回补丁引用，模型不能把路径字符串或工具名当作权限凭证。读取工具必须保留固定来源、行号范围和分页游标；报告类工具只负责暂存候选结论，不直接对外发布。

## knowledge、evaluation

| 端口 | 方法签名 | 实现约束 |
| --- | --- | --- |
| `KnowledgeSource` | `enumerateChanges(cursor) → Page`<br>`read(ref) → BodyRef`<br>`verify(ref) → EvidenceState`<br>`revoke(ref) → Receipt` | 每次变更带可幂等复用的 `changeId`，来源撤回同步传播到所有派生引用 |
| `KnowledgeStore` | `snapshot(scope) → Snapshot`<br>`readLatest(scope, id) → Entry`<br>`readVersion(scope, id, version) → Entry`<br>`history(scope, id, cursor) → Page`<br>`commit` / `restore` / `tombstone(Change) → head + Receipt` | 宿主校验工作区、临时范围与正式范围。正式知识单写主库，各范围内同名条目独立版本化，更新与恢复追加版本。读取快照按范围版本取各条目的最新可见版本。并发冲突重新读取裁决 |
| `KnowledgeIndexer` | `applyDelta(changeSet) → offset`<br>`checkpoint` / `lag(index) → Watermark`<br>`rebuild` / `compact` / `drop(index) → Receipt` | 严格按序消费变更日志，发现序号缺口先补齐；支持离线构建候选索引后原子切换 |
| `Retriever`、`Inspection` | `capabilities` / `pin` / `probe`，可选 `enumerate`<br>`search(query, cursor) → Page`<br>`expand(hit, limit) → Evidence[]`<br>`hydrate(hit) → Ref[]`<br>`cancel(queryId) → Receipt` | 见[知识端口规范](knowledge.md#sdk-端口)与[精确查验](knowledge-plugins.md#绑定和调用)，精确存在性检查独立于相似度检索排序 |
| `FusionPolicy` | `plan(query) → members`<br>`filter` / `dedupe` / `rank(evidence) → selections`<br>`pack(selections, limit) → segments`<br>`explain(id) → decisions` | 固定阶段输入摘要，输出完整保留全部来源归属与淘汰理由 |
| `Embedding`、`Reranker` | `embed(textRefs, model) → vectorRefs + dimensions`<br>`score(query, hits, model) → ordered + usageRef` | 嵌入模型与向量维度编入索引键；向外发送文本前校验权限；不同模型的原始得分不直接混比 |
| `Extractor`、`Judge` | `extract(deltaOrUnit) → obligations`<br>`checkFreshness` / `findGaps(items, observations) → cases`<br>`resolveConflict(case, sources) → decision` | 仅输出结构化变更提案；由独立模型链裁决并交主库按条件提交，冲突或校验失败原地重试 |
| `Evaluator` | `sample(cohort, seed) → CaseSet`<br>`replay(caseSet, arms) → Trial[]`<br>`score(trial, labels) → Metrics`<br>`compare(trials) → Comparison`<br>`export(id) → BodyRef` | [技能与知识共用](sdd.md#技能路由与知识库共用的评估流程)样本版本、分母与缺失项。宿主统一调度并校验结果，评测运行不得回写正式知识库和策略 |
| `Scorer` | `score(trial, labels) → Metrics` | [专项评分插件](knowledge-plugins.md#知识评估插件)只处理已获授权的单组数据。`Ports[Port.Scorer]` 对应 `Scorer`，复用 `Evaluator` 的评分签名，不能重新抽样、判定通过或发布 |

## output、feedback、live

| 端口 | 方法签名 | 实现约束 |
| --- | --- | --- |
| `Delivery` | `prepare(resultRef, target, policy) → Intent`<br>`send(storedIntent) → Receipt`<br>可选 `reconcile(storedIntent) → Receipt` | `Intent` 绑定实例、目标对象、动作、内容摘要、凭据用途与幂等键，按目的地和动作逐项对账。未协商查询能力时，结果未知的写入等待可信回执或人工对账，禁止试发 |
| `Egress` | `prepare(resultRef, destination, method, template, credential) → Intent`<br>`dispatch(intentId, digest) → Receipt`<br>可选 `status(intentId, digest) → Receipt` | 发送权限与状态查询权限分开授权，已冻结的投递正文不可再次编辑；非投递用途的网络请求走独立受限出口 |
| `Feedback` | `normalize(verifiedEvent) → externalObject + actor + action`<br>`correlate(object) → resultRef`<br>`apply(Change) → Receipt` | 反馈事件必须绑定已发布对象和有权操作者，显式处理重复与乱序；外部对象被删除或转交后不自动认领 |
| `Quality`、`Improvement` | `sample(policy) → cases`<br>`detect(outcome) → signals`<br>`cluster(signals) → groups`<br>`verify(group) → verdict`<br>`propose(verdict) → changeRef`<br>`compare(changeRef, cases) → Trial[]` | 运行故障诊断、质量抽检和知识维护彼此隔离。[技能修改](skill-optimization.md#插件接入和管理端)和[知识策略修改](knowledge-evaluation.md#检索与融合策略的自动优化)共用隔离评测，插件不能自行发布。输出按[发布权限](sdd.md#谁能修改和发布)处理。技能只返回建议和验证结果 |
| `LiveObserver`、`LiveProjection` | `subscribe(filter, cursor) → stream Event`<br>`ack(seq)` / `close() → Receipt`<br>`project(event) → Fields` | 投影只读，不得遮盖或改写原始事件；仅在具备相应查看权时开放正文读取 |
| `LiveAdvisor`、`LiveAction` | `suggest(snapshot) → Advice[]`<br>`describe() → Actions`<br>`validate(command) → Issues`<br>`execute(command)` / `status(operationId) → Receipt` | `Command` 携带 `executionId`、目标会话节点、预期状态与输入引用；查看权与操作权严格分离，见[实时详情扩展](sdd.md#实时过程的插件接口) |

## storage、telemetry、operations

| 端口 | 方法签名 | 实现约束 |
| --- | --- | --- |
| `StateStore` | `read(collection, key, version) → Row`<br>`scan(index, range, cursor) → Page`<br>`commit(preconditions, mutations, outbox) → Receipt`<br>`migrate(schema, expected) → revision` | 同一事务核对版本、当前有效租约和去重键，写入事实和可领取的发件箱任务。网络调用在事务外执行 |
| `DataMigration` | `preflight(step) → estimate`<br>`migrateBatch(batch) → next? + written + receiptRef`<br>`verify(step) → passed + checksRef` | [插件私有数据升级](plugin-data.md#sdk-如何声明迁移能力)使用独立候选范围和可重试批次。控制库结构仍由 `StateStore` 管理 |
| `ConfigStore` | `get(generation) → Snapshot`<br>`stage(Change) → candidate`<br>`publish(candidate, expected) → Receipt`<br>`history(cursor) → Page` | 候选配置先做完整预检，发布时用 CAS 原子切换活动指针；配置回滚会生成一个新的递增版本 |
| `Queue` | `enqueue(job, key, due) → Receipt`<br>`claim(filter, ttl)` / `renew(lease) → Lease`<br>`ack` / `retry` / `deadLetter(lease, outcome) → Receipt` | 按工作区、主题和到期时间领取。按[同一租约规则](sdd.md#sqlite-与-postgresql-共用的执行流程)校验持有者、序号和有效期。结果不明先对账，重试沿用去重键和退避时间 |
| `Cache` | `getMany(namespace, keys) → hits + misses`<br>`put(key, ref, ttl, expectedEpoch) → status`<br>`invalidate(scope, epoch) → Receipt` | 带 TTL、容量上限和 epoch 版本号，只有后端支持条件写时才声明 CAS 能力；缓存异常一律回源 |
| `BlobStore` | `begin(meta) → upload`<br>`part(upload, index, digest, body) → partRef`<br>`complete(upload, parts, condition) → version`<br>`abort(upload) → Receipt` | 强制内容摘要校验、条件提交与孤儿对象清理；内部对象引用不等于可供用户直接访问的 URL |
| `BlobStore` | `read(version, range) → stream bytes`<br>`head(version) → Meta`<br>`delete(version)` / `sweep(before) → Receipt` | 删除操作需遍历全部历史版本并记录未完成对象；按[存储能力检查](plugin-data.md#存储能力检查)验证撤销、到期与备份恢复 |
| `Telemetry` | `metrics(points)` / `trace(spans)` / `log(records)` / `audit(events) → Ack`<br>`flush(deadline) → pending`<br>`health() → status` | 批次带去重键、低基数资源标签和丢弃计数；普通观测使用有界队列，安全审计走独立持久通道 |
| `Redactor`、`Quota`、`Pricing` | `redact(bodyRef, policy) → safeRef + classes`<br>`estimate(plan) → Limit`<br>`quote(usage, priceVersion) → money` | [后台预占和结算](background-budget.md#预占结算与接管)由宿主按调用登记。扩展插件只能收紧脱敏规则或缩小配额；价格缺失记为未知而非免费；严禁把明文传给未授权插件 |
| `Retention`、`Backup` | `enumerate(scope, cutoff) → Page`<br>`purge(Change) → Receipt`<br>`snapshot(scope) → manifest`<br>`verify(manifest) → report` | 宿主按[安装记录和期限](plugin-data.md#卸载后如何自动清理)授权删除，卸载后仍能独立执行和核验；备份恢复必须逐项验证保留策略、对象完整性、删除标记和活动租约 |
| `AdminContribution` | `describe(locale, capabilities) → fields + cards + actions`<br>`preview(config, sample) → View` | 仅返回受控的声明式 UI 组件描述，语言键与操作 ID 对照插件清单校验；严禁注入插件脚本、任意 HTML 或直接查询控制库 |

每种端口实现除正向用例外，都必须针对“最容易误报成功”的边界编写负向测试：例如队列必须证明任务被重新领取后旧持有者的写入会被拒绝；检索必须证明无权访问的文本根本没有发往外部服务；模型插件必须证明流中断不会自动重放已执行的工具；观测插件必须证明出口中断既不阻塞主评审，也不丢失安全审计记录。完整验证矩阵见[执行计划](plan.md)。
