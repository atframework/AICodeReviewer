# 可信修订、流式证据与知识恢复

## 确定可信版本

先核对工作区的 `git_repositories` 目录、仓库归属及该目录的 `origin`。每个工作区可覆盖 `knowledge.trusted_integration_ref`，值为完整 `refs/heads/...`。仓库采用其他维护分支时，先在受信源确认对应分支。远端 HEAD 只用于发现，禁止用事件的 PR 头、fork 或同名本地分支代替配置目标。

[Git 适配器](../../../plugins/vcs/git/src/trusted-ref.ts)对同目录同分支合并进行中的刷新。向指定 `origin` [拉取](https://git-scm.com/docs/git-fetch)时关闭额外引用映射和子模块递归，把提交取到私有临时引用。通过祖先检查后以旧值为条件更新 `refs/aicr/trusted/` 下的记录。保留用户的工作树、本地分支、远端跟踪引用和 `FETCH_HEAD`。本地独立仓库没有远端、远端引用和既往对应的来源记录时，使用明确的本地分支。已接受的任务以原 SHA 续跑。

- 缺失分支或拉取失败时先核实仓库、远端分支和服务账号读取权限。禁止通过切换用户工作树来修复服务引用。
- 浅历史、改写历史、已有来源发生变化或失去 `origin` 时暂停相应任务。核验历史后在独立目录重建可信镜像，经配置预览切换绑定并复查受影响任务。
- 核对 `integrationSource` 中的分支、修订、时间及来源。合入判断还要检查评审提交与可信提交的祖先关系。fork 始终隔离。

## 同批推送分支与标签

评审入口在配置版本变化或写入受理记录遇到并发冲突时最多尝试三次，含首次。来源解析的冲突直接返回。抓取的标签对象和解引用所得提交均不匹配推送中的修订 ID 时，首次核验即返回 HTTP 409 和 `errors.vcs_git_tag_changed`，避免重复抓取同一标签。

分支和附注标签可以各自触发投递。受理时先按原投递身份查重，随后读取事件固定的对象。相同目录与目标的并发请求可共用进行中的抓取。跟踪引用的锁冲突可能发生在对象落盘之后，分支抓取报错时仍按原提交号重读一次。

常规抓取关闭标签跟随。签名推送通过工作区和仓库授权后，缺少标签对象时仅从该仓库的 `origin` 获取签名正文中的完整 `refs/tags/...`，临时引用位于 `refs/aicr/incoming/`。标签对象或解引用所得提交必须匹配投递的修订。抓取限时 6 秒并受请求取消信号约束，结束后另留 1 秒清理临时引用。保留本地标签、工作树和 `FETCH_HEAD`。标签不能替代知识维护的可信分支。

抓取到达内部期限时，如果分支推送的目标和显式基线都是完整对象 ID，且调用方仍在等待，只按原参数再读一次本地提交。并发请求已取回全部对象时可正常建评审。仍缺对象时返回 HTTP 504 和 `errors.vcs_git_fetch_timeout`。不发起第二次网络抓取，不追赶分支最新位置。可变引用和未完成核验的标签直接报超时。调用方取消时终止该读者，最后一个读者离开后中止共享抓取。

排查失败时先核对管理端入站事件的目标工作区、仓库、事件类型、耗时与原因码。耗时从匹配路由起算，截止到决定受理或拒绝，不含入站记录写入和后续评审，旧记录无此字段。已通过鉴权并确认仓库归属的推送在解析阶段遭拒时，按分支和标签分别显示 `push:review:branch` 和 `push:review:tag`。成功受理、去重或按分支规则忽略的推送沿用 `push:review`。签名或仓库授权失败时不记录来自请求正文的目标信息。回归见 [抓取与取消测试](../../../plugins/vcs/git/test/push-fetch.test.ts)和 [Git 来源测试](../../../packages/server/test/v121-source.test.ts)。

## P4 服务身份与票据

按部署环境核对进程 UID、固定视图、P4 端口和账号。先由管理员独立核验服务端指纹，按 [P4 trust 文档](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_trust.html)配置运行身份使用的 `P4TRUST`。当前部署脚本保留 `/app/data/p4trust`。首次信任及指纹轮换失败时须由管理员复核。不要自动接受或强制替换。

1. [部署脚本](../../../deploy/deploy.sh)将 `P4TICKETS` 指向 `/app/data/private/p4tickets`。使用所有者独占的目录与票据文件，POSIX 权限分别为 `0700` 和 `0600`。仅挂载该服务的凭据。凭据文件不得进入镜像、Git、配置导出和命令行。
2. 已由外部管理票据的环境保留既有续期流程。需要应用代管时，将 `AICR_P4_LOGIN_PORT` 和 `AICR_P4_LOGIN_USER` 设为与已授权仓库完全一致的端口和用户。只为该身份提供 `AICR_P4_LOGIN_PASSWORD_FILE` 指向的受保护绝对路径。兼容现有 `P4PASSWORD` 注入，优先使用文件。凭据仅通过标准输入传给 [p4 login](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_login.html)。
3. [服务身份检查](../../../plugins/vcs/p4/src/service-ticket.ts)在命令执行前验证票据。存在续期凭据时，剩余 10 分钟内尝试续期。在同目录暂存并验证后原子替换，多个进程互斥更新。只把结果、检查时间和可取得的到期时间写入同目录的 `.status.json` 文件。遇到锁超时检查是否存在运行中的续期者，禁止无证据抢占。
4. 在同一运行身份下依次核对 `p4 info -s`、`p4 login -s`、受限 depot 内的 `p4 changes -m 1 -s submitted`，再读取固定修订、固定视图内的文件。区分 `trust_required`、`auth_required`、`ticket_permissions`、`access_denied`、`view_empty` 和 `network`。不得打印原始账号凭据、票据及进程环境。

Linux 有 `/usr/bin/flock` 时，服务在私有票据目录保留空的 `.renew.guard` 文件。持有其内核锁的进程创建 `.renew` 硬链接，旧进程仍通过独占创建同一标记参与互斥。只有拿到锁并验证标记与锁文件属于同一设备和 inode 才能接管。进程被终止时内核释放锁，未验证的临时票据不会被后续续期采用。其他平台仍使用独占创建。旧标记和不同文件保留给管理员核实。

## 证据与恢复

[SDK](../../../packages/plugin-sdk/src/contracts/source.ts)提供 `diffStream`、`fileStream` 和兼容旧插件的 `readDiff`、`readSourceFile`。流式读取必须完成到 EOF，确认进程退出、文件摘要及覆盖范围后再发布。字节范围从 0 起且右端不含，行范围从 1 起且右端包含。页大小、分片工作集、显式预览长度各自独立。目录分页须取完后续游标。

[维护入口](../../../packages/server/src/workers/knowledge-maintenance.ts)先核对修订、路径及改名前后名称，按行和 hunk 形成证据分片，超长行保留连续字节范围。清单记录 SHA-256、各片路径、字节范围、补丁行和缺口，进度按已判读片数持久化。再读时逐片验证，遇到缺失、冲突、授权失效或下游失败时不发布部分结论。重投时复用已结算的有效判读和已准备的写入。

[恢复预览](../../../packages/server/src/workers/knowledge-recovery.ts)核对工作区、仓库、提交、历史增量和当前绑定。确认合入后重新从固定修订取证，不复制旧临时知识。预览中的输入费用仅估算补丁正文，实际结算还包含提示、既有事实和模型输出。管理员确认同一预览标识后，审计记录和恢复任务在同一事务落库。变更来源或预览失效时重新核对。重投确认请求不能重复排队。

## 验证入口

- [源端回归](../../../packages/server/test/v121-source.test.ts)覆盖本地 Git、SVN、模拟 P4、取消、长行、多字节、末尾证据和大差异摘要。
- [票据回归](../../../plugins/vcs/p4/test/service-ticket.test.ts)可用 `AICR_P4D_TEST_EXECUTABLE` 指定本地 P4D，测试仅启动隔离回环实例。
- [维护恢复](../../../packages/server/test/v121-maintenance-recovery.test.ts)覆盖 SQLite 和启用 `AICR_PG_TEST_URL` 时的独立 PostgreSQL 命名空间。
