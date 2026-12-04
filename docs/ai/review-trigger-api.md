# 外部评审触发 API 设计

供 CI、构建系统和仓库外部服务提交某个已配置 workspace 的评审。[B01–B03](../../Plan.md) 已接入鉴权、工作区绑定、有界 DTO 和持久派发。启用 `review_api.enabled` 后，标准启动可接受已绑定的 Git、SVN、经典 P4 depot 和 P4 stream。

## 已有入口

| 入口与代码 | 当前用途与可复用部分 |
| --- | --- |
| `packages/server/src/index.ts` 的 `/webhooks/{github,gitlab,gitea,forgejo}`、`/triggers/{p4,svn}` | 已支持外部 HTTP 通知。平台事件按各自签名、profile、workspace 路由和 payload 归一；P4/SVN 支持最小提交元数据。保留平台语义。 |
| `server.auth`、`workspaces.instances.<id>.auth`、bootstrap 的 `resolveAuthConfig`、`auth.ts` | 现有可选 `/triggers/*` 中间件接受 X-API-Key 或 Bearer；全局及每实例各单 key。命中任一 workspace key 即放行至后续处理，这一层没有返回绑定目标的 principal；未配置有效凭据时可以不挂中间件。 |
| `packages/cli/src/app.ts` 的 `aicr review`、server 的 IM command/manual-review-service | 已有本地手动评审及平台身份发起的异步请求。IM resolver 接受完整 Git OID 或数字 revision/CL；分支不是 IM 的合法输入。可复用固定版本、租约、执行窗口、检查点和发布恢复。 |
| `packages/server/src/observability-api.ts`、`config-api.ts` | 管理会话可查记录、管理配置、重试已有自动批次，也可通过 `POST /api/admin/runs/:id/rereview` 对已有 run 发起重审。通用机器调用需要从已授权的新目标创建请求。 |

独立入口位于 `packages/server/src/review-api.ts`，隔离 Webhook、管理员会话和平台命令身份。后续版本解析和持久派发继续使用同一 review pipeline。

## HTTP v1

| 方法与路由 | 语义 |
| --- | --- |
| `POST /api/v1/workspaces/{workspace}/reviews` | `Authorization: Bearer <token>`、`Content-Type: application/json`、`Idempotency-Key` 必填。鉴权→绑定仓库→固定目标→持久接受。成功 202，含 `Location` 和轮询建议 `Retry-After`。 |
| `GET /api/v1/workspaces/{workspace}/reviews/{request_id}` | 同一服务身份、当前仍有效的 scope（`review:read`）才能查询，返回 200。未终态可带轮询建议 `Retry-After`；终态提供 run_id、结果摘要/问题计数与已授权的报告链接，不公开原 diff、工具 transcript、配置和凭据。响应带 `Cache-Control: no-store`。 |
| `POST /api/v1/workspaces/{workspace}/reviews/{request_id}/cancel` | 同一主体持有 `review:create`（或管理端取消接口）可取消未终态请求：原子递增 fence 并将未发布请求置为 `cancelled`，已进入远端发送的阶段保留收据核对边界，返回 200 及当前资源状态。 |

示例请求（占位符，不含真实凭据）：

```http
POST /api/v1/workspaces/payments/reviews HTTP/1.1
Authorization: Bearer aicr_v1.ci-nov.<secret>
Content-Type: application/json
Idempotency-Key: build-20261130-485-review

{"target":{"kind":"branch","name":"release/2.1"}}
```

```http
HTTP/1.1 202 Accepted
Location: /api/v1/workspaces/payments/reviews/req_485
Retry-After: 3
Cache-Control: no-store
Content-Type: application/json

{"request_id":"req_485","state":"queued","workspace":"payments","resolved_target":{"vcs":"git","head":"0123456789abcdef0123456789abcdef01234567","base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"run_id":null}
```

URL 中 workspace 为已配置定义 ID。单仓库 `source_repo` 自动取得绑定；多项目 `match` 模式请求另传 `source: {trigger, repo_ref}` 两个标识，交给同一 resolver 验证并物化具体 WorkspaceBinding。已配置单源若传 source，须完全相符。绑定须启用、授权且有独一匹配。请求只选择已配置的触发器与仓库，连接参数、凭据和工作区实例 ID 由部署决定。对同一动态定义的不同仓库，持久身份和授权均保留实际 project key。需要仅授权其中一库时在 token 记录给出 `repo_refs` 白名单；缺省授权该定义中当前可匹配的库。仅接收 `target`、可选 `source` 与可选布尔值 `dry_run`（默认 `false`；`true` 时完整执行取证与评审并在 `GET` 返回结构化摘要及统计，跳过全部外部输出通道写入，供 CI 门禁预检使用）；固定类型、UTF-8 JSON、body 上限建议 16 KiB、标识长度受限，未知字段报错。模型、输出地址、shell、授权和回调地址来自受信配置。

机器入口在工作区规则之外检查触发器的连接和源范围。Git 使用规范的仓库标识，允许 GitLab 嵌套命名空间。SVN 的 `repo_ref` 可以是触发器已配置 URL 的原值或同端点下的规范子路径。P4 的 `repo_ref` 必须位于触发器配置的 depot 或 stream 根内。路径穿越、混淆路径分隔符与越界来源在调用适配器前拒绝。

## 身份、轮换与成本

配置草案如下。两个独立 scope 下均可有多个 key。操作员生成 32 个随机字节以 base64url 无填充编码，调用方收到 `aicr_v1.<key_id>.<secret>`；示例 env 保存该 key 的 secret 段。允许离线产生和轮换，不要求运行 OAuth 服务。借用 RFC 6750 的 TLS 与 Authorization header 传输约定。[Bearer 规范](https://www.rfc-editor.org/rfc/rfc6750)

```yaml
review_api:
  enabled: true
  tokens:
    - { id: ops-a, principal: release-bot, secret_env: AICR_OPS_A, scopes: [review:create, review:read], workspaces: [payments, client] }
    - { id: ops-b, principal: release-bot, secret_env: AICR_OPS_B, scopes: [review:create, review:read], workspaces: [payments, client] }
workspaces:
  instances:
    payments:
      review_api:
        tokens:
          - { id: ci-nov, principal: pay-ci, secret_env: AICR_PAY_CI_1, scopes: [review:create, review:read] }
          - { id: ci-dec, principal: pay-ci, secret_env: AICR_PAY_CI_2, scopes: [review:create, review:read] }
```

- 默认关闭；开启时无任一有效机器凭据或引用的 secret 缺失，配置加载给出字段错误，路由保持拒绝。全局 token 的 `workspaces` 必填，允许显式 `["*"]`；workspace token 的 scope 固定为本定义与可选 repo_refs，拒绝跨域字段。凭据只能由部署/受信管理配置声明，拒绝仓库提供的 `workspace.yaml`、trigger payload、技能或插件增加授权。已有 `api_key(_env)` 继续用于原用途，不静默授予新 API 权限。
- 配置加载时校验全局唯一 key ID、格式、secret 强度、重复 secret、scope/目标及可选 `expires_at`，编译只读 Map。键值为 ID，记录 secret 的 SHA-256 定长摘要、有效期、所属 scope 和稳定 principal。高熵随机值允许快速摘要；每次只做一次查表、一次哈希和 Node `crypto.timingSafeEqual`。未知 ID 也用固定长度 dummy digest 走同样比较。直接 TLS 或匹配 `server.trust_proxy` 的反向代理须提供实际的 HTTPS 传输证据。应用公布的 `base_url` 与 `Host` 不能作为依据。本地回环明文仅供 listener 测试。拒绝重复/冲突 Authorization、URL/body token。日志与指标禁止输出 header、摘要或 secret。[Node 定长比较](https://nodejs.org/api/crypto.html#cryptotimingsafeequala-b)
- 身份命名空间含部署/租户和授予者（全局或 workspace 定义）及 principal。轮换允许多个 key 指向同一主体和目标，新旧 key 可重放其自己的幂等请求；同名的其他 workspace principal 不能冒领。记录接受时 key ID 用于审计；排队执行和读状态时按当前有效授权复查主体/目标。只撤旧 key 且有替代授权时可续跑；撤全部授权/缩小范围后禁止新的取源和发布。处于发送中的远端动作使用既有收据/未知状态核对。
- 密钥轮换发布带 generation 的不可变索引，原子替换所有副本，未同步的副本在有效 generation 校验前拒绝新 API。排队任务固定业务配置，鉴权复查取最新凭据策略。滚动重启和手动改配置均需实测。
- 入口地址、稳定主体和 workspace 各自采用共享的 60 秒固定窗口，默认每分钟分别为 240、60 和 180 次。限制由部署共用的 ConfigStore 原子更新，使用库端时间。YAML 独立模式复用配置的 SQLite 或 PostgreSQL 数据库。验证凭据前只计入口地址，主体额度跨工作区及同主体 key 轮换共享。代理链从服务端已信任的一端向外解析，陌生来源或无效链回退到 socket 地址。地址计数分片固定，每片最多跟踪 64 个地址，窗口到期后可复用。达到配额返回 `429` 和 `Retry-After`，计数后端故障返回 `503`。两种响应都在 VCS 调用前发出。B03 还需沿用 workspace 队列并发、预算及执行窗口。

## VCS 目标契约

source 决定 VCS，由目标的 `kind` 区分含义。对 Git 系宿主（GitHub、GitLab、Gitea、Forgejo）和 Git adapter 共用 Git 规则；对 SVN/P4 使用配置绑定的 repository root、UUID 或 depot/view。下面 JSON 片段均为 `target`。v1 评审单次变更或明确的 Git 比较，不接收自由格式 revision 表达式。

| VCS 与目标示例 | 归一化与评审范围 |
| --- | --- |
| Git `{"kind":"commit","oid":"<full-oid>"}` | 按仓库对象格式只接受完整 40/64 hex，规范小写；校验对象是 commit 且在该仓库授权 ref 集合可达。默认相对第一父；合并提交也取第一父，根提交用该对象格式的空树。 |
| Git `{"kind":"branch","name":"release/2.1"}` 或 `{"kind":"tag","name":"v2.1"}` | 名称只接短名，分别构造完整 heads/tags ref，通过 Git ref 格式及限制后在配置远端精确解析。分支单独传时评审 tip 那一次提交；tag 允许带注解，递归 peel 到 commit，其他对象拒绝。不会把整个分支含义交给 Git 自行猜测。 |
| Git `{"kind":"compare","base":{"kind":"branch","name":"main"},"head":{"kind":"branch","name":"feature/x"},"mode":"merge_base"}` | base/head 可为上述三个 Git 单目标。mode 必填，`direct` 比两端树，`merge_base` 比共同祖先和 head；无唯一共同祖先时报 422。持久化请求两端 OID 与实际 diff base。支持 root、force-push、branch/tag 重名及 GitLab 嵌套名称空间。 |
| SVN `{"kind":"revision","number":"48"}` | 正整数十进制字符串，v1 仅接规范形式（无前导零）；校验授权 repo UUID、路径及 r48 的变更，评审 r47→r48 在 scope 的部分。r1 可对 r0。全库存在该 revision 不足以证明它修改了授权路径。 |
| SVN `{"kind":"branch","name":"stable"}` | 在受信 workspace 的 `review_api.branches` 将别名映射到仓库内相对目录，如 `branches/2.1`。固定查询时 HEAD 和 peg 路径，取该路径子树最近一次可见改动的 revision，随后按单次 revision 评审。处理 copy/rename，记录 UUID、路径、peg 与 operative revision。目录不存在/无可见提交拒绝。 |
| P4 `{"kind":"changelist","number":"501"}` | 仅接受正整数规范字符串和已 submitted 的 CL；验证当前 server、授权 depot/view 与 affected paths 的交集。只评该 CL 在授权范围的改动，文件按其实际前后 revision 读取，CL 编号可能不连续。pending、shelved、纯 scope 外变更拒绝。 |
| P4 `{"kind":"branch","name":"main"}` | `review_api.branches` 将别名映射到已授权 depot 子树或受信 stream view，选其中最近的 submitted CL 并固定；涉及跨 depot 的同一 CL 仍按 view 裁剪。普通 branch spec、client 名、label、文件 `#rev` 和 changelist 各有不同语义，不隐式互换。 |

SVN/P4 的别名表由 workspace 管理配置维护。如 `branches: {stable: {svn_path: branches/2.1}}` 或 `branches: {main: {p4_depot: "//project/main/..."}}`；stream 用互斥的 `p4_stream`，解析后的 view 必须与部署许可求交。客户端只传别名。数值范围须在 adapter 可精确表示的区间内，超界返回 422。路径/引用只用 argv 数组传入 VCS，禁 shell 展开；禁止前导选项、NUL、路径穿越、任意 refspec、reflog 和用户拼写的操作符。后续 fetch、diff、blame、重试、排队、报告一律用持久化的固定目标；分支移动不会改写已接受请求。固定目标若已被清理且无法按 OID 取回，报告 source_unavailable，不能重解分支。

SVN 执行先在接受时记录的 peg 核对仓库 UUID 和作用域地址，再从固定 operative revision 读取源码和补取文件。已确定删除的文件保留在差异中，其他读取错误使评审失败。经典 P4 读取先确认服务器返回的 depot 类型为 local，再按固定 `#rev` 读取变更文件，补取文件按接受的 `@CL` 和 depot 子树读取。API 执行使用 depot filespec，可用只读账号，沿用原工作区的路径过滤。发布前会复查当前权限和别名映射。[SVN peg 与 operative revision](https://svnbook.red-bean.com/en/1.8/svn.advanced.pegrevs.html) · [P4 filespec](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/filespecs.html) · [P4 depots](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_depots.html)

Git 适配器的 `resolveFixedReviewTarget` 已实现完整 OID、精确分支和标签以及比较基线。它只使用调用方已授权的 ref，远端通过独立 ref 命名空间原子刷新，再用固定 OID 读取净变更。SVN 适配器已支持固定授权目录、UUID、peg 和 operative revision，支持区间为 `1` 至 `2147483647`。发生目录删除时用上一个 peg 校验身份，用两棵版本树读取实际差异。P4 适配器使用结构化 JSON 读取 submitted changelist、经典 depot 子树和历史 stream。SVN/P4 别名已接入 YAML 和管理面板，持久覆盖以整张映射替换，清除后恢复 YAML。HTTP 准入只把已配置且匹配 VCS 类型的别名交给下游。[Git ref 格式](https://git-scm.com/docs/git-check-ref-format) · [Git 合并基线](https://git-scm.com/docs/git-merge-base) · [SVN peg revision](https://svnbook.red-bean.com/en/1.8/svn.advanced.pegrevs.html) · [SVN 两树差异](https://subversion.apache.org/docs/api/latest/group__Diff.html) · [P4 filespec](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/filespecs.html) · [P4 JSON 输出](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/global.options.html)

机器入口的 Git 同步只需要分支和标签 refs。命名 ref 在联系远端前先检查作用域。完整提交仍需核对它可由获准的 ref 到达。执行时若本机已验证原 base/head 对象，则直接用这些对象。缺失时同步分支和标签后再次验证。取源期间持续检查当前授权。普通 Webhook 的 PR 读取使用其已有同步路径。

B03 的隔离候选从授权范围内的固定 base/head 创建自包含 bundle。接收端先校验作用域、摘要和两个 ref，再在空仓库导入。用带原 OID 的事务删除临时 ref。带排除范围的 thin bundle 依赖目的仓库已有历史。需要跨空主机保留时使用自包含数据，控制制品大小与清理边界后再接入 202 流程。[Git bundle](https://git-scm.com/docs/git-bundle#_object_prerequisites) · [Git update-ref](https://git-scm.com/docs/git-update-ref#_description)

### P4 stream 取源验证

P4 Server 2026.1 实测 `p4 -ztag -Mj client -o -S <configured-stream> -c <submitted-CL> <probe-client>` 可读取历史生成视图。修改 stream 的排除目录后，只读账户得到原排除项和导入的 `ChangeView`。命令没有创建客户端，越界文件无内容返回。解析应保留服务器给定的行顺序和导入修订上界，先与当前授权范围相交，再保存准确文件版本。历史视图不得扩大 workspace 准入范围。证据见 `build/logs/review-refactor-b02/p4-stream-read-only-probe.log`。[P4 client](https://help.perforce.com/helix-core/server-apps/cmdref/2026.1/Content/CmdRef/p4_client.html)

复验中，`p4 files --streamviews //streams/Main/...@3` 使用了当前排除项，遗漏了第 3 号 CL 当时可见的文件；对照 depot 查询仍可读该文件修订。不存在的只读客户端没有可用的 client view。后续实现要用历史 view 解析实际 depot 路径，并按固定修订读取。证据见 `build/logs/review-refactor-b03/svn-p4/p4-stream-files-probe.log`。[P4 files](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_files.html)

若 `ChangeView` 使用可变的自动标签，接受请求时还要固定标签解析结果。实际将标签从第 1 号 CL 改指向第 5 号 CL 后，旧视图仍返回相同标签名。按标签读取改为第二版，按已固定的 `#1` 读取仍得第一版。验收须在接受后修改标签并核对旧请求的补取。证据见 `build/logs/review-refactor-b03/svn-p4/p4-stream-label-probe.log`。[P4 client 的 ChangeView](https://help.perforce.com/helix-core/server-apps/cmdref/2026.1/Content/CmdRef/p4_client.html)

别名以当前 View 和每个候选 CL 的历史 View 交集选择最新提交，最多检查 32 个候选 CL。
数值目标要求 workspace 绑定精确的 stream 名称，使用该 CL 的历史 View。
接受请求时持久化有序映射、数字化的导入上界、depot 路径、工作区相对路径及变更文件版本对。
补取先从历史映射定位授权 depot 路径，再从固定上界内获得具体文件修订。
导入和 overlay 都受 workspace 的物理 depot 授权约束。候选窗口耗尽、视图语法或标签上界无法安全解析时返回 `503 source_unavailable`。
[P4 workspace views](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/views.html) · [P4 changes](https://help.perforce.com/helix-core/server-apps/cmdref/current/content/CmdRef/p4_changes.html)

## 幂等与持久执行

API 请求使用独立 request 表，接现有 store 的 migration runner、通用调度和 publication receipt。全局业务配置使用可管理的顶层 `review_api`，避免 `server` bootstrap 锁；token 允许互斥的 `secret_env` 或可在控制台写入的 `secret: {value: ...}`，后者落库封存、读回掩码。见[配置覆盖与凭据生命周期](review-managed-config.md)。

SQLite 和 PostgreSQL 的 `014_review_api_requests` 提供幂等唯一键、解析期租约和排队扫描。完成解析以同一 SQL 写入固定目标、快照和 queued 状态，更新同时检查数据库时间、owner 和 fence。该存储层已接入应用迁移。

执行台账在领取时固定 run ID，接管累加执行次数并更换 fence。迁移 `017_review_api_execution` 在 SQLite 和 PostgreSQL 增加活跃目标互斥索引，以及同一 fence 下的发布检查点。执行器先保存最终分析再进入 publishing，并沿用通用发布日志记录意图及收据。开始发布前取消会使旧租约失效。发布期间取消只写入意图，执行器停止后续写入，无法确认的结果进入 `publication_unknown`。正常接管会根据已知收据跳过已送达通道，支持查询的未知写入由远端回查确认。

标准 bootstrap 以请求表的可恢复扫描派发 Git、SVN 和 P4 评审。派发、固定 VCS 读取和发布写入前复核当前主体、workspace 和远端绑定，复用既有并发门和 commit 执行窗口。配置快照清理识别活跃请求，终态请求到期后按有界页清理。文件配置模式在执行旧请求时核对是否仍具备接受时的业务配置，手工配置编辑仍可正常加载和接受新请求。Dry run 查询包含有界摘要、模型、变更及问题数量和可用的请求、token 统计。

内置 Agent 使用业务库与部署封存密钥恢复已经提交的补审边界。新 worker 在读入检查点前重新验证当前授权及租约，
会话内容只以密文写入业务库。模型、提示词或已固定的源发生冲突时停止恢复。已进入 publishing 的任务继续走发布收据，
无需重新运行模型。见[内置运行时的试用路径](builtin-agent-runtime.md#当前试用路径)。

设置 `AICR_CONFIG_SECRETS_KEY` 后，Git 准入会尝试封存自包含的固定范围 bundle。迁移 025 将密文与请求元数据
分开存放，最多接受 4 MiB 的原始 bundle。每个 namespace 最多保留 128 条、共 128 MiB 密文。
新执行租约先复核授权并检查本机原对象，再通过校验后的 bundle 在本轮临时目录恢复；终态制品按页清理。
配额不足、源仓库为浅历史或超过制品上限时，请求仍可按已固定的 OID 读取现有对象。
[Git bundle](https://git-scm.com/docs/git-bundle)

标准 HTTP 入口已验证固定 Git、SVN、经典 P4 和 P4 stream。回环矩阵在 SQLite 和 PostgreSQL 各覆盖 GitHub、GitLab、Gitea、Forgejo、SVN、经典 P4 与 P4 stream，每种绑定运行 memory、SQLite 和 Redis 三种队列。202 后推进分支或改变 stream 视图，重新启动仍可从原目标执行和查询。独立 Git 正式发布探针在两个数据库均验证旧对象回收后的取源，以及远端响应丢失后只回查原工单。实际 PostgreSQL 断库时 GET 和 POST 都返回可重试的 503。恢复后同键重放返回原固定目标，记录到期才接受同键新请求。管理员可用现有会话调用 `POST /api/admin/review-api/requests/{request_id}/cancel`，也可经 `POST /api/admin/runs/{run_id}/cancel` 取消已领取任务。排队及分析中的请求持久取消后返回 200，已进入发布的请求记录取消意图并返回 202，继续核对已发出的远端写入。[批次 T6–T8 与最终 F3 的进度](../../Plan.md#整体进度)

| 记录 | 字段、键和并发条件 |
| --- | --- |
| API 请求 | opaque request_id 主键；namespace、主体命名空间、workspace 定义、idempotency_key 唯一。另存 request_digest、source/binding、requested_target、resolved_target、snapshot_id、状态、key_id、时间、run_id、错误码。对到期键和 `(state,next_attempt_at)` 建索引。 |
| 领取/进度 | request_id、owner、fence、lease_until、next_attempt_at、phase、attempts_by_phase、checkpoint、收据引用。获取租约原子递增 fence；更新须同时匹配 request_id、fence、预期阶段；零行更新立即停止。 |
| 运行关联 | 请求第一次派发即分配稳定 run_id；重试或切 worker 复用。API 重审沿用原目标的输出路由，按同一收据键恢复；IM 通知 outbox 只属于 IM 请求。 |

1. 在 VCS I/O 前限流和鉴权，解析/校验有界输入。按 `(namespace, principal, workspace definition, Idempotency-Key)` 唯一，摘要包含协议版本、规范化 source、请求 target（原始分支名参与）与 `dry_run` 标志。不同 body/target 使用同一键返回 409。同主体相同输入先检查已固定记录，可以直接返回之前的 ID 和固定版本。
2. 并发首请求以数据库唯一约束预占 key，带租约和 fence，有界解析 VCS；同键竞争等待短时间或返回 503 + Retry-After。首个持有者把固定目标、实际绑定、snapshot、origin、acceptedAt、queued 状态和可恢复执行标记在一个事务中提交后才返回 202。VCS 解析前崩溃时尚未接受，由接手者解析；提交后即使首次响应丢失也返回同一固定结果。输入导致的确定拒绝保存短期响应，瞬时错误允许同键退避重试。
3. SQLite/PostgreSQL 持久存储（`StoreDb`）是请求真源；`review_api.enabled: true` 时即使未配置 Web Admin 也须在 `bootstrap.ts` 的 `needsStore` 初始化存储。队列通知兼容 `queue.kind` 的 `memory`/`sqlite`/`redis`，由事务 outbox 或可恢复扫描器领取 queued 行。API worker 按 request_id 实现 lease/renew/fence，接通既有 `ExecutionConcurrency` 与执行窗口，并在 `review-cancellation.ts` 注册 `cancelApiReviewRequest` 以支持用户与管理端取消。扩展 `packages/core/src/review-event.ts` 的 `requestOrigin` 联合分支（新增 `kind: "api_request"`，含 `requestId`、`principalId`、`keyId`、`dryRun`）及 `live-runs.ts` 的 `LiveRunSource`（新增 `"review_api"`）；由于 v1 目标不含 PR/MR 编号，构造 `ReviewEvent` 时固定 `targetKind: "commit"` 与 `projectEventResolution` 快照：依赖 PR 上下文的通道（`github_pr`、`gitlab_mr`、`gitea_pr`）按既有非 PR 规则静默跳过，提交评论、受管问题工单与 IM 汇总通道按 workspace 路由正常发布（`dry_run: true` 时全部跳过外发）。
4. 状态为 queued → running → publishing → succeeded/skipped/failed/rejected/cancelled，窗口内待执行保留 queued + next_attempt_at；远端是否发送无法核实用 publication_unknown。GET 返回 request_id、state、accepted_at、updated_at、resolved_target、dry_run、可空 run_id 和稳定 error_code；重放相同 POST 在未终态返回 202，终态返回 200 和原资源。已知收据只恢复未完成阶段；lease 过期的旧 worker 不能更新状态或再次发布。同键幂等与不同键的主动重审分开；不同键重审同目标沿用活跃目标执行互斥，保留各自 request_id。
5. 记录 requestId、主体、keyId、workspace、绑定、固定版本、错误类别、耗时；敏感路径按现行脱敏策略。建议终态与幂等键保留 30 天，从终态开始计，活跃请求保留；过期查询返回 404，再使用过期 key 视作新请求。数据库、鉴权索引、限流后端不可用均返回可重试错误，避免已承诺的接受任务消失。

| HTTP | 客户端处理 |
| --- | --- |
| 400 / 413 / 415 | 修正 JSON、缺少幂等键、长度或媒体类型；返回稳定 `error.code`、request trace（如有）。 |
| 401 / 403 / 404 | 缺失、无效、过期 token 返回 401 并带 Bearer challenge；缺功能 scope 返回 403；无权看到的 workspace、repo、request、目标与不存在时统一 404。 |
| 409 / 422 | 相同幂等键不同请求为 409；歧义绑定、VCS 类型不适配、非法 ref、无比较基线为 422。修正参数后用新键。 |
| 429 / 503 | 限流或队列容量紧张用 429，暂时性后端/取源失败或预占处理中用 503。返回 Retry-After；客户端原键重试。 |

## 入口验收

启用选路评估后，正式机器 API 评审可按工作区策略抽取后台对照。后台通过原请求 ID 找回固定 Git OID、
SVN revision 或 P4 changelist 与历史视图，取源和模型调用前复核当前授权。正式结果可先完成；
`dry_run` 无影子作业，撤权前已完成的模型请求保留在独立账本。固定源无法取回时记录未知。
撤权复验应在第一笔影子模型请求尚未返回时，通过 Admin 关闭 API 授权，确认后续影子请求为零。
对照指标及发布隔离见[选路质量](review-observability.md#选路质量)。

| 编号 | 测试动作 | 断言 |
| --- | --- | --- |
| T1 | 全局两 key、workspace 两 key、同名不同主体、缺 key、过期、禁用和管理 token；更新时两个副本交错接收 | 正确授权创建/读取；错误鉴权零 VCS/模型调用；移除 key 后在当前 generation 生效。测有界长度、重复 header、日志脱敏。 |
| T2 | 两定义或同一 match 定义的两个 repo、撤销 repo 授权、仓库文件尝试添加 token/别名 | 只绑定可见目标；GET 不泄露异主任务；禁止 repo 输入扩大权限；索引查找次数与配置 key 总数无关。 |
| T3 | 本地真实 Git 仓库，覆盖 SHA-1/SHA-256、root、merge、tag/branch 重名、移动和不可达对象 | 对照 Git 输出校验固定 OID、base、净 diff；未被授权的 ref 和恶意表达式拒绝；重新发送不重解。分别接四类 Git 宿主的受控 adapter。 |
| T4 | 真实 SVN 仓库有异路径提交、目录 copy/rename、删除、r1、分支变动 | 固定 UUID、peg、revision 和 diff；拒绝路径越界、非法数值和全库存在但 scope 无改动。 |
| T5 | 实际 P4 服务创建非连续 CL、跨 depot、stream、pending/shelved 及删除文件 | 从已提交 CL 还原正确文件版本；跨域内容不进入评审，先固定后改 stream 的新 CL 不进入旧请求。 |
| T6 | 双连接/双进程同键并发，在预占后、事务后、入队前、回复丢失时重启；同键改 body | 每个键最终只对应一个固定目标、一次执行和一组发布收据；409/503/202 可区分。SQLite、PostgreSQL 各跑一次。 |
| T7 | 新旧 token 重叠轮换、排队中撤权、执行窗口、预算、取消/丢租、发布中断 | 复查权限、保留固定业务配置、旧 worker 被 fence，未知发布不盲重发，状态/统计可追溯。 |
| T8 | 从真实 HTTP 发起、轮询至终态、重放、断库、限流、记录过期；从 CLI/webhook 复测 | Location 可授权访问；重放不增加模型账单或通知；限流无 VCS 放大。 |
