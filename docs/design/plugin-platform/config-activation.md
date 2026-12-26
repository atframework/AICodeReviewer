# 配置发布、恢复与运行时诊断

本文记录 [v1.2 升级计划](v1.2-upgrade-plan.md) B3 与 B4 的配置和诊断行为。运行入口见 [platform-bootstrap.ts](../../../packages/server/src/bootstrap/platform-bootstrap.ts)，权限与接口见 [admin-api.ts](../../../packages/dashboard/src/admin-api.ts)。

## 配置层和作用域

`config.yaml` 提供部署基线，数据库中的每个已确认修订保存全部层的差异。每次只替换一个作用域。先分别应用宿主、共享默认、工作区的数据库差异，再解析工作区的继承关系。宿主模型绑定通过 `scope=host` 管理，共享层使用 `scope=defaults`，工作区层使用 `scope=workspace` 并指定 `workspace`。工作区管理员只能修改已授权工作区内允许覆盖的字段。平台管理员管理宿主、共享层、旧记录迁移、仓库与凭据目的地等设置。

| 输入 | 修改结果 |
| --- | --- |
| 省略字段 | 保留数据库记录及文件值 |
| `false`、`0`、`[]` | 保留显式值，数组整体替换 |
| 普通字段为 `null` | 移除数据库覆盖，恢复同一层文件值 |
| 工作区字段为 `{"$inherit":true}` | 跳过该字段的工作区文件值，继承共享默认值 |
| 可选凭据为 `null` | 清除凭据，必填凭据仍受校验约束 |
| `model_chains.<name>` | 整条替换，省略的候选、回退顺序、重试策略不从旧定义补齐 |

`GET /api/admin/config/schema` 返回分组、JSON Schema、可选能力及可写范围。普通管理员只会看到当前工作区获准使用的绑定能力。存储、插件锁文件、制品目录、受信执行级别、部署级并发和启动参数由部署文件维护。发布前需检查所有实际工作区对共享链的引用、模型授权、思考强度、输出覆盖和协议约束。

`GET /api/admin/effective-config` 中 `generation` 表示已生效的受管修订，`expectedGeneration` 表示持久配置头，`layer` 表示该层合并文件与数据库后的值，`overrides` 只列数据库差异。`sources` 标出 `default`、`workspace`、`db`，`dbScopes` 进一步说明数据库值所在的层。

工作区视图另返回脱敏的 `editorValues`。表单和预览差异从配置层读取内联链的对象或数组，保留原有候选顺序、参数和重试约束。修改 `eval_candidates` 中某个权重时仍须整组提交，不能把运行时生成的 `inline:<digest>` 当作配置引用回写。

## 从 v1.1 迁移

旧版允许保存任意 JSON。SQLite 的 `config_confirmations` 和 PostgreSQL 的 `aicr_config_confirmations` 将新版候选与实际发布的世代关联。只有存储侧有确认记录的修订可以激活。旧 JSON 中即便含有版本号，也不能据此判断其可生效。

1. 新版首次启动读取持久配置头。若只有旧记录，生效世代为 `null`，服务读取文件基线。历史接口中的 `activeGeneration` 独立于分页结果。预览仍以持久配置头做并发检查。
2. 平台管理员选定旧世代和目标层，向 `POST /api/admin/config/preview` 提交 `action=migrate` 与 `targetGeneration`。首次省略 `fields`，检查字段分类。系统区分可转换、需确认作用域、未知、只读和冲突项。
3. 提交已确认的 `fields` 路径再次预览。未知字段、其他作用域字段和冲突项不得发布。合并后的候选接受与普通编辑相同的校验。空变更返回空候选。取消预览或重启不会激活修改。
4. 检查受影响工作区、字段前后来源、模型能力、候选费率和在途任务，再向 `POST /api/admin/config/publish` 传回预览凭据。预算核对使用候选费率，实际成本按真实发送和返回用量结算。

## 发布事务与恢复

[运行时控制器](../../../packages/runtime/src/config/admin-config.ts)在副本内串行处理配置刷新、确认发布和插件安装变更。跨副本一致性依赖同一部署内的持久配置头。SQLite 的头属于该数据库，PostgreSQL 的头属于相应的部署命名空间。

1. 表单和高级 JSON 共用预览。编辑使用 `action=edit` 与 `payload`，回滚使用 `action=rollback` 与 `targetGeneration`，还原文件层使用 `action=reset-baseline`。
2. 确认时传回 `scope`、`candidateId`、`digest`、`expectedGeneration` 和 `operationId`。编辑及迁移走 `publish`，回滚走 `rollback`，还原走 `reset-baseline`。操作主体、作用域、动作和实际变化路径均受检查。新发布不能覆盖同一持久头下另一工作区的修改。
3. 预热模型、输出、仓库与插件路由。失败时释放未生效的插件世代。临近提交时再次检查权限与文件基线。配置头或摘要冲突返回 `409`，客户端刷新后重新预览。对同一已确认操作重试时，持久回执返回原世代。
4. 存储在同一事务内写入带操作者和变更路径的修订、配置头与确认回执。进程随后同步切换运行对象。回滚与还原沿用同一流程，均创建递增的新世代。
5. 副本接收业务请求或 Worker 领取任务前同步持久配置头。若提交后进程中断，其他副本或重启后的进程会预热已提交修订。接管任务使用受理时锁定的模型策略。授权撤销或绑定目录变化可阻止新的模型发送，已在途请求仍需对账。

修订无法解密、校验失败或文件摘要与已发布修订不匹配时，服务拒绝加载该修订。运行中副本刷新失败时，业务请求返回 `503`。先核对数据库、文件基线和部署密钥是否来自同一部署，恢复相匹配的备份并重新验证。部署前记录配置头、活动世代和基线摘要，避免用历史任意 JSON 手工改写配置头。

## 凭据保护

[分层与封存逻辑](../../../packages/runtime/src/config/config-layers.ts)使用部署侧 `AICR_CONFIG_SECRETS_KEY`。所有副本需配置相同的 32 字节随机密钥，格式为标准 Base64 或 64 个十六进制字符。包含凭据的差异在预览落库前使用 AES-256-GCM 封存，每次使用新随机向量，以修订元数据摘要作为附加认证数据。未配置有效密钥时，服务拒绝写入凭据。

运行对象仅保留绑定到该快照的代用引用。模型、Webhook、MCP 和输出服务通过 `readConfigSecret` 读取凭据。新凭据由管理接口的 `api_key`、`secret`、`encrypt_key`、`token`、`webhook_url`、`webhook_signing_secret` 或 `private_key` 设置。部署文件保留原有 `*_env` 引用，客户端不能改填其他环境变量名。修改目的地时需重新核验凭据。Webhook 列表按提供方匹配，输出渠道按 ID 匹配，省略敏感字段时沿用原凭据。

导出 YAML、预览差异、审计和历史均不包含凭据原文。导出的掩码不具备凭据恢复能力。恢复演练需使用独立保管的密钥以及对应的文件和数据库备份。

## 问题卡与审计

[诊断服务](../../../packages/server/src/bootstrap/diagnostics.ts)按工作区、类别、原因码和发生环节归并问题。类别为 `agent`、`model`、`tool`、`delivery`、`loop_guard` 和 `interruption`。同一工作区的事件 ID 只计一次。事件回执与卡片版本通过同一次 `StateStore.commit` 写入。频次、首次和最近时间以及构建版本独立维护，卡片最多保留 100 个最近的模型标识和 100 个关联 Run ID。

- 使用 `GET /api/admin/improvements` 检索，使用 `GET /api/admin/improvements/<cardId>` 查看详情。提交处置时携带卡片 `version`。已过期的修改返回 `409`。
- `POST /api/admin/improvements/<cardId>/resolve` 还需要 `note`、`verification` 和语义化版本 `verifiedVersion`。使用 `withdraw` 撤回或 `close` 关闭。处置与审计同事务提交。后续版本首次复发时自动重开，旧版本迟到事件只追加统计。
- `GET /api/admin/audit` 支持 `type=all`、`auth`、`timeline`、`config`、`improvement` 或 `feedback`。正文访问直接读取原有时间线审计，忽略私有内容引用。列表先按授权工作区筛选，再计算总数和分页。
- [插件清单](../../../packages/server/src/bootstrap/builtin-plugins.ts)从服务器依赖和安装的插件清单读取内置项。只缓存静态注册信息。托管实例及共享路由每次按授权范围、实际挂载和持久安装状态过滤。指定未授权工作区返回 `403`。

## 验收入口

| 测试 | 检查内容 |
| --- | --- |
| [配置存储与进程恢复](../../../packages/runtime/test/admin-config.test.ts) | 旧记录、重试、字段继承、密钥丢失、跨副本冲突、提交后进程中断和新进程接管 |
| [真实服务器热更新](../../../packages/server/test/admin-config-replicas.test.ts) | SQLite 与 PostgreSQL 双实例、回环模型网关的新旧候选与强度、Webhook 挂载、预热失败、还原和重启 |
| [管理接口](../../../packages/server/test/admin-dashboard-platform.test.ts) | 登录、路由、内置插件登记、工作区隔离、配置发布及问题卡处置授权 |
| [问题卡与审计](../../../packages/server/test/admin-diagnostics.test.ts) | 双库并发去重、处置竞争、版本复发、日志筛选与游标分页 |

PostgreSQL 用例需要独立的 `AICR_PG_TEST_URL`。模拟网关只验证请求、响应和切换行为。外部订阅与平台账号联调单独记录。
