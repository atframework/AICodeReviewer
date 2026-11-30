# 重构配置、网络搜索与模型离线目录

供[执行计划](../../Plan.md) A02、A05、B01、O03、A09 使用。本轮设计的业务配置均支持 YAML 加载、管理控制台编辑、数据库持久化和重启恢复。数据库连接和封存主密钥仍由部署在启动时提供。

## 文件、控制台与数据库

A02 首批已把 v3 的 `workspaceOverrides` 接入三个已有会话压缩字段。`set/unset`
使用完整字段路径，只在配置文件内的 workspace 生效。Admin 的 **Workspaces →
View** 面板逐项保存或清除覆盖。旧版快照保持原有 resolver/hash。后续字段按各自
消费者补齐，进度见[执行记录](../../Plan.md#执行进度)。

A02 的搜索配置接入 `agent.web_search.{enabled,providers,exclude,timeout_seconds}`
及固定目的地的 `credentials.<provider>`。面板逐键保存和清除，支持受部署授权的
env 引用及新写入的封存密钥。清除一项后，工作区恢复使用该字段的文件或继承值。
SearXNG 自定义地址及其凭据目前由部署 YAML 管理，控制台编辑需补齐地址与凭据绑定。
锁定版 pi-web-access 通过 `searxngBaseUrl` 和 `searxngHeaders` 接入反向代理鉴权，
并在跨源重定向时移除额外请求头。0.48.0 的 `searxng.ts` 直接使用 JSON 中的请求头值，
`SEARXNG_BASE_URL` 优先于 JSON 地址。A05 翻译器需要将既有 token 或 basic auth 绑定到
获授权的地址，剔除未经过审核的地址环境变量，再由 worker 解析凭据和构造授权头。用两个
本地端点验证不同 workspace 的请求和跨源重定向，确认第二个源收不到第一个源的授权头。
[Pi 商店中的 0.48.0 说明](https://pi.dev/packages/pi-web-access)
本批运行时验证覆盖现有 oh-my-pi adapter 的运行包物化。Pi worker 实际发起的搜索
仍按 A05 的 W1–W3 验收。

当前真源是 `packages/core/src/config.ts` 的 schema，`config-source.ts` 管理文件与数据库合并和所有权，`config-components.ts`、`config-ui-spec.ts` 决定字段能力和表单。服务通过 `config-api.ts` preview/publish 与 `runtime-config.ts` 安装 generation。ConfigStore 的持久实现支持 `storage`（SQLite 或 PostgreSQL）与 `redis`（`createRedisConfigStore`）三后端等价；业务关系表（插件制品/作业、触发请求、观测指标）落 `StoreDb`（SQLite 或 PostgreSQL）。现行全局 `agent`、`review` 前缀允许 DB 优先；文件拥有的实体目前会整体锁住同名记录（`file_owned`），`server` 整段属于 bootstrap。只在 schema 上新增字段会出现“文件可用、控制台保存被拒绝”的情况。

| 同一配置对象 | 管理页和生效位置 |
| --- | --- |
| `agent`、workspace agent 覆盖 | 引擎迁移选项、插件目录及激活阶段、网络搜索 provider/凭据、超时、压缩双阈值；固定 generation → SDK worker。控制台可浏览 Pi 商店，分别在全局或 workspace 新增包、冻结版本、选择自动更新、停用和恢复继承。保存的配置由独立管理进程异步准备制品，面板并列显示期望与活动版本、冷却时间。[插件合并与更新](pi-plugin-store.md) |
| `llm.providers`、`llm.model_chain`、`llm.model_catalog`、`review.routing` 及其 workspace 策略 | 编辑模型组、分类/简单/复杂/长任务引用、复杂档内联回判开关（随评估启用）、简单档抽查率、复杂档简单链对照率、评估日预算与并发上限、公布估计所需有效样本量、可选独立校准链与抽查率、模型元数据 overrides；preview 展示解析后的模型、窗口、价格来源与压缩点。路由及长任务使用同一个版本。 |
| `prompts.system`、workspace prompt/skills | 管理内置模板的可覆盖正文、选择与引用；受保护规则由宿主组装。模板 revision 与执行决策同时固定。 |
| 顶层 `review_api` 与 `workspaces.instances.<id>.review_api` | 可维护多 token、principal、scopes、允许目标、别名及到期时间。使用独立业务前缀，使编辑不受 `server` 启动参数锁定。写权限限受信管理员。 |
| `search.tgrep` 与 `observability.review_metrics` | 搜索策略、索引 TTL/清理与构建、盘点、采样、保留期、外发目标/凭据/维度和预算。原 tgrep 字段目前标注 bootstrap，需逐字段接入可发布的 manager 工厂。缓存根变更受部署授权根限制，发布后新 manager 用新路径，旧租约释放前保留旧 manager 与清理归属。 |

**实现顺序。**

1. 评估比例限 [0,1]，负预算、未知校准链、非正整数样本门槛或并发上限在 preview 报具体字段。为两 workspace 设置不同抽查率和日预算，分别验证文件、面板落库与 unset 后的实际调度。给每个字段定义类型、默认值、可编辑层、热更新作用范围、secret 类型、消费点及测试。文件加载和数据库发布使用同一 schema、默认值与引用检查。覆盖按同一层次的 DB > 显式文件 > 内置默认，再沿 global → workspace defaults → instance 应用；现有 route.analysis 的显式字段仍按现有路由优先级生效。数组整体替换，map 按键，显式 false/空数组可见，unset 恢复下层。预览分别展示原始来源、实际生效值和 pinned generation。
2. 全局业务叶路径（含 `review_api`、`search.tgrep`、`observability.review_metrics`）接入 `DATABASE_GLOBAL_PREFIXES`、`DATABASE_PRIORITY_PREFIXES` 与编译/预览。现有 `applyConfigChangeset` 仅支持 `create/update/delete/rename/set-enabled/set/unset`，整项 `update` 会被文件锁拒绝且替换整个对象；因此须通过显式新 `formatVersion` 与受控字段覆盖操作（或独立 scoped override 表，支持 SQLite/PostgreSQL/Redis 三后端及 Lua/cjson 空数组归一化），对文件拥有的 workspace 及 `providers`/`model_groups`/`prompts` 提供限定字段的 DB 差异覆盖与清除语义，禁止解锁整个 workspace（如 `source_repo`/`match`/`work_path`/`sandbox`）或 `server` 前缀。新增顶层段（如 `review_api`、`observability`）须像 `im`、`search` 一样保持 schema 顶层无默认可选节点并在消费侧补默认值，或同步递增 `CONFIG_RESOLVER_VERSION` 并迁移等价快照，防止既有固定快照报 `snapshot_invalid: Config snapshot content hash mismatch`。源 workspace/entity 删除或改名时检查引用和悬挂覆盖，拒绝有歧义的发布。手工修改 `config.yaml` 后启动不验证文件摘要与发布时一致（`fileDigest` 仅作快照溯源），未覆盖字段直接按新文件合并生效，已有覆盖在 UI 显示其文件底值。
3. 管理页面通过现有 changeset → 预览 → 带版本条件发布 → 安装路径保存。`bootstrap.ts` 的 `needsStore` 须同时纳入 `review_api.enabled`、`review.routing`（含评估）、`observability.review_metrics`、持久 `search.tgrep` 指标与插件管理，使未开启 Web Admin 或 DB ConfigStore 的无头部署也会初始化 `StoreDb`。旧任务继续使用固定的业务配置；新任务、管理员授权、导出器等按各自契约采用有效 generation。并发编辑冲突返回最新 revision，拒绝静默覆盖。配置回滚走同一发布路径。配置存储库与指标业务库各自报告可用性。
4. 搜索 key、OTLP 认证 header、触发凭据均提供引用与写入新 secret 两种入口。env 引用校验部署 grant 和目的地；literal 用现有 `config-secret-sealing.ts` 的封存机制覆盖草稿、修订与快照，增加对应路径的识别、掩码和目的地校验。GET/预览/审计/导出仅见掩码或 env 名，未编辑的掩码保留原值，轮换和清空为独立操作。禁止仓库层提升权限或把继承 key 改送新地址。

**D1–D3 验收。** D1 为上表每项建立 file-only、DB-only（两种持久库）、两者并存、unset、手改 YAML 和冷重启矩阵，检查真实消费者。D2 在文件自带的 workspace 中通过浏览器改搜索凭据、压缩比例、模型组引用及导出目标，发布、重启、清除覆盖；旧任务与新任务的实际请求分别对账。D3 检查跨副本、并发编辑、错误引用、回滚、literal 脱敏及目的地改变被拒绝。执行 `config-api.test.ts`、`runtime-generation.test.ts` 与 `tests/browser/config-ui.spec.ts` 的扩展用例。

插件配置的 D1–D3 与 G2 共用两种数据库的同一套 fixture，另验全局配置文件加包、Admin 增加 workspace 专属包、同 scope 的 DB 覆盖与 unset、仅冻结更新时从上一活动 lock 复制版本。部署级可信来源与权限上限独立校验。[插件商店与合并样例](pi-plugin-store.md)

## pi-web-access 的 provider 与 key

当前 `agent.web_search` 已有 `enabled`（默认 false）、`providers`、`exclude`、`timeout_seconds`、`credentials` 和 `searxng`。workspace defaults 与 instance 都接受逐项覆盖。`resolveAnalysisSelection` 合并全局、defaults、instance、匹配到的 route analysis，bootstrap 将合并后结果传给 adapter。provider 顺序数组整体替换，凭据 map 按 provider 合并；credential 字符串为 env 名，`{value: ...}` 为明文输入、持久化时封存。当前 runtime bundle 把 pi 搜索记为 not_applicable，oh-my-pi 有自己的 provider/env 翻译。仓库已有配置入口，内置 worker 仍需为 pi-web-access 做专门的翻译和真实包验收。

```yaml
agent:
  web_search:
    enabled: true
    providers: [brave, tavily]
    credentials:
      brave: AICR_BRAVE_GLOBAL
      tavily: AICR_TAVILY_GLOBAL
workspaces:
  instances:
    payments:
      agent:
        web_search:
          providers: [tavily]
          credentials:
            tavily: AICR_TAVILY_PAYMENTS
```

维护一张受锁版约束的 capability 表，键为 AICR provider ID，列为插件 provider 名、允许的认证方式、实际插件配置键/env 名、默认目的地、自定义 endpoint 能力及付费/匿名回退策略。设为 schema、UI 与翻译器的共同来源。例如 Brave/Tavily 对应 `braveApiKey`/`tavilyApiKey`；现有凭据枚举并未列全插件后端，部分后端授权语义也不同（如插件 kimi 依赖 Pi 订阅登录）。逐个核查现有 provider 并扩展经过验证的映射；未知组合、必需密钥缺失或当前 worker 无法提供的认证方式在发布预览中报具体 provider 和字段。显示支持的 key 类型，避免保存后悄悄改用匿名后端。

worker 生成 run 专属 `PI_CODING_AGENT_DIR/web-search.json`，把有效顺序和排除规则翻译为 `searchRouting.providers` 与非空 `webSearch.allowedProviders`，并固定写入安全边界：`searchRouting.useCurrentModel: false`、`allowBrowserCookies: false`、`autoOpenBrowser: false`、`workflow: "none"`、`githubClone.enabled: false`、`githubPrIssue.enabled: false`、`youtube.enabled: false`、`video.enabled: false`、`fetchRouting.allowRemoteHostedProviders: false`、`fetch.allowedModes: ["readable", "raw"]`（除非 `answer` 模式显式接入宿主受控模型出口与账本），`ssrf.trustEnvProxy` 仅在部署显式配置受管出站代理时开启。只交付有效 provider 的凭据，优先投影为受管进程 env 引用，禁止插件读取开发机 HOME、浏览器 cookies、继承的其他 provider key 或执行 key 获取命令。禁用时不启动插件；启用但有效集合为空时关闭其工具并说明原因，禁止以省略 allowlist 的方式启用所有 provider。旧配置 `enabled: true, providers: []` 迁移时预览需要显式选择的 provider。实际调用串（含 fallback）在专用后端留可对账的次数和目标，记录不含查询内容。[0.48.0 包说明](https://cdn.jsdelivr.net/npm/pi-web-access@0.48.0/README.md)

| 编号 | 验收 |
| --- | --- |
| W1 | 同一进程同时运行两个 workspace，使用全局 Brave/Tavily 与覆盖的 Tavily key。两个本地接收器校验授权头及顺序；关闭的 workspace 全部请求为零，未使用的 key 不出现在子进程。 |
| W2 | 真包实测 429、超时、exclude、空 allowlist、未知 provider、缺 key 和自定义 endpoint。只在配置允许的集合内回退，MCP/工具显式点名未授权 provider 也拒绝。 |
| W3 | 从管理页新增或轮换封存 key，恢复旧 run、创建新 run、重启后再查。核对实际接收身份和作用域、历史配置是否可恢复、日志/快照脱敏，以及声明的撤销策略。 |

## 最后一批：更新离线模型目录

发行物使用 Git LFS 跟踪的 `packages/llm/assets/model-catalog/models-dev.json`。维护脚本 `packages/llm/scripts/refresh-model-catalog.mjs` 默认读取 models.dev，限制下载来源，解析并拒绝空目录。运行时 `packages/server/src/model-catalog-service.ts` 支持 offline 模式，能从随包快照解析并为后端播种。仅更新运行节点的在线缓存无法更新发行物。

- **M1 刷新。** A08 完成后，在仓库根运行 `node packages/llm/scripts/refresh-model-catalog.mjs`。记录来源 URL、UTC 时间、旧/新 SHA-256、provider/model 数和关键条目增删；核查刷新后的 Git LFS 对象和发布包实际为可解析 JSON。通过 `packages/llm/test/provider-presets.test.ts` 对所有建议模型核对 provider/model ID；分别对部署实际使用的分类、简单、复杂链检查 context/output、定价、缓存计费字段及缺失值。上游相同内容可记录同摘要；刷新失败保留现有可用快照，并将发行验收标为待完成。
- **M2 离线验收。** 最终包/镜像用空缓存、`llm.model_catalog.enabled: true`、`offline: true`、`apply_to_model_spec: true` 启动，禁止目录 HTTP 请求。通过真实 bootstrap 解析组内模型，核对来源 bundled 或带 bundled 来源的播种记录、显式 override 优先、未知模型按 C1 处理。让 128K fixture 算出 98304、1M fixture 算出 262144，检查费用和切链后重新计算。再用持久缓存重启验证兼容已有条目。执行 `model-catalog-service.test.ts` 及最终适用基线，留存刷新与无网证据后结束重构。
