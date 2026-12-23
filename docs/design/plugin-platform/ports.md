# SDK v1 领域端口与数据契约

[组件表](extensions.md)说明每种现有能力归谁，[接入指南](sdk.md)定义注册、传输和钩子。
这里约定每个领域的输入、输出和副作用。实现按 `@aicr/plugin-sdk/contracts/<domain>` 导出。
表中一个操作对应一个请求对象，末尾另传 Call。箭头表示 Promise 结果，stream 表示 AsyncIterable。
同一格内不同操作由方法名区分。标为可选的能力须在预检中协商，不能用空成功冒充支持。

## 共享类型和错误

| 类型 | 必填字段和规则 |
| --- | --- |
| Call | scope、callId、logicalCallId、parentId（根为空）、operationId、attemptId、授权句柄、fence、deadlineMs、signal。句柄和信号不序列化 |
| Ref / BodyRef | 受权来源定位或对象 ID、摘要、长度、媒体类型、作用域、到期时间。调用者只读，范围读取复验权限 |
| Limit | deadlineMs、maxBytes、maxTokens、maxCalls、maxConcurrency、costMicros、currency。缺省取宿主上限，不能解释成无限 |
| Page | items、next（末页为空）、snapshot、truncated、reasonCode。首请求绑定过滤条件，后续游标不可换代 |
| Change | operationId、expectedVersion、inputDigest、payload。创建指定不存在，修改或删除匹配版本，复用键但摘要不同返回冲突 |
| Receipt | id、operationId、state、at、digest、proofRef、reasonCode。交付状态为 confirmed、rejected、unknown，可附 retryAfterMs 和 remoteRef |
| Failure | code、messageKey、args、retryClass、retryAfterMs 可选、diagnosticRef 可选。类别 permanent、transient、quota、cancelled、uncertain |
| Resource | owner、kind、name、version、locale、schemaRef、digest、bodyRef。标识常量、可见语言键和默认内容分别管理 |

上线前用同一数据定义生成类型、运行时输入输出校验、浏览器描述、示例和负例。
未知必需字段、超大集合、路径越界、未声明版本与无效枚举返回 invalid_contract，禁止执行。
权限拒绝、旧 fence、过期、冲突分别用 denied、lost_lease、expired、conflict。
外部副作用未知返回 uncertain 并附原意图，禁止普通重试。时间用 UTC 毫秒，间隔、令牌、字节和微货币分列。

## model、engine

| 端口 | 方法与类型 | 实现约束 |
| --- | --- | --- |
| ModelCatalog | list(filter,cursor) → Page<br>resolve(modelRef) → Model<br>refresh(snapshot) → revision | Model 包含 provider、模型 ID、协议、窗口、工具、推理、输入模态、CacheCaps、价目版本和有效期 |
| ModelProvider | capabilities(model) → Caps<br>validate(request) → Issues<br>stream(request) → stream Frame<br>complete(request) → Reply | Request 含 purpose、modelRef、messages、tools、limits、outputSchema、选定提示与协议字段。Reply 含有序内容块、工具、结束原因、usageRef |
| ModelProvider | classifyError(status,code,phase) → Failure<br>normalizeUsage(rawRef,protocolVersion) → CacheUsage | Frame 含物理 ID、seq、kind、contentRef、toolCallId。拒绝终态后增量与伪造工具 ID，完整流和单次路径共享归一化 |
| CredentialSource | acquire(binding,purpose,audience) → Handle<br>refresh(handle,version) → Handle<br>revoke(handle) → Receipt | 临期刷新按身份合并。过期或撤销前签发的句柄也逐次检查。原值仅在有权的出口使用 |
| ChainPolicy | expand(chain,stage) → Candidate[]<br>filter(candidates,requirements) → eligible + excluded<br>rank(eligible,stats) → ordered<br>next(history,error,remaining) → wait / switch / stop<br>settle(attempt,usage) → chargeProposal | 记录所有排除原因、优先级、重试时间和预估。宿主二次校验资格、账户、窗口和预算，唯一扣账 |
| AgentEngine | open(SessionSpec) → Session<br>run(session,turn) → stream AgentEvent<br>steer / followUp(InputCommand) → Receipt<br>abort(session) → Receipt | 会话绑定实例、叶、工具表和插件代次。accepted 与实际消费分开，取消原因写入控制记录 |
| AgentEngine | checkpoint(session) → Checkpoint<br>resume(checkpoint) → Session<br>close(session) → Exit | 保存叶、消息与工具摘要、已确认请求、待办和资源锁。按当前 Call 校验范围，关闭返回进程状态与未决调用 |
| LoopPolicy | prepare / decide / validate | [主循环契约](agent-sdk.md#agent-loop)定义继续、等待、收束、中止和无进展保护 |
| ProgressPolicy、RetryPolicy | inspect(GuardView) → Restriction<br>restrict(failure,ordinal,earliestMs,remaining,candidates) → 限制 | [循环与重试](loop-guard.md)只允许减少动作、排除候选或延迟重发。计数、去重与实际发送权归宿主 |

**增加模型协议**时注册 ModelProvider 和可选目录，声明实例 schema、认证用途、授权端点、流能力和错误映射。
先在固定单次请求对比末条消息、工具和费用，再接 Pi 流。只增加选路策略时注册 ChainPolicy 即可。
例如分类链主候选不支持结构化输出时在 filter 淘汰，备用候选首次请求前限流则 next 返回等待时间。
若已发出工具调用，先对账再决定能否切换。每次候选变更均保留理由与费用。

## ingress、auth

| 端口 | 方法与类型 | 实现约束 |
| --- | --- | --- |
| Trigger | routes() → Route[]<br>normalize(verifiedEnvelope) → ReviewIntent[]<br>ack(receipt) → ProtocolReply | Route 定义方法、路径、内容类型、大小、认证、超时、回调模式。宿主分配前缀。原始信封包括字节引用、规范请求头、来源与接收时间 |
| Subscription | open(binding,checkpoint) → stream Envelope<br>ack(cursor,receipt) → offset<br>close(reason) → Receipt | 连接恢复读取最后已确认游标。按平台时限区分连接确认与业务受理。重复派发复用入口收据 |
| RequestVerifier | verifyRaw(bodyRef,headers,time) / verifyToken(tokenHandle,audience) → Principal<br>replayKey(envelope) → key + expiry | 保留原字节，防重放记录跨副本。Principal 含来源域、外部 ID、验证强度和到期时间 |
| Authenticator | discover(binding) → LoginMethods<br>begin(returnTarget,transaction) / respond(challenge,responseHandle) / callback(transaction,envelope) → Step | Step 为 challenge、redirect、verified 或 denied。登录事务绑定浏览器、实例、单次随机值、允许回跳与过期。认证材料只能由受信处理器消费 |
| Authenticator | refresh(grantHandle) → Step<br>logout(session,returnTarget) → LogoutAction | 注销先撤本地会话。外部登出失败不得复活。回调验证归属后原子消费事务 |
| Directory | lookup(externalId) → Member<br>groups(member,cursor) → Page<br>delta(watermark,cursor) → Page<br>disable(member,reason) → invalidation | 外部域与稳定 ID 联合映射。disable 只提交本地失效建议。不得默认反写外部目录 |
| Authorizer | decide(subject,action,resource,environment) → effect + scopes + obligations + expiry + reason | 所有必要授权取交集。插件间拒绝优先，超时拒绝。工作区管理员不能创建平台管理权 |
| SessionStore | issue(principal,expiry) / rotate(session,expectedVersion) → SessionRef<br>revoke(session) / invalidatePrincipal(id) / sweep(before) → Receipt | 轮换旧会话立即失效，按主体和过期建索引。恢复管理员脱离可失效的外部提供方 |

- LDAP 实现 begin、respond、Directory。用户输入换一次性凭据句柄，受保护连接内查唯一 DN、
  执行绑定、解析受限组层级。零项、多项、空密码、连接降级和组映射过期均有拒绝用例。
- OIDC 实现 discover、begin、callback、refresh、logout。保存 issuer、client、state、nonce、PKCE 与回跳绑定，
  校验签发方、受众、时限与一次性授权码。以 issuer 和 subject 标识用户。
- SAML 发布 SP 元数据并注册限定 ACS，固定 IdP 信任、证书与请求关联。校验所消费断言的签名、受众、
  Destination、Recipient、时间与重复 ID。仅消费验证库交回的已验证断言。首版仅验证受控发起登录。
- HTTP 机器入口提交 workspaceId、repositoryId、base、head、target、outputPolicy 和 Idempotency-Key。
  返回 runId、statusUrl、acceptedAt。无认证 401，越权 403，冲突 409，非法绑定 422，超限 429。
  对外拒绝信息不含其他租户是否存在。协议依据见[认证约束](extensions.md#触发身份与授权)。

## source、search、sandbox

| 端口 | 方法与类型 | 实现约束 |
| --- | --- | --- |
| RevisionSource | resolve(repo,target) → RevisionSet<br>listChanges(base,head,cursor) → Page<br>diff(pair,paths,limit) → DiffRef | 固定 repo、view、base、head 和父关系。保留添加、删除、改名、模式、二进制、编码、截断状态 |
| RevisionSource | listTree(TreeQuery) → Page of Entry、statMany(Batch) → 元数据逐项结果、readMany(ReadBatch) → BodyRef 逐项结果 | [资源增量获取](agent-resources.md#增量获取与完整性)固定版本和视图。目录枚举与 listChanges 独立，版本不符、无权限、内容缺失和截断分别返回 |
| RevisionSource | readRange(revision,path,range) → BodyRef<br>history / blame(ref,cursor) → Page<br>materialize(snapshot,paths) → TreeRef<br>release(tree) → Receipt | 按具体 VCS 校验路径和版本。视图不全返回显式缺口。其他插件无宿主绝对路径 |
| ResourceDiscovery、ResourceResolver | declare(DiscoveryInput) → ResourceRule[]、resolve(rules,candidates,coverage) → accepted + conflicts + gaps | [Agent Resource SDK](agent-resources.md#sdk-接口与接入步骤)按声明和授权汇总资源。宿主选择受信版本，解析器不能擅自扩大来源 |
| ResourceSnapshot、ResourceMaterializer | stage / open、load / release | 仅宿主可提交清单与根运行的绑定。节点按固定版本、当前权限和预算补读，释放幂等 |
| ResourceLifecycle | reconcile(binding,previous,current,authority) → affected + cursor、invalidate(event,cursor) → Receipt | 只按当前可信发布或完整对账推进版本。消费方按目标代次失效，旧运行、部分页和影子结果不能删除有效资源 |
| SourceLease | acquire(snapshot,view) / renew(lease,fence) → Lease<br>verify(lease) → validUntil<br>release(lease) → Receipt | Lease 含 owner、fence、expiresAt、treeDigest。持有者与范围变化必须重新领取 |
| Indexer | build(tree,version) / incremental(previous,delta) → Index<br>verify(index,snapshot) → Coverage<br>stats(index) → Usage<br>expire(index) → Receipt | Index 含来源、权限分区、解析器、清单摘要和水位。不满足增量前提走重建 |
| Search | plan(question,scope) → Queries<br>query(index,query,cursor) → Page<br>expand(hit,depth) → Hits<br>rerank(hits,question) → ranked<br>cite(hit) → Ref | 每条保留命中原因、范围、代次、截断与重读摘要。web 结果只作外部线索 |
| Sandbox | probe(hostProfile) → Caps<br>negotiate(required,available) → Profile 或拒绝<br>prepare(profile,tree) → SandboxRef | 限只读挂载、临时写、身份、网络、IPC、CPU、内存和进程。声明实际隔离级别，native 不可冒充隔离 |
| Sandbox | spawn(ref,programId,args,stdinRef) → stream ProcessEvent<br>abort(ref,reason) → Receipt<br>collect(ref) → Exit<br>dispose(ref) → Receipt | 分离输出、错误、用量和退出状态。按进程树取消，销毁前核对残留，失败隔离资源并报警 |

## routing、agent、prompt、tool

| 端口 | 方法与类型 | 实现约束 |
| --- | --- | --- |
| RoutePolicy | evaluate(stage,facts,candidates,remaining) → pass / exclude / propose + reason + evidenceIds | 每个阶段在清单独立声明读写字段。对同一输入重放排序可解释，模型分类要保存输出版本 |
| Specialist、Planner、Joiner | describe / match / prepare / parse、propose / revise、group / verify / compose | 输入、报告、分歧、依赖和重试见[专项运行规则](agent-execution.md#专项注册) |
| PromptSource | list(owner,cursor) → Page<br>resolve(resource,version,locale) → Resource<br>preview(resource,vars) → Rendered | 远端标签在发布时解析到具体版本，运行中读取校验摘要。预览用脱敏样本和同一渲染器 |
| PromptPatch | apply(blockId,baseDigest,patch) → Block | 只支持许可段的 prepend、append、replace、remove。保护段禁止改，变量不匹配或摘要漂移即拒绝 |
| SkillSource、SkillSelector | list / resolve / read、match | [Skill 生命周期](agent-sdk.md#skill)区分来源、装载与资源补读。选择器只接收自动目录。[用户调用](skill-invocation.md)由宿主单独受理和撤销 |
| SkillSummarizer、SkillIndex | generate(SummaryInput) → SkillHints、update(Change) → Receipt、search(SkillQuery) → Page of SkillHit | [路由与摘要](skill-routing.md#配置和插件接入)限定模型链、工作区和版本。生成器只提议，索引只返回受限命中，宿主负责发布和逐次鉴权 |
| SkillSummaryRetention | purge(target,cursor) → Receipt、verify(target,cursor) → PurgeCheck | [按代次清除](skill-summary-lifecycle.md)并核验存储和索引的所有分页。宿主持有撤销权，逐后端检查收据 |
| ContextContributor、ContextPolicy、ToolPresenter | collect、transform、present / read | 分段输入、裁剪、结果投影和补读见[上下文契约](agent-sdk.md#上下文) |
| Compactor、SessionMemory | propose / compact / restore、append / recall / fork / expire | [执行规程](context-execution.md)定义候选叶切换、恢复和分支边界。记忆不作为知识库参与比较 |
| PrefixPolicy | plan / explain | 段与前缀控制见[缓存协议](context-cache.md#sdk窗口和压缩)。实际 provider 用量独立回报 |
| ToolProvider | list(session,cursor) → Page<br>resolve(toolId,version) → ToolDefinition<br>dispose(session) → Receipt | 在会话首轮前冻结目录，名称冲突或依赖未就绪则拒绝激活，释放只影响对应会话 |
| ToolDefinition | describe() → name + inputSchema + outputSchema + effects + capabilities<br>invoke(args) → stream ToolEvent<br>cancel(toolCallId) → Receipt | 进度有界，唯一终态含 contentRef、structuredRef、isError、digest。声明只读或有副作用及幂等性，工具输出始终当作数据 |
| McpConnector | initialize / listTools / invoke / cancel / shutdown | [MCP 协议桥](agent-sdk.md#mcp)固定版本、传输、工具表、调用身份与取消语义 |

接入一个新 MCP 工具时，按实例命名空间注册 ToolDefinition、两个 schema、授权动作、传输与最大输出。
在 [Pi 工具桥](agent-execution.md#三个内置扩展)生成映射，工作区只选已授权子集。
文件写入要求 sandbox 写句柄、相对路径和预期摘要，返回补丁引用。模型不能把路径或工具名当权限。
读取工具必须保留来源、行范围和截断游标。报告工具只暂存候选。

## knowledge、evaluation

| 端口 | 方法与类型 | 实现约束 |
| --- | --- | --- |
| KnowledgeSource | enumerateChanges(cursor) → Page<br>read(ref) → BodyRef<br>verify(ref) → EvidenceState<br>revoke(ref) → Receipt | 每次变更有复用安全的 changeId，撤回传播到所有派生引用 |
| KnowledgeStore | snapshot(scope) → Snapshot<br>readVersion(id,version) → Entry<br>history(id,cursor) → Page<br>commit / restore / tombstone(Change) → head + Receipt | 单写主库。版本追加，覆盖移动指针，版本冲突重读 |
| KnowledgeIndexer | applyDelta(changeSet) → offset<br>checkpoint / lag(index) → Watermark<br>rebuild / compact / drop(index) → Receipt | 有序消费，缺号停止补齐，离线构建候选代后再发布 |
| Retriever、Inspection | capabilities / pin / probe / enumerate<br>search(query,cursor) → Page<br>expand(hit,limit) → Evidence[]<br>hydrate(hit) → Ref[]<br>cancel(queryId) → Receipt | [请求与证据字段](knowledge.md#sdk-端口)及[精确查验](knowledge-plugins.md#绑定和调用)独立于相似度排序 |
| FusionPolicy | plan(query) → members<br>filter / dedupe / rank(evidence) → selections<br>pack(selections,limit) → segments<br>explain(id) → decisions | 固定阶段输入摘要，输出需保留所有来源与排除理由 |
| Embedding、Reranker | embed(textRefs,model) → vectorRefs + dimensions<br>score(query,hits,model) → ordered + usageRef | 模型与维度进索引键，外发前检查许可，不混用原始分值 |
| Extractor、Judge | extract(deltaOrUnit) → obligations<br>checkFreshness / findGaps(items,observations) → cases<br>resolveConflict(case,sources) → decision | 只出结构化变更建议。独立链直接裁决，主库条件提交，失败原地重试 |
| Evaluator | sample(cohort,seed) → CaseSet<br>replay(caseSet,arms) → Trial[]<br>score(trial,labels) → Metrics<br>compare(trials) → Comparison<br>export(id) → BodyRef | 固定对照、分母、样本版本和未知值，评估运行禁止回写生产 |

## output、feedback、live

| 端口 | 方法与类型 | 实现约束 |
| --- | --- | --- |
| Delivery | prepare(resultRef,target,policy) → Intent<br>send / reconcile(storedIntent) → Receipt | Intent 绑定实例、目标对象、动作、内容摘要、凭据用途和幂等键。按目的地与操作对账 |
| Egress | prepare(resultRef,destination,method,template,credential) → Intent<br>dispatch / status(intentId,digest) → Receipt | 发送与状态查询分授权，投递正文不可再次编辑。其他用途的网络请求使用独立受限服务 |
| Feedback | normalize(verifiedEvent) → externalObject + actor + action<br>correlate(object) → resultRef<br>apply(Change) → Receipt | 事件必须绑定已发布对象和有权操作者。重复与乱序显式处理。删除或转交外部对象不自动认领 |
| Quality、Improvement | sample(policy) → cases<br>detect(outcome) → signals<br>cluster(signals) → groups<br>verify(group) → verdict<br>propose(verdict) → changeRef<br>compare(changeRef,cases) → Trial[] | 运行诊断、质量反馈与知识维护隔离。建议只可进离线对照，未经发布无线上效力 |
| LiveObserver、LiveProjection | subscribe(filter,cursor) → stream Event<br>ack(seq) / close() → Receipt<br>project(event) → Fields | 投影只读，不覆盖原事件。仅在获权后读取详情 |
| LiveAdvisor、LiveAction | suggest(snapshot) → Advice[]<br>describe() → Actions<br>validate(command) → Issues<br>execute(command) / status(operationId) → Receipt | Command 含 executionId、目标叶、预期状态、输入引用。查看与执行分权，详见[详情](sdd.md#实时过程的插件接口) |

## storage、telemetry、operations

| 端口 | 方法与类型 | 实现约束 |
| --- | --- | --- |
| StateStore | read(collection,key,version) → Row<br>scan(index,range,cursor) → Page<br>commit(preconditions,mutations,outbox) → Receipt<br>migrate(schema,expected) → revision | 只接受登记的类型化操作。CAS、唯一性、租约与 outbox 同事务，禁止跨远程等待持锁 |
| ConfigStore | get(generation) → Snapshot<br>stage(Change) → candidate<br>publish(candidate,expected) → Receipt<br>history(cursor) → Page | 候选先预检，发布指针比较并交换。回退生成新代次 |
| Queue | enqueue(job,key,due) → Receipt<br>claim(filter,ttl) / renew(lease) → Lease<br>ack / retry / deadLetter(lease,outcome) → Receipt | 租约到期可重领。ack 不确认未知副作用，重试保留原键和退避时间 |
| Cache | getMany(namespace,keys) → hits + misses<br>put(key,ref,ttl,expectedEpoch) → status<br>invalidate(scope,epoch) → Receipt | 带 TTL、容量、版本，支持条件写才声明 CAS。故障回源 |
| BlobStore | begin(meta) → upload<br>part(upload,index,digest,body) → partRef<br>complete(upload,parts,condition) → version<br>abort(upload) → Receipt | 对象摘要核验、条件提交和孤儿回收。内容引用不等于用户可访问 URL |
| BlobStore | read(version,range) → stream bytes<br>head(version) → Meta<br>delete(version) / sweep(before) → Receipt | 清理遍历所有历史版本并记录未完成对象，恢复应用删除清单 |
| Telemetry | metrics(points) / trace(spans) / log(records) / audit(events) → Ack<br>flush(deadline) → pending<br>health() → status | 批次有去重键、资源标签和丢弃数。普通上报有界，审计另行持久化 |
| Redactor、Quota、Pricing | redact(bodyRef,policy) → safeRef + classes<br>estimate(plan) → Limit<br>quote(usage,priceVersion) → money | 只能加强遮蔽或缩小配额。未知价格不视为免费。不得将明文传给未授权插件 |
| Retention、Backup | enumerate(scope,cutoff) → Page<br>purge(Change) → Receipt<br>snapshot(scope) → manifest<br>verify(manifest) → report | 删除动作由宿主授权，恢复必须验证保留策略、对象完整性、删除标记和租约 |
| AdminContribution | describe(locale,capabilities) → fields + cards + actions<br>preview(config,sample) → View | 只交付受控组件描述，语言键与 action ID 对照清单。禁止插件脚本、任意 HTML 和直接访问控制库 |

每种实现除成功向量外，至少验证它最可能错误声称的保证。例如队列要证明重领后旧写入被拒，
搜索要证明无权限内容根本没有发往外部，模型要证明中断不会自动重发已执行工具，
观测要证明出口故障不阻断评审且审计可恢复。配套实测见[执行计划](plan.md)。
